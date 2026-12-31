import { z } from 'zod';
import {
  cameraActions,
  cameraLabels,
  type CameraAction,
  type CameraReply,
  type CameraStatus,
} from '@pilgrim/contracts';
import type { Focus } from '../domain/workbench-language.js';
import { getConfig } from '../config.js';
import { query, withTransaction } from '../db/pool.js';
import { writeAudit } from '../lib/audit.js';
import { decryptSecret, encryptSecret, hashArguments } from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';
import { parse } from '../http/validate.js';
import type { Owner } from '../plugins/private-ledger.js';
import { workbenchOrigin } from './workbench-expense.js';
import { cameraHelp, type CameraIntent, type CameraWrite } from '../domain/filmcam-intent.js';
import { cameraClient, CameraRejected, type CameraRecord, type CameraSummary } from './filmcam-client.js';

const scope = (o: Owner) => [o.tenantId, o.userId, o.agentId];
const where = 'tenant_id=$1 AND user_id=$2 AND agent_id=$3';
const action = z.enum(cameraActions);
const version = z.number().int().nonnegative();
const baseFields = { version, origin: z.string(), token: z.string().regex(/^wbac_[a-zA-Z0-9_-]{43}$/) };
const config = z.discriminatedUnion('op', [
  z.object({ op: z.literal('disconnect'), version }).strict(),
  z.object({ op: z.literal('probe'), ...baseFields }).strict(),
  z.object({ op: z.literal('connect'), ...baseFields, actions: z.array(action).max(4) }).strict(),
]);
const changed = () =>
  AppError.conflict('VERSION_CONFLICT', '台账授权已变化，或令牌已用于另一位伙伴。请刷新后核对。');
const missing = '请先在「设置 → 插件中心 → 个人工作台」连接胶片机台账。';
const unavailable = '没能连接胶片机台账，请检查工作台地址、版本和权限。';
const uncertain = '没拿到可靠回执。请先在工作台核对，避免重复记入。';
const aad = (o: Owner, origin: string) => JSON.stringify(['filmcam-v1', ...scope(o), origin]);
const key = () => getConfig().APP_MASTER_KEY;
type Link = {
  origin: string;
  version: number;
  actions: CameraAction[];
  credential_hash: string;
  token_cipher: string;
};
const readLink = async (o: Owner) =>
  (await query<Link>('SELECT * FROM workbench_filmcam WHERE ' + where, scope(o))).rows[0];
function client(o: Owner, l: Link) {
  if (!l.token_cipher || workbenchOrigin() !== l.origin) throw new CameraRejected(missing);
  return cameraClient(l.origin, decryptSecret(key(), l.token_cipher, aad(o, l.origin)));
}
export async function cameraStatus(o: Owner): Promise<CameraStatus> {
  const origin = workbenchOrigin(),
    row = await readLink(o),
    stored = !!row?.token_cipher;
  const connected = stored && row!.origin === origin;
  let available: CameraAction[] | null = null;
  if (connected) {
    try {
      available = await client(o, row!).discover();
    } catch {
      /* report unavailable separately from stored */
    }
  }
  return {
    version: row?.version ?? 0,
    origin,
    stored,
    connected,
    actions: connected ? row!.actions : [],
    available,
  };
}
export async function configureCamera(o: Owner, body: unknown) {
  const input = parse(config, body),
    origin = workbenchOrigin();
  let actions: CameraAction[] = [],
    cipher: string | null = null,
    hash: string | null = null;
  if (input.op !== 'disconnect') {
    if (!origin || origin !== input.origin) throw AppError.validation('请核对服务端配置的工作台地址。');
    let available: CameraAction[];
    try {
      available = await cameraClient(origin, input.token).discover();
    } catch (e) {
      throw AppError.validation(e instanceof CameraRejected ? e.message : unavailable);
    }
    if (input.op === 'probe') return { available };
    actions = [...new Set(input.actions)];
    if (actions.some((a) => !available.includes(a)))
      throw AppError.forbidden('工作台未授权该操作，请重新验证令牌。');
    cipher = encryptSecret(key(), input.token, aad(o, origin));
    hash = hashArguments([origin, input.token]);
  }
  await withTransaction(async (db) => {
    const values = [...scope(o), origin ?? '', cipher, hash, actions];
    const result =
      input.version === 0 && cipher
        ? await db.query(
            `INSERT INTO workbench_filmcam(tenant_id,user_id,agent_id,origin,token_cipher,credential_hash,actions)
         VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
            values,
          )
        : await db.query(
            `UPDATE workbench_filmcam SET origin=$4,token_cipher=$5,credential_hash=$6,actions=$7,version=version+1 WHERE ${where} AND version=$8`,
            [...values, input.version],
          );
    if (!result.rowCount) throw changed();
    await writeAudit(db, {
      tenantId: o.tenantId,
      actorId: o.userId,
      actorType: 'user',
      action: 'workbench.filmcam.' + input.op,
      targetType: 'agent',
      targetId: o.agentId,
      outcome: 'success',
      metadata: { actions },
    });
  }).catch((e) => {
    if (e.code === '23505') throw changed();
    throw e;
  });
  return { ok: true };
}

const amount = (minor: number) => (minor / 100).toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + ' 元';
const labels = { stock: '在库', listed: '在售', sold: '已售', keep: '自用' };
const machine = (r: CameraRecord) => r.id + ' · ' + r.title + (r.serial ? ' · 机身号 ' + r.serial : '');
const stats = (g: CameraSummary['all']) =>
  [
    g.count + ' 台，已售 ' + g.soldCount + ' 台。' + (g.estimated ? '以下成本和利润为暂估。' : ''),
    '投入 ' + amount(g.total) + '，净回款 ' + amount(g.net) + '。',
    g.delta < 0
      ? '还差 ' + amount(-g.delta) + '回本。'
      : g.delta > 0
        ? '已超过投入 ' + amount(g.delta) + '。'
        : g.total
          ? '刚好回本。'
          : '暂无投入。',
    ...(g.stock ? ['在库和在售成本 ' + amount(g.stock) + '。'] : []),
    ...(g.self ? ['自用成本 ' + amount(g.self) + '已算在投入里。'] : []),
    ...(g.soldCount ? ['已实现利润 ' + amount(g.profit) + '。'] : []),
  ].join('\n');
const pageSize = 6;
function describe(d: CameraSummary, q: Extract<CameraIntent, { op: 'query' }>) {
  const lines: string[] = [];
  const group = q.batchId ? d.batches.find((g) => g.id === q.batchId) : undefined;
  if (q.batches) {
    const start = (q.page - 1) * pageSize;
    for (const g of d.batches.slice(start, start + pageSize)) {
      lines.push(
        [
          g.id,
          g.title,
          g.count + ' 台',
          g.estimated ? '暂估' : '',
          g.delta < 0 ? '差 ' + amount(-g.delta) : '净回款超出 ' + amount(g.delta),
        ]
          .filter(Boolean)
          .join(' · '),
      );
    }
    if (start + pageSize < d.batches.length) lines.push('继续看请发「台账 批次 第' + (q.page + 1) + '页」。');
    return lines.join('\n') || '这一页没有批次。';
  }
  if (q.batchId && !group) return '没查到这个批次，请核对批次编号。';
  if (group) {
    lines.push(group.title + ' · ' + group.id, stats(group));
    if (group.jpy) lines.push('日元进货合计 ' + group.jpy.toLocaleString('zh-CN') + ' 日元。');
    lines.push(
      group.settled
        ? '货款已结清。'
        : group.settled === null
          ? '旧批次的结算状态请到工作台核对。'
          : (group.estimated ? '暂估' : '') +
            (group.due < 0 ? '多付货款 ' + amount(-group.due) : '待付货款 ' + amount(group.due)) +
            '。',
    );
  } else if (!q.target) lines.push(stats(d.all));
  if (q.target && !d.items.length) return '没有找到匹配的机器。可以用机型、机身号或 F- 编号查询。';
  for (const r of d.items) {
    lines.push(
      machine(r) +
        ' · ' +
        labels[r.state] +
        '\n' +
        (r.estimated ? '暂估' : '') +
        '成本 ' +
        amount(r.cost) +
        (r.profit != null ? ' · 利润 ' + amount(r.profit) : ''),
    );
    if (d.count === 1) {
      lines.push(
        [
          r.batchId ? '批次 ' + r.batchId : '未分批',
          r.date && '进货 ' + r.date,
          r.listedDate && '上架 ' + r.listedDate,
          r.sellDate && '成交 ' + r.sellDate,
        ]
          .filter(Boolean)
          .join(' · '),
      );
      lines.push(
        '进货 ' +
          (r.yen ? r.raw.toLocaleString('zh-CN') + ' 日元，' + (r.estimated ? '暂估' : '折合') : '') +
          amount(r.base),
      );
      lines.push(
        [
          r.shipping && '国际运费 ' + amount(r.shipping),
          r.tax && '税费 ' + amount(r.tax),
          r.other && '批次杂费 ' + amount(r.other),
          '单机额外费用 ' + amount(r.extra),
        ]
          .filter(Boolean)
          .join(' · '),
      );
      if (r.profit != null)
        lines.push('成交 ' + amount(r.gross) + ' · 平台费 ' + amount(r.fee) + ' · 净回款 ' + amount(r.net));
    }
  }
  if (q.page * pageSize < d.count)
    lines.push(
      '继续看请发「台账 ' +
        (q.batchId ?? (q.target ? '查 ' + q.target : '库存')) +
        ' 第' +
        (q.page + 1) +
        '页」。',
    );
  if (!d.items.length && q.page > 1) lines.push('这一页没有机器。');
  return lines.join('\n');
}

type Result = CameraReply & {focus?: Focus};
type Guard = () => Promise<void>;
type Client = ReturnType<typeof cameraClient>;
type Mutation = {
  op: CameraAction;
  body: Record<string, unknown>;
  previous?: CameraRecord['state'];
  batchId?: string | null;
  title: string;
  detail: string;
};
function mutation(intent: CameraWrite, r?: CameraRecord): Mutation {
  if (intent.op === 'stock') {
    const { op, ...body } = intent;
    return {
      op,
      body,
      title: body.title,
      batchId: body.batchId,
      detail:
        body.amount +
        (body.currency === 'JPY' ? ' 日元' : ' 元') +
        (body.batchId ? ' · ' + body.batchId : ' · 未分批'),
    };
  }
  if (!r) throw new CameraRejected('找不到机器，请核对编号。');
  const { op, target, ...fields } = intent;
  const body = {
    ...fields,
    id: r.id,
    expectedVersion: r.recordVersion,
    ...(op === 'sell' ? { buyerConfirmed: true } : {}),
  };
  const detail =
    intent.op === 'cost'
      ? intent.description + ' ' + intent.amount + ' 元'
      : intent.op === 'list'
        ? intent.targetPrice
          ? '预期 ' + intent.targetPrice + ' 元'
          : '在售'
        : '成交 ' +
          intent.price +
          ' 元' +
          (intent.feeAmount != null
            ? '，手续费 ' + intent.feeAmount + ' 元'
            : intent.feeRate != null
              ? '，费率 ' + intent.feeRate + '%'
              : '，按台账原费率');
  return { op, body, title: r.title, batchId: r.batchId, detail, previous: r.state };
}
const eligible = (op: CameraAction, r: CameraRecord) =>
  op === 'cost' || r.state === 'stock' || (op === 'sell' && r.state === 'listed');
const succeeded = (m: Mutation, id: string): Result => ({
  focus: {id, title:m.title, batchId:m.batchId},
  text:
    m.title +
    '（' +
    id +
    '）' +
    { stock: '已入库', list: '已上架', cost: '已追加费用', sell: '已记为已售' }[m.op] +
    '，' +
    m.detail +
    '。',
});
const requestKey = (o: Owner, cmid: string) => hashArguments(['filmcam-write-v1', ...scope(o), cmid]);
type Receipt = { digest: string; state: string; item_id: string | null };
function previousResult(row: Receipt, digest: string, m: Mutation): Result {
  if (row.digest !== digest)
    throw AppError.conflict('IDEMPOTENCY_CONFLICT', '这条消息已有其他操作，请先查台账。');
  if (row.state === 'recorded' && row.item_id) return succeeded(m, row.item_id);
  return { text: row.state === 'rejected' ? '上次请求未被接受，请重新核对台账。' : uncertain };
}
function operationDigest(link: Link, m: Mutation) {
  // The message is stable across retries. An intervening write changes the observed
  // version, never the identity or amount of the original operation.
  const { expectedVersion, ...values } = m.body;
  return hashArguments([link.credential_hash, m.op, values]);
}
// A short DB claim precedes HTTP. Concurrent requests and a lost reply never issue a second write.
async function execute(o: Owner, link: Link, c: Client, m: Mutation, request: string, guard?:Guard): Promise<Result> {
  await guard?.();
  const digest = operationDigest(link, m);
  const prior = await withTransaction(async (db) => {
    const valid = await db.query(
      `SELECT 1 FROM workbench_filmcam f
      JOIN users u ON u.id=f.user_id AND u.tenant_id=f.tenant_id
      JOIN agents a ON a.id=f.agent_id AND a.tenant_id=f.tenant_id
      WHERE f.tenant_id=$1 AND f.user_id=$2 AND f.agent_id=$3 AND f.version=$4
      AND f.credential_hash=$5 AND $6=ANY(f.actions) AND u.role='owner' AND u.disabled_at IS NULL
      AND a.archived_at IS NULL AND a.deleted_at IS NULL FOR SHARE OF f,u,a`,
      [...scope(o), link.version, link.credential_hash, m.op],
    );
    if (!valid.rowCount) throw changed();
    const result = await db.query(
      "INSERT INTO workbench_filmcam_receipts(request_key,digest,state) VALUES($1,$2,'running') ON CONFLICT DO NOTHING",
      [request, digest],
    );
    if (result.rowCount) return null;
    return (
      await db.query<Receipt>('SELECT * FROM workbench_filmcam_receipts WHERE request_key=$1', [request])
    ).rows[0];
  });
  if (prior) return previousResult(prior, digest, m);
  let state = 'uncertain',
    itemId: string | null = null,
    answer: Result = { text: uncertain };
  try {
    const result = await c.write(m.op, m.body, request);
    const expected = { stock: 'stock', list: 'listed', sell: 'sold', cost: m.previous }[m.op];
    if (
      result.state === expected &&
      (m.op === 'stock'
        ? result.recordVersion === 1
        : result.itemId === m.body.id && result.recordVersion === Number(m.body.expectedVersion) + 1)
    ) {
      state = 'recorded';
      itemId = result.itemId;
      answer = succeeded(m, itemId);
    }
  } catch (e) {
    if (e instanceof CameraRejected) {
      state = 'rejected';
      answer = { text: '没改台账。' + e.message };
    }
  }
  try {
    const saved = await query(
      "UPDATE workbench_filmcam_receipts SET state=$2,item_id=$3 WHERE request_key=$1 AND state='running'",
      [request, state, itemId],
    );
    if (saved.rowCount) return answer;
  } catch {
    /* never assume failure after dispatch */
  }
  return { text: uncertain };
}

// Non-ID matches and sales lacking an explicit receipt statement need a deliberate tap.
// The opaque short-lived option pins the exact item version, companion, conversation and grant.
const ticketAAD = (o: Owner, l: Link, conversationId: string) =>
  JSON.stringify(['filmcam-choice-v1', ...scope(o), conversationId, l.credential_hash, l.version]);
function allowed(l: Link, available: CameraAction[], op: CameraAction) {
  if (!l.actions.includes(op) || !available.includes(op))
    throw new CameraRejected('没有「' + cameraLabels[op] + '」权限，没改台账。请在插件中心核对授权。');
}
export async function cameraChat(
  o: Owner,
  conversationId: string,
  intent: CameraIntent,
  cmid: string,
  guard?:Guard,
): Promise<Result> {
  if (intent.op === 'help') return { text: cameraHelp };
  if (intent.op === 'invalid') return { text: intent.text };
  const l = await readLink(o);
  if (!l?.token_cipher || l.origin !== workbenchOrigin()) return { text: missing };
  try {
    const c = client(o, l),
      available = await c.discover();
    if (intent.op === 'query') {
      const params: Record<string, string> = {
        limit: String(pageSize),
        offset: String((intent.page - 1) * pageSize),
      };
      if (intent.batchId) params.batchId = intent.batchId;
      if (intent.target) {
        if (/^F-\d+$/i.test(intent.target)) params.id = intent.target.toUpperCase();
        else params.q = intent.target;
      }
      const data=await c.summary(params);
      const item=!intent.batches && data.count===1 ? data.items[0] : undefined;
      const focus=item?{id:item.id,title:item.title,batchId:item.batchId}:
        intent.batchId&&data.batches.some(b=>b.id===intent.batchId)?{batchId:intent.batchId}:undefined;
      return {text:describe(data,intent), focus};
    }
    allowed(l, available, intent.op);
    const request = requestKey(o, cmid);
    if (intent.op === 'stock') return await execute(o, l, c, mutation(intent), request, guard);
    const id = /^F-\d+$/i.test(intent.target) ? intent.target.toUpperCase() : null;
    const result = await c.summary(id ? { id, limit: '2' } : { q: intent.target, limit: String(pageSize) });
    const items = result.items.filter((x) =>
      id
        ? x.id === id
        : [x.title, x.serial, x.id].some((v) => v?.toLowerCase().includes(intent.target.toLowerCase())),
    );
    if (!items.length) return { text: '没找到这台机器。请先发「台账 查 机型」核对编号。' };
    if (id && (result.count !== 1 || items.length !== 1)) return { text: '编号对应的记录不唯一，未改动。' };
    if (id && (intent.op !== 'sell' || intent.buyerConfirmed)) {
      const r = items[0]!;
      const m = mutation(intent, r);
      const old = (
        await query<Receipt>('SELECT * FROM workbench_filmcam_receipts WHERE request_key=$1', [request])
      ).rows[0];
      if (old) return previousResult(old, operationDigest(l, m), m);
      if (!eligible(intent.op, r))
        return { text: '这台机器当前是「' + labels[r.state] + '」，不能重复上架或售出。' };
      return await execute(o, l, c, m, request, guard);
    }
    const candidates = items.filter((r) => eligible(intent.op, r));
    if (!candidates.length) return { text: '这些机器的当前状态不允许这项操作，未改动。' };
    const choices = candidates.map((r) => {
      const m = mutation(intent, r);
      const ticket = encryptSecret(
        key(),
        JSON.stringify({ m, request, expires: Date.now() + 5 * 60_000 }),
        ticketAAD(o, l, conversationId),
      );
      return {
        label: machine(r) + ' · ' + (m.op === 'sell' ? '买家已确认收货，记为已售' : cameraLabels[m.op]),
        ticket,
      };
    });
    return {
      text:
        (result.count > 1 ? '找到 ' + result.count + ' 台匹配的机器，请核对机身号。' : '请核对这台机器。') +
        (result.count > pageSize ? '这里只显示前几台，可用 F- 编号精确指定。' : '') +
        '\n' +
        intent.date +
        ' · ' +
        mutation(intent, candidates[0]).detail +
        '。' +
        (intent.op === 'sell' ? '买家确认收货后再点选。' : '点选后才会写入。'),
      choices,
    };
  } catch (e) {
    if (e instanceof AppError) throw e;
    return { text: e instanceof CameraRejected ? e.message : unavailable };
  }
}
export async function confirmCamera(o: Owner, conversationId: string, ticket: string, guard?: Guard): Promise<Result> {
  const l = await readLink(o);
  if (!l?.token_cipher || l.origin !== workbenchOrigin()) throw changed();
  let data: { m: Mutation; request: string; expires: number };
  try {
    data = JSON.parse(decryptSecret(key(), ticket, ticketAAD(o, l, conversationId)));
    if (!Number.isFinite(data.expires) || Date.now() > data.expires) throw Error();
  } catch {
    throw AppError.validation('选择已过期或授权已变更，请重新查询台账。');
  }
  try {
    const c = client(o, l);
    allowed(l, await c.discover(), data.m.op);
    return await execute(o, l, c, data.m, data.request, guard);
  } catch (e) {
    if (e instanceof AppError) throw e;
    return { text: e instanceof CameraRejected ? e.message : unavailable };
  }
}

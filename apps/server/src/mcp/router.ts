import { randomInt } from 'node:crypto';
import { getConfig } from '../config.js';
import { query } from '../db/pool.js';
import { hashArguments, encryptSecret, decryptSecret } from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';
import { privateSources, scope } from '../channels/owner-peers.js';
import type { Owner } from '../plugins/private-ledger.js';
import { changed, open, services, type Service } from './services.js';
import { session, type Tool } from './client.js';

export type Place = { kind: 'web' | 'input'; id: string };
type Choice = { service: Service; tool: Tool };
type Args = Record<string, unknown>;
type Call = { id: string; version: number; name: string; args: Args };
const key = (o: Owner, p: Place) => hashArguments(['mcp/v1', scope(o), p]);
const idFor = (o: Owner, p: Place, msg: string) => hashArguments([key(o, p), msg]);
const master = () => getConfig().APP_MASTER_KEY;
const confirm = /^(确认执行|取消执行)\s*(\d{6})$/;
const manual = /^\/mcp(?:\s|$)/i;
const alias = (c: Choice) =>
  'mcp_' +
  hashArguments([c.service.id, c.service.version, c.tool.name]).slice(0, 12) +
  '_' +
  c.tool.name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 46);
const allowed = (s: Service, p: Place) =>
  s.active && (p.kind === 'web' ? s.grants.web !== false : s.grants.inputs.includes(p.id));
const raw = (t: Tool) => t._meta?.['dev.pilgrim/text'];
const argsOk = (a: unknown): a is Args =>
  !!a && typeof a === 'object' && !Array.isArray(a) && JSON.stringify(a).length <= 4096;
const dest = (c: Choice) =>
  c.service.name + ' / ' + (c.tool.title || c.tool.annotations?.title || c.tool.name);
export async function choices(o: Owner, p: Place): Promise<Choice[]> {
  return (await services(o))
    .filter((s) => allowed(s, p))
    .flatMap((service) =>
      service.catalog
        .filter((t) => !service.grants.hidden.includes(t.name))
        .map((tool) => ({ service, tool })),
    );
}
async function check(o: Owner, p: Place, call: Call) {
  const c = (await choices(o, p)).find(
    (c) => c.service.id === call.id && c.service.version === call.version && c.tool.name === call.name,
  );
  if (!c || (p.kind === 'input' && !(await privateSources(o)).some((i) => i.id === p.id))) throw changed();
  if (
    !(
      await query(
        `SELECT 1 FROM users u JOIN agents a ON a.tenant_id=u.tenant_id WHERE u.tenant_id=$1 AND u.id=$2 AND a.id=$3 AND u.role='owner' AND u.disabled_at IS NULL AND a.archived_at IS NULL AND a.deleted_at IS NULL`,
        scope(o),
      )
    ).rowCount
  )
    throw AppError.forbidden();
  return c;
}
function matches(text: string, cs: Choice[]) {
  const line = text.trim().normalize('NFKC').toLowerCase();
  return cs.filter(({ tool, service }) => {
    const r = raw(tool);
    if (!r || !service.grants.allowText.includes(tool.name)) return false;
    return (
      r.starts.some((x) => line.startsWith(x.toLowerCase())) ||
      r.contains.some((x) => line.includes(x.toLowerCase())) ||
      (/\d/.test(line) && r.withNumber.some((x) => line.includes(x.toLowerCase())))
    );
  });
}
export async function planText(o: Owner, p: Place, text: string) {
  const line = text.trim();
  if (manual.test(line) || confirm.test(line)) return { type: 'command' };
  const cs = await choices(o, p);
  let found = matches(line, cs);
  if (
    !found.length &&
    cs.some((c) => raw(c.tool)?.numericFollowup) &&
    /^(?:[0-9.]+.{0,48}|取消|算了)$/.test(line)
  ) {
    const r = await query(
      "SELECT service_id,version,followup FROM mcp_invocations WHERE scope_key=$1 AND state='finished' AND expires_at>now() ORDER BY expires_at DESC LIMIT 1",
      [key(o, p)],
    );
    const last = r.rows[0];
    found = cs.filter(
      (c) =>
        raw(c.tool)?.numericFollowup &&
        c.service.id === last?.service_id &&
        c.service.version === last.version &&
        c.tool.name === last.followup &&
        c.service.grants.allowText.includes(c.tool.name),
    );
  }
  if (found.length === 0) return;
  if (found.length !== 1) return { type: 'conflict' };
  const { service, tool } = found[0]!;
  return { type: 'text', id: service.id, version: service.version, name: tool.name };
}

async function reserve(
  o: Owner,
  p: Place,
  msg: string,
  c: Choice,
  args: Args,
  auto: boolean,
  guard?: () => Promise<void>,
) {
  const request = idFor(o, p, msg);
  const call: Call = { id: c.service.id, version: c.service.version, name: c.tool.name, args };
  await check(o, p, call);
  const digest = hashArguments(call),
    code = auto || p.kind === 'web' ? null : String(randomInt(100000, 1000000));
  const payload = auto ? null : encryptSecret(master(), JSON.stringify(call), request);
  await query(
    "UPDATE mcp_invocations SET code=NULL,payload=NULL,state='cancelled' WHERE expires_at<=now() AND payload IS NOT NULL",
  );
  const inserted = await query(
    `INSERT INTO mcp_invocations(request_key,tenant_id,scope_key,service_id,version,digest,state,code,payload)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
    [
      request,
      o.tenantId,
      key(o, p),
      call.id,
      call.version,
      digest,
      auto ? 'sending' : 'pending',
      code,
      payload,
    ],
  );
  if (!inserted.rowCount) {
    const old = (await query('SELECT digest,state,code FROM mcp_invocations WHERE request_key=$1', [request]))
      .rows[0];
    if (old?.digest !== digest)
      throw AppError.conflict('IDEMPOTENCY_CONFLICT', '该消息已用于其他请求，请核对。');
    if (old.state === 'pending' && p.kind === 'web') return '仍在等待确认，请打开待确认中心。';
    if (old.state === 'pending') return '仍待你确认。回复「确认执行 ' + old.code + '」继续。';
    return '这条消息已处理过，没有重复执行。请先核对原结果。';
  }
  if (auto) return dispatch(o, p, request, call, guard);
  if (p.kind === 'web') return '待确认 · ' + dest(c) + '\n请到待确认中心核对参数，5 分钟内有效。';
  return (
    '待确认 · ' +
    dest(c) +
    '\n将发送以下参数\n' +
    JSON.stringify(args) +
    '\n尚未执行。五分钟内回复「确认执行 ' +
    code +
    '」继续，或回复「取消执行 ' +
    code +
    '」。'
  );
}

async function dispatch(o: Owner, p: Place, request: string, call: Call, guard?: () => Promise<void>) {
  let sent = false;
  try {
    const { service, tool } = await check(o, p, call);
    const ep = open(o, service);
    const result = await session(ep, async (s) => {
      const live = s.tools.find((t) => t.name === tool.name);
      if (!live || hashArguments(live) !== hashArguments(tool)) throw changed();
      await guard?.();
      await check(o, p, call);
      sent = true;
      return s.call(tool.name, call.args, {
        'dev.pilgrim/request': request,
        'dev.pilgrim/conversation': hashArguments([key(o, p), service.id, service.version]),
      });
    });
    await query(
      "UPDATE mcp_invocations SET state='finished',followup=$2,expires_at=now()+interval '5 minutes' WHERE request_key=$1",
      [request, result.followup ? tool.name : null],
    );
    await query('UPDATE mcp_services SET unavailable=false, checked_at=now() WHERE id=$1 AND version=$2', [
      service.id,
      service.version,
    ]);
    await check(o, p, call);
    return result.text;
  } catch (e) {
    await query("UPDATE mcp_invocations SET state=$2 WHERE request_key=$1 AND state='sending'", [
      request,
      sent ? 'uncertain' : 'cancelled',
    ]);
    if (!(e instanceof AppError && ['VERSION_CONFLICT', 'POLICY_DENIED', 'FORBIDDEN'].includes(e.code)))
      await query('UPDATE mcp_services SET unavailable=true WHERE id=$1 AND version=$2', [
        call.id,
        call.version,
      ]);
    if (e instanceof AppError && ['VERSION_CONFLICT', 'POLICY_DENIED', 'FORBIDDEN'].includes(e.code)) throw e;
    return sent
      ? '没能确认结果。请先到服务中核对，避免重复执行。'
      : '没有执行，请在插件中心检查 MCP 连接和权限。';
  }
}
export async function handleText(
  o: Owner,
  p: Place,
  msg: string,
  text: string,
  media = false,
  guard?: () => Promise<void>,
) {
  const plan = await planText(o, p, text);
  if (!plan) return;
  if (media) return '请单独发送文字操作，附件不会转交工具。';
  await guard?.();
  if (plan.type === 'conflict')
    return '有多个工具能处理这句话。这次没有执行，请在 MCP 工具里只为一个服务开启该操作。';
  const m = confirm.exec(text.trim());
  if (m) {
    if (p.kind === 'web') return '网页操作请到待确认中心核对。';
    const execute = m[1] === '确认执行';
    const r = (
      await query(
        `UPDATE mcp_invocations SET state=$3 WHERE scope_key=$1 AND code=$2 AND state='pending' AND expires_at>now() RETURNING request_key,payload`,
        [key(o, p), m[2], execute ? 'sending' : 'cancelled'],
      )
    ).rows[0];
    if (!r) return '确认码已过期、已使用或不属于当前会话。';
    await query('UPDATE mcp_invocations SET payload=NULL,code=NULL WHERE request_key=$1', [r.request_key]);
    if (!execute) return '已取消，没有执行。';
    return dispatch(
      o,
      p,
      r.request_key,
      JSON.parse(decryptSecret(master(), r.payload, r.request_key)),
      guard,
    );
  }
  if (plan.type === 'text') {
    const call = { id: plan.id!, version: plan.version!, name: plan.name!, args: { text: text.trim() } };
    const c = await check(o, p, call);
    return reserve(o, p, msg, c, call.args, true, guard);
  }
  const cs = (await choices(o, p)).filter((c) => !raw(c.tool));
  const parts = /^\/mcp\s+(\S+)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!parts)
    return cs.length
      ? cs
          .map((c) => alias(c) + ' · ' + dest(c))
          .join('\n')
          .slice(0, 2400)
      : '当前会话没有可用的 MCP 命令。';
  const found = cs.filter((c) => alias(c) === parts[1] || c.tool.name === parts[1]);
  if (found.length !== 1) return '找不到唯一的工具，发「/mcp」可查看当前会话的工具名称。';
  let args;
  try {
    args = JSON.parse(parts[2] || '{}');
  } catch {}
  if (!argsOk(args)) return '参数需要是完整的 JSON 对象，最多 4096 字符。';
  return reserve(o, p, msg, found[0]!, args, false);
}

// The model can propose a single structured call. It cannot invoke text shortcuts,
// approve its own proposal or decide which channel may receive the result.
export async function modelTools(o: Owner, p: Place) {
  const cs = (await choices(o, p)).filter((c) => c.service.grants.model && !raw(c.tool));
  let bytes = 0;
  const offered = cs.slice(0, 64).flatMap((c) => {
    const f = {
      type: 'function',
      function: {
        name: alias(c),
        description: dest(c) + ' · ' + c.tool.description.slice(0, 420),
        parameters: c.tool.inputSchema,
      },
    };
    const size = JSON.stringify(f).length;
    if (bytes + size > 30000) return [];
    bytes += size;
    return [f];
  });
  return {
    tools: offered.length ? offered : undefined,
    async propose(msg: string, calls: { name: string; arguments: string }[]) {
      const item = calls[0];
      if (!item || calls.length !== 1) return '请一次只操作一个工具，这次没有执行。';
      const c = cs.find((c) => alias(c) === item.name);
      if (!c || !offered.some((f) => f.function.name === item.name)) return '该工具未获授权，没有执行。';
      let a;
      try {
        a = JSON.parse(item.arguments);
      } catch {}
      if (!argsOk(a) || item.arguments.length > 1400) return '工具参数不完整或过长，这次没有执行。';
      return reserve(o, p, msg, c, a, false);
    },
  };
}

// Resolve the signed-in owner's Web scope without creating a conversation on reads.
// An input bearer or an external conversation never shares the dashboard's approval authority.
async function webPlace(o: Owner): Promise<Place | undefined> {
  const row = (
    await query(
      'SELECT id FROM conversations WHERE tenant_id=$1 AND user_id=$2 AND agent_id=$3 AND deleted_at IS NULL AND merged_into_id IS NULL ORDER BY created_at,id LIMIT 1',
      scope(o),
    )
  ).rows[0];
  if (row) return { kind: 'web', id: row.id };
}
export async function pendingWeb(o: Owner) {
  const p = await webPlace(o);
  if (!p) return { items: [] };
  const rows = (
    await query(
      `SELECT i.request_key,i.payload,i.digest,i.expires_at
 FROM mcp_invocations i JOIN mcp_services s ON i.service_id=s.id AND s.version=i.version
 WHERE i.tenant_id=$1 AND i.scope_key=$2 AND i.state='pending' AND i.expires_at>now() AND s.active
 ORDER BY i.expires_at`,
      [o.tenantId, key(o, p)],
    )
  ).rows;
  if (!rows.length) return { items: [] };
  const cs = await choices(o, p);
  return {
    items: rows.flatMap((r) => {
      const call: Call = JSON.parse(decryptSecret(master(), r.payload, r.request_key));
      const c = cs.find(
        (v) => v.service.id === call.id && v.service.version === call.version && v.tool.name === call.name,
      );
      if (!c || hashArguments(call) !== r.digest) return [];
      return [
        { id: r.request_key, digest: r.digest, expiresAt: r.expires_at, title: dest(c), args: call.args },
      ];
    }),
  };
}
export async function decideWeb(o: Owner, id: string, digest: string, approve: boolean) {
  const p = await webPlace(o);
  if (!p) throw changed();
  const r = (
    await query(
      `WITH claim AS (
 SELECT request_key,payload FROM mcp_invocations WHERE request_key=$1 AND scope_key=$2 AND tenant_id=$3 AND state='pending' AND digest=$4 AND expires_at>now() FOR UPDATE)
 UPDATE mcp_invocations i SET state=$5,code=NULL,payload=NULL FROM claim
 WHERE i.request_key=claim.request_key RETURNING claim.payload`,
      [id, key(o, p), o.tenantId, digest, approve ? 'sending' : 'cancelled'],
    )
  ).rows[0];
  if (!r) throw changed();
  if (!approve) return { text: '已取消，没有执行。' };
  const call: Call = JSON.parse(decryptSecret(master(), r.payload, id));
  if (hashArguments(call) !== digest) throw changed();
  return { text: await dispatch(o, p, id, call) };
}

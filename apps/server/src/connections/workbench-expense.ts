import { getConfig } from '../config.js';
import { query, withTransaction } from '../db/pool.js';
import { encryptSecret, decryptSecret, sha256Hex } from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';
import { safeFetch } from '../lib/safe-http.js';
import { buildLocalNetworkPolicy } from '../policy/local-network.js';
type Owner = { tenantId: string; userId: string; agentId: string };
import { expenseReply } from '../domain/expense-intent.js';

const scope = (o: Owner) => [o.tenantId, o.userId, o.agentId];
const ownerWhere = 'tenant_id=$1 AND user_id=$2 AND agent_id=$3';
const endpoint = '/api/agent/v1/pilgrim/expense';
const protocol = 'pilgrim.expense.v1';
const aad = (o: Owner, origin: string, id: string) => ['expense-v1', ...scope(o), origin, id].join('|');
export function workbenchOrigin() {
  try {
    const u = new URL(process.env.PILGRIM_WORKBENCH_ORIGIN ?? '');
    if (u.username || u.password || u.search || u.hash || u.pathname !== '/') return null;
    if (
      u.protocol === 'https:' ||
      (u.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost', 'workbench'].includes(u.hostname))
    )
      return u.origin;
  } catch {}
  return null;
}
async function call(
  base: string,
  token: string,
  data?: { title: string; amountMinor: number; date: string },
  key?: string,
) {
  const response = await safeFetch(base + endpoint, {
    method: data ? 'POST' : 'GET',
    allowAuthorization: true,
    localNetworkPolicy: buildLocalNetworkPolicy(base + endpoint, { allowedPaths: [endpoint] }),
    timeoutMs: 6500,
    maxBytes: 8192,
    maxRedirects: 0,
    signal: AbortSignal.timeout(6500),
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
      ...(key ? { 'idempotency-key': key } : {}),
    },
    body: data ? JSON.stringify(data) : undefined,
  });
  const r = await response.json();
  if (
    response.status >= 400 &&
    response.status < 500 &&
    r?.ok === false &&
    [
      'forbidden',
      'credential_expired',
      'invalid_token',
      'module_disabled',
      'invalid_expense',
      'revoked',
      'credential_revoked',
      'client_disabled',
    ].includes(r.error?.code)
  )
    return null;
  if (
    response.status !== 200 ||
    r?.ok !== true ||
    r.data?.protocol !== protocol ||
    r.data?.currency !== 'CNY' ||
    !/^cli_agent_[0-9a-f]{18}$/.test(r.data?.clientId)
  )
    throw new Error();
  return r.data;
}
export async function connection(o: Owner) {
  const base = workbenchOrigin();
  const row = (await query('SELECT origin FROM workbench_connections WHERE ' + ownerWhere, scope(o))).rows[0];
  return { origin: base, connected: !!row && row.origin === base, stored: !!row };
}
export async function configure(o: Owner, raw: unknown) {
  const body = raw as Record<string, unknown> | null;
  if (body?.disconnect === true) {
    await query('DELETE FROM workbench_connections WHERE ' + ownerWhere, scope(o));
    return connection(o);
  }
  const base = workbenchOrigin();
  if (
    !base ||
    body?.origin !== base ||
    body?.allowQuickExpense !== true ||
    typeof body.token !== 'string' ||
    !/^wbac_[a-zA-Z0-9_-]{43}$/.test(body.token)
  )
    throw AppError.validation('请核对工作台地址、单独授权和专用令牌。');
  const info = await call(base, body.token).catch(() => {
    throw AppError.validation('工作台连接失败。请检查服务地址、直记补丁和权限。');
  });
  if (!info) throw AppError.validation('请检查令牌、单项授权和个人账本是否启用。');
  const cipher = encryptSecret(getConfig().APP_MASTER_KEY, body.token, aad(o, base, info.clientId));
  await query(
    `INSERT INTO workbench_connections(tenant_id,user_id,agent_id,origin,client_id,token_cipher)
 VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT (tenant_id,user_id,agent_id) DO UPDATE SET
 origin=excluded.origin,client_id=excluded.client_id,token_cipher=excluded.token_cipher`,
    [...scope(o), base, info.clientId, cipher],
  );
  return connection(o);
}
const uncertain = '没能确认这笔账的结果。先看看工作台的账本，别重复记。';
export async function recordExpense(
  o: Owner,
  entry: { title: string; amountMinor: number; date?: string },
  messageId: string,
  guard?: () => Promise<void>,
) {
  const base = workbenchOrigin();
  const missing = '这笔还没记。先到「设置 → 插件中心 → 个人工作台」连接账本吧。';
  if (!base) return missing;
  const key = sha256Hex(JSON.stringify(['direct-expense-v1', ...scope(o), messageId]));
  await guard?.();
  const claim = await withTransaction(async (c) => {
    const row = (
      await c.query(
        `SELECT w.*,a.name,
 (SELECT concat_ws(' ',s.speaking_style::text,s.personality_traits::text) FROM identity_snapshots s
 WHERE s.agent_id=a.id AND s.tenant_id=a.tenant_id AND s.deleted_at IS NULL ORDER BY version DESC LIMIT 1) AS style
 FROM workbench_connections w JOIN users u ON u.id=w.user_id AND u.tenant_id=w.tenant_id
 JOIN agents a ON a.id=w.agent_id AND a.tenant_id=w.tenant_id
 WHERE w.tenant_id=$1 AND w.user_id=$2 AND w.agent_id=$3 AND w.origin=$4 AND u.role='owner'
 AND u.disabled_at IS NULL AND a.deleted_at IS NULL AND a.archived_at IS NULL FOR SHARE OF w,u,a`,
        [...scope(o), base],
      )
    ).rows[0];
    if (!row) return null;
    const digest = sha256Hex(JSON.stringify([key, base, row.client_id, entry.title, entry.amountMinor, ...(entry.date ? [entry.date] : [])]));
    const inserted = await c.query(
      `INSERT INTO workbench_expenses(request_key,digest,state)
 VALUES($1,$2,'running') ON CONFLICT DO NOTHING`,
      [key, digest],
    );
    if (!inserted.rowCount) {
      const old = (await c.query('SELECT digest,state FROM workbench_expenses WHERE request_key=$1', [key]))
        .rows[0];
      if (old?.digest !== digest) throw AppError.conflict('IDEMPOTENCY_CONFLICT', '记账编号已被其他内容使用');
      return { row, prior: String(old.state) };
    }
    return { row, prior: null };
  });
  if (!claim) return missing;
  const { row, prior } = claim;
  let state = prior;
  if (!prior) {
    state = 'uncertain';
    try {
      const date = entry.date ?? new Intl.DateTimeFormat('sv-SE', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date());
      const token = decryptSecret(getConfig().APP_MASTER_KEY, row.token_cipher, aad(o, base, row.client_id));
      const r = await call(base, token, { title: entry.title, amountMinor: entry.amountMinor, date }, key);
      if (r === null) state = 'rejected';
      else if (
        r.state === 'recorded' &&
        r.clientId === row.client_id &&
        r.key === key &&
        r.title === entry.title &&
        r.amountMinor === entry.amountMinor &&
        r.date === date &&
        /^C-\d+$/.test(r.itemId)
      )
        state = 'recorded';
    } catch {
      /* A lost reply is never retried. */
    }
    await query("UPDATE workbench_expenses SET state=$2 WHERE request_key=$1 AND state='running'", [
      key,
      state,
    ]).catch(() => {
      state = 'uncertain';
    });
  }
  if (state === 'recorded')
    return expenseReply(entry.title, entry.amountMinor, String(row.style || row.name));
  if (state === 'rejected') return '这笔没记上。请检查工作台的专用授权和账本开关。';
  return uncertain;
}

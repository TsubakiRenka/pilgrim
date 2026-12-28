import { z } from 'zod';
import {
  supportedWorkbenchModules,
  workbenchActions,
  workbenchCapabilities,
  workbenchGrants,
  workbenchSchema,
  type WorkbenchSchema,
  type WorkbenchStatus,
} from '@pilgrim/contracts';
import { getConfig } from '../config.js';
import { query, withTransaction } from '../db/pool.js';
import { parse } from '../http/validate.js';
import { writeAudit } from '../lib/audit.js';
import { encryptSecret, decryptSecret, hashArguments } from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';
import { safeFetch } from '../lib/safe-http.js';
import { buildLocalNetworkPolicy } from '../policy/local-network.js';
import type { Owner } from '../plugins/private-ledger.js';
import { workbenchOrigin } from './workbench-expense.js';

const scope = (o: Owner) => [o.tenantId, o.userId, o.agentId];
const where = 'tenant_id=$1 AND user_id=$2 AND agent_id=$3';
const aad = (o: Owner, origin: string) => JSON.stringify(['workbench-v1', ...scope(o), origin]);
const denied = () => AppError.forbidden('工作台未连接或权限已收回，请在插件中心核对授权。');
const conflict = () => AppError.conflict('VERSION_CONFLICT', '记录、授权或申请已变化，请刷新后再核对。');
const uncertain = () => AppError.validation('未取得可靠回执。请先到工作台核对申请，避免重复提交。');
const invalid = () => AppError.validation('工作台响应不符合约定，请检查服务版本与连接。');
const credential = z.string().regex(/^wbac_[a-zA-Z0-9_-]{43}$/);
const version = z.number().int().nonnegative();
const moduleId = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);
const itemId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const pendingId = z.string().regex(/^AP-[A-F0-9]{12}$/);
const date = z.string().date();
const config = z.discriminatedUnion('op', [
  z.object({ op: z.literal('probe'), origin: z.string(), token: credential }).strict(),
  z
    .object({
      op: z.literal('connect'),
      origin: z.string(),
      token: credential,
      version,
      grants: z.array(z.string().max(64)).min(1).max(128),
      revision: z.string().max(160),
    })
    .strict(),
  z.object({ op: z.literal('disconnect'), version }).strict(),
]);
const target = { module: moduleId, version };
const change = z
  .object({
    ...target,
    op: z.literal('propose'),
    action: z.enum(workbenchActions),
    id: itemId.optional(),
    expectedVersion: version.positive().optional(),
    original: pendingId.optional(),
    fields: z.record(z.union([z.boolean(), z.string().max(20000), z.number().finite(), z.null()])).optional(),
    requestId: z.string().regex(/^[a-zA-Z0-9-]{16,80}$/),
  })
  .strict();
const command = z.discriminatedUnion('op', [
  z.object({ op: z.literal('modules'), version }).strict(),
  z.object({ op: z.literal('schema'), ...target }).strict(),
  z.object({ op: z.literal('brief'), date, version }).strict(),
  z
    .object({
      op: z.literal('query'),
      ...target,
      q: z.string().max(200).optional(),
      status: z.string().max(40).optional(),
      date: date.optional(),
      date_from: date.optional(),
      date_to: date.optional(),
      offset: version.max(100000).optional(),
      limit: version.min(1).max(40).optional(),
    })
    .strict(),
  z.object({ op: z.literal('get'), ...target, id: itemId }).strict(),
  z
    .object({
      op: z.literal('special'),
      ...target,
      operation: z.enum(['list', 'get', 'text', 'chapter']),
      path: z.string().max(400).optional(),
      folder: z.string().max(200).optional(),
      series: z.string().max(200).optional(),
      file: z.string().max(200).optional(),
      chapter: version.max(100000).optional(),
    })
    .strict(),
  z.object({ op: z.literal('events'), version }).strict(),
  z.object({ op: z.literal('pending'), version, pendingId: pendingId.optional() }).strict(),
  z.object({ op: z.literal('cancel'), version, pendingId }).strict(),
  change,
]);

function remote(base: string, token: string) {
  return async (
    path: string,
    body?: object,
    key?: string,
    params?: Record<string, string>,
    onRejected?: () => Promise<void>,
  ) => {
    const pathname = '/api/agent/v1/' + path;
    const url = base + pathname + (params ? '?' + new URLSearchParams(params) : '');
    const writing = !!body && path.startsWith('pending');
    try {
      const response = await safeFetch(url, {
        method: body ? 'POST' : 'GET',
        allowAuthorization: true,
        localNetworkPolicy: buildLocalNetworkPolicy(url, { allowedPaths: [pathname], allowQuery: !!params }),
        timeoutMs: 7000,
        maxBytes: 768 * 1024,
        maxRedirects: 0,
        signal: AbortSignal.timeout(7000),
        headers: {
          authorization: 'Bearer ' + token,
          'content-type': 'application/json',
          ...(key ? { 'idempotency-key': key } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      if ([400, 401, 403, 404, 410, 422, 429].includes(response.status)) await onRejected?.();
      if (response.status === 401 || response.status === 403) throw denied();
      if (response.status === 409) throw conflict();
      if (response.status === 404) throw AppError.validation('内容不存在或无权查看。');
      if (response.status === 410) throw AppError.validation('申请或变更记录已过期，请重新查询。');
      if (response.status === 422 || response.status === 400)
        throw AppError.validation('请检查工作台字段、日期和关联记录。');
      if (response.status === 429) throw AppError.validation('操作过于频繁，请稍后再试。');
      const result = await response.json();
      if (
        ![200, 201].includes(response.status) ||
        result?.ok !== true ||
        !result.data ||
        typeof result.data !== 'object'
      )
        throw Error();
      return result.data;
    } catch (e) {
      if (e instanceof AppError) throw e;
      throw writing ? uncertain() : AppError.validation('工作台暂时无法连接，请检查服务地址和令牌。');
    }
  };
}
type Call = ReturnType<typeof remote>;
async function capabilities(call: Call) {
  const parsed = workbenchCapabilities.safeParse(await call('capabilities'));
  if (!parsed.success) throw invalid();
  const { modules, capabilityRevision, serverVersion } = parsed.data;
  if (new Set(modules.map((m) => m.moduleId)).size !== modules.length) throw invalid();
  return {
    modules: supportedWorkbenchModules(modules),
    revision: capabilityRevision,
    serverVersion,
    restoreDeleted: parsed.data.restoreDeleted === true,
  };
}
async function saved(o: Owner) {
  return (await query('SELECT * FROM workbench_access WHERE ' + where, scope(o))).rows[0];
}
export async function workbenchStatus(o: Owner): Promise<WorkbenchStatus> {
  const row = await saved(o);
  const origin = workbenchOrigin();
  const connected = !!row?.token_cipher && row.origin === origin;
  return {
    origin,
    connected,
    stored: !!row?.token_cipher,
    version: row?.version ?? 0,
    grants: connected ? row.grants : [],
  };
}
export async function setWorkbench(o: Owner, raw: unknown) {
  const input = parse(config, raw);
  const origin = workbenchOrigin();
  let cipher: string | null = null,
    fingerprint: string | null = null;
  let grants: string[] = [];
  if (input.op !== 'disconnect') {
    if (!origin || input.origin !== origin) throw denied();
    const caps = await capabilities(remote(origin, input.token));
    if (input.op === 'probe') return caps;
    if (caps.revision !== input.revision) throw conflict();
    const offered = new Set([...workbenchGrants(caps.modules), 'events:read']);
    grants = [...new Set(input.grants)];
    if (
      !grants.some((g) => g !== 'events:read' && g.endsWith(':read')) ||
      grants.some(
        (g) => !offered.has(g) || (!g.endsWith(':read') && !grants.includes(g.split(':')[0] + ':read')),
      )
    )
      throw denied();
    fingerprint = hashArguments([origin, input.token]);
    cipher = encryptSecret(getConfig().APP_MASTER_KEY, input.token, aad(o, origin));
  }
  await withTransaction(async (db) => {
    const values = [...scope(o), origin ?? '', cipher, fingerprint, grants];
    const update =
      input.version === 0
        ? await db.query(
            'INSERT INTO workbench_access(tenant_id,user_id,agent_id,origin,token_cipher,credential_hash,grants) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING',
            values,
          )
        : await db.query(
            'UPDATE workbench_access SET origin=$4, token_cipher=$5, credential_hash=$6, grants=$7, version=version+1, event_cursor=0 WHERE ' +
              where +
              ' AND version=$8',
            [...values, input.version],
          );
    if (!update.rowCount) throw conflict();
    await writeAudit(db, {
      tenantId: o.tenantId,
      actorType: 'user',
      actorId: o.userId,
      action: 'workbench.' + input.op,
      targetType: 'agent',
      targetId: o.agentId,
      outcome: 'success',
      metadata: { grants },
    });
  }).catch((e) => {
    if (e.code === '23505') throw conflict();
    throw e;
  });
  return await workbenchStatus(o);
}

const reserved = new Set([
  'constructor',
  'prototype',
  '__proto__',
  'token',
  'credentials',
  'url',
  'baseurl',
  'action',
  'module',
  'id',
  'data',
  'requestid',
  'expectedversion',
  'idempotencykey',
  'clientrequestid',
  'undorequestid',
  'confirm',
  'approval',
]);
export function validateFields(schema: WorkbenchSchema, fields: Record<string, unknown>, create: boolean) {
  if (!Object.keys(fields).length) throw AppError.validation('请先填写要提交的字段。');
  for (const [key, value] of Object.entries(fields)) {
    const f = schema.fields.find((field) => field.key === key);
    if (!f || reserved.has(key.replaceAll('_', '').toLowerCase())) throw denied();
    if (value === null && f.nullable && !(create && f.requiredOnCreate)) continue;
    const valid =
      f.type === 'boolean'
        ? typeof value === 'boolean'
        : f.type === 'number'
          ? typeof value === 'number' &&
            Number.isFinite(value) &&
            value >= (f.min ?? -Infinity) &&
            value <= (f.max ?? Infinity)
          : typeof value === 'string' &&
            value.length <= (f.maxLength ?? 20000) &&
            (f.type !== 'enum' || f.enum?.includes(value)) &&
            (f.type !== 'date' || date.safeParse(value).success) &&
            (f.type !== 'time' || /^([01]\d|2[0-3]):[0-5]\d$/.test(value));
    if (!valid) throw AppError.validation('请核对字段格式和取值范围。');
  }
  if (
    create &&
    schema.fields.some((f) => f.requiredOnCreate && (!Object.hasOwn(fields, f.key) || fields[f.key] === ''))
  )
    throw AppError.validation('请补齐必填字段。');
}
const proposal = z.object({
  pendingId,
  moduleId,
  action: z.enum(workbenchActions),
  clientId: z.string().regex(/^cli_agent_[a-f0-9]{18}$/),
  status: z.enum(['pending', 'confirmed', 'cancelled', 'expired', 'rejected', 'conflict']),
  payloadHash: z.string().min(16).max(180),
  title: z.string(),
  summary: z.string(),
  expiresAt: z.string(),
  resourceId: itemId.nullable(),
  expectedVersion: version.nullable(),
  diff: z.array(z.object({ label: z.string(), before: z.unknown(), after: z.unknown() })).max(100),
  result: z
    .object({
      itemId,
      requestId: z.string(),
      item: z.object({ recordVersion: version, id: itemId }).nullable(),
    })
    .nullable(),
});
function present(p: z.infer<typeof proposal>) {
  return {
    pendingId: p.pendingId,
    moduleId: p.moduleId,
    action: p.action,
    status: p.status,
    title: p.title,
    summary: p.summary,
    diff: p.diff,
    expiresAt: p.expiresAt,
    result: p.result?.item ? { itemId: p.result.itemId, recordVersion: p.result.item.recordVersion } : null,
  };
}

export async function workbenchCommand(o: Owner, raw: unknown) {
  const input = parse(command, raw);
  const row = await saved(o);
  if (!row?.token_cipher || row.origin !== workbenchOrigin()) throw denied();
  if (row.version !== input.version) throw conflict();
  const call = remote(
    row.origin,
    decryptSecret(getConfig().APP_MASTER_KEY, row.token_cipher, aad(o, row.origin)),
  );
  const caps = await capabilities(call);
  const granted = new Set<string>(row.grants);
  const modules = caps.modules
    .map((m) => ({
      ...m,
      operations: m.operations.filter((op) =>
        granted.has(m.moduleId + ':' + (op.startsWith('propose_') ? op.slice(8) : 'read')),
      ),
    }))
    .filter(
      (m) => granted.has(m.moduleId + ':read') && m.operations.some((op) => !op.startsWith('propose_')),
    );
  const active = async () => {
    const current = await saved(o);
    if (current?.version !== row.version || current.credential_hash !== row.credential_hash) throw conflict();
  };
  const owner = [...scope(o), row.credential_hash];
  const ledger = ' FROM workbench_requests WHERE ' + where + ' AND credential_hash=$4';
  function matches(p: z.infer<typeof proposal>, link: Record<string, unknown>) {
    return (
      link &&
      p.moduleId === link.module_id &&
      p.action === link.action &&
      p.payloadHash === link.payload_hash &&
      p.clientId === link.client_id &&
      p.pendingId === link.pending_id &&
      modules.some((m) => m.moduleId === p.moduleId)
    );
  }
  async function linked(id: string) {
    const link = (await query('SELECT *' + ledger + ' AND pending_id=$5', [...owner, id])).rows[0];
    if (!link || !modules.some((m) => m.moduleId === link.module_id)) throw denied();
    const result = proposal.safeParse(await call('pending/' + id));
    if (!result.success || !matches(result.data, link)) throw denied();
    return result.data;
  }
  async function run() {
    if (input.op === 'modules') return { ...caps, modules, events: granted.has('events:read') };
    if (input.op === 'pending') {
      if (input.pendingId) return present(await linked(input.pendingId));
      const links = (await query('SELECT *' + ledger + ' ORDER BY created_at DESC LIMIT 100', owner)).rows;
      if (!links.length) return { items: [] };
      const data = await call('pending', undefined, undefined, { limit: '100' });
      if (!Array.isArray(data.items)) throw invalid();
      const items = [];
      for (const item of data.items) {
        const parsed = proposal.safeParse(item);
        if (parsed.success && links.some((l) => matches(parsed.data, l))) items.push(present(parsed.data));
      }
      return { items, uncertain: links.filter((l) => !l.pending_id).length };
    }
    if (input.op === 'cancel') {
      const current = await linked(input.pendingId);
      if (current.status !== 'pending') throw conflict();
      await active();
      const result = proposal.safeParse(await call('pending/' + current.pendingId + '/cancel', {}));
      if (
        !result.success ||
        result.data.pendingId !== current.pendingId ||
        result.data.status !== 'cancelled' ||
        result.data.payloadHash !== current.payloadHash ||
        result.data.clientId !== current.clientId
      )
        throw uncertain();
      return present(result.data);
    }
    if (input.op === 'events') {
      if (!granted.has('events:read') || !modules.length) throw denied();
      const data = await call('events', undefined, undefined, {
        cursor: String(row.event_cursor),
        limit: '30',
      });
      if (
        !Array.isArray(data.events) ||
        !/^\d{1,18}$/.test(data.nextCursor) ||
        BigInt(data.nextCursor) < BigInt(row.event_cursor)
      )
        throw invalid();
      const items = data.events
        .filter((e: any) => modules.some((m) => m.moduleId === e?.moduleId))
        .map((e: any) => ({
          moduleId: e.moduleId,
          type: e.type,
          resourceId: e.resourceId,
          occurredAt: e.occurredAt,
        }));
      const cursor = await query(
        'UPDATE workbench_access SET event_cursor=$5 WHERE ' + where + ' AND version=$4 AND event_cursor=$6',
        [...scope(o), row.version, data.nextCursor, row.event_cursor],
      );
      if (!cursor.rowCount) throw conflict();
      return { items, hasMore: data.hasMore === true };
    }
    if (input.op === 'brief') {
      const has = (id: string) => modules.some((m) => m.moduleId === id && m.operations.includes('query'));
      if (!has('event') && !has('memo')) throw denied();
      const data = await call('brief', undefined, undefined, { date: input.date });
      if (!Array.isArray(data.events) || !Array.isArray(data.memos)) throw invalid();
      return { events: has('event') ? data.events : [], memos: has('memo') ? data.memos : [] };
    }
    const mod = modules.find((m) => m.moduleId === input.module);
    if (!mod) throw denied();
    const op =
      input.op === 'propose'
        ? 'propose_' + input.action
        : input.op === 'special'
          ? input.operation
          : input.op;
    if (op !== 'schema' && !mod.operations.includes(op)) throw denied();
    if (input.op === 'special') {
      if (mod.storage !== 'special') throw denied();
      const params: Record<string, string> = {};
      const keys =
        mod.moduleId === 'files'
          ? (['path'] as const)
          : mod.moduleId === 'film'
            ? (['folder'] as const)
            : (['series', 'file', 'chapter'] as const);
      for (const k of keys) {
        const val = input[k];
        if (val === undefined || val === '') continue;
        const str = String(val);
        if (/[%\\:\x00-\x1f]|^\/|(^|\/)(\.|\.{2}|\.env|\.git)(\/|$)/i.test(str)) throw denied();
        params[k] = str;
      }
      return call('special/' + mod.moduleId + '/' + op, undefined, undefined, params);
    }
    if (mod.storage !== 'item') throw denied();
    const s = workbenchSchema.safeParse(await call('modules/' + mod.moduleId + '/schema'));
    if (
      !s.success ||
      s.data.moduleId !== mod.moduleId ||
      s.data.storage !== mod.storage ||
      s.data.schemaVersion !== mod.schemaVersion ||
      (op !== 'schema' && !s.data.operations.includes(op))
    )
      throw invalid();
    if (input.op === 'schema')
      return { ...s.data, operations: mod.operations.filter((op) => s.data.operations.includes(op)) };
    if (input.op === 'query') {
      const { version, op, module, limit = 20, offset = 0, ...filters } = input;
      if (Object.keys(filters).some((k) => !s.data.filters.includes(k))) throw denied();
      const r = await call('query', { module, limit, offset, ...filters });
      if (
        !Number.isSafeInteger(r.total) ||
        r.total < 0 ||
        !Array.isArray(r.items) ||
        r.items.length > limit ||
        r.items.some(
          (i: any) =>
            i?.module !== module || !itemId.safeParse(i.id).success || !Number.isInteger(i.recordVersion),
        )
      )
        throw invalid();
      return { items: r.items, total: r.total, limit, offset };
    }
    const get = async (id: string) => {
      if (!mod.operations.includes('get')) throw denied();
      const { item } = await call('items/' + id);
      if (item?.module !== mod.moduleId || item.id !== id || !Number.isInteger(item.recordVersion))
        throw denied();
      return item;
    };
    if (input.op === 'get') return { item: await get(input.id) };
    const { action, fields = {}, id, expectedVersion, original } = input;
    const body: Record<string, unknown> = { action, module: mod.moduleId };
    if (action === 'create' || action === 'update') {
      validateFields(s.data, fields, action === 'create');
      body.data = fields;
    } else if (input.fields) throw denied();
    if (action === 'create') {
      if (id || expectedVersion || original) throw denied();
    } else {
      if (!id || !expectedVersion) throw conflict();
      if (action === 'undo') {
        if (!original) throw denied();
        const past = await linked(original);
        if (
          past.moduleId !== mod.moduleId ||
          past.status !== 'confirmed' ||
          past.action === 'undo' ||
          (past.action === 'delete' && !caps.restoreDeleted) ||
          past.result?.itemId !== id ||
          past.result.requestId !== 'pending:' + original ||
          past.result.item?.recordVersion !== expectedVersion
        )
          throw conflict();
        body.requestId = past.result.requestId;
      } else if (original || (await get(id)).recordVersion !== expectedVersion) throw conflict();
      Object.assign(body, { id, expectedVersion });
    }
    const key = hashArguments(['wb-v1', ...scope(o), input.requestId]);
    const digest = hashArguments([row.credential_hash, body]);
    await active();
    const claim = await query(
      'INSERT INTO workbench_requests(tenant_id,user_id,agent_id,credential_hash,request_key,digest,module_id,action) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING',
      [...owner, key, digest, mod.moduleId, action],
    );
    if (!claim.rowCount) {
      const old = (await query('SELECT *' + ledger + ' AND request_key=$5', [...owner, key])).rows[0];
      if (!old || old.digest !== digest) throw conflict();
      if (!old.pending_id) throw uncertain();
      return present(await linked(old.pending_id));
    }
    await active();
    // A deterministic rejection never created a proposal. Leave transport failures
    // reserved so double-clicks and reconnects cannot blindly send a second request.
    const reply = await call('pending', body, key, undefined, async () => {
      await query(
        'DELETE FROM workbench_requests WHERE ' +
          where +
          ' AND credential_hash=$4 AND request_key=$5 AND pending_id IS NULL',
        [...owner, key],
      );
    });
    const result = proposal.safeParse(reply);
    if (
      !result.success ||
      result.data.moduleId !== mod.moduleId ||
      result.data.action !== action ||
      result.data.resourceId !== (id ?? null) ||
      result.data.expectedVersion !== (expectedVersion ?? null)
    )
      throw uncertain();
    const p = result.data;
    await query(
      'UPDATE workbench_requests SET pending_id=$6, payload_hash=$7, client_id=$8 WHERE ' +
        where +
        ' AND credential_hash=$4 AND request_key=$5',
      [...owner, key, p.pendingId, p.payloadHash, p.clientId],
    );
    return present(p);
  }
  const data = await run();
  await active();
  await withTransaction((db) =>
    writeAudit(db, {
      tenantId: o.tenantId,
      actorId: o.userId,
      actorType: 'user',
      action: 'workbench.' + input.op,
      targetType: 'agent',
      targetId: o.agentId,
      outcome: 'success',
      metadata: {
        module: 'module' in input ? input.module : undefined,
        operation: input.op === 'propose' ? input.action : undefined,
      },
    }),
  );
  return data;
}

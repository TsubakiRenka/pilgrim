import { z } from 'zod';
import { randomBytes } from 'node:crypto';
import { getConfig } from '../config.js';
import { query, withTransaction } from '../db/pool.js';
import { writeAudit } from '../lib/audit.js';
import { hashArguments, encryptSecret, decryptSecret } from '../lib/crypto.js';
import { newId } from '../lib/ids.js';
import { AppError } from '../lib/errors.js';
import { parse } from '../http/validate.js';
import { scope, privateSources } from '../channels/owner-peers.js';
import type { Owner } from '../plugins/private-ledger.js';
import { session, endpoint, target, type Tool } from './client.js';

const grants = z
  .object({
    web: z.boolean().default(true),
    inputs: z
      .array(z.union([z.string().uuid(), z.string().regex(/^[a-f0-9]{64}$/)]))
      .max(64)
      .default([]),
    // No model-written arguments may trigger a direct text action.
    allowText: z.array(z.string()).max(150).default([]),
    hidden: z.array(z.string()).max(150).default([]),
    model: z.boolean().default(false),
  })
  .strict();
const label = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[^\x00-\x1f<>]+$/);
const idVersion = z.object({ id: z.string().uuid(), version: z.number().int().positive() }).strict();
const form = endpoint
  .extend({
    id: z.string().uuid().optional(),
    version: z.number().int().nonnegative().default(0),
    name: label.optional(),
    grants: grants.default({}),
    active: z.boolean().default(true),
    revision: z.string().length(64).optional(),
    migrate: z.boolean().default(false),
    clearToken: z.boolean().default(false),
  })
  .strict();
export type Service = {
  id: string;
  version: number;
  name: string;
  url: string;
  local_only: boolean;
  secret: string;
  catalog: Tool[];
  grants: z.infer<typeof grants>;
  active: boolean;
  unavailable: boolean;
  checked_at: Date;
};
export const where = 'tenant_id=$1 AND user_id=$2 AND agent_id=$3';
export const changed = () =>
  AppError.conflict('VERSION_CONFLICT', '连接、权限或可用工具有变化，请刷新后重新核对。');
const master = () => getConfig().APP_MASTER_KEY;
const aad = (o: Owner, s: { id: string; url: string }) => JSON.stringify(['mcp', ...scope(o), s.id, s.url]);
export const open = (o: Owner, s: Service) => ({
  url: s.url,
  local: s.local_only,
  token: decryptSecret(master(), s.secret, aad(o, s)),
});
export async function services(o: Owner) {
  return (await query<Service>('SELECT * FROM mcp_services WHERE ' + where + ' ORDER BY id', scope(o))).rows;
}
function summary(catalog: Tool[]) {
  return catalog.map((t) => ({
    name: t.name,
    title: t.title || t.annotations?.title || t.name,
    description: t.description.slice(0, 400),
    text: t._meta?.['dev.pilgrim/text'],
    read: t.annotations?.readOnlyHint === true,
  }));
}
export async function inventory(o: Owner) {
  const [rows, sources, prior] = await Promise.all([
    services(o),
    privateSources(o),
    query('SELECT previous_source,natural_enabled FROM mcp_upgrade WHERE ' + where, scope(o)),
  ]);
  return {
    prior: prior.rows[0] ?? null,
    sources,
    inputs: sources.filter((i) => 'chat' in i),
    services: rows.map((s) => ({
      id: s.id,
      name: s.name,
      version: s.version,
      url: s.url,
      local: s.local_only,
      active: s.active,
      grants: s.grants,
      unavailable: s.unavailable,
      checked: s.checked_at,
      tools: summary(s.catalog),
      revision: hashArguments(s.catalog),
    })),
  };
}
export async function configureService(o: Owner, body: unknown, save: boolean) {
  const v = parse(form, body),
    url = target(v).href;
  const current = v.id ? (await services(o)).find((s) => s.id === v.id) : undefined;
  if ((current?.version ?? 0) !== v.version || !!current !== !!v.id) throw changed();
  if (current && current.url !== url) throw AppError.validation('更换地址请新建连接，旧令牌不会转发。');
  const token =
    v.token || (current && current.local_only === v.local && !v.clearToken ? open(o, current).token : '');
  const ep = { url, token, local: v.local };
  const preview = await session(ep, async ({ name, tools }) => {
    if (!tools.length) throw AppError.validation('服务没有返回可用工具，请先在服务端授权。');
    if (token.length > 6 && JSON.stringify([name, tools]).includes(token))
      throw AppError.validation('服务返回了凭据，请检查工具描述。');
    return { name, tools, revision: hashArguments(tools) };
  });
  if (!save) return { name: preview.name, tools: summary(preview.tools), revision: preview.revision };
  if (!v.revision || v.revision !== preview.revision) throw changed();
  if (current && current.local_only !== v.local && !v.token && !v.clearToken)
    throw AppError.validation('修改网络范围后需要重新填写凭据。');
  const channels = await privateSources(o);
  if (v.active && !v.grants.web && !v.grants.inputs.length)
    throw AppError.validation('请选择至少一个使用位置。');
  if (
    v.active &&
    preview.tools.every(
      (t) =>
        v.grants.hidden.includes(t.name) ||
        (t._meta?.['dev.pilgrim/text'] && !v.grants.allowText.includes(t.name)),
    )
  )
    throw AppError.validation('请选择可用工具。按原句处理的工具需要单独授权。');
  if (v.grants.inputs.some((k) => !channels.some((c) => c.id === k))) throw changed();
  if (
    v.grants.allowText.some(
      (k) =>
        !preview.tools.some((t) => t.name === k && t._meta?.['dev.pilgrim/text']) ||
        v.grants.hidden.includes(k),
    ) ||
    v.grants.hidden.some((k) => !preview.tools.some((t) => t.name === k))
  )
    throw changed();
  const id = v.id || newId(),
    name = parse(label, v.name || preview.name);
  const secret = encryptSecret(master(), token, aad(o, { url, id }));
  await withTransaction(async (db) => {
    const params = [
      ...scope(o),
      id,
      name,
      url,
      v.local,
      secret,
      JSON.stringify(preview.tools),
      v.grants,
      v.active,
    ];
    const result = current
      ? await db.query(
          `UPDATE mcp_services SET name=$5,url=$6,local_only=$7,secret=$8,catalog=$9,grants=$10,active=$11,checked_at=now(),unavailable=false,version=version+1 WHERE ${where} AND id=$4 AND version=$12`,
          [...params, v.version],
        )
      : await db.query(
          'INSERT INTO mcp_services(tenant_id,user_id,agent_id,id,name,url,local_only,secret,catalog,grants,active) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING',
          params,
        );
    if (!result.rowCount) throw changed();
    await invalidate(db, id);
    if (v.migrate && v.active) await db.query('DELETE FROM mcp_upgrade WHERE ' + where, scope(o));
    await writeAudit(db, {
      tenantId: o.tenantId,
      actorType: 'user',
      actorId: o.userId,
      action: 'mcp.configure',
      targetType: 'mcp_service',
      targetId: id,
      outcome: 'success',
      metadata: {
        version: v.version + 1,
        enabled: v.active,
        sources: v.grants.inputs.length,
        direct: v.grants.allowText.length,
        migrate: v.migrate,
      },
    });
  });
  return { id };
}
async function invalidate(db: import('pg').PoolClient, id: string) {
  await db.query(
    "UPDATE mcp_invocations SET state='cancelled',payload=NULL,code=NULL WHERE service_id=$1 AND state='pending'",
    [id],
  );
}
export async function revoke(o: Owner, body: unknown, remove: boolean) {
  const v = parse(idVersion, body);
  await withTransaction(async (db) => {
    const sql = remove
      ? 'DELETE FROM mcp_services'
      : 'UPDATE mcp_services SET active=false,version=version+1';
    if (
      !(await db.query(sql + ' WHERE ' + where + ' AND id=$4 AND version=$5', [...scope(o), v.id, v.version]))
        .rowCount
    )
      throw changed();
    await invalidate(db, v.id);
    await writeAudit(db, {
      tenantId: o.tenantId,
      actorType: 'user',
      actorId: o.userId,
      action: remove ? 'mcp.remove' : 'mcp.disable',
      targetType: 'mcp_service',
      targetId: v.id,
      outcome: 'success',
    });
  });
  return { ok: true };
}
export async function manageInput(o: Owner, body: unknown) {
  const v = parse(
    z.union([
      z.object({ name: label, chat: z.boolean().default(false) }).strict(),
      z.object({ id: z.string().uuid() }).strict(),
    ]),
    body,
  );
  const id = 'id' in v ? v.id : newId(),
    token = randomBytes(32).toString('base64url');
  await withTransaction(async (db) => {
    if ('id' in v) {
      if (
        !(await db.query('DELETE FROM mcp_inputs WHERE ' + where + ' AND id=$4', [...scope(o), v.id]))
          .rowCount
      )
        throw changed();
      const affected = await db.query(
        "UPDATE mcp_services SET grants=jsonb_set(grants,'{inputs}',(grants->'inputs')-$4::text),version=version+1 WHERE " +
          where +
          " AND grants->'inputs' ? $4::text RETURNING id",
        [...scope(o), id],
      );
      for (const row of affected.rows) await invalidate(db, row.id);
    } else
      await db.query(
        'INSERT INTO mcp_inputs(tenant_id,user_id,agent_id,id,name,chat,token_hash) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [...scope(o), id, v.name, v.chat, hashArguments(['input', token])],
      );
    await writeAudit(db, {
      tenantId: o.tenantId,
      actorType: 'user',
      actorId: o.userId,
      action: 'input.' + ('id' in v ? 'remove' : 'create'),
      targetType: 'input',
      targetId: id,
      outcome: 'success',
    });
  });
  return 'id' in v ? { ok: true } : { id, token };
}

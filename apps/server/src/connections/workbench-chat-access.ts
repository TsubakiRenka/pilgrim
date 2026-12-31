import { z } from 'zod';
import type { WorkbenchChatPreferences } from '@pilgrim/contracts';
import { query, withTransaction } from '../db/pool.js';
import { writeAudit } from '../lib/audit.js';
import { hashArguments } from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';
import { parse } from '../http/validate.js';
import type { Owner } from '../plugins/private-ledger.js';
import { workbenchOrigin } from './workbench-expense.js';

export const scope = (o: Owner) => [o.tenantId, o.userId, o.agentId];
const form = z
  .object({
    natural: z.boolean(),
    qqBinding: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    version: z.number().int().nonnegative(),
  })
  .strict();
const conflict = () => AppError.conflict('VERSION_CONFLICT', '私聊授权或绑定已变化，请刷新后重新核对。');
export async function chatGrant(o: Owner) {
  const row = (
    await query<{
      natural: boolean;
      qq_binding: string | null;
      version: number;
      film: number | null;
      quick: string | null;
    }>(
      `
 SELECT COALESCE(p.natural_enabled,false) AS "natural", p.qq_binding,COALESCE(p.version,0) AS version,
        f.version AS film,w.token_cipher AS quick
 FROM users u JOIN agents a ON u.tenant_id=a.tenant_id AND a.id=$3
 LEFT JOIN workbench_chat_preferences p ON (p.tenant_id,p.user_id,p.agent_id)=(u.tenant_id,u.id,a.id)
 LEFT JOIN workbench_filmcam f ON (f.tenant_id,f.user_id,f.agent_id)=(u.tenant_id,u.id,a.id)
 LEFT JOIN workbench_connections w ON (w.tenant_id,w.user_id,w.agent_id)=(u.tenant_id,u.id,a.id)
 WHERE u.tenant_id=$1 AND u.id=$2 AND u.role='owner' AND u.disabled_at IS NULL
 AND a.archived_at IS NULL AND a.deleted_at IS NULL`,
      scope(o),
    )
  ).rows[0];
  if (!row) throw AppError.forbidden();
  return {
    natural: row.natural,
    qqBinding: row.qq_binding,
    version: row.version,
    fingerprint: hashArguments(['wb-chat', scope(o), workbenchOrigin(), row]),
  };
}
export async function qqPeers(o: Owner) {
  const rows = await query<{
    instance: string;
    label: string;
    peer: string;
    self: string;
    binding: string;
    identity: string;
    account: string;
    generation: string;
    connection: string | null;
  }>(
    `
 SELECT i.id AS instance,i.display_name AS label,i.config->>'selfId' AS self,
        COALESCE(NULLIF(i.config->>'accountKey',''),'main') AS account,i.platform_binding->>'connectionId' AS connection,
        b.id AS binding,b.updated_at::text AS generation,d.id AS identity,d.external_user_id AS peer
 FROM plugin_instances i JOIN plugin_installations p ON (p.tenant_id,p.id)=(i.tenant_id,i.installation_id)
 JOIN channel_agent_bindings b ON (b.tenant_id,b.plugin_instance_id)=(i.tenant_id,i.id)
 JOIN channel_identity_bindings d ON (d.tenant_id,d.plugin_instance_id)=(i.tenant_id,i.id)
 WHERE i.tenant_id=$1 AND d.user_id=$2 AND b.agent_id=$3 AND b.enabled AND i.enabled
 AND p.trust_level='first_party' AND p.plugin_id='qq-onebot' AND p.deleted_at IS NULL
 AND p.manifest->>'kind'='input_channel' AND p.manifest->'provides'->>'channel'='qq'
 ORDER BY i.id,d.id`,
    scope(o),
  );
  return rows.rows
    .filter((r) => /^[1-9]\d{4,14}$/.test(r.self) && /^[1-9]\d{4,14}$/.test(r.peer) && r.peer !== r.self)
    .map(({ label, ...r }) => ({
      ...r,
      key: hashArguments(['wb-qq-v1', scope(o), r]),
      label: label + ' · ' + r.peer + ' → ' + r.self,
    }));
}
export async function chatPreferences(o: Owner): Promise<WorkbenchChatPreferences> {
  const { natural, qqBinding, version } = await chatGrant(o);
  const peers = (await qqPeers(o)).map(({ key, label }) => ({ key, label }));
  return { natural, qqBinding, version, peers };
}
export async function changeChatPreferences(o: Owner, body: unknown) {
  const v = parse(form, body);
  if (v.qqBinding && !(await qqPeers(o)).some((p) => p.key === v.qqBinding)) throw conflict();
  await withTransaction(async (db) => {
    const params = [...scope(o), v.natural, v.qqBinding];
    const r =
      v.version === 0
        ? await db.query(
            `INSERT INTO workbench_chat_preferences(tenant_id,user_id,agent_id,natural_enabled,qq_binding)
     VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
            params,
          )
        : await db.query(
            `UPDATE workbench_chat_preferences SET natural_enabled=$4,qq_binding=$5,version=version+1
     WHERE tenant_id=$1 AND user_id=$2 AND agent_id=$3 AND version=$6`,
            [...params, v.version],
          );
    if (!r.rowCount) throw conflict();
    await writeAudit(db, {
      tenantId: o.tenantId,
      actorType: 'user',
      actorId: o.userId,
      action: 'workbench.chat.configure',
      targetType: 'agent',
      targetId: o.agentId,
      outcome: 'success',
      metadata: { natural: v.natural, qq: !!v.qqBinding },
    });
  });
  return { ok: true };
}

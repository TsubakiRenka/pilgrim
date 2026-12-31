import type { Owner } from '../plugins/private-ledger.js';
import { query } from '../db/pool.js';
import { hashArguments } from '../lib/crypto.js';
export const scope = (o: Owner) => [o.tenantId, o.userId, o.agentId];
export async function inputs(o: Owner) {
  return (
    await query<{ id: string; name: string; chat: boolean }>(
      'SELECT id,name,chat FROM mcp_inputs WHERE tenant_id=$1 AND user_id=$2 AND agent_id=$3 ORDER BY name',
      scope(o),
    )
  ).rows;
}

export async function privateSources(o: Owner) {
  const [issued, bound] = await Promise.all([inputs(o), qqPeers(o)]);
  return [...issued, ...bound.map(({ key: id, label: name, instance }) => ({ id, name, instance }))];
}
// Preserve the original domain separator so existing owner bindings remain valid.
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

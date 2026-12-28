import { getConfig } from '../config.js';
import type { PoolClient } from 'pg';
import { query, withTransaction } from '../db/pool.js';
import { writeAudit } from '../lib/audit.js';
import { encryptSecret, decryptSecret, sha256Hex, stableStringify } from '../lib/crypto.js';
import { newId } from '../lib/ids.js';
import { AppError } from '../lib/errors.js';

export type Data = Record<string, unknown>;
export interface Owner {
  tenantId: string;
  agentId: string;
  userId: string;
}
export interface Binding {
  instanceId: string;
  installationId: string;
  action: string;
  binding: string;
}
export interface Receipt {
  status: string;
  outputSummary: Data;
  errorCode: string | null;
}
export type Operation = Owner & Binding & { id: string; digest: string; args: Data };
const scope = (o: Owner) => [o.tenantId, o.agentId, o.userId];
const key = () => getConfig().APP_MASTER_KEY;
const conflict = () => AppError.conflict('VERSION_CONFLICT', '操作已过期、参数已变更或已处理，请刷新后重新核对。');
const aad = (o: Owner, id: string) => [...scope(o), id].join(':');

export function operationDigest(action: string, raw: Data) {
  // Q v1 canonical form. W binds the entire schema-validated argument object.
  let args = raw;
  if (action === 'qzone.post.create')
    args = { text: String(raw.text ?? '').trim(), mediaIds: raw.mediaIds ?? [], audience: raw.audience };
  if (action === 'qzone.comment.create')
    args = { postId: raw.postId, parentId: raw.parentId ?? null, text: raw.text };
  if (action === 'qzone.post.like') args = { postId: raw.postId };
  const normalize = (x: unknown): unknown =>
    typeof x === 'string'
      ? x.normalize('NFC')
      : Array.isArray(x)
        ? x.map(normalize)
        : x && typeof x === 'object'
          ? Object.fromEntries(
              Object.keys(x)
                .sort()
                .map((k) => [k, normalize((x as Data)[k])]),
            )
          : x;
  return sha256Hex(JSON.stringify({ version: 1, action, args: normalize(args) }));
}

export async function reserve(o: Owner, b: Binding, args: Data, requestKey: string, client?: PoolClient) {
  const id = newId(),
    digest = operationDigest(b.action, args);
  const cipher = encryptSecret(key(), JSON.stringify(args), aad(o, id));
  const exec = client ? client.query.bind(client) : query;
  const { rows } = await exec(
    `INSERT INTO private_plugin_operations
    (tenant_id,agent_id,user_id,id,instance_id,installation_id,action,binding,digest,request_key,payload_cipher)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
    ON CONFLICT (tenant_id,agent_id,user_id,request_key) DO UPDATE SET request_key=excluded.request_key
    WHERE private_plugin_operations.binding=excluded.binding AND private_plugin_operations.digest=excluded.digest
      AND private_plugin_operations.action=excluded.action AND private_plugin_operations.instance_id=excluded.instance_id
      AND private_plugin_operations.installation_id=excluded.installation_id
    RETURNING id,state,expires_at>now() AS live`,
    [...scope(o), id, b.instanceId, b.installationId, b.action, b.binding, digest, sha256Hex(requestKey), cipher],
  );
  if (!rows[0]) throw AppError.conflict('IDEMPOTENCY_CONFLICT', '操作编号与原始参数不匹配');
  if (rows[0].state === 'pending' && !rows[0].live) throw conflict();
  return { id: String(rows[0].id), state: String(rows[0].state), digest };
}

function decode(o: Owner, row: Data): Operation {
  const id = String(row.id),
    action = String(row.action);
  const args = JSON.parse(decryptSecret(key(), String(row.payload_cipher), aad(o, id)));
  if (operationDigest(action, args) !== row.digest) throw conflict();
  return {
    ...o,
    id,
    action,
    args,
    digest: String(row.digest),
    instanceId: String(row.instance_id),
    installationId: String(row.installation_id),
    binding: String(row.binding),
  };
}

const whereOwner = 'tenant_id=$1 AND agent_id=$2 AND user_id=$3';
export async function pending(o: Owner) {
  const { rows } = await query(
    `SELECT * FROM private_plugin_operations WHERE ${whereOwner}
    AND state='pending' AND expires_at>now() ORDER BY expires_at LIMIT 100`,
    scope(o),
  );
  return rows.map((row) => {
    const { id, action, args, digest, instanceId } = decode(o, row);
    return { id, action, args, digest, instanceId, expiresAt: row.expires_at };
  });
}

export async function receipt(o: Owner, id: string) {
  const { rows } = await query(
    `SELECT state,result_cipher,expires_at<=now() AS expired,decided_at < now()-interval '1 minute' AS stale
    FROM private_plugin_operations WHERE ${whereOwner} AND id=$4`,
    [...scope(o), id],
  );
  const row = rows[0];
  if (!row) throw AppError.notFound();
  // A crashed worker may already have submitted the operation. Never reclaim it.
  return {
    id,
    state:
      row.state === 'pending' && row.expired
        ? 'expired'
        : row.state === 'running' && row.stale
          ? 'unknown_external_outcome'
          : row.state,
    result: row.result_cipher ? JSON.parse(decryptSecret(key(), row.result_cipher, aad(o, id) + ':result')) : null,
  };
}

export async function decide(
  o: Owner,
  id: string,
  digest: string,
  approve: boolean,
  dispatch: (op: Operation) => Promise<Receipt>,
) {
  const claimed = await withTransaction(async (c) => {
    const { rows } = await c.query(
      `SELECT * FROM private_plugin_operations WHERE ${whereOwner}
      AND id=$4 AND digest=$5 AND state='pending' AND expires_at>now() FOR UPDATE`,
      [...scope(o), id, digest],
    );
    if (!rows[0]) {
      const matched = await c.query(
        `SELECT 1 FROM private_plugin_operations WHERE ${whereOwner} AND id=$4 AND digest=$5`,
        [...scope(o), id, digest],
      );
      if (!matched.rowCount) throw conflict();
      return null;
    }
    const op = decode(o, rows[0]);
    await c.query(
      `UPDATE private_plugin_operations SET state=$2,decided_at=now(),payload_cipher=NULL WHERE id=$1`,
      [id, approve ? 'running' : 'cancelled'],
    );
    await writeAudit(c, {
      tenantId: o.tenantId,
      actorType: 'user',
      actorId: o.userId,
      targetId: id,
      targetType: 'plugin_operation',
      action: approve ? 'plugin.operation.confirm' : 'plugin.operation.cancel',
      outcome: 'success',
      metadata: { action: op.action, digest },
    });
    return op;
  });
  if (!claimed) {
    const prior = await receipt(o, id);
    if (prior.state === 'pending') throw conflict();
    return prior;
  }
  if (!approve) return { id, state: 'cancelled', result: null };
  let result: Receipt;
  try {
    result = await dispatch(claimed);
  } catch {
    result = { status: 'unknown_external_outcome', errorCode: 'DISPATCH_UNCERTAIN', outputSummary: {} };
  }
  const state = ['succeeded', 'failed'].includes(result.status) ? result.status : 'unknown_external_outcome';
  const cipher = encryptSecret(key(), stableStringify(result), aad(o, id) + ':result');
  await query(
    `UPDATE private_plugin_operations SET state=$2,result_cipher=$3,finished_at=now()
    WHERE id=$1 AND state='running'`,
    [id, state, cipher],
  );
  return { id, state, result };
}

export async function assertLiveApproval(op: Operation) {
  const r = await query(
    `SELECT 1 FROM private_plugin_operations WHERE ${whereOwner}
    AND id=$4 AND instance_id=$5 AND installation_id=$6 AND action=$7 AND digest=$8 AND binding=$9
    AND state='running' AND decided_at IS NOT NULL AND expires_at>now() AND dispatched_at IS NULL`,
    [...scope(op), op.id, op.instanceId, op.installationId, op.action, op.digest, op.binding],
  );
  if (!r.rowCount) throw AppError.forbidden('审批已失效');
}

// The bridge itself must also claim once. A plugin may emit several host RPCs.
export async function claimBridge(op: Operation) {
  const r = await query(
    `UPDATE private_plugin_operations SET dispatched_at=now() WHERE ${whereOwner}
    AND id=$4 AND instance_id=$5 AND installation_id=$6 AND action=$7 AND digest=$8 AND binding=$9
    AND state='running' AND decided_at IS NOT NULL AND expires_at>now() AND dispatched_at IS NULL RETURNING id`,
    [...scope(op), op.id, op.instanceId, op.installationId, op.action, op.digest, op.binding],
  );
  if (!r.rowCount) throw conflict();
}

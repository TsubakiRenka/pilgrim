import { query } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import { camelRows, camelRow } from '../lib/mapper.js';
import { AppError } from '../lib/errors.js';

const DEFAULT_INVARIANTS = [
  '尊重用户自主权与可退出权',
  '区分事实、用户陈述、推断与模型生成',
  '不绕过权限与安全策略',
  '不泄露用户隐私与系统秘密',
];

const IDENTITY_COLUMNS = `id, tenant_id, agent_id, version, display_name, background,
  core_values, personality_traits, self_concept, invariants, source_proposal_id,
  created_at, updated_at`;

/** 幂等创建 v1 身份（setup 后首次访问/迁移回填的兜底）。 */
export async function ensureIdentity(tenantId: string, agentId: string): Promise<void> {
  const agent = await query<{ name: string }>(
    `SELECT name FROM agents WHERE id=$1 AND tenant_id=$2`,
    [agentId, tenantId],
  );
  const name = agent.rows[0]?.name ?? '陪伴者';
  await query(
    `INSERT INTO identity_snapshots(id, tenant_id, agent_id, version, display_name, invariants)
     SELECT $1,$2,$3,1,$4,$5::jsonb
     WHERE NOT EXISTS (SELECT 1 FROM identity_snapshots WHERE agent_id=$3 AND version=1)
     ON CONFLICT (agent_id, version) DO NOTHING`,
    [newId(), tenantId, agentId, name, JSON.stringify(DEFAULT_INVARIANTS)],
  );
}

export async function getCurrentIdentity(tenantId: string, agentId: string) {
  await ensureIdentity(tenantId, agentId);
  const { rows } = await query(
    `SELECT ${IDENTITY_COLUMNS} FROM identity_snapshots
     WHERE tenant_id=$1 AND agent_id=$2 AND deleted_at IS NULL
     ORDER BY version DESC LIMIT 1`,
    [tenantId, agentId],
  );
  if (!rows[0]) throw AppError.notFound('身份快照不存在');
  return camelRow(rows[0]);
}

export async function listIdentityVersions(tenantId: string, agentId: string) {
  const { rows } = await query(
    `SELECT ${IDENTITY_COLUMNS} FROM identity_snapshots
     WHERE tenant_id=$1 AND agent_id=$2 AND deleted_at IS NULL
     ORDER BY version DESC`,
    [tenantId, agentId],
  );
  return camelRows(rows);
}

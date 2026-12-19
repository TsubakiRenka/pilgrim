import { query } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import { camelRows, camelRow } from '../lib/mapper.js';
import { AppError } from '../lib/errors.js';

export const DEFAULT_INVARIANTS = [
  '尊重用户自主权与可退出权',
  '区分事实、用户陈述、推断与模型生成',
  '不绕过权限与安全策略',
  '不泄露用户隐私与系统秘密',
];

/** 统一身份字段集（覆盖 builder 当前使用的字段以及人设卡扩展字段）。 */
export const IDENTITY_COLUMNS = `id, tenant_id, agent_id, version, display_name, avatar_url, tagline, background,
  core_values, personality_traits, self_concept, speaking_style, boundaries, scene_tones, invariants,
  source_proposal_id, created_at, updated_at`;

/**
 * 幂等创建 v1 身份（唯一实现）：保留 builder 需要的 avatar_url/tagline 初始化字段，
 * 避免 setup 后首次访问/迁移回填时出现两套不同默认值。
 */
export async function ensureIdentity(tenantId: string, agentId: string): Promise<void> {
  const agent = await query<{ name: string; avatar_url: string | null; tagline: string | null }>(
    `SELECT name, avatar_url, tagline FROM agents WHERE id=$1 AND tenant_id=$2`,
    [agentId, tenantId],
  );
  const name = agent.rows[0]?.name ?? '陪伴者';
  await query(
    `INSERT INTO identity_snapshots(id, tenant_id, agent_id, version, display_name, avatar_url, tagline, background, invariants)
     SELECT $1,$2,$3,1,$4,$5,$6,'',$7::jsonb
     WHERE NOT EXISTS (SELECT 1 FROM identity_snapshots WHERE agent_id=$3 AND version=1)
     ON CONFLICT (agent_id, version) DO NOTHING`,
    [
      newId(),
      tenantId,
      agentId,
      name,
      agent.rows[0]?.avatar_url ?? null,
      agent.rows[0]?.tagline ?? '',
      JSON.stringify(DEFAULT_INVARIANTS),
    ],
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
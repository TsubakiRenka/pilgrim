import { createHash } from 'node:crypto';
import { query } from '../db/pool.js';

export interface ContextReuseScope {
  tenantId: string;
  userId?: string | null;
  agentId?: string | null;
  audience: 'private' | 'group';
  authorizationVersion: string;
  sourceVersion: string;
  taskType: string;
  model: string;
  templateVersion?: string;
}

/** 缓存键必须区分租户/用户/伙伴/场合/授权版本/来源版本/任务/模型/提示模板。 */
export function buildContextReuseCacheKey(scope: ContextReuseScope): string {
  const canonical = {
    tenantId: scope.tenantId,
    userId: scope.userId ?? null,
    agentId: scope.agentId ?? null,
    audience: scope.audience,
    authorizationVersion: scope.authorizationVersion,
    sourceVersion: scope.sourceVersion,
    taskType: scope.taskType,
    model: scope.model,
    templateVersion: scope.templateVersion ?? 'v1',
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export async function getContextReuseCache<T = unknown>(
  scope: ContextReuseScope,
  now: Date = new Date(),
): Promise<T | null> {
  const key = buildContextReuseCacheKey(scope);
  const res = await query<{ payload: T; expires_at: Date | null }>(
    `SELECT payload, expires_at FROM context_reuse_cache
     WHERE cache_key=$1 AND tenant_id=$2
       AND authorization_version=$3 AND source_version=$4
       AND task_type=$5 AND model=$6 AND template_version=$7`,
    [
      key,
      scope.tenantId,
      scope.authorizationVersion,
      scope.sourceVersion,
      scope.taskType,
      scope.model,
      scope.templateVersion ?? 'v1',
    ],
  );
  const row = res.rows[0];
  if (!row) return null;
  if (row.expires_at && new Date(row.expires_at).getTime() <= now.getTime()) return null;
  return row.payload;
}

export async function putContextReuseCache(
  scope: ContextReuseScope,
  payload: unknown,
  expiresAt?: Date | null,
): Promise<string> {
  const key = buildContextReuseCacheKey(scope);
  await query(
    `INSERT INTO context_reuse_cache(
       cache_key, tenant_id, user_id, agent_id, audience, authorization_version,
       source_version, task_type, model, template_version, payload, expires_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12)
     ON CONFLICT (cache_key) DO UPDATE SET payload=EXCLUDED.payload, expires_at=EXCLUDED.expires_at, created_at=now()`,
    [
      key,
      scope.tenantId,
      scope.userId ?? null,
      scope.agentId ?? null,
      scope.audience,
      scope.authorizationVersion,
      scope.sourceVersion,
      scope.taskType,
      scope.model,
      scope.templateVersion ?? 'v1',
      JSON.stringify(payload),
      expiresAt ?? null,
    ],
  );
  return key;
}

/** 撤权/删除/来源变化后立即失效对应权限范围的缓存。 */
export async function invalidateContextReuseCache(scope: {
  tenantId: string;
  userId?: string | null;
  agentId?: string | null;
  audience?: 'private' | 'group';
}): Promise<number> {
  const conds = [`tenant_id=$1`];
  const params: unknown[] = [scope.tenantId];
  if (scope.userId !== undefined) {
    params.push(scope.userId);
    conds.push(`(user_id=$${params.length} OR user_id IS NULL)`);
  }
  if (scope.agentId !== undefined) {
    params.push(scope.agentId);
    conds.push(`(agent_id=$${params.length} OR agent_id IS NULL)`);
  }
  if (scope.audience) {
    params.push(scope.audience);
    conds.push(`audience=$${params.length}`);
  }
  const res = await query(`DELETE FROM context_reuse_cache WHERE ${conds.join(' AND ')}`, params);
  return res.rowCount ?? 0;
}
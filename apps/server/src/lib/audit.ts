import type pg from 'pg';
import { newId, isUuid } from './ids.js';

export type AuditOutcome = 'success' | 'denied' | 'failure';
export type ActorType = 'user' | 'agent_runtime' | 'worker' | 'admin' | 'system';

export interface AuditInput {
  tenantId: string;
  actorType: ActorType;
  actorId: string;
  action: string;
  targetType: string;
  targetId?: string | null;
  decisionId?: string | null;
  outcome: AuditOutcome;
  reasonCode?: string | null;
  correlationId?: string | null;
  metadata?: Record<string, unknown>;
}

type Queryable = Pick<pg.Pool, 'query'> | Pick<pg.PoolClient, 'query'>;

/**
 * 写审计记录。metadata 必须先脱敏：不得包含密码、token、API Key、完整消息原文。
 * 可在业务事务内调用（传入事务 client），保证状态变更与审计原子提交。
 */
export async function writeAudit(db: Queryable, input: AuditInput): Promise<string> {
  const id = newId();
  await db.query(
    `INSERT INTO audit_records(
       id, tenant_id, actor_type, actor_id, action, target_type, target_id,
       decision_id, outcome, reason_code, correlation_id, metadata_redacted
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [
      id,
      input.tenantId,
      input.actorType,
      input.actorId,
      input.action,
      input.targetType,
      input.targetId ?? null,
      input.decisionId ?? null,
      input.outcome,
      input.reasonCode ?? null,
      // 防御其他调用方：correlation_id 为 uuid 列，非 UUID 一律写 NULL（A5）。
      isUuid(input.correlationId) ? input.correlationId : null,
      JSON.stringify(input.metadata ?? {}),
    ],
  );
  return id;
}

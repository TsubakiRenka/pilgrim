import { withTransaction } from '../db/pool.js';
import { writeAudit } from '../lib/audit.js';
import { appendEvent } from '../events/outbox.js';
import { isUuid } from '../lib/ids.js';
import { createMemoryCandidate } from './proposal-service.js';

/** M5.6：反馈闭环只处理这四种终态（unknown_external_outcome 不进入反馈）。 */
export const FEEDBACK_TERMINAL_STATES = ['succeeded', 'failed', 'timed_out', 'cancelled'] as const;
export type FeedbackTerminalState = (typeof FEEDBACK_TERMINAL_STATES)[number];

export function isFeedbackTerminalState(state: string): state is FeedbackTerminalState {
  return (FEEDBACK_TERMINAL_STATES as readonly string[]).includes(state);
}

const SECRET_PATTERNS: { re: RegExp; replacement: string }[] = [
  { re: /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, replacement: 'Bearer [REDACTED]' },
  { re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, replacement: '[REDACTED]' },
  { re: /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{6,}\b/g, replacement: '[REDACTED]' },
  {
    re: /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|authorization)\s*[:=]\s*["']?[^\s"',;]+/gi,
    replacement: '$1=[REDACTED]',
  },
  { re: /\/\/[^/\s:@]+:[^/\s@]+@/g, replacement: '//[REDACTED]@' },
];

/**
 * 反馈摘要脱敏（纯函数）：
 * - 去除令牌/密钥/URL 凭据；
 * - 去掉控制字符与多余空白；
 * - 超长截断并加省略号。
 * 绝不用于保留工具原始输出或整页网页文本。
 */
export function sanitizeFeedbackText(value: unknown, maxLength = 300): string {
  if (typeof value !== 'string') return '';
  let out = value.slice(0, 4000);
  for (const p of SECRET_PATTERNS) out = out.replace(p.re, p.replacement);
  out = out.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (out.length > maxLength) {
    out = `${out.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
  }
  return out;
}

export interface ActionFeedbackMemory {
  content: string;
  memoryType: 'procedural';
  provenanceType: 'tool_result';
  evidenceRefs: string[];
  confidence: number;
}

/**
 * 由工具名 + 终态 + 错误码构造低置信度记忆候选摘要：
 * 不包含 arguments、原始 outputSummary、网页正文或任何凭据。
 */
export function buildActionFeedbackMemory(
  action: { actionId: string; toolName: string; status: FeedbackTerminalState; errorCode?: string | null },
  resultId?: string | null,
): ActionFeedbackMemory {
  const tool = sanitizeFeedbackText(action.toolName, 60) || 'unknown_tool';
  // 取 UUID 末尾随机位：v7 ID 的时间前缀相同，不能用前 8 位做摘要去重。
  const shortAction = action.actionId.slice(-8);
  const shortResult = resultId ? resultId.slice(-8) : 'none';
  const code = sanitizeFeedbackText(action.errorCode ?? 'UNKNOWN', 60) || 'UNKNOWN';
  let content: string;
  switch (action.status) {
    case 'succeeded':
      content = `工具 ${tool} 执行成功（动作 ${shortAction}，结果 ${shortResult}）。`;
      break;
    case 'timed_out':
      content = `工具 ${tool} 执行超时（动作 ${shortAction}，错误码 ${code}，结果 ${shortResult}）。`;
      break;
    case 'cancelled':
      content = `工具 ${tool} 执行已取消（动作 ${shortAction}）。`;
      break;
    default:
      content = `工具 ${tool} 执行失败（动作 ${shortAction}，错误码 ${code}，结果 ${shortResult}）。`;
  }
  return {
    content: sanitizeFeedbackText(content, 240),
    memoryType: 'procedural',
    provenanceType: 'tool_result',
    evidenceRefs: resultId ? [resultId] : [action.actionId],
    confidence: 0.35,
  };
}

/**
 * 失败归因（纯函数）：权限类 / 资源类失败可提出 goal.transition_proposed（仅事件 + 审计，不直接改 Goal 状态）。
 */
export function classifyFailureForGoal(errorCode: string | null | undefined): 'permission' | 'resource' | null {
  if (!errorCode) return null;
  const code = errorCode.toUpperCase();
  if (
    ['POLICY_DENIED', 'CONSENT_REQUIRED', 'CONSENT_EXPIRED', 'FORBIDDEN', 'UNAUTHENTICATED'].includes(code)
  ) {
    return 'permission';
  }
  if (
    [
      'PROVIDER_TIMEOUT',
      'PROVIDER_UNAVAILABLE',
      'EXECUTING_TIMEOUT',
      'EXTERNAL_TIMEOUT',
      'EXPIRED',
      'RATE_LIMITED',
      'QUOTA_EXCEEDED',
      'NETWORK_ERROR',
    ].includes(code)
  ) {
    return 'resource';
  }
  return null;
}

interface ActionFeedbackRow {
  id: string;
  agent_id: string;
  user_id: string;
  tool_name: string;
  state: string;
  version: number;
  goal_id: string | null;
  result_id: string | null;
  result_status: string | null;
  error_code: string | null;
}

export interface ApplyActionFeedbackResult {
  applied: boolean;
  duplicate?: boolean;
  skipped?: 'invalid_action' | 'not_found' | 'non_terminal';
  memoryId?: string | null;
  conflicted?: boolean;
  goalId?: string | null;
  goalEvidenceAdded?: boolean;
}

/**
 * M5.6 任务 1.1：消费 action 终态反馈（由 jobs/handlers.ts 的 feedback.apply 调用）。
 * - 全程单事务；事务内不做 LLM/网络调用；
 * - 幂等：advisory lock + events(tenant_id, idempotency_key='feedback:<actionId>') 去重；
 * - 写一条 memory_records 候选（procedural / tool_result / candidate，source_refs=[actionId]）；
 * - 关联 Goal：成功/失败/超时/取消均追加 ActionResult id 到 evidence_refs，并写 goal.evidence_added 事件；
 * - 权限/资源类失败额外写 goal.transition_proposed 事件 + 审计，不直接 UPDATE Goal 状态。
 */
export async function applyActionFeedback(
  tenantId: string,
  agentId: string,
  userId: string,
  actionId: string,
  correlationId?: string | null,
  goalIdHint?: string | null,
): Promise<ApplyActionFeedbackResult> {
  if (!isUuid(actionId)) return { applied: false, skipped: 'invalid_action' };

  return withTransaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `feedback:${tenantId}:${actionId}`,
    ]);

    const prior = await client.query(
      `SELECT 1 FROM events WHERE tenant_id=$1 AND idempotency_key=$2 LIMIT 1`,
      [tenantId, `feedback:${actionId}`],
    );
    if (prior.rows[0]) return { applied: false, duplicate: true };

    const { rows } = await client.query<ActionFeedbackRow>(
      `SELECT a.id, a.agent_id, a.user_id, a.tool_name, a.state, a.version, a.goal_id,
              ar.id AS result_id, ar.status AS result_status, ar.error_code
       FROM action_requests a
       LEFT JOIN LATERAL (
         SELECT id, status, error_code FROM action_results
         WHERE action_request_id=a.id AND tenant_id=a.tenant_id
         ORDER BY created_at DESC LIMIT 1
       ) ar ON true
       WHERE a.id=$1 AND a.tenant_id=$2`,
      [actionId, tenantId],
    );
    const action = rows[0];
    if (!action || action.agent_id !== agentId || action.user_id !== userId) {
      return { applied: false, skipped: 'not_found' };
    }
    if (!isFeedbackTerminalState(action.state)) {
      return { applied: false, skipped: 'non_terminal' };
    }

    const status = action.state;
    const feedback = buildActionFeedbackMemory(
      { actionId, toolName: action.tool_name, status, errorCode: action.error_code },
      action.result_id,
    );
    const mem = await createMemoryCandidate(client, {
      tenantId,
      agentId,
      userId,
      content: feedback.content,
      memoryType: feedback.memoryType,
      evidenceRefs: feedback.evidenceRefs,
      provenanceType: feedback.provenanceType,
      sourceRefs: [actionId],
      confidence: feedback.confidence,
    });

    // Goal 关联：优先 Job payload 携带的 goalId，其次 action_requests.goal_id。
    const goalId = isUuid(goalIdHint ?? '') ? goalIdHint! : action.goal_id;
    let goalEvidenceAdded = false;
    let goalVersion = 0;
    if (isUuid(goalId ?? '')) {
      const g = await client.query<{
        id: string;
        version: number;
        evidence_refs: string[];
      }>(
        `SELECT id, version, evidence_refs FROM goals
         WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND deleted_at IS NULL
           AND (user_id=$4 OR user_id IS NULL)
         FOR UPDATE`,
        [goalId, tenantId, agentId, userId],
      );
      const goal = g.rows[0];
      if (goal) {
        goalVersion = goal.version;
        const evidenceRef = action.result_id ?? actionId;
        const existing = Array.isArray(goal.evidence_refs) ? goal.evidence_refs : [];
        if (!existing.includes(evidenceRef)) {
          const upd = await client.query<{ version: number }>(
            `UPDATE goals
             SET evidence_refs = evidence_refs || to_jsonb($3::text), version=version+1, updated_at=now()
             WHERE id=$1 AND tenant_id=$2
             RETURNING version`,
            [goalId, tenantId, evidenceRef],
          );
          goalVersion = upd.rows[0]?.version ?? goal.version + 1;
          goalEvidenceAdded = true;
          await appendEvent(client, {
            tenantId,
            agentId,
            userId,
            correlationId: correlationId ?? null,
            eventType: 'goal.evidence_added',
            aggregateType: 'goal',
            aggregateId: goalId!,
            aggregateVersion: goalVersion,
            idempotencyKey: `feedback-goal-evidence:${actionId}`,
            payload: {
              actionId,
              resultId: action.result_id,
              status,
              toolName: action.tool_name,
              evidenceRef,
            },
          });
        }

        if (status !== 'succeeded') {
          const category = classifyFailureForGoal(action.error_code);
          if (category) {
            await appendEvent(client, {
              tenantId,
              agentId,
              userId,
              correlationId: correlationId ?? null,
              eventType: 'goal.transition_proposed',
              aggregateType: 'goal',
              aggregateId: goalId!,
              aggregateVersion: goalVersion,
              idempotencyKey: `feedback-goal-transition-proposed:${actionId}`,
              payload: {
                goalId,
                proposedState: 'blocked',
                category,
                reasonCode: action.error_code,
                actionId,
                resultId: action.result_id,
                toolName: action.tool_name,
              },
            });
            await writeAudit(client, {
              tenantId,
              actorType: 'system',
              actorId: 'worker',
              action: 'feedback.goal_transition_proposed',
              targetType: 'goal',
              targetId: goalId!,
              outcome: 'success',
              reasonCode: action.error_code ?? undefined,
              correlationId: correlationId ?? null,
              metadata: { actionId, category, proposedState: 'blocked' },
            });
          }
        }
      }
    }

    await writeAudit(client, {
      tenantId,
      actorType: 'system',
      actorId: 'worker',
      action: 'feedback.apply',
      targetType: 'action_request',
      targetId: actionId,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: {
        status,
        memoryId: mem?.id ?? null,
        conflicted: mem?.conflicted ?? false,
        goalId: goalId ?? null,
        goalEvidenceAdded,
      },
    });
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'feedback.applied',
      aggregateType: 'action_request',
      aggregateId: actionId,
      aggregateVersion: Math.max(1, action.version),
      idempotencyKey: `feedback:${actionId}`,
      payload: {
        status,
        resultId: action.result_id,
        memoryId: mem?.id ?? null,
        conflicted: mem?.conflicted ?? false,
        goalId: goalId ?? null,
        goalEvidenceAdded,
      },
    });

    return {
      applied: true,
      memoryId: mem?.id ?? null,
      conflicted: mem?.conflicted ?? false,
      goalId: goalId ?? null,
      goalEvidenceAdded,
    };
  });
}
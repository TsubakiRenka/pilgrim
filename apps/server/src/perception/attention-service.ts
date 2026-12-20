/**
 * Phase 6：感知注意力规则基线（旧指引 §10.1）。
 * - 纯规则 0..1 评分（显式指令、问题、媒体、目标/兴趣线索、重复与短噪声扣分）；
 * - 评估结果写 observations.attention_*，高分 observation 可排队 M6 主动消息（执行时仍走既有设置/关系/频控门禁）；
 * - 规则分只用于调度/排序，不当作事实；不调用 LLM，不写 knowledge/identity。
 */
import { query, withTransaction } from '../db/pool.js';
import { AppError } from '../lib/errors.js';
import { newId, isUuid } from '../lib/ids.js';
import { writeAudit } from '../lib/audit.js';
import { attentionBehaviorDedupeKey } from '../domain/behavior-rules.js';
import { intakeBehaviorCandidateInTx } from '../domain/behavior-service.js';

export interface ObservationLike {
  id?: string;
  modality: string;
  observationType?: string | null;
  text: string;
  createdAt?: Date | string | null;
}

export interface SalienceResult {
  score: number;
  reason: string;
  matched: string[];
}

const EXPLICIT_RE = /(^@|@\S+|请记住|记住我|我要你|帮我|提醒我|别忘|重点|务必|please\s+remember)/i;
const QUESTION_RE = /[?？]|什么|为什么|怎么|如何|哪[里儿个]|吗[？?]?$/;
const INTEREST_RE = /(目标|计划|梦想|想要|希望|习惯|喜欢|爱上|兴趣|正在学|长期|以后想)/;
const NOISE_RE = /^(嗯+|哦+|啊+|好+|ok|好的|收到|哈哈哈+)[。.!！]*$/i;

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, Math.round(n * 1000) / 1000));
}

/** 纯函数规则评分，便于单测与回放。 */
export function computeObservationSalience(input: ObservationLike & { recentDuplicate?: boolean }): SalienceResult {
  let score = 0.15;
  const matched: string[] = [];
  const text = String(input.text ?? '').trim();
  const modality = String(input.modality ?? 'text');

  if (EXPLICIT_RE.test(text)) {
    score += 0.3;
    matched.push('explicit_or_command');
    // 显式 @/指令/“请记住”属于高优先调度候选（上限不超过 1；重复与噪声仍会扣分）。
    if (!input.recentDuplicate) score = Math.max(score, 0.75);
  }
  if (QUESTION_RE.test(text)) {
    score += 0.15;
    matched.push('question');
  }
  if (modality === 'image' || modality === 'audio' || modality === 'video') {
    score += 0.25;
    matched.push(`media:${modality}`);
  }
  if (INTEREST_RE.test(text)) {
    score += 0.2;
    matched.push('goal_or_interest_cue');
  }
  if (input.recentDuplicate) {
    score -= 0.45;
    matched.push('duplicate_recent');
  }
  if (text.length === 0 || NOISE_RE.test(text) || (text.length <= 2 && !matched.includes('explicit_or_command'))) {
    score -= 0.2;
    matched.push('low_information');
  }
  const finalScore = clamp01(score);
  const reason = matched.length ? matched.join('+') : 'baseline';
  return { score: finalScore, reason, matched };
}

export function proactiveThreshold(): number {
  const raw = process.env.ATTENTION_PROACTIVE_THRESHOLD;
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : 0.75;
}

interface ObservationRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  user_id: string | null;
  modality: string;
  observation_type: string | null;
  content: unknown;
  created_at: Date;
  attention_score: number | null;
  attention_reason: string | null;
  attention_evaluated_at: Date | null;
  source_ref: string | null;
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (content && typeof content === 'object') {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text;
    if (typeof obj.transcript === 'string') return obj.transcript;
    if (typeof obj.summary === 'string') return obj.summary;
  }
  return '';
}

/**
 * 评估一条观察（幂等：已评估直接返回既有分数）。
 * 可由 Job attention.observation 调用，或按 messageId 查找 chat observation。
 */
export async function evaluateObservationAttention(
  tenantId: string,
  agentId: string,
  messageOrObservationId: string,
  correlationId?: string | null,
  now: Date = new Date(),
): Promise<{ evaluated: boolean; score: number | null; reason: string | null; proactiveQueued: boolean; observationId: string | null }> {
  if (!isUuid(tenantId) || !isUuid(agentId) || !isUuid(messageOrObservationId)) {
    throw AppError.validation('注意力评估缺少合法 tenantId/agentId/observationId');
  }
  const found = await query<ObservationRow>(
    `SELECT id, tenant_id, agent_id, user_id, modality, observation_type, content, created_at,
            attention_score, attention_reason, attention_evaluated_at, source_ref
     FROM observations
     WHERE tenant_id=$1 AND agent_id=$2 AND (id=$3::uuid OR source_ref=$4::text)
     ORDER BY created_at DESC LIMIT 1`,
    [tenantId, agentId, messageOrObservationId, messageOrObservationId],
  );
  const obs = found.rows[0];
  if (!obs) return { evaluated: false, score: null, reason: null, proactiveQueued: false, observationId: null };
  if (obs.attention_evaluated_at) {
    return {
      evaluated: true,
      score: obs.attention_score === null ? null : Number(obs.attention_score),
      reason: obs.attention_reason,
      proactiveQueued: false,
      observationId: obs.id,
    };
  }

  const text = extractText(obs.content);
  const dupRes = await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM observations
     WHERE tenant_id=$1 AND agent_id=$2 AND id<>$3
       AND created_at >= $4 AND created_at <= $5
       AND content->>'text' = $6`,
    [
      tenantId,
      agentId,
      obs.id,
      new Date(new Date(obs.created_at).getTime() - 2 * 60 * 60 * 1000),
      new Date(new Date(obs.created_at).getTime() + 2 * 60 * 60 * 1000),
      text,
    ],
  );
  const recentDuplicate = (dupRes.rows[0]?.n ?? 0) > 0;
  const salience = computeObservationSalience({
    id: obs.id,
    modality: obs.modality,
    observationType: obs.observation_type,
    text,
    createdAt: obs.created_at,
    recentDuplicate,
  });

  let queued = false;
  await withTransaction(async (client) => {
    const upd = await client.query(
      `UPDATE observations
       SET attention_score=$4, attention_reason=$5, attention_evaluated_at=$6
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND attention_evaluated_at IS NULL`,
      [obs.id, tenantId, agentId, salience.score, salience.reason, now],
    );
    if ((upd.rowCount ?? 0) === 0) return;
    await writeAudit(client, {
      tenantId,
      actorType: 'system',
      actorId: 'perception.attention',
      action: 'observation.attention_evaluated',
      targetType: 'observation',
      targetId: obs.id,
      outcome: 'success',
      correlationId: isUuid(correlationId) ? correlationId : null,
      metadata: { score: salience.score, reason: salience.reason, modality: obs.modality, agentId },
    });
    // M11：高分观察只创建 contact 候选（不直接入队 proactive.message）；
    // 是否联系由 behavior.decide 按设置/关系/静默/同意/频控/预算统一判定。
    if (salience.score >= proactiveThreshold() && obs.user_id && isUuid(obs.user_id)) {
      const intake = await intakeBehaviorCandidateInTx(client, {
        tenantId,
        agentId,
        userId: obs.user_id,
        visibilityScope: 'private',
        purpose: 'contact',
        triggerKind: 'attention',
        triggerType: 'observation_attention',
        triggerRef: { observation_id: obs.id },
        subjectType: 'observation',
        subjectId: obs.id,
        dedupeKey: attentionBehaviorDedupeKey(obs.id),
        eventDepth: 0,
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000),
        nextReviewAt: null,
        now,
      });
      queued = intake.jobEnqueued;
    }
  });

  return {
    evaluated: true,
    score: salience.score,
    reason: salience.reason,
    proactiveQueued: queued,
    observationId: obs.id,
  };
}

/** 供路由/任务测试用的稳定 ID 生成（不涉及数据）。 */
export function newAttentionAuditId(): string {
  return newId();
}
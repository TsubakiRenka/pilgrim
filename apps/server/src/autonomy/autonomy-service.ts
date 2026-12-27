import { createHash } from 'node:crypto';
import type { EvaluateAttentionInput, AutonomyEventType } from '@pilgrim/contracts';
import { getPool, query, withTransaction } from '../db/pool.js';
import { newId, isUuid } from '../lib/ids.js';
import { AppError } from '../lib/errors.js';
import { writeAudit } from '../lib/audit.js';
import { appendEvent } from '../events/outbox.js';
import { appendObservationCreatedEvent } from '../events/observation-events.js';
import { enqueueJob } from '../jobs/queue.js';
import { createProposal, createProposalInTx } from '../domain/proposal-service.js';
import { encodeAttributionTags } from '../domain/memory-quality-service.js';

export const MAX_EVENT_DEPTH = 4;
export const ATTENTION_COOLDOWN_MS = 15 * 60 * 1000;
export const ATTENTION_HOURLY_CAP = 20;

export interface AttentionEvaluation {
  id: string;
  tenantId: string;
  agentId: string;
  eventType: string;
  dedupeKey: string;
  decision: 'accepted' | 'skipped';
  reason: string | null;
  proposalIds: string[];
}

function attentionSafetyNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function slugTopicKey(raw: unknown, fallbackSeed: string): string {
  if (typeof raw === 'string') {
    const cleaned = raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_.-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 52);
    if (cleaned.length >= 2) return cleaned;
  }
  return `topic-${sha256(fallbackSeed).slice(0, 16)}`;
}

async function resolveAttentionUser(tenantId: string, agentId: string, userId: string | null): Promise<string> {
  if (isUuid(userId)) {
    const u = await query(`SELECT id FROM users WHERE id=$1 AND tenant_id=$2`, [userId, tenantId]);
    if (u.rows[0]) return String(u.rows[0].id);
  }
  const fallback = await query<{ id: string }>(
    `SELECT id FROM users WHERE tenant_id=$1 ORDER BY (role='owner') DESC, created_at ASC LIMIT 1`,
    [tenantId],
  );
  if (!fallback.rows[0]) throw new AppError('NOT_FOUND', '租户缺少用户，无法生成注意力提案');
  const a = await query(`SELECT id FROM agents WHERE id=$1 AND tenant_id=$2`, [agentId, tenantId]);
  if (!a.rows[0]) throw new AppError('AGENT_NOT_FOUND', '伙伴不存在');
  return fallback.rows[0].id;
}

/**
 * Phase 5c 注意力评估：事件深度上限 + dedupe + 同类冷却 + 每小时上限 + 每日用量预算 + 关系状态门禁；
 * 通过时只生成待用户审批的兴趣提案，绝不直接修改 identity / goals。
 */
export async function evaluateAttention(
  tenantId: string,
  agentId: string,
  userId: string | null,
  input: EvaluateAttentionInput,
  correlationId?: string | null,
): Promise<AttentionEvaluation> {
  const cfg = input as EvaluateAttentionInput;
  const eventDepth = typeof cfg.eventDepth === 'number' ? cfg.eventDepth : 0;
  const dedupeKey = cfg.dedupeKey.slice(0, 240);
  const cooldownMs = attentionSafetyNumber('AUTONOMY_ATTENTION_COOLDOWN_MS', ATTENTION_COOLDOWN_MS);
  const hourlyCap = attentionSafetyNumber('AUTONOMY_ATTENTION_HOURLY_CAP', ATTENTION_HOURLY_CAP);
  const dailyBudget = process.env.AUTONOMY_DAILY_USAGE_BUDGET ? Number(process.env.AUTONOMY_DAILY_USAGE_BUDGET) : null;

  const locked = await withTransaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `attention:${tenantId}:${agentId}:${dedupeKey}`,
    ]);
    const prior = await client.query(
      `SELECT id, event_type, dedupe_key, decision, reason, proposal_ids, created_at
       FROM attention_evaluations WHERE tenant_id=$1 AND agent_id=$2 AND dedupe_key=$3`,
      [tenantId, agentId, dedupeKey],
    );
    if (prior.rows[0]) {
      const p = prior.rows[0] as Record<string, unknown>;
      return {
        kind: 'existing' as const,
        value: {
          id: String(p.id),
          tenantId,
          agentId,
          eventType: String(p.event_type),
          dedupeKey: String(p.dedupe_key),
          decision: String(p.decision) as 'accepted' | 'skipped',
          reason: p.reason ? String(p.reason) : null,
          proposalIds: Array.isArray(p.proposal_ids) ? (p.proposal_ids as string[]) : [],
        } satisfies AttentionEvaluation,
      };
    }

    const skip = async (reason: string) => {
      const id = newId();
      await client.query(
        `INSERT INTO attention_evaluations(
           id, tenant_id, agent_id, user_id, event_type, dedupe_key, causation_id, event_depth,
           decision, reason, proposal_ids, payload_summary
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'skipped',$9,'[]'::jsonb,$10::jsonb)
         ON CONFLICT (tenant_id, agent_id, dedupe_key) DO NOTHING`,
        [
          id,
          tenantId,
          agentId,
          userId && isUuid(userId) ? userId : null,
          cfg.eventType,
          dedupeKey,
          cfg.causationId && isUuid(cfg.causationId) ? cfg.causationId : null,
          eventDepth,
          reason,
          JSON.stringify({ keys: Object.keys(cfg.payload ?? {}).slice(0, 20) }),
        ],
      );
      await writeAudit(client, {
        tenantId,
        actorType: 'system',
        actorId: 'attention',
        action: 'attention.skipped',
        targetType: 'attention_evaluation',
        targetId: id,
        outcome: 'denied',
        reasonCode: reason,
        correlationId: correlationId ?? null,
        metadata: { eventType: cfg.eventType, dedupeKey, reason },
      });
      return {
        kind: 'result' as const,
        value: { id, tenantId, agentId, eventType: cfg.eventType, dedupeKey, decision: 'skipped' as const, reason, proposalIds: [] },
      };
    };

    if (eventDepth > MAX_EVENT_DEPTH) return skip('event_depth_exceeded');
    if (!isUuid(agentId)) return skip('agent_invalid');

    const rel = await client.query<{ status: string }>(
      `SELECT status FROM relationship_states WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`,
      [tenantId, agentId, userId],
    );
    if (rel.rows[0] && ['paused_by_user', 'ended_by_user', 'ended_by_system', 'archived'].includes(rel.rows[0].status)) {
      return skip(`relationship_${rel.rows[0].status}`);
    }

    const cooldown = await client.query(
      `SELECT 1 FROM attention_evaluations
       WHERE tenant_id=$1 AND agent_id=$2 AND event_type=$3 AND decision='accepted'
         AND created_at > now() - ($4::bigint * interval '1 millisecond')
       LIMIT 1`,
      [tenantId, agentId, cfg.eventType, Math.floor(cooldownMs)],
    );
    if (cooldown.rows[0]) return skip('cooldown_active');

    const hourly = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM attention_evaluations
       WHERE tenant_id=$1 AND agent_id=$2 AND decision='accepted'
         AND created_at > now() - interval '1 hour'`,
      [tenantId, agentId],
    );
    if (Number(hourly.rows[0]?.count ?? 0) >= hourlyCap) return skip('hourly_cap_reached');

    if (dailyBudget !== null && Number.isFinite(dailyBudget)) {
      const usage = await client.query<{ total: string }>(
        `SELECT COALESCE(sum(COALESCE(cost,0)),0)::text AS total FROM usage_records
         WHERE tenant_id=$1 AND agent_id=$2 AND created_at >= date_trunc('day', now())`,
        [tenantId, agentId],
      );
      if (Number(usage.rows[0]?.total ?? 0) >= dailyBudget) return skip('usage_budget_exceeded');
    }

    const id = newId();
    await client.query(
      `INSERT INTO attention_evaluations(
         id, tenant_id, agent_id, user_id, event_type, dedupe_key, causation_id, event_depth,
         decision, reason, proposal_ids, payload_summary
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'accepted','candidate_proposal','[]'::jsonb,$9::jsonb)`,
      [
        id,
        tenantId,
        agentId,
        userId && isUuid(userId) ? userId : null,
        cfg.eventType,
        dedupeKey,
        cfg.causationId && isUuid(cfg.causationId) ? cfg.causationId : null,
        eventDepth,
        JSON.stringify({
          keys: Object.keys(cfg.payload ?? {}).slice(0, 20),
          title: typeof cfg.payload?.title === 'string' ? cfg.payload.title.slice(0, 160) : null,
        }),
      ],
    );
    await appendEvent(client, {
      tenantId,
      agentId,
      userId: userId && isUuid(userId) ? userId : null,
      correlationId: correlationId ?? null,
      eventType: 'attention.accepted',
      aggregateType: 'attention_evaluation',
      aggregateId: id,
      aggregateVersion: 1,
      idempotencyKey: `attention-accepted:${id}`,
      payload: { eventType: cfg.eventType, eventDepth, dedupeKey, proposalOnly: true },
    });
    return { kind: 'accepted' as const, id };
  });

  if (locked.kind === 'existing') return locked.value;
  if (locked.kind === 'result') return locked.value;

  const evaluationId = locked.id;
  const proposalIds: string[] = [];
  try {
    const actorUserId = await resolveAttentionUser(tenantId, agentId, userId);
    const title =
      typeof cfg.payload?.title === 'string' && cfg.payload.title.trim()
        ? cfg.payload.title.trim().slice(0, 120)
        : cfg.eventType === 'knowledge.conflicted'
          ? '待核实的冲突知识'
          : cfg.eventType === 'knowledge.supported'
            ? '有新证据的知识主题'
            : cfg.eventType === 'external_source.collected'
              ? '新收集的外部来源'
              : '待确认的关注点';
    const topicKey = slugTopicKey(cfg.payload?.topicKey, `${agentId}:${dedupeKey}`);
    const evidenceRefs = [`attention:${evaluationId}`];
    if (typeof cfg.payload?.sourceId === 'string') evidenceRefs.push(`external_source:${cfg.payload.sourceId}`);
    if (typeof cfg.payload?.knowledgeId === 'string') evidenceRefs.push(`knowledge:${cfg.payload.knowledgeId}`);
    const proposal = await createProposal(
      tenantId,
      agentId,
      actorUserId,
      {
        targetType: 'interest',
        operation: 'add',
        proposedPatch: {
          topicKey,
          displayName: title,
          state: 'discovered',
        },
        evidenceRefs,
        confidence: 0.4,
        rationale: `事件 ${cfg.eventType} 触发的候选兴趣提案（待用户审批，不自动修改身份/目标）`,
        idempotencyKey: `attention-proposal:${evaluationId}`,
        actorType: 'agent_runtime',
        actorId: 'attention',
      },
      correlationId ?? undefined,
    );
    const proposalId = String((proposal as Record<string, unknown>).id ?? '');
    if (isUuid(proposalId)) proposalIds.push(proposalId);
    await query(
      `UPDATE attention_evaluations SET proposal_ids=$3::jsonb WHERE id=$1 AND tenant_id=$2`,
      [evaluationId, tenantId, JSON.stringify(proposalIds)],
    );
  } catch (err) {
    // 提案生成失败不能静默丢失：撤销本次 accepted 占位（否则 dedupe 会阻止重试）并抛错交给 Worker 退避重试。
    await query(`DELETE FROM attention_evaluations WHERE id=$1 AND tenant_id=$2`, [evaluationId, tenantId]).catch(
      () => undefined,
    );
    await writeAudit(getPool(), {
      tenantId,
      actorType: 'system',
      actorId: 'attention',
      action: 'attention.proposal_failed',
      targetType: 'attention_evaluation',
      targetId: evaluationId,
      outcome: 'failure',
      correlationId: isUuid(correlationId) ? correlationId : null,
      metadata: { message: err instanceof Error ? err.message.slice(0, 200) : 'unknown' },
    }).catch(() => undefined);
    throw err;
  }

  return {
    id: evaluationId,
    tenantId,
    agentId,
    eventType: cfg.eventType,
    dedupeKey,
    decision: 'accepted',
    reason: 'candidate_proposal',
    proposalIds,
  };
}

/** 把事件翻译为 attention.evaluate 任务载荷（由 jobs 事件消费者调用；depth 逐级 +1）。 */
export function attentionJobPayloadFromEvent(event: {
  id: string;
  tenant_id: string;
  agent_id: string | null;
  user_id: string | null;
  event_type: string;
  aggregate_id: string;
  aggregate_version: number;
  payload: Record<string, unknown>;
  correlation_id: string | null;
}): Record<string, unknown> | null {
  const supported: AutonomyEventType[] = [
    'external_source.collected',
    'knowledge.supported',
    'knowledge.conflicted',
    'interest.evidence_added',
    'action.succeeded',
  ];
  if (!supported.includes(event.event_type as AutonomyEventType)) return null;
  if (!event.agent_id) return null;
  const prevDepth = typeof event.payload?.eventDepth === 'number' ? Number(event.payload.eventDepth) : 0;
  return {
    tenantId: event.tenant_id,
    agentId: event.agent_id,
    userId: event.user_id,
    eventType: event.event_type,
    dedupeKey: `${event.id}:${event.event_type}`,
    causationId: isUuid(event.id) ? event.id : null,
    eventDepth: prevDepth + 1,
    payload: {
      ...event.payload,
      title: typeof event.payload.title === 'string' ? event.payload.title : undefined,
      sourceId: event.event_type === 'external_source.collected' ? event.aggregate_id : event.payload.sourceId,
      knowledgeId: event.event_type.startsWith('knowledge.') ? event.aggregate_id : event.payload.knowledgeId,
      topicKey: event.payload.topicKey,
    },
    correlationId: event.correlation_id,
  };
}

/** world.extract：只提取候选世界模型条目，不自动写 identity/goals/memory 已验证事实。 */
export async function runWorldExtractJob(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const tenantId = String(payload.tenantId ?? '');
  const agentId = String(payload.agentId ?? '');
  const userId = typeof payload.userId === 'string' && isUuid(payload.userId) ? payload.userId : null;
  const messageId = typeof payload.messageId === 'string' ? payload.messageId : null;
  const conversationId = typeof payload.conversationId === 'string' ? payload.conversationId : null;
  const correlationId = typeof payload.correlationId === 'string' && isUuid(payload.correlationId) ? payload.correlationId : null;
  if (!isUuid(tenantId) || !isUuid(agentId) || !isUuid(messageId) || !isUuid(userId)) {
    throw AppError.validation('world.extract 载荷缺少 tenantId/agentId/userId/messageId');
  }
  // 只允许从“当前用户自己的私聊消息”提取世界候选：排除群聊/他人消息/已删除会话，防私聊群聊内容经 world_entries 泄露。
  const msg = await query<{ content: string }>(
    `SELECT m.content FROM messages m
     JOIN conversations c ON c.id=m.conversation_id AND c.tenant_id=m.tenant_id
     WHERE m.id=$1 AND m.tenant_id=$2 AND m.role='user' AND m.deleted_at IS NULL
       AND c.deleted_at IS NULL AND c.agent_id=$3 AND c.user_id=$4
       AND m.visibility_scope='private' AND (m.owner_user_id=$4 OR m.owner_user_id IS NULL)`,
    [messageId, tenantId, agentId, userId],
  );
  if (!msg.rows[0]) return { skipped: true, reason: 'message_not_found_or_forbidden', inserted: 0 };
  const text = msg.rows[0].content ?? '';
  const sentences = text
    .split(/[。！？!?\n]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4 && s.length <= 240);
  const candidates = sentences
    .filter((s) => /(我(喜欢|爱|住|在|是|叫|有|想|讨厌|习惯|希望|正在|最近)|我的[^，。]{1,20})/.test(s))
    .slice(0, 3);
  let inserted = 0;
  let proposalIds = 0;
  for (const statement of candidates) {
    const dedupeKey = sha256(`${agentId}:${statement}`);
    const entryId = newId();
    // 候选条目与 world_state 提案同事务：提案失败则条目回滚，Worker 重试不会因幂等静默丢失提案。
    const didInsert = await withTransaction(async (client) => {
      const res = await client.query(
        `INSERT INTO world_entries(
           id, tenant_id, agent_id, user_id, conversation_id, message_id, statement, confidence, source_refs, status, dedupe_key
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,0.4,$8::jsonb,'candidate',$9)
         ON CONFLICT (tenant_id, agent_id, dedupe_key) DO NOTHING
         RETURNING id`,
        [
          entryId,
          tenantId,
          agentId,
          userId,
          conversationId,
          messageId,
          statement,
          JSON.stringify([`message:${messageId}`]),
          dedupeKey,
        ],
      );
      if (!res.rowCount || res.rowCount === 0) return false;
      // A3：单条提案携带 entryId/statement/sourceRefs 与预期版本，审批时按条目合并而非整组覆盖。
      const state = await client.query<{ version: number }>(
        `SELECT version FROM world_states
         WHERE tenant_id=$1 AND agent_id=$2 AND scope_key='default'
           AND (user_id=$3 OR user_id IS NULL)
         ORDER BY (user_id IS NULL) ASC
         LIMIT 1`,
        [tenantId, agentId, userId],
      );
      const expectedVersion = state.rows[0]?.version ?? 0;
      const sourceRefs = [`message:${messageId}`];
      await createProposalInTx(
        client,
        tenantId,
        agentId,
        userId,
        {
          targetType: 'world_state',
          operation: 'add',
          proposedPatch: {
            mode: 'single_entry',
            scopeKey: 'default',
            entryId,
            statement,
            sourceRefs,
            expectedVersion,
            confidence: 0.4,
            status: 'candidate',
          },
          evidenceRefs: sourceRefs,
          confidence: 0.4,
          expectedTargetVersion: expectedVersion,
          rationale: '从用户消息抽取的世界状态候选（需审批，按条目合并，不自动覆盖）',
          idempotencyKey: `world-proposal:${entryId}`,
          actorType: 'agent_runtime',
          actorId: 'world.extract',
        },
        correlationId ?? undefined,
      );
      return true;
    });
    if (didInsert) {
      inserted += 1;
      proposalIds += 1;
    }
  }
  if (inserted > 0) {
    await writeAudit(getPool(), {
      tenantId,
      actorType: 'system',
      actorId: 'world.extract',
      action: 'world.entries_proposed',
      targetType: 'message',
      targetId: messageId,
      outcome: 'success',
      metadata: { inserted, proposals: proposalIds, status: 'candidate' },
    }).catch(() => undefined);
  }
  return { inserted, proposals: proposalIds, status: 'candidate' };
}

/**
 * 主动只读抓取闭环：web.fetch_readonly 成功后写外部来源 + 观察 + 事件并入队知识抽取/注意力。
 * 所有内容标记 untrusted，不直接成为已验证事实。
 */
export async function recordReadonlyFetch(
  ctx: { tenantId: string; agentId: string; userId: string; correlationId?: string | null },
  result: { finalUrl: string; status: number; contentType: string; text: string },
): Promise<{ sourceId: string; observationId: string } | null> {
  if (!isUuid(ctx.tenantId) || !isUuid(ctx.agentId) || !isUuid(ctx.userId)) return null;
  const text = (result.text ?? '').slice(0, 20_000);
  if (!text.trim()) return null;
  const sourceId = newId();
  const observationId = newId();
  const memoryId = newId();
  const contentHash = sha256(text);
  const title = (() => {
    try {
      return new URL(result.finalUrl).hostname;
    } catch {
      return null;
    }
  })();
  const summary = text.replace(/\s+/g, ' ').trim().slice(0, 500);
  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO external_sources(
         id, tenant_id, agent_id, owner_user_id, initiated_by, source_type, canonical_url, title,
         fetched_at, content_hash, permitted_excerpt, summary, provenance_source, provenance_processing,
         visibility_scope, retention_class, source_status
       ) VALUES ($1,$2,$3,$4,'agent','web',$5,$6,now(),$7,$8,$9,'external_web',$10::jsonb,'user','ephemeral','available')`,
      [
        sourceId,
        ctx.tenantId,
        ctx.agentId,
        ctx.userId,
        result.finalUrl,
        title,
        contentHash,
        text,
        summary,
        JSON.stringify(['parsed']),
      ],
    );
    await client.query(
      `INSERT INTO observations(
         id, tenant_id, agent_id, user_id, modality, observation_type, content,
         provenance_type, source_ref, provenance_source, provenance_processing, epistemic_status,
         visibility_scope, privacy_scope, sensitivity, owner_user_id, observed_at
       ) VALUES ($1,$2,$3,$4,'web','readonly_web_fetch',$5::jsonb,'direct_observation',$6,
                 'external_web',$7::jsonb,'extracted','private','agent_local','internal',$4,now())`,
      [
        observationId,
        ctx.tenantId,
        ctx.agentId,
        ctx.userId,
        JSON.stringify({
          url: result.finalUrl,
          status: result.status,
          contentType: result.contentType,
          text: text.slice(0, 8000),
          untrusted: true,
          sourceKind: 'readonly_web_fetch',
        }),
        `external_source:${sourceId}`,
        JSON.stringify(['fetched', 'parsed']),
      ],
    );
    // K-02：探索经历作为一条 episodic memory 记录探索行为和结果；显式标注主体归属为 agent 自主探索。
    const autonomyAttribution = JSON.stringify([
      'parsed',
      'summarized',
      ...encodeAttributionTags({ subjectRole: 'agent', speakerRole: 'agent', actorRole: 'agent' }),
    ]);
    await client.query(
      `INSERT INTO memory_records(
         id, tenant_id, agent_id, user_id, owner_user_id, memory_type, status, content,
         provenance_type, source_refs, evidence_refs, confidence, importance, retention_class,
         visibility_scope, privacy_scope, provenance_source, provenance_processing, epistemic_status,
         semantic_kind
       ) VALUES ($1,$2,$3,$4,$4,'episodic','active',$5,'external_source',$6,$7,0.6,0.3,'ephemeral',
                 'private','agent_local','external_web',$8::jsonb,'extracted','agent_experience')`,
      [
        memoryId,
        ctx.tenantId,
        ctx.agentId,
        ctx.userId,
        `探索记录：自主只读访问「${title ?? '网页'}」（来源 ${sourceId}）`,
        JSON.stringify([`source:${sourceId}`]),
        JSON.stringify([sourceId]),
        autonomyAttribution,
      ],
    );
    await appendObservationCreatedEvent(client, {
      tenantId: ctx.tenantId,
      agentId: ctx.agentId,
      userId: ctx.userId,
      correlationId: isUuid(ctx.correlationId) ? ctx.correlationId : null,
      observationId,
      source: 'autonomy.readonly_web_fetch',
    });
    await appendEvent(client, {
      tenantId: ctx.tenantId,
      agentId: ctx.agentId,
      userId: ctx.userId,
      correlationId: isUuid(ctx.correlationId) ? ctx.correlationId : null,
      eventType: 'external_source.collected',
      aggregateType: 'external_source',
      aggregateId: sourceId,
      aggregateVersion: 1,
      idempotencyKey: `readonly-source-collected:${sourceId}`,
      payload: { sourceId, url: result.finalUrl, title, eventDepth: 1, via: 'web.fetch_readonly', mode: 'autonomous_exploration' },
    });
    // K-08：只有自主探索写入兴趣证据事件；用户主动请求的阅读不写该事件。
    await appendEvent(client, {
      tenantId: ctx.tenantId,
      agentId: ctx.agentId,
      userId: ctx.userId,
      correlationId: isUuid(ctx.correlationId) ? ctx.correlationId : null,
      eventType: 'interest.evidence_added',
      aggregateType: 'external_source',
      aggregateId: sourceId,
      aggregateVersion: 1,
      idempotencyKey: `readonly-interest-evidence:${sourceId}`,
      payload: { sourceId, evidenceRef: `external_source:${sourceId}`, memoryId, topicKey: title, mode: 'autonomous_exploration' },
    });
    await enqueueJob(client, {
      tenantId: ctx.tenantId,
      jobType: 'knowledge.extract',
      idempotencyKey: `knowledge-extract:${sourceId}`,
      payload: { tenantId: ctx.tenantId, sourceId, observationId, actorUserId: ctx.userId, correlationId: ctx.correlationId ?? null },
      aggregateId: sourceId,
    });
    await writeAudit(client, {
      tenantId: ctx.tenantId,
      actorType: 'system',
      actorId: 'readonly_fetch',
      action: 'external_source.readonly_fetch_recorded',
      targetType: 'external_source',
      targetId: sourceId,
      outcome: 'success',
      correlationId: isUuid(ctx.correlationId) ? ctx.correlationId : null,
      metadata: { host: title, bytes: text.length, observationId },
    });
  });
  return { sourceId, observationId };
}
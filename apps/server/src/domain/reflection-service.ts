import { z } from 'zod';
import {
  proposalTargetTypes,
  proposalOperations,
  type GenerateReflectionRequest,
} from '@pilgrim/contracts';
import { getPool, query, withTransaction } from '../db/pool.js';
import { AppError } from '../lib/errors.js';
import { isUuid, newId } from '../lib/ids.js';
import { sha256Hex, stableStringify } from '../lib/crypto.js';
import { writeAudit } from '../lib/audit.js';
import { appendEvent } from '../events/outbox.js';
import { preflightCapability, completeChat } from '../capabilities/gateway.js';
import { buildReflectionMessages, type ReflectionContext } from '../llm/prompts/reflection.js';
import { getConfig } from '../config.js';
import {
  buildUnifiedReflectionContext,
  type CognitiveContextSnapshot,
} from '../context/cognitive-context.js';
import { createProposal } from './proposal-service.js';
import { messageContentForPromptSlice } from '../context/message-content.js';
import { enqueueJob } from '../jobs/queue.js';

const reflectionItemSchema = z.object({
  targetType: z.enum(proposalTargetTypes),
  operation: z.enum(proposalOperations),
  proposedPatch: z.record(z.string(), z.unknown()),
  evidenceRefs: z.array(z.string()).min(1).max(10),
  confidence: z.number().min(0).max(1).default(0.4),
  rationale: z.string().max(4000).default(''),
  expectedTargetVersion: z.number().int().nonnegative().optional(),
  /** 仅用于检测模型是否越权指定状态，校验时一律拒绝任何显式 state。 */
  state: z.unknown().optional(),
});

export type ReflectionItem = z.infer<typeof reflectionItemSchema>;

export type ParseReflectionResult =
  | { ok: true; items: ReflectionItem[] }
  | { ok: false; error: string };

function stripFences(text: string): string {
  return text.replace(/```json/gi, '').replace(/```/g, '').trim();
}

/**
 * 解析模型反思输出（纯函数）：
 * 只接受 {proposals:[...]} / 单个提案对象 / 提案数组，最多 5 条；其余一律判为非法。
 */
export function parseReflectionOutput(text: string): ParseReflectionResult {
  const cleaned = stripFences(text);
  let raw: unknown;
  try {
    raw = JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start === -1 || end === -1 || end <= start) {
      return { ok: false, error: '反思输出不是合法 JSON' };
    }
    try {
      raw = JSON.parse(cleaned.slice(start, end + 1));
    } catch {
      return { ok: false, error: '反思输出不是合法 JSON' };
    }
  }

  let list: unknown[];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (raw && typeof raw === 'object' && 'proposals' in (raw as Record<string, unknown>)) {
    const proposals = (raw as Record<string, unknown>).proposals;
    if (!Array.isArray(proposals)) return { ok: false, error: 'proposals 必须是数组' };
    list = proposals;
  } else if (raw && typeof raw === 'object' && 'targetType' in (raw as Record<string, unknown>)) {
    list = [raw];
  } else {
    return { ok: false, error: '缺少 proposals 数组' };
  }

  if (list.length > 5) return { ok: false, error: '反思提案数量超过上限（5）' };
  const items: ReflectionItem[] = [];
  for (let i = 0; i < list.length; i++) {
    const parsed = reflectionItemSchema.safeParse(list[i]);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return {
        ok: false,
        error: `第 ${i + 1} 条提案结构不合法：${issue ? `${issue.path.join('.')} ${issue.message}` : '未知错误'}`,
      };
    }
    items.push(parsed.data);
  }
  return { ok: true, items };
}

function hasInvariantKey(value: unknown, depth = 0): boolean {
  if (depth > 5 || !value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((v) => hasInvariantKey(v, depth + 1));
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (/invariant/i.test(k)) return true;
    if (hasInvariantKey(v, depth + 1)) return true;
  }
  return false;
}

/**
 * 服务端语义校验（纯函数部分）：
 * - evidenceRefs 非空且均为 UUID（存在性/未删除由数据库逐条校验）；
 * - 不得指定 state='applied'（或任何显式 state 字段 / patch.state 生效态）；
 * - identity 提案不得包含/修改 invariants（Core Invariants）。
 */
export function validateReflectionItem(item: ReflectionItem): string | null {
  if (item.state !== undefined) return '不得指定提案状态（state）';
  const patch = item.proposedPatch ?? {};
  if ('state' in patch) {
    const v = String((patch as Record<string, unknown>).state ?? '').toLowerCase();
    if (!v || ['applied', 'approved', 'active', 'validated'].includes(v)) {
      return '不得在提案中指定生效状态';
    }
    return '提案 patch 不允许携带 state 字段';
  }
  if (item.evidenceRefs.length === 0) return '证据引用不能为空';
  if (!item.evidenceRefs.every((r) => isUuid(r))) return '证据引用必须是有效 UUID';
  if (item.targetType === 'identity' && hasInvariantKey(patch)) {
    return '不得修改身份 Core Invariants';
  }
  if (item.targetType === 'relationship') {
    for (const key of Object.keys(patch)) {
      if (/(affection|intimacy|closeness|trust|dependency|love|score|level|familiarity|attachment|好感|亲密|信任度|依赖度|关系数值)/i.test(key)) {
        return '关系状态提案不得机械修改好感/亲密/信任等数值字段';
      }
    }
    const toState = typeof patch.toState === 'string' ? patch.toState.trim() : '';
    if (!toState) return '关系状态提案需要明确的 toState，且必须基于双方明确证据与既有状态机';
  }
  return null;
}

/**
 * 幂等键：目标 + 操作 + 证据集合 + 规范化 patch（与键顺序无关）。
 */
export function reflectionIdempotencyKey(
  userId: string,
  item: Pick<ReflectionItem, 'targetType' | 'operation' | 'proposedPatch' | 'evidenceRefs'>,
): string {
  const hash = sha256Hex(
    stableStringify({
      userId,
      targetType: item.targetType,
      operation: item.operation,
      proposedPatch: item.proposedPatch,
      evidenceRefs: [...new Set(item.evidenceRefs)].sort(),
    }),
  );
  return `reflection:${hash}`;
}

/**
 * 证据必须存在、未删除/未 tombstone，且属于当前租户 + Agent + 用户作用域：
 * - messages 经 conversations 校验 agent_id/user_id；
 * - memory_records/goals/observations 校验 agent_id，并要求 user_id 为当前用户或 Agent 级 NULL；
 * - action_requests 校验 user_id，action_results 经 action_requests 校验 agent_id/user_id。
 */
export async function evidenceExists(
  tenantId: string,
  agentId: string,
  userId: string,
  id: string,
): Promise<boolean> {
  if (!isUuid(id)) return false;
  const { rows } = await query<{ found: boolean }>(
    `SELECT (
       EXISTS (
         SELECT 1 FROM messages m
         JOIN conversations c ON c.id = m.conversation_id AND c.tenant_id = m.tenant_id
         WHERE m.id=$4 AND m.tenant_id=$1 AND m.deleted_at IS NULL
           AND c.agent_id=$2 AND c.user_id=$3 AND c.deleted_at IS NULL
       )
       OR EXISTS (
         SELECT 1 FROM memory_records
         WHERE id=$4 AND tenant_id=$1 AND agent_id=$2 AND (user_id=$3 OR user_id IS NULL)
           AND deleted_at IS NULL AND status <> 'tombstoned'
       )
       OR EXISTS (
         SELECT 1 FROM goals
         WHERE id=$4 AND tenant_id=$1 AND agent_id=$2 AND (user_id=$3 OR user_id IS NULL)
           AND deleted_at IS NULL
       )
       OR EXISTS (
         SELECT 1 FROM observations
         WHERE id=$4 AND tenant_id=$1 AND agent_id=$2 AND (user_id=$3 OR user_id IS NULL)
           AND deleted_at IS NULL
       )
       OR EXISTS (
         SELECT 1 FROM action_requests
         WHERE id=$4 AND tenant_id=$1 AND agent_id=$2 AND user_id=$3
       )
       OR EXISTS (
         SELECT 1 FROM action_results ar
         JOIN action_requests a ON a.id = ar.action_request_id AND a.tenant_id = ar.tenant_id
         WHERE ar.id=$4 AND ar.tenant_id=$1 AND a.agent_id=$2 AND a.user_id=$3
       )
       OR EXISTS (
         SELECT 1
         FROM knowledge_evidence e
         JOIN knowledge_items ki ON ki.id=e.knowledge_item_id AND ki.tenant_id=e.tenant_id
         JOIN external_sources s ON s.id=e.external_source_id AND s.tenant_id=e.tenant_id
         WHERE e.id=$4 AND e.tenant_id=$1 AND ki.agent_id=$2
           AND ki.deleted_at IS NULL
           AND ki.epistemic_status NOT IN ('retracted','archived','superseded')
           AND (ki.owner_user_id=$3 OR ki.user_id=$3
                OR ki.visibility_scope IN ('public','tenant')
                OR (ki.visibility_scope='agent' AND ki.agent_id=$2))
           AND s.agent_id=$2 AND s.deleted_at IS NULL AND s.source_status='available'
           AND (s.visibility_scope IN ('public','tenant')
                OR (s.visibility_scope='agent' AND s.agent_id=$2)
                OR (s.visibility_scope='user' AND s.owner_user_id=$3))
       )
     ) AS found`,
    [tenantId, agentId, userId, id],
  );
  return rows[0]?.found === true;
}

export async function loadReflectionContext(
  tenantId: string,
  agentId: string,
  userId: string,
  conversationId?: string | null,
  meta?: { trigger?: 'manual' | 'session'; jobId?: string | null; correlationId?: string | null },
): Promise<ReflectionContext & { contextPackageId?: string; snapshot?: CognitiveContextSnapshot; unified?: boolean }> {
  if (getConfig().CONTEXT_ENGINE === 'unified') {
    return buildUnifiedReflectionContext({
      tenantId,
      agentId,
      userId,
      trigger: meta?.trigger ?? 'manual',
      conversationId: conversationId ?? null,
      jobId: meta?.jobId ?? null,
      correlationId: meta?.correlationId ?? null,
    });
  }
  const [identity, relationship, goals, memories, actions, messages] = await Promise.all([
    query<Record<string, unknown>>(
      `SELECT version, display_name, background, core_values, personality_traits, self_concept, invariants
       FROM identity_snapshots
       WHERE tenant_id=$1 AND agent_id=$2 AND deleted_at IS NULL
       ORDER BY version DESC LIMIT 1`,
      [tenantId, agentId],
    ),
    query<Record<string, unknown>>(
      `SELECT status, boundaries, communication_preferences
       FROM relationship_states WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 LIMIT 1`,
      [tenantId, agentId, userId],
    ),
    query<Record<string, unknown>>(
      `SELECT id, title, state, description, priority, evidence_refs
       FROM goals
       WHERE tenant_id=$1 AND agent_id=$2 AND deleted_at IS NULL AND (user_id=$3 OR user_id IS NULL)
       ORDER BY priority DESC, updated_at DESC LIMIT 6`,
      [tenantId, agentId, userId],
    ),
    query<Record<string, unknown>>(
      `SELECT id, content, memory_type, status, confidence, semantic_kind, provenance_type
       FROM memory_records
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
         AND deleted_at IS NULL AND clarity <> 'forgotten'
         AND (
           (status IN ('active','validated','conflicted')
             AND COALESCE(semantic_kind,'unknown') <> 'agent_inference'
             AND COALESCE(provenance_type,'') NOT IN ('agent_inference','inference','model_generated'))
           OR status='candidate'
         )
       ORDER BY CASE WHEN status='candidate' THEN 1 ELSE 0 END, created_at DESC LIMIT 8`,
      [tenantId, agentId, userId],
    ),
    query<Record<string, unknown>>(
      `SELECT a.id, a.tool_name, a.state, a.goal_id, a.created_at,
              ar.id AS result_id, ar.status AS result_status, ar.error_code
       FROM action_requests a
       LEFT JOIN LATERAL (
         SELECT id, status, error_code FROM action_results
         WHERE action_request_id=a.id AND tenant_id=a.tenant_id
         ORDER BY created_at DESC LIMIT 1
       ) ar ON true
       WHERE a.tenant_id=$1 AND a.agent_id=$2 AND a.user_id=$3
       ORDER BY a.created_at DESC LIMIT 6`,
      [tenantId, agentId, userId],
    ),
    query<{ id: string; role: string; content: string }>(
      `SELECT m.id, m.role, m.content
       FROM messages m
       JOIN conversations c ON c.id=m.conversation_id
       WHERE m.tenant_id=$1 AND c.user_id=$2 AND c.agent_id=$4
         AND m.deleted_at IS NULL AND c.deleted_at IS NULL
         AND COALESCE(c.visibility_scope, 'private') = 'private'
         AND COALESCE((m.meta->>'technicalOnly')::boolean, false) = false
         AND m.role IN ('user','assistant')
         AND ($3::uuid IS NULL OR m.conversation_id=$3::uuid)
       ORDER BY m.created_at DESC LIMIT 10`,
      [tenantId, userId, conversationId ?? null, agentId],
    ),
  ]);

  // 证据白名单：仅列出当前存在且未删除的实体 ID；顺序确定，便于提示与幂等。
  const ids: string[] = [];
  const push = (v: unknown) => {
    if (typeof v === 'string' && isUuid(v) && !ids.includes(v)) ids.push(v);
  };
  for (const g of goals.rows) push(g.id);
  for (const a of actions.rows) {
    push(a.id);
    if (a.result_status !== 'unknown_external_outcome') push(a.result_id);
  }
  for (const m of memories.rows) push(m.id);
  for (const msg of messages.rows.slice().reverse()) push(msg.id);

  return {
    identity: identity.rows[0] ?? null,
    relationship: relationship.rows[0] ?? null,
    goals: goals.rows,
    memories: memories.rows.map((m) => String(m.status) === 'candidate'
      ? { ...m, tentative: true, uncertainty: 'unconfirmed_candidate_do_not_treat_as_fact_or_relationship_evidence' }
      : { ...m, tentative: false }),
    actions: actions.rows,
    messages: messages.rows.slice().reverse().map((m) => ({
      id: m.id,
      role: m.role,
      content: messageContentForPromptSlice(m.role, String(m.content), 500),
    })),
    evidenceIds: ids.slice(0, 30),
  };
}

export interface GenerateReflectionResult {
  status: 'generated' | 'invalid' | 'skipped_consent';
  proposals?: Record<string, unknown>[];
  error?: string;
  duplicate?: number;
}

async function auditReflection(
  tenantId: string,
  agentId: string,
  userId: string,
  correlationId: string | null,
  outcome: 'success' | 'failure',
  metadata: Record<string, unknown>,
): Promise<void> {
  await withTransaction(async (client) => {
    await writeAudit(client, {
      tenantId,
      actorType: 'agent_runtime',
      actorId: 'reflection',
      action: 'reflection.generate',
      targetType: 'agent',
      targetId: agentId,
      outcome,
      reasonCode: outcome === 'failure' ? String(metadata.errorCode ?? 'REFLECTION_FAILED') : undefined,
      correlationId,
      metadata,
    });
  });
}

/**
 * M5.6 任务 1.2：生成反思提案。
 * - 只产出 state='proposed' 的 ReflectionProposal（经 createProposal，幂等键 reflection:<hash>），绝不自动审批；
 * - 输出不合法/证据不存在/越权改 invariants → 写失败审计并返回 invalid（由 Job handler 转 NonRetryableError → 死信），不落提案；
 * - 事务内不调用 LLM/网络（LLM 调用在所有数据库读取完成后进行，落库为独立事务）。
 */
export async function generateReflection(
  tenantId: string,
  agentId: string,
  userId: string,
  trigger: 'manual' | 'session',
  conversationId?: string | null,
  correlationId?: string | null,
  jobId?: string | null,
): Promise<GenerateReflectionResult> {
  let preflight;
  try {
    preflight = await preflightCapability(
      tenantId,
      { agentId, userId, taskType: 'reflection', source: 'reflection', correlationId: correlationId ?? null },
      'llm.chat',
    );
  } catch (err) {
    if (err instanceof AppError && err.code === 'CONSENT_REQUIRED') {
      return { status: 'skipped_consent' };
    }
    throw err;
  }
  let providerConnectionKey = preflight.connectionKey;

  const ctx = await loadReflectionContext(tenantId, agentId, userId, conversationId, {
    trigger,
    jobId: jobId ?? null,
    correlationId: correlationId ?? null,
  });
  const contextPackageId = ctx.contextPackageId ?? null;
  const messages = buildReflectionMessages(ctx);
  let result: { text: string };
  try {
    const out = await completeChat(
      tenantId,
      {
        agentId,
        userId,
        taskType: 'reflection',
        usageTaskType: 'reflection',
        source: 'reflection',
        priorityClass: 'background',
        correlationId: correlationId ?? null,
      },
      { taskType: 'reflection', messages, timeoutMs: 45_000 },
    );
    providerConnectionKey = out.meta.connectionKey;
    result = { text: out.text };
  } catch (err) {
    await auditReflection(tenantId, agentId, userId, correlationId ?? null, 'failure', {
      trigger,
      errorCode: 'LLM_CALL_FAILED',
      message: err instanceof Error ? err.message.slice(0, 300) : '模型调用失败',
      ...(contextPackageId ? { contextPackageId } : {}),
    });
    throw err;
  }

  const fail = async (error: string, errorCode: string): Promise<GenerateReflectionResult> => {
    await auditReflection(tenantId, agentId, userId, correlationId ?? null, 'failure', {
      trigger,
      errorCode,
      error: error.slice(0, 500),
      providerId: providerConnectionKey,
      ...(contextPackageId ? { contextPackageId } : {}),
    });
    return { status: 'invalid', error };
  };

  const parsed = parseReflectionOutput(result.text ?? '');
  if (!parsed.ok) return fail(parsed.error, 'INVALID_REFLECTION_OUTPUT');

  for (let i = 0; i < parsed.items.length; i++) {
    const err = validateReflectionItem(parsed.items[i]!);
    if (err) return fail(`第 ${i + 1} 条提案被拒绝：${err}`, 'REFLECTION_POLICY_VIOLATION');
  }

  const refs = [...new Set(parsed.items.flatMap((it) => it.evidenceRefs))];
  const unifiedWhitelist = ctx.unified ? new Set(ctx.evidenceIds) : null;
  for (const ref of refs) {
    const exists = await evidenceExists(tenantId, agentId, userId, ref);
    if (!exists || (unifiedWhitelist && !unifiedWhitelist.has(ref))) {
      return fail(`证据引用不存在或已删除：${ref.slice(0, 64)}`, 'EVIDENCE_NOT_FOUND');
    }
  }

  const created: Record<string, unknown>[] = [];
  let duplicate = 0;
  for (const item of parsed.items) {
    const key = reflectionIdempotencyKey(userId, item);
    const prior = await query(
      `SELECT 1 FROM events WHERE tenant_id=$1 AND idempotency_key=$2 LIMIT 1`,
      [tenantId, key],
    );
    const proposal = await createProposal(
      tenantId,
      agentId,
      userId,
      {
        targetType: item.targetType,
        operation: item.operation,
        proposedPatch: item.proposedPatch,
        evidenceRefs: item.evidenceRefs,
        confidence: item.confidence,
        rationale: item.rationale,
        expectedTargetVersion: item.expectedTargetVersion ?? null,
        idempotencyKey: key,
        actorType: 'agent_runtime',
        actorId: 'reflection',
      },
      correlationId ?? undefined,
    );
    const proposalId = String(proposal.id);
    if (prior.rows[0] || created.some((p) => String(p.id) === proposalId)) {
      duplicate++;
    } else {
      created.push(proposal);
    }
  }

  // 成功事件使用基于 jobId 的固定幂等键，重试时不重复写审计/事件；Job 事件自身版本固定为 1。
  const jobKey = jobId || correlationId || 'direct';
  const eventKey = `reflection-generated:${jobKey}`;
  const eventAggregateIsJob = isUuid(jobId ?? '');
  await withTransaction(async (client) => {
    const priorEvent = await client.query(
      `SELECT 1 FROM events WHERE tenant_id=$1 AND idempotency_key=$2 LIMIT 1`,
      [tenantId, eventKey],
    );
    if (priorEvent.rows[0]) return;
    await writeAudit(client, {
      tenantId,
      actorType: 'agent_runtime',
      actorId: 'reflection',
      action: 'reflection.generate',
      targetType: 'agent',
      targetId: agentId,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: {
        trigger,
        conversationId: conversationId ?? null,
        proposalCount: created.length,
        duplicate: parsed.items.length - created.length,
        providerId: providerConnectionKey,
        jobId: jobId ?? null,
        ...(contextPackageId ? { contextPackageId } : {}),
      },
    });
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'reflection.generated',
      aggregateType: eventAggregateIsJob ? 'reflection_job' : 'agent',
      aggregateId: eventAggregateIsJob ? jobId! : agentId,
      aggregateVersion: 1,
      idempotencyKey: eventKey,
      payload: {
        jobId: jobId ?? null,
        trigger,
        proposalIds: created.map((p) => String(p.id)),
        requested: parsed.items.length,
      },
    });
  });

  return { status: 'generated', proposals: created, duplicate };
}

/**
 * 手动/API 触发：入队 reflection.generate Job，返回 jobId 供 GET /api/jobs/:id 轮询。
 */
export async function requestReflection(
  tenantId: string,
  agentId: string,
  userId: string,
  input: GenerateReflectionRequest,
  correlationId?: string | null,
): Promise<{ jobId: string; status: string }> {
  if (input.conversationId) {
    const conv = await query(
      `SELECT id FROM conversations
       WHERE id=$1 AND tenant_id=$2 AND user_id=$3 AND deleted_at IS NULL`,
      [input.conversationId, tenantId, userId],
    );
    if (!conv.rows[0]) throw AppError.validation('会话不存在或已删除');
  }
  const key = `reflection:${input.trigger}:${newId()}`;
  await enqueueJob(getPool(), {
    tenantId,
    jobType: 'reflection.generate',
    idempotencyKey: key,
    payload: {
      agentId,
      userId,
      trigger: input.trigger,
      conversationId: input.conversationId ?? null,
      correlationId: correlationId ?? null,
    },
    aggregateId: agentId,
    partitionKey: `agent:${agentId}`,
    priority: 50,
  });
  const { rows } = await query<{ id: string; status: string }>(
    `SELECT id, status FROM jobs WHERE tenant_id=$1 AND idempotency_key=$2 LIMIT 1`,
    [tenantId, key],
  );
  return { jobId: String(rows[0]!.id), status: String(rows[0]!.status) };
}

/**
 * 会话自动触发（M5.6）：读取 app_settings key='reflection' 的 {enabled, sessionTurns}。
 * 默认 enabled=false、sessionTurns=12；每 N 条用户消息入队一次（幂等键含会话 ID 与用户消息数）。
 */
export async function maybeEnqueueSessionReflection(
  tenantId: string,
  agentId: string,
  userId: string,
  conversationId: string,
  correlationId?: string | null,
): Promise<boolean> {
  const setting = await query<{ value: unknown }>(
    `SELECT value FROM app_settings WHERE tenant_id=$1 AND key='reflection' LIMIT 1`,
    [tenantId],
  );
  const cfg = (setting.rows[0]?.value ?? {}) as { enabled?: boolean; sessionTurns?: number };
  if (cfg?.enabled !== true) return false;
  const rawTurns = Number(cfg.sessionTurns ?? 12);
  const turns = Number.isFinite(rawTurns) ? Math.min(200, Math.max(2, Math.floor(rawTurns))) : 12;
  const cnt = await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM messages
     WHERE tenant_id=$1 AND conversation_id=$2 AND role='user' AND deleted_at IS NULL`,
    [tenantId, conversationId],
  );
  const count = cnt.rows[0]?.n ?? 0;
  if (count === 0 || count % turns !== 0) return false;
  return enqueueJob(getPool(), {
    tenantId,
    jobType: 'reflection.generate',
    idempotencyKey: `reflection:session:${conversationId}:${count}`,
    payload: {
      agentId,
      userId,
      trigger: 'session',
      conversationId,
      correlationId: correlationId ?? null,
    },
    aggregateId: agentId,
    partitionKey: `agent:${agentId}`,
    priority: 80,
  });
}
/**
 * M6-5：主动消息（proactive.message）。
 * 执行前复检开关/静默时段/频控/关系/同意；全部通过才调用 Provider；写消息前先写 received audit/event，
 * 再在同一事务内以事件幂等键防重写入 assistant 消息（meta.proactive=true）。
 */
import { z } from 'zod';
import { query, withTransaction } from '../db/pool.js';
import { now as clockNow } from '../lib/clock.js';
import { isUuid, newId } from '../lib/ids.js';
import { writeAudit } from '../lib/audit.js';
import { appendEvent } from '../events/outbox.js';
import {
  isQuietHours,
  localDateKey,
  localDayRangeUtc,
} from '../lib/time.js';
import {
  getProactiveSettings,
  normalizeProactiveSettings,
} from '../settings/proactive-service.js';
import { preflightCapability, completeChat } from '../capabilities/gateway.js';
import { AppError } from '../lib/errors.js';
import { ensureCanonicalConversation } from './chat-service.js';
import { buildProactiveMessages } from '../llm/prompts/proactive.js';
import type { ProactiveSettings } from '@pilgrim/contracts';
import { getConfig } from '../config.js';
import {
  buildUnifiedProactiveContext,
  resolveProactiveTrigger,
} from '../context/cognitive-context.js';

export interface ProactiveOutcome {
  status: 'created' | 'skipped' | 'failed' | 'duplicate';
  reasonCode?: string | null;
  messageId?: string;
  conversationId?: string;
  error?: string;
}

/** 频控窗口（minIntervalMinutes 归一化为至少 1 分钟）：同一窗口内仅允许一条主动消息。 */
export function computeProactiveWindow(nowMs: number, minIntervalMinutes: number): number {
  const minutes = Math.max(1, Math.floor(minIntervalMinutes || 0));
  return Math.floor(nowMs / (minutes * 60_000));
}

export function proactiveDedupeSuffix(
  tenantId: string,
  agentId: string,
  userId: string,
  dateKey: string,
  window: number,
): string {
  return `${tenantId}:${agentId}:${userId}:${dateKey}:${window}`;
}

export function mapRelationshipSkip(status: string): string | null {
  if (status === 'active') return null;
  if (status === 'ended_by_user' || status === 'archived') return 'RELATIONSHIP_ENDED';
  if (status === 'paused_by_user') return 'RELATIONSHIP_PAUSED';
  return 'RELATIONSHIP_NOT_ACTIVE';
}

/** 解析主动消息 JSON：{"message":"..."}，trim 后 1..500 字。 */
export function parseProactiveOutput(text: string): string | null {
  let t = text.trim();
  const fence = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(t);
  if (fence) t = fence[1]!.trim();
  let json: unknown;
  try {
    json = JSON.parse(t);
  } catch {
    return null;
  }
  const parsed = z.object({ message: z.string() }).safeParse(json);
  if (!parsed.success) return null;
  const message = parsed.data.message.trim();
  if (message.length < 1 || message.length > 500) return null;
  return message;
}

type DbLike = { query: (text: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }> };

function poolDb(): DbLike {
  return {
    query: async (text: string, params?: unknown[]) => {
      const res = await query(text, params);
      return { rows: res.rows as Record<string, unknown>[], rowCount: res.rowCount };
    },
  };
}

async function writeSkipAudit(
  db: DbLike,
  tenantId: string,
  userId: string,
  agentId: string,
  jobId: string,
  reasonCode: string,
  correlationId: string | null,
  metadata?: Record<string, unknown>,
): Promise<void> {
  await writeAudit(db as never, {
    tenantId,
    actorType: 'agent_runtime',
    actorId: 'proactive',
    action: 'proactive.message.skipped',
    targetType: 'user',
    targetId: userId,
    outcome: 'denied',
    reasonCode,
    correlationId,
    metadata: { jobId, agentId, ...(metadata ?? {}) },
  });
}

interface GateResult {
  skip: string | null;
  settings: ProactiveSettings;
}

async function checkGates(
  db: DbLike,
  tenantId: string,
  agentId: string,
  userId: string,
  now: Date,
): Promise<GateResult> {
  // 事务内调用时 db 是事务 client，保证与写入同一可见性快照。
  const settingsRow = await db.query(
    `SELECT value FROM app_settings WHERE tenant_id=$1 AND key='proactive' LIMIT 1`,
    [tenantId],
  );
  const settings = normalizeProactiveSettings(settingsRow.rows[0]?.value);
  if (!settings.enabled) return { skip: 'DISABLED', settings };
  if (isQuietHours(now, settings.quietHours)) return { skip: 'QUIET_HOURS', settings };
  const rel = await db.query(
    `SELECT status FROM relationship_states WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 LIMIT 1`,
    [tenantId, agentId, userId],
  );
  const relSkip = mapRelationshipSkip(String(rel.rows[0]?.status ?? 'active'));
  if (relSkip) return { skip: relSkip, settings };

  const range = localDayRangeUtc(now, settings.quietHours.timezone);
  const dayCount = await db.query(
    `SELECT count(*)::int AS cnt FROM events
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
       AND event_type='proactive.message.created'
       AND occurred_at >= $4 AND occurred_at < $5`,
    [tenantId, agentId, userId, range.start, range.end],
  );
  const cnt = Number(dayCount.rows[0]?.cnt ?? 0);
  if (cnt >= settings.dailyLimit) return { skip: 'DAILY_LIMIT', settings };

  if (settings.minIntervalMinutes > 0) {
    const last = await db.query(
      `SELECT occurred_at FROM events
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
         AND event_type='proactive.message.created'
       ORDER BY occurred_at DESC LIMIT 1`,
      [tenantId, agentId, userId],
    );
    const lastAt = last.rows[0]?.occurred_at ? new Date(last.rows[0].occurred_at as string | Date) : null;
    if (lastAt && now.getTime() - lastAt.getTime() < settings.minIntervalMinutes * 60_000) {
      return { skip: 'MIN_INTERVAL', settings };
    }
  }
  return { skip: null, settings };
}

export async function runProactiveMessage(
  tenantId: string,
  input: {
    agentId: string;
    userId: string;
    jobId: string;
    correlationId?: string | null;
    now?: Date;
    observationId?: string | null;
    eventId?: string | null;
    goalId?: string | null;
    interestId?: string | null;
  },
): Promise<ProactiveOutcome> {
  const now = input.now ?? clockNow();
  const { agentId, userId, jobId } = input;
  const correlationId = input.correlationId ?? null;
  const db = poolDb();
  const skip = async (reasonCode: string, extra?: Record<string, unknown>): Promise<ProactiveOutcome> => {
    await writeSkipAudit(db, tenantId, userId, agentId, jobId, reasonCode, correlationId, extra);
    return { status: 'skipped', reasonCode };
  };
  const fail = async (reasonCode: string, error: string): Promise<ProactiveOutcome> => {
    await writeAudit(db as never, {
      tenantId,
      actorType: 'agent_runtime',
      actorId: 'proactive',
      action: 'proactive.message',
      targetType: 'user',
      targetId: userId,
      outcome: 'failure',
      reasonCode,
      correlationId,
      metadata: { jobId, agentId, error: error.slice(0, 200) },
    });
    return { status: 'failed', reasonCode, error };
  };

  if (!isUuid(agentId) || !isUuid(userId)) return fail('INVALID_ARGUMENT', 'agentId/userId 非法');

  // 作用域：用户属于租户且 Agent 属于租户且未停用/归档。
  const scope = await query(
    `SELECT u.id AS user_id, u.username, a.id AS agent_id
     FROM users u JOIN agents a ON a.tenant_id = u.tenant_id
     WHERE u.id=$1 AND a.id=$2 AND u.tenant_id=$3
       AND u.disabled_at IS NULL AND a.archived_at IS NULL LIMIT 1`,
    [userId, agentId, tenantId],
  );
  if (!scope.rows[0]) return skip('SCOPE_MISMATCH');
  const userName = String(scope.rows[0].username ?? '');

  // 执行前复检（不满足则不调用模型，直接审计 skip）。
  const pre = await checkGates(db, tenantId, agentId, userId, now);
  if (pre.skip) return skip(pre.skip);

  const dateKey = localDateKey(now, pre.settings.quietHours.timezone);
  const window = computeProactiveWindow(now.getTime(), pre.settings.minIntervalMinutes);
  const suffix = proactiveDedupeSuffix(tenantId, agentId, userId, dateKey, window);
  const createdKey = `proactive-created:${suffix}`;
  const existed = await query(`SELECT aggregate_id FROM events WHERE tenant_id=$1 AND idempotency_key=$2 LIMIT 1`, [
    tenantId,
    createdKey,
  ]);
  if (existed.rows[0]) {
    return { status: 'duplicate', messageId: String(existed.rows[0].aggregate_id) };
  }

  const unified = getConfig().CONTEXT_ENGINE === 'unified';
  let resolvedTrigger: Awaited<ReturnType<typeof resolveProactiveTrigger>> | null = null;
  if (unified) {
    resolvedTrigger = await resolveProactiveTrigger({
      tenantId,
      agentId,
      userId,
      observationId: input.observationId ?? null,
      eventId: input.eventId ?? null,
      goalId: input.goalId ?? null,
      interestId: input.interestId ?? null,
    });
    if (!resolvedTrigger.ok || !resolvedTrigger.trigger) {
      return skip(resolvedTrigger.reasonCode ?? 'NO_TRIGGER', {
        triggerResolution: resolvedTrigger.reasonCode ?? 'NO_TRIGGER',
        detail: resolvedTrigger.detail ?? null,
      });
    }
  }

  try {
    await preflightCapability(
      tenantId,
      {
        agentId,
        userId,
        taskType: 'proactive',
        source: 'proactive.message',
        correlationId: correlationId ?? null,
      },
      'llm.chat',
    );
  } catch (err) {
    if (err instanceof AppError && err.code === 'CONSENT_REQUIRED') {
      return skip('CONSENT_REQUIRED');
    }
    return fail('PROVIDER_UNAVAILABLE', err instanceof Error ? err.message : String(err));
  }

  // 选取或按需创建唯一规范会话（统一走 ensureCanonicalConversation，排除已合并旧会话）。
  const canonical = await ensureCanonicalConversation(tenantId, agentId, userId, '主动关心');
  const conversationId = String(canonical.id);
  let goalId: string | null = null;
  let reason: string;
  let messages: ReturnType<typeof buildProactiveMessages>;

  if (unified && resolvedTrigger?.trigger) {
    const ctx = await buildUnifiedProactiveContext({
      tenantId,
      agentId,
      userId,
      userName,
      conversationId,
      trigger: resolvedTrigger.trigger,
      detail: resolvedTrigger.detail,
    });
    goalId =
      resolvedTrigger.trigger.kind === 'goal'
        ? resolvedTrigger.trigger.goalId
        : ctx.goals[0]?.id ?? null;
    reason = ctx.reason;
    messages = buildProactiveMessages({
      userName: ctx.userName,
      goals: ctx.goals,
      interests: ctx.interests,
      recentMessages: ctx.recentMessages,
      reason: ctx.reason,
      anchorText: ctx.anchorText,
    });
  } else {
    // legacy：保留 M8.2 之前的查询与 prompt 结构。
    const [goalsRes, interestsRes, recentRes] = await Promise.all([
      query(
        `SELECT id, title FROM goals
         WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND state='active' AND deleted_at IS NULL
         ORDER BY priority DESC, updated_at DESC LIMIT 3`,
        [tenantId, agentId, userId],
      ),
      query(
        `SELECT id, display_name FROM interest_profiles
         WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND state NOT IN ('archived','dormant')
         ORDER BY updated_at DESC LIMIT 3`,
        [tenantId, agentId, userId],
      ),
      query(
        `SELECT role, content FROM messages
         WHERE tenant_id=$1 AND conversation_id=$2 AND deleted_at IS NULL AND role IN ('user','assistant')
         ORDER BY created_at DESC LIMIT 8`,
        [tenantId, conversationId],
      ),
    ]);
    const goals = (goalsRes.rows as { id: string; title: string }[]).map((g) => ({ id: g.id, title: g.title }));
    const interests = (interestsRes.rows as { id: string; display_name: string }[]).map((i) => ({
      id: i.id,
      displayName: i.display_name,
    }));
    const recentMessages = (recentRes.rows as { role: string; content: string }[])
      .reverse()
      .map((m) => ({ role: m.role, content: m.content.slice(0, 300) }));
    goalId = goals[0]?.id ?? null;
    reason = goalId ? 'goal_followup' : interests[0] ? 'interest_review' : 'check_in';
    messages = buildProactiveMessages({ userName, goals, interests, recentMessages, reason });
  }
  const started = Date.now();
  let res;
  try {
    res = await completeChat(
      tenantId,
      {
        agentId,
        userId,
        taskType: 'proactive',
        usageTaskType: 'proactive_message',
        source: 'proactive.message',
        correlationId: correlationId ?? null,
      },
      { messages, taskType: 'proactive', timeoutMs: 30000 },
    );
  } catch (err) {
    const code = (err as { code?: string } | null)?.code ?? 'LLM_CALL_FAILED';
    return fail(code, err instanceof Error ? err.message : String(err));
  }
  void started;

  const content = parseProactiveOutput(res.text);
  if (!content) return fail('INVALID_PROACTIVE_OUTPUT', '主动消息输出不是合法 JSON 或为空/超长');

  // 写前事务：锁 + 复检 + 幂等 + 先写 requested 审计/事件，再写消息与 created 事件。
  try {
    const result = await withTransaction(async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`proactive:${suffix}`]);
      const already = await client.query(
        `SELECT aggregate_id FROM events WHERE tenant_id=$1 AND idempotency_key=$2 LIMIT 1`,
        [tenantId, createdKey],
      );
      if (already.rows[0]) {
        return { kind: 'duplicate' as const, messageId: String(already.rows[0].aggregate_id) };
      }
      const txDb: DbLike = {
        query: async (text: string, params?: unknown[]) => {
          const r = await client.query(text, params);
          return { rows: r.rows as Record<string, unknown>[], rowCount: r.rowCount };
        },
      };
      // 最终复检（模型调用期间开关/关系/频控可能变化）。
      const gate = await checkGates(txDb, tenantId, agentId, userId, now);
      if (gate.skip) {
        await writeSkipAudit(txDb, tenantId, userId, agentId, jobId, gate.skip, correlationId, { phase: 'final' });
        return { kind: 'skipped' as const, reasonCode: gate.skip };
      }
      const messageId = newId();
      // 写消息前先写审计与事件 proactive.message.requested。
      await writeAudit(client, {
        tenantId,
        actorType: 'agent_runtime',
        actorId: 'proactive',
        action: 'proactive.message.requested',
        targetType: 'conversation',
        targetId: conversationId,
        outcome: 'success',
        correlationId,
        metadata: { jobId, agentId, userId, goalId, reason, contentLength: content.length },
      });
      await appendEvent(client, {
        tenantId,
        agentId,
        userId,
        correlationId,
        eventType: 'proactive.message.requested',
        aggregateType: 'message',
        aggregateId: messageId,
        aggregateVersion: 1,
        idempotencyKey: `proactive-requested:${suffix}`,
        payload: { messageId, conversationId, goalId, reason, jobId },
      });
      await client.query(
        `INSERT INTO messages(
           id, tenant_id, conversation_id, role, content, meta, reply_to_message_id, created_at
         ) VALUES ($1,$2,$3,'assistant',$4,$5,NULL,$6)`,
        [
          messageId,
          tenantId,
          conversationId,
          content,
          JSON.stringify({ proactive: true, goalId, reason, jobId }),
          now,
        ],
      );
      await client.query(`UPDATE conversations SET updated_at=$3 WHERE id=$1 AND tenant_id=$2`, [
        conversationId,
        tenantId,
        now,
      ]);
      await appendEvent(client, {
        tenantId,
        agentId,
        userId,
        correlationId,
        eventType: 'proactive.message.created',
        aggregateType: 'message',
        aggregateId: messageId,
        aggregateVersion: 1,
        idempotencyKey: createdKey,
        payload: { messageId, conversationId, goalId, reason, jobId },
      });
      return { kind: 'created' as const, messageId };
    });
    if (result.kind === 'skipped') {
      return { status: 'skipped', reasonCode: result.reasonCode };
    }
    if (result.kind === 'duplicate') {
      return { status: 'duplicate', messageId: result.messageId };
    }
    return { status: 'created', messageId: result.messageId, conversationId, reasonCode: null };
  } catch (err) {
    return fail('PROACTIVE_WRITE_FAILED', err instanceof Error ? err.message : String(err));
  }
}

/** 给 HTTP 未读红点使用：最近一条主动消息（限当前租户/Agent/用户）。 */
export async function getLatestProactiveMessage(
  tenantId: string,
  agentId: string | null,
  userId: string,
): Promise<{ id: string; conversationId: string; createdAt: string } | null> {
  if (!agentId) return null;
  const { rows } = await query<{ id: string; conversation_id: string; created_at: Date }>(
    `SELECT m.id, m.conversation_id, m.created_at
     FROM messages m JOIN conversations c ON c.id = m.conversation_id
     WHERE m.tenant_id=$1 AND c.agent_id=$2 AND c.user_id=$3
       AND c.deleted_at IS NULL AND m.deleted_at IS NULL
       AND (m.meta->>'proactive') = 'true'
     ORDER BY m.created_at DESC LIMIT 1`,
    [tenantId, agentId, userId],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    id: r.id,
    conversationId: r.conversation_id,
    createdAt: new Date(r.created_at).toISOString(),
  };
}

export { getProactiveSettings };
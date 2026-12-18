import type pg from 'pg';
import type { MemoryClarity } from '@companion/contracts';
import { query, withTransaction } from '../db/pool.js';
import { appendEvent } from '../events/outbox.js';
import { writeAudit } from '../lib/audit.js';

/** 记忆清晰度衰减阈值（天，相对 last_seen_at）。 */
export const MEMORY_DECAY = {
  vividToClear: 7,
  clearToFuzzy: 21,
  fuzzyToTrace: 42,
  traceToForgotten: 60,
  highImportanceThreshold: 0.65,
} as const;

const RANK: Record<MemoryClarity, number> = {
  forgotten: 0,
  trace: 1,
  fuzzy: 2,
  clear: 3,
  vivid: 4,
};

/**
 * 纯函数：每日最多下降一级；pinned 或 importance≥0.65 时最低保持 clear，永不遗忘。
 * 如果存量记录当前低于保底清晰度，则直接提升到保底 clear。
 */
export function computeNextClarity(
  current: MemoryClarity,
  ageDays: number,
  importance: number,
  pinned = false,
): MemoryClarity {
  let next: MemoryClarity = current;
  if (current === 'vivid' && ageDays > MEMORY_DECAY.vividToClear) next = 'clear';
  else if (current === 'clear' && ageDays > MEMORY_DECAY.clearToFuzzy) next = 'fuzzy';
  else if (current === 'fuzzy' && ageDays > MEMORY_DECAY.fuzzyToTrace) next = 'trace';
  else if (current === 'trace' && ageDays > MEMORY_DECAY.traceToForgotten) next = 'forgotten';

  const floor: MemoryClarity | null =
    pinned || importance >= MEMORY_DECAY.highImportanceThreshold ? 'clear' : null;
  if (floor && RANK[next] < RANK[floor]) next = floor;
  return next;
}

/** 召回/编辑/置顶时恢复一级清晰度（最多恢复到 clear）。 */
export function recoverClarityOnRecall(current: MemoryClarity): MemoryClarity {
  if (current === 'trace') return 'fuzzy';
  if (current === 'fuzzy') return 'clear';
  if (current === 'clear' || current === 'vivid') return current;
  return current;
}

export interface LocalDateHour {
  date: string;
  hour: number;
}

function safeTimeZone(timeZone: unknown): string {
  if (typeof timeZone !== 'string' || !timeZone) return 'Asia/Shanghai';
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date());
    return timeZone;
  } catch {
    return 'Asia/Shanghai';
  }
}

/** 计算用户时区下的本地日期（YYYY-MM-DD）与小时（0-23），供每日维护调度使用。 */
export function localDateInTz(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: safeTimeZone(timeZone),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

export function localDateHourInTz(now: Date, timeZone: string): LocalDateHour {
  const tz = safeTimeZone(timeZone);
  const date = localDateInTz(now, tz);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const hourText = parts.find((p) => p.type === 'hour')?.value ?? '0';
  const hour = Math.min(23, Math.max(0, Number(hourText) || 0));
  return { date, hour };
}

/** 每日衰减维护时间：settings.memoryDecayHour（0-23，默认 3 点）。 */
export function memoryDecaySchedule(settings: Record<string, unknown>, now: Date): LocalDateHour & {
  timezone: string;
  hourSetting: number;
  due: boolean;
} {
  const timezone = safeTimeZone(settings.timezone);
  const rawHour = settings.memoryDecayHour;
  const hourSetting =
    typeof rawHour === 'number' && Number.isFinite(rawHour)
      ? Math.min(23, Math.max(0, Math.trunc(rawHour)))
      : typeof rawHour === 'string' && rawHour.trim() !== '' && Number.isFinite(Number(rawHour))
        ? Math.min(23, Math.max(0, Math.trunc(Number(rawHour))))
        : 3;
  const local = localDateHourInTz(now, timezone);
  return { ...local, timezone, hourSetting, due: local.hour >= hourSetting };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * 每日记忆衰减：按用户时区本地日期每天最多执行一次，
 * 由每日维护 Job（memory.decay.daily）或 owner 手动入口触发；GET 记忆卡不再产生写副作用。
 * 并发安全：advisory lock + settings 幂等 + 行锁 FOR UPDATE + 检查 UPDATE 返回行。
 */
export async function runMemoryDecayIfDue(
  tenantId: string,
  agentId: string,
  userId: string,
  opts: { now?: Date; trigger?: 'job' | 'manual' | 'lazy'; correlationId?: string | null } = {},
): Promise<{ ran: boolean; changed: number; date: string }> {
  const trigger = opts.trigger ?? 'manual';
  const now = opts.now ?? new Date();
  return withTransaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `memory-decay:${tenantId}:${agentId}:${userId}`,
    ]);
    const pref = await client.query<{ settings: unknown }>(
      `SELECT settings FROM user_agent_preferences WHERE tenant_id=$1 AND user_id=$2 FOR UPDATE`,
      [tenantId, userId],
    );
    const settings = asRecord(pref.rows[0]?.settings);
    const tz = safeTimeZone(settings.timezone);
    const date = localDateInTz(now, tz);
    const key = `memoryDecayDate:${agentId}`;
    if (settings[key] === date) return { ran: false, changed: 0, date };

    const atKey = `memoryDecayAt:${agentId}`;
    await client.query(
      `INSERT INTO user_agent_preferences(tenant_id, user_id, settings, updated_at)
       VALUES ($1,$2,$3::jsonb,now())
       ON CONFLICT (tenant_id, user_id)
       DO UPDATE SET settings = user_agent_preferences.settings || $3::jsonb, updated_at=now()`,
      [tenantId, userId, JSON.stringify({ [key]: date, [atKey]: now.toISOString() })],
    );

    const { rows } = await client.query<{
      id: string;
      clarity: MemoryClarity;
      importance: string | number;
      pinned: boolean;
      last_seen_at: Date;
      version: number;
    }>(
      `SELECT id, clarity, importance, pinned, last_seen_at, version
       FROM memory_records
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
         AND deleted_at IS NULL AND status IN ('active','validated','conflicted','candidate')
       FOR UPDATE`,
      [tenantId, agentId, userId],
    );

    let changed = 0;
    for (const r of rows) {
      const lastSeen = new Date(r.last_seen_at);
      const ageDays = (now.getTime() - lastSeen.getTime()) / 86_400_000;
      const next = computeNextClarity(
        r.clarity,
        ageDays,
        Number(r.importance),
        Boolean(r.pinned),
      );
      if (next === r.clarity) continue;
      const updated = await client.query<{ id: string; version: number }>(
        `UPDATE memory_records
         SET clarity=$4, clarity_changed_at=now(),
             forgotten_at=CASE WHEN $4='forgotten' THEN COALESCE(forgotten_at, now()) ELSE NULL END,
             version=version+1, updated_at=now()
         WHERE id=$1 AND tenant_id=$2 AND version=$3
         RETURNING id, version`,
        [r.id, tenantId, r.version, next],
      );
      const updatedRow = updated.rows[0];
      if (!updatedRow) continue; // 未实际更新：不写事件、不计数
      changed++;
      const newVersion = Number(updatedRow.version);
      await appendEvent(client, {
        tenantId,
        agentId,
        userId,
        correlationId: opts.correlationId ?? null,
        eventType: 'memory.clarity_changed',
        aggregateType: 'memory',
        aggregateId: r.id,
        aggregateVersion: newVersion,
        idempotencyKey: `decay:${r.id}:${date}:${r.clarity}->${next}`,
        payload: { from: r.clarity, to: next, date, prevVersion: r.version, version: newVersion },
      });
    }
    await writeAudit(client, {
      tenantId,
      actorType: 'system',
      actorId: `memory-decay:${trigger}`,
      action: 'memory.decay',
      targetType: 'agent',
      targetId: agentId,
      outcome: 'success',
      correlationId: opts.correlationId ?? null,
      metadata: { date, changed, trigger },
    });
    return { ran: true, changed, date };
  });
}

/** 记忆被注入上下文后：recall_count+1、刷新 last_seen_at，并恢复一级清晰度（最多 clear）。 */
export async function recordMemoryRecall(
  tenantId: string,
  memoryIds: string[],
  opts: { client?: pg.PoolClient; userId?: string; agentId?: string } = {},
): Promise<void> {
  const unique = Array.from(new Set(memoryIds.filter(Boolean)));
  if (unique.length === 0) return;
  const params: unknown[] = [tenantId, unique];
  let scope = '';
  if (opts.agentId) {
    params.push(opts.agentId);
    scope += ` AND agent_id=$${params.length}`;
  }
  if (opts.userId) {
    params.push(opts.userId);
    scope += ` AND user_id=$${params.length}`;
  }
  const sql = `
    UPDATE memory_records
       SET recall_count = recall_count + 1,
           last_seen_at = now(),
           clarity = CASE clarity WHEN 'trace' THEN 'fuzzy' WHEN 'fuzzy' THEN 'clear' ELSE clarity END,
           clarity_changed_at = CASE WHEN clarity IN ('trace','fuzzy') THEN now() ELSE clarity_changed_at END,
           forgotten_at = NULL
     WHERE tenant_id=$1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL${scope}`;
  if (opts.client) {
    await opts.client.query(sql, params);
  } else {
    await query(sql, params);
  }
}
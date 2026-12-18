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

function localDateInTz(now: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
  } catch {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * 惰性每日衰减：按用户本地日期（默认 Asia/Shanghai）每天最多执行一次，
 * 写入 user_agent_preferences.settings.memoryDecayDate 做幂等。
 */
export async function runMemoryDecayIfDue(
  tenantId: string,
  agentId: string,
  userId: string,
  opts: { now?: Date } = {},
): Promise<{ ran: boolean; changed: number; date: string }> {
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
    const tz = typeof settings.timezone === 'string' && settings.timezone ? settings.timezone : 'Asia/Shanghai';
    const date = localDateInTz(now, tz);
    const key = `memoryDecayDate:${agentId}`;
    if (settings[key] === date) return { ran: false, changed: 0, date };

    const nextSettings = { ...settings, [key]: date };
    await client.query(
      `INSERT INTO user_agent_preferences(tenant_id, user_id, settings, updated_at)
       VALUES ($1,$2,$3::jsonb,now())
       ON CONFLICT (tenant_id, user_id)
       DO UPDATE SET settings = user_agent_preferences.settings || $3::jsonb, updated_at=now()`,
      [tenantId, userId, JSON.stringify({ [key]: date })],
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
         AND deleted_at IS NULL AND status IN ('active','validated','conflicted','candidate')`,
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
      await client.query(
        `UPDATE memory_records
         SET clarity=$4, clarity_changed_at=now(),
             forgotten_at=CASE WHEN $4='forgotten' THEN COALESCE(forgotten_at, now()) ELSE NULL END,
             version=version+1, updated_at=now()
         WHERE id=$1 AND tenant_id=$2 AND version=$3`,
        [r.id, tenantId, r.version, next],
      );
      changed++;
      await appendEvent(client, {
        tenantId,
        agentId,
        userId,
        eventType: 'memory.clarity_changed',
        aggregateType: 'memory',
        aggregateId: r.id,
        aggregateVersion: r.version + 1,
        idempotencyKey: `decay:${r.id}:${date}:${r.clarity}->${next}`,
        payload: { from: r.clarity, to: next, date },
      });
    }
    await writeAudit(client, {
      tenantId,
      actorType: 'system',
      actorId: 'memory-decay',
      action: 'memory.decay',
      targetType: 'agent',
      targetId: agentId,
      outcome: 'success',
      metadata: { date, changed },
    });
    void nextSettings;
    return { ran: true, changed, date };
  });
}

/** 记忆被注入上下文后：recall_count+1、刷新 last_seen_at，并恢复一级清晰度（最多 clear）。 */
export async function recordMemoryRecall(
  tenantId: string,
  memoryIds: string[],
  opts: { client?: pg.PoolClient; userId?: string } = {},
): Promise<void> {
  const unique = Array.from(new Set(memoryIds.filter(Boolean)));
  if (unique.length === 0) return;
  const sql = `
    UPDATE memory_records
       SET recall_count = recall_count + 1,
           last_seen_at = now(),
           clarity = CASE clarity WHEN 'trace' THEN 'fuzzy' WHEN 'fuzzy' THEN 'clear' ELSE clarity END,
           clarity_changed_at = CASE WHEN clarity IN ('trace','fuzzy') THEN now() ELSE clarity_changed_at END,
           forgotten_at = NULL
     WHERE tenant_id=$1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL`;
  if (opts.client) {
    await opts.client.query(sql, [tenantId, unique]);
  } else {
    await query(sql, [tenantId, unique]);
  }
}
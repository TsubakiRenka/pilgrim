/**
 * M6：主动行为与预算默认值的应用设置（app_settings，camelCase）。
 * 默认关闭 proactive；写入时校验、合并、审计 + 事件。
 */
import type pg from 'pg';
import { query, withTransaction } from '../db/pool.js';
import { AppError } from '../lib/errors.js';
import { writeAudit } from '../lib/audit.js';
import { appendEvent } from '../events/outbox.js';
import type {
  BudgetDefaults,
  ProactiveSettings,
  UpdateBudgetDefaultsRequest,
  UpdateProactiveSettingsRequest,
} from '@companion/contracts';

export const DEFAULT_PROACTIVE_SETTINGS: ProactiveSettings = {
  enabled: false,
  quietHours: { start: '23:00', end: '08:00', timezone: 'Asia/Shanghai' },
  dailyLimit: 3,
  minIntervalMinutes: 120,
};

export const DEFAULT_BUDGET_DEFAULTS: BudgetDefaults = {
  maxModelCalls: 20,
  maxTokens: 20000,
  maxCost: 1.0,
  maxDurationSeconds: 300,
};

type Queryable = Pick<pg.Pool, 'query'> | Pick<pg.PoolClient, 'query'>;

function isValidTime(v: unknown): v is string {
  return typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
}

function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function nonNegInt(v: unknown, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/** 容错归一化（读取历史/手写 JSON 也绝不抛错，缺省套默认值）。 */
export function normalizeProactiveSettings(raw: unknown): ProactiveSettings {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const qh = obj.quietHours && typeof obj.quietHours === 'object' ? (obj.quietHours as Record<string, unknown>) : {};
  return {
    enabled: obj.enabled === true,
    quietHours: {
      start: isValidTime(qh.start) ? qh.start : DEFAULT_PROACTIVE_SETTINGS.quietHours.start,
      end: isValidTime(qh.end) ? qh.end : DEFAULT_PROACTIVE_SETTINGS.quietHours.end,
      timezone: isValidTimeZone(qh.timezone)
        ? qh.timezone
        : DEFAULT_PROACTIVE_SETTINGS.quietHours.timezone,
    },
    dailyLimit: nonNegInt(obj.dailyLimit, DEFAULT_PROACTIVE_SETTINGS.dailyLimit, 0, 100),
    minIntervalMinutes: nonNegInt(obj.minIntervalMinutes, DEFAULT_PROACTIVE_SETTINGS.minIntervalMinutes, 0, 10080),
  };
}

export function normalizeBudgetDefaults(raw: unknown): BudgetDefaults {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const maxCostRaw = typeof obj.maxCost === 'number' ? obj.maxCost : Number(obj.maxCost);
  return {
    maxModelCalls: nonNegInt(obj.maxModelCalls, DEFAULT_BUDGET_DEFAULTS.maxModelCalls, 0, 100000),
    maxTokens: nonNegInt(obj.maxTokens, DEFAULT_BUDGET_DEFAULTS.maxTokens, 0, 100000000),
    maxCost:
      Number.isFinite(maxCostRaw) && maxCostRaw >= 0
        ? Math.min(1_000_000, maxCostRaw)
        : DEFAULT_BUDGET_DEFAULTS.maxCost,
    maxDurationSeconds: nonNegInt(obj.maxDurationSeconds, DEFAULT_BUDGET_DEFAULTS.maxDurationSeconds, 0, 86400),
  };
}

/** 合并更新项并校验（PUT 部分字段更新）；非法输入抛 AppError.validation。 */
export function mergeProactiveSettings(current: ProactiveSettings, patch: UpdateProactiveSettingsRequest): ProactiveSettings {
  const next: ProactiveSettings = {
    enabled: patch.enabled ?? current.enabled,
    quietHours: { ...current.quietHours },
    dailyLimit: current.dailyLimit,
    minIntervalMinutes: current.minIntervalMinutes,
  };
  if (patch.quietHours) {
    const qh = patch.quietHours;
    if (qh.start !== undefined) {
      if (!isValidTime(qh.start)) throw AppError.validation('静默开始时间必须为 HH:MM');
      next.quietHours.start = qh.start;
    }
    if (qh.end !== undefined) {
      if (!isValidTime(qh.end)) throw AppError.validation('静默结束时间必须为 HH:MM');
      next.quietHours.end = qh.end;
    }
    if (qh.timezone !== undefined) {
      if (!isValidTimeZone(qh.timezone)) throw AppError.validation('时区必须是合法的 IANA 时区');
      next.quietHours.timezone = qh.timezone;
    }
  }
  if (patch.dailyLimit !== undefined) {
    if (!Number.isInteger(patch.dailyLimit) || patch.dailyLimit < 0 || patch.dailyLimit > 100) {
      throw AppError.validation('每日上限必须为 0..100 的整数');
    }
    next.dailyLimit = patch.dailyLimit;
  }
  if (patch.minIntervalMinutes !== undefined) {
    if (!Number.isInteger(patch.minIntervalMinutes) || patch.minIntervalMinutes < 0 || patch.minIntervalMinutes > 10080) {
      throw AppError.validation('最小间隔必须为 0..10080 的整数（分钟）');
    }
    next.minIntervalMinutes = patch.minIntervalMinutes;
  }
  return next;
}

export function mergeBudgetDefaults(current: BudgetDefaults, patch: UpdateBudgetDefaultsRequest): BudgetDefaults {
  const next = { ...current };
  if (patch.maxModelCalls !== undefined) {
    if (!Number.isInteger(patch.maxModelCalls) || patch.maxModelCalls < 0) {
      throw AppError.validation('最大模型调用次数必须为非负整数');
    }
    next.maxModelCalls = patch.maxModelCalls;
  }
  if (patch.maxTokens !== undefined) {
    if (!Number.isInteger(patch.maxTokens) || patch.maxTokens < 0) {
      throw AppError.validation('最大 Token 数必须为非负整数');
    }
    next.maxTokens = patch.maxTokens;
  }
  if (patch.maxCost !== undefined) {
    if (typeof patch.maxCost !== 'number' || !Number.isFinite(patch.maxCost) || patch.maxCost < 0) {
      throw AppError.validation('最大成本必须为非负数字');
    }
    next.maxCost = patch.maxCost;
  }
  if (patch.maxDurationSeconds !== undefined) {
    if (!Number.isInteger(patch.maxDurationSeconds) || patch.maxDurationSeconds < 0) {
      throw AppError.validation('最大时长必须为非负整数（秒）');
    }
    next.maxDurationSeconds = patch.maxDurationSeconds;
  }
  return next;
}

async function readSetting(db: Queryable, tenantId: string, key: string): Promise<unknown> {
  const { rows } = await db.query<{ value: unknown }>(
    `SELECT value FROM app_settings WHERE tenant_id=$1 AND key=$2 LIMIT 1`,
    [tenantId, key],
  );
  return rows[0]?.value;
}

export async function getProactiveSettings(tenantId: string, db?: Queryable): Promise<ProactiveSettings> {
  return normalizeProactiveSettings(await readSetting(db ?? queryDb(), tenantId, 'proactive'));
}

export async function getBudgetDefaults(tenantId: string, db?: Queryable): Promise<BudgetDefaults> {
  return normalizeBudgetDefaults(await readSetting(db ?? queryDb(), tenantId, 'budget_defaults'));
}

// 让默认读取也能使用统一 query；显式传入 client 时在事务内读取。
function queryDb(): Queryable {
  return { query: ((text: string, params?: unknown[]) => query(text, params)) as pg.Pool['query'] };
}

export async function updateProactiveSettings(
  tenantId: string,
  input: UpdateProactiveSettingsRequest,
  actor: { userId: string; correlationId?: string | null },
): Promise<ProactiveSettings> {
  return withTransaction(async (client) => {
    const cur = normalizeProactiveSettings(await readSetting(client, tenantId, 'proactive'));
    const next = mergeProactiveSettings(cur, input);
    await client.query(
      `INSERT INTO app_settings(tenant_id, key, value, updated_at)
       VALUES ($1,'proactive',$2,now())
       ON CONFLICT (tenant_id, key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`,
      [tenantId, JSON.stringify(next)],
    );
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'settings.proactive.update',
      targetType: 'app_setting',
      targetId: 'proactive',
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: { enabled: next.enabled, dailyLimit: next.dailyLimit, minIntervalMinutes: next.minIntervalMinutes },
    });
    await appendEvent(client, {
      tenantId,
      userId: actor.userId,
      correlationId: actor.correlationId ?? null,
      eventType: 'settings.proactive_updated',
      aggregateType: 'app_setting',
      aggregateId: SETTING_EVENT_AGGREGATE_ID,
      aggregateVersion: 1,
      payload: { key: 'proactive', enabled: next.enabled, dailyLimit: next.dailyLimit },
    });
    return next;
  });
}

export async function updateBudgetDefaults(
  tenantId: string,
  input: UpdateBudgetDefaultsRequest,
  actor: { userId: string; correlationId?: string | null },
): Promise<BudgetDefaults> {
  return withTransaction(async (client) => {
    const cur = normalizeBudgetDefaults(await readSetting(client, tenantId, 'budget_defaults'));
    const next = mergeBudgetDefaults(cur, input);
    await client.query(
      `INSERT INTO app_settings(tenant_id, key, value, updated_at)
       VALUES ($1,'budget_defaults',$2,now())
       ON CONFLICT (tenant_id, key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`,
      [tenantId, JSON.stringify(next)],
    );
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'settings.budget_defaults.update',
      targetType: 'app_setting',
      targetId: 'budget_defaults',
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: { ...next },
    });
    await appendEvent(client, {
      tenantId,
      userId: actor.userId,
      correlationId: actor.correlationId ?? null,
      eventType: 'settings.budget_defaults_updated',
      aggregateType: 'app_setting',
      aggregateId: SETTING_EVENT_AGGREGATE_ID,
      aggregateVersion: 1,
      payload: { key: 'budget_defaults', ...next },
    });
    return next;
  });
}

/** 固定 UUID 作为 app_settings 事件的聚合 ID（events.aggregate_id 为 uuid 列）。 */
export const SETTING_EVENT_AGGREGATE_ID = '00000000-0000-4000-8000-000000000012';
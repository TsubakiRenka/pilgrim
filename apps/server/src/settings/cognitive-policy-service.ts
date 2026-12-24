/**
 * M15.5 收尾：认知策略、自主活动偏好与休眠运行状态的租户级设置。
 * 只控制资源/认知调用预算与后台开关，不改变安全策略、权限或历史数据。
 */
import type pg from 'pg';
import { query, withTransaction } from '../db/pool.js';
import { AppError } from '../lib/errors.js';
import { writeAudit } from '../lib/audit.js';
import { appendEvent } from '../events/outbox.js';

export interface CognitivePolicy {
  allowL3: boolean;
  allowL1Consultation: boolean;
  maxModelCallsPerTurn: number;
  maxDurationMs: number;
  maxOutputTokens: number;
  l1ContextBudget: number;
  maxCognitiveDepth: number;
}

export interface AutonomyPolicy {
  /** 自主探索总开关；关闭后后台探索/视频活动不调用模型。 */
  autonomousActivityEnabled: boolean;
  /** 允许主体基于真实经历主动分享；仍受主动行为设置与关系/联系边界约束。 */
  allowProactiveShare: boolean;
  /** 探索偏好：cautious=优先熟悉主题，balanced=均衡，exploratory=更容易换题。 */
  explorationPreference: 'cautious' | 'balanced' | 'exploratory';
  /** 休眠模式：暂停后台认知/主动行为，仅保留主人实时对话。 */
  sleepMode: boolean;
  /** M15.5.2 追加（FIX-063）：自主行动审批策略。read_only=只读；confirm_each_write=对外写入逐次确认；low_risk_auto=明确授权范围内低风险自主执行。 */
  actionPolicyMode: 'read_only' | 'confirm_each_write' | 'low_risk_auto';
  /** low_risk_auto 模式下允许免逐次审批的低风险能力（资源消耗/敏感/主人隐私永不在此列）。 */
  lowRiskCapabilities: string[];
  /** 安静时段（仅约束自主/定时/事件触发的对外主动行为；主人实时对话优先，不受影响）。 */
  quietHoursEnabled: boolean;
  quietHoursStart: string;
  quietHoursEnd: string;
  quietHoursTimeZone: string;
  /** M15.5.1 后台活动默认有限资源上限（不是用户付费金额）。 */
  backgroundMaxModelCallsPerActivity: number;
  backgroundMaxTokensPerActivity: number;
  backgroundMaxDurationMs: number;
  backgroundMaxDownloadBytes: number;
  backgroundMaxActivitiesPerDay: number;
  backgroundMaxFramesPerVideo: number;
}

export const DEFAULT_COGNITIVE_POLICY: CognitivePolicy = {
  allowL3: true,
  allowL1Consultation: true,
  maxModelCallsPerTurn: 3,
  maxDurationMs: 45_000,
  maxOutputTokens: 1024,
  l1ContextBudget: 768,
  maxCognitiveDepth: 1,
};

export const DEFAULT_AUTONOMY_POLICY: AutonomyPolicy = {
  autonomousActivityEnabled: true,
  allowProactiveShare: true,
  explorationPreference: 'balanced',
  sleepMode: false,
  actionPolicyMode: 'low_risk_auto',
  lowRiskCapabilities: ['bilibili.like', 'bilibili.favorite', 'bilibili.follow', 'qq.group.reply', 'qq.group.proactive'],
  quietHoursEnabled: false,
  quietHoursStart: '23:00',
  quietHoursEnd: '07:00',
  quietHoursTimeZone: 'Asia/Shanghai',
  backgroundMaxModelCallsPerActivity: 8,
  backgroundMaxTokensPerActivity: 12_000,
  backgroundMaxDurationMs: 180_000,
  backgroundMaxDownloadBytes: 64 * 1024 * 1024,
  backgroundMaxActivitiesPerDay: 6,
  backgroundMaxFramesPerVideo: 6,
};

type Queryable = Pick<pg.Pool, 'query'> | Pick<pg.PoolClient, 'query'>;
const EVENT_AGGREGATE_ID = '00000000-0000-4000-8000-000000000055';

function qdb(): Queryable {
  return { query: ((text: string, params?: unknown[]) => query(text, params)) as pg.Pool['query'] };
}
async function readSetting(db: Queryable, tenantId: string, key: string): Promise<unknown> {
  const { rows } = await db.query<{ value: unknown }>(
    `SELECT value FROM app_settings WHERE tenant_id=$1 AND key=$2 LIMIT 1`, [tenantId, key],
  );
  return rows[0]?.value;
}
function intRange(v: unknown, fallback: number, min: number, max: number): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}
function normalizeClock(v: unknown, fallback: string): string {
  const s = String(v ?? '').trim();
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(s) ? s : fallback;
}
function normalizeTimeZone(v: unknown): string {
  const s = String(v ?? '').trim();
  if (!s) return DEFAULT_AUTONOMY_POLICY.quietHoursTimeZone;
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: s }).format(new Date());
    return s.slice(0, 80);
  } catch {
    return DEFAULT_AUTONOMY_POLICY.quietHoursTimeZone;
  }
}

/** 判断指定时刻是否处于安静时段（跨午夜支持；start==end 视为未配置范围）。 */
export function isQuietHoursNow(policy: Pick<AutonomyPolicy, 'quietHoursEnabled' | 'quietHoursStart' | 'quietHoursEnd' | 'quietHoursTimeZone'>, at: Date = new Date()): boolean {
  if (!policy.quietHoursEnabled) return false;
  const start = policy.quietHoursStart;
  const end = policy.quietHoursEnd;
  if (start === end) return false;
  let hhmm = '';
  try {
    hhmm = new Intl.DateTimeFormat('en-GB', { timeZone: policy.quietHoursTimeZone || 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
  } catch {
    hhmm = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
  }
  if (start < end) return hhmm >= start && hhmm < end;
  return hhmm >= start || hhmm < end;
}

export function normalizeCognitivePolicy(raw: unknown): CognitivePolicy {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    allowL3: o.allowL3 !== false,
    allowL1Consultation: o.allowL1Consultation !== false,
    maxModelCallsPerTurn: intRange(o.maxModelCallsPerTurn, DEFAULT_COGNITIVE_POLICY.maxModelCallsPerTurn, 1, 4),
    maxDurationMs: intRange(o.maxDurationMs, DEFAULT_COGNITIVE_POLICY.maxDurationMs, 1000, 120_000),
    maxOutputTokens: intRange(o.maxOutputTokens, DEFAULT_COGNITIVE_POLICY.maxOutputTokens, 128, 4096),
    l1ContextBudget: intRange(o.l1ContextBudget, DEFAULT_COGNITIVE_POLICY.l1ContextBudget, 256, 2048),
    maxCognitiveDepth: intRange(o.maxCognitiveDepth, DEFAULT_COGNITIVE_POLICY.maxCognitiveDepth, 1, 2),
  };
}

export function normalizeAutonomyPolicy(raw: unknown): AutonomyPolicy {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const pref = o.explorationPreference;
  return {
    autonomousActivityEnabled: o.autonomousActivityEnabled !== false,
    allowProactiveShare: o.allowProactiveShare !== false,
    explorationPreference: pref === 'cautious' || pref === 'exploratory' ? pref : 'balanced',
    sleepMode: o.sleepMode === true,
    actionPolicyMode: o.actionPolicyMode === 'read_only' || o.actionPolicyMode === 'confirm_each_write' ? o.actionPolicyMode : 'low_risk_auto',
    lowRiskCapabilities: Array.isArray(o.lowRiskCapabilities)
      ? [...new Set(o.lowRiskCapabilities.map((s) => String(s).trim()).filter((s) => /^[a-z][a-z0-9_.-]{2,120}$/.test(s)))].slice(0, 40)
      : [...DEFAULT_AUTONOMY_POLICY.lowRiskCapabilities],
    quietHoursEnabled: o.quietHoursEnabled === true,
    quietHoursStart: normalizeClock(o.quietHoursStart, DEFAULT_AUTONOMY_POLICY.quietHoursStart),
    quietHoursEnd: normalizeClock(o.quietHoursEnd, DEFAULT_AUTONOMY_POLICY.quietHoursEnd),
    quietHoursTimeZone: normalizeTimeZone(o.quietHoursTimeZone),
    backgroundMaxModelCallsPerActivity: intRange(o.backgroundMaxModelCallsPerActivity, DEFAULT_AUTONOMY_POLICY.backgroundMaxModelCallsPerActivity, 1, 16),
    backgroundMaxTokensPerActivity: intRange(o.backgroundMaxTokensPerActivity, DEFAULT_AUTONOMY_POLICY.backgroundMaxTokensPerActivity, 512, 64_000),
    backgroundMaxDurationMs: intRange(o.backgroundMaxDurationMs, DEFAULT_AUTONOMY_POLICY.backgroundMaxDurationMs, 10_000, 600_000),
    backgroundMaxDownloadBytes: intRange(o.backgroundMaxDownloadBytes, DEFAULT_AUTONOMY_POLICY.backgroundMaxDownloadBytes, 1024 * 1024, 256 * 1024 * 1024),
    backgroundMaxActivitiesPerDay: intRange(o.backgroundMaxActivitiesPerDay, DEFAULT_AUTONOMY_POLICY.backgroundMaxActivitiesPerDay, 1, 24),
    backgroundMaxFramesPerVideo: intRange(o.backgroundMaxFramesPerVideo, DEFAULT_AUTONOMY_POLICY.backgroundMaxFramesPerVideo, 4, 8),
  };
}

function mergePolicy<T extends Record<string, unknown>>(current: T, patch: Record<string, unknown>, normalizer: (v: unknown) => T): T {
  return normalizer({ ...current, ...patch });
}

export async function getCognitivePolicy(tenantId: string, db?: Queryable): Promise<CognitivePolicy> {
  return normalizeCognitivePolicy(await readSetting(db ?? qdb(), tenantId, 'cognitive_policy'));
}
export async function getAutonomyPolicy(tenantId: string, db?: Queryable): Promise<AutonomyPolicy> {
  return normalizeAutonomyPolicy(await readSetting(db ?? qdb(), tenantId, 'autonomy_policy'));
}
export async function isSleepMode(tenantId: string, db?: Queryable): Promise<boolean> {
  return (await getAutonomyPolicy(tenantId, db)).sleepMode;
}

async function saveSetting(
  tenantId: string,
  key: 'cognitive_policy' | 'autonomy_policy',
  next: unknown,
  actor: { userId: string; correlationId?: string | null },
  action: string,
  eventType: string,
): Promise<void> {
  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO app_settings(tenant_id, key, value, updated_at) VALUES ($1,$2,$3,now())
       ON CONFLICT (tenant_id, key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`,
      [tenantId, key, JSON.stringify(next)],
    );
    await writeAudit(client, {
      tenantId, actorType: 'user', actorId: actor.userId, action, targetType: 'app_setting', targetId: key,
      outcome: 'success', correlationId: actor.correlationId ?? null, metadata: next as Record<string, unknown>,
    });
    await appendEvent(client, {
      tenantId, userId: actor.userId, correlationId: actor.correlationId ?? null, eventType,
      aggregateType: 'app_setting', aggregateId: EVENT_AGGREGATE_ID, aggregateVersion: 1,
      payload: { key, ...(next as Record<string, unknown>) },
    });
  });
}

export async function updateCognitivePolicy(
  tenantId: string,
  patch: Partial<CognitivePolicy>,
  actor: { userId: string; correlationId?: string | null },
): Promise<CognitivePolicy> {
  if (patch.maxModelCallsPerTurn !== undefined && (!Number.isInteger(patch.maxModelCallsPerTurn) || patch.maxModelCallsPerTurn < 1 || patch.maxModelCallsPerTurn > 4)) {
    throw AppError.validation('每轮最多模型调用次数必须为 1..4 的整数');
  }
  if (patch.maxDurationMs !== undefined && (!Number.isInteger(patch.maxDurationMs) || patch.maxDurationMs < 1000 || patch.maxDurationMs > 120000)) {
    throw AppError.validation('单轮最长时长必须为 1000..120000 毫秒');
  }
  if (patch.maxOutputTokens !== undefined && (!Number.isInteger(patch.maxOutputTokens) || patch.maxOutputTokens < 128 || patch.maxOutputTokens > 4096)) {
    throw AppError.validation('单次输出上限必须为 128..4096 Token');
  }
  if (patch.l1ContextBudget !== undefined && (!Number.isInteger(patch.l1ContextBudget) || patch.l1ContextBudget < 256 || patch.l1ContextBudget > 2048)) {
    throw AppError.validation('L1 上下文预算必须为 256..2048 Token');
  }
  const cur = await getCognitivePolicy(tenantId);
  const next = mergePolicy(cur as unknown as Record<string, unknown>, patch as Record<string, unknown>, (v) => normalizeCognitivePolicy(v) as unknown as Record<string, unknown>) as unknown as CognitivePolicy;
  await saveSetting(tenantId, 'cognitive_policy', next, actor, 'settings.cognitive_policy.update', 'settings.cognitive_policy_updated');
  return next;
}

export async function updateAutonomyPolicy(
  tenantId: string,
  patch: Partial<AutonomyPolicy>,
  actor: { userId: string; correlationId?: string | null },
): Promise<AutonomyPolicy> {
  const cur = await getAutonomyPolicy(tenantId);
  const next = normalizeAutonomyPolicy({ ...cur, ...patch });
  await saveSetting(tenantId, 'autonomy_policy', next, actor, 'settings.autonomy_policy.update', 'settings.autonomy_policy_updated');
  return next;
}

export async function getRuntimeState(tenantId: string): Promise<{ sleepMode: boolean }> {
  return { sleepMode: await isSleepMode(tenantId) };
}
export async function updateRuntimeState(
  tenantId: string,
  patch: { sleepMode?: boolean },
  actor: { userId: string; correlationId?: string | null },
): Promise<{ sleepMode: boolean }> {
  const next = await updateAutonomyPolicy(tenantId, { sleepMode: patch.sleepMode === true }, actor);
  return { sleepMode: next.sleepMode };
}

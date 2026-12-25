/**
 * M15.2 B1/B2：调用级预算账本。
 * - 归属：callId（逻辑调用）/attemptId（真实供应商尝试）/correlationId（用户操作或独立任务根）；
 * - 预留：按 attemptId 唯一，在一个短事务里按稳定顺序对所有适用限额做 已结算 + 有效预留 + 本次上界 ≤ 限额；
 * - 结算：同一 attemptId 只结算一次；未知结果保留 pending_reconcile 占用，迟到回执只补差；
 * - 限额：租户日/月（配置或显式行）、伙伴、用户、任务类别、单目标、插件实例、媒体会话、单次调用。
 */
import type pg from 'pg';
import { query, withTransaction } from '../db/pool.js';
import { AppError } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { getConfig } from '../config.js';
import { extractPricing } from '../connections/connection-service.js';
import { estimateTokensFromText, estimateLlmInputTokens } from './registry.js';

type Queryable = Pick<pg.Pool, 'query'> | Pick<pg.PoolClient, 'query'>;

export interface BudgetConnection {
  id: string;
  adapter: string;
  config: Record<string, unknown> | null;
  data_policy?: Record<string, unknown> | null;
}

export interface BudgetCallContext {
  agentId?: string | null;
  userId?: string | null;
  correlationId?: string | null;
  taskType?: string | null;
  source?: string | null;
  goalId?: string | null;
  pluginInstanceId?: string | null;
  mediaSessionId?: string | null;
  callId?: string | null;
  attemptId?: string | null;
  priorityClass?: 'foreground' | 'background';
}

export interface BudgetLimitRow {
  id: string | null;
  limitKey: string;
  scopeType: string;
  scopeId: string;
  period: string;
  limitUsd: number;
  currency: string;
  timezone: string;
  hardCap: boolean;
  reserveForForegroundUsd: number;
}

export interface BudgetReservation {
  id: string;
  tenantId: string;
  attemptId: string;
  callId: string | null;
  correlationId: string | null;
  capabilityKey: string;
  connectionId: string | null;
  reservedUsd: number;
  status: string;
  pricingKnown: boolean;
  duplicate?: boolean;
}

function roundUsd6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/**
 * F056：免费/fake/明确全 0 单价/无定价且未显式计费的本地模型不占付费预算。
 * - 若连接显式配置了非零单价（即使 processingLocation=local_only），必须纳入预算预留与结算，不再因 local_only 静默豁免；
 * - 只有明确标记 localBudgetMode='exempt'|'free'、adapter='fake'、全 0 单价、或无定价表且 local_only（非 priced）才豁免；
 * - 云端缺价格永不豁免（未知成本 ≠ 0）。
 */
export function budgetExempt(conn: BudgetConnection, capabilityKey: string): boolean {
  if (conn.adapter === 'fake') return true;
  const policy = (conn.data_policy ?? {}) as Record<string, unknown>;
  const location = String(policy.processingLocation ?? policy.processing_location ?? '');
  const localBudgetMode = String(policy.localBudgetMode ?? '');
  if (localBudgetMode === 'exempt' || localBudgetMode === 'free') return true;
  const pricing = extractPricing(conn.config);
  const zero = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v === 0;
  const isZeroPriced = (): boolean => {
    if (!pricing || !pricing.version || !pricing.currency) return false;
    switch (capabilityKey) {
      case 'llm.chat':
        return zero(pricing.inputPer1k) && zero(pricing.outputPer1k);
      case 'embedding':
        return zero(pricing.inputPer1k);
      case 'vision.analyze':
        return zero(pricing.perImage);
      case 'audio.transcribe':
        return zero(pricing.perAudioSecond);
      case 'audio.synthesize':
        return zero(pricing.perCharacter);
      default:
        return false;
    }
  };
  if (pricing && pricing.version && pricing.currency) {
    // 显式定价表存在时：全 0 单价免除；任何非零或未知单价必须纳入预算（含 local_only）。
    return isZeroPriced();
  }
  // 无定价表：仅兼容未配置价格且非显式 priced 的 local_only 本地模型（并发/时长仍受 local-model-limits 约束）。
  if (location === 'local_only' && localBudgetMode !== 'priced') return true;
  return false;
}

/** 估算候选调用需要预留的预算上限；缺价格/缺计费量时退回保守 unknown 预留，绝不按 0 处理。 */
export function estimateBudgetReserve(
  conn: BudgetConnection,
  capabilityKey: string,
  input: unknown,
): { reserveUsd: number; pricingKnown: boolean } {
  const unknownReserve = getConfig().PAID_UNKNOWN_COST_RESERVE_USD;
  const fallback = { reserveUsd: unknownReserve, pricingKnown: false };
  const pricing = extractPricing(conn.config);
  if (!pricing || !pricing.version || !pricing.currency) return fallback;
  const data = (input ?? {}) as Record<string, unknown>;
  const positiveNum = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
  try {
    switch (capabilityKey) {
      case 'llm.chat': {
        if (typeof pricing.inputPer1k !== 'number' || typeof pricing.outputPer1k !== 'number') return fallback;
        // F058：同时计入 messages + 每条消息框架开销 + tools + responseSchema + toolChoice，不再因存在 messages 而漏算工具定义。
        const inTokens = Math.max(1, estimateLlmInputTokens(data));
        const maxOut = positiveNum(data.maxOutputTokens);
        // 明确全 0 单价的免费路由按已知 0 成本预留；付费路由缺输出计费量时仍保守按未知预留。
        if (maxOut === null && pricing.inputPer1k === 0 && pricing.outputPer1k === 0) return { reserveUsd: 0, pricingKnown: true };
        if (maxOut === null) return fallback;
        return {
          reserveUsd: roundUsd6((inTokens / 1000) * pricing.inputPer1k + (maxOut / 1000) * pricing.outputPer1k),
          pricingKnown: true,
        };
      }
      case 'embedding': {
        if (typeof pricing.inputPer1k !== 'number') return fallback;
        const text = Array.isArray(data.texts) ? data.texts.map(String).join(' ') : String(data.text ?? '');
        const tokens = Math.max(1, estimateTokensFromText(text).valueOf());
        return { reserveUsd: roundUsd6((tokens / 1000) * pricing.inputPer1k), pricingKnown: true };
      }
      case 'vision.analyze': {
        if (typeof pricing.perImage !== 'number') return fallback;
        const count = Math.max(1, Math.ceil(positiveNum(data.imageCount) ?? 1));
        return { reserveUsd: roundUsd6(count * pricing.perImage), pricingKnown: true };
      }
      case 'audio.transcribe': {
        if (typeof pricing.perAudioSecond !== 'number') return fallback;
        const audio = data.audio && typeof data.audio === 'object' ? (data.audio as Record<string, unknown>) : null;
        const seconds = positiveNum(data.durationSeconds) ?? positiveNum(audio?.durationSeconds);
        if (seconds === null) return fallback;
        return { reserveUsd: roundUsd6(seconds * pricing.perAudioSecond), pricingKnown: true };
      }
      case 'audio.synthesize': {
        if (typeof pricing.perCharacter !== 'number') return fallback;
        if (typeof data.text !== 'string') return fallback;
        return { reserveUsd: roundUsd6(data.text.length * pricing.perCharacter), pricingKnown: true };
      }
      default:
        return fallback;
    }
  } catch {
    return fallback;
  }
}

function limitMatches(ctx: BudgetCallContext, tenantId: string, capabilityKey: string, row: {
  scope_type: string;
  scope_id: string;
  period: string;
  enabled: boolean;
}): boolean {
  if (!row.enabled) return false;
  if (row.scope_type === 'call') return row.period === 'call' && (row.scope_id === '*' || row.scope_id === capabilityKey);
  if (row.period === 'call') return false;
  switch (row.scope_type) {
    case 'tenant':
      return row.scope_id === tenantId;
    case 'agent':
      return !!ctx.agentId && row.scope_id === ctx.agentId;
    case 'user':
      return !!ctx.userId && row.scope_id === ctx.userId;
    case 'task_category':
      return row.scope_id === (ctx.taskType ?? capabilityKey);
    case 'goal':
      return !!ctx.goalId && row.scope_id === ctx.goalId;
    case 'plugin_instance':
      return !!ctx.pluginInstanceId && row.scope_id === ctx.pluginInstanceId;
    case 'media_session':
      return !!ctx.mediaSessionId && row.scope_id === ctx.mediaSessionId;
    default:
      return false;
  }
}

async function loadApplicableLimits(
  client: Queryable,
  tenantId: string,
  ctx: BudgetCallContext,
  capabilityKey: string,
): Promise<BudgetLimitRow[]> {
  const { rows } = await client.query(
    `SELECT id, scope_type, scope_id, period, limit_usd::float8 AS limit_usd, currency, timezone,
            hard_cap, reserve_for_foreground_usd::float8 AS reserve_for_foreground_usd, enabled
       FROM usage_budget_limits WHERE tenant_id=$1 ORDER BY scope_type, scope_id, period, currency, id`,
    [tenantId],
  );
  const out: BudgetLimitRow[] = [];
  for (const r of rows) {
    if (!limitMatches(ctx, tenantId, capabilityKey, r as { scope_type: string; scope_id: string; period: string; enabled: boolean })) continue;
    out.push({
      id: String(r.id),
      limitKey: `limit:${String(r.id)}`,
      scopeType: String(r.scope_type),
      scopeId: String(r.scope_id),
      period: String(r.period),
      limitUsd: Number(r.limit_usd),
      currency: String(r.currency),
      timezone: String(r.timezone),
      hardCap: r.hard_cap === true,
      reserveForForegroundUsd: Number(r.reserve_for_foreground_usd ?? 0),
    });
  }
  const configBudget = getConfig().PAID_DAILY_BUDGET_USD;
  if (Number.isFinite(configBudget) && configBudget > 0) {
    out.push({
      id: null,
      limitKey: 'config:tenant:day',
      scopeType: 'tenant',
      scopeId: tenantId,
      period: 'day',
      limitUsd: configBudget,
      currency: 'USD',
      timezone: 'UTC',
      hardCap: false,
      reserveForForegroundUsd: 0,
    });
  }
  return out.sort((a, b) => a.limitKey.localeCompare(b.limitKey));
}

async function periodForLimit(
  client: Queryable,
  limit: BudgetLimitRow,
): Promise<{ start: string; end: string }> {
  if (limit.period === 'call') {
    const now = new Date().toISOString();
    return { start: now, end: now };
  }
  const unit = limit.period === 'month' ? 'month' : 'day';
  const { rows } = await client.query<{ start: Date; end: Date }>(
    `SELECT (date_trunc($1, now() AT TIME ZONE $2) AT TIME ZONE $2) AS start,
            ((date_trunc($1, now() AT TIME ZONE $2) + CASE WHEN $1='day' THEN interval '1 day' ELSE interval '1 month' END) AT TIME ZONE $2) AS end`,
    [unit, limit.timezone],
  );
  const row = rows[0];
  if (!row) throw new AppError('INTERNAL_ERROR', '无法计算预算周期');
  return { start: new Date(row.start).toISOString(), end: new Date(row.end).toISOString() };
}

function scopeFilterSql(limit: BudgetLimitRow): { sql: string; param: string | null } {
  switch (limit.scopeType) {
    case 'tenant':
      return { sql: '', param: null };
    case 'agent':
      return { sql: 'AND u.agent_id=$4::uuid', param: limit.scopeId };
    case 'user':
      return { sql: 'AND u.user_id=$4::uuid', param: limit.scopeId };
    case 'task_category':
      return { sql: 'AND COALESCE(u.budget_category, u.task_type)=$4', param: limit.scopeId };
    case 'goal':
      return { sql: 'AND u.goal_id=$4::uuid', param: limit.scopeId };
    case 'plugin_instance':
      return { sql: 'AND u.plugin_instance_id=$4::uuid', param: limit.scopeId };
    case 'media_session':
      return { sql: 'AND u.media_session_id=$4::uuid', param: limit.scopeId };
    default:
      return { sql: '', param: null };
  }
}

/**
 * 统计某限额周期内已结算/未知费用（与网关旧口径一致：免费/fake/本地/zero 不占用）。
 * pending_reconcile 用量不计入 spent（由对应预留的 reserved_usd 继续占用，避免双计）。
 */
async function spentForLimit(
  client: Queryable,
  tenantId: string,
  limit: BudgetLimitRow,
  periodStart: string,
  periodEnd: string,
  unknownReserve: number,
): Promise<number> {
  const filter = scopeFilterSql(limit);
  const params: unknown[] = [tenantId, periodStart, periodEnd, unknownReserve, limit.currency];
  let scopeSql = filter.sql;
  if (filter.param !== null) {
    params.push(filter.param);
    scopeSql = scopeSql.replace('$4', '$6');
  }
  // 已明确成本的历史直接求和；未知成本仅对非豁免付费连接保守计入：
  // fake / local_only / 明确全 0 单价的历史未知行不得污染付费预算。
  const known = await client.query<{ spent: number }>(
    `SELECT COALESCE(sum(u.cost),0)::float8 AS spent
       FROM usage_records u
      WHERE u.tenant_id=$1
        AND u.created_at >= $2::timestamptz AND u.created_at < $3::timestamptz
        AND COALESCE(u.cost_currency, 'USD') = $5
        AND COALESCE(u.result_status,'succeeded') <> 'pending_reconcile'
        AND $4::numeric >= 0
        AND u.cost_known=true AND u.cost IS NOT NULL
        ${scopeSql}`,
    params,
  );
  const unknownRows = await client.query<{
    capability_key: string;
    conn_id: string | null;
    adapter: string | null;
    config: Record<string, unknown> | null;
    data_policy: Record<string, unknown> | null;
  }>(
    `SELECT u.capability_key, c.id AS conn_id, c.adapter, c.config, c.data_policy
       FROM usage_records u
       LEFT JOIN connections c ON c.id = u.connection_id AND c.tenant_id = u.tenant_id
      WHERE u.tenant_id=$1
        AND u.created_at >= $2::timestamptz AND u.created_at < $3::timestamptz
        AND COALESCE(u.cost_currency, 'USD') = $5
        AND COALESCE(u.result_status,'succeeded') <> 'pending_reconcile'
        AND $4::numeric >= 0
        AND (u.cost_known IS NOT TRUE OR u.cost IS NULL)
        ${scopeSql}`,
    params,
  );
  let unknownCharge = 0;
  for (const row of unknownRows.rows) {
    if (row.conn_id && row.adapter) {
      const exempt = budgetExempt(
        { id: row.conn_id, adapter: row.adapter, config: row.config ?? {}, data_policy: row.data_policy ?? {} },
        row.capability_key,
      );
      if (exempt) continue;
    }
    unknownCharge += unknownReserve;
  }
  return Number(known.rows[0]?.spent ?? 0) + unknownCharge;
}

async function reservedForLimit(
  client: Queryable,
  tenantId: string,
  limitKey: string,
  periodStart: string,
): Promise<number> {
  const { rows } = await client.query<{ reserved: number }>(
    `SELECT COALESCE(sum(rl.reserved_usd),0)::float8 AS reserved
       FROM usage_budget_reservation_limits rl
       JOIN usage_budget_reservations r ON r.id = rl.reservation_id AND r.tenant_id = rl.tenant_id
      WHERE rl.tenant_id=$1 AND rl.limit_key=$2 AND rl.period_start=$3::timestamptz
        AND r.status IN ('reserved','pending_reconcile')`,
    [tenantId, limitKey, periodStart],
  );
  return Number(rows[0]?.reserved ?? 0);
}

function isBackground(ctx: BudgetCallContext, capabilityKey: string): boolean {
  if (ctx.priorityClass) return ctx.priorityClass === 'background';
  if (ctx.source === 'chat' && (ctx.taskType ?? capabilityKey) === 'conversation') return false;
  if (ctx.taskType === 'conversation' && !ctx.source) return false;
  return true;
}

/**
 * 原子预留：按稳定顺序锁所有适用限额，同一 attemptId 幂等返回既有预留。
 * 免费/fake/本地/zero 不占预算且不创建预留。
 */
export async function reserveBudgetForAttempt(args: {
  tenantId: string;
  ctx: BudgetCallContext;
  capabilityKey: string;
  conn: BudgetConnection;
  input: unknown;
  callId: string;
  attemptId: string;
}): Promise<BudgetReservation | null> {
  const { tenantId, ctx, capabilityKey, conn, input, callId, attemptId } = args;
  if (budgetExempt(conn, capabilityKey)) return null;
  const pricing = extractPricing(conn.config);
  if (pricing?.currency && pricing.currency !== 'USD') {
    throw new AppError('BUDGET_EXCEEDED', '首版付费硬限额仅支持 USD 定价；请切换为 USD 或本地/免费连接', {
      retryable: false,
      details: { reason: 'unsupported_currency', currency: pricing.currency },
    });
  }
  const estimate = estimateBudgetReserve(conn, capabilityKey, input);
  const unknownReserve = getConfig().PAID_UNKNOWN_COST_RESERVE_USD;
  const reserveUsd = Math.max(0, estimate.reserveUsd);
  const background = isBackground(ctx, capabilityKey);

  try {
    return await withTransaction(async (client) => {
    const existing = await client.query(
      `SELECT id, tenant_id, attempt_id, call_id, correlation_id, capability_key, connection_id,
              reserved_usd::float8 AS reserved_usd, status, pricing_known
         FROM usage_budget_reservations WHERE tenant_id=$1 AND attempt_id=$2 LIMIT 1`,
      [tenantId, attemptId],
    );
    if (existing.rows[0]) {
      const r = existing.rows[0];
      return {
        id: String(r.id),
        tenantId: String(r.tenant_id),
        attemptId: String(r.attempt_id),
        callId: r.call_id ? String(r.call_id) : null,
        correlationId: r.correlation_id ? String(r.correlation_id) : null,
        capabilityKey: String(r.capability_key),
        connectionId: r.connection_id ? String(r.connection_id) : null,
        reservedUsd: Number(r.reserved_usd),
        status: String(r.status),
        pricingKnown: r.pricing_known !== false,
        duplicate: true,
      };
    }

    const limits = await loadApplicableLimits(client, tenantId, ctx, capabilityKey);
    if (limits.length === 0) return null;

    // 硬金额上限 + 无法计算可靠上界：进入“待配置价格”，不得猜测为 0 继续。
    if (!estimate.pricingKnown && limits.some((l) => l.hardCap)) {
      throw new AppError('PRICE_NOT_CONFIGURED', '该连接未配置可计算上界的价格，当前预算设置了硬金额上限，已阻止付费调用。', {
        details: { capabilityKey, connectionId: conn.id, reason: 'price_not_configured' },
      });
    }

    const prepared: { limit: BudgetLimitRow; start: string; end: string }[] = [];
    for (const limit of limits) {
      const p = await periodForLimit(client, limit);
      prepared.push({ limit, start: p.start, end: p.end });
    }
    prepared.sort((a, b) => `${a.limit.limitKey}:${a.start}`.localeCompare(`${b.limit.limitKey}:${b.start}`));

    const reservationId = newId();
    const dayRes = await client.query<{ day: string }>(`SELECT (now() AT TIME ZONE 'UTC')::date::text AS day`);
    const budgetDay = dayRes.rows[0]!.day;
    const firstPeriod = prepared.find((p) => p.limit.period !== 'call');
    // 先落预留主行，再在锁内校验并写命中限额；任一限额不足会整体回滚（不留半成品占用）。
    await client.query(
      `INSERT INTO usage_budget_reservations(
         id, tenant_id, budget_day, connection_id, capability_key, reserved_usd, status,
         attempt_id, call_id, correlation_id, agent_id, user_id, goal_id, plugin_instance_id,
         media_session_id, source, task_type, route_id, model, pricing_known, price_version, currency,
         period_start, period_end, timezone
       ) VALUES ($1,$2,$3::date,$4,$5,$6,'reserved',$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)`,
      [
        reservationId,
        tenantId,
        budgetDay,
        conn.id,
        capabilityKey,
        reserveUsd,
        attemptId,
        callId,
        ctx.correlationId ?? callId,
        ctx.agentId ?? null,
        ctx.userId ?? null,
        ctx.goalId ?? null,
        ctx.pluginInstanceId ?? null,
        ctx.mediaSessionId ?? null,
        ctx.source ?? null,
        ctx.taskType ?? capabilityKey,
        null,
        null,
        estimate.pricingKnown,
        pricing?.version ?? null,
        pricing?.currency ?? 'USD',
        firstPeriod?.start ?? null,
        firstPeriod?.end ?? null,
        firstPeriod?.limit.timezone ?? 'UTC',
      ],
    );

    for (const { limit, start, end } of prepared) {
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
        `m152-budget:${tenantId}:${limit.limitKey}:${start}`,
      ]);
      if (limit.period === 'call') {
        if (reserveUsd > limit.limitUsd + 1e-9) {
          throw new AppError('BUDGET_EXCEEDED', `单次调用预算不足（本次上界 $${reserveUsd.toFixed(4)}，单次上限 $${limit.limitUsd.toFixed(4)}）。`, {
            details: {
              capabilityKey,
              scopeType: limit.scopeType,
              scopeId: limit.scopeId,
              period: limit.period,
              limitUsd: limit.limitUsd,
              requested: reserveUsd,
              pricingKnown: estimate.pricingKnown,
            },
          });
        }
        continue;
      }
      const spent = await spentForLimit(client, tenantId, limit, start, end, unknownReserve);
      const reserved = await reservedForLimit(client, tenantId, limit.limitKey, start);
      const effectiveLimit = background
        ? Math.max(0, limit.limitUsd - Math.max(0, limit.reserveForForegroundUsd))
        : limit.limitUsd;
      if (spent + reserved + reserveUsd > effectiveLimit + 1e-9) {
        throw new AppError(
          'BUDGET_EXCEEDED',
          background && limit.reserveForForegroundUsd > 0
            ? `预算不足（${limit.scopeType}:${limit.scopeId} ${limit.period} 已用 $${spent.toFixed(4)}，占用 $${reserved.toFixed(4)}，本次需 $${reserveUsd.toFixed(4)}；后台任务不得占用前台保留 $${limit.reserveForForegroundUsd.toFixed(4)}）。`
            : `预算不足（${limit.scopeType}:${limit.scopeId} ${limit.period} 已用 $${spent.toFixed(4)}，占用 $${reserved.toFixed(4)}，本次需 $${reserveUsd.toFixed(4)}，限额 $${limit.limitUsd.toFixed(2)}）。`,
          {
            details: {
              capabilityKey,
              scopeType: limit.scopeType,
              scopeId: limit.scopeId,
              period: limit.period,
              limitUsd: limit.limitUsd,
              effectiveLimitUsd: effectiveLimit,
              spent,
              reserved,
              requested: reserveUsd,
              pricingKnown: estimate.pricingKnown,
              unknownReserve,
              foregroundReserved: background && limit.reserveForForegroundUsd > 0,
            },
          },
        );
      }
      await client.query(
        `INSERT INTO usage_budget_reservation_limits(
           reservation_id, tenant_id, limit_key, limit_id, scope_type, scope_id, period,
           period_start, period_end, limit_usd, reserved_usd
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (reservation_id, limit_key) DO NOTHING`,
        [
          reservationId,
          tenantId,
          limit.limitKey,
          limit.id,
          limit.scopeType,
          limit.scopeId,
          limit.period,
          start,
          end,
          limit.limitUsd,
          reserveUsd,
        ],
      );
    }

    if (!estimate.pricingKnown) {
      await client.query(
        `INSERT INTO usage_budget_incidents(id, tenant_id, reservation_id, attempt_id, kind, details)
         VALUES ($1,$2,$3,$4,'unknown_price',$5::jsonb)`,
        [newId(), tenantId, reservationId, attemptId, JSON.stringify({ capabilityKey, connectionId: conn.id, requested: reserveUsd, mode: 'soft_reserve' })],
      );
    }
    return {
      id: reservationId,
      tenantId,
      attemptId,
      callId,
      correlationId: ctx.correlationId ?? callId,
      capabilityKey,
      connectionId: conn.id,
      reservedUsd: reserveUsd,
      status: 'reserved',
      pricingKnown: estimate.pricingKnown,
    };
    });
  } catch (err) {
    if (err instanceof AppError && err.code === 'PRICE_NOT_CONFIGURED') {
      // 拒绝发生在本事务内，事件必须在回滚后单独落库，否则会随事务一起回滚。
      await query(
        `INSERT INTO usage_budget_incidents(id, tenant_id, attempt_id, kind, details)
         VALUES ($1,$2,$3,'unknown_price',$4::jsonb)`,
        [newId(), tenantId, attemptId, JSON.stringify({ capabilityKey, connectionId: conn.id, requested: reserveUsd, mode: 'hard_cap_reject' })],
      ).catch(() => undefined);
    }
    throw err;
  }
}

export async function releaseBudgetReservation(reservationId: string | null, reason = 'not_sent'): Promise<void> {
  if (!reservationId) return;
  try {
    await query(
      `UPDATE usage_budget_reservations
          SET status='released', settled_at=now(), released_reason=$2, updated_at=now()
        WHERE id=$1 AND status='reserved'`,
      [reservationId, reason],
    );
  } catch {
    // 释放失败保持 reserved 继续保守占用；不扩大可用预算。
  }
}

export interface SettlementInput {
  reservationId: string;
  actualCost: number | null;
  costKnown: boolean;
  pendingReconcile?: boolean;
}

/** 在调用方事务内结算预留（幂等：只从 reserved/pending_reconcile 迁移一次）。 */
export async function settleReservationInTx(client: Queryable, input: SettlementInput): Promise<void> {
  const { reservationId, actualCost, costKnown, pendingReconcile } = input;
  const existing = await client.query<{ status: string; reserved_usd: number }>(
    `SELECT status, reserved_usd::float8 AS reserved_usd FROM usage_budget_reservations WHERE id=$1 FOR UPDATE`,
    [reservationId],
  );
  const row = existing.rows[0];
  if (!row) return;
  if (pendingReconcile) {
    await client.query(
      `UPDATE usage_budget_reservations
          SET status='pending_reconcile', final_cost=NULL, updated_at=now()
        WHERE id=$1 AND status='reserved'`,
      [reservationId],
    );
    await client.query(
      `INSERT INTO usage_budget_incidents(id, tenant_id, reservation_id, attempt_id, kind, details)
       SELECT $1, tenant_id, id, attempt_id, 'pending_reconcile', $3::jsonb
         FROM usage_budget_reservations WHERE id=$2`,
      [newId(), reservationId, JSON.stringify({ capabilityKey: null })],
    ).catch(() => undefined);
    return;
  }
  if (row.status === 'settled' || row.status === 'settled_unknown' || row.status === 'released') return;
  const nextStatus = costKnown ? 'settled' : 'settled_unknown';
  await client.query(
    `UPDATE usage_budget_reservations
        SET status=$2, final_cost=$3, settled_at=now(), updated_at=now()
      WHERE id=$1 AND status IN ('reserved','pending_reconcile')`,
    [reservationId, nextStatus, costKnown ? actualCost : null],
  );
  if (costKnown && actualCost !== null && actualCost > Number(row.reserved_usd) + 1e-9) {
    await client.query(
      `INSERT INTO usage_budget_incidents(id, tenant_id, reservation_id, attempt_id, kind, details)
       SELECT $1, tenant_id, id, attempt_id, 'over_reserved', $3::jsonb
         FROM usage_budget_reservations WHERE id=$2`,
      [newId(), reservationId, JSON.stringify({ reservedUsd: Number(row.reserved_usd), actualCost })],
    ).catch(() => undefined);
  }
}

export async function settleBudgetReservation(input: SettlementInput): Promise<void> {
  await withTransaction(async (client) => settleReservationInTx(client, input));
}

/**
 * 迟到回执/人工对账：按 attemptId 更新唯一一笔用量与预留；重复相同回执幂等，不生成第二笔费用。
 */
export async function reconcileUsageAttempt(
  tenantId: string,
  attemptId: string,
  input: { actualCost?: number | null; costKnown: boolean; currency?: string; note?: string },
): Promise<{
  attemptId: string;
  reservationStatus: string | null;
  usageId: string | null;
  cost: number | null;
  costKnown: boolean;
  changed: boolean;
}> {
  if (input.costKnown && (input.actualCost === undefined || input.actualCost === null)) {
    throw AppError.validation('costKnown=true 时必须提供 actualCost');
  }
  return withTransaction(async (client) => {
    const resv = await client.query<{
      id: string;
      tenant_id: string;
      attempt_id: string;
      call_id: string | null;
      correlation_id: string | null;
      capability_key: string;
      connection_id: string | null;
      agent_id: string | null;
      user_id: string | null;
      goal_id: string | null;
      plugin_instance_id: string | null;
      media_session_id: string | null;
      source: string | null;
      task_type: string | null;
      model: string | null;
      reserved_usd: number;
      status: string;
      final_cost: number | null;
    }>(
      `SELECT id, tenant_id, attempt_id, call_id, correlation_id, capability_key, connection_id,
              agent_id, user_id, goal_id, plugin_instance_id, media_session_id, source, task_type,
              model, reserved_usd::float8 AS reserved_usd, status, final_cost::float8 AS final_cost
         FROM usage_budget_reservations WHERE tenant_id=$1 AND attempt_id=$2 FOR UPDATE`,
      [tenantId, attemptId],
    );
    const r = resv.rows[0] ?? null;
    const usageRes = await client.query<{ id: string; cost: number | null; cost_known: boolean; measurement_source: string }>(
      `SELECT id, cost::float8 AS cost, cost_known, measurement_source
         FROM usage_records WHERE tenant_id=$1 AND attempt_id=$2 FOR UPDATE`,
      [tenantId, attemptId],
    );
    const u = usageRes.rows[0] ?? null;
    if (!r && !u) throw AppError.notFound('未找到该 attemptId 的调用记录');
    const nextCost = input.costKnown ? Number(input.actualCost) : null;
    const alreadySame =
      u &&
      u.cost_known === input.costKnown &&
      ((nextCost === null && u.cost === null) || (nextCost !== null && Math.abs(Number(u.cost ?? -1) - nextCost) < 1e-9)) &&
      u.measurement_source === 'reconciled';
    if (alreadySame && (!r || ['settled', 'settled_unknown'].includes(r.status))) {
      return {
        attemptId,
        reservationStatus: r?.status ?? null,
        usageId: u.id,
        cost: nextCost,
        costKnown: input.costKnown,
        changed: false,
      };
    }
    let usageId = u?.id ?? null;
    if (u) {
      await client.query(
        `UPDATE usage_records
            SET cost=$3, cost_known=$4, cost_currency=COALESCE($5, cost_currency),
                measurement_source='reconciled', result_status='succeeded'
          WHERE id=$1 AND tenant_id=$2`,
        [u.id, tenantId, nextCost, input.costKnown, input.currency ?? null],
      );
    } else if (r) {
      usageId = newId();
      await client.query(
        `INSERT INTO usage_records(
           id, tenant_id, agent_id, user_id, provider_id, connection_id, capability_key, model,
           task_type, input_tokens, output_tokens, total_tokens, cost, cost_currency, cost_known,
           correlation_id, budget_reservation_id, plugin_instance_id, call_id, attempt_id, goal_id,
           media_session_id, source, measurement_source, result_status
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,0,0,0,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,'reconciled','succeeded')
         ON CONFLICT (tenant_id, attempt_id) WHERE attempt_id IS NOT NULL DO NOTHING
         RETURNING id`,
        [
          usageId,
          tenantId,
          r.agent_id,
          r.user_id,
          r.connection_id ?? 'reconciled',
          r.connection_id,
          r.capability_key,
          r.model,
          r.task_type ?? r.capability_key,
          nextCost,
          input.currency ?? null,
          input.costKnown,
          r.correlation_id,
          r.id,
          r.plugin_instance_id,
          r.call_id,
          r.attempt_id,
          r.goal_id,
          r.media_session_id,
          r.source,
        ],
      );
    }
    if (r) {
      const status = input.costKnown ? 'settled' : 'settled_unknown';
      await client.query(
        `UPDATE usage_budget_reservations
            SET status=$2, final_cost=$3, settled_at=COALESCE(settled_at, now()), updated_at=now()
          WHERE id=$1`,
        [r.id, status, nextCost],
      );
      await client.query(
        `INSERT INTO usage_budget_incidents(id, tenant_id, reservation_id, attempt_id, kind, details)
         VALUES ($1,$2,$3,$4,'manual_reconcile',$5::jsonb)`,
        [newId(), tenantId, r.id, attemptId, JSON.stringify({ costKnown: input.costKnown, actualCost: nextCost, note: input.note ?? null })],
      );
      if (input.costKnown && nextCost !== null && nextCost > Number(r.reserved_usd) + 1e-9) {
        await client.query(
          `INSERT INTO usage_budget_incidents(id, tenant_id, reservation_id, attempt_id, kind, details)
           VALUES ($1,$2,$3,$4,'over_reserved',$5::jsonb)`,
          [newId(), tenantId, r.id, attemptId, JSON.stringify({ reservedUsd: Number(r.reserved_usd), actualCost: nextCost })],
        );
      }
    }
    return {
      attemptId,
      reservationStatus: r ? (input.costKnown ? 'settled' : 'settled_unknown') : null,
      usageId,
      cost: nextCost,
      costKnown: input.costKnown,
      changed: true,
    };
  });
}

/** 预算限额 CRUD（owner）。timezone 非法直接拒绝；tenant 作用域 scopeId 固定为当前租户。 */
export async function listBudgetLimits(tenantId: string) {
  const { rows } = await query(
    `SELECT id, tenant_id, scope_type, scope_id, period, limit_usd::float8 AS limit_usd, currency,
            timezone, hard_cap, reserve_for_foreground_usd::float8 AS reserve_for_foreground_usd,
            enabled, created_at, updated_at
       FROM usage_budget_limits WHERE tenant_id=$1 ORDER BY scope_type, scope_id, period, currency`,
    [tenantId],
  );
  return rows.map((r) => ({
    id: String(r.id),
    scopeType: String(r.scope_type),
    scopeId: String(r.scope_id),
    period: String(r.period),
    limitUsd: Number(r.limit_usd),
    currency: String(r.currency),
    timezone: String(r.timezone),
    hardCap: r.hard_cap === true,
    reserveForForegroundUsd: Number(r.reserve_for_foreground_usd ?? 0),
    enabled: r.enabled === true,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
}

export async function upsertBudgetLimit(
  tenantId: string,
  input: {
    scopeType: string;
    scopeId: string;
    period: string;
    limitUsd: number;
    currency?: string;
    timezone?: string;
    hardCap?: boolean;
    reserveForForegroundUsd?: number;
    enabled?: boolean;
  },
) {
  const tz = input.timezone ?? 'UTC';
  const tzOk = await query(`SELECT 1 FROM pg_timezone_names WHERE name=$1 LIMIT 1`, [tz]);
  if ((tzOk.rowCount ?? 0) === 0) throw AppError.validation(`无效时区：${tz}`);
  const scopeId = input.scopeType === 'tenant' ? tenantId : input.scopeId;
  const id = newId();
  const { rows } = await query(
    `INSERT INTO usage_budget_limits(
       id, tenant_id, scope_type, scope_id, period, limit_usd, currency, timezone, hard_cap,
       reserve_for_foreground_usd, enabled
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (tenant_id, scope_type, scope_id, period, currency) DO UPDATE SET
       limit_usd=EXCLUDED.limit_usd,
       timezone=EXCLUDED.timezone,
       hard_cap=EXCLUDED.hard_cap,
       reserve_for_foreground_usd=EXCLUDED.reserve_for_foreground_usd,
       enabled=EXCLUDED.enabled,
       updated_at=now()
     RETURNING id, tenant_id, scope_type, scope_id, period, limit_usd::float8 AS limit_usd, currency,
               timezone, hard_cap, reserve_for_foreground_usd::float8 AS reserve_for_foreground_usd,
               enabled, created_at, updated_at`,
    [
      id,
      tenantId,
      input.scopeType,
      scopeId,
      input.period,
      input.limitUsd,
      input.currency ?? 'USD',
      tz,
      input.hardCap ?? true,
      input.reserveForForegroundUsd ?? 0,
      input.enabled ?? true,
    ],
  );
  const r = rows[0]!;
  return {
    id: String(r.id),
    scopeType: String(r.scope_type),
    scopeId: String(r.scope_id),
    period: String(r.period),
    limitUsd: Number(r.limit_usd),
    currency: String(r.currency),
    timezone: String(r.timezone),
    hardCap: r.hard_cap === true,
    reserveForForegroundUsd: Number(r.reserve_for_foreground_usd ?? 0),
    enabled: r.enabled === true,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export async function deleteBudgetLimit(tenantId: string, id: string): Promise<void> {
  const res = await query(`DELETE FROM usage_budget_limits WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
  if ((res.rowCount ?? 0) === 0) throw AppError.notFound('预算限额不存在');
}
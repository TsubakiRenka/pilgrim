/**
 * M6-3：Goal 预算与 LLM 用量接线。
 * - resource_budget 缺键统一套用 app_settings.budget_defaults（20 次 / 20000 tokens / 1.0 / 300s）；
 * - 每次 Provider 调用前 checkGoalBudget，超限则经 transitionGoalInTx（system actor）置 blocked 并写审计/事件；
 * - 调用后无论成功失败都记录 goal_usage（model_calls 至少 +1）。
 */
import type pg from 'pg';
import { query, withTransaction } from '../db/pool.js';
import { newId, isUuid } from '../lib/ids.js';
import { writeAudit } from '../lib/audit.js';
import { appendEvent } from '../events/outbox.js';
import { camelRows } from '../lib/mapper.js';
import { getBudgetDefaults } from '../settings/proactive-service.js';
import { transitionGoalInTx, GOAL_TRANSITIONS } from './goal-relationship-service.js';
import type { GoalUsageView } from '@companion/contracts';

type Queryable = Pick<pg.Pool, 'query'> | Pick<pg.PoolClient, 'query'>;

export interface EffectiveBudget {
  maxModelCalls: number;
  maxTokens: number;
  maxCost: number;
  maxDurationSeconds: number;
}

export interface GoalUsageDelta {
  modelCalls?: number;
  inputTokens?: number;
  outputTokens?: number;
  cost?: number;
  durationMs?: number;
}

export interface GoalBudgetCheck {
  ok: boolean;
  exceeded: boolean;
  code: string | null;
  reason: string | null;
  budget: EffectiveBudget;
  usage: GoalUsageView;
}

function pickNonNegInt(obj: Record<string, unknown>, keys: string[]): number | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (v === undefined || v === null || v === '') continue;
    const n = typeof v === 'number' ? v : Number(v);
    if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  }
  return undefined;
}

function pickNonNegNumber(obj: Record<string, unknown>, keys: string[]): number | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (v === undefined || v === null || v === '') continue;
    const n = typeof v === 'number' ? v : Number(v);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return undefined;
}

/** 兼容 camelCase 与 snake_case；缺键/非法值套用 defaults，不让 `{}` 变成“无限制”。 */
export function normalizeResourceBudget(raw: unknown, defaults: EffectiveBudget): EffectiveBudget {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    maxModelCalls:
      pickNonNegInt(obj, ['maxModelCalls', 'max_model_calls']) ?? defaults.maxModelCalls,
    maxTokens: pickNonNegInt(obj, ['maxTokens', 'max_tokens']) ?? defaults.maxTokens,
    maxCost: pickNonNegNumber(obj, ['maxCost', 'max_cost']) ?? defaults.maxCost,
    maxDurationSeconds:
      pickNonNegInt(obj, ['maxDurationSeconds', 'max_duration_seconds']) ?? defaults.maxDurationSeconds,
  };
}

function emptyUsage(goalId: string): GoalUsageView {
  return {
    goalId,
    modelCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cost: 0,
    durationMs: 0,
  };
}

/** 边界判定：等于上限即已耗尽（maxModelCalls=1 时第二次调用前被阻断）。 */
export function checkGoalBudgetLimits(budget: EffectiveBudget, usage: GoalUsageView): GoalBudgetCheck {
  const fail = (code: string, reason: string): GoalBudgetCheck => ({
    ok: false,
    exceeded: true,
    code,
    reason,
    budget,
    usage,
  });
  if (usage.modelCalls >= budget.maxModelCalls) {
    return fail('MAX_MODEL_CALLS', `模型调用次数已达上限（${usage.modelCalls}/${budget.maxModelCalls}）`);
  }
  const totalTokens = usage.inputTokens + usage.outputTokens;
  if (totalTokens >= budget.maxTokens) {
    return fail('MAX_TOKENS', `Token 用量已达上限（${totalTokens}/${budget.maxTokens}）`);
  }
  if (usage.cost >= budget.maxCost) {
    return fail('MAX_COST', `成本已达上限（${usage.cost}/${budget.maxCost}）`);
  }
  if (usage.durationMs >= budget.maxDurationSeconds * 1000) {
    return fail(
      'MAX_DURATION',
      `执行时长已达上限（${usage.durationMs}ms/${budget.maxDurationSeconds}s）`,
    );
  }
  return { ok: true, exceeded: false, code: null, reason: null, budget, usage };
}

function rowToUsage(goalId: string, row: Record<string, unknown> | undefined): GoalUsageView {
  if (!row) return emptyUsage(goalId);
  const inputTokens = Number(row.input_tokens ?? 0);
  const outputTokens = Number(row.output_tokens ?? 0);
  return {
    goalId,
    modelCalls: Number(row.model_calls ?? 0),
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    cost: Number(row.cost ?? 0),
    durationMs: Number(row.duration_ms ?? 0),
  };
}

export async function getGoalUsage(
  tenantId: string,
  goalId: string,
  db: Queryable = { query: ((text: string, params?: unknown[]) => query(text, params)) as pg.Pool['query'] },
): Promise<GoalUsageView> {
  if (!isUuid(goalId)) return emptyUsage(goalId);
  const { rows } = await db.query(
    `SELECT goal_id, model_calls, input_tokens, output_tokens, cost, duration_ms
     FROM goal_usage WHERE tenant_id=$1 AND goal_id=$2 LIMIT 1`,
    [tenantId, goalId],
  );
  return rowToUsage(goalId, rows[0] as Record<string, unknown> | undefined);
}

/** 原子累加用量（ON CONFLICT DO UPDATE 现有 + EXCLUDED）；一次 Provider 调用默认 model_calls +1。 */
export async function recordGoalUsage(
  tenantId: string,
  agentId: string,
  goalId: string,
  delta: GoalUsageDelta,
  db?: Queryable,
): Promise<GoalUsageView> {
  const modelCalls = Math.max(0, Math.floor(delta.modelCalls ?? 1));
  const inputTokens = Math.max(0, Math.floor(delta.inputTokens ?? 0));
  const outputTokens = Math.max(0, Math.floor(delta.outputTokens ?? 0));
  const cost = Number.isFinite(delta.cost ?? 0) ? Math.max(0, Number(delta.cost ?? 0)) : 0;
  const durationMs = Math.max(0, Math.floor(delta.durationMs ?? 0));
  const run = async (client: Queryable) => {
    const { rows } = await client.query(
      `INSERT INTO goal_usage(
         id, tenant_id, agent_id, goal_id, model_calls, input_tokens, output_tokens, cost, duration_ms, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now())
       ON CONFLICT (tenant_id, goal_id) DO UPDATE SET
         model_calls = goal_usage.model_calls + EXCLUDED.model_calls,
         input_tokens = goal_usage.input_tokens + EXCLUDED.input_tokens,
         output_tokens = goal_usage.output_tokens + EXCLUDED.output_tokens,
         cost = goal_usage.cost + EXCLUDED.cost,
         duration_ms = goal_usage.duration_ms + EXCLUDED.duration_ms,
         updated_at = now()
       RETURNING goal_id, model_calls, input_tokens, output_tokens, cost, duration_ms`,
      [newId(), tenantId, agentId, goalId, modelCalls, inputTokens, outputTokens, cost, durationMs],
    );
    return rowToUsage(goalId, rows[0] as Record<string, unknown> | undefined);
  };
  if (db) return run(db);
  return withTransaction(run);
}

export async function checkGoalBudget(
  tenantId: string,
  goalId: string,
  db?: Queryable,
): Promise<GoalBudgetCheck> {
  const run = async (client: Queryable): Promise<GoalBudgetCheck> => {
    const defaults = await getBudgetDefaults(tenantId, client);
    const g = await client.query<{ resource_budget: unknown; agent_id: string; created_at: Date }>(
      `SELECT resource_budget, agent_id, created_at FROM goals WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL LIMIT 1`,
      [goalId, tenantId],
    );
    const budget = normalizeResourceBudget(g.rows[0]?.resource_budget, defaults);
    const usage = await getGoalUsage(tenantId, goalId, client);
    const check = checkGoalBudgetLimits(budget, usage);
    if (check.ok && budget.maxCost > 0 && g.rows[0]) {
      // 未知价格（cost_known=false）不能按 0 计入预算：存在未知成本用量时 fail-closed 阻断。
      const unknown = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM usage_records
         WHERE tenant_id=$1 AND agent_id=$2 AND cost_known=false AND created_at >= $3`,
        [tenantId, g.rows[0].agent_id, g.rows[0].created_at],
      );
      if ((unknown.rows[0]?.n ?? 0) > 0) {
        return {
          ok: false,
          exceeded: true,
          code: 'UNKNOWN_COST',
          reason: '存在未知成本的模型调用，成本预算无法确认，已按 fail-closed 阻断',
          budget,
          usage,
        };
      }
    }
    return check;
  };
  if (db) return run(db);
  return withTransaction(run);
}

export interface EnforceBudgetResult extends GoalBudgetCheck {
  goalState?: string;
  blockedNow?: boolean;
  missing?: boolean;
}

/**
 * 检查并在超限时阻断目标（建议 blocked，不自动恢复）：
 * - advisory xact lock 按 goal 串行化 check/transition；
 * - 通过 transitionGoalInTx（actorType='system'）合法迁移，事件 goal.blocked 带 reason='budget_exceeded'；
 * - 状态机不允许（如已 blocked）时只写审计/事件，不裸 UPDATE。
 */
export async function enforceGoalBudget(
  tenantId: string,
  agentId: string,
  goalId: string,
  opts: { userId?: string | null; correlationId?: string | null } = {},
): Promise<EnforceBudgetResult> {
  return withTransaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`goal:${goalId}`]);
    const g = await client.query<{
      id: string;
      user_id: string | null;
      state: string;
      version: number;
      resource_budget: unknown;
      created_at: Date;
    }>(
      `SELECT id, user_id, state, version, resource_budget, created_at FROM goals
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND deleted_at IS NULL FOR UPDATE`,
      [goalId, tenantId, agentId],
    );
    const goal = g.rows[0];
    if (!goal) {
      return {
        ...checkGoalBudgetLimits(
          { maxModelCalls: 0, maxTokens: 0, maxCost: 0, maxDurationSeconds: 0 },
          emptyUsage(goalId),
        ),
        ok: false,
        exceeded: false,
        code: 'GOAL_NOT_FOUND',
        reason: '目标不存在或无权访问',
        missing: true,
      };
    }
    const defaults = await getBudgetDefaults(tenantId, client);
    const budget = normalizeResourceBudget(goal.resource_budget, defaults);
    const usage = await getGoalUsage(tenantId, goalId, client);
    const check = checkGoalBudgetLimits(budget, usage);
    if (check.ok && budget.maxCost > 0) {
      // R-05 fail-closed：目标设置了成本上限但窗口内存在未知成本用量时，不得当作 0 继续消耗。
      const unknown = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM usage_records
         WHERE tenant_id=$1 AND agent_id=$2 AND cost_known=false AND created_at >= $3`,
        [tenantId, agentId, goal.created_at],
      );
      if ((unknown.rows[0]?.n ?? 0) > 0) {
        check.ok = false;
        check.exceeded = true;
        check.code = 'UNKNOWN_COST';
        check.reason = '存在未知成本的模型调用，成本预算无法确认，已按 fail-closed 阻断';
      }
    }
    if (check.ok) return { ...check, goalState: goal.state };

    const correlationId = opts.correlationId ?? null;
    const auditUserId = opts.userId ?? goal.user_id ?? null;
    await writeAudit(client, {
      tenantId,
      actorType: 'system',
      actorId: 'scheduler',
      action: 'goal.budget_exceeded',
      targetType: 'goal',
      targetId: goalId,
      outcome: 'failure',
      reasonCode: check.code ?? 'BUDGET_EXCEEDED',
      correlationId,
      metadata: {
        code: check.code,
        reason: check.reason,
        usage,
        budget,
        state: goal.state,
      },
    });

    let blockedNow = false;
    let goalState = goal.state;
    const canTransition = (GOAL_TRANSITIONS[goal.state] ?? []).includes('blocked');
    if (canTransition) {
      try {
        const updated = await transitionGoalInTx(client, {
          tenantId,
          agentId,
          userId: auditUserId,
          goalId,
          toState: 'blocked',
          expectedVersion: goal.version,
          correlationId: correlationId ?? undefined,
          actorType: 'system',
          actorId: 'scheduler',
          reason: 'budget_exceeded',
          eventPayload: {
            budgetCode: check.code,
            budgetReason: check.reason,
            usage,
            budget,
          },
        });
        blockedNow = true;
        goalState = String(updated.state ?? 'blocked');
      } catch {
        // 状态机/并发冲突降级：不裸 UPDATE，下面补记事件。
      }
    }
    if (!blockedNow) {
      await appendEvent(client, {
        tenantId,
        agentId,
        userId: auditUserId,
        correlationId,
        eventType: 'goal.budget_exceeded',
        aggregateType: 'goal',
        aggregateId: goalId,
        aggregateVersion: goal.version,
        idempotencyKey: `goal-budget-exceeded:${goalId}:${goal.version}`,
        payload: {
          reason: 'budget_exceeded',
          code: check.code,
          message: check.reason,
          usage,
          budget,
        },
      });
    }
    return { ...check, goalState, blockedNow };
  });
}

/** 列表展示：为每个 Goal 附加生效预算与已用量（GET /goals）。 */
export async function attachGoalBudgetSummaries<T extends Record<string, unknown>>(
  tenantId: string,
  goals: T[],
): Promise<(T & { budget: EffectiveBudget; usage: GoalUsageView; budgetExceeded: boolean; budgetExceededCode: string | null })[]> {
  if (goals.length === 0) return [];
  const defaults = await getBudgetDefaults(tenantId);
  const ids = goals.map((g) => String(g.id)).filter((id) => isUuid(id));
  let usageRows: Record<string, unknown>[] = [];
  if (ids.length) {
    const res = await query(
      `SELECT goal_id, model_calls, input_tokens, output_tokens, cost, duration_ms
       FROM goal_usage WHERE tenant_id=$1 AND goal_id = ANY($2::uuid[])`,
      [tenantId, ids],
    );
    usageRows = res.rows as Record<string, unknown>[];
  }
  const usageMap = new Map<string, Record<string, unknown>>();
  for (const r of usageRows) usageMap.set(String(r.goal_id), r);
  return goals.map((g) => {
    const id = String(g.id);
    const budget = normalizeResourceBudget(g.resourceBudget ?? g.resource_budget, defaults);
    const usage = rowToUsage(id, usageMap.get(id));
    const check = checkGoalBudgetLimits(budget, usage);
    return { ...g, budget, usage, budgetExceeded: !check.ok, budgetExceededCode: check.code };
  });
}

/** 非 Goal 任务（interest.review / proactive.message）的用量记录，便于 /usage 统计。 */
export async function recordTaskUsage(input: {
  tenantId: string;
  agentId: string | null;
  userId: string | null;
  providerId: string;
  model: string;
  taskType: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs?: number | null;
}): Promise<void> {
  const inputTokens = Math.max(0, Math.floor(input.inputTokens));
  const outputTokens = Math.max(0, Math.floor(input.outputTokens));
  await query(
    `INSERT INTO usage_records(
       id, tenant_id, agent_id, user_id, provider_id, model, task_type,
       input_tokens, output_tokens, total_tokens, latency_ms
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      newId(),
      input.tenantId,
      input.agentId,
      input.userId,
      input.providerId,
      input.model,
      input.taskType,
      inputTokens,
      outputTokens,
      inputTokens + outputTokens,
      input.latencyMs ?? null,
    ],
  );
}

/** 测试/调试辅助：返回 camelCase 用量行。 */
export async function listGoalUsage(tenantId: string, agentId: string, goalId: string) {
  const { rows } = await query(
    `SELECT * FROM goal_usage WHERE tenant_id=$1 AND agent_id=$2 AND goal_id=$3`,
    [tenantId, agentId, goalId],
  );
  return camelRows(rows);
}
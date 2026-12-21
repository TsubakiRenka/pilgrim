import { z } from 'zod';

export const budgetScopeTypes = [
  'tenant',
  'agent',
  'user',
  'task_category',
  'goal',
  'plugin_instance',
  'media_session',
  'call',
] as const;
export const budgetPeriods = ['day', 'month', 'call'] as const;

/** B2：可配置预算限额。limitUsd 显式必填（0 表示零额度）；未设置由“无行”表示。 */
export const upsertBudgetLimitSchema = z
  .object({
    scopeType: z.enum(budgetScopeTypes),
    scopeId: z.string().trim().min(1).max(120),
    period: z.enum(budgetPeriods),
    limitUsd: z.number().min(0).max(1_000_000),
    currency: z.string().trim().min(1).max(12).default('USD'),
    timezone: z.string().trim().min(1).max(80).optional(),
    hardCap: z.boolean().optional(),
    reserveForForegroundUsd: z.number().min(0).max(1_000_000).optional(),
    enabled: z.boolean().optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.period === 'call' && v.scopeType !== 'call') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['period'], message: 'call 周期只能用于 call 作用域' });
    }
    if (v.scopeType === 'call' && v.period !== 'call') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['period'], message: 'call 作用域只能使用 call 周期' });
    }
  });
export type UpsertBudgetLimit = z.infer<typeof upsertBudgetLimitSchema>;

export const reconcileUsageSchema = z
  .object({
    attemptId: z.string().uuid(),
    actualCost: z.number().min(0).max(1_000_000).nullable().optional(),
    costKnown: z.boolean(),
    currency: z.string().trim().min(1).max(12).optional(),
    note: z.string().trim().max(500).optional(),
  })
  .strict();
export type ReconcileUsage = z.infer<typeof reconcileUsageSchema>;

export const budgetLimitViewSchema = z.object({
  id: z.string().uuid(),
  scopeType: z.enum(budgetScopeTypes),
  scopeId: z.string(),
  period: z.enum(budgetPeriods),
  limitUsd: z.number(),
  currency: z.string(),
  timezone: z.string(),
  hardCap: z.boolean(),
  reserveForForegroundUsd: z.number(),
  enabled: z.boolean(),
});
export type BudgetLimitView = z.infer<typeof budgetLimitViewSchema>;
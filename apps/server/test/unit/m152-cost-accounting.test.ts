import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeUsageCost } from '../../src/capabilities/pricing.js';
import { budgetExempt, estimateBudgetReserve } from '../../src/capabilities/budget-ledger.js';
import { resetConfigCacheForTests } from '../../src/config.js';

process.env.DATABASE_URL ??= 'postgres://test:test@127.0.0.1:5432/test';
process.env.APP_MASTER_KEY ??= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';
resetConfigCacheForTests();
import { upsertBudgetLimitSchema, reconcileUsageSchema } from '@pilgrim/contracts';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

describe('M15.2 B1/B2 费用归属与预算契约', () => {
  it('缓存输入已含在总输入内时分段计价，不重复累加', () => {
    const res = computeUsageCost(
      { version: 'v1', currency: 'USD', inputPer1k: 1, cachedInputPer1k: 0.25, outputPer1k: 2 },
      { capabilityKey: 'llm.chat', inputTokens: 1000, cacheInputTokens: 400, outputTokens: 500 },
    );
    expect(res.costKnown).toBe(true);
    expect(res.cost).toBeCloseTo(1.7, 9);
    const noCache = computeUsageCost(
      { version: 'v1', currency: 'USD', inputPer1k: 1, outputPer1k: 2 },
      { capabilityKey: 'llm.chat', inputTokens: 1000, outputTokens: 500 },
    );
    expect(noCache.cost).toBeCloseTo(2, 9);
  });

  it('有缓存输入但未配置缓存单价时视为成本未知，不能按 0 或猜测价结算', () => {
    const res = computeUsageCost(
      { version: 'v1', currency: 'USD', inputPer1k: 1, outputPer1k: 2 },
      { capabilityKey: 'llm.chat', inputTokens: 1000, cacheInputTokens: 400, outputTokens: 100 },
    );
    expect(res.costKnown).toBe(false);
    expect(res.cost).toBeNull();
  });

  it('免费/fake/未定价本地/全 0 单价不占付费预算，显式定价本地与付费连接按上界预留', () => {
    const fake = { id: 'c1', adapter: 'fake', config: {}, data_policy: { processingLocation: 'approved_cloud' } };
    expect(budgetExempt(fake, 'llm.chat')).toBe(true);
    const localUnpriced = {
      id: 'c2-unpriced',
      adapter: 'openai_compatible',
      config: {},
      data_policy: { processingLocation: 'local_only' },
    };
    expect(budgetExempt(localUnpriced, 'llm.chat')).toBe(true);
    const localZero = {
      id: 'c2-zero',
      adapter: 'openai_compatible',
      config: { pricing: { version: 'v1', currency: 'USD', inputPer1k: 0, outputPer1k: 0 } },
      data_policy: { processingLocation: 'local_only' },
    };
    expect(budgetExempt(localZero, 'llm.chat')).toBe(true);
    const localPriced = {
      id: 'c2-priced',
      adapter: 'openai_compatible',
      config: { pricing: { version: 'v1', currency: 'USD', inputPer1k: 1, outputPer1k: 1 } },
      data_policy: { processingLocation: 'local_only' },
    };
    // F056：local_only 若显式配置非零单价，不再自动豁免付费预算（显式 localBudgetMode='exempt' 才豁免）。
    expect(budgetExempt(localPriced, 'llm.chat')).toBe(false);
    const localExplicitExempt = {
      id: 'c2-exempt',
      adapter: 'openai_compatible',
      config: { pricing: { version: 'v1', currency: 'USD', inputPer1k: 1, outputPer1k: 1 } },
      data_policy: { processingLocation: 'local_only', localBudgetMode: 'exempt' },
    };
    expect(budgetExempt(localExplicitExempt, 'llm.chat')).toBe(true);
    const paid = {
      id: 'c3',
      adapter: 'openai_compatible',
      config: { pricing: { version: 'v1', currency: 'USD', inputPer1k: 1, outputPer1k: 2 } },
      data_policy: { processingLocation: 'approved_cloud' },
    };
    expect(budgetExempt(paid, 'llm.chat')).toBe(false);
    const est = estimateBudgetReserve(paid, 'llm.chat', { messages: [{ role: 'user', content: 'x' }], maxOutputTokens: 1000 });
    expect(est.pricingKnown).toBe(true);
    expect(est.reserveUsd).toBeGreaterThanOrEqual(2);
    const unknown = estimateBudgetReserve({ id: 'c4', adapter: 'openai_compatible', config: {}, data_policy: null }, 'llm.chat', {});
    expect(unknown.pricingKnown).toBe(false);
    expect(unknown.reserveUsd).toBeGreaterThan(0);
    const missingMax = estimateBudgetReserve(paid, 'llm.chat', { messages: [{ role: 'user', content: 'x' }] });
    expect(missingMax.pricingKnown).toBe(false);
    expect(missingMax.reserveUsd).toBeGreaterThan(0);
  });

  it('预算限额契约拒绝 call 作用域与 day 周期混用，并要求对账金额一致', () => {
    expect(() =>
      upsertBudgetLimitSchema.parse({ scopeType: 'tenant', scopeId: 't', period: 'call', limitUsd: 1 }),
    ).toThrow();
    expect(() => upsertBudgetLimitSchema.parse({ scopeType: 'call', scopeId: '*', period: 'day', limitUsd: 1 })).toThrow();
    expect(upsertBudgetLimitSchema.parse({ scopeType: 'tenant', scopeId: 't', period: 'day', limitUsd: 0 }).limitUsd).toBe(0);
    expect(reconcileUsageSchema.parse({ attemptId: '00000000-0000-4000-8000-000000000000', costKnown: false }).costKnown).toBe(false);
  });

  it('迁移 0045 覆盖调用归属、多作用域限额、未知结果对账与 Job 关联回填', () => {
    const sql = read('apps/server/migrations/0045_m15_2_cost_accounting_budget.sql');
    expect(sql).toContain('call_id uuid');
    expect(sql).toContain('attempt_id uuid');
    expect(sql).toContain('usage_records_attempt_unique');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS usage_budget_limits');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS usage_budget_reservation_limits');
    expect(sql).toContain('pending_reconcile');
    expect(sql).toContain('ALTER TABLE jobs');
    expect(sql).not.toContain('DROP TABLE');
    const verify = read('scripts/verify.sh');
    const ci = read('.github/workflows/ci.yml');
    expect(verify).toContain('test-migration-0045-upgrade.mjs');
    expect(ci).toContain('test-migration-0045-upgrade.mjs');
  });
});
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pluginBindingsSchema } from '@pilgrim/contracts';
import {
  effectiveStoredBinding,
  normalizePluginBindingInput,
  pricingStateOf,
  resolvePluginBindingRoute,
  type RouteResolutionCandidate,
} from '../../src/plugins/binding-resolution.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

function candidate(over: Partial<RouteResolutionCandidate>): RouteResolutionCandidate {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    capabilityKey: 'llm.chat',
    routeName: '默认对话',
    taskType: null,
    primaryModel: 'fake-llm',
    isDefault: true,
    enabled: true,
    deletedAt: null,
    updatedAt: '2026-12-20T00:00:00.000Z',
    connectionId: '22222222-2222-4222-8222-222222222222',
    connectionKey: 'conn-a',
    connectionName: '连接 A',
    connectionAdapter: 'fake',
    connectionEnabled: true,
    connectionDeletedAt: null,
    processingLocation: 'approved_cloud',
    pricingState: 'free',
    priceVersion: 'fake-v1',
    ...over,
  };
}

describe('M15.2 A4 插件能力路由三态', () => {
  it('契约接受新三态与旧客户端空值，但拒绝 fixed 无路由 / deny 带路由', () => {
    const rid = '11111111-1111-4111-8111-111111111111';
    expect(
      pluginBindingsSchema.safeParse({
        bindings: [
          { capabilityKey: 'llm.chat', mode: 'fixed', routeId: rid },
          { capabilityKey: 'vision.analyze', mode: 'default' },
          { capabilityKey: 'audio.transcribe', mode: 'deny', routeId: null },
          { capabilityKey: 'audio.synthesize', routeId: null }, // 旧客户端形态
        ],
      }).success,
    ).toBe(true);
    expect(
      pluginBindingsSchema.safeParse({ bindings: [{ capabilityKey: 'llm.chat', mode: 'fixed', routeId: null }] })
        .success,
    ).toBe(false);
    expect(
      pluginBindingsSchema.safeParse({
        bindings: [{ capabilityKey: 'llm.chat', mode: 'deny', routeId: rid }],
      }).success,
    ).toBe(false);
  });

  it('旧客户端缺 mode：明确 routeId → fixed；空值不扩大权限（第三方 deny、内置 default）', () => {
    expect(normalizePluginBindingInput('third_party', { capabilityKey: 'llm.chat', routeId: 'r-1' })).toEqual({
      mode: 'fixed',
      routeId: 'r-1',
    });
    expect(normalizePluginBindingInput('third_party', { capabilityKey: 'llm.chat', routeId: null })).toEqual({
      mode: 'deny',
      routeId: null,
    });
    expect(normalizePluginBindingInput('first_party', { capabilityKey: 'llm.chat', routeId: null })).toEqual({
      mode: 'default',
      routeId: null,
    });
    expect(normalizePluginBindingInput('third_party', { capabilityKey: 'llm.chat' })).toEqual({
      mode: 'deny',
      routeId: null,
    });
  });

  it('显式 mode 校验：fixed 必须 routeId，default/deny 不得带 routeId', () => {
    const rid = '11111111-1111-4111-8111-111111111111';
    expect(normalizePluginBindingInput('third_party', { capabilityKey: 'llm.chat', mode: 'fixed', routeId: rid })).toEqual({
      mode: 'fixed',
      routeId: rid,
    });
    expect(() =>
      normalizePluginBindingInput('third_party', { capabilityKey: 'llm.chat', mode: 'fixed', routeId: null }),
    ).toThrow(/fixed|routeId|具体路由/);
    expect(() =>
      normalizePluginBindingInput('third_party', { capabilityKey: 'llm.chat', mode: 'default', routeId: rid }),
    ).toThrow(/routeId/);
    expect(normalizePluginBindingInput('third_party', { capabilityKey: 'llm.chat', mode: 'deny' })).toEqual({
      mode: 'deny',
      routeId: null,
    });
  });

  it('缺行兜底：旧第三方空绑定 → pending_confirmation；内置第一方 → default；已有行按存储模式', () => {
    expect(effectiveStoredBinding(null, 'third_party')).toEqual({
      mode: 'pending_confirmation',
      routeId: null,
    });
    expect(effectiveStoredBinding(null, 'first_party')).toEqual({ mode: 'default', routeId: null });
    expect(effectiveStoredBinding({ mode: 'fixed', routeId: 'r-1' }, 'third_party')).toEqual({
      mode: 'fixed',
      routeId: 'r-1',
    });
  });

  it('default 只选 is_default=true 且启用的通用默认路由，绝不任取第一条启用路由', () => {
    const firstEnabledNotDefault = candidate({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      routeName: '普通路由',
      isDefault: false,
      updatedAt: '2026-12-21T00:00:00.000Z',
    });
    const taskOnlyDefault = candidate({
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      routeName: '任务默认',
      taskType: 'planning',
      isDefault: true,
      updatedAt: '2026-12-21T00:00:00.000Z',
    });
    const genericDefault = candidate({
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      routeName: '通用默认',
      updatedAt: '2026-12-20T00:00:00.000Z',
    });
    const resolved = resolvePluginBindingRoute(
      [firstEnabledNotDefault, taskOnlyDefault, genericDefault],
      'llm.chat',
      'default',
      null,
    );
    expect(resolved.available).toBe(true);
    expect(resolved.resolvedRoute?.routeId).toBe(genericDefault.id);
    expect(resolved.resolvedRoute?.routeName).toBe('通用默认');

    const noDefault = resolvePluginBindingRoute([firstEnabledNotDefault, taskOnlyDefault], 'llm.chat', 'default', null);
    expect(noDefault.available).toBe(false);
    expect(noDefault.reason).toBe('no_default_route');
    expect(noDefault.resolvedRoute).toBeNull();
  });

  it('fixed 仅用指定路由；指定路由停用或连接不可用不回落默认', () => {
    const fixedId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const fixedOk = candidate({ id: fixedId, routeName: '指定路由' });
    const defaultOk = candidate({ id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', isDefault: true });
    expect(resolvePluginBindingRoute([fixedOk, defaultOk], 'llm.chat', 'fixed', fixedId).resolvedRoute?.routeId).toBe(
      fixedId,
    );
    const fixedDisabled = { ...fixedOk, enabled: false };
    const blocked = resolvePluginBindingRoute([fixedDisabled, defaultOk], 'llm.chat', 'fixed', fixedId);
    expect(blocked.available).toBe(false);
    expect(blocked.reason).toBe('fixed_route_unavailable');
    expect(blocked.resolvedRoute).toBeNull();
  });

  it('deny / pending_confirmation 不解析任何路由，展示明确原因', () => {
    const defaultOk = candidate({});
    const denied = resolvePluginBindingRoute([defaultOk], 'llm.chat', 'deny', null);
    expect(denied).toMatchObject({ available: false, reason: 'denied_by_owner', resolvedRoute: null });
    const pending = resolvePluginBindingRoute([defaultOk], 'llm.chat', 'pending_confirmation', null);
    expect(pending).toMatchObject({ available: false, reason: 'pending_confirmation', resolvedRoute: null });
  });

  it('价格状态：fake/全零为 free；缺版本或费率字段为 unknown；正常为 priced', () => {
    expect(pricingStateOf('llm.chat', 'fake', { pricing: { version: 'fake-v1', inputPer1k: 9, outputPer1k: 9 } }).pricingState).toBe('free');
    expect(pricingStateOf('llm.chat', 'openai', { pricing: { version: 'v1', inputPer1k: 0, outputPer1k: 0 } }).pricingState).toBe('free');
    expect(pricingStateOf('llm.chat', 'openai', { pricing: { version: 'v1', inputPer1k: 0.01, outputPer1k: 0.03 } }).pricingState).toBe('priced');
    expect(pricingStateOf('llm.chat', 'openai', { pricing: { version: 'v1', inputPer1k: 0.01 } }).pricingState).toBe('unknown');
    expect(pricingStateOf('llm.chat', 'openai', {}).pricingState).toBe('unknown');
  });

  it('运行时与写入均不再任取第一条启用路由；迁移 0042 可接管旧绑定', () => {
    const manager = read('apps/server/src/plugins/manager.ts');
    expect(manager).not.toContain('ORDER BY is_default DESC, updated_at DESC');
    expect(manager).not.toContain('留空则不允许');
    expect(manager).toContain('executePluginCapabilityCall');
    expect(manager).toContain('normalizePluginBindingInput');
    expect(manager).toContain('pending_confirmation');

    const sql = read('apps/server/migrations/0042_m15_2_route_binding_modes.sql');
    expect(sql).toContain('ALTER COLUMN route_id DROP NOT NULL');
    expect(sql).toContain("mode text NOT NULL DEFAULT 'fixed'");
    expect(sql).toContain('plugin_route_bindings_mode_route_check');
    expect(sql).toContain("'pending_confirmation'");
    expect(sql).toContain("'default'");
    expect(sql).not.toMatch(/DROP TABLE|DROP COLUMN/i);

    const ui = read('apps/web/src/pages/Plugins.tsx');
    expect(ui).not.toContain('留空则不允许插件调用该能力');
    expect(ui).toContain('禁止使用');
    expect(ui).toContain('使用系统默认');
    expect(ui).toContain('指定路由');
    expect(ui).toContain('pending_confirmation');
    expect(ui).toContain('PRICING_LABEL');
  });
});
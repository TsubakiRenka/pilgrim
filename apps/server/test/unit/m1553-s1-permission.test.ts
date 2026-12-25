import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * S1 权限专项：F037 对象类型隔离 / F038 自主策略读取失败 fail-closed / F039 多层频率同时生效。
 * 单元级确定性测试（mock DB 与自主策略），验证权限判定逻辑；真实并发验收另标 BLOCKED。
 */

const queryMock = vi.fn();
const getAutonomyPolicyMock = vi.fn();
vi.mock('../../src/db/pool.js', () => ({ query: (...args: unknown[]) => queryMock(...args) }));
vi.mock('../../src/settings/cognitive-policy-service.js', () => ({
  getAutonomyPolicy: (...args: unknown[]) => getAutonomyPolicyMock(...args),
  isQuietHoursNow: () => false,
}));

const { evaluatePluginPermission } = await import('../../src/plugins/permission-service.js');

const INSTANCE_ID = '11111111-1111-1111-1111-111111111111';
function instance(accessType: 'read' | 'write') {
  return {
    id: INSTANCE_ID, enabled: true, config: {}, platform_binding: {},
    plugin_id: 'third-party-tool', trust_level: 'third_party',
    manifest: {
      capabilityDeclarations: [
        { key: 'tool.act', title: '执行', accessType, implementationStatus: 'implemented', verificationStatus: 'unverified' },
      ],
      requires: { capabilities: [] },
    },
    approved_permissions: { capabilities: [] },
  };
}

function dbFor(sql: string, opts: { accessType: 'read' | 'write'; policies?: unknown[]; stats?: { hour: number; day: number } }) {
  const s = String(sql);
  if (s.includes('plugin_instances')) return { rows: [instance(opts.accessType)] };
  if (s.includes('plugin_social_policies')) return { rows: opts.policies ?? [] };
  if (s.includes('plugin_call_logs')) return { rows: [{ hour: opts.stats?.hour ?? 0, day: opts.stats?.day ?? 0, newest: null }] };
  return { rows: [], rowCount: 1 };
}

const baseReq = {
  tenantId: 'tenant-1', pluginInstanceId: INSTANCE_ID, capabilityKey: 'tool.act',
} as const;

describe('S1 · F037 对象类型隔离（同 ID 不同类型不共享授权）', () => {
  beforeEach(() => {
    queryMock.mockReset();
    getAutonomyPolicyMock.mockReset();
  });

  it('group 类型 deny 不应作用于同数字 ID 的 friend 对象', async () => {
    queryMock.mockImplementation(async (sql: string) => dbFor(sql, {
      accessType: 'read',
      policies: [
        { subject_type: 'global', subject_ref: '', action: 'tool.act', mode: 'allow', config: {}, version: 1 },
        { subject_type: 'group', subject_ref: 'group:123', action: 'tool.act', mode: 'deny', config: {}, version: 1 },
      ],
    }));
    const decision = await evaluatePluginPermission({
      ...baseReq, subjectType: 'friend', subjectRef: 'friend:123', context: { mode: 'interactive' },
    } as never);
    // friend:123 命中 global allow，group:123 的 deny 类型不匹配 → 放行。
    expect(decision.allowed).toBe(true);
  });

  it('group 类型 deny 对 group 对象正常生效（对照）', async () => {
    queryMock.mockImplementation(async (sql: string) => dbFor(sql, {
      accessType: 'read',
      policies: [
        { subject_type: 'global', subject_ref: '', action: 'tool.act', mode: 'allow', config: {}, version: 1 },
        { subject_type: 'group', subject_ref: 'group:123', action: 'tool.act', mode: 'deny', config: {}, version: 1 },
      ],
    }));
    const decision = await evaluatePluginPermission({
      ...baseReq, subjectType: 'group', subjectRef: 'group:123', context: { mode: 'interactive' },
    } as never);
    expect(decision.allowed).toBe(false);
    expect(decision.reasonCode).toBe('OBJECT_POLICY_DENIED');
  });
});

describe('S1 · F038 自主策略读取失败 fail-closed', () => {
  beforeEach(() => {
    queryMock.mockReset();
    getAutonomyPolicyMock.mockReset();
  });

  it('后台 write 能力：策略读取失败 → AUTONOMY_UNAVAILABLE，不得放行', async () => {
    queryMock.mockImplementation(async (sql: string) => dbFor(sql, {
      accessType: 'write',
      policies: [{ subject_type: 'global', subject_ref: '', action: 'tool.act', mode: 'allow', config: {}, version: 1 }],
    }));
    getAutonomyPolicyMock.mockRejectedValue(new Error('DB down'));
    const decision = await evaluatePluginPermission({ ...baseReq, context: { mode: 'autonomous' } } as never);
    expect(decision.allowed).toBe(false);
    expect(decision.reasonCode).toBe('AUTONOMY_UNAVAILABLE');
  });

  it('后台第三方/敏感 read 能力：策略读取失败 → AUTONOMY_UNAVAILABLE（F038 敏感读取 fail-closed）', async () => {
    queryMock.mockImplementation(async (sql: string) => dbFor(sql, {
      accessType: 'read',
      policies: [{ subject_type: 'global', subject_ref: '', action: 'tool.act', mode: 'allow', config: {}, version: 1 }],
    }));
    getAutonomyPolicyMock.mockRejectedValue(new Error('DB down'));
    const decision = await evaluatePluginPermission({ ...baseReq, context: { mode: 'autonomous' } } as never);
    expect(decision.allowed).toBe(false);
    expect(decision.reasonCode).toBe('AUTONOMY_UNAVAILABLE');
  });

  it('后台公开低风险第一方 read 能力（bilibili.video.popular）：策略读取失败可受限只读降级', async () => {
    queryMock.mockImplementation(async (sql: string) => {
      const s = String(sql);
      if (s.includes('plugin_instances')) {
        return {
          rows: [{
            id: INSTANCE_ID, enabled: true, config: { allowPopular: true }, platform_binding: {},
            plugin_id: 'bilibili', trust_level: 'first_party',
            manifest: { provides: { channel: 'bilibili' }, requires: { capabilities: [] } },
            approved_permissions: { capabilities: [] },
          }],
        };
      }
      if (s.includes('plugin_social_policies')) return { rows: [] };
      return { rows: [], rowCount: 1 };
    });
    getAutonomyPolicyMock.mockRejectedValue(new Error('DB down'));
    const decision = await evaluatePluginPermission({
      tenantId: 'tenant-1', pluginInstanceId: INSTANCE_ID, capabilityKey: 'bilibili.video.popular',
      context: { mode: 'autonomous' },
    } as never);
    expect(decision.allowed).toBe(true);
  });
});

describe('S1 · F039 全局/能力/对象级频率同时生效', () => {
  beforeEach(() => {
    queryMock.mockReset();
    getAutonomyPolicyMock.mockReset();
    getAutonomyPolicyMock.mockResolvedValue({ sleepMode: false, quietHoursEnabled: false, actionPolicyMode: 'allow', lowRiskCapabilities: [] });
  });

  it('对象级 maxPerHour=5 未超限，但全局 maxPerHour=1 已超限 → 仍被全局限制', async () => {
    queryMock.mockImplementation(async (sql: string) => dbFor(sql, {
      accessType: 'write',
      policies: [
        { subject_type: 'global', subject_ref: '', action: 'tool.act', mode: 'allow', config: { maxPerHour: 1 }, version: 1 },
        { subject_type: 'object', subject_ref: 'obj-1', action: 'tool.act', mode: 'allow', config: { maxPerHour: 5 }, version: 1 },
      ],
      stats: { hour: 2, day: 2 },
    }));
    const decision = await evaluatePluginPermission({
      ...baseReq, subjectType: 'object', subjectRef: 'obj-1', context: { mode: 'autonomous', approvalConfirmed: true },
    } as never);
    // 修复前：对象级覆盖全局，hour=2<5 放行（错误）；修复后：全局 maxPerHour=1，hour=2≥1 → 限流。
    expect(decision.allowed).toBe(false);
    expect(decision.reasonCode).toBe('ACTION_RATE_LIMITED');
  });
});

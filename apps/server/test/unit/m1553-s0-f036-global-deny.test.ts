import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * S0 复现测试（红测试，证明缺陷存在，不改业务实现）。
 * F036 / AT-01：全局通配拒绝（action='*', mode='deny'）不得被精确能力允许覆盖。
 *
 * 复现原理：
 * - selectPolicy 精确能力优先于通配（permission-service.ts:321-326）；
 * - 全局判定仅取单个 globalRow（:603），未分别校验通配 deny 与精确 allow；
 * - 当同时存在「全局通配 deny」与「全局精确 allow」时，globalPerm 被解析为 allow，
 *   605 行全局硬拒绝不触发，通用第三方插件路径（:731-733）最终 allowed=true。
 *
 * 预期正确行为：外部调用应为零（allowed=false, GLOBAL_POLICY_DENIED）。
 */
const queryMock = vi.fn();
vi.mock('../../src/db/pool.js', () => ({
  query: (...args: unknown[]) => queryMock(...args),
}));

const { evaluatePluginPermission } = await import('../../src/plugins/permission-service.js');

const INSTANCE_ID = '11111111-1111-1111-1111-111111111111';
const instanceRow = {
  id: INSTANCE_ID,
  enabled: true,
  config: {},
  platform_binding: {},
  plugin_id: 'third-party-tool',
  trust_level: 'third_party',
  manifest: {
    capabilityDeclarations: [
      { key: 'tool.read', title: '读取数据', accessType: 'read', implementationStatus: 'implemented', verificationStatus: 'unverified' },
    ],
    requires: { capabilities: [] },
  },
  approved_permissions: { capabilities: [] },
};

function dbFor(sql: string) {
  if (sql.includes('plugin_instances')) return { rows: [instanceRow] };
  if (sql.includes('plugin_social_policies')) {
    return {
      rows: [
        // 全局通配拒绝：本应对所有能力硬拒绝。
        { subject_type: 'global', subject_ref: '', action: '*', mode: 'deny', config: {}, version: 1 },
        // 精确能力允许：不应覆盖上面的通配拒绝。
        { subject_type: 'global', subject_ref: '', action: 'tool.read', mode: 'allow', config: {}, version: 1 },
      ],
    };
  }
  return { rows: [] };
}

describe('S0 复现 · F036 全局通配拒绝被精确允许覆盖', () => {
  beforeEach(() => {
    queryMock.mockReset();
    queryMock.mockImplementation(async (sql: string) => dbFor(String(sql)));
  });

  it('AT-01：全局通配 deny 存在时，精确能力 allow 不得放行外部调用', async () => {
    const decision = await evaluatePluginPermission({
      tenantId: 'tenant-1',
      pluginInstanceId: INSTANCE_ID,
      capabilityKey: 'tool.read',
      context: { mode: 'interactive' },
    } as never);

    // 正确行为：全局通配拒绝优先，外部调用为零。
    expect(decision.allowed).toBe(false);
    expect(decision.reasonCode).toBe('GLOBAL_POLICY_DENIED');
  });
});

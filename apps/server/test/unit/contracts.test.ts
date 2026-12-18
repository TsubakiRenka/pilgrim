import { describe, it, expect } from 'vitest';
import {
  setupRequestSchema,
  loginRequestSchema,
  changePasswordRequestSchema,
  createConsentSchema,
  upsertProviderSchema,
  actionProposalSchema,
  actionConfirmSchema,
  createExportSchema,
  exportTypes,
  actionStates,
  terminalActionStates,
  policyDecisions,
  paginationQuerySchema,
  interestTransitionSchema,
} from '@companion/contracts';

describe('setup 请求体契约（FIX-01）', () => {
  it('缺 agentName 被拒绝；8 位密码被拒；10 位通过', () => {
    expect(setupRequestSchema.safeParse({ username: 'owner', password: '1234567890' }).success).toBe(false);
    expect(
      setupRequestSchema.safeParse({ username: 'owner', password: '12345678', agentName: '小伴' }).success,
    ).toBe(false);
    const ok = setupRequestSchema.safeParse({
      username: 'owner',
      password: '1234567890',
      agentName: '小伴',
    });
    expect(ok.success).toBe(true);
  });

  it('用户名规则与密码上限', () => {
    expect(
      setupRequestSchema.safeParse({ username: 'ab', password: '1234567890', agentName: 'x' }).success,
    ).toBe(false);
    expect(
      setupRequestSchema.safeParse({ username: 'bad name!', password: '1234567890', agentName: 'x' }).success,
    ).toBe(false);
    expect(
      setupRequestSchema.safeParse({ username: 'owner', password: 'a'.repeat(129), agentName: 'x' }).success,
    ).toBe(false);
  });

  it('登录只要求非空密码；改密要求新密码 ≥10 位', () => {
    expect(loginRequestSchema.safeParse({ username: 'owner', password: 'x' }).success).toBe(true);
    expect(
      changePasswordRequestSchema.safeParse({ currentPassword: 'old', newPassword: '123456789' }).success,
    ).toBe(false);
    expect(
      changePasswordRequestSchema.safeParse({ currentPassword: 'old', newPassword: '1234567890' }).success,
    ).toBe(true);
  });
});

describe('治理与导出契约（FIX-15/19/20/21）', () => {
  it('同意 scope/处理位置枚举受约束', () => {
    const base = {
      scopes: ['web.fetch'],
      purpose: '测试',
      processingLocation: 'either',
    };
    expect(createConsentSchema.safeParse(base).success).toBe(true);
    expect(createConsentSchema.safeParse({ ...base, scopes: [] }).success).toBe(false);
    expect(createConsentSchema.safeParse({ ...base, scopes: ['root'] }).success).toBe(false);
    expect(createConsentSchema.safeParse({ ...base, processingLocation: 'mars' }).success).toBe(false);
    expect(
      createConsentSchema.safeParse({ ...base, scopes: ['cloud.llm'], providerId: 'openai_compatible' }).success,
    ).toBe(true);
  });

  it('Provider upsert schema 约束 kind 与字段', () => {
    expect(
      upsertProviderSchema.safeParse({ displayName: 'fake', kind: 'fake', enabled: false }).success,
    ).toBe(true);
    expect(
      upsertProviderSchema.safeParse({ displayName: 'x', kind: 'other', enabled: true }).success,
    ).toBe(false);
  });

  it('ActionProposal 仅允许声明式字段，未知 impactLevel 被拒', () => {
    expect(
      actionProposalSchema.safeParse({ toolName: 'web.fetch_readonly', arguments: { url: 'https://a.com' } })
        .success,
    ).toBe(true);
    expect(
      actionProposalSchema.safeParse({ toolName: 'x', arguments: {}, impactLevel: 'root_access' }).success,
    ).toBe(false);
    expect(actionConfirmSchema.safeParse({ argsHash: 'abc', expectedVersion: 1 }).success).toBe(true);
    expect(actionConfirmSchema.safeParse({ argsHash: 'abc', expectedVersion: -1 }).success).toBe(false);
  });

  it('动作状态枚举包含 denied 等终态', () => {
    expect(actionStates).toContain('denied');
    expect(actionStates).toContain('unknown_external_outcome');
    expect(policyDecisions).toContain('require_confirmation');
    expect(terminalActionStates).toContain('denied');
    expect(terminalActionStates).not.toContain('authorized');
  });

  it('导出类型白名单与默认类型', () => {
    expect(exportTypes).toContain('memories');
    expect(createExportSchema.safeParse({}).success).toBe(true);
    expect(createExportSchema.safeParse({ types: [] }).success).toBe(false);
    expect(createExportSchema.safeParse({ types: ['secret'] }).success).toBe(false);
    expect(createExportSchema.safeParse({ types: ['memories', 'conversations'] }).success).toBe(true);
  });

  it('兴趣迁移契约只接受兴趣状态（A4）', () => {
    expect(interestTransitionSchema.safeParse({ toState: 'exploring', expectedVersion: 1 }).success).toBe(true);
    // 目标是目标状态而非兴趣状态，必须被拒（此前误用 goalTransitionSchema）
    expect(interestTransitionSchema.safeParse({ toState: 'active', expectedVersion: 1 }).success).toBe(false);
    expect(interestTransitionSchema.safeParse({ toState: 'exploring', expectedVersion: 0 }).success).toBe(true);
    expect(interestTransitionSchema.safeParse({ toState: 'exploring', expectedVersion: -1 }).success).toBe(false);
  });

  it('分页参数 coerce 且有界', () => {
    expect(paginationQuerySchema.parse({ limit: '20', cursor: 'abc' })).toEqual({ limit: 20, cursor: 'abc' });
    expect(paginationQuerySchema.safeParse({ limit: '0' }).success).toBe(false);
    expect(paginationQuerySchema.safeParse({ limit: 'abc' }).success).toBe(false);
    expect(paginationQuerySchema.safeParse({ limit: '1000' }).success).toBe(false);
  });
});
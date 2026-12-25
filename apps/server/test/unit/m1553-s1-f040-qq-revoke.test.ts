import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * S1 / F040 / AT-03：QQ 第三方私聊回复——生成后、实际发送前重新校验最新权限。
 * 确定性撤权竞态测试：第一次权限校验允许 → completeChat 生成回复期间发生撤权（第二次校验拒绝）→
 * 期望外部发送(deliverViaPluginInstance)调用次数为 0，消息不得发出。
 *
 * 说明：这是单元级确定性测试（mock DB/模型/发送通道，精确控制撤权时序），
 * 验证"发送前复检"代码路径与撤权不放行逻辑；真实 PostgreSQL 并发撤权验收另标 BLOCKED。
 */

const queryMock = vi.fn();
const withTransactionMock = vi.fn();
const completeChatMock = vi.fn();
const deliverMock = vi.fn();
const evaluateQqFriendPermissionMock = vi.fn();
const writeAuditMock = vi.fn();

vi.mock('../../src/db/pool.js', () => ({
  query: (...args: unknown[]) => queryMock(...args),
  withTransaction: (...args: unknown[]) => withTransactionMock(...args),
  getPool: () => ({}),
}));
vi.mock('../../src/capabilities/gateway.js', () => ({
  completeChat: (...args: unknown[]) => completeChatMock(...args),
}));
vi.mock('../../src/plugins/manager.js', () => ({
  deliverViaPluginInstance: (...args: unknown[]) => deliverMock(...args),
}));
vi.mock('../../src/plugins/permission-service.js', () => ({
  evaluatePluginPermission: vi.fn(),
  evaluateQqFriendPermission: (...args: unknown[]) => evaluateQqFriendPermissionMock(...args),
  reservePluginActionRate: vi.fn().mockResolvedValue({ allowed: true, reservationId: null, reasonCode: null, reason: null }),
  finalizePluginActionRate: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../src/lib/audit.js', () => ({
  writeAudit: (...args: unknown[]) => writeAuditMock(...args),
}));
vi.mock('../../src/domain/qq-onebot-directory.js', () => ({
  listQqOneBotFriends: vi.fn(),
}));
vi.mock('../../src/jobs/queue.js', () => ({ enqueueJob: vi.fn() }));

const { handleSocialPrivateReplyJob } = await import('../../src/domain/qq-friend-service.js');

const TENANT = 'tenant-1';
const INSTANCE = 'inst-1';
const AGENT = 'agent-1';
const FRIEND = 'qq-friend-123';
const EVENT_ID = 'event-1';

function routeSql(sql: string) {
  const s = String(sql);
  // 幂等领取：INSERT ... RETURNING id → 返回新 receipt，未跳过。
  if (s.includes('INSERT INTO social_delivery_receipts')) return { rows: [{ id: 'receipt-1' }], rowCount: 1 };
  // 事件行
  if (s.includes('FROM social_inbound_events') && s.includes("event_type='private_message'") && s.includes('id=$2')) {
    return { rows: [{ id: EVENT_ID, actor_ref: FRIEND, state: 'received', platform: 'qq', event_type: 'private_message', segments: [{ kind: 'text', text: '在吗' }] }] };
  }
  // 最近消息
  if (s.includes('FROM social_inbound_events') && s.includes('ORDER BY occurred_at')) {
    return { rows: [{ actor_ref: FRIEND, external_message_id: null, segments: [{ kind: 'text', text: '在吗' }], occurred_at: new Date() }] };
  }
  // 主人
  if (s.includes('FROM users')) return { rows: [{ id: 'owner-1' }] };
  // 其余 UPDATE/SELECT 默认成功
  return { rows: [], rowCount: 1 };
}

describe('S1 · F040 / AT-03 QQ 撤权竞态（发送前复检）', () => {
  beforeEach(() => {
    queryMock.mockReset();
    withTransactionMock.mockReset();
    completeChatMock.mockReset();
    deliverMock.mockReset();
    evaluateQqFriendPermissionMock.mockReset();
    writeAuditMock.mockReset();
    queryMock.mockImplementation(async (sql: string) => routeSql(sql));
    // withTransaction 直接执行回调，client.query 走同一 queryMock。
    withTransactionMock.mockImplementation(async (cb: (client: { query: (...a: unknown[]) => Promise<unknown> }) => unknown) =>
      cb({ query: async (...a: unknown[]) => queryMock(...a) }));
    completeChatMock.mockResolvedValue({ text: '你好，在的。' });
    deliverMock.mockResolvedValue({ ok: true, externalMessageId: 'ext-1' });
    writeAuditMock.mockResolvedValue(undefined);
  });

  it('生成期间撤权：第二次校验拒绝，外部发送次数为 0', async () => {
    // 第一次（入队前）允许；第二次（生成后发送前 fresh 复检）拒绝 = 撤权。
    evaluateQqFriendPermissionMock
      .mockResolvedValueOnce({ allowed: true, requiresApproval: false, reasonCode: null, reason: null })
      .mockResolvedValueOnce({ allowed: false, requiresApproval: false, reasonCode: 'FRIEND_OVERRIDE_DENIED', reason: '主人已撤权' });

    const res = await handleSocialPrivateReplyJob({
      tenantId: TENANT, eventId: EVENT_ID, pluginInstanceId: INSTANCE, agentId: AGENT, externalUserId: FRIEND,
    });

    expect(evaluateQqFriendPermissionMock).toHaveBeenCalledTimes(2);
    expect(deliverMock).not.toHaveBeenCalled(); // 核心断言：撤权后外部发送次数为零
    expect(res.sent).toBe(false);
    expect(res.revokedBeforeSend).toBe(true);
  });

  it('未撤权：两次校验均允许，正常发送一次', async () => {
    evaluateQqFriendPermissionMock
      .mockResolvedValue({ allowed: true, requiresApproval: false, reasonCode: null, reason: null });

    const res = await handleSocialPrivateReplyJob({
      tenantId: TENANT, eventId: EVENT_ID, pluginInstanceId: INSTANCE, agentId: AGENT, externalUserId: FRIEND,
    });

    expect(evaluateQqFriendPermissionMock).toHaveBeenCalledTimes(2);
    expect(deliverMock).toHaveBeenCalledTimes(1);
    expect(res.sent).toBe(true);
  });

  it('首次校验即拒绝：不生成、不发送', async () => {
    evaluateQqFriendPermissionMock
      .mockResolvedValueOnce({ allowed: false, requiresApproval: false, reasonCode: 'FRIEND_NOT_AUTHORIZED', reason: '未授权' });

    const res = await handleSocialPrivateReplyJob({
      tenantId: TENANT, eventId: EVENT_ID, pluginInstanceId: INSTANCE, agentId: AGENT, externalUserId: FRIEND,
    });

    expect(completeChatMock).not.toHaveBeenCalled();
    expect(deliverMock).not.toHaveBeenCalled();
    expect(res.sent).toBe(false);
  });
});

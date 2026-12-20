/** Phase 5c：关系不变量（纯函数，供策略/注意力/主动联系服务共享）。 */
export type RelationshipStatus =
  | 'active'
  | 'repair_pending'
  | 'paused_by_user'
  | 'ended_by_user'
  | 'ended_by_system'
  | 'archived';

export const ORDINARY_REASONS = ['disagreement', 'no_reply', 'unanswered', 'ordinary_conflict'] as const;

/**
 * 普通分歧/未回复绝不能结束关系；ended_by_system 只能由系统设置。
 * 返回 null 表示允许，否则返回拒绝原因。
 */
export function assertRelationshipTransition(
  from: RelationshipStatus,
  to: RelationshipStatus,
  actor: 'user' | 'agent' | 'system',
  reason?: string,
): string | null {
  if (to === 'ended_by_system' && actor !== 'system') return 'ended_by_system 仅系统可置';
  if (actor === 'agent' && (to === 'paused_by_user' || to === 'ended_by_user' || to === 'ended_by_system' || to === 'archived')) {
    return 'Agent 不得自行暂停、结束或归档关系';
  }
  if (
    (to === 'ended_by_user' || to === 'ended_by_system' || to === 'archived') &&
    reason &&
    (ORDINARY_REASONS as readonly string[]).includes(reason)
  ) {
    return `普通分歧/未回复（${reason}）不得结束关系`;
  }
  if (
    actor === 'agent' &&
    to === 'paused_by_user' &&
    reason &&
    (ORDINARY_REASONS as readonly string[]).includes(reason)
  ) {
    return `普通分歧/未回复（${reason}）不得暂停关系`;
  }
  if (from === 'ended_by_user' && actor !== 'user' && actor !== 'system') {
    return '用户已结束关系，Agent 不得自行恢复';
  }
  if (from === 'paused_by_user' && actor === 'agent') return '用户暂停关系期间 Agent 不得主动改变状态';
  if (from === 'ended_by_system' && actor === 'agent') return '系统已结束关系，Agent 不得恢复或变更';
  if (from === 'archived' && actor === 'agent') return '已归档关系不可由 Agent 改动';
  return null;
}

/** 用户暂停/结束关系后立即停止非必要主动联系；系统结束同样停止。 */
export function canInitiateProactiveContact(
  status: RelationshipStatus,
  opts: { userProactiveSwitch?: boolean; consentOk?: boolean; insideQuietHours?: boolean } = {},
): boolean {
  if (status === 'paused_by_user' || status === 'ended_by_user' || status === 'ended_by_system' || status === 'archived') {
    return false;
  }
  if (opts.userProactiveSwitch === false) return false;
  if (opts.consentOk === false) return false;
  if (opts.insideQuietHours === true) return false;
  return true;
}

/** repair_pending 时优先修复沟通：主动消息只能走修复/关照模板，不能进行新任务推销。 */
export function proactiveContactPriority(status: RelationshipStatus): 'repair_first' | 'normal' | 'blocked' {
  if (status === 'repair_pending') return 'repair_first';
  if (status === 'active') return 'normal';
  return 'blocked';
}
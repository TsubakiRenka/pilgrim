export const visibilityScopes = ['private', 'group', 'public', 'shared', 'internal'] as const;
export type VisibilityScope = (typeof visibilityScopes)[number];

/** 知识/外部来源使用的可见域（与消息/记忆的 private/group 语义区分）。 */
export const knowledgeVisibilityScopes = ['user', 'agent', 'tenant', 'public'] as const;
export type KnowledgeVisibilityScope = (typeof knowledgeVisibilityScopes)[number];

export function isVisibilityScope(value: unknown): value is VisibilityScope {
  return typeof value === 'string' && (visibilityScopes as readonly string[]).includes(value);
}

export function isKnowledgeVisibilityScope(value: unknown): value is KnowledgeVisibilityScope {
  return typeof value === 'string' && (knowledgeVisibilityScopes as readonly string[]).includes(value);
}

/** D-04：派生可见域不得宽于来源；返回 false 表示拒绝放宽。 */
export function canDeriveVisibility(source: KnowledgeVisibilityScope, derived: KnowledgeVisibilityScope): boolean {
  const rank: Record<KnowledgeVisibilityScope, number> = { user: 0, agent: 1, tenant: 2, public: 3 };
  return rank[derived] <= rank[source];
}

export type TrustedViewerRole = 'owner' | 'member';

export interface ViewerContext {
  tenantId: string;
  userId?: string | null;
  agentId?: string | null;
  /** 必须来自服务端已认证会话（AuthContext.role），严禁透传客户端自报字段。 */
  role?: TrustedViewerRole;
}

export interface VisibilityRow {
  tenant_id: string;
  visibility_scope: string;
  owner_user_id?: string | null;
  /** 兼容 M15.3 之前仅有 user_id 而 owner_user_id 为 NULL 的历史记录。 */
  user_id?: string | null;
  agent_id?: string | null;
  group_id?: string | null;
  audience_user_ids?: unknown;
  external_thread_id?: string | null;
  conversation_id?: string | null;
}

/**
 * 可见域判定（消息/观察/记忆）：private 仅 owner（兼容旧数据 user_id）；shared 需 owner 或 audience_user_ids；
 * group 仅同 group_id 上下文；internal 仅系统/同 agent；public 同租户可读。
 * 调用方仍须先做租户隔离，且 viewer.role 仅接受认证上下文的 'owner' | 'member'。
 */
export function canViewVisibleRow(
  row: VisibilityRow,
  viewer: ViewerContext & { groupId?: string | null; isInternal?: boolean },
): boolean {
  if (row.tenant_id !== viewer.tenantId) return false;
  const effectiveOwner = row.owner_user_id ?? row.user_id ?? null;
  switch (row.visibility_scope) {
    case 'private':
      if (!viewer.userId) return false;
      if (effectiveOwner) return effectiveOwner === viewer.userId;
      // 既无 owner_user_id 也无 user_id 的历史孤立私有行：仅允许可信认证上下文中的 owner 角色在同 agent 下读取（fail-closed）。
      return viewer.role === 'owner' && !!viewer.agentId && row.agent_id === viewer.agentId;
    case 'shared': {
      if (!viewer.userId) return false;
      if (effectiveOwner === viewer.userId) return true;
      const audience = Array.isArray(row.audience_user_ids) ? (row.audience_user_ids as unknown[]) : [];
      return audience.includes(viewer.userId);
    }
    case 'group':
      if (!viewer.groupId || !row.group_id) return false;
      return viewer.groupId === row.group_id;
    case 'internal':
      return viewer.isInternal === true;
    case 'public':
      return true;
    default:
      return false;
  }
}

/** 知识/来源可见域判定。 */
export function canViewKnowledgeScope(
  scope: KnowledgeVisibilityScope,
  ownerUserId: string | null,
  ownerAgentId: string | null,
  viewer: ViewerContext,
): boolean {
  switch (scope) {
    case 'user':
      if (ownerUserId) return !!viewer.userId && ownerUserId === viewer.userId;
      return !!viewer.agentId && !!ownerAgentId && ownerAgentId === viewer.agentId;
    case 'agent':
      return !!viewer.agentId && (!ownerAgentId || ownerAgentId === viewer.agentId);
    case 'tenant':
      return true;
    case 'public':
      return true;
    default:
      return false;
  }
}
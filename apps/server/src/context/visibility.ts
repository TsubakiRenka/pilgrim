import { AppError } from '../lib/errors.js';
import type { CognitiveTaskType, ContextAudience, ContextTrigger } from './types.js';

export type VisibilityRecordTable = 'messages' | 'observations' | 'memory_records';
export type KnowledgeScope = 'user' | 'agent' | 'tenant' | 'public';

export interface RecordVisibilityRow {
  tenantId?: string;
  userId?: string | null;
  ownerUserId?: string | null;
  visibilityScope?: string | null;
  groupId?: string | null;
}

export interface RecordVisibilityContext {
  tenantId?: string;
  userId: string;
}

/**
 * 可见域硬规则（所有入口共用）：
 * - private/internal：visibility_scope='private'，且 owner_user_id 为当前用户或兼容 NULL；
 * - group：public 或同群 group；绝不读取 private；
 * - 群聊必须显式提供非空 groupId，缺省直接拒绝，禁止降级成私聊读取。
 */
export function validateAudience(audience: ContextAudience): ContextAudience {
  if (!audience || typeof audience !== 'object') {
    throw AppError.validation('上下文受众不能为空');
  }
  if (audience.scope === 'group') {
    if (typeof audience.groupId !== 'string' || !audience.groupId.trim()) {
      throw AppError.validation('群聊上下文缺少 groupId');
    }
    return { scope: 'group', groupId: audience.groupId.trim() };
  }
  if (audience.scope === 'private' || audience.scope === 'internal') return { scope: audience.scope };
  throw AppError.validation('未知的上下文受众');
}

export function isRecordVisible(
  row: RecordVisibilityRow,
  audience: ContextAudience,
  ctx: RecordVisibilityContext,
): boolean {
  const normalized = validateAudience(audience);
  if (ctx.tenantId && row.tenantId && row.tenantId !== ctx.tenantId) return false;
  const scope = String(row.visibilityScope ?? 'private');
  if (normalized.scope === 'group') {
    if (scope === 'public') return true;
    return scope === 'group' && !!row.groupId && row.groupId === normalized.groupId;
  }
  // private / internal：仅本人私有或兼容的 NULL owner。
  if (scope !== 'private') return false;
  const owner = row.ownerUserId ?? null;
  if (owner === null) return true;
  return owner === ctx.userId;
}

/**
 * 参数化 SQL 生成器（与 isRecordVisible 同一口径）。
 * 传入列前缀与占位符（如 '$3' / '$6'），由调用方负责把参数按相同顺序放进 params。
 */
export function buildRecordVisibilitySql(
  table: VisibilityRecordTable,
  audience: ContextAudience,
  opts: {
    userIdPlaceholder: string;
    groupIdPlaceholder?: string;
    columnPrefix?: string;
  },
): string {
  void table;
  const a = validateAudience(audience);
  const p = opts.columnPrefix ?? '';
  if (a.scope === 'group') {
    if (!opts.groupIdPlaceholder) {
      throw AppError.validation('群聊可见域 SQL 缺少 groupId 占位符');
    }
    return `(${p}visibility_scope='public' OR (${p}visibility_scope='group' AND ${p}group_id=${opts.groupIdPlaceholder}))`;
  }
  return `(${p}visibility_scope='private' AND (${p}owner_user_id=${opts.userIdPlaceholder} OR ${p}owner_user_id IS NULL))`;
}

/** 知识引擎 ACL：群聊排除 user 私有知识；私聊/内部保持 user/agent/tenant/public。 */
export function knowledgeAllowedScopesForAudience(audience: ContextAudience): KnowledgeScope[] {
  const a = validateAudience(audience);
  if (a.scope === 'group') return ['agent', 'tenant', 'public'];
  return ['user', 'agent', 'tenant', 'public'];
}

export function isKnowledgeVisibleForAudience(
  item: {
    tenantId: string;
    agentId: string;
    ownerUserId?: string | null;
    visibilityScope: string;
  },
  ctx: {
    tenantId: string;
    agentId: string;
    userId: string;
    audience: ContextAudience;
  },
): boolean {
  if (item.tenantId !== ctx.tenantId) return false;
  const scope = item.visibilityScope as KnowledgeScope;
  if (!knowledgeAllowedScopesForAudience(ctx.audience).includes(scope)) return false;
  switch (scope) {
    case 'public':
    case 'tenant':
      return true;
    case 'agent':
      return item.agentId === ctx.agentId;
    case 'user':
      return item.agentId === ctx.agentId && !!item.ownerUserId && item.ownerUserId === ctx.userId;
    default:
      return false;
  }
}

/** 触发引用映射（仅 ID/来源，不包含正文）。 */
export function triggerRefsFor(trigger: ContextTrigger): string[] {
  switch (trigger.kind) {
    case 'user_message':
      return [`message:${trigger.messageId}`];
    case 'observation': {
      const refs = [`observation:${trigger.observationId}`];
      if (trigger.eventId) refs.push(`event:${trigger.eventId}`);
      return refs;
    }
    case 'event':
      return [`event:${trigger.eventId}`];
    case 'goal': {
      const refs = [`goal:${trigger.goalId}`];
      if (trigger.eventId) refs.push(`event:${trigger.eventId}`);
      return refs;
    }
    case 'interest': {
      const refs = [`interest:${trigger.interestId}`];
      if (trigger.eventId) refs.push(`event:${trigger.eventId}`);
      return refs;
    }
    case 'action':
      return [`action:${trigger.actionId}`, `job:${trigger.jobId}`];
    case 'job': {
      const refs = [`job:${trigger.jobId}`];
      if (trigger.source) refs.push(`trigger:${trigger.source}`);
      if (trigger.conversationId) refs.push(`conversation:${trigger.conversationId}`);
      return refs;
    }
    default:
      return [];
  }
}

/** 任务默认受众（辅助调用方；调用方仍可显式覆盖）。 */
export function audienceForTask(taskType: CognitiveTaskType): ContextAudience {
  if (taskType === 'planning' || taskType === 'interest_review' || taskType === 'reflection') {
    return { scope: 'internal' };
  }
  if (taskType === 'proactive') return { scope: 'private' };
  return { scope: 'private' };
}
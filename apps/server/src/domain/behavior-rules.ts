/**
 * M11 行为选择纯规则层：无 IO、无模型/Provider/网络；只做常量、门禁顺序、
 * 去重键、静默结束时间、候选状态机与预算槽位计算，便于单测和固定时钟复现。
 */
import { createHash } from 'node:crypto';
import {
  isQuietHours,
  isValidTimeZone,
  localDateKey,
  localDayRangeUtc,
  timeToMinutes,
  zonedParts,
  type ZonedParts,
} from '../lib/time.js';

export const BEHAVIOR_POLICY_VERSION = 'm11-v1-2026-12-20';
export const BEHAVIOR_MAX_EVENT_DEPTH = 4;

export const BEHAVIOR_OUTCOMES = ['idle', 'defer', 'propose', 'read', 'contact'] as const;
export type BehaviorOutcome = (typeof BEHAVIOR_OUTCOMES)[number];

export const BEHAVIOR_PURPOSES = ['contact', 'read', 'external_action', 'internal_change'] as const;
export type BehaviorPurpose = (typeof BEHAVIOR_PURPOSES)[number];

export const BEHAVIOR_CANDIDATE_STATES = [
  'pending',
  'deferred',
  'dispatched',
  'awaiting_user',
  'closed',
  'expired',
] as const;
export type BehaviorCandidateState = (typeof BEHAVIOR_CANDIDATE_STATES)[number];

export const BEHAVIOR_TERMINAL_STATES: ReadonlySet<string> = new Set(['closed', 'expired']);
export const BEHAVIOR_ACTIVE_STATES: ReadonlySet<string> = new Set([
  'pending',
  'deferred',
  'dispatched',
  'awaiting_user',
]);

export const BEHAVIOR_REASONS = {
  CANDIDATE_EXPIRED: 'CANDIDATE_EXPIRED',
  SCOPE_UNSUPPORTED: 'SCOPE_UNSUPPORTED',
  TARGET_MISSING: 'TARGET_MISSING',
  TARGET_TERMINAL: 'TARGET_TERMINAL',
  TARGET_PAUSED: 'TARGET_PAUSED',
  TARGET_BLOCKED: 'TARGET_BLOCKED',
  INVALID_TARGET: 'INVALID_TARGET',
  RELATIONSHIP_ENDED: 'RELATIONSHIP_ENDED',
  RELATIONSHIP_PAUSED: 'RELATIONSHIP_PAUSED',
  RELATIONSHIP_NOT_ACTIVE: 'RELATIONSHIP_NOT_ACTIVE',
  RELATIONSHIP_NOT_FOUND: 'RELATIONSHIP_NOT_FOUND',
  CONTACT_PAUSED: 'CONTACT_PAUSED',
  TOPIC_REDUCED: 'TOPIC_REDUCED',
  RESEARCH_SHARE_STALE: 'RESEARCH_SHARE_STALE',
  SCOPE_MISMATCH: 'SCOPE_MISMATCH',
  AUTONOMY_DISABLED: 'AUTONOMY_DISABLED',
  CONSENT_REQUIRED: 'CONSENT_REQUIRED',
  POLICY_DENIED: 'POLICY_DENIED',
  POLICY_RECHECK_FAILED: 'POLICY_RECHECK_FAILED',
  UNSUPPORTED_ACTION: 'UNSUPPORTED_ACTION',
  UNSUPPORTED_PURPOSE: 'UNSUPPORTED_PURPOSE',
  EVENT_DEPTH_EXCEEDED: 'EVENT_DEPTH_EXCEEDED',
  QUIET_HOURS: 'QUIET_HOURS',
  MIN_INTERVAL: 'MIN_INTERVAL',
  DAILY_LIMIT: 'DAILY_LIMIT',
  BUDGET_EXHAUSTED: 'BUDGET_EXHAUSTED',
  CONTACT_SENT: 'CONTACT_SENT',
  READ_EXECUTED: 'READ_EXECUTED',
  PROPOSAL_CREATED: 'PROPOSAL_CREATED',
  PROPOSAL_AWAITING_USER: 'PROPOSAL_AWAITING_USER',
  PROPOSAL_EXECUTED: 'PROPOSAL_EXECUTED',
  EXECUTION_SKIPPED: 'EXECUTION_SKIPPED',
  EXECUTION_FAILED: 'EXECUTION_FAILED',
  UNKNOWN_EXTERNAL_OUTCOME: 'UNKNOWN_EXTERNAL_OUTCOME',
} as const;
export type BehaviorReasonCode = (typeof BEHAVIOR_REASONS)[keyof typeof BEHAVIOR_REASONS];

export const BEHAVIOR_CANDIDATE_TRANSITIONS: Record<BehaviorCandidateState, ReadonlySet<BehaviorCandidateState>> = {
  pending: new Set(['deferred', 'dispatched', 'awaiting_user', 'closed', 'expired']),
  deferred: new Set(['deferred', 'dispatched', 'closed', 'expired']),
  dispatched: new Set(['awaiting_user', 'deferred', 'closed', 'expired']),
  awaiting_user: new Set(['closed', 'expired']),
  closed: new Set(),
  expired: new Set(),
};

export function canTransitionCandidate(from: BehaviorCandidateState, to: BehaviorCandidateState): boolean {
  return BEHAVIOR_CANDIDATE_TRANSITIONS[from]?.has(to) === true;
}

export function outcomeToCandidateState(outcome: BehaviorOutcome): BehaviorCandidateState {
  switch (outcome) {
    case 'idle':
      return 'closed';
    case 'defer':
      return 'deferred';
    case 'propose':
      return 'awaiting_user';
    case 'read':
    case 'contact':
      return 'dispatched';
  }
}

export function candidateStateForOutcome(outcome: BehaviorOutcome, purpose: BehaviorPurpose): BehaviorCandidateState {
  if (purpose === 'internal_change') return 'closed';
  return outcomeToCandidateState(outcome);
}

export function isTerminalCandidateState(state: string): boolean {
  return BEHAVIOR_TERMINAL_STATES.has(state);
}

export function decisionKeyFor(candidateId: string, version: number): string {
  return `${candidateId}:v${version}`;
}

export function behaviorDecideJobKey(candidateId: string, version: number): string {
  return `behavior.decide:${candidateId}:v${version}`;
}

export function behaviorIntakeLockKey(input: {
  tenantId: string;
  agentId: string;
  userId: string | null;
  purpose: string;
  dedupeKey: string;
}): string {
  return `behavior_intake:${input.tenantId}:${input.agentId}:${input.userId ?? '-'}:${input.purpose}:${input.dedupeKey}`;
}

/** contact 候选按用户串行化合并；不同 dedupeKey（如 scheduler 与 attention）也必须互斥。 */
export function behaviorContactIntakeLockKey(input: {
  tenantId: string;
  agentId: string;
  userId: string;
}): string {
  return `behavior_intake_contact:${input.tenantId}:${input.agentId}:${input.userId}:contact`;
}

export function behaviorBudgetLockKey(tenantId: string, bucket: string): string {
  return `behavior_budget:${tenantId}:${bucket}`;
}

export function proactiveBehaviorDedupeKey(
  agentId: string,
  userId: string,
  dateKey: string,
  window: number,
): string {
  return `proactive:${agentId}:${userId}:${dateKey}:${window}`;
}

export function attentionBehaviorDedupeKey(observationId: string): string {
  return `attention:${observationId}`;
}

export function urlRefHash(url: string): string {
  return createHash('sha256').update(url).digest('hex').slice(0, 24);
}

export function readBehaviorDedupeKey(goalId: string, urlHash: string, dateKey: string): string {
  return `read:${goalId}:${urlHash}:${dateKey}`;
}

export function proposeBehaviorDedupeKey(decisionId: string): string {
  return `propose:${decisionId}`;
}

export function behaviorContactBucket(agentId: string, userId: string, dateKey: string): string {
  return `contact:${agentId}:${userId}:${dateKey}`;
}

export function behaviorReadBucket(agentId: string, userId: string, dateKey: string): string {
  return `read:${agentId}:${userId}:${dateKey}`;
}

export function isValidHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function mapRelationshipGate(status: string | null | undefined): BehaviorReasonCode | null {
  if (status === 'active') return null;
  if (status === 'ended_by_user' || status === 'archived') return BEHAVIOR_REASONS.RELATIONSHIP_ENDED;
  if (status === 'paused_by_user' || status === 'paused') return BEHAVIOR_REASONS.RELATIONSHIP_PAUSED;
  return BEHAVIOR_REASONS.RELATIONSHIP_NOT_ACTIVE;
}

export type GoalGateResult =
  | { kind: 'ok' }
  | { kind: 'idle'; reasonCode: BehaviorReasonCode }
  | { kind: 'defer'; reasonCode: BehaviorReasonCode };

export function mapGoalGate(state: string | null | undefined, deletedAt?: Date | string | null): GoalGateResult {
  if (!state || deletedAt) return { kind: 'idle', reasonCode: BEHAVIOR_REASONS.TARGET_MISSING };
  if (['completed', 'expired', 'cancelled', 'abandoned', 'rejected'].includes(state)) {
    return { kind: 'idle', reasonCode: BEHAVIOR_REASONS.TARGET_TERMINAL };
  }
  if (state === 'paused') return { kind: 'defer', reasonCode: BEHAVIOR_REASONS.TARGET_PAUSED };
  if (state === 'blocked') return { kind: 'defer', reasonCode: BEHAVIOR_REASONS.TARGET_BLOCKED };
  if (state !== 'active') return { kind: 'idle', reasonCode: BEHAVIOR_REASONS.TARGET_TERMINAL };
  return { kind: 'ok' };
}

function dateKeyFromParts(p: ZonedParts): string {
  return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

function addDays(dateKey: string, days: number): string {
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + days));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function tzOffsetMs(date: Date, timezone: string): number {
  const p = zonedParts(date, timezone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const truncated = Math.floor(date.getTime() / 1000) * 1000;
  return asUtc - truncated;
}

/** 把某时区的本地日期 + 分钟换算为 UTC 时刻（迭代求偏移，兼容 DST）。 */
export function localDateTimeToUtc(dateKey: string, minutesOfDay: number, timezone: string): Date {
  const tz = isValidTimeZone(timezone) ? timezone : 'UTC';
  const [y, m, d] = dateKey.split('-').map(Number);
  const normalized = ((minutesOfDay % 1440) + 1440) % 1440;
  const hour = Math.floor(normalized / 60);
  const minute = normalized % 60;
  const base = Date.UTC(y!, m! - 1, d!, hour, minute, 0);
  let ts = base;
  for (let i = 0; i < 5; i++) {
    const off = tzOffsetMs(new Date(ts), tz);
    const next = base - off;
    if (next === ts) break;
    ts = next;
  }
  return new Date(ts);
}

/**
 * 静默时段下一次结束时间：
 * - 不在静默中直接返回 now；
 * - 跨午夜（start > end）区分“已在午夜后”和“午夜前”；
 * - start === end 视为全天静默，返回下一自然日的结束时刻；
 * - 使用 zonedParts + 本地→UTC 迭代换算，兼容 DST。
 */
export function nextQuietEnd(
  now: Date,
  timezone: string,
  quietHoursStart: string,
  quietHoursEnd: string,
): Date {
  const tz = isValidTimeZone(timezone) ? timezone : 'UTC';
  const quiet = { start: quietHoursStart, end: quietHoursEnd, timezone: tz };
  if (!isQuietHours(now, quiet)) return new Date(now.getTime());
  const p = zonedParts(now, tz);
  const cur = p.hour * 60 + p.minute;
  const start = timeToMinutes(quietHoursStart);
  const end = timeToMinutes(quietHoursEnd);
  const todayKey = dateKeyFromParts(p);
  if (start === end) {
    let candidate = localDateTimeToUtc(addDays(todayKey, 1), end, tz);
    if (candidate.getTime() <= now.getTime()) {
      candidate = localDateTimeToUtc(addDays(todayKey, 2), end, tz);
    }
    return candidate;
  }
  if (start < end) {
    const candidate = localDateTimeToUtc(todayKey, end, tz);
    return candidate.getTime() > now.getTime() ? candidate : localDateTimeToUtc(addDays(todayKey, 1), end, tz);
  }
  // 跨午夜：cur >= start 表示静默在次日 end 结束；cur < end 表示今天 end 结束。
  const endDateKey = cur >= start ? addDays(todayKey, 1) : todayKey;
  let candidate = localDateTimeToUtc(endDateKey, end, tz);
  if (candidate.getTime() <= now.getTime()) {
    candidate = localDateTimeToUtc(addDays(endDateKey, 1), end, tz);
  }
  return candidate;
}

export function capReviewAt(now: Date, target: Date, expiresAt: Date): Date {
  const t = Math.max(now.getTime() + 1, target.getTime());
  return new Date(Math.min(t, expiresAt.getTime()));
}

export function nextLocalDayStartUtc(now: Date, timezone: string): Date {
  return localDayRangeUtc(now, timezone).end;
}

export interface BehaviorGateSnapshot {
  now: Date;
  purpose: BehaviorPurpose;
  visibilityScope: string;
  userId: string | null;
  eventDepth: number;
  expiresAt: Date;
  goalId: string | null;
  agentExists: boolean;
  agentArchived?: boolean;
  agentDeleted?: boolean;
  userExists: boolean;
  userDisabled?: boolean;
  goalState?: string | null;
  goalDeletedAt?: Date | string | null;
  relationshipStatus?: string | null;
  autonomyEnabled?: boolean;
  consentOk?: boolean;
  targetValid?: boolean;
  policyDecision?: 'allow' | 'deny' | 'require_confirmation' | 'allow_with_constraints' | 'missing' | 'invalid';
  quietHours: { start: string; end: string; timezone: string };
  contactDayCount?: number;
  contactDailyLimit?: number;
  lastContactAt?: Date | null;
  minIntervalMinutes?: number;
  readDayCount?: number;
  readDailyLimit?: number;
  contactControlBlocked?: 'CONTACT_PAUSED' | 'TOPIC_REDUCED' | null;
}

export interface BehaviorGateResult {
  outcome: BehaviorOutcome;
  reasonCode: BehaviorReasonCode;
  nextReviewAt?: Date | null;
  candidateState: BehaviorCandidateState;
}

function result(
  outcome: BehaviorOutcome,
  reasonCode: BehaviorReasonCode,
  candidateState: BehaviorCandidateState = candidateStateForOutcome(outcome, 'contact'),
  nextReviewAt: Date | null = null,
): BehaviorGateResult {
  return { outcome, reasonCode, candidateState, nextReviewAt };
}

function deferResult(reasonCode: BehaviorReasonCode, now: Date, expiresAt: Date, next: Date): BehaviorGateResult {
  return {
    outcome: 'defer',
    reasonCode,
    nextReviewAt: capReviewAt(now, next, expiresAt),
    candidateState: 'deferred',
  };
}

/**
 * 固定顺序门禁：硬门禁（过期/范围/事件深度/目标关系/开关/同意/Policy）优先于
 * 时间/额度门禁；预算预留由服务层在通过本函数后于同一事务完成。
 */
export function evaluateBehaviorGates(input: BehaviorGateSnapshot): BehaviorGateResult {
  const { now, purpose, expiresAt } = input;
  if (expiresAt.getTime() <= now.getTime()) {
    return result('idle', BEHAVIOR_REASONS.CANDIDATE_EXPIRED, 'expired');
  }
  if (input.visibilityScope !== 'private' || !input.userId) {
    return result('idle', BEHAVIOR_REASONS.SCOPE_UNSUPPORTED, 'closed');
  }
  if (
    !input.agentExists ||
    input.agentArchived ||
    input.agentDeleted ||
    !input.userExists ||
    input.userDisabled
  ) {
    return result('idle', BEHAVIOR_REASONS.TARGET_MISSING, 'closed');
  }
  if (input.eventDepth > BEHAVIOR_MAX_EVENT_DEPTH) {
    return result('idle', BEHAVIOR_REASONS.EVENT_DEPTH_EXCEEDED, 'closed');
  }
  if (purpose === 'internal_change') {
    return result('idle', BEHAVIOR_REASONS.UNSUPPORTED_PURPOSE, 'closed');
  }
  if (purpose === 'contact' || purpose === 'read' || purpose === 'external_action') {
    if (input.goalId) {
      const goalGate = mapGoalGate(input.goalState, input.goalDeletedAt);
      if (goalGate.kind === 'idle') return result('idle', goalGate.reasonCode, 'closed');
      if (goalGate.kind === 'defer') {
        // P2-01：外部动作的工具名/参数不落行为表，paused/blocked 后无法从行为表恢复输入；
        // 明确 idle/closed，避免到期复审以空 triggerInput 误走 POLICY_DENIED。
        if (purpose === 'external_action') return result('idle', goalGate.reasonCode, 'closed');
        return deferResult(goalGate.reasonCode, now, expiresAt, new Date(now.getTime() + 3600_000));
      }
    }
    const relReason = mapRelationshipGate(input.relationshipStatus);
    if (relReason) return result('idle', relReason, 'closed');
  }
  if ((purpose === 'contact' || purpose === 'read') && input.autonomyEnabled === false) {
    return result('idle', BEHAVIOR_REASONS.AUTONOMY_DISABLED, 'closed');
  }
  if (purpose === 'contact') {
    if (input.consentOk === false) return result('idle', BEHAVIOR_REASONS.CONSENT_REQUIRED, 'closed');
  } else if (purpose === 'read') {
    if (input.consentOk === false) return result('idle', BEHAVIOR_REASONS.CONSENT_REQUIRED, 'closed');
    if (input.targetValid === false) return result('idle', BEHAVIOR_REASONS.INVALID_TARGET, 'closed');
    if (input.policyDecision === 'deny' || input.policyDecision === 'missing' || input.policyDecision === 'invalid') {
      return result('idle', BEHAVIOR_REASONS.POLICY_DENIED, 'closed');
    }
    if (input.policyDecision === 'require_confirmation') {
      return result('idle', BEHAVIOR_REASONS.UNSUPPORTED_ACTION, 'closed');
    }
  } else if (purpose === 'external_action') {
    if (input.policyDecision === 'deny' || input.policyDecision === 'missing' || input.policyDecision === 'invalid') {
      return result('idle', BEHAVIOR_REASONS.POLICY_DENIED, 'closed');
    }
    if (input.policyDecision === 'allow' || input.policyDecision === 'allow_with_constraints') {
      return result('idle', BEHAVIOR_REASONS.UNSUPPORTED_ACTION, 'closed');
    }
    if (input.consentOk === false) return result('idle', BEHAVIOR_REASONS.CONSENT_REQUIRED, 'closed');
    if (input.policyDecision !== 'require_confirmation') {
      return result('idle', BEHAVIOR_REASONS.POLICY_DENIED, 'closed');
    }
  }

  // M14：联系控制是 contact 的硬门禁，先于时间/日预算/最小间隔；暂停/减少不消耗预算。
  if (purpose === 'contact' && input.contactControlBlocked) {
    return result(
      'idle',
      input.contactControlBlocked === 'CONTACT_PAUSED'
        ? BEHAVIOR_REASONS.CONTACT_PAUSED
        : BEHAVIOR_REASONS.TOPIC_REDUCED,
      'closed',
    );
  }

  const isQuiet = isQuietHours(now, input.quietHours);
  if ((purpose === 'contact' || purpose === 'read') && isQuiet) {
    const end = nextQuietEnd(now, input.quietHours.timezone, input.quietHours.start, input.quietHours.end);
    return deferResult(BEHAVIOR_REASONS.QUIET_HOURS, now, expiresAt, end);
  }
  if (purpose === 'contact') {
    if ((input.contactDayCount ?? 0) >= (input.contactDailyLimit ?? 0)) {
      const next = localDayRangeUtc(now, input.quietHours.timezone).end;
      return deferResult(BEHAVIOR_REASONS.DAILY_LIMIT, now, expiresAt, next);
    }
    const minMs = Math.max(0, input.minIntervalMinutes ?? 0) * 60_000;
    if (minMs > 0 && input.lastContactAt && now.getTime() - input.lastContactAt.getTime() < minMs) {
      const next = new Date(input.lastContactAt.getTime() + minMs);
      return deferResult(BEHAVIOR_REASONS.MIN_INTERVAL, now, expiresAt, next);
    }
  }
  if (purpose === 'read') {
    if ((input.readDayCount ?? 0) >= (input.readDailyLimit ?? 0)) {
      const next = localDayRangeUtc(now, input.quietHours.timezone).end;
      return deferResult(BEHAVIOR_REASONS.DAILY_LIMIT, now, expiresAt, next);
    }
  }

  if (purpose === 'contact') return result('contact', BEHAVIOR_REASONS.CONTACT_SENT, 'dispatched');
  if (purpose === 'read') return result('read', BEHAVIOR_REASONS.READ_EXECUTED, 'dispatched');
  return result('propose', BEHAVIOR_REASONS.PROPOSAL_CREATED, 'awaiting_user');
}

export function budgetUnitsExceeded(used: number, reserved: number, units: number, limit: number): boolean {
  return used + reserved + units > limit;
}

export function localDateKeyFor(now: Date, timezone: string): string {
  return localDateKey(now, isValidTimeZone(timezone) ? timezone : 'UTC');
}
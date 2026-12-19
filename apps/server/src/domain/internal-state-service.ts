/**
 * M9：持续内部状态（bounded internal state）
 *
 * 只保存可失效引用、计数、短期表达情绪与下一次复审时间：
 * - 不存人格/关系/记忆/知识/消息正文；
 * - 每次 reconcile 都从权威行重算 focus / open questions / counts；
 * - recent refs 与 expressive mood 写入前先验证权威来源；
 * - 读取时校验不修改数据库，在有效视图中剔除失效项；
 * - 事件 consumer 只作为触发信号，不做增量累加或旧状态恢复。
 */
import type pg from 'pg';
import { AppError } from '../lib/errors.js';
import { isUuid, newId } from '../lib/ids.js';
import { logger } from '../lib/logger.js';
import { appendEvent } from '../events/outbox.js';
import { writeAudit } from '../lib/audit.js';
import { now as clockNow } from '../lib/clock.js';
import { withTransaction } from '../db/pool.js';
import type { EventRow } from '../jobs/worker.js';
import {
  knowledgeAllowedScopesForAudience,
  isKnowledgeVisibleForAudience,
  isRecordVisible,
} from '../context/visibility.js';
import type { ContextAudience } from '../context/types.js';
import type { EventEnvelope } from '@pilgrim/contracts';

type Queryable = Pick<pg.PoolClient, 'query'> & { query: pg.PoolClient['query'] };

export type InternalStateVisibility = 'private' | 'group' | 'internal';
export type InternalStateRefKind = 'goal' | 'message' | 'observation' | 'knowledge' | 'action';
export type InternalStateQuestionKind = 'goal' | 'knowledge';
export type InternalStateRecentKind = 'message' | 'observation' | 'action';

export interface InternalStateScope {
  tenantId: string;
  agentId: string;
  userId: string;
  visibilityScope: InternalStateVisibility;
  groupId?: string | null;
}

export interface InternalStateRef {
  ref: string;
  kind: InternalStateRefKind;
}

export interface InternalStateQuestionRef extends InternalStateRef {
  kind: InternalStateQuestionKind;
  questionKey: string;
  priority: number;
  dueAt: string;
  sourceEventId?: string;
}

export interface InternalStateRecentExperienceRef extends InternalStateRef {
  kind: InternalStateRecentKind;
  occurredAt?: string;
  sourceEventId?: string;
}

export interface InternalStateFocusRef extends InternalStateRef {
  kind: InternalStateQuestionKind;
  updatedAt?: string;
}

export interface InternalStateMood {
  label: string;
  intensity: number;
  expiresAt: string;
  sourceEventId: string;
}

export interface InternalStateView {
  id: string;
  tenantId: string;
  agentId: string;
  userId: string;
  visibilityScope: InternalStateVisibility;
  groupId: string | null;
  currentFocusRef: InternalStateFocusRef | null;
  openQuestionRefs: InternalStateQuestionRef[];
  recentExperienceRefs: InternalStateRecentExperienceRef[];
  activityLevel: number;
  cognitiveLoad: number;
  expressiveMood: InternalStateMood | null;
  nextReviewAt: string | null;
  version: number;
  lastEventId: string | null;
  updatedAt: string;
}

export interface InternalStateTriggerEvent {
  id: string;
  type: string;
  tenantId: string;
  agentId: string | null;
  userId: string | null;
  aggregateId: string | null;
  payload: Record<string, unknown>;
  correlationId: string | null;
}

export interface ReconcileInput {
  now: Date;
  triggerEvent?: InternalStateTriggerEvent;
  recentHint?: InternalStateRecentExperienceRef | null;
  moodHint?: InternalStateMood | null;
  reason: string;
}

export interface ReconcileResult {
  state: InternalStateView | null;
  changed: boolean;
  emittedEventId?: string;
  skipped?: string;
}

export const INTERNAL_STATE_VISIBILITIES: readonly InternalStateVisibility[] = ['private', 'group', 'internal'];
export const INTERNAL_STATE_REF_KINDS: readonly InternalStateRefKind[] = [
  'goal',
  'message',
  'observation',
  'knowledge',
  'action',
];
export const INTERNAL_STATE_MIN_ACTIVITY_LEVEL = 0.05;
export const INTERNAL_STATE_RECENT_LIMIT = 12;
export const INTERNAL_STATE_OPEN_QUESTION_LIMIT = 20;
export const INTERNAL_STATE_MOOD_LABELS = ['concerned'] as const;
export const INTERNAL_STATE_REVIEW_JOB = 'internal_state.review';

/** M9 supported trigger event types（events.event_type 非封闭枚举，常量在此声明）。 */
export const INTERNAL_STATE_EVENT_TYPES = [
  'chat.user_message',
  'channel.message_ingested',
  'observation.created',
  'goal.proposed',
  'goal.activated',
  'goal.paused',
  'goal.blocked',
  'goal.completed',
  'goal.abandoned',
  'goal.expired',
  'goal.cancelled',
  'goal.rejected',
  'action.succeeded',
  'action.failed',
  'knowledge.candidate_created',
  'knowledge.candidate_updated',
  'knowledge.conflicted',
  'knowledge.supported',
  'knowledge.validated',
  'knowledge.revalidated',
  'knowledge.archived',
  'knowledge.retracted',
  'privacy.deletion_requested',
  'privacy.deletion_completed',
  'memory.retracted',
  'knowledge.deletion_completed',
] as const;

export const INTERNAL_STATE_EVENT_TYPE_SET: ReadonlySet<string> = new Set(INTERNAL_STATE_EVENT_TYPES);

// ---------------------------------------------------------------------------
// Pure helpers (exported for unit tests)
// ---------------------------------------------------------------------------

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export function validateInternalStateScope(scope: InternalStateScope): Required<InternalStateScope> {
  if (!scope || typeof scope !== 'object') throw AppError.validation('内部状态 scope 不能为空');
  if (!isUuid(scope.tenantId) || !isUuid(scope.agentId) || !isUuid(scope.userId)) {
    throw AppError.validation('内部状态 scope 缺少有效的租户/伙伴/用户');
  }
  if (!INTERNAL_STATE_VISIBILITIES.includes(scope.visibilityScope)) {
    throw AppError.validation('未知的内部状态可见域');
  }
  if (scope.visibilityScope === 'group') {
    const gid = typeof scope.groupId === 'string' ? scope.groupId.trim() : '';
    if (!gid) throw AppError.validation('群聊内部状态缺少 groupId');
    return { ...scope, groupId: gid };
  }
  if (scope.groupId !== undefined && scope.groupId !== null && String(scope.groupId).trim() !== '') {
    throw AppError.validation('private/internal 内部状态不得带 groupId');
  }
  return { ...scope, groupId: null };
}

export function internalStateAudience(scope: Pick<InternalStateScope, 'visibilityScope' | 'groupId'>): ContextAudience {
  return scope.visibilityScope === 'group'
    ? { scope: 'group', groupId: String(scope.groupId ?? '').trim() }
    : { scope: scope.visibilityScope };
}

export function parseInternalStateRef(input: unknown): InternalStateRef | null {
  let raw: unknown = input;
  if (input && typeof input === 'object' && 'ref' in (input as Record<string, unknown>)) {
    raw = (input as Record<string, unknown>).ref;
  }
  if (typeof raw !== 'string') return null;
  const m = /^(goal|message|observation|knowledge|action):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(raw.trim());
  if (!m) return null;
  const kind = m[1] as InternalStateRefKind;
  const id = m[2]!.toLowerCase();
  if (input && typeof input === 'object' && 'kind' in (input as Record<string, unknown>)) {
    const declared = (input as Record<string, unknown>).kind;
    if (typeof declared === 'string' && declared !== kind) return null;
  }
  return { ref: `${kind}:${id}`, kind };
}

export function refKindAllowedForVisibility(kind: InternalStateRefKind, visibility: InternalStateVisibility): boolean {
  if (!INTERNAL_STATE_REF_KINDS.includes(kind)) return false;
  if (kind === 'goal' || kind === 'action') return visibility === 'private' || visibility === 'internal';
  return true;
}

/**
 * 消息/观察可见域映射到内部状态 scope：
 * private→private；group/public→group（需 group_id）；internal→internal；shared/未知→null（跳过并记日志）。
 */
export function mapRecordVisibilityToStateScope(
  visibilityScope: string | null | undefined,
  groupId: string | null | undefined,
): { visibilityScope: InternalStateVisibility; groupId: string | null } | null {
  const v = String(visibilityScope ?? '').trim();
  if (v === 'private') return { visibilityScope: 'private', groupId: null };
  if (v === 'group' || v === 'public') {
    const gid = typeof groupId === 'string' ? groupId.trim() : '';
    if (!gid) return null;
    return { visibilityScope: 'group', groupId: gid };
  }
  if (v === 'internal') return { visibilityScope: 'internal', groupId: null };
  return null;
}

export interface InternalStateRecordRow {
  id?: string;
  tenantId?: string;
  agentId?: string;
  userId?: string | null;
  ownerUserId?: string | null;
  visibilityScope?: string | null;
  groupId?: string | null;
  deletedAt?: string | Date | null;
  epistemicStatus?: string | null;
  state?: string | null;
  createdAt?: string | Date | null;
  updatedAt?: string | Date | null;
  observedAt?: string | Date | null;
  priority?: number | null;
  dueAt?: string | Date | null;
  validUntil?: string | Date | null;
}

/** 与 M8.2 的 isRecordVisible / isKnowledgeVisibleForAudience 同一口径。 */
export function isInternalStateRecordVisible(
  kind: InternalStateRefKind,
  record: InternalStateRecordRow,
  scope: InternalStateScope,
): boolean {
  if (!refKindAllowedForVisibility(kind, scope.visibilityScope)) return false;
  if (record.deletedAt) return false;
  if (record.tenantId && record.tenantId !== scope.tenantId) return false;
  if (record.agentId && record.agentId !== scope.agentId) return false;
  const audience = internalStateAudience(scope);
  if (kind === 'message' || kind === 'observation') {
    if (record.userId && record.userId !== scope.userId) return false;
    return isRecordVisible(
      {
        tenantId: record.tenantId,
        userId: record.userId,
        ownerUserId: record.ownerUserId,
        visibilityScope: record.visibilityScope,
        groupId: record.groupId,
      },
      audience,
      { tenantId: scope.tenantId, userId: scope.userId },
    );
  }
  if (kind === 'knowledge') {
    return isKnowledgeVisibleForAudience(
      {
        tenantId: record.tenantId ?? scope.tenantId,
        agentId: record.agentId ?? scope.agentId,
        ownerUserId: record.ownerUserId ?? null,
        visibilityScope: String(record.visibilityScope ?? 'user'),
      },
      { tenantId: scope.tenantId, agentId: scope.agentId, userId: scope.userId, audience },
    );
  }
  if (kind === 'goal' || kind === 'action') {
    if (scope.visibilityScope === 'group') return false;
    return record.userId === scope.userId;
  }
  return false;
}

export interface InternalStateCapacityInput {
  pendingJobs: number;
  activeGoals: number;
  openQuestions: number;
}

/** 2.5 容量公式（有界：activity 0.05..1，cognitive 0..1）。 */
export function computeInternalStateCapacity(input: InternalStateCapacityInput): {
  activityLevel: number;
  cognitiveLoad: number;
} {
  const pending = Math.max(0, Number.isFinite(input.pendingJobs) ? input.pendingJobs : 0);
  const goals = Math.max(0, Number.isFinite(input.activeGoals) ? input.activeGoals : 0);
  const questions = Math.max(0, Number.isFinite(input.openQuestions) ? input.openQuestions : 0);
  const activityLevel = clamp(1 - Math.min(1, pending / 100), INTERNAL_STATE_MIN_ACTIVITY_LEVEL, 1);
  const cognitiveLoad = clamp(
    0.5 * Math.min(1, pending / 100) + 0.3 * Math.min(1, goals / 10) + 0.2 * Math.min(1, questions / 20),
    0,
    1,
  );
  return { activityLevel, cognitiveLoad };
}

export interface OpenQuestionGoalCandidate {
  id: string;
  state?: string | null;
  priority?: number | null;
  dueAt?: string | Date | null;
  deletedAt?: string | Date | null;
}

export interface OpenQuestionKnowledgeCandidate {
  id: string;
  epistemicStatus?: string | null;
  validUntil?: string | Date | null;
  deletedAt?: string | Date | null;
}

function toDate(value: string | Date | null | undefined): Date | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * 2.5 开放问题重算（纯函数）：只从权威 blocked goal 与可见 candidate/conflicted knowledge 生成；
 * dedupe questionKey、排除明确过期 dueAt、priority 降序 / dueAt 升序 / key 升序、上限 20。
 */
export function selectOpenQuestionRefs(input: {
  now: Date;
  goals: OpenQuestionGoalCandidate[];
  knowledge: OpenQuestionKnowledgeCandidate[];
  existing?: InternalStateQuestionRef[];
  triggerEventId?: string | null;
}): InternalStateQuestionRef[] {
  const now = input.now;
  const nowMs = now.getTime();
  const existingByKey = new Map<string, InternalStateQuestionRef>();
  for (const q of input.existing ?? []) {
    if (q && typeof q.questionKey === 'string') existingByKey.set(q.questionKey, q);
  }
  const triggerId = input.triggerEventId && isUuid(input.triggerEventId) ? input.triggerEventId : undefined;
  const byKey = new Map<string, InternalStateQuestionRef>();

  for (const g of input.goals) {
    if (!isUuid(g.id) || g.deletedAt) continue;
    if ((g.state ?? 'blocked') !== 'blocked') continue;
    const explicit = toDate(g.dueAt);
    if (explicit && explicit.getTime() <= nowMs) continue; // 明确过期不生成 question
    const due = explicit ?? new Date(nowMs + 24 * 3600 * 1000);
    const key = `goal:${g.id}`;
    const existing = existingByKey.get(key);
    const priority = clamp(Math.round(Number.isFinite(Number(g.priority)) ? Number(g.priority) : 0), 0, 100);
    const item: InternalStateQuestionRef = {
      ref: key,
      kind: 'goal',
      questionKey: key,
      priority,
      dueAt: due.toISOString(),
      ...(existing?.sourceEventId ? { sourceEventId: existing.sourceEventId } : triggerId ? { sourceEventId: triggerId } : {}),
    };
    const prev = byKey.get(key);
    if (!prev || compareQuestionRefs(item, prev) < 0) byKey.set(key, item);
  }

  for (const k of input.knowledge) {
    if (!isUuid(k.id) || k.deletedAt) continue;
    const status = k.epistemicStatus ?? 'candidate';
    if (status !== 'candidate' && status !== 'conflicted') continue;
    const explicit = toDate(k.validUntil);
    if (explicit && explicit.getTime() <= nowMs) continue;
    const due = explicit ?? new Date(nowMs + 24 * 3600 * 1000);
    const key = `knowledge:${k.id}`;
    const existing = existingByKey.get(key);
    const item: InternalStateQuestionRef = {
      ref: key,
      kind: 'knowledge',
      questionKey: key,
      priority: 50,
      dueAt: due.toISOString(),
      ...(existing?.sourceEventId ? { sourceEventId: existing.sourceEventId } : triggerId ? { sourceEventId: triggerId } : {}),
    };
    const prev = byKey.get(key);
    if (!prev || compareQuestionRefs(item, prev) < 0) byKey.set(key, item);
  }

  return [...byKey.values()].sort(compareQuestionRefs).slice(0, INTERNAL_STATE_OPEN_QUESTION_LIMIT);
}

export function compareQuestionRefs(a: InternalStateQuestionRef, b: InternalStateQuestionRef): number {
  if (b.priority !== a.priority) return b.priority - a.priority;
  const da = Date.parse(a.dueAt);
  const db = Date.parse(b.dueAt);
  if (da !== db) return da - db;
  return a.questionKey.localeCompare(b.questionKey);
}

export function selectCurrentFocusRef(input: {
  previousFocus: InternalStateFocusRef | null;
  focusableGoals: Array<{ id: string; state?: string | null; updatedAt?: string | Date | null; deletedAt?: string | Date | null }>;
  openQuestionRefs: InternalStateQuestionRef[];
  now: Date;
}): InternalStateFocusRef | null {
  const now = input.now;
  const validGoals = input.focusableGoals.filter(
    (g) =>
      isUuid(g.id) &&
      !g.deletedAt &&
      (g.state === 'active' || g.state === 'paused' || g.state === 'blocked'),
  );
  const prev = input.previousFocus;
  if (prev && (prev.kind === 'goal' || prev.kind === 'knowledge')) {
    if (prev.kind === 'goal') {
      const goalId = prev.ref.slice('goal:'.length);
      if (validGoals.some((g) => g.id === goalId)) {
        return { ...prev, ...(prev.updatedAt ? { updatedAt: prev.updatedAt } : {}) };
      }
    } else if (input.openQuestionRefs.some((q) => q.ref === prev.ref)) {
      return { ...prev, ...(prev.updatedAt ? { updatedAt: prev.updatedAt } : {}) };
    }
  }
  if (validGoals.length > 0) {
    const sorted = [...validGoals].sort((a, b) => {
      const ta = toDate(a.updatedAt)?.getTime() ?? 0;
      const tb = toDate(b.updatedAt)?.getTime() ?? 0;
      if (tb !== ta) return tb - ta;
      return b.id.localeCompare(a.id);
    });
    const g = sorted[0]!;
    return { ref: `goal:${g.id}`, kind: 'goal', updatedAt: now.toISOString() };
  }
  const q = input.openQuestionRefs[0];
  if (q) {
    return { ref: q.ref, kind: q.kind, updatedAt: now.toISOString() };
  }
  return null;
}

export function mergeRecentExperienceRefs(
  previous: InternalStateRecentExperienceRef[],
  hint: InternalStateRecentExperienceRef | null | undefined,
  limit = INTERNAL_STATE_RECENT_LIMIT,
): InternalStateRecentExperienceRef[] {
  const byRef = new Map<string, InternalStateRecentExperienceRef>();
  const put = (raw: unknown, allowKinds: readonly InternalStateRecentKind[]) => {
    const parsed = parseInternalStateRef(raw);
    if (!parsed || !allowKinds.includes(parsed.kind as InternalStateRecentKind)) return;
    if (!raw || typeof raw !== 'object') return;
    const r = raw as Partial<InternalStateRecentExperienceRef>;
    const occurred = typeof r.occurredAt === 'string' && !Number.isNaN(Date.parse(r.occurredAt))
      ? new Date(r.occurredAt).toISOString()
      : undefined;
    const sourceEventId = typeof r.sourceEventId === 'string' && isUuid(r.sourceEventId) ? r.sourceEventId : undefined;
    const item: InternalStateRecentExperienceRef = {
      ref: parsed.ref,
      kind: parsed.kind as InternalStateRecentKind,
      ...(occurred ? { occurredAt: occurred } : {}),
      ...(sourceEventId ? { sourceEventId } : {}),
    };
    const old = byRef.get(item.ref);
    if (!old) {
      byRef.set(item.ref, item);
      return;
    }
    const oldMs = old.occurredAt ? Date.parse(old.occurredAt) : -1;
    const newMs = item.occurredAt ? Date.parse(item.occurredAt) : -1;
    byRef.set(item.ref, newMs >= oldMs ? { ...old, ...item } : { ...item, ...old });
  };
  const recentKinds: readonly InternalStateRecentKind[] = ['message', 'observation', 'action'];
  const sortedPrev = Array.isArray(previous) ? previous : [];
  for (const r of sortedPrev) put(r, recentKinds);
  if (hint) put(hint, recentKinds);
  const sorted = [...byRef.values()].sort((a, b) => {
    const ta = a.occurredAt ? Date.parse(a.occurredAt) : -Infinity;
    const tb = b.occurredAt ? Date.parse(b.occurredAt) : -Infinity;
    if (tb !== ta) return tb - ta;
    return a.ref.localeCompare(b.ref);
  });
  return sorted.slice(0, Math.max(0, limit));
}

export function validateInternalStateMood(
  raw: unknown,
  now: Date,
  knownEventIds?: Set<string> | ((id: string) => boolean),
): InternalStateMood | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  if (typeof m.label !== 'string') return null;
  const label = m.label.trim();
  if (!label || label.length > 32 || !(INTERNAL_STATE_MOOD_LABELS as readonly string[]).includes(label)) return null;
  const intensity = Number(m.intensity);
  if (!Number.isFinite(intensity) || intensity < 0 || intensity > 1) return null;
  if (typeof m.sourceEventId !== 'string' || !isUuid(m.sourceEventId)) return null;
  if (typeof m.expiresAt !== 'string') return null;
  const expires = new Date(m.expiresAt);
  if (Number.isNaN(expires.getTime()) || expires.getTime() <= now.getTime()) return null;
  if (knownEventIds) {
    const exists = knownEventIds instanceof Set ? knownEventIds.has(m.sourceEventId) : knownEventIds(m.sourceEventId);
    if (!exists) return null;
  }
  return {
    label,
    intensity,
    expiresAt: expires.toISOString(),
    sourceEventId: m.sourceEventId,
  };
}

export function computeNextReviewAt(
  openQuestions: InternalStateQuestionRef[],
  mood: InternalStateMood | null,
  now: Date,
): string | null {
  const nowMs = now.getTime();
  let earliest: number | null = null;
  for (const q of openQuestions) {
    const t = Date.parse(q.dueAt);
    if (Number.isNaN(t) || t <= nowMs) continue;
    if (earliest === null || t < earliest) earliest = t;
  }
  if (mood) {
    const t = Date.parse(mood.expiresAt);
    if (!Number.isNaN(t) && t > nowMs) {
      if (earliest === null || t < earliest) earliest = t;
    }
  }
  return earliest === null ? null : new Date(earliest).toISOString();
}

// ---------------------------------------------------------------------------
// Event normalization
// ---------------------------------------------------------------------------

export function normalizeTriggerEvent(
  raw: EventRow | Partial<EventEnvelope> | InternalStateTriggerEvent,
): InternalStateTriggerEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = String(r.id ?? r.event_id ?? r.eventId ?? '');
  const type = String(r.type ?? r.event_type ?? r.eventType ?? '');
  const tenantId = String(r.tenantId ?? r.tenant_id ?? '');
  if (!isUuid(id) || !type || !isUuid(tenantId)) return null;
  const agentIdRaw = r.agentId ?? r.agent_id ?? null;
  const userIdRaw = r.userId ?? r.user_id ?? null;
  const aggregateIdRaw = r.aggregateId ?? r.aggregate_id ?? null;
  const correlationRaw = r.correlationId ?? r.correlation_id ?? null;
  const payloadRaw = r.payload;
  return {
    id: id.toLowerCase(),
    type,
    tenantId,
    agentId: typeof agentIdRaw === 'string' && isUuid(agentIdRaw) ? agentIdRaw : null,
    userId: typeof userIdRaw === 'string' && isUuid(userIdRaw) ? userIdRaw : null,
    aggregateId: typeof aggregateIdRaw === 'string' && isUuid(aggregateIdRaw) ? aggregateIdRaw : null,
    payload:
      payloadRaw && typeof payloadRaw === 'object' && !Array.isArray(payloadRaw)
        ? (payloadRaw as Record<string, unknown>)
        : {},
    correlationId: typeof correlationRaw === 'string' && isUuid(correlationRaw) ? correlationRaw : null,
  };
}

// ---------------------------------------------------------------------------
// DB rows / normalization
// ---------------------------------------------------------------------------

interface InternalStateRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  user_id: string;
  visibility_scope: string;
  group_id: string | null;
  current_focus_ref: unknown;
  open_question_refs: unknown;
  recent_experience_refs: unknown;
  activity_level: number | string;
  cognitive_load: number | string;
  expressive_mood: unknown;
  next_review_at: Date | string | null;
  version: number;
  last_event_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

const INTERNAL_STATE_COLUMNS = `id, tenant_id, agent_id, user_id, visibility_scope, group_id,
  current_focus_ref, open_question_refs, recent_experience_refs, activity_level, cognitive_load,
  expressive_mood, next_review_at, version, last_event_id, created_at, updated_at`;

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function normalizeStoredFocus(raw: unknown): InternalStateFocusRef | null {
  const parsed = parseInternalStateRef(raw);
  if (!parsed || (parsed.kind !== 'goal' && parsed.kind !== 'knowledge')) return null;
  const r = raw as Record<string, unknown>;
  const updatedAt = typeof r.updatedAt === 'string' && !Number.isNaN(Date.parse(r.updatedAt))
    ? new Date(r.updatedAt).toISOString()
    : undefined;
  return { ref: parsed.ref, kind: parsed.kind, ...(updatedAt ? { updatedAt } : {}) };
}

function normalizeStoredQuestions(raw: unknown): InternalStateQuestionRef[] {
  if (!Array.isArray(raw)) return [];
  const out: InternalStateQuestionRef[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const parsed = parseInternalStateRef(item);
    if (!parsed || (parsed.kind !== 'goal' && parsed.kind !== 'knowledge')) continue;
    const r = item as Record<string, unknown>;
    const questionKey = typeof r.questionKey === 'string' && r.questionKey ? r.questionKey : parsed.ref;
    if (seen.has(questionKey) || questionKey !== parsed.ref) continue;
    const dueAt = iso(r.dueAt as string | Date | null);
    if (!dueAt) continue;
    const priorityRaw = Number(r.priority);
    const priority = clamp(Number.isFinite(priorityRaw) ? priorityRaw : 0, 0, 100);
    const sourceEventId = typeof r.sourceEventId === 'string' && isUuid(r.sourceEventId) ? r.sourceEventId : undefined;
    seen.add(questionKey);
    out.push({
      ref: parsed.ref,
      kind: parsed.kind,
      questionKey,
      priority,
      dueAt,
      ...(sourceEventId ? { sourceEventId } : {}),
    });
  }
  return out.sort(compareQuestionRefs).slice(0, INTERNAL_STATE_OPEN_QUESTION_LIMIT);
}

function normalizeStoredRecent(raw: unknown): InternalStateRecentExperienceRef[] {
  if (!Array.isArray(raw)) return [];
  const out: InternalStateRecentExperienceRef[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const parsed = parseInternalStateRef(item);
    if (!parsed || !['message', 'observation', 'action'].includes(parsed.kind)) continue;
    const r = item as Record<string, unknown>;
    const occurredAt = typeof r.occurredAt === 'string' && !Number.isNaN(Date.parse(r.occurredAt))
      ? new Date(r.occurredAt).toISOString()
      : undefined;
    const sourceEventId = typeof r.sourceEventId === 'string' && isUuid(r.sourceEventId) ? r.sourceEventId : undefined;
    out.push({
      ref: parsed.ref,
      kind: parsed.kind as InternalStateRecentKind,
      ...(occurredAt ? { occurredAt } : {}),
      ...(sourceEventId ? { sourceEventId } : {}),
    });
  }
  return mergeRecentExperienceRefs(out, null);
}

function rowToView(row: InternalStateRow): InternalStateView {
  const focus = normalizeStoredFocus(row.current_focus_ref);
  const questions = normalizeStoredQuestions(row.open_question_refs);
  const recent = normalizeStoredRecent(row.recent_experience_refs);
  const mood = validateInternalStateMood(row.expressive_mood, new Date(0));
  return {
    id: row.id,
    tenantId: row.tenant_id,
    agentId: row.agent_id,
    userId: row.user_id,
    visibilityScope: row.visibility_scope as InternalStateVisibility,
    groupId: row.group_id,
    currentFocusRef: focus,
    openQuestionRefs: questions,
    recentExperienceRefs: recent,
    activityLevel: Number(row.activity_level),
    cognitiveLoad: Number(row.cognitive_load),
    expressiveMood: mood,
    nextReviewAt: iso(row.next_review_at),
    version: Number(row.version),
    lastEventId: row.last_event_id,
    updatedAt: iso(row.updated_at) ?? new Date(0).toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Authoritative ref loading & runtime validation
// ---------------------------------------------------------------------------

interface LoadedGoal {
  id: string;
  userId: string | null;
  state: string;
  priority: number;
  dueAt: Date | null;
  updatedAt: Date | null;
}

interface LoadedMessage {
  id: string;
  userId: string | null;
  ownerUserId: string | null;
  visibilityScope: string;
  groupId: string | null;
  createdAt: Date | null;
}

interface LoadedObservation {
  id: string;
  userId: string | null;
  ownerUserId: string | null;
  visibilityScope: string;
  groupId: string | null;
  occurredAt: Date | null;
}

interface LoadedKnowledge {
  id: string;
  userId: string | null;
  ownerUserId: string | null;
  visibilityScope: string;
  epistemicStatus: string;
  validUntil: Date | null;
}

interface LoadedAction {
  id: string;
  userId: string | null;
  updatedAt: Date | null;
}

interface LoadedRefRecords {
  goals: Map<string, LoadedGoal>;
  messages: Map<string, LoadedMessage>;
  observations: Map<string, LoadedObservation>;
  knowledge: Map<string, LoadedKnowledge>;
  actions: Map<string, LoadedAction>;
}

function emptyLoaded(): LoadedRefRecords {
  return {
    goals: new Map(),
    messages: new Map(),
    observations: new Map(),
    knowledge: new Map(),
    actions: new Map(),
  };
}

function idsByKind(refs: InternalStateRef[]): Record<InternalStateRefKind, string[]> {
  const out: Record<InternalStateRefKind, string[]> = {
    goal: [],
    message: [],
    observation: [],
    knowledge: [],
    action: [],
  };
  for (const r of refs) {
    const id = r.ref.slice(r.kind.length + 1);
    if (!out[r.kind].includes(id)) out[r.kind].push(id);
  }
  return out;
}

async function loadRefRecords(
  db: Queryable,
  scope: Required<InternalStateScope>,
  refs: InternalStateRef[],
): Promise<LoadedRefRecords> {
  const ids = idsByKind(refs);
  const loaded = emptyLoaded();
  if (ids.goal.length > 0) {
    const res = await db.query<{
      id: string;
      user_id: string | null;
      state: string;
      priority: number;
      due_at: Date | null;
      updated_at: Date | null;
    }>(
      `SELECT id, user_id, state, priority, due_at, updated_at
       FROM goals
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND id = ANY($4::uuid[]) AND deleted_at IS NULL`,
      [scope.tenantId, scope.agentId, scope.userId, ids.goal],
    );
    for (const r of res.rows) {
      loaded.goals.set(r.id, {
        id: r.id,
        userId: r.user_id,
        state: r.state,
        priority: Number(r.priority ?? 0),
        dueAt: toDate(r.due_at),
        updatedAt: toDate(r.updated_at),
      });
    }
  }
  if (ids.message.length > 0) {
    const res = await db.query<{
      id: string;
      user_id: string | null;
      owner_user_id: string | null;
      visibility_scope: string;
      group_id: string | null;
      created_at: Date | null;
    }>(
      `SELECT m.id, c.user_id, m.owner_user_id, m.visibility_scope, m.group_id, m.created_at
       FROM messages m
       JOIN conversations c ON c.id=m.conversation_id AND c.tenant_id=m.tenant_id
       WHERE m.tenant_id=$1 AND c.agent_id=$2 AND c.user_id=$3
         AND m.id = ANY($4::uuid[]) AND m.deleted_at IS NULL AND c.deleted_at IS NULL`,
      [scope.tenantId, scope.agentId, scope.userId, ids.message],
    );
    for (const r of res.rows) {
      loaded.messages.set(r.id, {
        id: r.id,
        userId: r.user_id,
        ownerUserId: r.owner_user_id,
        visibilityScope: r.visibility_scope,
        groupId: r.group_id,
        createdAt: toDate(r.created_at),
      });
    }
  }
  if (ids.observation.length > 0) {
    const res = await db.query<{
      id: string;
      user_id: string | null;
      owner_user_id: string | null;
      visibility_scope: string;
      group_id: string | null;
      observed_at: Date | null;
    }>(
      `SELECT id, user_id, owner_user_id, visibility_scope, group_id, observed_at
       FROM observations
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND id = ANY($4::uuid[]) AND deleted_at IS NULL`,
      [scope.tenantId, scope.agentId, scope.userId, ids.observation],
    );
    for (const r of res.rows) {
      loaded.observations.set(r.id, {
        id: r.id,
        userId: r.user_id,
        ownerUserId: r.owner_user_id,
        visibilityScope: r.visibility_scope,
        groupId: r.group_id,
        occurredAt: toDate(r.observed_at),
      });
    }
  }
  if (ids.knowledge.length > 0) {
    const res = await db.query<{
      id: string;
      user_id: string | null;
      owner_user_id: string | null;
      visibility_scope: string;
      epistemic_status: string;
      valid_until: Date | null;
    }>(
      `SELECT id, user_id, owner_user_id, visibility_scope, epistemic_status, valid_until
       FROM knowledge_items
       WHERE tenant_id=$1 AND agent_id=$2 AND id = ANY($3::uuid[])
         AND deleted_at IS NULL AND epistemic_status NOT IN ('retracted','superseded','archived')`,
      [scope.tenantId, scope.agentId, ids.knowledge],
    );
    for (const r of res.rows) {
      loaded.knowledge.set(r.id, {
        id: r.id,
        userId: r.user_id,
        ownerUserId: r.owner_user_id,
        visibilityScope: r.visibility_scope,
        epistemicStatus: r.epistemic_status,
        validUntil: toDate(r.valid_until),
      });
    }
  }
  if (ids.action.length > 0 && scope.visibilityScope !== 'group') {
    const res = await db.query<{ id: string; user_id: string | null; updated_at: Date | null }>(
      `SELECT id, user_id, updated_at
       FROM action_requests
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND id = ANY($4::uuid[])`,
      [scope.tenantId, scope.agentId, scope.userId, ids.action],
    );
    for (const r of res.rows) {
      loaded.actions.set(r.id, { id: r.id, userId: r.user_id, updatedAt: toDate(r.updated_at) });
    }
  }
  return loaded;
}

function goalRecord(g: LoadedGoal): InternalStateRecordRow {
  return { id: g.id, userId: g.userId, state: g.state, updatedAt: g.updatedAt };
}
function messageRecord(m: LoadedMessage): InternalStateRecordRow {
  return {
    id: m.id,
    userId: m.userId,
    ownerUserId: m.ownerUserId,
    visibilityScope: m.visibilityScope,
    groupId: m.groupId,
    createdAt: m.createdAt,
  };
}
function observationRecord(o: LoadedObservation): InternalStateRecordRow {
  return {
    id: o.id,
    userId: o.userId,
    ownerUserId: o.ownerUserId,
    visibilityScope: o.visibilityScope,
    groupId: o.groupId,
    observedAt: o.occurredAt,
  };
}
function knowledgeRecord(k: LoadedKnowledge): InternalStateRecordRow {
  return {
    id: k.id,
    userId: k.userId,
    ownerUserId: k.ownerUserId,
    visibilityScope: k.visibilityScope,
    epistemicStatus: k.epistemicStatus,
    validUntil: k.validUntil,
  };
}

function refPastDue(dueAt: Date | null, now: Date): boolean {
  return !!dueAt && dueAt.getTime() <= now.getTime();
}

function validateRecentRefFromLoaded(
  scope: Required<InternalStateScope>,
  ref: InternalStateRecentExperienceRef,
  loaded: LoadedRefRecords,
): InternalStateRecentExperienceRef | null {
  const parsed = parseInternalStateRef(ref);
  if (!parsed || !refKindAllowedForVisibility(parsed.kind, scope.visibilityScope)) return null;
  if (parsed.kind === 'message') {
    const m = loaded.messages.get(parsed.ref.slice('message:'.length));
    if (!m || !isInternalStateRecordVisible('message', messageRecord(m), scope)) return null;
    return {
      ...ref,
      ref: parsed.ref,
      kind: 'message',
      ...(m.createdAt ? { occurredAt: m.createdAt.toISOString() } : ref.occurredAt ? { occurredAt: ref.occurredAt } : {}),
    };
  }
  if (parsed.kind === 'observation') {
    const o = loaded.observations.get(parsed.ref.slice('observation:'.length));
    if (!o || !isInternalStateRecordVisible('observation', observationRecord(o), scope)) return null;
    return {
      ...ref,
      ref: parsed.ref,
      kind: 'observation',
      ...(o.occurredAt ? { occurredAt: o.occurredAt.toISOString() } : ref.occurredAt ? { occurredAt: ref.occurredAt } : {}),
    };
  }
  if (parsed.kind === 'action') {
    const a = loaded.actions.get(parsed.ref.slice('action:'.length));
    if (!a || scope.visibilityScope === 'group') return null;
    return {
      ...ref,
      ref: parsed.ref,
      kind: 'action',
      ...(a.updatedAt ? { occurredAt: a.updatedAt.toISOString() } : ref.occurredAt ? { occurredAt: ref.occurredAt } : {}),
    };
  }
  return null;
}

function validateQuestionRefFromLoaded(
  scope: Required<InternalStateScope>,
  q: InternalStateQuestionRef,
  loaded: LoadedRefRecords,
): InternalStateQuestionRef | null {
  const parsed = parseInternalStateRef(q);
  if (!parsed || (parsed.kind !== 'goal' && parsed.kind !== 'knowledge')) return null;
  if (!refKindAllowedForVisibility(parsed.kind, scope.visibilityScope)) return null;
  if (parsed.kind === 'goal') {
    const g = loaded.goals.get(parsed.ref.slice('goal:'.length));
    if (!g || !isInternalStateRecordVisible('goal', goalRecord(g), scope)) return null;
    if (g.state !== 'blocked') return null;
    return { ...q, ref: parsed.ref, kind: 'goal', questionKey: parsed.ref };
  }
  const k = loaded.knowledge.get(parsed.ref.slice('knowledge:'.length));
  if (!k || !isInternalStateRecordVisible('knowledge', knowledgeRecord(k), scope)) return null;
  if (k.epistemicStatus !== 'candidate' && k.epistemicStatus !== 'conflicted') return null;
  return { ...q, ref: parsed.ref, kind: 'knowledge', questionKey: parsed.ref };
}

async function loadExistingEventIds(
  db: Queryable,
  tenantId: string,
  ids: string[],
): Promise<Set<string>> {
  const unique = [...new Set(ids.filter((id) => isUuid(id)))];
  if (unique.length === 0) return new Set();
  const res = await db.query<{ event_id: string }>(
    `SELECT event_id FROM events WHERE tenant_id=$1 AND event_id = ANY($2::uuid[])`,
    [tenantId, unique],
  );
  return new Set(res.rows.map((r) => r.event_id));
}

interface EffectiveStateData {
  currentFocusRef: InternalStateFocusRef | null;
  openQuestionRefs: InternalStateQuestionRef[];
  recentExperienceRefs: InternalStateRecentExperienceRef[];
  activityLevel: number;
  cognitiveLoad: number;
  expressiveMood: InternalStateMood | null;
  nextReviewAt: string | null;
}

async function materializeViewFromRow(
  db: Queryable,
  row: InternalStateRow,
  now: Date,
): Promise<InternalStateView> {
  const scope = validateInternalStateScope({
    tenantId: row.tenant_id,
    agentId: row.agent_id,
    userId: row.user_id,
    visibilityScope: row.visibility_scope as InternalStateVisibility,
    groupId: row.group_id,
  });
  const base = rowToView(row);
  const storedQuestions = base.openQuestionRefs.filter((q) => Date.parse(q.dueAt) > now.getTime());
  const storedRecent = base.recentExperienceRefs;
  const focus = base.currentFocusRef;

  const allRefs: InternalStateRef[] = [...storedQuestions, ...storedRecent, ...(focus ? [focus] : [])];
  const loaded = await loadRefRecords(db, scope, allRefs);

  const openQuestionRefs = storedQuestions
    .map((q) => validateQuestionRefFromLoaded(scope, q, loaded))
    .filter((q): q is InternalStateQuestionRef => !!q)
    .sort(compareQuestionRefs)
    .slice(0, INTERNAL_STATE_OPEN_QUESTION_LIMIT);

  const recentExperienceRefs = mergeRecentExperienceRefs(
    storedRecent
      .map((r) => validateRecentRefFromLoaded(scope, r, loaded))
      .filter((r): r is InternalStateRecentExperienceRef => !!r),
    null,
  );

  let currentFocusRef: InternalStateFocusRef | null = null;
  if (focus) {
    if (focus.kind === 'goal') {
      const g = loaded.goals.get(focus.ref.slice('goal:'.length));
      if (
        g &&
        ['active', 'paused', 'blocked'].includes(g.state) &&
        isInternalStateRecordVisible('goal', goalRecord(g), scope)
      ) {
        currentFocusRef = focus;
      }
    } else if (openQuestionRefs.some((q) => q.ref === focus.ref)) {
      currentFocusRef = focus;
    }
  }

  let expressiveMood: InternalStateMood | null = null;
  if (base.expressiveMood) {
    const eventIds = await loadExistingEventIds(db, scope.tenantId, [base.expressiveMood.sourceEventId]);
    expressiveMood = validateInternalStateMood(base.expressiveMood, now, eventIds);
  }

  const nextReviewAt = computeNextReviewAt(openQuestionRefs, expressiveMood, now);
  return {
    ...base,
    currentFocusRef,
    openQuestionRefs,
    recentExperienceRefs,
    expressiveMood,
    nextReviewAt,
  };
}

/**
 * 读取内部状态（只读校验，不修改数据库；失效引用在视图中剔除）。
 */
export async function getInternalState(
  db: Queryable,
  rawScope: InternalStateScope,
  now: Date = clockNow(),
): Promise<InternalStateView | null> {
  const scope = validateInternalStateScope(rawScope);
  const res = await db.query<InternalStateRow>(
    `SELECT ${INTERNAL_STATE_COLUMNS}
     FROM internal_states
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
       AND visibility_scope=$4 AND COALESCE(group_id,'')=$5`,
    [scope.tenantId, scope.agentId, scope.userId, scope.visibilityScope, scope.groupId ?? ''],
  );
  const row = res.rows[0];
  if (!row) return null;
  return materializeViewFromRow(db, row, now);
}

// ---------------------------------------------------------------------------
// Reconcile
// ---------------------------------------------------------------------------

function diffFields(
  prev: EffectiveStateData | null,
  next: EffectiveStateData,
  options: { isNew: boolean; lastEventChanged: boolean },
): string[] {
  const changed: string[] = [];
  const prevFocus = prev?.currentFocusRef ?? null;
  const prevQuestions = prev?.openQuestionRefs ?? [];
  const prevRecent = prev?.recentExperienceRefs ?? [];
  const prevActivity = prev?.activityLevel ?? 0.2;
  const prevCognitive = prev?.cognitiveLoad ?? 0;
  const prevMood = prev?.expressiveMood ?? null;
  const prevReview = prev?.nextReviewAt ?? null;
  const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  if (!eq(prevFocus, next.currentFocusRef)) changed.push('currentFocusRef');
  if (!eq(prevQuestions, next.openQuestionRefs)) changed.push('openQuestionRefs');
  if (!eq(prevRecent, next.recentExperienceRefs)) changed.push('recentExperienceRefs');
  if (prevActivity !== next.activityLevel) changed.push('activityLevel');
  if (prevCognitive !== next.cognitiveLoad) changed.push('cognitiveLoad');
  if (!eq(prevMood, next.expressiveMood)) changed.push('expressiveMood');
  if (prevReview !== next.nextReviewAt) changed.push('nextReviewAt');
  if (options.lastEventChanged && !changed.includes('lastEventId')) changed.push('lastEventId');
  if (options.isNew && changed.length === 0) changed.push('created');
  return changed;
}

function samePersistentData(prev: EffectiveStateData, next: EffectiveStateData): boolean {
  return (
    JSON.stringify(prev) === JSON.stringify(next)
  );
}

async function reconcileLockedRow(
  client: Queryable,
  scope: Required<InternalStateScope>,
  input: ReconcileInput,
  existingRow: InternalStateRow | null,
): Promise<ReconcileResult> {
  const now = input.now;
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw AppError.validation('内部状态 reconcile 需要有效的 now');
  }
  const trigger = input.triggerEvent ? normalizeTriggerEvent(input.triggerEvent) : undefined;
  if (input.triggerEvent && !trigger) throw AppError.validation('触发事件信封无效');
  const triggerEventId = trigger?.id ?? null;

  // 2.9：last_event_id 仅追踪，不能作为去重手段；events 中已有该触发事件的 internal_state.updated 则无操作。
  if (existingRow && triggerEventId) {
    const processed = await client.query<{ event_id: string }>(
      `SELECT event_id FROM events
       WHERE tenant_id=$1 AND aggregate_type='internal_state' AND aggregate_id=$2
         AND event_type='internal_state.updated' AND payload->>'triggerEventId'=$3
       LIMIT 1`,
      [scope.tenantId, existingRow.id, triggerEventId],
    );
    if (processed.rows[0]) {
      return { state: await materializeViewFromRow(client, existingRow, now), changed: false, skipped: 'duplicate_event' };
    }
  }

  const existingData: EffectiveStateData | null = existingRow
    ? {
        currentFocusRef: normalizeStoredFocus(existingRow.current_focus_ref),
        openQuestionRefs: normalizeStoredQuestions(existingRow.open_question_refs).filter(
          (q) => Date.parse(q.dueAt) > now.getTime(),
        ),
        recentExperienceRefs: normalizeStoredRecent(existingRow.recent_experience_refs),
        activityLevel: Number(existingRow.activity_level),
        cognitiveLoad: Number(existingRow.cognitive_load),
        expressiveMood: (() => {
          const m = validateInternalStateMood(existingRow.expressive_mood, now);
          return m;
        })(),
        nextReviewAt: iso(existingRow.next_review_at),
      }
    : null;

  // 1) open questions：始终从权威行重算（group 状态不读取 user goal）。
  const goalCandidates =
    scope.visibilityScope === 'group'
      ? { rows: [] as Array<{ id: string; priority: number; due_at: Date | null }> }
      : await client.query<{ id: string; priority: number; due_at: Date | null }>(
          `SELECT id, priority, due_at FROM goals
           WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
             AND state='blocked' AND deleted_at IS NULL
           ORDER BY priority DESC, due_at ASC NULLS LAST, id ASC`,
          [scope.tenantId, scope.agentId, scope.userId],
        );
  const allowedKnowledge = knowledgeAllowedScopesForAudience(internalStateAudience(scope));
  const knowledgeCandidates = await client.query<{ id: string; epistemic_status: string; valid_until: Date | null }>(
    `SELECT id, epistemic_status, valid_until FROM knowledge_items
     WHERE tenant_id=$1 AND agent_id=$2 AND deleted_at IS NULL
       AND epistemic_status IN ('candidate','conflicted')
       AND visibility_scope = ANY($3::text[])
       AND (visibility_scope <> 'user' OR owner_user_id=$4)
     ORDER BY valid_until ASC NULLS LAST, id ASC
     LIMIT 100`,
    [scope.tenantId, scope.agentId, allowedKnowledge, scope.userId],
  );
  const openQuestionRefs = selectOpenQuestionRefs({
    now,
    goals: scope.visibilityScope === 'group'
      ? []
      : goalCandidates.rows.map((g) => ({ id: g.id, state: 'blocked', priority: g.priority, dueAt: g.due_at })),
    knowledge: knowledgeCandidates.rows.map((k) => ({
      id: k.id,
      epistemicStatus: k.epistemic_status,
      validUntil: k.valid_until,
    })),
    existing: existingData?.openQuestionRefs ?? [],
    triggerEventId,
  });

  // 2) focus 候选：用户 active/paused/blocked goals（group 不读 goal）。
  const focusableGoals =
    scope.visibilityScope === 'group'
      ? []
      : (
          await client.query<{ id: string; state: string; updated_at: Date }>(
            `SELECT id, state, updated_at FROM goals
             WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
               AND state IN ('active','paused','blocked') AND deleted_at IS NULL
             ORDER BY updated_at DESC, id DESC
             LIMIT 100`,
            [scope.tenantId, scope.agentId, scope.userId],
          )
        ).rows.map((g) => ({ id: g.id, state: g.state, updatedAt: g.updated_at }));
  const currentFocusRef = selectCurrentFocusRef({
    previousFocus: existingData?.currentFocusRef ?? null,
    focusableGoals,
    openQuestionRefs,
    now,
  });

  // 3) recent refs：校验既有引用 + 本次 hint（先查权威行）。
  const existingRecentRefs = existingData?.recentExperienceRefs ?? [];
  const hintParsed = input.recentHint ? parseInternalStateRef(input.recentHint) : null;
  const hintRef: InternalStateRef | null =
    hintParsed && ['message', 'observation', 'action'].includes(hintParsed.kind) ? hintParsed : null;
  const loadedRecent = await loadRefRecords(client, scope, [...existingRecentRefs, ...(hintRef ? [hintRef] : [])]);
  const validExistingRecent = existingRecentRefs
    .map((r) => validateRecentRefFromLoaded(scope, r, loadedRecent))
    .filter((r): r is InternalStateRecentExperienceRef => !!r);
  let validHint: InternalStateRecentExperienceRef | null = null;
  if (input.recentHint && hintRef) {
    const h = input.recentHint;
    validHint = validateRecentRefFromLoaded(
      scope,
      {
        ref: hintRef.ref,
        kind: hintRef.kind as InternalStateRecentKind,
        ...(typeof h.occurredAt === 'string' ? { occurredAt: h.occurredAt } : {}),
        ...(triggerEventId ? { sourceEventId: triggerEventId } : h.sourceEventId ? { sourceEventId: h.sourceEventId } : {}),
      },
      loadedRecent,
    );
  }
  const recentExperienceRefs = mergeRecentExperienceRefs(validExistingRecent, validHint);

  // 4) mood：保留未过期既有 mood；本次 moodHint 必须指向当前触发事件且可读。
  let existingMood = existingData?.expressiveMood ?? null;
  if (existingMood) {
    const eventIds = await loadExistingEventIds(client, scope.tenantId, [existingMood.sourceEventId]);
    existingMood = validateInternalStateMood(existingMood, now, eventIds);
  }
  let expressiveMood = existingMood;
  if (input.moodHint) {
    const candidate = validateInternalStateMood(input.moodHint, now);
    if (candidate && triggerEventId && candidate.sourceEventId === triggerEventId) {
      const eventIds = await loadExistingEventIds(client, scope.tenantId, [candidate.sourceEventId]);
      const verified = validateInternalStateMood(candidate, now, eventIds);
      if (verified) expressiveMood = verified;
    }
  }

  // 5) capacity：pending jobs / active goals / effective open questions。
  const pendingRes = await client.query<{ cnt: number }>(
    `SELECT count(*)::int AS cnt FROM jobs WHERE tenant_id=$1 AND status IN ('pending','running')`,
    [scope.tenantId],
  );
  const pendingJobs = Number(pendingRes.rows[0]?.cnt ?? 0);
  let activeGoals = 0;
  if (scope.visibilityScope !== 'group') {
    const goalsRes = await client.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM goals
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
         AND state IN ('active','paused','blocked') AND deleted_at IS NULL`,
      [scope.tenantId, scope.agentId, scope.userId],
    );
    activeGoals = Number(goalsRes.rows[0]?.cnt ?? 0);
  }
  const capacity = computeInternalStateCapacity({
    pendingJobs,
    activeGoals,
    openQuestions: openQuestionRefs.length,
  });
  const nextReviewAt = computeNextReviewAt(openQuestionRefs, expressiveMood, now);
  const nextData: EffectiveStateData = {
    currentFocusRef,
    openQuestionRefs,
    recentExperienceRefs,
    activityLevel: capacity.activityLevel,
    cognitiveLoad: capacity.cognitiveLoad,
    expressiveMood,
    nextReviewAt,
  };

  // 6) 新建行（或并发创建后重读）。
  if (!existingRow) {
    const id = newId();
    const lastEventId = triggerEventId;
    const fields = diffFields(null, nextData, { isNew: true, lastEventChanged: false });
    const inserted = await client.query<InternalStateRow>(
      `INSERT INTO internal_states(
         id, tenant_id, agent_id, user_id, visibility_scope, group_id,
         current_focus_ref, open_question_refs, recent_experience_refs,
         activity_level, cognitive_load, expressive_mood, next_review_at,
         version, last_event_id, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10,$11,$12::jsonb,$13,1,$14,$15)
       ON CONFLICT DO NOTHING
       RETURNING ${INTERNAL_STATE_COLUMNS}`,
      [
        id,
        scope.tenantId,
        scope.agentId,
        scope.userId,
        scope.visibilityScope,
        scope.groupId,
        JSON.stringify(nextData.currentFocusRef),
        JSON.stringify(nextData.openQuestionRefs),
        JSON.stringify(nextData.recentExperienceRefs),
        nextData.activityLevel,
        nextData.cognitiveLoad,
        JSON.stringify(nextData.expressiveMood),
        nextData.nextReviewAt,
        lastEventId,
        now,
      ],
    );
    if (!inserted.rows[0]) {
      // 并发插入：重新读取最新行并重算（不丢更新）。
      const reread = await client.query<InternalStateRow>(
        `SELECT ${INTERNAL_STATE_COLUMNS} FROM internal_states
         WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
           AND visibility_scope=$4 AND COALESCE(group_id,'')=$5
         FOR UPDATE`,
        [scope.tenantId, scope.agentId, scope.userId, scope.visibilityScope, scope.groupId ?? ''],
      );
      if (!reread.rows[0]) throw AppError.conflict('VERSION_CONFLICT', '内部状态并发创建冲突，请重试');
      return reconcileLockedRow(client, scope, input, reread.rows[0]);
    }
    const created = inserted.rows[0]!;
    const eventId = await emitStateUpdatedEvent(client, scope, created, {
      changedFields: fields,
      reason: input.reason,
      triggerEventId,
      version: 1,
      nextData,
    });
    return { state: rowToView(created), changed: true, emittedEventId: eventId };
  }

  // 7) 更新已有行（仅有效字段变化；无变化则按 2.8 不涨版本/不发事件）。
  const prevData = existingData!;
  const lastEventChanged = (existingRow.last_event_id ?? null) !== (triggerEventId ?? null);
  const contentChanged = !samePersistentData(prevData, nextData);
  if (!contentChanged) {
    // 2.8：无变化复审不写；事件重复/同 last_event_id 也不写。
    if (!trigger || existingRow.last_event_id === triggerEventId) {
      return {
        state: await materializeViewFromRow(client, existingRow, now),
        changed: false,
      };
    }
    // 新事件但内容无变化：只更新 last_event_id/version（有效写入，保证审计追踪）。
    const nextVersion = Number(existingRow.version) + 1;
    const updated = await client.query<InternalStateRow>(
      `UPDATE internal_states
       SET version=$2, last_event_id=$3, updated_at=$4
       WHERE id=$1 AND tenant_id=$5 AND version=$6
       RETURNING ${INTERNAL_STATE_COLUMNS}`,
      [existingRow.id, nextVersion, triggerEventId, now, scope.tenantId, existingRow.version],
    );
    if (!updated.rows[0]) throw AppError.conflict('VERSION_CONFLICT', '内部状态版本冲突，请重试');
    const changedFields = ['lastEventId'];
    const eventId = await emitStateUpdatedEvent(client, scope, updated.rows[0]!, {
      changedFields,
      reason: input.reason,
      triggerEventId,
      version: nextVersion,
      nextData,
    });
    return {
      state: rowToView(updated.rows[0]!),
      changed: true,
      emittedEventId: eventId,
    };
  }

  const nextVersion = Number(existingRow.version) + 1;
  const changedFields = diffFields(prevData, nextData, { isNew: false, lastEventChanged });
  const updated = await client.query<InternalStateRow>(
    `UPDATE internal_states
     SET current_focus_ref=$2::jsonb, open_question_refs=$3::jsonb, recent_experience_refs=$4::jsonb,
         activity_level=$5, cognitive_load=$6, expressive_mood=$7::jsonb, next_review_at=$8,
         version=$9, last_event_id=$10, updated_at=$11
     WHERE id=$1 AND tenant_id=$12 AND version=$13
     RETURNING ${INTERNAL_STATE_COLUMNS}`,
    [
      existingRow.id,
      JSON.stringify(nextData.currentFocusRef),
      JSON.stringify(nextData.openQuestionRefs),
      JSON.stringify(nextData.recentExperienceRefs),
      nextData.activityLevel,
      nextData.cognitiveLoad,
      JSON.stringify(nextData.expressiveMood),
      nextData.nextReviewAt,
      nextVersion,
      triggerEventId,
      now,
      scope.tenantId,
      existingRow.version,
    ],
  );
  if (!updated.rows[0]) throw AppError.conflict('VERSION_CONFLICT', '内部状态版本冲突，请重试');
  const eventId = await emitStateUpdatedEvent(client, scope, updated.rows[0]!, {
    changedFields,
    reason: input.reason,
    triggerEventId,
    version: nextVersion,
    nextData,
  });
  return {
    state: rowToView(updated.rows[0]!),
    changed: true,
    emittedEventId: eventId,
  };
}

async function emitStateUpdatedEvent(
  client: Queryable,
  scope: Required<InternalStateScope>,
  row: InternalStateRow,
  meta: {
    changedFields: string[];
    reason: string;
    triggerEventId: string | null;
    version: number;
    nextData: EffectiveStateData;
  },
): Promise<string> {
  const eventId = await appendEvent(client as pg.PoolClient, {
    tenantId: scope.tenantId,
    eventType: 'internal_state.updated',
    aggregateType: 'internal_state',
    aggregateId: row.id,
    aggregateVersion: meta.version,
    agentId: scope.agentId,
    userId: scope.userId,
    idempotencyKey: `internal_state.updated:${row.id}:${meta.version}`,
    producer: 'internal-state',
    partitionKey: `${scope.tenantId}:${scope.agentId}:internal_state:${row.id}`,
    payload: {
      scope: {
        tenantId: scope.tenantId,
        agentId: scope.agentId,
        userId: scope.userId,
        visibilityScope: scope.visibilityScope,
        groupId: scope.groupId,
      },
      changedFields: meta.changedFields,
      focusKind: meta.nextData.currentFocusRef?.kind ?? null,
      openQuestionCount: meta.nextData.openQuestionRefs.length,
      recentExperienceCount: meta.nextData.recentExperienceRefs.length,
      activityLevel: meta.nextData.activityLevel,
      cognitiveLoad: meta.nextData.cognitiveLoad,
      version: meta.version,
      nextReviewAt: meta.nextData.nextReviewAt,
      reason: meta.reason,
      triggerEventId: meta.triggerEventId,
    },
  });
  await writeAudit(client, {
    tenantId: scope.tenantId,
    actorType: 'system',
    actorId: 'internal-state',
    action: 'internal_state.updated',
    targetType: 'internal_state',
    targetId: row.id,
    outcome: 'success',
    metadata: {
      scope: {
        tenantId: scope.tenantId,
        agentId: scope.agentId,
        userId: scope.userId,
        visibilityScope: scope.visibilityScope,
        groupId: scope.groupId,
      },
      changedFields: meta.changedFields,
      reason: meta.reason,
      version: meta.version,
      triggerEventId: meta.triggerEventId,
    },
  });
  return eventId;
}

/**
 * 在调用方事务内更新/创建内部状态。
 * 使用 INSERT ... ON CONFLICT DO NOTHING + SELECT ... FOR UPDATE，并发时重读并重算。
 */
export async function reconcileInternalState(
  client: Queryable,
  rawScope: InternalStateScope,
  input: ReconcileInput,
): Promise<ReconcileResult> {
  const scope = validateInternalStateScope(rawScope);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const res = await client.query<InternalStateRow>(
      `SELECT ${INTERNAL_STATE_COLUMNS} FROM internal_states
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
         AND visibility_scope=$4 AND COALESCE(group_id,'')=$5
       FOR UPDATE`,
      [scope.tenantId, scope.agentId, scope.userId, scope.visibilityScope, scope.groupId ?? ''],
    );
    try {
      return await reconcileLockedRow(client, scope, input, res.rows[0] ?? null);
    } catch (err) {
      if (attempt < 2 && err instanceof AppError && err.code === 'VERSION_CONFLICT') continue;
      throw err;
    }
  }
  throw AppError.conflict('VERSION_CONFLICT', '内部状态版本冲突，请重试');
}

/** 2.9 定时复审 Job：只复审已到期行；无变化不涨版本/不发事件。 */
export async function reviewInternalStateById(
  tenantId: string,
  stateId: string,
  now: Date = clockNow(),
): Promise<ReconcileResult> {
  if (!isUuid(tenantId) || !isUuid(stateId)) return { state: null, changed: false, skipped: 'invalid' };
  return withTransaction(async (client) => {
    const res = await client.query<InternalStateRow>(
      `SELECT ${INTERNAL_STATE_COLUMNS} FROM internal_states
       WHERE id=$1 AND tenant_id=$2 FOR UPDATE`,
      [stateId, tenantId],
    );
    const row = res.rows[0];
    if (!row) return { state: null, changed: false, skipped: 'not_found' };
    if (!row.next_review_at) return { state: null, changed: false, skipped: 'no_next_review' };
    const due = new Date(row.next_review_at);
    if (Number.isNaN(due.getTime()) || now.getTime() < due.getTime()) {
      return { state: null, changed: false, skipped: 'not_due' };
    }
    const scope = validateInternalStateScope({
      tenantId: row.tenant_id,
      agentId: row.agent_id,
      userId: row.user_id,
      visibilityScope: row.visibility_scope as InternalStateVisibility,
      groupId: row.group_id,
    });
    return reconcileLockedRow(
      client,
      scope,
      { now, reason: 'scheduled_review' },
      row,
    );
  });
}

// ---------------------------------------------------------------------------
// Event consumer entry
// ---------------------------------------------------------------------------

function warnSkip(event: InternalStateTriggerEvent, reason: string, extra?: Record<string, unknown>): void {
  logger.warn('internal-state 跳过事件', {
    eventId: event.id,
    eventType: event.type,
    reason,
    ...(extra ?? {}),
  });
}

async function cleanupExistingStatesForUser(
  client: Queryable,
  event: InternalStateTriggerEvent,
  now: Date,
  options: { deleteRows?: boolean; agentIdFilter?: string | null },
): Promise<ReconcileResult> {
  const userId = event.userId;
  if (!userId) {
    warnSkip(event, 'missing_user');
    return { state: null, changed: false, skipped: 'missing_user' };
  }
  if (options.deleteRows) {
    const params: unknown[] = [event.tenantId, userId];
    let agentClause = '';
    if (options.agentIdFilter) {
      params.push(options.agentIdFilter);
      agentClause = ' AND agent_id=$3';
    }
    const del = await client.query<{ id: string }>(
      `DELETE FROM internal_states WHERE tenant_id=$1 AND user_id=$2${agentClause} RETURNING id`,
      params,
    );
    return { state: null, changed: (del.rowCount ?? 0) > 0, skipped: del.rowCount ? undefined : 'no_rows' };
  }
  const params: unknown[] = [event.tenantId, userId];
  let agentClause = '';
  if (options.agentIdFilter) {
    params.push(options.agentIdFilter);
    agentClause = ' AND agent_id=$3';
  }
  const rows = await client.query<InternalStateRow>(
    `SELECT ${INTERNAL_STATE_COLUMNS} FROM internal_states
     WHERE tenant_id=$1 AND user_id=$2${agentClause}
     ORDER BY id FOR UPDATE`,
    params,
  );
  let changed = false;
  let lastState: InternalStateView | null = null;
  let lastEventId: string | undefined;
  for (const row of rows.rows) {
    const scope = validateInternalStateScope({
      tenantId: row.tenant_id,
      agentId: row.agent_id,
      userId: row.user_id,
      visibilityScope: row.visibility_scope as InternalStateVisibility,
      groupId: row.group_id,
    });
    const res = await reconcileLockedRow(
      client,
      scope,
      {
        now,
        triggerEvent: event,
        reason: `cleanup:${event.type}`,
      },
      row,
    );
    if (res.changed) changed = true;
    if (res.state) lastState = res.state;
    if (res.emittedEventId) lastEventId = res.emittedEventId;
  }
  return { state: lastState, changed, emittedEventId: lastEventId };
}

/**
 * 消费一个触发事件（在 worker inbox 去重事务或集成测试事务内直接调用）。
 * 读取权威行决定 scope，不信任事件 payload 中的可见域/内容；事件只是触发信号。
 */
export async function applyInternalStateEvent(
  client: Queryable,
  rawEvent: EventRow | Partial<EventEnvelope> | InternalStateTriggerEvent,
  opts?: { now?: Date },
): Promise<ReconcileResult & { handled: boolean; reason?: string }> {
  const event = normalizeTriggerEvent(rawEvent);
  if (!event) return { handled: false, changed: false, state: null, reason: 'invalid_event' };
  const now = opts?.now ?? clockNow();
  if (!INTERNAL_STATE_EVENT_TYPE_SET.has(event.type)) {
    return { handled: false, changed: false, state: null, reason: 'unsupported_event' };
  }

  // 清理类事件：仅对账已存在的受影响用户状态，绝不创建新行。
  // 删除范围（账户级全量 / 单个伙伴限定）由 deletion-service 在删除任务事务内权威执行；
  // 事件消费者不得再按 user 全量删除，否则会误清同一用户其他伙伴的状态。
  if (event.type === 'privacy.deletion_requested' || event.type === 'privacy.deletion_completed') {
    const res = await cleanupExistingStatesForUser(client, event, now, { deleteRows: false });
    return { ...res, handled: true, reason: event.type };
  }
  if (event.type === 'memory.retracted' || event.type === 'knowledge.deletion_completed') {
    const res = await cleanupExistingStatesForUser(client, event, now, {
      deleteRows: false,
      agentIdFilter: event.agentId,
    });
    return { ...res, handled: true, reason: event.type };
  }

  // 消息事件：读取消息行 + 会话确认 agent/user/可见域。
  if (event.type === 'chat.user_message' || event.type === 'channel.message_ingested') {
    if (!event.aggregateId) {
      warnSkip(event, 'missing_message_id');
      return { handled: true, changed: false, state: null, skipped: 'missing_message_id' };
    }
    const msgRes = await client.query<{
      id: string;
      user_id: string;
      agent_id: string;
      visibility_scope: string;
      group_id: string | null;
      owner_user_id: string | null;
      created_at: Date;
    }>(
      `SELECT m.id, c.user_id, c.agent_id, m.visibility_scope, m.group_id, m.owner_user_id, m.created_at
       FROM messages m
       JOIN conversations c ON c.id=m.conversation_id AND c.tenant_id=m.tenant_id
       WHERE m.tenant_id=$1 AND m.id=$2 AND m.deleted_at IS NULL AND c.deleted_at IS NULL`,
      [event.tenantId, event.aggregateId],
    );
    const m = msgRes.rows[0];
    if (!m) {
      warnSkip(event, 'message_not_found');
      return { handled: true, changed: false, state: null, skipped: 'message_not_found' };
    }
    const mapped = mapRecordVisibilityToStateScope(m.visibility_scope, m.group_id);
    if (!mapped) {
      warnSkip(event, 'unmapped_visibility', { visibilityScope: m.visibility_scope });
      return { handled: true, changed: false, state: null, skipped: 'unmapped_visibility' };
    }
    const scope: InternalStateScope = {
      tenantId: event.tenantId,
      agentId: m.agent_id,
      userId: m.user_id,
      visibilityScope: mapped.visibilityScope,
      groupId: mapped.groupId,
    };
    const res = await reconcileInternalState(client, scope, {
      now,
      triggerEvent: event,
      recentHint: {
        ref: `message:${m.id}`,
        kind: 'message',
        occurredAt: m.created_at instanceof Date ? m.created_at.toISOString() : new Date(m.created_at).toISOString(),
        sourceEventId: event.id,
      },
      reason: event.type,
    });
    return { ...res, handled: true, reason: event.type };
  }

  // 观察事件
  if (event.type === 'observation.created') {
    const obsId = typeof event.payload.observationId === 'string' && isUuid(event.payload.observationId)
      ? event.payload.observationId
      : event.aggregateId;
    if (!obsId) {
      warnSkip(event, 'missing_observation_id');
      return { handled: true, changed: false, state: null, skipped: 'missing_observation_id' };
    }
    const obsRes = await client.query<{
      id: string;
      agent_id: string;
      user_id: string | null;
      visibility_scope: string;
      group_id: string | null;
      owner_user_id: string | null;
      observed_at: Date | null;
      created_at: Date;
    }>(
      `SELECT id, agent_id, user_id, visibility_scope, group_id, owner_user_id, observed_at, created_at
       FROM observations WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL`,
      [event.tenantId, obsId],
    );
    const o = obsRes.rows[0];
    if (!o || !o.user_id) {
      warnSkip(event, 'observation_not_found');
      return { handled: true, changed: false, state: null, skipped: 'observation_not_found' };
    }
    const mapped = mapRecordVisibilityToStateScope(o.visibility_scope, o.group_id);
    if (!mapped) {
      warnSkip(event, 'unmapped_visibility', { visibilityScope: o.visibility_scope });
      return { handled: true, changed: false, state: null, skipped: 'unmapped_visibility' };
    }
    const at = o.observed_at ?? o.created_at;
    const res = await reconcileInternalState(
      client,
      {
        tenantId: event.tenantId,
        agentId: o.agent_id,
        userId: o.user_id,
        visibilityScope: mapped.visibilityScope,
        groupId: mapped.groupId,
      },
      {
        now,
        triggerEvent: event,
        recentHint: {
          ref: `observation:${o.id}`,
          kind: 'observation',
          occurredAt: at instanceof Date ? at.toISOString() : new Date(at).toISOString(),
          sourceEventId: event.id,
        },
        reason: event.type,
      },
    );
    return { ...res, handled: true, reason: event.type };
  }

  // goal 事件：只处理非 group 的用户状态；goal.user_id 必须等于事件用户；agent 级/无用户归属跳过。
  if (event.type.startsWith('goal.')) {
    if (!event.aggregateId) {
      warnSkip(event, 'missing_goal_id');
      return { handled: true, changed: false, state: null, skipped: 'missing_goal_id' };
    }
    const goalRes = await client.query<{
      id: string;
      agent_id: string;
      user_id: string | null;
    }>(
      `SELECT id, agent_id, user_id FROM goals
       WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL`,
      [event.tenantId, event.aggregateId],
    );
    const g = goalRes.rows[0];
    if (!g || !g.user_id) {
      warnSkip(event, 'goal_without_user_scope');
      return { handled: true, changed: false, state: null, skipped: 'goal_without_user_scope' };
    }
    if (!event.userId || event.userId !== g.user_id) {
      warnSkip(event, 'goal_user_mismatch');
      return { handled: true, changed: false, state: null, skipped: 'goal_user_mismatch' };
    }
    const res = await reconcileInternalState(
      client,
      {
        tenantId: event.tenantId,
        agentId: g.agent_id,
        userId: g.user_id,
        visibilityScope: 'private',
        groupId: null,
      },
      { now, triggerEvent: event, reason: event.type },
    );
    return { ...res, handled: true, reason: event.type };
  }

  // action 事件：用户私有状态追加 action recent hint；失败追加短期 concern mood。
  if (event.type === 'action.succeeded' || event.type === 'action.failed') {
    if (!event.aggregateId) {
      warnSkip(event, 'missing_action_id');
      return { handled: true, changed: false, state: null, skipped: 'missing_action_id' };
    }
    const actRes = await client.query<{
      id: string;
      agent_id: string;
      user_id: string | null;
      updated_at: Date | null;
      created_at: Date;
    }>(
      `SELECT id, agent_id, user_id, updated_at, created_at FROM action_requests
       WHERE tenant_id=$1 AND id=$2`,
      [event.tenantId, event.aggregateId],
    );
    const a = actRes.rows[0];
    if (!a || !a.user_id) {
      warnSkip(event, 'action_without_user_scope');
      return { handled: true, changed: false, state: null, skipped: 'action_without_user_scope' };
    }
    const occurred = a.updated_at ?? a.created_at;
    const moodHint =
      event.type === 'action.failed'
        ? {
            label: 'concerned',
            intensity: 0.35,
            expiresAt: new Date(now.getTime() + 2 * 3600 * 1000).toISOString(),
            sourceEventId: event.id,
          }
        : null;
    const res = await reconcileInternalState(
      client,
      {
        tenantId: event.tenantId,
        agentId: a.agent_id,
        userId: a.user_id,
        visibilityScope: 'private',
        groupId: null,
      },
      {
        now,
        triggerEvent: event,
        recentHint: {
          ref: `action:${a.id}`,
          kind: 'action',
          occurredAt: occurred instanceof Date ? occurred.toISOString() : new Date(occurred).toISOString(),
          sourceEventId: event.id,
        },
        moodHint,
        reason: event.type,
      },
    );
    return { ...res, handled: true, reason: event.type };
  }

  // knowledge 事件：仅 event.userId 非空时更新该用户 private 状态；agent 级不扇出。
  if (event.type.startsWith('knowledge.')) {
    if (!event.userId) {
      warnSkip(event, 'knowledge_without_user');
      return { handled: true, changed: false, state: null, skipped: 'knowledge_without_user' };
    }
    const itemId = event.aggregateId ?? (typeof event.payload.itemId === 'string' ? event.payload.itemId : null);
    let agentId = event.agentId;
    if (itemId && isUuid(itemId)) {
      const kRes = await client.query<{ agent_id: string; user_id: string | null; owner_user_id: string | null }>(
        `SELECT agent_id, user_id, owner_user_id FROM knowledge_items WHERE tenant_id=$1 AND id=$2`,
        [event.tenantId, itemId],
      );
      const k = kRes.rows[0];
      if (k) agentId = k.agent_id;
    }
    if (!agentId) {
      warnSkip(event, 'knowledge_missing_agent');
      return { handled: true, changed: false, state: null, skipped: 'knowledge_missing_agent' };
    }
    const userId = event.userId;
    const res = await reconcileInternalState(
      client,
      {
        tenantId: event.tenantId,
        agentId,
        userId,
        visibilityScope: 'private',
        groupId: null,
      },
      { now, triggerEvent: event, reason: event.type },
    );
    return { ...res, handled: true, reason: event.type };
  }

  return { handled: false, changed: false, state: null, reason: 'unsupported_event' };
}
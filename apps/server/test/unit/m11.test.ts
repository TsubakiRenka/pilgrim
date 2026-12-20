import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BEHAVIOR_ACTIVE_STATES,
  BEHAVIOR_CANDIDATE_STATES,
  BEHAVIOR_CANDIDATE_TRANSITIONS,
  BEHAVIOR_MAX_EVENT_DEPTH,
  BEHAVIOR_OUTCOMES,
  BEHAVIOR_POLICY_VERSION,
  BEHAVIOR_REASONS,
  BEHAVIOR_TERMINAL_STATES,
  attentionBehaviorDedupeKey,
  behaviorBudgetLockKey,
  behaviorContactBucket,
  behaviorContactIntakeLockKey,
  behaviorDecideJobKey,
  behaviorIntakeLockKey,
  behaviorReadBucket,
  budgetUnitsExceeded,
  canTransitionCandidate,
  candidateStateForOutcome,
  capReviewAt,
  decisionKeyFor,
  evaluateBehaviorGates,
  isValidHttpUrl,
  localDateKeyFor,
  localDateTimeToUtc,
  mapGoalGate,
  mapRelationshipGate,
  nextLocalDayStartUtc,
  nextQuietEnd,
  outcomeToCandidateState,
  proactiveBehaviorDedupeKey,
  readBehaviorDedupeKey,
  urlRefHash,
  type BehaviorGateSnapshot,
} from '../../src/domain/behavior-rules.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n');
const serverSrc = (rel: string) => readFileSync(join(root, 'apps/server/src', rel), 'utf8').replace(/\r\n/g, '\n');
const NOW = new Date('2026-12-20T10:00:00.000Z');
const EXP = new Date('2026-12-20T15:59:59.000Z');
const AGENT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const GOAL = '33333333-3333-4333-8333-333333333333';
const QUIET = { start: '23:00', end: '08:00', timezone: 'Asia/Shanghai' };

function snapshot(over: Partial<BehaviorGateSnapshot> = {}): BehaviorGateSnapshot {
  return {
    now: NOW,
    purpose: 'contact',
    visibilityScope: 'private',
    userId: USER,
    eventDepth: 0,
    expiresAt: EXP,
    goalId: null,
    agentExists: true,
    userExists: true,
    goalState: null,
    relationshipStatus: 'active',
    autonomyEnabled: true,
    consentOk: true,
    targetValid: true,
    policyDecision: 'allow',
    quietHours: QUIET,
    contactDayCount: 0,
    contactDailyLimit: 3,
    lastContactAt: null,
    minIntervalMinutes: 120,
    readDayCount: 0,
    readDailyLimit: 3,
    ...over,
  };
}

describe('M11 行为选择（纯规则 + 静态门禁）', () => {
  it('0034 迁移：四表、唯一约束/索引、CHECK 与旧迁移/0028 边界', () => {
    const sql = read('apps/server/migrations/0034_behavior_decision.sql');
    for (const t of [
      'behavior_candidates',
      'behavior_decisions',
      'behavior_reservations',
      'behavior_executions',
    ]) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${t}`);
    }
    expect(sql).toContain('behavior_candidates_active_uidx');
    expect(sql).toContain("WHERE state IN ('pending','deferred','dispatched','awaiting_user')");
    expect(sql).toContain('behavior_candidates_due_idx');
    expect(sql).toContain('behavior_candidates_lookup_idx');
    expect(sql).toContain('behavior_candidates_goal_idx');
    expect(sql).toContain('UNIQUE (tenant_id, decision_key)');
    expect(sql).toContain('UNIQUE (candidate_id, candidate_version)');
    expect(sql).toContain('UNIQUE (tenant_id, decision_id, bucket)');
    expect(sql).toContain('UNIQUE (tenant_id, decision_id)');
    expect(sql).toContain('behavior_decisions_outcome_idx');
    expect(sql).toContain('behavior_reservations_bucket_idx');
    expect(sql).toContain('behavior_executions_state_idx');
    expect(sql).toContain('behavior_executions_action_idx');
    expect(sql).toContain("outcome IN ('idle','defer','propose','read','contact')");
    expect(sql).toContain("state IN ('reserved','consumed','released')");
    expect(sql).toContain("executor IN ('proactive_message','readonly_exploration','action_propose')");
    expect(sql).toContain("state IN ('queued','running','awaiting_user','succeeded','skipped','failed','unknown_external_outcome')");
    expect(sql).toContain("visibility_scope = 'group' AND group_id IS NOT NULL");
    expect(sql).toContain("jsonb_typeof(trigger_ref) = 'object'");
    expect(sql).toContain("jsonb_typeof(evidence_refs) = 'array'");
    expect(sql).toContain("jsonb_typeof(constraint_snapshot) = 'object'");
    expect(sql).toContain("jsonb_typeof(result_ref) = 'object'");
    expect(sql).toContain('不依赖 0028 草稿');
    for (let i = 1; i <= 33; i++) {
      const prefix = String(i).padStart(4, '0');
      const file = read(`apps/server/migrations/${prefix}_${migrationSuffix(prefix)}.sql`);
      expect(file).not.toContain('behavior_candidates');
      expect(file).not.toContain('behavior_decisions');
    }
  });

  it('常量/理由码/五类结果与状态机合法/非法边', () => {
    expect(BEHAVIOR_POLICY_VERSION).toBeTruthy();
    expect(BEHAVIOR_MAX_EVENT_DEPTH).toBe(4);
    expect([...BEHAVIOR_OUTCOMES].sort()).toEqual(['contact', 'defer', 'idle', 'propose', 'read']);
    expect([...BEHAVIOR_CANDIDATE_STATES]).toEqual([
      'pending',
      'deferred',
      'dispatched',
      'awaiting_user',
      'closed',
      'expired',
    ]);
    expect(BEHAVIOR_ACTIVE_STATES.has('pending')).toBe(true);
    expect(BEHAVIOR_TERMINAL_STATES.has('closed')).toBe(true);
    expect(BEHAVIOR_TERMINAL_STATES.has('expired')).toBe(true);
    for (const r of [
      'CANDIDATE_EXPIRED',
      'SCOPE_UNSUPPORTED',
      'TARGET_MISSING',
      'TARGET_TERMINAL',
      'TARGET_PAUSED',
      'TARGET_BLOCKED',
      'INVALID_TARGET',
      'RELATIONSHIP_ENDED',
      'RELATIONSHIP_PAUSED',
      'RELATIONSHIP_NOT_ACTIVE',
      'RELATIONSHIP_NOT_FOUND',
      'SCOPE_MISMATCH',
      'AUTONOMY_DISABLED',
      'CONSENT_REQUIRED',
      'POLICY_DENIED',
      'UNSUPPORTED_ACTION',
      'UNSUPPORTED_PURPOSE',
      'EVENT_DEPTH_EXCEEDED',
      'QUIET_HOURS',
      'MIN_INTERVAL',
      'DAILY_LIMIT',
      'BUDGET_EXHAUSTED',
      'CONTACT_SENT',
      'READ_EXECUTED',
      'PROPOSAL_CREATED',
      'PROPOSAL_AWAITING_USER',
      'EXECUTION_SKIPPED',
      'EXECUTION_FAILED',
      'UNKNOWN_EXTERNAL_OUTCOME',
    ]) {
      expect(Object.values(BEHAVIOR_REASONS)).toContain(r);
    }
    expect(outcomeToCandidateState('idle')).toBe('closed');
    expect(outcomeToCandidateState('defer')).toBe('deferred');
    expect(outcomeToCandidateState('propose')).toBe('awaiting_user');
    expect(outcomeToCandidateState('read')).toBe('dispatched');
    expect(outcomeToCandidateState('contact')).toBe('dispatched');
    expect(candidateStateForOutcome('contact', 'internal_change')).toBe('closed');
    for (const from of BEHAVIOR_CANDIDATE_STATES) {
      expect(BEHAVIOR_CANDIDATE_TRANSITIONS[from].has(from)).toBe(from === 'deferred');
    }
    expect(canTransitionCandidate('pending', 'pending')).toBe(false);
    expect(canTransitionCandidate('deferred', 'deferred')).toBe(true);
    expect(canTransitionCandidate('pending', 'dispatched')).toBe(true);
    expect(canTransitionCandidate('deferred', 'dispatched')).toBe(true);
    expect(canTransitionCandidate('dispatched', 'deferred')).toBe(true);
    expect(canTransitionCandidate('dispatched', 'closed')).toBe(true);
    expect(canTransitionCandidate('awaiting_user', 'expired')).toBe(true);
    expect(canTransitionCandidate('closed', 'pending')).toBe(false);
    expect(canTransitionCandidate('expired', 'deferred')).toBe(false);
    expect(decisionKeyFor('cand-1', 3)).toBe('cand-1:v3');
    expect(behaviorDecideJobKey('cand-1', 3)).toBe('behavior.decide:cand-1:v3');
    expect(behaviorIntakeLockKey({ tenantId: 't', agentId: 'a', userId: null, purpose: 'read', dedupeKey: 'k' })).toContain(
      'behavior_intake:t:a:-:read:k',
    );
    expect(behaviorBudgetLockKey('t', 'contact:a:u:2026-12-20')).toBe(
      'behavior_budget:t:contact:a:u:2026-12-20',
    );
  });

  it('去重键/URL 哈希/预算桶：不把完整 URL 参数放进 dedupe key', () => {
    expect(proactiveBehaviorDedupeKey('a', 'u', '2026-12-20', 42)).toBe('proactive:a:u:2026-12-20:42');
    expect(attentionBehaviorDedupeKey('o1')).toBe('attention:o1');
    const url = 'https://example.com/path?token=secret';
    const hash = urlRefHash(url);
    expect(hash).toMatch(/^[0-9a-f]{24}$/);
    expect(hash).not.toContain('secret');
    const key = readBehaviorDedupeKey('g1', hash, '2026-12-20');
    expect(key).toBe(`read:g1:${hash}:2026-12-20`);
    expect(key).not.toContain('secret');
    expect(behaviorContactBucket('a', 'u', 'd')).toBe('contact:a:u:d');
    expect(behaviorReadBucket('a', 'u', 'd')).toBe('read:a:u:d');
    expect(isValidHttpUrl('https://example.com/a')).toBe(true);
    expect(isValidHttpUrl('http://example.com')).toBe(true);
    expect(isValidHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isValidHttpUrl('file:///etc/passwd')).toBe(false);
    expect(isValidHttpUrl('')).toBe(false);
    expect(budgetUnitsExceeded(1, 1, 1, 3)).toBe(false);
    expect(budgetUnitsExceeded(2, 1, 1, 3)).toBe(true);
    expect(budgetUnitsExceeded(3, 0, 1, 3)).toBe(true);
    const cap = capReviewAt(NOW, new Date('2026-12-21T00:00:00Z'), EXP);
    expect(cap.getTime()).toBe(EXP.getTime());
    expect(capReviewAt(NOW, new Date('2026-12-20T09:00:00Z'), EXP).getTime()).toBe(NOW.getTime() + 1);
    expect(localDateKeyFor(NOW, 'Asia/Shanghai')).toBe('2026-12-20');
    expect(nextLocalDayStartUtc(NOW, 'Asia/Shanghai').toISOString()).toBe('2026-12-20T16:00:00.000Z');
  });

  it('静默结束时间：普通/跨午夜/全天/UTC/上海/纽约 DST', () => {
    expect(nextQuietEnd(new Date('2026-12-20T10:00:00Z'), 'Asia/Shanghai', '23:00', '08:00').toISOString()).toBe(
      NOW.toISOString(),
    );
    const quietNormal = nextQuietEnd(new Date('2026-12-20T04:00:00Z'), 'UTC', '01:00', '06:00');
    expect(quietNormal.toISOString()).toBe('2026-12-20T06:00:00.000Z');
    const quietCrossBefore = nextQuietEnd(new Date('2026-12-20T15:30:00Z'), 'Asia/Shanghai', '23:00', '08:00');
    expect(quietCrossBefore.toISOString()).toBe('2026-12-21T00:00:00.000Z');
    const quietCrossAfter = nextQuietEnd(new Date('2026-12-20T18:00:00Z'), 'Asia/Shanghai', '23:00', '08:00');
    expect(quietCrossAfter.toISOString()).toBe('2026-12-21T00:00:00.000Z');
    const allDay = nextQuietEnd(new Date('2026-12-20T10:00:00Z'), 'Asia/Shanghai', '08:00', '08:00');
    expect(allDay.toISOString()).toBe('2026-12-21T00:00:00.000Z');
    // 2026-03-08 America/New_York 春季 DST：01:30 EST 处于 22:00-07:00，07:00 为 EDT (UTC-4) → 11:00Z。
    const dstSpring = nextQuietEnd(new Date('2026-03-08T06:30:00Z'), 'America/New_York', '22:00', '07:00');
    expect(dstSpring.toISOString()).toBe('2026-03-08T11:00:00.000Z');
    // 2026-11-01 秋季 DST：01:30 EDT 处于 22:00-07:00，07:00 为 EST (UTC-5) → 12:00Z。
    const dstFall = nextQuietEnd(new Date('2026-11-01T05:30:00Z'), 'America/New_York', '22:00', '07:00');
    expect(dstFall.toISOString()).toBe('2026-11-01T12:00:00.000Z');
    expect(localDateTimeToUtc('2026-03-08', 7 * 60, 'America/New_York').toISOString()).toBe(
      '2026-03-08T11:00:00.000Z',
    );
  });

  it('门禁顺序：硬门禁优先于静默/额度，idle 不进入 defer', () => {
    // 过期
    const expired = evaluateBehaviorGates(snapshot({ expiresAt: NOW }));
    expect([expired.outcome, expired.reasonCode, expired.candidateState]).toEqual([
      'idle',
      'CANDIDATE_EXPIRED',
      'expired',
    ]);
    // scope / audience
    expect(evaluateBehaviorGates(snapshot({ visibilityScope: 'group' })).reasonCode).toBe('SCOPE_UNSUPPORTED');
    expect(evaluateBehaviorGates(snapshot({ visibilityScope: 'internal' })).reasonCode).toBe('SCOPE_UNSUPPORTED');
    expect(evaluateBehaviorGates(snapshot({ userId: null })).reasonCode).toBe('SCOPE_UNSUPPORTED');
    expect(evaluateBehaviorGates(snapshot({ agentExists: false })).reasonCode).toBe('TARGET_MISSING');
    expect(evaluateBehaviorGates(snapshot({ agentArchived: true })).reasonCode).toBe('TARGET_MISSING');
    expect(evaluateBehaviorGates(snapshot({ agentDeleted: true })).reasonCode).toBe('TARGET_MISSING');
    expect(evaluateBehaviorGates(snapshot({ userExists: false })).reasonCode).toBe('TARGET_MISSING');
    expect(evaluateBehaviorGates(snapshot({ userDisabled: true })).reasonCode).toBe('TARGET_MISSING');
    // event depth 4 允许 / 5 拒绝，且优先于静默
    expect(
      evaluateBehaviorGates(snapshot({ eventDepth: 4, quietHours: { start: '00:00', end: '00:00', timezone: 'UTC' } }))
        .reasonCode,
    ).toBe('QUIET_HOURS');
    expect(
      evaluateBehaviorGates(snapshot({ eventDepth: 5, quietHours: { start: '00:00', end: '00:00', timezone: 'UTC' } }))
        .reasonCode,
    ).toBe('EVENT_DEPTH_EXCEEDED');
    // internal_change
    expect(evaluateBehaviorGates(snapshot({ purpose: 'internal_change' })).reasonCode).toBe('UNSUPPORTED_PURPOSE');
    // 目标与关系
    expect(evaluateBehaviorGates(snapshot({ purpose: 'read', goalId: GOAL, goalState: null })).reasonCode).toBe(
      'TARGET_MISSING',
    );
    expect(evaluateBehaviorGates(snapshot({ purpose: 'read', goalId: GOAL, goalState: 'active', goalDeletedAt: NOW })).reasonCode).toBe(
      'TARGET_MISSING',
    );
    for (const s of ['completed', 'expired', 'cancelled', 'abandoned', 'rejected']) {
      expect(evaluateBehaviorGates(snapshot({ purpose: 'read', goalId: GOAL, goalState: s })).reasonCode).toBe(
        'TARGET_TERMINAL',
      );
      expect(mapGoalGate(s, null).kind).toBe('idle');
    }
    const pausedGoal = evaluateBehaviorGates(snapshot({ purpose: 'read', goalId: GOAL, goalState: 'paused' }));
    expect([pausedGoal.outcome, pausedGoal.reasonCode, pausedGoal.candidateState]).toEqual([
      'defer',
      'TARGET_PAUSED',
      'deferred',
    ]);
    expect(pausedGoal.nextReviewAt!.getTime()).toBeGreaterThan(NOW.getTime());
    expect(pausedGoal.nextReviewAt!.getTime()).toBeLessThanOrEqual(EXP.getTime());
    expect(evaluateBehaviorGates(snapshot({ purpose: 'read', goalId: GOAL, goalState: 'blocked' })).reasonCode).toBe(
      'TARGET_BLOCKED',
    );
    // P2-01：外部动作遇 paused/blocked 不能进入无法恢复的 defer（输入不落行为表），明确 idle/closed。
    for (const goalState of ['paused', 'blocked'] as const) {
      const ext = evaluateBehaviorGates(
        snapshot({
          purpose: 'external_action',
          goalId: GOAL,
          goalState,
          policyDecision: 'require_confirmation',
          consentOk: true,
        }),
      );
      expect([ext.outcome, ext.reasonCode, ext.candidateState]).toEqual([
        'idle',
        goalState === 'paused' ? 'TARGET_PAUSED' : 'TARGET_BLOCKED',
        'closed',
      ]);
      const contact = evaluateBehaviorGates(snapshot({ purpose: 'contact', goalId: GOAL, goalState }));
      expect([contact.outcome, contact.candidateState]).toEqual(['defer', 'deferred']);
    }
    // P2-08：internal_change 即使完全没有目标/Goal 也稳定返回 UNSUPPORTED_PURPOSE。
    expect(
      evaluateBehaviorGates(
        snapshot({ purpose: 'internal_change', goalId: null, goalState: null, agentExists: true, userExists: true }),
      ).reasonCode,
    ).toBe('UNSUPPORTED_PURPOSE');
    for (const p of ['contact', 'read', 'external_action'] as const) {
      expect(evaluateBehaviorGates(snapshot({ purpose: p, relationshipStatus: 'ended_by_user' })).reasonCode).toBe(
        'RELATIONSHIP_ENDED',
      );
      expect(evaluateBehaviorGates(snapshot({ purpose: p, relationshipStatus: 'archived' })).reasonCode).toBe(
        'RELATIONSHIP_ENDED',
      );
      expect(evaluateBehaviorGates(snapshot({ purpose: p, relationshipStatus: 'paused_by_user' })).reasonCode).toBe(
        'RELATIONSHIP_PAUSED',
      );
      expect(evaluateBehaviorGates(snapshot({ purpose: p, relationshipStatus: 'pending' })).reasonCode).toBe(
        'RELATIONSHIP_NOT_ACTIVE',
      );
    }
    expect(mapRelationshipGate('active')).toBeNull();
    // 开关/同意/策略：即使静默也先返回硬门禁 idle
    const quietAllDay = { start: '00:00', end: '00:00', timezone: 'UTC' };
    const disabled = evaluateBehaviorGates(snapshot({ autonomyEnabled: false, quietHours: quietAllDay }));
    expect([disabled.outcome, disabled.reasonCode]).toEqual(['idle', 'AUTONOMY_DISABLED']);
    expect(evaluateBehaviorGates(snapshot({ consentOk: false, quietHours: quietAllDay })).reasonCode).toBe(
      'CONSENT_REQUIRED',
    );
  });

  it('五类结果：contact/read/propose 成功与 external_action/read 策略分支', () => {
    const contact = evaluateBehaviorGates(snapshot());
    expect([contact.outcome, contact.reasonCode, contact.candidateState]).toEqual([
      'contact',
      'CONTACT_SENT',
      'dispatched',
    ]);
    const read = evaluateBehaviorGates(
      snapshot({
        purpose: 'read',
        goalId: GOAL,
        goalState: 'active',
        policyDecision: 'allow',
        quietHours: { start: '01:00', end: '02:00', timezone: 'UTC' },
      }),
    );
    expect([read.outcome, read.reasonCode, read.candidateState]).toEqual(['read', 'READ_EXECUTED', 'dispatched']);
    const readNoConsent = evaluateBehaviorGates(
      snapshot({ purpose: 'read', goalId: GOAL, goalState: 'active', consentOk: false }),
    );
    expect(readNoConsent.reasonCode).toBe('CONSENT_REQUIRED');
    expect(
      evaluateBehaviorGates(snapshot({ purpose: 'read', goalId: GOAL, goalState: 'active', targetValid: false }))
        .reasonCode,
    ).toBe('INVALID_TARGET');
    expect(
      evaluateBehaviorGates(snapshot({ purpose: 'read', goalId: GOAL, goalState: 'active', policyDecision: 'deny' }))
        .reasonCode,
    ).toBe('POLICY_DENIED');
    expect(
      evaluateBehaviorGates(
        snapshot({ purpose: 'read', goalId: GOAL, goalState: 'active', policyDecision: 'require_confirmation' }),
      ).reasonCode,
    ).toBe('UNSUPPORTED_ACTION');
    const propose = evaluateBehaviorGates(
      snapshot({ purpose: 'external_action', policyDecision: 'require_confirmation', consentOk: true }),
    );
    expect([propose.outcome, propose.reasonCode, propose.candidateState]).toEqual([
      'propose',
      'PROPOSAL_CREATED',
      'awaiting_user',
    ]);
    expect(
      evaluateBehaviorGates(snapshot({ purpose: 'external_action', policyDecision: 'allow' })).reasonCode,
    ).toBe('UNSUPPORTED_ACTION');
    expect(
      evaluateBehaviorGates(snapshot({ purpose: 'external_action', policyDecision: 'require_confirmation', consentOk: false }))
        .reasonCode,
    ).toBe('CONSENT_REQUIRED');
    expect(
      evaluateBehaviorGates(snapshot({ purpose: 'external_action', policyDecision: 'deny' })).reasonCode,
    ).toBe('POLICY_DENIED');
    expect(
      evaluateBehaviorGates(snapshot({ purpose: 'external_action', policyDecision: 'missing' })).reasonCode,
    ).toBe('POLICY_DENIED');
  });

  it('时间/频率/额度 gate 均为 defer 且 next_review_at > now 并 cap 到 expiresAt', () => {
    const quiet = evaluateBehaviorGates(snapshot({ quietHours: { start: '18:00', end: '08:00', timezone: 'Asia/Shanghai' } }));
    // NOW = 18:00 Asia/Shanghai，处于静默（18:00-08:00）→ 次日 08:00 上海 = 次日 00:00Z，但 cap 到 EXP。
    expect([quiet.outcome, quiet.reasonCode]).toEqual(['defer', 'QUIET_HOURS']);
    expect(quiet.nextReviewAt!.getTime()).toBeGreaterThan(NOW.getTime());
    expect(quiet.nextReviewAt!.getTime()).toBeLessThanOrEqual(EXP.getTime());
    const daily = evaluateBehaviorGates(snapshot({ contactDayCount: 3, contactDailyLimit: 3 }));
    expect([daily.outcome, daily.reasonCode]).toEqual(['defer', 'DAILY_LIMIT']);
    expect(daily.nextReviewAt!.getTime()).toBeGreaterThan(NOW.getTime());
    const interval = evaluateBehaviorGates(snapshot({ lastContactAt: new Date(NOW.getTime() - 30 * 60_000) }));
    expect([interval.outcome, interval.reasonCode]).toEqual(['defer', 'MIN_INTERVAL']);
    expect(interval.nextReviewAt!.getTime()).toBeGreaterThan(NOW.getTime());
    const readDaily = evaluateBehaviorGates(
      snapshot({
        purpose: 'read',
        goalId: GOAL,
        goalState: 'active',
        readDayCount: 3,
        readDailyLimit: 3,
      }),
    );
    expect([readDaily.outcome, readDaily.reasonCode]).toEqual(['defer', 'DAILY_LIMIT']);
    // expiresAt 很近时仍写 defer 但 next 被 cap 到 expiresAt（到期扫描再标 expired）。
    const nearExp = evaluateBehaviorGates(
      snapshot({ expiresAt: new Date(NOW.getTime() + 60_000), lastContactAt: new Date(NOW.getTime() - 1000) }),
    );
    expect(nearExp.outcome).toBe('defer');
    expect(nearExp.nextReviewAt!.getTime()).toBeLessThanOrEqual(NOW.getTime() + 60_000);
  });

  it('静态门禁：调度器/注意力不再直接入队执行、handlers 注册 behavior.decide/消费者、服务无模型/网络调用', () => {
    const scheduler = serverSrc('domain/scheduler-service.ts');
    expect(scheduler).not.toContain("jobType: 'proactive.message'");
    expect(scheduler).not.toContain("jobType: 'exploration.readonly'");
    expect(scheduler).toContain("purpose: 'contact'");
    expect(scheduler).toContain("purpose: 'read'");
    expect(scheduler).toContain("triggerType: 'proactive_schedule'");
    expect(scheduler).toContain("triggerType: 'exploration_schedule'");
    expect(scheduler).toContain('scanBehaviorCandidatesForTenant');
    expect(scheduler).toContain('dueBehaviorCandidates');

    const attention = serverSrc('perception/attention-service.ts');
    expect(attention).not.toContain("jobType: 'proactive.message'");
    expect(attention).not.toContain('enqueueJob');
    expect(attention).toContain('intakeBehaviorCandidateInTx');
    expect(attention).toContain("purpose: 'contact'");
    expect(attention).toContain('attentionBehaviorDedupeKey');

    const handlers = serverSrc('jobs/handlers.ts');
    expect(handlers).toContain('registerJobHandler(BEHAVIOR_DECIDE_JOB');
    expect(handlers).toContain("registerEventConsumer(\n  'behavior-engine'");
    expect(handlers).toContain('behaviorActionEventMatches');
    expect(handlers).toContain('applyBehaviorActionEvent');
    expect(handlers).toContain('BEHAVIOR_DECISION_REQUIRED');
    expect(handlers).toContain('runBehaviorDecideJob');
    expect(handlers).not.toContain("jobType: 'proactive.message'");

    const service = serverSrc('domain/behavior-service.ts');
    for (const forbidden of ['completeChat', 'preflightCapability', 'fetch(', 'embedText', 'evaluateAttention']) {
      expect(service).not.toContain(forbidden);
    }
    expect(service).toContain('evaluateBehaviorGates');
    expect(service).toContain('proposeActionInTx');
    expect(service).toContain('reserveBehaviorBudgetInTx');
    expect(service).toContain('recordBehaviorExecutionOutcome');
    expect(service).toContain('pg_advisory_xact_lock');
    expect(service).toContain('applyBehaviorActionEvent');
    expect(service).toContain('behaviorContactIntakeLockKey');
    expect(service).toContain('persistBehaviorExecutionActionRequest');
    expect(service).toContain('isTerminalCandidateState(candidate.state)');
    expect(service).toContain('releaseReservedBehaviorReservationsForCandidateInTx');
    expect(behaviorContactIntakeLockKey({ tenantId: 't', agentId: 'a', userId: 'u' })).toContain(':contact');

    const gateway = serverSrc('actions/gateway.ts');
    expect(gateway).toContain('export async function proposeActionInTx');
    expect(gateway).toContain("eventType: 'action.reconcile_required'");
    expect(gateway).toContain('action.reauthorized');
    const proactive = serverSrc('domain/proactive-service.ts');
    expect(proactive).toContain('behaviorDecisionId');
    expect(proactive).toContain('BEHAVIOR_DECISION_REQUIRED');
    expect(proactive).toContain('recordBehaviorExecutionOutcomeInTx');
    expect(proactive).toContain('let finalNow = currentClock()');
    const proactiveLockIdx = proactive.indexOf('pg_advisory_xact_lock');
    const proactiveLockedAtIdx = proactive.indexOf('const lockedAt = currentClock()');
    expect(proactiveLockIdx).toBeGreaterThan(-1);
    expect(proactiveLockedAtIdx).toBeGreaterThan(proactiveLockIdx);
    const exploration = serverSrc('autonomy/exploration-service.ts');
    expect(exploration).toContain('behaviorDecisionId');
    expect(exploration).toContain('recordBehaviorExecutionOutcome');
    expect(exploration).toContain('localDayRangeUtc');
    expect(exploration).toContain('persistBehaviorExecutionActionRequest');
    expect(exploration).toContain('urlRefHash');
  });

  it('静态门禁：隐私删除/导出覆盖四表、事件类型登记、0028 不引用', () => {
    const deletion = serverSrc('privacy/deletion-service.ts');
    for (const tbl of [
      'behavior_candidates',
      'behavior_decisions',
      'behavior_reservations',
      'behavior_executions',
    ]) {
      expect(deletion).toContain(tbl);
    }
    expect(deletion).toContain('deleteBehaviorCandidatesByWhere');
    expect(deletion).toContain('behaviorCandidates');
    expect(deletion).toContain('behaviorDecisions');
    expect(deletion).toContain('behaviorReservations');
    expect(deletion).toContain('behaviorExecutions');
    const exportSvc = serverSrc('privacy/export-service.ts');
    expect(exportSvc).toContain('sections.behavior');
    expect(exportSvc).toContain('behavior_candidates');
    expect(exportSvc).toContain('behavior_decisions');
    expect(exportSvc).toContain('behavior_reservations');
    expect(exportSvc).toContain('behavior_executions');
    expect(exportSvc).toContain("visibility_scope='private'");
    expect(exportSvc).not.toContain('arguments FROM behavior');
    expect(deletion).toContain('affectedKnowledgeIds');
    expect(deletion).toContain('export async function verifyNoRemaining');
    const events = read('packages/contracts/src/events.ts');
    for (const t of [
      'behavior.candidate_created',
      'behavior.decided',
      'behavior.execution_finished',
      'behavior.candidate_expired',
      'action.reconcile_required',
      'action.reauthorized',
    ]) {
      expect(events).toContain(t);
    }
    const migration = read('apps/server/migrations/0034_behavior_decision.sql');
    expect(migration).not.toContain('0028_');
    expect(migration).toContain('不依赖 0028 草稿');
  });
});

function migrationSuffix(prefix: string): string {
  const files = readMigrations().filter((f) => f.startsWith(`${prefix}_`));
  return files[0] ? files[0].slice(prefix.length + 1, -4) : 'x';
}

const cachedMigrations: string[] = readdirSync(join(root, 'apps/server/migrations'))
  .filter((f) => f.endsWith('.sql'))
  .sort();
function readMigrations(): string[] {
  return cachedMigrations;
}
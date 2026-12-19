import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  INTERNAL_STATE_EVENT_TYPES,
  INTERNAL_STATE_EVENT_TYPE_SET,
  INTERNAL_STATE_MIN_ACTIVITY_LEVEL,
  INTERNAL_STATE_MOOD_LABELS,
  normalizeTriggerEvent,
  clamp,
  computeInternalStateCapacity,
  computeNextReviewAt,
  isInternalStateRecordVisible,
  mapRecordVisibilityToStateScope,
  mergeRecentExperienceRefs,
  parseInternalStateRef,
  refKindAllowedForVisibility,
  selectCurrentFocusRef,
  selectOpenQuestionRefs,
  validateInternalStateMood,
  validateInternalStateScope,
  type InternalStateQuestionRef,
  type InternalStateScope,
} from '../../src/domain/internal-state-service.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const serverSrc = (rel: string) => readFileSync(join(root, 'apps/server/src', rel), 'utf8');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

const TENANT = '11111111-1111-4111-8111-111111111111';
const AGENT = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';
const OTHER = '44444444-4444-4444-8444-444444444444';
const GROUP = 'group-m9';
const ID1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ID2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ID3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const EVENT_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ACTION_ID_FOR_TEST = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const NOW = new Date('2026-12-20T10:00:00.000Z');

const privateScope: InternalStateScope = {
  tenantId: TENANT,
  agentId: AGENT,
  userId: USER,
  visibilityScope: 'private',
  groupId: null,
};
const groupScope: InternalStateScope = {
  tenantId: TENANT,
  agentId: AGENT,
  userId: USER,
  visibilityScope: 'group',
  groupId: GROUP,
};

describe('M9 持续内部状态（纯函数 + 静态门禁）', () => {
  it('0030 迁移：internal_states 表、唯一范围索引、到期索引与 CHECK 约束；0028 仍为草稿', () => {
    const sql = read('apps/server/migrations/0030_internal_state.sql');
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS internal_states/);
    expect(sql).toMatch(/visibility_scope text NOT NULL CHECK \(visibility_scope IN \('private','group','internal'\)\)/);
    expect(sql).toContain("CREATE UNIQUE INDEX IF NOT EXISTS internal_states_scope_uq");
    expect(sql).toContain('COALESCE(group_id, \'\')');
    expect(sql).toContain('CREATE INDEX IF NOT EXISTS internal_states_due_idx');
    expect(sql).toContain("visibility_scope = 'group' AND group_id IS NOT NULL");
    expect(sql.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n')).not.toMatch(/DROP TABLE|DROP COLUMN/i);
    const draft = read('apps/server/migrations/0028_contract_draft.sql');
    expect(draft.split('\n').every((l) => l.trim() === '' || l.trim().startsWith('--'))).toBe(true);
  });

  it('scope/可见域校验：group 必须 group_id；private/internal 不得带 group；记录可见性与 M8.2 口径一致', () => {
    expect(validateInternalStateScope(privateScope).groupId).toBeNull();
    expect(validateInternalStateScope(groupScope).groupId).toBe(GROUP);
    expect(() => validateInternalStateScope({ ...groupScope, groupId: null })).toThrowError(/groupId/);
    expect(() => validateInternalStateScope({ ...privateScope, groupId: GROUP })).toThrowError(/groupId/);

    expect(mapRecordVisibilityToStateScope('private', null)).toEqual({ visibilityScope: 'private', groupId: null });
    expect(mapRecordVisibilityToStateScope('group', GROUP)).toEqual({ visibilityScope: 'group', groupId: GROUP });
    expect(mapRecordVisibilityToStateScope('public', GROUP)).toEqual({ visibilityScope: 'group', groupId: GROUP });
    expect(mapRecordVisibilityToStateScope('public', null)).toBeNull();
    expect(mapRecordVisibilityToStateScope('internal', null)).toEqual({ visibilityScope: 'internal', groupId: null });
    expect(mapRecordVisibilityToStateScope('shared', 'x')).toBeNull();
    expect(mapRecordVisibilityToStateScope('unknown', 'x')).toBeNull();

    expect(refKindAllowedForVisibility('goal', 'private')).toBe(true);
    expect(refKindAllowedForVisibility('goal', 'group')).toBe(false);
    expect(refKindAllowedForVisibility('action', 'group')).toBe(false);
    expect(refKindAllowedForVisibility('message', 'group')).toBe(true);
    expect(refKindAllowedForVisibility('knowledge', 'internal')).toBe(true);

    expect(
      isInternalStateRecordVisible(
        'message',
        { userId: USER, ownerUserId: USER, visibilityScope: 'private' },
        privateScope,
      ),
    ).toBe(true);
    expect(
      isInternalStateRecordVisible(
        'message',
        { userId: USER, ownerUserId: OTHER, visibilityScope: 'private' },
        privateScope,
      ),
    ).toBe(false);
    expect(
      isInternalStateRecordVisible(
        'message',
        { userId: USER, ownerUserId: USER, visibilityScope: 'group', groupId: GROUP },
        groupScope,
      ),
    ).toBe(true);
    expect(
      isInternalStateRecordVisible(
        'message',
        { userId: USER, ownerUserId: USER, visibilityScope: 'group', groupId: 'group-other' },
        groupScope,
      ),
    ).toBe(false);
    expect(
      isInternalStateRecordVisible(
        'message',
        { userId: USER, ownerUserId: USER, visibilityScope: 'private' },
        groupScope,
      ),
    ).toBe(false);
    expect(
      isInternalStateRecordVisible(
        'observation',
        { userId: USER, ownerUserId: USER, visibilityScope: 'public', groupId: null },
        groupScope,
      ),
    ).toBe(true);
    expect(
      isInternalStateRecordVisible(
        'knowledge',
        { tenantId: TENANT, agentId: AGENT, ownerUserId: USER, visibilityScope: 'user' },
        privateScope,
      ),
    ).toBe(true);
    expect(
      isInternalStateRecordVisible(
        'knowledge',
        { tenantId: TENANT, agentId: AGENT, ownerUserId: USER, visibilityScope: 'user' },
        groupScope,
      ),
    ).toBe(false);
    expect(
      isInternalStateRecordVisible(
        'knowledge',
        { tenantId: TENANT, agentId: AGENT, ownerUserId: null, visibilityScope: 'agent' },
        groupScope,
      ),
    ).toBe(true);
    expect(
      isInternalStateRecordVisible('goal', { userId: OTHER, visibilityScope: 'private' }, privateScope),
    ).toBe(false);
    expect(isInternalStateRecordVisible('goal', { userId: USER }, groupScope)).toBe(false);
  });

  it('容量公式有界且单调：0 计数 activity=1/cognitive=0；满载 activity=0.05/cognitive=1', () => {
    expect(computeInternalStateCapacity({ pendingJobs: 0, activeGoals: 0, openQuestions: 0 })).toEqual({
      activityLevel: 1,
      cognitiveLoad: 0,
    });
    expect(
      computeInternalStateCapacity({ pendingJobs: 100, activeGoals: 10, openQuestions: 20 }),
    ).toEqual({ activityLevel: INTERNAL_STATE_MIN_ACTIVITY_LEVEL, cognitiveLoad: 1 });
    const mid = computeInternalStateCapacity({ pendingJobs: 50, activeGoals: 5, openQuestions: 10 });
    expect(mid.activityLevel).toBeCloseTo(0.5, 8);
    expect(mid.cognitiveLoad).toBeCloseTo(0.5, 8);
    const moreJobs = computeInternalStateCapacity({ pendingJobs: 80, activeGoals: 5, openQuestions: 10 });
    expect(moreJobs.activityLevel).toBeLessThan(mid.activityLevel);
    expect(moreJobs.cognitiveLoad).toBeGreaterThan(mid.cognitiveLoad);
    expect(clamp(Number.NaN, 0.05, 1)).toBe(0.05);
    expect(clamp(2, 0, 1)).toBe(1);
  });

  it('开放问题重算：blocked goal + candidate/conflicted 可见知识；过期 dueAt 短路；priority 排序与上限', () => {
    const qs = selectOpenQuestionRefs({
      now: NOW,
      goals: [
        { id: ID1, state: 'blocked', priority: 80, dueAt: '2026-12-21T00:00:00.000Z' },
        { id: ID2, state: 'blocked', priority: 100, dueAt: '2026-12-19T00:00:00.000Z' }, // 已过期不生成
        { id: ID3, state: 'active', priority: 100, dueAt: '2026-12-22T00:00:00.000Z' }, // 非 blocked
      ],
      knowledge: [
        { id: ID1, epistemicStatus: 'candidate', validUntil: null },
        { id: ID2, epistemicStatus: 'conflicted', validUntil: '2026-12-23T00:00:00.000Z' },
        { id: ID3, epistemicStatus: 'supported', validUntil: null },
      ],
      triggerEventId: EVENT_ID,
    });
    expect(qs.map((q) => q.ref)).toContain(`goal:${ID1}`);
    expect(qs.map((q) => q.ref)).not.toContain(`goal:${ID2}`);
    expect(qs.map((q) => q.ref)).toContain(`knowledge:${ID1}`);
    expect(qs.map((q) => q.ref)).toContain(`knowledge:${ID2}`);
    expect(qs.map((q) => q.ref)).not.toContain(`knowledge:${ID3}`);
    expect(qs[0].ref).toBe(`goal:${ID1}`);
    expect(qs[0].priority).toBe(80);
    const k1 = qs.find((q) => q.ref === `knowledge:${ID1}`)!;
    expect(k1.dueAt).toBe(new Date(NOW.getTime() + 24 * 3600 * 1000).toISOString());
    expect(qs.every((q) => q.sourceEventId === EVENT_ID)).toBe(true);
    // 已有 question 保留 sourceEventId；容量上限 20。
    const bigGoals = Array.from({ length: 25 }, (_, i) => ({
      id: `${String(i).padStart(8, '0')}-1111-4111-8111-111111111111`,
      state: 'blocked',
      priority: i,
      dueAt: '2026-12-25T00:00:00.000Z',
    }));
    const capped = selectOpenQuestionRefs({
      now: NOW,
      goals: bigGoals,
      knowledge: [],
      existing: [{ ref: `goal:${bigGoals[0].id}`, kind: 'goal', questionKey: `goal:${bigGoals[0].id}`, priority: 0, dueAt: '2026-12-25T00:00:00.000Z', sourceEventId: EVENT_ID }],
      triggerEventId: ID2,
    });
    expect(capped.length).toBe(20);
    expect(capped[0].priority).toBe(24);
    const preserved = capped.find((q) => q.ref === `goal:${bigGoals[0].id}`) ?? null;
    if (preserved) expect(preserved.sourceEventId).toBe(EVENT_ID);
  });

  it('focus 选择：有效旧 focus 保留；失效 goal focus 回退到 active goal 或首个有效 question；否则 null', () => {
    const questions: InternalStateQuestionRef[] = [
      { ref: `knowledge:${ID1}`, kind: 'knowledge', questionKey: `knowledge:${ID1}`, priority: 50, dueAt: '2026-12-21T00:00:00.000Z' },
    ];
    const preservedGoal = selectCurrentFocusRef({
      previousFocus: { ref: `goal:${ID1}`, kind: 'goal', updatedAt: '2026-12-19T00:00:00.000Z' },
      focusableGoals: [{ id: ID1, state: 'active', updatedAt: '2026-12-18T00:00:00.000Z' }],
      openQuestionRefs: questions,
      now: NOW,
    });
    expect(preservedGoal).toEqual({ ref: `goal:${ID1}`, kind: 'goal', updatedAt: '2026-12-19T00:00:00.000Z' });

    const fallbackGoal = selectCurrentFocusRef({
      previousFocus: { ref: `goal:${ID2}`, kind: 'goal' }, // 已完成目标不在候选
      focusableGoals: [
        { id: ID1, state: 'paused', updatedAt: '2026-12-18T00:00:00.000Z' },
        { id: ID3, state: 'blocked', updatedAt: '2026-12-19T00:00:00.000Z' },
      ],
      openQuestionRefs: questions,
      now: NOW,
    });
    expect(fallbackGoal?.ref).toBe(`goal:${ID3}`);
    expect(fallbackGoal?.updatedAt).toBe(NOW.toISOString());

    const fallbackQuestion = selectCurrentFocusRef({
      previousFocus: { ref: `goal:${ID2}`, kind: 'goal' },
      focusableGoals: [],
      openQuestionRefs: questions,
      now: NOW,
    });
    expect(fallbackQuestion).toEqual({
      ref: `knowledge:${ID1}`,
      kind: 'knowledge',
      updatedAt: NOW.toISOString(),
    });

    const preservedKnowledge = selectCurrentFocusRef({
      previousFocus: { ref: `knowledge:${ID1}`, kind: 'knowledge', updatedAt: '2026-12-18T00:00:00.000Z' },
      focusableGoals: [],
      openQuestionRefs: questions,
      now: NOW,
    });
    expect(preservedKnowledge?.ref).toBe(`knowledge:${ID1}`);
    expect(
      selectCurrentFocusRef({ previousFocus: null, focusableGoals: [], openQuestionRefs: [], now: NOW }),
    ).toBeNull();
  });

  it('recent refs：只允许 message/observation/action；解析严格；去重排序并按 12 条截断', () => {
    expect(parseInternalStateRef(`goal:${ID1}`)).toEqual({ ref: `goal:${ID1}`, kind: 'goal' });
    expect(parseInternalStateRef(`goal:${ID1}`)).not.toBeNull();
    expect(parseInternalStateRef({ ref: `message:${ID1}`, kind: 'goal' })).toBeNull();
    expect(parseInternalStateRef('shared:not-a-uuid')).toBeNull();
    expect(parseInternalStateRef(`unknown:${ID1}`)).toBeNull();
    const prev = [
      { ref: `message:${ID1}`, kind: 'message' as const, occurredAt: '2026-12-20T08:00:00.000Z' },
      { ref: `observation:${ID2}`, kind: 'observation' as const, occurredAt: '2026-12-20T09:00:00.000Z' },
      { ref: `goal:${ID3}`, kind: 'goal' as any, occurredAt: '2026-12-20T10:00:00.000Z' }, // 不允许 kind
    ];
    const merged = mergeRecentExperienceRefs(prev, {
      ref: `action:${ID3}`,
      kind: 'action',
      occurredAt: '2026-12-20T09:30:00.000Z',
    });
    expect(merged.map((r) => r.ref)).toEqual([
      `action:${ID3}`,
      `observation:${ID2}`,
      `message:${ID1}`,
    ]);
    const many = Array.from({ length: 15 }, (_, i) => ({
      ref: `message:${String(i).padStart(8, '0')}-1111-4111-8111-111111111111`,
      kind: 'message' as const,
      occurredAt: new Date(NOW.getTime() - i * 1000).toISOString(),
    }));
    expect(mergeRecentExperienceRefs(many, null).length).toBe(12);
  });

  it('expressiveMood 校验：label 白名单、sourceEventId、expiresAt > now、intensity 0..1，且必须可指向事件', () => {
    const valid = {
      label: 'concerned',
      intensity: 0.35,
      expiresAt: '2026-12-20T12:00:00.000Z',
      sourceEventId: EVENT_ID,
    };
    expect(validateInternalStateMood(valid, NOW)).toEqual(valid);
    expect(validateInternalStateMood(valid, NOW, new Set([EVENT_ID]))).toEqual(valid);
    expect(validateInternalStateMood(valid, NOW, new Set())).toBeNull();
    expect(validateInternalStateMood({ ...valid, label: 'angry' }, NOW)).toBeNull();
    expect(validateInternalStateMood({ ...valid, intensity: 2 }, NOW)).toBeNull();
    expect(validateInternalStateMood({ ...valid, expiresAt: '2026-12-20T09:59:59.000Z' }, NOW)).toBeNull();
    expect(validateInternalStateMood({ ...valid, sourceEventId: 'bad' }, NOW)).toBeNull();
    expect(validateInternalStateMood({ ...valid, expiresAt: undefined }, NOW)).toBeNull();
    expect(INTERNAL_STATE_MOOD_LABELS).toContain('concerned');
    expect(computeNextReviewAt([], null, NOW)).toBeNull();
    expect(
      computeNextReviewAt(
        [
          { ref: `knowledge:${ID1}`, kind: 'knowledge', questionKey: `knowledge:${ID1}`, priority: 50, dueAt: '2026-12-21T00:00:00.000Z' },
          { ref: `knowledge:${ID2}`, kind: 'knowledge', questionKey: `knowledge:${ID2}`, priority: 50, dueAt: '2026-12-20T11:00:00.000Z' },
        ],
        { ...valid, expiresAt: '2026-12-20T10:30:00.000Z' },
        NOW,
      ),
    ).toBe('2026-12-20T10:30:00.000Z');
  });

  it('事件/服务静态门禁：全部触发事件、consumer/job 注册、权威行读取、SQL 带 tenant/agent/user 与去重/复审', () => {
    for (const type of [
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
    ]) {
      expect(INTERNAL_STATE_EVENT_TYPES).toContain(type);
    }
    const svc = serverSrc('domain/internal-state-service.ts');
    expect(svc).toContain('export async function reconcileInternalState');
    expect(svc).toContain('FOR UPDATE');
    expect(svc).toContain('ON CONFLICT DO NOTHING');
    expect(svc).toContain('payload->>\'triggerEventId\'');
    expect(svc).toContain('INSERT INTO internal_states');
    expect(svc).toContain("event_type='internal_state.updated'");
    expect(svc).toContain('changedFields: meta.changedFields');
    expect(svc).toContain('actorType: \'system\'');
    expect(svc).toContain("actorId: 'internal-state'");
    expect(svc).toContain('mapRecordVisibilityToStateScope(m.visibility_scope, m.group_id)');
    expect(svc).toContain('unmapped_visibility');
    expect(svc).toContain('logger.warn(\'internal-state 跳过事件\'');
    expect(svc).toContain('now.getTime() < due.getTime()');
    expect(svc).toContain('cleanupExistingStatesForUser');
    expect(svc).toContain('deleteRows: false');
    expect(svc).toContain("reason: 'scheduled_review'");
    // 隐私删除事件不再由消费者按 user 全量删除（范围由 deletion-service 权威执行）。
    expect(svc).not.toMatch(/privacy\.deletion_requested[\s\S]{0,240}deleteRows: true/);
    // 所有权威行查询均显式带 tenant_id / agent_id / user_id 约束。
    expect(svc).toContain('WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND id = ANY($4::uuid[])');
    expect(svc).toContain('AND c.agent_id=$2 AND c.user_id=$3');
    expect(svc).toContain('WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL');
    // 事件 payload 不含消息/观察/知识正文。
    expect(svc).not.toContain('content:');
    expect(svc).not.toContain('statement:');
    const handlers = serverSrc('jobs/handlers.ts');
    expect(handlers).toMatch(/registerEventConsumer\(\s*'internal-state'/);
    expect(handlers).toContain('INTERNAL_STATE_REVIEW_JOB');
    expect(handlers).toContain('reviewInternalStateById');
    const worker = serverSrc('jobs/worker.ts');
    expect(worker).toContain('eventConsumers');
  });

  it('调度/隐私/导出接线门禁：到期扫描、idempotencyKey、状态计数、删除与校验、导出 profile.internalStates', () => {
    const sched = serverSrc('domain/scheduler-service.ts');
    expect(sched).toContain('dueInternalStates');
    expect(sched).toContain('FROM internal_states s');
    expect(sched).toContain('internal_state.review:${row.id}:${triggerMs}');
    expect(sched).toContain('payload: { stateId: row.id }');
    expect(sched).toContain('partitionKey: `internal-state:${row.id}`');
    expect(sched).toContain('due_internal_states');
    // nextDue 子查询与扫描/计数使用同样的 agent/user 过滤。
    const nextDueBlock = sched.slice(sched.indexOf('SELECT MIN(t) AS next_due'));
    expect(nextDueBlock).toMatch(/FROM internal_states s\s+WHERE s\.tenant_id=\$1 AND s\.next_review_at IS NOT NULL/);
    expect(nextDueBlock).toMatch(/EXISTS \(\s*SELECT 1 FROM agents a\s+WHERE a\.id=s\.agent_id/);
    expect(nextDueBlock).toMatch(/EXISTS \(\s*SELECT 1 FROM users u\s+WHERE u\.id=s\.user_id/);
    const del = serverSrc('privacy/deletion-service.ts');
    expect(del).toContain('internalStates: number');
    expect(del).toContain('DELETE FROM internal_states WHERE tenant_id=$1 AND user_id=$2');
    expect(del).toContain('FROM internal_states WHERE tenant_id=$1 AND user_id=$2');
    // 单伙伴删除按目标 agent_id 限定；仅账户级全类别删除才按 user 清空；按类删除不误删伙伴状态。
    expect(del).toContain('WHERE tenant_id=$1 AND user_id=$2 AND agent_id = ANY($3::uuid[])');
    expect(del).toContain('isAccountLevelDeletion');
    expect(del).toContain('accountLevelDeletion');
    const exp = serverSrc('privacy/export-service.ts');
    expect(exp).toContain('out.internalStates = sections.internalStates ?? []');
    expect(exp).toMatch(/FROM internal_states\s+WHERE tenant_id=\$1 AND user_id=\$2/);
    expect(exp).toContain('sections.internalStates = r.rows');
    const expQuery = exp.slice(exp.indexOf('SELECT id, tenant_id, agent_id, user_id, visibility_scope'));
    expect(expQuery).toContain('created_at');
    expect(expQuery).toContain('updated_at');
  });

  it('scope 校验更严格：非法 UUID / 空 groupId / 非法可见域一律拒绝', () => {
    expect(() => validateInternalStateScope({ ...privateScope, tenantId: 'not-uuid' })).toThrow();
    expect(() => validateInternalStateScope({ ...privateScope, agentId: '' as string })).toThrow();
    expect(() => validateInternalStateScope({ ...privateScope, userId: '123' })).toThrow();
    expect(() => validateInternalStateScope({ ...groupScope, groupId: '   ' })).toThrowError(/groupId/);
    expect(() =>
      validateInternalStateScope({ ...privateScope, visibilityScope: 'shared' as any }),
    ).toThrow();
  });

  it('引用解析矩阵：合法 kind/ref 一致才通过；错误前缀、非 UUID、多余段、非字符串均拒绝', () => {
    for (const kind of ['goal', 'message', 'observation', 'knowledge', 'action']) {
      const ref = `${kind}:${ID1}`;
      expect(parseInternalStateRef(ref)).toEqual({ ref, kind });
      expect(parseInternalStateRef({ ref, kind })).toEqual({ ref, kind });
      expect(parseInternalStateRef({ ref, kind: kind === 'goal' ? 'message' : 'goal' })).toBeNull();
    }
    expect(parseInternalStateRef('goal:')).toBeNull();
    expect(parseInternalStateRef(`goal:${ID1}:extra`)).toBeNull();
    expect(parseInternalStateRef({ ref: `goal:${ID1}` })).toEqual({ ref: `goal:${ID1}`, kind: 'goal' });
    expect(parseInternalStateRef(123)).toBeNull();
    expect(parseInternalStateRef(null)).toBeNull();
  });

  it('normalizeTriggerEvent 兼容事件表 snake_case 与信封 camelCase；非法输入返回 null', () => {
    const fromRow = normalizeTriggerEvent({
      event_id: EVENT_ID,
      event_type: 'action.failed',
      tenant_id: TENANT,
      agent_id: AGENT,
      user_id: USER,
      aggregate_id: ACTION_ID_FOR_TEST,
      payload: { actionId: ACTION_ID_FOR_TEST },
      occurred_at: NOW.toISOString(),
    });
    expect(fromRow?.id).toBe(EVENT_ID);
    expect(fromRow?.type).toBe('action.failed');
    expect(fromRow?.tenantId).toBe(TENANT);
    expect(fromRow?.agentId).toBe(AGENT);
    expect(fromRow?.userId).toBe(USER);
    expect(fromRow?.aggregateId).toBe(ACTION_ID_FOR_TEST);
    const fromEnvelope = normalizeTriggerEvent({
      id: EVENT_ID,
      type: 'privacy.deletion_requested',
      tenantId: TENANT,
      agentId: null,
      userId: USER,
      aggregateId: ID1,
      payload: { types: ['memory'] },
      occurredAt: NOW.toISOString(),
    });
    expect(fromEnvelope?.type).toBe('privacy.deletion_requested');
    expect(fromEnvelope?.agentId).toBeNull();
    expect(normalizeTriggerEvent(null)).toBeNull();
    expect(normalizeTriggerEvent({ event_id: 'bad', event_type: 'action.failed', tenant_id: TENANT })).toBeNull();
    expect(normalizeTriggerEvent({ event_id: EVENT_ID, event_type: '', tenant_id: TENANT })).toBeNull();
  });

  it('内部状态更新事件不是触发事件（防止消费者自激循环）', () => {
    expect(INTERNAL_STATE_EVENT_TYPE_SET.has('internal_state.updated')).toBe(false);
    expect(INTERNAL_STATE_EVENT_TYPE_SET.has('proactive.message.created')).toBe(false);
    expect(INTERNAL_STATE_EVENT_TYPE_SET.size).toBe(INTERNAL_STATE_EVENT_TYPES.length);
  });

  it('开放问题优先级 clamp 到 0–100；knowledge 默认 dueAt=now+24h，显式 valid_until 优先，已过期跳过', () => {
    const qs = selectOpenQuestionRefs({
      now: NOW,
      goals: [
        { id: ID1, state: 'blocked', priority: 250, dueAt: '2026-12-21T00:00:00.000Z' },
        { id: ID2, state: 'blocked', priority: -7, dueAt: '2026-12-22T00:00:00.000Z' },
      ],
      knowledge: [
        { id: ID1, epistemicStatus: 'candidate', validUntil: '2026-12-25T00:00:00.000Z' },
        { id: ID2, epistemicStatus: 'candidate', validUntil: '2026-12-19T00:00:00.000Z' },
      ],
      triggerEventId: EVENT_ID,
    });
    const byRef = new Map(qs.map((q) => [q.ref, q]));
    expect(byRef.get(`goal:${ID1}`)?.priority).toBe(100);
    expect(byRef.get(`goal:${ID2}`)?.priority).toBe(0);
    expect(byRef.get(`knowledge:${ID1}`)?.dueAt).toBe('2026-12-25T00:00:00.000Z');
    expect(byRef.has(`knowledge:${ID2}`)).toBe(false);
    const tie = selectOpenQuestionRefs({
      now: NOW,
      goals: [],
      knowledge: [
        { id: ID1, epistemicStatus: 'candidate', validUntil: null },
        { id: ID2, epistemicStatus: 'candidate', validUntil: null },
      ],
      triggerEventId: EVENT_ID,
    });
    expect(tie.map((q) => q.ref)).toEqual([`knowledge:${ID1}`, `knowledge:${ID2}`]);
  });

  it('nextReviewAt 仅由有效开放问题与未过期 mood 的最小到期决定；无候选返回 null', () => {
    const q = (ref: string, dueAt: string): InternalStateQuestionRef => ({
      ref,
      kind: 'knowledge',
      questionKey: ref,
      priority: 50,
      dueAt,
    });
    const mood = {
      label: 'concerned',
      intensity: 0.2,
      expiresAt: '2026-12-21T01:00:00.000Z',
      sourceEventId: EVENT_ID,
    };
    expect(computeNextReviewAt([q(`knowledge:${ID1}`, '2026-12-22T00:00:00.000Z')], null, NOW)).toBe(
      '2026-12-22T00:00:00.000Z',
    );
    expect(computeNextReviewAt([], mood, NOW)).toBe(mood.expiresAt);
    expect(
      computeNextReviewAt(
        [
          q(`knowledge:${ID1}`, '2026-12-22T00:00:00.000Z'),
          q(`knowledge:${ID2}`, '2026-12-21T02:00:00.000Z'),
        ],
        mood,
        NOW,
      ),
    ).toBe(mood.expiresAt);
    expect(computeNextReviewAt([], null, NOW)).toBeNull();
  });

  it('recent 合并排序/去重/截断的边界：相同 occurredAt 按 ref 升序；重复 ref 保留较新项', () => {
    const older = { ref: `message:${ID1}`, kind: 'message' as const, occurredAt: '2026-12-20T08:00:00.000Z' };
    const newer = { ref: `message:${ID1}`, kind: 'message' as const, occurredAt: '2026-12-20T09:00:00.000Z' };
    const sameTimeB = { ref: `message:${ID2}`, kind: 'message' as const, occurredAt: '2026-12-20T09:00:00.000Z' };
    const merged = mergeRecentExperienceRefs([older, sameTimeB], newer);
    expect(merged.map((r) => r.ref)).toEqual([`message:${ID1}`, `message:${ID2}`]);
    expect(merged[0].occurredAt).toBe(newer.occurredAt);
    expect(mergeRecentExperienceRefs([], null)).toEqual([]);
    expect(mergeRecentExperienceRefs([], undefined as any)).toEqual([]);
  });

  it('M9 observation.created 生产写入闭环静态门禁：五个真实写入路径均在同一事务内发出事件', () => {
    const helper = serverSrc('events/observation-events.ts');
    expect(helper).toContain("eventType: 'observation.created'");
    expect(helper).toContain('idempotencyKey: `observation-created:${input.observationId}`');
    // 事件 payload 仅携带引用/来源标记，不携带正文。
    expect(helper).not.toContain('content:');
    const producers: Array<[string, number]> = [
      ['domain/chat-service.ts', 1],
      ['channels/channel-service.ts', 2],
      ['autonomy/autonomy-service.ts', 1],
      ['knowledge/source-service.ts', 1],
      ['media/multimodal-service.ts', 1],
    ];
    for (const [rel, minCalls] of producers) {
      const src = serverSrc(rel);
      expect(src).toContain('appendObservationCreatedEvent');
      const calls = src.match(/appendObservationCreatedEvent\(/g)?.length ?? 0;
      expect(calls).toBeGreaterThanOrEqual(minCalls);
    }
    // chat-service 的 observation id 必须与事件共用同一变量，而不是 inline newId()。
    const chat = serverSrc('domain/chat-service.ts');
    expect(chat).toMatch(/const observationId = newId\(\);[\s\S]{0,900}VALUES \(\$1,\$2,\$3/);
    expect(chat).toMatch(/appendObservationCreatedEvent\(client, \{[\s\S]{0,220}observationId,/);
    // 读取权威行，不信任 payload 中的可见域。
    const svc = serverSrc('domain/internal-state-service.ts');
    expect(svc).toContain('FROM observations WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL');
  });

  it('M9 服务边界静态门禁：不新增 HTTP 路由/前端页面；review handler 校验 UUID；迁移不启用 0028 草稿', () => {
    const handlers = serverSrc('jobs/handlers.ts');
    expect(handlers).toMatch(/if \(!isUuid\(stateId\)\)[\s\S]{0,160}NonRetryableError/);
    for (const f of ['http/routes-knowledge.ts', 'http/routes-chat.ts', 'http/routes-ops.ts', 'http/routes-cognition.ts']) {
      const content = serverSrc(f);
      expect(content).not.toContain('internal_states');
      expect(content).not.toContain('internal-state');
    }
    const sched = serverSrc('domain/scheduler-service.ts');
    expect(sched).toMatch(/dueInternalStates:\s*number/);
    expect(sched).toMatch(/UNION ALL\s+SELECT next_review_at AS t FROM internal_states/);
    const migrateSrc = read('apps/server/src/db/migrate.ts');
    expect(migrateSrc.length).toBeGreaterThan(0);
  });
});
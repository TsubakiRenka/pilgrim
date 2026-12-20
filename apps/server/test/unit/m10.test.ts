import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MOTIVATION_KINDS,
  MOTIVATION_STRATEGY_FAILURE_LIMIT,
  MOTIVATION_TERMINAL_COOLDOWN_DAYS,
  MOTIVATION_TRANSITIONS,
  buildCommitmentQuestion,
  buildQuestionKey,
  buildStrategyQuestion,
  buildUncertaintyQuestion,
  buildUserRequestQuestion,
  commitmentEvidenceRef,
  computeEvidenceVersion,
  computeEvidenceVersionWithMeta,
  defaultStopCondition,
  goalMappingForMotivation,
  isAllowedEvidenceRef,
  isAllowedMotivationTransition,
  isDueWithinCommitmentWindow,
  isTerminalMotivationState,
  isWithinTerminalCooldown,
  normalizeEvidenceRefs,
  normalizeQuestionText,
  parseActiveCommitments,
} from '../../src/domain/motivation-rules.js';
import {
  MOTIVATION_EVENT_TYPES,
  MOTIVATION_EVENT_TYPE_SET,
  MOTIVATION_EVALUATE_JOB,
  MOTIVATION_LINK_JOB,
  MOTIVATION_REVIEW_JOB,
} from '../../src/domain/motivation-service.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n');
const serverSrc = (rel: string) => readFileSync(join(root, 'apps/server/src', rel), 'utf8').replace(/\r\n/g, '\n');

const NOW = new Date('2026-12-20T10:00:00.000Z');
const REL = '11111111-1111-4111-8111-111111111111';
const ID = '22222222-2222-4222-8222-222222222222';
const ID2 = '33333333-3333-4333-8333-333333333333';

describe('M10 动机引擎（纯规则 + 静态门禁）', () => {
  it('0031 迁移：表、活跃唯一索引、到期/目标索引、范围约束与 goals 枚举扩展；0028 仍为草稿', () => {
    const sql = read('apps/server/migrations/0031_motivation_engine.sql');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS motivation_candidates');
    for (const col of [
      'visibility_scope',
      'group_id',
      'motivation',
      'initiated_by',
      'question',
      'question_key',
      'evidence_refs',
      'evidence_version',
      'stop_condition',
      'state',
      'priority',
      'goal_id',
      'trigger_event_id',
      'review_deadline',
      'version',
    ]) {
      expect(sql).toContain(col);
    }
    expect(sql).toContain('motivation_candidates_active_uidx');
    expect(sql).toContain("COALESCE(group_id, '')");
    expect(sql).toContain("WHERE state IN ('candidate','linked','deferred')");
    expect(sql).toContain('motivation_candidates_due_idx');
    expect(sql).toContain('motivation_candidates_goal_idx');
    expect(sql).toContain("visibility_scope = 'group' AND group_id IS NOT NULL");
    expect(sql).toContain("char_length(question) >= 1 AND char_length(question) <= 300");
    expect(sql).toContain('next_review_at timestamptz NOT NULL');
    expect(sql).toContain('review_deadline timestamptz NOT NULL');
    expect(sql).toMatch(/DROP CONSTRAINT IF EXISTS goals_motivation_check/);
    expect(sql).toMatch(/ADD CONSTRAINT goals_motivation_check/);
    for (const m of [
      'curiosity',
      'identity',
      'user_request',
      'relationship',
      'maintenance',
      'uncertainty_reduction',
      'interest_exploration',
      'commitment',
      'strategy_improvement',
    ]) {
      expect(sql).toContain(`'${m}'`);
    }
    const nonComment = sql
      .split('\n')
      .filter((l) => !l.trim().startsWith('--'))
      .join('\n');
    expect(nonComment).not.toMatch(/DROP TABLE|DROP COLUMN/i);
    const fixSql = read('apps/server/migrations/0032_motivation_review_constraints.sql');
    expect(fixSql).toContain('DO $$');
    expect(fixSql).toContain('next_review_at IS NULL OR review_deadline IS NULL');
    expect(fixSql).toContain('rows_total');
    expect(fixSql).toContain('RAISE EXCEPTION');
    expect(fixSql).toContain('ALTER COLUMN next_review_at SET NOT NULL');
    expect(fixSql).toContain('ALTER COLUMN review_deadline SET NOT NULL');
    expect(fixSql).not.toMatch(/UPDATE\s+motivation_candidates|DELETE\s+FROM\s+motivation_candidates/i);
    const draft = read('apps/server/migrations/0028_contract_draft.sql');
    expect(draft.split('\n').every((l) => l.trim() === '' || l.trim().startsWith('--'))).toBe(true);
  });

  it('问题规范化与 question_key：NFKC/空白/ASCII 小写/尾标点确定且可复现', () => {
    expect(normalizeQuestionText('  Café  ＡＢＣ，  ')).toBe('café abc');
    expect(normalizeQuestionText('  核对  冲突证据！！ ')).toBe('核对 冲突证据');
    expect(normalizeQuestionText('Keep Mixed中文  Case')).toBe('keep mixed中文  case'.replace(/\s+/g, ' '));
    expect(buildQuestionKey('Hello  World!')).toBe(buildQuestionKey('  hello world  '));
    expect(buildQuestionKey('a')).not.toBe(buildQuestionKey('b'));
    expect(normalizeQuestionText('x'.repeat(400)).length).toBe(300);
    expect(buildUserRequestQuestion('  每周跑步 计划。 ')).toBe('每周跑步 计划');
    expect(buildUncertaintyQuestion('咖啡', '饮用时间')).toBe('核对“咖啡”的“饮用时间”冲突证据');
    expect(buildUncertaintyQuestion(null, null)).toBe('核对冲突知识的证据');
    expect(buildCommitmentQuestion('一起复盘')).toBe('约定到期跟进:一起复盘');
    expect(buildStrategyQuestion('web.fetch_readonly', 2)).toBe(
      '工具 web.fetch_readonly 在 24 小时内失败 2 次,是否需要改进策略',
    );
    const goalScopedStrategy = buildStrategyQuestion('web.fetch_readonly', 2, ID);
    expect(goalScopedStrategy).toBe(
      normalizeQuestionText(`工具 web.fetch_readonly（目标 ${ID}） 在 24 小时内失败 2 次，是否需要改进策略？`),
    );
    expect(goalScopedStrategy).toContain(ID);
    expect(goalScopedStrategy).not.toBe(buildStrategyQuestion('web.fetch_readonly', 2));
  });

  it('证据引用白名单与 evidence_version：只允许约定 token/UUID，排序去重且元数据变化会变版本', () => {
    expect(isAllowedEvidenceRef(ID)).toBe(true);
    expect(isAllowedEvidenceRef(`goal:${ID}`)).toBe(true);
    expect(isAllowedEvidenceRef(`knowledge:${ID}`)).toBe(true);
    expect(isAllowedEvidenceRef(`interest:${ID}`)).toBe(true);
    expect(isAllowedEvidenceRef(`action:${ID}`)).toBe(true);
    expect(isAllowedEvidenceRef(commitmentEvidenceRef(REL, 'c-1'))).toBe(true);
    expect(isAllowedEvidenceRef('knowledge:not-a-uuid')).toBe(false);
    expect(isAllowedEvidenceRef('M10_SECRET_BODY')).toBe(false);
    expect(isAllowedEvidenceRef(`relationship:${REL}`)).toBe(false);

    const refs = normalizeEvidenceRefs([`goal:${ID2}`, ID, `goal:${ID2}`, 'raw body', null]);
    expect(refs).toEqual([`goal:${ID2}`, ID].sort());
    expect(computeEvidenceVersion([ID, `goal:${ID2}`])).toBe(computeEvidenceVersion([`goal:${ID2}`, ID, ID]));
    expect(computeEvidenceVersionWithMeta([`knowledge:${ID}`], ['v:1'])).not.toBe(
      computeEvidenceVersionWithMeta([`knowledge:${ID}`], ['v:2']),
    );
    expect(computeEvidenceVersionWithMeta([`knowledge:${ID}`], ['a', 'b'])).toBe(
      computeEvidenceVersionWithMeta([`knowledge:${ID}`], ['b', 'a']),
    );
  });

  it('状态机：合法迁移与终态无出边；终态 7 天冷却窗口', () => {
    expect(Object.keys(MOTIVATION_TRANSITIONS).sort()).toEqual(
      ['candidate', 'deferred', 'expired', 'linked', 'revoked'].sort(),
    );
    expect(isAllowedMotivationTransition('candidate', 'linked')).toBe(true);
    expect(isAllowedMotivationTransition('candidate', 'expired')).toBe(true);
    expect(isAllowedMotivationTransition('deferred', 'candidate')).toBe(true);
    expect(isAllowedMotivationTransition('linked', 'revoked')).toBe(true);
    expect(isAllowedMotivationTransition('linked', 'candidate')).toBe(false);
    expect(isAllowedMotivationTransition('linked', 'deferred')).toBe(false);
    for (const terminal of ['revoked', 'expired'] as const) {
      expect(isTerminalMotivationState(terminal)).toBe(true);
      expect(MOTIVATION_TRANSITIONS[terminal]).toEqual([]);
      expect(isAllowedMotivationTransition(terminal, 'candidate')).toBe(false);
    }
    expect(MOTIVATION_TERMINAL_COOLDOWN_DAYS).toBe(7);
    expect(isWithinTerminalCooldown(new Date(NOW.getTime() - 6 * 86400_000), NOW)).toBe(true);
    expect(isWithinTerminalCooldown(new Date(NOW.getTime() - 8 * 86400_000), NOW)).toBe(false);
    expect(isWithinTerminalCooldown(new Date(NOW.getTime() + 60_000), NOW)).toBe(false);
  });

  it('commitments 解析：只识别 active 对象条目；忽略字符串/畸形/非 active；24h 窗口严格', () => {
    const raw = [
      '旧字符串约定',
      { id: 'c-active', text: '  周日 复盘 ', dueAt: '2026-12-20T18:00:00.000Z', status: 'active' },
      { id: 'c-title', title: '发周报', dueAt: '2026-12-21T01:00:00.000Z', status: 'active' },
      { id: 'c-done', text: '已完成', dueAt: '2026-12-20T18:00:00.000Z', status: 'completed' },
      { id: 'c-bad-date', text: '坏日期', dueAt: 'not-a-date', status: 'active' },
      { text: '无 id', dueAt: '2026-12-20T18:00:00.000Z', status: 'active' },
      null,
      42,
    ];
    const parsed = parseActiveCommitments(raw);
    expect(parsed.map((c) => c.id)).toEqual(['c-active', 'c-title']);
    expect(parsed[0]!.text).toBe('周日 复盘');
    expect(parsed[0]!.status).toBe('active');
    expect(parseActiveCommitments('not-array')).toEqual([]);
    expect(isDueWithinCommitmentWindow(new Date(NOW.getTime() + 24 * 3600_000), NOW)).toBe(true);
    expect(isDueWithinCommitmentWindow(new Date(NOW.getTime() + 24 * 3600_000 + 1), NOW)).toBe(false);
    expect(isDueWithinCommitmentWindow(NOW, NOW)).toBe(false);
    expect(isDueWithinCommitmentWindow(new Date(NOW.getTime() - 1), NOW)).toBe(false);
  });

  it('动机到 Goal 映射与标准停止条件：五类映射固定、永不自动 active、停止条件有界', () => {
    expect(MOTIVATION_KINDS).toEqual([
      'user_request',
      'uncertainty_reduction',
      'interest_exploration',
      'commitment',
      'strategy_improvement',
    ]);
    expect(goalMappingForMotivation('user_request')).toEqual({
      origin: 'user_request',
      motivation: 'user_request',
      initiatedBy: 'user',
      interestRefs: [],
    });
    expect(goalMappingForMotivation('uncertainty_reduction')).toEqual({
      origin: 'curiosity',
      motivation: 'uncertainty_reduction',
      initiatedBy: 'agent',
      interestRefs: [],
    });
    expect(goalMappingForMotivation('interest_exploration', { interestId: ID })).toEqual({
      origin: 'curiosity',
      motivation: 'interest_exploration',
      initiatedBy: 'agent',
      interestRefs: [ID],
    });
    expect(goalMappingForMotivation('commitment')).toEqual({
      origin: 'relationship',
      motivation: 'commitment',
      initiatedBy: 'system',
      interestRefs: [],
    });
    expect(goalMappingForMotivation('strategy_improvement')).toEqual({
      origin: 'maintenance',
      motivation: 'strategy_improvement',
      initiatedBy: 'agent',
      interestRefs: [],
    });
    expect(MOTIVATION_STRATEGY_FAILURE_LIMIT).toBe(3);
    for (const m of MOTIVATION_KINDS) {
      const stop = defaultStopCondition(m, 'detail');
      expect(stop.length).toBeGreaterThan(0);
      expect(stop.length).toBeLessThanOrEqual(300);
    }
  });

  it('服务静态门禁：只做规则/数据库转换；消费者不吞自己的 motivation.* 事件；只建 proposed Goal', () => {
    const service = serverSrc('domain/motivation-service.ts');
    const rules = serverSrc('domain/motivation-rules.ts');
    const combined = `${service}\n${rules}`;
    expect(combined).not.toMatch(/completeChat|preflightCapability|embedText|fetch\(|https?:\/\//);
    expect(service).not.toContain('interest_profiles');
    expect(service).toContain("'proposed'");
    expect(service).toContain('sourceCandidateId');
    expect(service).toContain('motivation.candidate_created');
    expect(service).toContain('motivation.suppressed_terminal');
    expect(service).toContain('evidence_unresolved');
    expect(service).toContain('goal_budget_exceeded');
    expect(service).toContain('MOTIVATION_LINK_JOB');
    expect(service).toContain('MOTIVATION_REVIEW_JOB');
    expect(service).toContain('MOTIVATION_EVALUATE_JOB');
    expect(service).toContain('resolveGoalEvidenceInTx');
    expect(service).toContain('questionKeyOverride');
    expect(service).toContain('ignored_goal_terminal');
    expect(service).toContain('goal_reused');
    expect(service).toContain('actionGoalId');
    for (const ev of [
      'goal.proposed',
      'goal.activated',
      'goal.paused',
      'goal.completed',
      'goal.cancelled',
      'goal.abandoned',
      'goal.rejected',
      'goal.expired',
      'goal.blocked',
      'knowledge.conflicted',
      'knowledge.evidence_changed',
      'knowledge.supported',
      'knowledge.validated',
      'knowledge.retracted',
      'knowledge.archived',
      'knowledge.deletion_completed',
      'action.failed',
      'relationship.updated',
      'privacy.deletion_completed',
    ]) {
      expect(MOTIVATION_EVENT_TYPES).toContain(ev as never);
    }
    expect([...MOTIVATION_EVENT_TYPE_SET].some((t) => t.startsWith('motivation.'))).toBe(false);
    expect([MOTIVATION_LINK_JOB, MOTIVATION_REVIEW_JOB, MOTIVATION_EVALUATE_JOB]).toEqual([
      'motivation.link',
      'motivation.review',
      'motivation.evaluate',
    ]);
    const handlers = serverSrc('jobs/handlers.ts');
    expect(handlers).toContain("registerEventConsumer(\n  'motivation-engine'");
    expect(handlers).toContain('MOTIVATION_LINK_JOB');
    expect(handlers).toContain('MOTIVATION_REVIEW_JOB');
    expect(handlers).toContain('MOTIVATION_EVALUATE_JOB');
  });

  it('静态门禁：planning 兴趣复审显式写三字段并创建关联候选；重复跳过并审计', () => {
    const planning = serverSrc('domain/planning-service.ts');
    expect(planning).toContain('createInterestExplorationGoalInTx');
    expect(planning).toContain("'interest_exploration'");
    expect(planning).toContain("'agent'");
    expect(planning).toContain('interest_refs');
    expect(planning).toContain('interest:${input.interestId}');
    expect(planning).toContain('motivation.interest_duplicate_skipped');
    expect(planning).toContain('interest_duplicate');
    expect(planning).toContain('existingCandidateId');
    expect(planning).toContain('sourceInterestId');
    expect(planning).toContain('terminal_cooldown');
    expect(planning).toContain('SAVEPOINT motivation_interest_goal');
    expect(planning).toContain('motivation.suppressed_terminal');
  });

  it('静态门禁：scheduler 扫描到期候选与 24h 约定并过滤停用/归档；状态计数含 dueMotivationCandidates', () => {
    const scheduler = serverSrc('domain/scheduler-service.ts');
    expect(scheduler).toContain('MOTIVATION_REVIEW_JOB');
    expect(scheduler).toContain('MOTIVATION_EVALUATE_JOB');
    expect(scheduler).toContain('dueMotivationCandidates');
    expect(scheduler).toContain('dueCommitments');
    expect(scheduler).toContain('parseActiveCommitments');
    expect(scheduler).toContain('isDueWithinCommitmentWindow');
    expect(scheduler).toContain('a.archived_at IS NULL AND a.deleted_at IS NULL');
    expect(scheduler).toContain('u.disabled_at IS NULL');
    expect(scheduler).toContain('due_motivation_candidates');
  });

  it('静态门禁：隐私删除覆盖 agent/账户/定向 goal/knowledge/external_source 与导出字段', () => {
    const del = serverSrc('privacy/deletion-service.ts');
    expect(del).toContain('DELETE FROM motivation_candidates WHERE tenant_id=$1 AND agent_id=$2');
    expect(del).toContain('DELETE FROM motivation_candidates WHERE tenant_id=$1 AND user_id=$2');
    expect(del).toContain("evidence_refs ?| $4::text[]");
    expect(del).toContain("knowledge:${r.id}");
    expect(del).toContain('externalSourceAffectedKnowledgeIds');
    expect(del).toContain('motivationCandidates');
    const exp = serverSrc('privacy/export-service.ts');
    expect(exp).toContain('motivationCandidates');
    expect(exp).toContain('FROM motivation_candidates');
    expect(exp).toContain('WHERE tenant_id=$1 AND user_id=$2');
    const goals = serverSrc('domain/goal-relationship-service.ts');
    expect(goals).toContain('motivation, initiated_by, interest_refs');
    const createBlock = goals.slice(goals.indexOf('export async function createUserGoal'), goals.indexOf('// ---------------- Interests'));
    expect(createBlock).toContain('motivation, initiated_by, interest_refs');
    expect(createBlock).toContain("'user_request','user','[]'::jsonb");
  });

  it('复审契约：知识证据统一校验、阻塞复审推进、策略失败阈值与兴趣 produced=false', () => {
    const service = serverSrc('domain/motivation-service.ts');
    expect(service).toContain('FROM knowledge_evidence e');
    expect(service).toContain('JOIN knowledge_items ki');
    expect(service).toContain('JOIN external_sources s');
    expect(service).toContain("s.source_status='available'");
    expect(service).toContain("ki.epistemic_status NOT IN ('retracted','archived','superseded')");
    expect(service).not.toContain('failureCount >= MOTIVATION_STRATEGY_FAILURE_LIMIT && !existing');
    expect(service).toMatch(/if \(existing && failureCount > MOTIVATION_STRATEGY_FAILURE_LIMIT\)/);
    expect(service).toContain('preservedReason');
    expect(service).toMatch(/nextReviewAt:\s*next/);
    expect(service).toContain("candidate.reason_code === 'evidence_unresolved'");
    const reflection = serverSrc('domain/reflection-service.ts');
    expect(reflection).toContain('FROM knowledge_evidence e');
    expect(reflection).toContain('JOIN knowledge_items ki');
    expect(reflection).toContain('JOIN external_sources s');
    const planning = serverSrc('domain/planning-service.ts');
    expect(planning).toContain('const produced = goalIds.length > 0');
    expect(planning).toContain('INTEREST_GOAL_SKIPPED');
    expect(planning).toContain('computeNextInterestReviewAt(now, countAfter, produced)');
    expect(planning).toContain('produced,');
    expect(service).toContain('MOTIVATION_UNRESOLVED_HORIZON_MS');
    expect(service).toContain('boundedNextReviewAt');
    expect(service).toContain('knowledge.evidence_changed');
    expect(service).toContain('handleKnowledgeEvidenceChanged');
    expect(service).toContain('goal_due_pending');
    expect(service).toContain('goal_missing');
    expect(service).toContain('goal_paused');
    expect(service).toContain('goal_pending');
    expect(service).toContain("goalRow.state === 'proposed' || goalRow.state === 'evaluating'");
    expect(service).toContain('candidate.review_deadline && new Date(candidate.review_deadline).getTime() <= now.getTime()');
    expect(service).toContain("runMotivationLinkJob(\n  tenantId: string,\n  candidateId: string,\n  now: Date = new Date(),");
    expect(service).not.toMatch(/candidate\.review_deadline,\s*\n\s*mapping\.motivation/);
    const knowledge = serverSrc('knowledge/knowledge-service.ts');
    expect(knowledge).toContain("eventType: 'knowledge.evidence_changed'");
    expect(knowledge).toContain('evidence_digest');
    expect(knowledge).toContain('previousEvidenceDigest !== evidenceFingerprint');
    expect(knowledge).toContain('`knowledge-evidence:${id}:${evidenceFingerprint}`');
    expect(knowledge).not.toContain('evidenceTouchedSinceLastValidation');
    expect(knowledge).not.toContain('lastValidatedMs');
    expect(knowledge).toContain('evidenceVersion: evidenceFingerprint');
    const mig33 = read('apps/server/migrations/0033_knowledge_evidence_digest.sql');
    expect(mig33).toContain('ADD COLUMN IF NOT EXISTS evidence_digest text');
    expect(mig33).not.toMatch(/\bUPDATE\b|\bDELETE\b/i);
    expect(serverSrc('jobs/handlers.ts')).toContain('runMotivationLinkJob(job.tenant_id, candidateId, clockNow())');
  });
});

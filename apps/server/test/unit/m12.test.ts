import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  citationDTO,
  messageDTO,
  capabilityTaskTypes,
  exportTypes,
  createExportSchema,
  createResearchQuestionSchema,
  researchQuestionDTOSchema,
  researchStateSchema,
} from '@pilgrim/contracts';
import {
  RESEARCH_STATES,
  RESEARCH_MAX_MESSAGE_CITATIONS,
  RESEARCH_MAX_QUESTION_CITATIONS,
  buildCitations,
  buildSourceSearchTerms,
  canTransitionResearch,
  checkResearchBudget,
  checkResearchModelBudget,
  classifyResearchEvidence,
  defaultMissingEvidence,
  independenceKey,
  isValidResearchJobPayload,
  normalizeResearchQuestion,
  researchJobIdempotencyKey,
  researchQuestionKey,
  researchRunId,
  sanitizeResearchConclusion,
  sanitizeSourceUrl,
  validateDeadlineAt,
  type EvidenceRowLike,
} from '../../src/domain/research-rules.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');
const src = (rel: string) => read(`apps/server/src/${rel}`);
const NOW = new Date('2026-12-20T10:00:00.000Z');

function row(over: Partial<EvidenceRowLike> = {}): EvidenceRowLike {
  return {
    knowledgeId: '11111111-1111-4111-8111-111111111111',
    knowledgeStatus: 'supported',
    statement: '存在支持证据的陈述',
    evidenceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    sourceId: '22222222-2222-4222-8222-222222222222',
    sourceTitle: '来源 A',
    sourceType: 'web',
    sourceUrlRaw: 'https://example.com/a',
    locator: 'sec-1',
    evidenceRole: 'supports',
    independenceGroup: 'grp-1',
    ...over,
  };
}

describe('M12 从疑问到可引用知识（规则 + 契约 + 静态门禁）', () => {
  it('0035 迁移：四表、引用上限/唯一索引/CHECK 与旧迁移/0028 边界', () => {
    const sql = read('apps/server/migrations/0035_research_citations.sql');
    for (const t of ['research_questions', 'research_question_evidence', 'research_steps', 'message_citations']) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${t}`);
    }
    expect(sql).toContain("state IN (\n    'open','researching','answered','conflicted','insufficient','stale','expired','cancelled'\n  )");
    expect(sql).toContain("WHERE state IN ('open','researching','answered','conflicted','insufficient','stale')");
    expect(sql).toContain('UNIQUE (question_id, citation_index)');
    expect(sql).toContain('citation_index integer NOT NULL CHECK (citation_index BETWEEN 1 AND 20)');
    expect(sql).toContain('UNIQUE (run_id, step_no)');
    expect(sql).toContain('UNIQUE (message_id, citation_index)');
    expect(sql).toContain('UNIQUE (message_id, knowledge_evidence_id)');
    expect(sql).toContain("step_kind IN (\n    'search_knowledge','search_sources','evaluate_evidence','generate_answer'\n  )");
    expect(sql).toContain("knowledge_status IN ('supported','validated','conflicted')");
    expect(sql).toContain('rounds_used <= max_rounds');
    expect(sql).toContain('model_calls_used <= max_model_calls');
    // 旧迁移不包含 M12 四表；不启用 0028 草稿。
    for (const m of ['0028_knowledge_extraction_candidates_draft.sql']) {
      // 0028 存在但不得被迁移器/新服务启用；仅确认 0035 不引用它。
      expect(sql).not.toContain('0028_');
      void m;
    }
    for (let i = 1; i <= 34; i++) {
      const dir = read(`apps/server/migrations/${String(i).padStart(4, '0')}_${migrationSuffix(i)}.sql`);
      expect(dir).not.toContain('CREATE TABLE IF NOT EXISTS research_questions');
      expect(dir).not.toContain('CREATE TABLE IF NOT EXISTS message_citations');
    }
    expect(sql.replace(/\r\n/g, '')).not.toContain('\r\n');
    expect(sql.includes('\r')).toBe(false);
  });

  it('契约：research schema/旧消息兼容/capabilities 新增 research_answer', () => {
    expect([...RESEARCH_STATES]).toEqual([
      'open', 'researching', 'answered', 'conflicted', 'insufficient', 'stale', 'expired', 'cancelled',
    ]);
    expect(researchStateSchema.parse('stale')).toBe('stale');
    expect(capabilityTaskTypes).toContain('research_answer');
    expect(exportTypes).toContain('research');
    expect(createExportSchema.parse({ types: ['research'] }).types).toEqual(['research']);
    expect(
      createResearchQuestionSchema.parse({ question: ' Q ', stopCondition: ' stop ' }),
    ).toMatchObject({ question: 'Q', stopCondition: 'stop' });
    expect(() => createResearchQuestionSchema.parse({ question: '', stopCondition: '' })).toThrow();
    expect(() => createResearchQuestionSchema.parse({ question: 'q', stopCondition: 's', maxRounds: 6 })).toThrow();
    expect(() => createResearchQuestionSchema.parse({ question: 'q', stopCondition: 's', maxModelCalls: 4 })).toThrow();
    const oldMsg = messageDTO.parse({
      id: '33333333-3333-4333-8333-333333333333',
      role: 'assistant',
      content: '旧回复',
      meta: {},
      createdAt: '2026-12-20T00:00:00.000Z',
    });
    expect(oldMsg.citations).toEqual([]);
    const cit = citationDTO.parse({
      citationIndex: 1,
      knowledgeId: row().knowledgeId,
      evidenceId: row().evidenceId,
      sourceId: row().sourceId,
      sourceTitle: '来源',
      sourceType: 'web',
      locator: null,
      role: 'support',
      knowledgeStatus: 'supported',
      statement: '陈述',
      sourceUrl: 'https://example.com',
    });
    expect(cit.role).toBe('support');
    expect(researchQuestionDTOSchema.shape.citations).toBeUndefined();
  });

  it('问题规范化与稳定 question_key：大小写/全角/空白一致，不同问题不同', () => {
    expect(normalizeResearchQuestion('  ＡＢＣ   测试？ ')).toBe('abc 测试?');
    expect(researchQuestionKey('  ＡＢＣ   测试？ ')).toBe(researchQuestionKey('abc 测试?'));
    // 全角问号 NFKC 成半角后应一致；不同标点语义保留。
    expect(researchQuestionKey('abc 测试?')).not.toBe(researchQuestionKey('abc 测试。'));
    expect(researchQuestionKey('问题')).toHaveLength(64);
    expect(researchQuestionKey('问题')).toBe(researchQuestionKey('  问题  '));
  });

  it('状态机：合法/非法边与终态约束', () => {
    expect(canTransitionResearch('open', 'researching')).toBe(true);
    expect(canTransitionResearch('researching', 'answered')).toBe(true);
    expect(canTransitionResearch('answered', 'conflicted')).toBe(false);
    expect(canTransitionResearch('answered', 'open')).toBe(true);
    expect(canTransitionResearch('stale', 'open')).toBe(true);
    expect(canTransitionResearch('open', 'cancelled')).toBe(true);
    expect(canTransitionResearch('researching', 'cancelled')).toBe(true);
    expect(canTransitionResearch('expired', 'open')).toBe(false);
    expect(canTransitionResearch('cancelled', 'researching')).toBe(false);
    expect(canTransitionResearch('open', 'answered')).toBe(false);
  });

  it('预算/期限：默认 24h、>now 且 ≤ now+7d；轮次/模型/期限判断', () => {
    const d1 = validateDeadlineAt(undefined, NOW);
    expect(d1.ok && d1.deadline.toISOString()).toBe('2026-12-21T10:00:00.000Z');
    expect(validateDeadlineAt('2026-12-20T09:59:59.000Z', NOW).ok).toBe(false);
    expect(validateDeadlineAt('2026-12-27T10:00:01.000Z', NOW).ok).toBe(false);
    expect(validateDeadlineAt('2026-12-27T10:00:00.000Z', NOW).ok).toBe(true);
    const okExp = new Date(NOW.getTime() + 3600_000);
    expect(checkResearchBudget({ roundsUsed: 2, maxRounds: 3, deadlineAt: okExp, now: NOW })).toEqual({ ok: true });
    expect(checkResearchBudget({ roundsUsed: 3, maxRounds: 3, deadlineAt: okExp, now: NOW })).toEqual({
      ok: false, reasonCode: 'round_budget_exhausted',
    });
    expect(checkResearchBudget({ roundsUsed: 0, maxRounds: 3, deadlineAt: NOW, now: NOW })).toEqual({
      ok: false, reasonCode: 'deadline_exceeded',
    });
    expect(checkResearchModelBudget({ roundsUsed: 1, maxRounds: 3, modelCallsUsed: 1, maxModelCalls: 1, deadlineAt: okExp, now: NOW })).toEqual({
      ok: false, reasonCode: 'model_budget_exhausted',
    });
    expect(checkResearchModelBudget({ roundsUsed: 1, maxRounds: 3, modelCallsUsed: 0, maxModelCalls: 0, deadlineAt: okExp, now: NOW })).toEqual({
      ok: false, reasonCode: 'model_budget_exhausted',
    });
    expect(checkResearchModelBudget({ roundsUsed: 1, maxRounds: 3, modelCallsUsed: 0, maxModelCalls: 1, deadlineAt: okExp, now: NOW })).toEqual({ ok: true });
  });

  it('证据充分/冲突/无证据与独立组去重/候选忽略', () => {
    const e = (id: string, group: string | null, role = 'supports') => ({ id, role, independenceGroup: group });
    // 两个不同 evidence 共用同一 independence_group 只计 1 个独立组。
    const sufficient = classifyResearchEvidence({
      knowledge: [{ id: 'k1', status: 'supported', evidence: [e('e1', 'same'), e('e2', 'same'), e('e3', null)] }],
    });
    expect(sufficient).toMatchObject({ outcome: 'sufficient', supportGroups: 2, refuteGroups: 0 });
    expect(independenceKey({ evidenceId: 'e1', independenceGroup: null })).toBe('e1');
    expect(independenceKey({ evidenceId: 'e1', independenceGroup: 'g' })).toBe('g');
    // candidate 状态不计入证据。
    expect(classifyResearchEvidence({ knowledge: [{ id: 'k2', status: 'candidate', evidence: [e('e9', 'g')] }] }).outcome).toBe('no_evidence');
    // conflicted 状态即使只有支持证据也冲突，且不进入 sufficient。
    expect(classifyResearchEvidence({ knowledge: [{ id: 'k3', status: 'conflicted', evidence: [e('e1', 'g')] }] }).outcome).toBe('conflict');
    // 同一条知识同时含支持/反驳 → conflicted，双方独立组保留计数。
    const both = classifyResearchEvidence({
      knowledge: [{ id: 'k4', status: 'supported', evidence: [e('e1', 's'), e('e2', 'r', 'refutes')] }],
    });
    expect(both).toMatchObject({ outcome: 'conflict', supportGroups: 1, refuteGroups: 1, conflictedKnowledgeIds: ['k4'] });
    // 关联项 contradicts 进入冲突判定。
    const rel = classifyResearchEvidence({
      knowledge: [
        { id: 'k5', status: 'supported', evidence: [e('e1', 's')] },
        { id: 'k6', status: 'supported', evidence: [e('e2', 'r')] },
      ],
      contradictionIds: ['k5'],
    });
    expect(rel.outcome).toBe('conflict');
    expect(rel.conflictedKnowledgeIds).toContain('k5');
    // refutes-only 不能判 sufficient。
    expect(classifyResearchEvidence({ knowledge: [{ id: 'k7', status: 'supported', evidence: [e('e3', 'r', 'refutes')] }] }).outcome).toBe('conflict');
    expect(defaultMissingEvidence({ reasonCode: 'candidate_only', candidateCount: 2, matchedSources: 0 })).toContain('2 条候选');
    expect(defaultMissingEvidence({ reasonCode: 'no_evidence', candidateCount: 0, matchedSources: 2 })).toContain('尚未形成可验证知识');
  });

  it('引用：同一组去重、确定性排序、上限、URL 仅 http/https、不返回 excerpt', () => {
    const k1 = '11111111-1111-4111-8111-111111111111';
    const k2 = '44444444-4444-4444-8444-444444444444';
    const rows: EvidenceRowLike[] = [
      row({ knowledgeId: k2, evidenceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', independenceGroup: 'g2', sourceId: '99999999-9999-4999-8999-999999999999' }),
      row({ knowledgeId: k1, evidenceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', independenceGroup: 'g1' }),
      row({ knowledgeId: k1, evidenceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', independenceGroup: 'g1' }),
      row({ knowledgeId: k1, evidenceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', independenceGroup: 'g-ref', evidenceRole: 'refutes', sourceUrlRaw: 'javascript:alert(1)' }),
    ];
    const built = buildCitations(rows, { max: RESEARCH_MAX_MESSAGE_CITATIONS, knowledgeOrder: [k1, k2] });
    expect(built.map((c) => [c.knowledgeId, c.role, c.evidenceId, c.citationIndex])).toEqual([
      [k1, 'support', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 1],
      [k1, 'refute', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', 2],
      [k2, 'support', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 3],
    ]);
    // 同组两条只保留 evidenceId 最小的一条（稳定与输入顺序无关）。
    const reversed = buildCitations([...rows].reverse(), { max: 10, knowledgeOrder: [k1, k2] });
    expect(reversed.map((c) => c.evidenceId)).toEqual(built.map((c) => c.evidenceId));
    expect(built.find((c) => c.role === 'refute')!.sourceUrl).toBeNull();
    expect(built[0]!.sourceUrl).toBe('https://example.com/a');
    expect(sanitizeSourceUrl('http://example.com/x')).toBe('http://example.com/x');
    expect(sanitizeSourceUrl('file:///etc/passwd')).toBeNull();
    expect(sanitizeSourceUrl('ftp://example.com')).toBeNull();
    expect(sanitizeSourceUrl('not a url')).toBeNull();
    expect(Object.keys(built[0]!)).not.toContain('excerpt');
    // 上限：消息 10、问题 20；超过截断且索引重排 1..max。
    const many = Array.from({ length: 25 }, (_, i) =>
      row({
        evidenceId: `${String(i).padStart(8, '0')}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`,
        independenceGroup: `g-${i}`,
      }),
    );
    const cappedMsg = buildCitations(many, { max: RESEARCH_MAX_MESSAGE_CITATIONS, knowledgeOrder: [k1] });
    expect(cappedMsg).toHaveLength(10);
    expect(cappedMsg.map((c) => c.citationIndex)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(RESEARCH_MAX_QUESTION_CITATIONS).toBe(20);
    expect(buildCitations(many, { max: RESEARCH_MAX_QUESTION_CITATIONS, knowledgeOrder: [k1] })).toHaveLength(20);
    // candidate 无法被构建为引用。
    expect(buildCitations([row({ knowledgeStatus: 'candidate' })], { max: 10 })).toEqual([]);
  });

  it('模型输出清洗：空/超长/含 http(s)/www 判无效；来源搜索词项 ≤10 并转义通配符', () => {
    expect(sanitizeResearchConclusion('  基于支持证据的结论。 ')).toBe('基于支持证据的结论。');
    expect(sanitizeResearchConclusion('')).toBeNull();
    expect(sanitizeResearchConclusion('a'.repeat(4001))).toBeNull();
    expect(sanitizeResearchConclusion('见 https://evil.example')).toBeNull();
    expect(sanitizeResearchConclusion('见 HTTP://evil.example')).toBeNull();
    expect(sanitizeResearchConclusion('见 www.evil.example')).toBeNull();
    const terms = buildSourceSearchTerms('alpha beta 100% under_score \\ slash alpha', 10);
    expect(terms.length).toBeLessThanOrEqual(10);
    expect(terms).toContain('100\\%');
    expect(terms).toContain('under\\_score');
    const many = buildSourceSearchTerms(Array.from({ length: 20 }, (_, i) => `term${i}`).join(' '), 10);
    expect(many).toHaveLength(10);
  });

  it('run_id/幂等键与 payload 白名单', () => {
    const qid = '12345678-1234-4234-8234-123456789abc';
    expect(researchRunId(qid, 1)).toBe(researchRunId(qid, 1));
    expect(researchRunId(qid, 1)).not.toBe(researchRunId(qid, 2));
    expect(researchRunId(qid, 1)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(researchJobIdempotencyKey(qid, 0)).toBe(`research.run:${qid}:r0`);
    expect(researchJobIdempotencyKey(qid, 2)).toBe(`research.run:${qid}:r2`);
    expect(isValidResearchJobPayload({ questionId: qid })).toBe(true);
    expect(isValidResearchJobPayload({ questionId: qid, extra: 1 })).toBe(false);
    expect(isValidResearchJobPayload({})).toBe(false);
    expect(isValidResearchJobPayload(null)).toBe(false);
    expect(isValidResearchJobPayload({ questionId: 'not-uuid' })).toBe(false);
  });

  it('静态门禁：路由/服务/Job/失效传播/聊天/上下文/隐私/前端/文档约束', () => {
    const routes = src('http/routes-research.ts');
    expect(routes).toContain("app.addHook('preHandler', requireAuth)");
    expect(routes).toContain("app.addHook('preHandler', requireCsrf)");
    expect(routes).toContain("ownerOnly(req.auth?.role");
    expect(routes).toContain("app.post('/research/questions'");
    expect(routes).toContain("app.get('/research/questions'");
    expect(routes).toContain("app.get('/research/questions/:id'");
    expect(routes).toContain("app.post('/research/questions/:id/run'");
    expect(routes).toContain("app.post('/research/questions/:id/cancel'");
    expect(routes).toContain("app.delete('/research/questions/:id'");
    expect(src('http/app.ts')).toContain('researchRoutes');

    const svc = src('knowledge/research-service.ts');
    expect(svc).toContain("taskType: 'research'");
    expect(svc).toContain('limit: 8');
    expect(svc).toContain('tokenBudget: 4000');
    expect(svc).toContain("s.source_status='available'");
    expect(svc).toContain('ILIKE ANY($4::text[])');
    expect(svc).toContain("taskType: 'research_answer'");
    expect(svc).toContain("source: 'research.answer'");
    expect(svc).toContain('completeChat(');
    expect(svc).toContain('pg_try_advisory_lock');
    expect(svc).toContain('model_calls_used=model_calls_used+1');
    expect(svc).toContain('research_question_evidence');
    expect(svc).toContain('message_citations');
    expect(svc).toContain('invalidateKnowledgeDependentsInTx');
    expect(svc).toContain('citationInvalidatedAt');
    expect(svc).toContain('researchQuestionKey');
    expect(svc).toContain('researchJobIdempotencyKey');
    expect(svc).not.toContain('pg_advisory_xact_lock');
    expect(svc).not.toContain('crawl');
    expect(svc).not.toContain('fetch(');

    const handlers = src('jobs/handlers.ts');
    expect(handlers).toContain("registerJobHandler(RESEARCH_RUN_JOB");
    expect(handlers).toContain('isValidResearchJobPayload');
    const scheduler = src('domain/scheduler-service.ts');
    // M15.1：到期研究问题的复审由调度扫描自动重开并入队；研究执行仍只由 research.run Job 处理器完成。
    expect(scheduler).toContain('dueResearchQuestions');
    expect(scheduler).toContain('scheduled_review');
    expect(src('jobs/handlers.ts')).toContain('registerJobHandler(RESEARCH_RUN_JOB');

    const ks = src('knowledge/knowledge-service.ts');
    expect(ks).toContain('invalidateKnowledgeDependentsInTx');
    const ksOccurrences = ks.split('invalidateKnowledgeDependentsInTx').length - 1;
    expect(ksOccurrences).toBeGreaterThanOrEqual(3);

    const chatSvc = src('domain/chat-service.ts');
    expect(chatSvc).toContain('writeMessageCitationsInTx');
    expect(chatSvc).toContain('loadMessageCitations');
    expect(chatSvc).toContain('selectedKnowledgeRefs');
    const routesChat = src('http/routes-chat.ts');
    expect(routesChat).toContain('selectedKnowledgeRefs: context.selectedKnowledgeRefs');
    expect(routesChat).toContain('citations: assistantCitations');
    expect(routesChat).toContain('citations: invalidated ? []');

    const cognitive = src('context/cognitive-context.ts');
    expect(cognitive).toContain('citationInvalidatedAt');
    expect(cognitive).toContain('selectedKnowledgeRefs: selectedRefs.knowledge');
    const builder = src('context/builder.ts');
    expect(builder).toContain('citationInvalidatedAt');
    expect(builder).toContain('selectedKnowledgeRefs');

    const deletion = src('privacy/deletion-service.ts');
    expect(deletion).toContain('researchQuestions');
    expect(deletion).toContain('messageCitations');
    expect(deletion).toContain('research_questions');
    expect(deletion).toContain('message_citations');
    expect(deletion).toContain('invalidateKnowledgeDependentsInTx');
    expect(deletion).toContain('source_deleted');
    const exp = src('privacy/export-service.ts');
    expect(exp).toContain("'research'");
    expect(exp).toContain('researchQuestions');
    expect(exp).toContain('researchCitations');
    expect(exp).not.toContain('permitted_excerpt FROM research');

    const chatUi = read('apps/web/src/pages/ChatMessage.tsx');
    expect(chatUi).toContain('参考来源');
    expect(chatUi).toContain('参考来源已失效');
    expect(chatUi).toContain('/^https?:\\/\\//i');
    expect(read('apps/web/src/pages/Chat.tsx')).toContain('citationInvalidatedAt');
    const kbUi = read('apps/web/src/pages/KnowledgeBase.tsx');
    expect(kbUi).toContain('研究问题');
    expect(kbUi).toContain('/research/questions');
    expect(kbUi).toContain('结束条件');

    // 所有新增/修改源码与迁移保持 LF。
    for (const rel of [
      'apps/server/migrations/0035_research_citations.sql',
      'packages/contracts/src/research.ts',
      'apps/server/src/domain/research-rules.ts',
      'apps/server/src/knowledge/research-service.ts',
      'apps/server/src/http/routes-research.ts',
      'apps/web/src/pages/Chat.tsx',
      'apps/web/src/pages/KnowledgeBase.tsx',
    ]) {
      expect(read(rel).includes('\r')).toBe(false);
    }
  });
});

function migrationSuffix(i: number): string {
  const files = readdir();
  const prefix = String(i).padStart(4, '0') + '_';
  const hit = files.find((f) => f.startsWith(prefix));
  if (!hit) throw new Error(`missing migration ${prefix}`);
  return hit.slice(prefix.length, -4);
}

function readdir(): string[] {
  return readdirSync(join(root, 'apps/server/migrations'));
}
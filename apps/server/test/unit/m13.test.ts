import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createMessageFeedbackSchema,
  exportTypes,
  MVP_EVENT_TYPES,
  preferenceProfileDTOSchema,
  rollbackPreferenceSchema,
  timelineItemSchema,
} from '@pilgrim/contracts';
import {
  PREFERENCE_CONTEXT_MAX_CHARS,
  PREFERENCE_CONTEXT_MAX_ITEMS,
  canReplaceExplicitPreference,
  comparePreferenceCandidates,
  computePreferenceProfileKey,
  formatPreferenceLine,
  nextPreferenceVersionNo,
  normalizePreferenceClaims,
  normalizePreferenceInput,
  normalizePreferenceScope,
  normalizePreferenceText,
  occasionMatches,
  preferencePreview,
  preferenceScopeMatches,
  preferenceVersionStatusAfterApply,
  renderPreferenceContextText,
  selectPreferencesForContext,
  type PreferenceCandidate,
} from '../../src/domain/preference-rules.js';
import {
  decodeCursor,
  encodeCursor,
  feedbackPhase,
  isAfterCursor,
  knowledgePhase,
  researchPhase,
  sortDesc,
} from '../../src/domain/timeline-service.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');
const src = (rel: string) => read(`apps/server/src/${rel}`);

function candidate(over: Partial<PreferenceCandidate> = {}): PreferenceCandidate {
  const profileId = over.profileId ?? '11111111-1111-4111-8111-111111111111';
  return {
    id: over.id ?? 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    profileId,
    profileKey: 'k'.repeat(64),
    versionNo: 1,
    statement: '回答尽量简洁。',
    normalizedClaims: ['回答尽量简洁'],
    category: 'format',
    scopeKind: 'global',
    scopeKey: null,
    explicitRequest: false,
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    profileState: 'active',
    versionStatus: 'active',
    ...over,
  };
}

describe('M13 反馈修正与偏好版本（规则 + 契约 + 时间线 + 静态门禁）', () => {
  it('0036 迁移：扩展字段/约束/新表/唯一索引，未启用 0028，旧迁移未改', () => {
    const sql = read('apps/server/migrations/0036_feedback_preferences.sql');
    expect(sql).toContain('ALTER TABLE message_feedback');
    for (const col of [
      'category',
      'scope_kind',
      'scope_key',
      'explicit_request',
      'target_kind',
      'proposal_id',
      'target_memory_id',
      'client_request_id',
    ]) {
      expect(sql).toContain(`ADD COLUMN IF NOT EXISTS ${col}`);
    }
    expect(sql).toContain("CHECK (status IN ('pending','awaiting_confirmation','applied','skipped','failed','rejected'))");
    expect(sql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS message_feedback_client_req_uidx');
    expect(sql).toContain("CHECK (target_type IN ('identity','interest','relationship','memory','goal_strategy','world_state','preference'))");
    for (const t of ['preference_profiles', 'preference_versions', 'memory_corrections']) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${t}`);
    }
    expect(sql).toContain('CHECK (char_length(profile_key) = 64)');
    expect(sql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS preference_versions_active_uidx');
    expect(sql).toContain('UNIQUE (profile_id, version_no)');
    expect(sql).toContain('UNIQUE (tenant_id, agent_id, user_id, profile_key)');
    expect(sql).toContain('memory_version_after integer NOT NULL CHECK (memory_version_after > memory_version_before)');
    expect(sql).toContain("REFERENCES memory_records(id) ON DELETE CASCADE");
    expect(sql).toContain("source_feedback_id uuid REFERENCES message_feedback(id) ON DELETE SET NULL");
    expect(sql).not.toContain('0028_');
    expect(sql.includes('\r')).toBe(false);
    // 旧迁移 0001–0035 不包含 M13 新表/字段，且 0028 草稿不引用新表。
    for (let i = 1; i <= 35; i++) {
      const body = read(`apps/server/migrations/${String(i).padStart(4, '0')}_${migrationSuffix(i)}.sql`);
      expect(body).not.toContain('CREATE TABLE IF NOT EXISTS preference_profiles');
      expect(body).not.toContain('CREATE TABLE IF NOT EXISTS preference_versions');
      expect(body).not.toContain('CREATE TABLE IF NOT EXISTS memory_corrections');
    }
  });

  it('契约：反馈三模式 schema、导出类型、事件、偏好/时间线 DTO', () => {
    expect(exportTypes).toContain('feedback');
    expect(exportTypes).toContain('preferences');
    for (const ev of [
      'memory.corrected',
      'memory.correction_rolled_back',
      'preference.version_applied',
      'preference.version_rolled_back',
      'preference.retracted',
    ]) {
      expect(MVP_EVENT_TYPES).toContain(ev);
    }
    // 无说明赞/踩兼容。
    expect(createMessageFeedbackSchema.parse({ signal: 'positive' })).toMatchObject({ signal: 'positive' });
    expect(() => createMessageFeedbackSchema.parse({ signal: 'negative', preference: {} })).toThrow();
    // preference 必须带完整 preference；conversation 必须带 scopeKey。
    expect(() => createMessageFeedbackSchema.parse({ signal: 'preference' })).toThrow();
    expect(() =>
      createMessageFeedbackSchema.parse({
        signal: 'preference',
        preference: { statement: '简洁一点', category: 'format', scopeKind: 'conversation' },
      }),
    ).toThrow();
    // global 不允许 scopeKey。
    expect(() =>
      createMessageFeedbackSchema.parse({
        signal: 'preference',
        preference: { statement: '简洁一点', category: 'format', scopeKind: 'global', scopeKey: 'x' },
      }),
    ).toThrow();
    // 结构化偏好合法输入。
    expect(
      createMessageFeedbackSchema.parse({
        signal: 'preference',
        note: '  ',
        preference: {
          statement: '回答尽量简洁',
          category: 'format',
          scopeKind: 'global',
          explicitRequest: true,
        },
        clientRequestId: 'req-1',
      }),
    ).toMatchObject({ clientRequestId: 'req-1' });
    // 记忆纠正要求 memoryId + correctedContent；偏好纠正要求 preference。
    expect(() =>
      createMessageFeedbackSchema.parse({ signal: 'correction', correction: { target: 'memory' } }),
    ).toThrow();
    expect(() =>
      createMessageFeedbackSchema.parse({
        signal: 'correction',
        correction: { target: 'memory', memoryId: '11111111-1111-4111-8111-111111111111' },
      }),
    ).toThrow();
    expect(() =>
      createMessageFeedbackSchema.parse({ signal: 'correction', correction: { target: 'preference' } }),
    ).toThrow();
    expect(() =>
      createMessageFeedbackSchema.parse({
        signal: 'correction',
        correction: { target: 'preference' },
        preference: { statement: '新偏好', category: 'tone', scopeKind: 'global' },
      }),
    ).not.toThrow();
    expect(rollbackPreferenceSchema.parse({ versionNo: 2 }).versionNo).toBe(2);
    expect(() => rollbackPreferenceSchema.parse({ versionNo: 0 })).toThrow();
    expect(timelineItemSchema.parse({
      id: 'feedback:1',
      kind: 'feedback',
      phase: 'queued',
      title: '反馈待确认',
      occurredAt: '2026-12-20T00:00:00.000Z',
      refs: [],
    }).phase).toBe('queued');
    expect(preferenceProfileDTOSchema).toBeTruthy();
  });

  it('profile_key：规范化稳定、SHA-256 长度 64，不同 category/scope/topic 不碰撞', () => {
    const base = {
      category: 'format' as const,
      scopeKind: 'global' as const,
      scopeKey: null,
      topicText: '  回答   尽量简洁  ',
    };
    const k1 = computePreferenceProfileKey(base);
    const k2 = computePreferenceProfileKey({ ...base, topicText: '回答 尽量简洁' });
    expect(k1).toBe(k2);
    expect(k1).toMatch(/^[0-9a-f]{64}$/);
    expect(computePreferenceProfileKey({ ...base, topicText: 'ＡＢＣ 简洁' })).toBe(
      computePreferenceProfileKey({ ...base, topicText: 'abc 简洁' }),
    );
    expect(k1).not.toBe(computePreferenceProfileKey({ ...base, category: 'tone' }));
    expect(k1).not.toBe(
      computePreferenceProfileKey({ ...base, scopeKind: 'conversation', scopeKey: '11111111-1111-4111-8111-111111111111' }),
    );
    expect(k1).not.toBe(computePreferenceProfileKey({ ...base, topicText: '回答详细一些' }));
    expect(() => computePreferenceProfileKey({ ...base, topicText: '   ' })).toThrow();
  });

  it('范围校验与 occasion 匹配：NFKC/小写/空白折叠/全部 token', () => {
    expect(normalizePreferenceText('  ＡＢＣ　  Hello   World ')).toBe('abc hello world');
    expect(normalizePreferenceScope('global', null)).toEqual({ scopeKind: 'global', scopeKey: null });
    expect(() => normalizePreferenceScope('global', 'x')).toThrow();
    expect(() => normalizePreferenceScope('conversation', 'not-uuid')).toThrow();
    expect(normalizePreferenceScope('conversation', 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA')).toEqual({
      scopeKind: 'conversation',
      scopeKey: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });
    expect(normalizePreferenceScope('occasion', '  ＡＢＣ  会议 ')).toEqual({
      scopeKind: 'occasion',
      scopeKey: 'abc 会议',
    });
    expect(() => normalizePreferenceScope('occasion', '   ')).toThrow();
    expect(() => normalizePreferenceScope('occasion', 'x'.repeat(101))).toThrow();

    expect(occasionMatches('abc 会议', '周会', '明天开 ABC 会议')).toBe(true);
    expect(occasionMatches('abc 会议', '周会', '明天开 abc 讨论')).toBe(false);
    // 多 token：全部命中即可。
    expect(occasionMatches('代码 评审', '团队', '今天的代码评审开始')).toBe(true);
    expect(occasionMatches('代码 评审', '团队', '只有代码')).toBe(false);
    expect(occasionMatches('', '任意', '任意')).toBe(false);
    expect(preferenceScopeMatches(candidate({ scopeKind: 'global' }), {})).toBe(true);
    expect(
      preferenceScopeMatches(
        candidate({ scopeKind: 'conversation', scopeKey: '11111111-1111-4111-8111-111111111111' }),
        { conversationId: '11111111-1111-4111-8111-111111111111' },
      ),
    ).toBe(true);
    expect(
      preferenceScopeMatches(
        candidate({ scopeKind: 'conversation', scopeKey: '11111111-1111-4111-8111-111111111111' }),
        { conversationId: '22222222-2222-4222-8222-222222222222' },
      ),
    ).toBe(false);
    expect(
      preferenceScopeMatches(candidate({ scopeKind: 'occasion', scopeKey: '面试' }), {
        conversationTitle: '模拟面试',
        latestUserText: '开始吧',
      }),
    ).toBe(true);
  });

  it('claims/版本/明确保护/preview 纯规则', () => {
    expect(normalizePreferenceClaims('简洁。不要表情！简洁？')).toEqual(['简洁', '不要表情']);
    expect(normalizePreferenceInput({
      statement: ' 使用中文回答 ',
      category: 'format',
      scopeKind: 'global',
    })).toMatchObject({
      statement: '使用中文回答',
      category: 'format',
      scopeKind: 'global',
      scopeKey: null,
      normalizedClaims: ['使用中文回答'],
    });
    expect(nextPreferenceVersionNo(0)).toBe(1);
    expect(nextPreferenceVersionNo(3)).toBe(4);
    expect(() => nextPreferenceVersionNo(-1)).toThrow();
    expect(preferencePreview('旧', '新')).toEqual({ before: '旧', after: '新' });
    expect(preferencePreview(null, '新')).toEqual({ before: null, after: '新' });
    expect(preferenceVersionStatusAfterApply('active')).toBe('superseded');
    expect(preferenceVersionStatusAfterApply('superseded')).toBeNull();
    expect(canReplaceExplicitPreference(true, false)).toBe(false);
    expect(canReplaceExplicitPreference(true, true)).toBe(true);
    expect(canReplaceExplicitPreference(false, false)).toBe(true);
    expect(canReplaceExplicitPreference(null, false)).toBe(true);
  });

  it('上下文选择：只选 active、范围过滤、明确优先/时间排序、20 条与 2000 字符上限', () => {
    const earlier = candidate({
      profileId: '11111111-1111-4111-8111-111111111111',
      explicitRequest: false,
      updatedAt: '2026-12-20T01:00:00.000Z',
    });
    const explicit = candidate({
      profileId: '22222222-2222-4222-8222-222222222222',
      explicitRequest: true,
      updatedAt: '2026-12-19T01:00:00.000Z',
    });
    const newer = candidate({
      profileId: '33333333-3333-4333-8333-333333333333',
      updatedAt: '2026-12-20T02:00:00.000Z',
    });
    const retracted = candidate({ profileId: '44444444-4444-4444-8444-444444444444', profileState: 'retracted' });
    const superseded = candidate({ profileId: '55555555-5555-4555-8555-555555555555', versionStatus: 'superseded' });
    const otherConv = candidate({
      profileId: '66666666-6666-4666-8666-666666666666',
      scopeKind: 'conversation',
      scopeKey: '99999999-9999-4999-8999-999999999999',
    });
    const occasion = candidate({
      profileId: '77777777-7777-4777-8777-777777777777',
      scopeKind: 'occasion',
      scopeKey: '面试',
    });
    const selected = selectPreferencesForContext(
      [earlier, explicit, newer, retracted, superseded, otherConv, occasion],
      { conversationId: '11111111-1111-4111-8111-111111111111', conversationTitle: '面试准备', latestUserText: '开始' },
    );
    expect(selected.map((s) => s.profileId)).toEqual([
      '22222222-2222-4222-8222-222222222222',
      '33333333-3333-4333-8333-333333333333',
      '11111111-1111-4111-8111-111111111111',
      '77777777-7777-4777-8777-777777777777',
    ]);
    // 同一 profile 只保留第一条。
    const dup = selectPreferencesForContext(
      [candidate({ id: 'a', profileId: 'p1' }), candidate({ id: 'b', profileId: 'p1' })],
      {},
    );
    expect(dup).toHaveLength(1);
    // 稳定 tie 按 profileId。
    const tieA = candidate({ profileId: 'a' });
    const tieB = candidate({ profileId: 'b' });
    expect(comparePreferenceCandidates(tieA, tieB)).toBeLessThan(0);
    // 20 条上限。
    const many = Array.from({ length: 25 }, (_, i) =>
      candidate({
        id: `id-${i}`,
        profileId: String(i).padStart(8, '0'),
        statement: `偏好 ${i}`,
      }),
    );
    expect(selectPreferencesForContext(many, {})).toHaveLength(PREFERENCE_CONTEXT_MAX_ITEMS);
    // 2000 字符上限：每条超长，只能选 3 条（约 680 字符/行）。
    const longOnes = Array.from({ length: 5 }, (_, i) =>
      candidate({
        id: `long-${i}`,
        profileId: String(i).padStart(8, '0'),
        statement: '长'.repeat(600),
      }),
    );
    const capped = selectPreferencesForContext(longOnes, {});
    expect(capped.length).toBeGreaterThan(0);
    expect(renderPreferenceContextText(capped).length).toBeLessThanOrEqual(PREFERENCE_CONTEXT_MAX_CHARS);
    expect(renderPreferenceContextText(capped)).toContain('preference:');
    expect(formatPreferenceLine(selected[0]!)).toContain('明确请求');
    // 显式自定义 maxChars 生效且不会选入超出项。
    expect(selectPreferencesForContext(longOnes, {}, { maxChars: 100 })).toEqual([]);
  });

  it('时间线：phase 映射、稳定倒序、cursor 往返不丢不重', () => {
    expect(feedbackPhase('applied')).toEqual({ phase: 'completed', resultCode: 'applied' });
    expect(feedbackPhase('awaiting_confirmation').phase).toBe('queued');
    expect(feedbackPhase('pending').phase).toBe('queued');
    expect(feedbackPhase('rejected').phase).toBe('skipped');
    expect(feedbackPhase('failed').phase).toBe('failed');
    expect(feedbackPhase('skipped').phase).toBe('skipped');
    expect(feedbackPhase('weird').phase).toBe('attempted');
    expect(knowledgePhase('supported')).toBe('completed');
    expect(knowledgePhase('candidate')).toBe('queued');
    expect(knowledgePhase('conflicted')).toBe('attempted');
    expect(researchPhase('cancelled')).toBe('skipped');
    expect(researchPhase('answered')).toBe('completed');

    const items = [
      { occurredAt: '2026-12-20T01:00:00.000Z', id: 'a' },
      { occurredAt: '2026-12-20T02:00:00.000Z', id: 'b' },
      { occurredAt: '2026-12-20T02:00:00.000Z', id: 'c' },
    ];
    const sorted = [...items].sort((a, b) => sortDesc(a as never, b as never));
    expect(sorted.map((i) => i.id)).toEqual(['c', 'b', 'a']);
    const cursor = decodeCursor(encodeCursor(sorted[0]!));
    expect(cursor).toEqual(sorted[0]);
    const rest = sorted.filter((i) => isAfterCursor(i as never, cursor));
    expect(rest.map((i) => i.id)).toEqual(['b', 'a']);
    expect(() => decodeCursor('not-base64-json')).toThrow();
  });

  it('静态门禁：迁移/路由/事务/上下文/隐私/前端/无依赖与 LF', () => {
    const routes = src('http/routes-preferences.ts');
    expect(routes).toContain("app.addHook('preHandler', requireAuth)");
    expect(routes).toContain("app.addHook('preHandler', requireCsrf)");
    expect(routes).toContain('requireOwner');
    expect(routes).toContain("app.get('/preferences'");
    expect(routes).toContain("app.post('/preferences/profiles/:id/rollback'");
    expect(routes).toContain("app.post('/preferences/profiles/:id/retract'");
    expect(routes).toContain("app.get('/growth/timeline'");
    expect(routes).toContain("app.post('/memory-corrections/:id/rollback'");
    expect(routes).toContain('user_id=$4');
    expect(src('http/app.ts')).toContain('preferencesRoutes');

    const feedbackSvc = src('domain/message-feedback-service.ts');
    expect(feedbackSvc).toContain("signal === 'positive' || signal === 'negative'");
    expect(feedbackSvc).toContain("hasNote ? 'pending' : 'applied'");
    expect(feedbackSvc).toContain('if (hasNote)');
    expect(feedbackSvc).toContain("signal === 'preference'");
    expect(feedbackSvc).toContain("signal === 'correction'");
    expect(feedbackSvc).toContain("'awaiting_confirmation'");
    expect(feedbackSvc).toContain('clientRequestId');
    expect(feedbackSvc).toContain('skippedInference: true');
    expect(feedbackSvc).toContain("skipped: 'structured_feedback'");
    expect(feedbackSvc).toContain('不记录反馈原文');
    // 审计/事件不得写入正文。
    expect(feedbackSvc).not.toContain('metadata: { note');
    expect(feedbackSvc).not.toContain('metadata: { statement');
    expect(feedbackSvc).not.toContain('payload: { note');

    const prefSvc = src('domain/preference-service.ts');
    expect(prefSvc).toContain('pg_advisory_xact_lock');
    expect(prefSvc).toContain('FOR UPDATE');
    expect(prefSvc).toContain('PREFERENCE_VERSION_CONFLICT');
    expect(prefSvc).toContain('PREFERENCE_EXPLICIT_PROTECTED');
    expect(prefSvc).toContain('preference.version_applied');
    expect(prefSvc).toContain('preference.version_rolled_back');
    expect(prefSvc).toContain('preference.retracted');
    expect(prefSvc).toContain('source_kind');
    expect(prefSvc).toContain('buildPreferenceContextForConversation');
    expect(prefSvc).toContain("status='superseded'");
    // 事件 payload/审计不含 statement 正文变量。
    expect(prefSvc).not.toContain('statement: normalized.statement');
    expect(prefSvc).not.toContain('statement: target.statement');

    const memSvc = src('domain/memory-correction-service.ts');
    expect(memSvc).toContain('memory_corrections');
    expect(memSvc).toContain("provenance_type='user_assertion'");
    expect(memSvc).toContain('DELETE FROM memory_embeddings');
    expect(memSvc).toContain("status='superseded'");
    expect(memSvc).toContain('memory.corrected');
    expect(memSvc).toContain('memory.correction_rolled_back');
    expect(memSvc).toContain("derived_from ? $4::text");

    const proposalSvc = src('domain/proposal-service.ts');
    expect(proposalSvc).toContain('applyPreferenceProposalInTx');
    expect(proposalSvc).toContain('applyMemoryCorrectionInTx');
    expect(proposalSvc).toContain("case 'preference'");

    for (const rel of ['context/builder.ts', 'context/cognitive-context.ts']) {
      const body = src(rel);
      expect(body).toContain('buildPreferenceContextForConversation');
      expect(body).toContain('selectedPreferenceRefs');
      expect(body).toContain('明确要求优先于推断偏好');
      expect(body).toContain('未确认候选不得当作事实');
    }
    expect(src('context/types.ts')).toContain('preferences: string[]');
    expect(src('context/budget.ts')).toContain('preferences: [...(snapshot.selectedRefs.preferences');

    const deletion = src('privacy/deletion-service.ts');
    for (const token of [
      'preferenceProfiles',
      'preferenceVersions',
      'memoryCorrections',
      'preference_profiles',
      'preference_versions',
      'memory_corrections',
    ]) {
      expect(deletion).toContain(token);
    }
    expect(deletion).toContain("target_type IN ('preference','memory')");
    expect(deletion).toContain('message_feedback');
    const exp = src('privacy/export-service.ts');
    expect(exp).toContain("'feedback'");
    expect(exp).toContain("'preferences'");
    expect(exp).toContain('preferenceProfiles');
    expect(exp).toContain('memoryCorrections');

    const timeline = src('domain/timeline-service.ts');
    expect(timeline).toContain('ORDER BY occurred_at DESC');
    expect(timeline).toContain('nextCursor');
    expect(timeline).not.toContain('proactive_text');
    expect(timeline).not.toContain('note_redacted,');

    const chatUi = read('apps/web/src/pages/ChatMessage.tsx');
    expect(chatUi).toContain("sendFeedback('positive')");
    expect(chatUi).toContain('不会自动');
    expect(chatUi).toContain('偏好内容');
    expect(chatUi).toContain('纠正后的记忆内容');
    expect(chatUi).not.toContain('window.prompt');
    const proposalsUi = read('apps/web/src/pages/Proposals.tsx');
    expect(proposalsUi).toContain('preference');
    expect(proposalsUi).toContain('纠正对比');
    const growthUi = read('apps/web/src/pages/Growth.tsx');
    expect(growthUi).toContain('成长时间线');
    expect(growthUi).toContain('偏好与修正');
    expect(growthUi).toContain('/growth/timeline');
    expect(growthUi).toContain('/preferences/profiles/');

    const pkg = JSON.parse(read('package.json')) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    expect(Object.keys(pkg.dependencies ?? {})).toEqual([]);

    for (const rel of [
      'apps/server/migrations/0036_feedback_preferences.sql',
      'packages/contracts/src/preferences.ts',
      'apps/server/src/domain/preference-rules.ts',
      'apps/server/src/domain/preference-service.ts',
      'apps/server/src/domain/message-feedback-service.ts',
      'apps/server/src/domain/memory-correction-service.ts',
      'apps/server/src/domain/timeline-service.ts',
      'apps/server/src/http/routes-preferences.ts',
      'apps/server/src/privacy/deletion-service.ts',
      'apps/server/src/privacy/export-service.ts',
      'apps/web/src/pages/Chat.tsx',
      'apps/web/src/pages/Proposals.tsx',
      'apps/web/src/pages/Growth.tsx',
    ]) {
      expect(read(rel).includes('\r'), `${rel} 含 CRLF`).toBe(false);
    }
  });
});

function migrationSuffix(i: number): string {
  const files = readdirSync(join(root, 'apps/server/migrations'));
  const prefix = String(i).padStart(4, '0') + '_';
  const hit = files.find((f) => f.startsWith(prefix));
  if (!hit) throw new Error(`missing migration ${prefix}`);
  return hit.slice(prefix.length, -4);
}
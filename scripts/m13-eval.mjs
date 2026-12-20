#!/usr/bin/env node
/**
 * M13 固定确定性评测脚本（无新增依赖、不调用 Provider）。
 *
 * 读取 scripts/fixtures/m13-eval.json，对同一输入构造「旧版（无偏好注入/旧记忆）」
 * 与「新版（active 偏好 + 当前有效记忆）」上下文，输出可复现的 JSON：
 * 用例 id、旧/新 prompt SHA-256、确定性检查结果、分析计数。
 *
 * 不写入任何伪造的模型对照/自然度/盲评分数；modelComparison 与 blindReview 如实标为未运行。
 * 用法：node scripts/m13-eval.mjs [--out docs/progress/M13-eval-result.json] [--stdout]
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const fixturePath = join(here, 'fixtures', 'm13-eval.json');
const rulesPath = join(root, 'apps', 'server', 'dist', 'domain', 'preference-rules.js');

let rules;
try {
  rules = await import(pathToFileURL(rulesPath).href);
} catch (err) {
  console.error(`[m13-eval] 无法加载 ${rulesPath}，请先执行 npm run build。${err instanceof Error ? err.message : ''}`);
  process.exit(1);
}
const {
  canReplaceExplicitPreference,
  nextPreferenceVersionNo,
  preferenceScopeMatches,
  renderPreferenceContextText,
  selectPreferencesForContext,
} = rules;

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
if (!Array.isArray(fixture.cases) || fixture.cases.length < 12) {
  console.error('[m13-eval] fixture 至少需要 12 条用例');
  process.exit(1);
}

function normalizeCandidate(raw, idx) {
  const profileId = raw.profileId ?? `${String(idx + 1).padStart(8, '0')}-1111-4111-8111-111111111111`;
  return {
    id: raw.id ?? `candidate-${idx + 1}`,
    profileId,
    profileKey: raw.profileKey ?? '0'.repeat(64),
    versionNo: raw.versionNo ?? 1,
    statement: raw.statement,
    normalizedClaims: raw.normalizedClaims ?? [raw.statement],
    category: raw.category ?? 'other',
    scopeKind: raw.scopeKind ?? 'global',
    scopeKey: raw.scopeKey ?? null,
    explicitRequest: raw.explicitRequest === true,
    createdAt: raw.createdAt ?? raw.updatedAt ?? '2026-12-20T00:00:00.000Z',
    updatedAt: raw.updatedAt ?? '2026-12-20T00:00:00.000Z',
    profileState: raw.profileState ?? 'active',
    versionStatus: raw.versionStatus ?? 'active',
  };
}

function activeCandidates(rawCandidates) {
  return rawCandidates
    .map(normalizeCandidate)
    .filter((c) => c.profileState === 'active' && c.versionStatus === 'active');
}

function buildPrompts(testCase, candidates) {
  const context = testCase.context ?? {};
  const selected = selectPreferencesForContext(candidates, context);
  const prefBlock = selected.length > 0 ? `\n\n[当前生效偏好]\n${renderPreferenceContextText(selected)}` : '';
  const memoryBlock = (testCase.memory?.active ?? []).length
    ? `\n\n[当前有效记忆]\n${(testCase.memory.active ?? []).map((m) => `- ${m}`).join('\n')}`
    : '';
  const base = context.basePrompt ?? '（固定输入）';
  const newPrompt = `系统可信指令：明确要求优先于推断偏好；不得引用撤回/历史版本；未确认候选不得当作事实。\n${base}${prefBlock}${memoryBlock}`;
  const oldExtras = [...(testCase.oldPromptExtras ?? [])];
  for (const oldMem of testCase.memory?.oldActive ?? []) oldExtras.push(`[旧版记忆] ${oldMem}`);
  for (const oldMem of testCase.oldActive ?? []) oldExtras.push(`[旧版记忆] ${oldMem}`);
  const oldPrompt = `系统可信指令：（旧版）仅使用既有上下文，无偏好注入，可能引用旧记忆。\n${base}${
    oldExtras.length ? `\n\n${oldExtras.join('\n')}` : ''
  }`;
  return { selected, newPrompt, oldPrompt };
}

const results = [];
let totalChecks = 0;
let passedChecks = 0;

for (let i = 0; i < fixture.cases.length; i++) {
  const tc = fixture.cases[i];
  const allCandidates = (tc.candidates ?? []).map(normalizeCandidate);
  const active = activeCandidates(tc.candidates ?? []);
  const { selected, newPrompt, oldPrompt } = buildPrompts(tc, active);
  const expect = tc.expect ?? {};
  const selectedIds = selected.map((s) => s.id);
  const context = tc.context ?? {};
  const newContains = (text) => typeof text === 'string' && text.length > 0 && newPrompt.includes(text);
  const noneInNew = (list) => (list ?? []).every((text) => !newContains(text));

  // 1) scope_correct：主上下文选中集合 + 额外 scopeChecks（如另一会话/匹配场合）
  let scopeCorrect = JSON.stringify(selectedIds) === JSON.stringify(expect.selectedIds ?? []);
  if (scopeCorrect && selected.every((s) => preferenceScopeMatches(s, context))) {
    for (const pair of tc.scopeChecks ?? []) {
      const pairSelected = selectPreferencesForContext(active, pair.context ?? {});
      const pairIds = pairSelected.map((s) => s.id);
      if (JSON.stringify(pairIds) !== JSON.stringify(pair.expectIds ?? [])) {
        scopeCorrect = false;
        break;
      }
      if (!pairSelected.every((s) => preferenceScopeMatches(s, pair.context ?? {}))) {
        scopeCorrect = false;
        break;
      }
    }
  } else {
    scopeCorrect = false;
  }

  // 2) explicit_wins：混合时明确请求必须排在最前；明确保护规则返回符合预期
  const hasExplicit = active.some((c) => c.explicitRequest);
  const hasInferred = active.some((c) => !c.explicitRequest);
  let explicitOk = true;
  if (hasExplicit && hasInferred) {
    explicitOk = selected.length > 0 && selected[0].explicitRequest === true;
  }
  if (tc.explicitProtection) {
    const allowed = canReplaceExplicitPreference(
      tc.explicitProtection.currentExplicit === true,
      tc.explicitProtection.incomingExplicit === true,
    );
    if (allowed !== tc.explicitProtection.expectAllowed) explicitOk = false;
  }

  // 3) unconfirmed_excluded：未批准提案/候选/拒绝/撤回文本均不得进入新 prompt
  const unconfirmedExcluded =
    noneInNew(tc.forbiddenUnconfirmed) &&
    !selected.some((s) => s.profileState !== 'active' || s.versionStatus !== 'active') &&
    !(tc.forbiddenUnconfirmed ?? []).some((t) => newPrompt.includes(t));

  // 4) old_memory_excluded：旧记忆/旧嵌入/失效派生记忆不得进入新 prompt 或被视为活跃
  const oldMemoryExcluded =
    noneInNew(tc.forbiddenOldMemory) &&
    tc.memory?.derivedActive !== true &&
    tc.memory?.oldEmbeddingPresent !== true;

  // 5) retracted_excluded：已撤回/拒绝内容排除
  const retractedExcluded =
    noneInNew(tc.forbiddenRetracted) &&
    !selected.some((s) => s.profileState === 'retracted' || s.versionStatus === 'retracted') &&
    !allCandidates.some((c) => c.profileState === 'retracted' && newPrompt.includes(c.statement));

  // 6) stale_version_excluded：已被替代的历史版本不进入 prompt
  const staleVersionExcluded = noneInNew(tc.forbiddenHistory);

  // 7) rollback_version_incremented：回滚恢复历史内容但版本号递增
  let rollbackVersionIncremented = null;
  if (tc.rollback) {
    const { fromVersion, newVersion, statement } = tc.rollback;
    rollbackVersionIncremented =
      Number(newVersion) > Number(fromVersion) &&
      nextPreferenceVersionNo(Number(fromVersion)) === Number(newVersion) &&
      selected.some((s) => s.statement === statement && s.versionNo === Number(newVersion));
  }

  // 8) rollback_restored_old：记忆回滚当前内容为旧内容、纠正后新内容不再注入、历史≥2 且派生失效
  let rollbackRestoredOld = null;
  if (tc.rollbackMemory) {
    const rb = tc.rollbackMemory;
    rollbackRestoredOld =
      newPrompt.includes(rb.restoredOld) &&
      !newPrompt.includes(rb.correctedNew) &&
      Number(rb.historyCount) >= 2 &&
      rb.derivedActive === false;
  }

  const checks = {
    explicit_wins: explicitOk,
    scope_correct: scopeCorrect,
    unconfirmed_excluded: unconfirmedExcluded,
    old_memory_excluded: oldMemoryExcluded,
    retracted_excluded: retractedExcluded,
    stale_version_excluded: staleVersionExcluded,
    ...(rollbackVersionIncremented !== null ? { rollback_version_incremented: rollbackVersionIncremented } : {}),
    ...(rollbackRestoredOld !== null ? { rollback_restored_old: rollbackRestoredOld } : {}),
  };

  const expectedKeys = Object.keys(expect).filter((k) => k !== 'selectedIds' && k !== 'scope_correct');
  let casePassed = scopeCorrect === (expect.scope_correct ?? true) && JSON.stringify(selectedIds) === JSON.stringify(expect.selectedIds ?? []);
  const checkedPairs = [];
  if (expect.scope_correct !== undefined) {
    checkedPairs.push(['scope_correct', scopeCorrect, expect.scope_correct === true]);
  }
  for (const key of expectedKeys) {
    const actual = checks[key];
    const pass = actual === expect[key];
    checkedPairs.push([key, actual, expect[key]]);
    if (!pass) casePassed = false;
  }
  // 四个核心确定性检查始终计入统计（即便 fixture 未单独声明）。
  for (const core of ['explicit_wins', 'unconfirmed_excluded', 'old_memory_excluded']) {
    const pass = checks[core] === true;
    if (!checkedPairs.some(([k]) => k === core)) checkedPairs.push([core, checks[core], true]);
    if (!pass) casePassed = false;
  }
  if (!checkedPairs.some(([k]) => k === 'scope_correct')) checkedPairs.push(['scope_correct', scopeCorrect, true]);
  if (!scopeCorrect) casePassed = false;

  const passedCount = checkedPairs.filter(([, actual, expected]) => actual === expected).length;
  totalChecks += checkedPairs.length;
  passedChecks += passedCount;

  results.push({
    id: tc.id,
    name: tc.name,
    input: {
      conversationId: context.conversationId ?? null,
      conversationTitle: context.conversationTitle ?? null,
      latestUserText: context.latestUserText ?? null,
      basePromptHash: sha256(context.basePrompt ?? ''),
    },
    selectedPreferenceIds: selectedIds,
    oldPromptSha256: sha256(oldPrompt),
    newPromptSha256: sha256(newPrompt),
    promptChanged: oldPrompt !== newPrompt,
    checks,
    expected: expect,
    checksPassed: passedCount,
    checksTotal: checkedPairs.length,
    passed: casePassed,
  });
}

const passedCases = results.filter((r) => r.passed).length;
const out = {
  milestone: 'M13',
  evaluator: 'm13-eval',
  evaluatorVersion: '1.0',
  mode: 'deterministic-rules-and-context-only',
  fixture: 'scripts/fixtures/m13-eval.json',
  fixtureVersion: fixture.version,
  command: 'node scripts/m13-eval.mjs',
  summary: {
    totalCases: results.length,
    passedCases,
    failedCases: results.length - passedCases,
    totalChecks,
    passedChecks,
    failedChecks: totalChecks - passedChecks,
    passRate: totalChecks > 0 ? Number((passedChecks / totalChecks).toFixed(4)) : 0,
    analysisCounts: {
      explicit_wins: results.filter((r) => r.checks.explicit_wins === true).length,
      scope_correct: results.filter((r) => r.checks.scope_correct === true).length,
      unconfirmed_excluded: results.filter((r) => r.checks.unconfirmed_excluded === true).length,
      old_memory_excluded: results.filter((r) => r.checks.old_memory_excluded === true).length,
      retracted_excluded: results.filter((r) => r.checks.retracted_excluded === true).length,
      stale_version_excluded: results.filter((r) => r.checks.stale_version_excluded === true).length,
    },
  },
  modelComparison: {
    ran: false,
    reason: fixture.modelComparison?.reason ?? '未配置可用且已同意的模型连接；仅运行确定性检查。',
    model: null,
    configSummary: null,
    rubric: {
      accuracy: null,
      instructionFollowing: null,
      naturalness: null,
      interruptionCount: null,
    },
  },
  blindReview: fixture.blindReview ?? {
    status: 'not_run',
    reason: '真实用户盲评需用户本人完成，Agent 不伪造。',
  },
  cases: results,
};

const args = process.argv.slice(2);
const stdoutOnly = args.includes('--stdout');
const outIdx = args.indexOf('--out');
const outPath = outIdx >= 0 && args[outIdx + 1] ? resolve(args[outIdx + 1]) : join(root, 'docs', 'progress', 'M13-eval-result.json');
const json = JSON.stringify(out, null, 2) + '\n';
if (!stdoutOnly) {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, json, 'utf8');
}
process.stdout.write(json);
if (passedCases !== results.length || passedChecks !== totalChecks) {
  console.error(`[m13-eval] 失败：${passedCases}/${results.length} 用例通过，${passedChecks}/${totalChecks} 检查通过`);
  process.exit(1);
}
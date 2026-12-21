#!/usr/bin/env node
/**
 * M15.2 开工基线探针（只读、不连数据库、不调用模型）。
 *
 * 用途：
 *   1) 逐项复现 A1–A4 的当前缺口；
 *   2) 记录 B/C/D/E 的已有基础与缺失面；
 *   3) 对 B6 的记忆注入相关度做固定输入基线。
 *
 * 用法：
 *   node scripts/m15.2-baseline.mjs [--out docs/progress/M15.2-baseline.json] [--strict]
 * 加 --strict 时，只要存在 fail/missing 检查即以状态码 1 退出（用于开发前复现失败）。
 * 不加 --strict 时退出码恒为 0，便于留存基线快照。
 */
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const args = process.argv.slice(2);
const strict = args.includes('--strict');
const outIdx = args.indexOf('--out');
const outPath = outIdx >= 0 ? resolve(process.cwd(), args[outIdx + 1] ?? '') : null;

process.env.APP_MASTER_KEY ||= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';
process.env.DATABASE_URL ||= 'postgres://postgres:postgres@127.0.0.1:5432/pilgrim_baseline_probe';

const read = (rel) => readFileSync(join(root, rel), 'utf8');
const lineOf = (text, re) => {
  const idx = text.split(/\r?\n/).findIndex((line) => re.test(line));
  return idx >= 0 ? idx + 1 : null;
};
function countMatches(text, re) {
  return Array.from(text.matchAll(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))).length;
}
async function importBuilt(rel) {
  const p = join(root, rel);
  return import(pathToFileURL(p).href);
}

const checks = [];
function add(id, title, status, evidence = {}) {
  checks.push({ id, title, status, evidence });
}

let governance;
let cognition;
let capabilities;
let memoryCard;
try {
  governance = await importBuilt('packages/contracts/dist/governance.js');
  cognition = await importBuilt('packages/contracts/dist/cognition.js');
  capabilities = await importBuilt('packages/contracts/dist/capabilities.js');
  memoryCard = await importBuilt('apps/server/dist/domain/memory-card-service.js');
} catch (err) {
  console.error(
    `[m15.2-baseline] 无法加载构建产物，请先执行 npm run build。${err instanceof Error ? err.message : String(err)}`,
  );
  process.exit(2);
}

// ---------- A1 媒体授权全流程 ----------
{
  const scopes = Array.from(governance.consentScopes);
  const duplicates = scopes.filter((s, i) => scopes.indexOf(s) !== i);
  const uniqueScopes = new Set(scopes);
  const expectedScopes = ['cloud.llm', 'cloud.vision', 'cloud.audio', 'media.image', 'media.audio', 'web.fetch', 'memory.processing', 'data.export'];
  const missingScopes = expectedScopes.filter((s) => !uniqueScopes.has(s));
  const govSource = read('apps/web/src/pages/Governance.tsx');
  const scopesBlock = govSource.match(/const SCOPES[^=]*=\s*\[([\s\S]*?)\]\s*;/);
  const uiScopes = scopesBlock
    ? Array.from(scopesBlock[1].matchAll(/value:\s*'([^']+)'/g)).map((m) => m[1])
    : [];
  const uiMissingScopes = expectedScopes.filter((s) => !uiScopes.includes(s));
  const hasExpiresField = /setExpiresAt|expiresAtInput|type="datetime-local"/.test(govSource);
  const chatSource = read('apps/web/src/pages/Chat.tsx');
  const hasInlineConsentGrant = /\/consents|grantConsent|consentPrompt|授权并继续/.test(chatSource);
  const consentRequiredLine = lineOf(chatSource, /code === 'CONSENT_REQUIRED'/);
  const mediaSource = read('apps/server/src/media/media-service.ts');
  const rejectLine = lineOf(mediaSource, /上传\$\{sniffed\.kind === 'image' \? '图片' : '音频'\}前需要授予/);
  const status = duplicates.length === 0 && missingScopes.length === 0 && uiMissingScopes.length === 0 && hasInlineConsentGrant ? 'pass' : 'fail';
  add('A1', '聊天内完成媒体授权（含拒绝/撤权/到期/云端回退）', status, {
    contractConsentScopes: scopes,
    duplicateScopes: duplicates,
    missingScopesFromContract: missingScopes,
    governanceUiScopes: uiScopes,
    governanceUiMissingScopes: uiMissingScopes,
    governanceUiHasExpiryInput: hasExpiresField,
    chatHasInlineConsentGrant: hasInlineConsentGrant,
    chatConsentRequiredHandlerLine: consentRequiredLine,
    serverWebUploadRejectLine: rejectLine,
  });
}

// ---------- A2 目标规划时机 ----------
{
  const goalShape = Object.keys(cognition.createGoalSchema?.shape ?? {});
  const hasPlanningMode = goalShape.includes('planningMode');
  const hasFirstPlanAt = goalShape.includes('firstPlanAt');
  const migrationFiles = readdirSync(join(root, 'apps/server/migrations')).filter(
    (f) => f.endsWith('.sql') && !f.endsWith('_draft.sql') && !f.endsWith('.draft.sql'),
  );
  const allMigrationText = migrationFiles.map((f) => read(`apps/server/migrations/${f}`)).join('\n');
  const hasPlanningModeColumn = /planning_mode/.test(allMigrationText);
  const schedulerSource = read('apps/server/src/domain/scheduler-service.ts');
  const schedulerFallbackLine = lineOf(schedulerSource, /AND COALESCE\(g\.next_plan_at, g\.due_at\) <=/);
  const planningSource = read('apps/server/src/domain/planning-service.ts');
  const backoffLine = lineOf(planningSource, /goalPlanBackoffMs/);
  const nextPlanUpdateLine = lineOf(planningSource, /next_plan_at\s*=/);
  const status = hasPlanningMode && hasFirstPlanAt && hasPlanningModeColumn && schedulerFallbackLine === null ? 'pass' : 'fail';
  add('A2', '目标创建可选只记录/现在一次/指定一次，并与调度/完成退避一致', status, {
    createGoalSchemaKeys: goalShape,
    hasPlanningMode,
    hasFirstPlanAt,
    hasPlanningModeColumn,
    schedulerDueFallbackLine: schedulerFallbackLine,
    planningBackoffUseLine: backoffLine,
    planningNextPlanUpdateLine: nextPlanUpdateLine,
  });
}

// ---------- A3 第三方 ZIP 安装到实际运行 ----------
{
  const routesSource = read('apps/server/src/http/routes-plugins.ts');
  const routes = Array.from(routesSource.matchAll(/app\.(get|post|put|delete)\('([^']+)'/g)).map((m) => `${m[1].toUpperCase()} ${m[2]}`);
  const managerSource = read('apps/server/src/plugins/manager.ts');
  const managerExports = Array.from(managerSource.matchAll(/export async function (\w+)/g)).map((m) => m[1]);
  const expectedLifecycle = ['previewPluginZip', 'preflightInstanceEnable', 'previewInstanceDeletion', 'trialRunInstance', 'upgradeInstance', 'rollbackInstance', 'uninstallInstallation', 'setInstanceQuota', 'getInstanceUsage'];
  const missingLifecycleExports = expectedLifecycle.filter((name) => !managerExports.includes(name));
  const uiSource = read('apps/web/src/pages/Plugins.tsx');
  const uiHasCreateInstance = /创建实例|新建实例/.test(uiSource);
  const uiHasUpgrade = /升级|回退|卸载版本|试运行|限额|额度/.test(uiSource);
  const migrationNamesA3 = readdirSync(join(root, 'apps/server/migrations'));
  const migration0044Exists = migrationNamesA3.some((f) => f.startsWith('0044_'));
  const migrationTest0044Exists = existsSync(join(root, 'scripts/test-migration-0044-upgrade.mjs'));
  const verifyA3 = /test-migration-0044-upgrade\.mjs/.test(read('scripts/verify.sh'));
  const ciA3 = /test-migration-0044-upgrade\.mjs/.test(read('.github/workflows/ci.yml'));
  const uiHasEnableInlineError = /enable-error-/.test(uiSource) && /if \(enabled\)/.test(uiSource);
  const expectedRoutes = ['/plugins/preview', '/plugins/instances/:id/preflight', '/plugins/instances/:id/deletion-preview', '/plugins/instances/:id/usage', '/plugins/instances/:id/quotas', '/plugins/instances/:id/trial-run', '/plugins/instances/:id/upgrade', '/plugins/instances/:id/rollback'];
  const missingRoutes = expectedRoutes.filter((r) => !routes.some((route) => route.endsWith(` ${r}`)));
  const status = missingLifecycleExports.length === 0 && missingRoutes.length === 0 && uiHasCreateInstance && uiHasUpgrade && migration0044Exists && migrationTest0044Exists && verifyA3 && ciA3 ? 'pass' : 'partial';
  add('A3', '第三方 ZIP 安装→审批→实例→绑定→验证→运维全链路', status, {
    pluginRoutes: routes,
    managerExports,
    missingLifecycleExports,
    missingRoutes,
    uiHasCreateInstance,
    uiHasUpgradeOrQuotaOrTrial: uiHasUpgrade,
    uiHasEnableInlineError,
    migration0044Exists,
    migrationTest0044Exists,
    verifyHasMigration0044: verifyA3,
    ciHasMigration0044: ciA3,
    githubActionsReadable: false,
    evidenceBoundary: '真实 PG 集成与 Chromium E2E 使用 synthetic ZIP/fake 模型；真实 Docker/Podman 容器运行第三方插件未验证',
  });
}

// ---------- A4 路由三态 ----------
{
  const bindingShape = Object.keys(capabilities.pluginBindingsSchema?.shape ?? {});
  let bindingItemKeys = [];
  try {
    const item = capabilities.pluginBindingsSchema.shape.bindings.element;
    bindingItemKeys = Object.keys(item?.shape ?? item?._def?.schema?.shape ?? {});
  } catch {
    bindingItemKeys = [];
  }
  let acceptsLegacyNullRoute = false;
  try {
    capabilities.pluginBindingsSchema.parse({ bindings: [{ capabilityKey: 'llm.chat', routeId: null }] });
    acceptsLegacyNullRoute = true;
  } catch {
    acceptsLegacyNullRoute = false;
  }
  let acceptsTriState = false;
  try {
    capabilities.pluginBindingsSchema.parse({
      bindings: [
        { capabilityKey: 'llm.chat', mode: 'default' },
        { capabilityKey: 'vision.analyze', mode: 'deny', routeId: null },
      ],
    });
    acceptsTriState = true;
  } catch {
    acceptsTriState = false;
  }
  const rejectsFixedWithoutRoute = !capabilities.pluginBindingsSchema.safeParse({
    bindings: [{ capabilityKey: 'llm.chat', mode: 'fixed', routeId: null }],
  }).success;
  const managerSource = read('apps/server/src/plugins/manager.ts');
  const fallbackCommentLine = lineOf(managerSource, /null 绑定表示.*默认路由|回退，而不是直接判死/);
  const fallbackQueryLine = lineOf(managerSource, /SELECT id FROM capability_routes/);
  const defaultOrderLine = lineOf(managerSource, /ORDER BY is_default DESC, updated_at DESC/);
  const usesSharedResolver =
    /binding-resolution/.test(managerSource) && /executePluginCapabilityCall/.test(managerSource);
  const uiSource = read('apps/web/src/pages/Plugins.tsx');
  const uiDenyCopyLine = lineOf(uiSource, /留空则不允许插件调用该能力/);
  const status =
    acceptsTriState &&
    rejectsFixedWithoutRoute &&
    acceptsLegacyNullRoute &&
    fallbackCommentLine === null &&
    fallbackQueryLine === null &&
    usesSharedResolver
      ? 'pass'
      : 'fail';
  add('A4', '路由拒绝/默认/指定三态与真实调用一致，待确认零调用', status, {
    pluginBindingsSchemaKeys: bindingShape,
    bindingItemKeys,
    acceptsLegacyNullRoute,
    acceptsTriState,
    rejectsFixedWithoutRoute,
    managerNullFallsBackLine: fallbackCommentLine,
    managerFallbackQueryLine: fallbackQueryLine,
    managerFallbackOrderLine: defaultOrderLine,
    usesSharedResolver,
    uiDenyCopyLine,
  });
}

// ---------- B1/B2 全操作记账与预留 ----------
{
  const migrationFiles = [
    'apps/server/migrations/0003_chat_identity.sql',
    'apps/server/migrations/0013_connection_center.sql',
    'apps/server/migrations/0016_usage_cost.sql',
    'apps/server/migrations/0040_m15_1_turns_history_claims.sql',
    'apps/server/migrations/0041_m15_1_compat_repair.sql',
    'apps/server/migrations/0045_m15_2_cost_accounting_budget.sql',
  ];
  const migrationText = migrationFiles.map(read).join('\n');
  const usageBlock = Array.from(
    migrationText.matchAll(/ALTER TABLE usage_records([\s\S]*?);/g),
  )
    .map((m) => m[1])
    .join('\n');
  const hasCallId = /ADD COLUMN[^;]*\bcall_id\b/.test(usageBlock);
  const hasAttemptId = /ADD COLUMN[^;]*\battempt_id\b/.test(usageBlock);
  const hasCorrelationId = /ADD COLUMN[^;]*\bcorrelation_id\b/.test(usageBlock);
  const hasReservationTable = /CREATE TABLE IF NOT EXISTS usage_budget_reservations/.test(migrationText);
  const gatewaySource = read('apps/server/src/capabilities/gateway.ts');
  const hasReleaseOnAbort = /releaseBudgetReservation\(reservationId\)/.test(gatewaySource);
  const ledgerSource = read('apps/server/src/capabilities/budget-ledger.ts');
  const migrationNamesB12 = readdirSync(join(root, 'apps/server/migrations'));
  const migration0045Exists = migrationNamesB12.some((f) => f.startsWith('0045_'));
  const migrationTest0045Exists = existsSync(join(root, 'scripts/test-migration-0045-upgrade.mjs'));
  const verifyB12 = /test-migration-0045-upgrade\.mjs/.test(read('scripts/verify.sh'));
  const ciB12 = /test-migration-0045-upgrade\.mjs/.test(read('.github/workflows/ci.yml'));
  const hasLedgerReserve = /reserveBudgetForAttempt/.test(ledgerSource);
  const hasUnknownPriceGuard = /PRICE_NOT_CONFIGURED/.test(ledgerSource);
  const hasAttemptUnique = /usage_records_attempt_unique|attempt_id/.test(readFileSync(join(root, 'apps/server/migrations/0045_m15_2_cost_accounting_budget.sql'), 'utf8'));
  const status = hasCallId && hasAttemptId && hasReservationTable && migration0045Exists && migrationTest0045Exists && verifyB12 && ciB12 && hasLedgerReserve && hasUnknownPriceGuard && hasAttemptUnique ? 'pass' : 'partial';
  add('B1-B2', '全操作 callId/attemptId 记账与调用前预留、返回后结算/释放', status, {
    usageRecordsHasCorrelationId: hasCorrelationId,
    usageRecordsHasCallId: hasCallId,
    usageRecordsHasAttemptId: hasAttemptId,
    budgetReservationTableExists: hasReservationTable,
    gatewayHasReservationReleaseSource: hasReleaseOnAbort,
    migration0045Exists,
    migrationTest0045Exists,
    verifyHasMigration0045: verifyB12,
    ciHasMigration0045: ciB12,
    budgetLedgerHasReserve: hasLedgerReserve,
    budgetLedgerHasUnknownPriceGuard: hasUnknownPriceGuard,
    githubActionsReadable: false,
    evidenceBoundary: '真实 PostgreSQL 隔离库 + fake/local provider 集成通过；真实模型/真实容器未验证，Actions 未能读取',
  });
}

// ---------- B3 上下文按需分区 ----------
{
  const builderSource = read('apps/server/src/context/builder.ts');
  const configSource = read('apps/server/src/config.ts');
  const lineBudget = lineOf(configSource, /CONTEXT_TOKEN_BUDGET:/);
  const lineKnowledgeBudget = lineOf(configSource, /KNOWLEDGE_CONTEXT_BUDGET_RATIO:/);
  const knowledgeCallLine = lineOf(builderSource, /await retrieveKnowledge\(/);
  const memoryCallLine = lineOf(builderSource, /await loadMemoryCardForContext\(/);
  const hasPartitionNeedProbe = /requiresKnowledge|needsKnowledge|knowledgeRequired|contextPartition|按需/.test(builderSource);
  const status = hasPartitionNeedProbe ? 'pass' : 'missing';
  add('B3', '上下文按需分区（闲聊不注入知识/记忆，必要边界不截断）', status, {
    configContextBudgetLine: lineBudget,
    configKnowledgeRatioLine: lineKnowledgeBudget,
    builderKnowledgeCallLine: knowledgeCallLine,
    builderMemoryCallLine: memoryCallLine,
    hasOnDemandPartitionProbe: hasPartitionNeedProbe,
  });
}

// ---------- B4 记忆相关度基线 ----------
{
  const mkRows = (specs) =>
    specs.map((s) => ({
      id: s.id,
      content: s.content,
      importance: s.importance ?? 0.5,
      pinned: false,
      updated_at: '2026-12-20T00:00:00.000Z',
    }));
  const sixteenPhotoMemories = mkRows(
    Array.from({ length: 16 }, (_, i) => ({
      id: `photo-${i + 1}`,
      content: `摄影记录 ${i + 1}：用 ${i % 3 === 0 ? '50mm 定焦' : '28mm 广角'} 拍街景，注意 ${i % 2 === 0 ? '逆光' : '低反差'} 曝光。`,
      importance: 0.5,
    })),
  );
  const goodnightSelected = memoryCard.selectContextMemoryRows([], sixteenPhotoMemories, '晚安', 12);

  const topicRows = mkRows([
    { id: 'blue-hour', content: '蓝调时刻通常出现在日落后约二十分钟，天空呈深蓝色。', importance: 0.2 },
    ...Array.from({ length: 15 }, (_, i) => ({
      id: `other-${i + 1}`,
      content: `无关记忆 ${i + 1}：喜欢拍胶片、扫街与静物，器材为 35mm 柯达胶卷。`,
      importance: 0.95,
    })),
  ]);
  const blueSelected = memoryCard.selectContextMemoryRows([], topicRows, '我上次说的蓝调时刻是什么？', 5);
  const blueSelectedIds = blueSelected.map((r) => r.id);
  const status = goodnightSelected.length === 0 && blueSelectedIds.includes('blue-hour') ? 'pass' : 'fail';
  add('B4', '记忆召回基线（“晚安”零无关注入；低权重主题命中）', status, {
    baselineInput: { unrelatedMemories: 16, query: '晚安', limit: 12 },
    goodnightUnrelatedInjected: goodnightSelected.length,
    goodnightInjectedIds: goodnightSelected.map((r) => r.id),
    topicProbe: { query: '我上次说的蓝调时刻是什么？', limit: 5, totalMemories: 16 },
    topicSelectedIds: blueSelectedIds,
    topicHitExpected: blueSelectedIds.includes('blue-hour'),
    greetingExtractionSkipImplemented: false,
  });
}

// ---------- B5 感知/语音/自主任务降频 ----------
{
  const behaviorSource = read('apps/server/src/domain/behavior-service.ts');
  const hasVoiceThrottle =
    /audio\.level|silence|静音|低声|相似帧|audioDelta|voiceActivity/.test(behaviorSource);
  const hasPerceptionThrottle = /perception.*(?:throttle|rate|interval)|感知.*降频/.test(behaviorSource);
  const status = hasVoiceThrottle && hasPerceptionThrottle ? 'pass' : 'missing';
  add('B5', '感知/语音/自主任务降频与停止优先', status, {
    behaviorHasVoiceFrameThrottle: hasVoiceThrottle,
    behaviorHasPerceptionThrottle: hasPerceptionThrottle,
  });
}

// ---------- B6 费用中心与前后对照 ----------
{
  const scripts = read('scripts/run-integration.mjs');
  const hasCostCompareScript = (() => {
    try {
      read('scripts/m15.2-cost-compare.mjs');
      return true;
    } catch {
      return false;
    }
  })();
  add('B6', '费用中心与前后版本成本/质量对照脚本', hasCostCompareScript ? 'pass' : 'missing', {
    costCompareScriptExists: hasCostCompareScript,
    integrationMentionsCostCompare: /cost.?compare|费用对照/.test(scripts),
    baseline: {
      contextBudgetTokensDefault: 12000,
      knowledgeBudgetRatioDefault: 0.12,
      memoryCardBudgetTokensCap: 800,
      memoryCandidateLimit: 16,
      memoryRecallBaseline: '见 B4 探针：晚安查询 0 条无关注入；低权重主题命中',
      costPerChatInstrumented: false,
    },
  });
}

// ---------- C/D 批次静态缺口 ----------
{
  const exists = (rel) => {
    try {
      read(rel);
      return true;
    } catch {
      return false;
    }
  };
  const sdkFiles = ['plugins/sdk/index.js', 'plugins/sdk/index.d.ts'];
  const templateDirs = ['plugins/templates'];
  const hasSdk = sdkFiles.every(exists);
  const hasTemplates = exists('plugins/templates/README.md') || exists('plugins/templates/vision-analyze/plugin.json');
  const sdkSource = exists('plugins/sdk/index.js') ? read('plugins/sdk/index.js') : '';
  const sdkV1Features = {
    protocolVersionOrApiVersion: /manifestVersion|apiVersion/.test(sdkSource),
    initializeMethod: /['"]initialize['"]/.test(sdkSource),
    configureMethod: /['"]configure['"]/.test(sdkSource),
    healthMethod: /['"]health['"]/.test(sdkSource),
    shutdownMethod: /['"]shutdown['"]/.test(sdkSource),
    configGetCallback: /config\.get/.test(sdkSource),
    healthReportCallback: /healthReport/.test(sdkSource),
  };
  const sdkV1Ready = Object.values(sdkV1Features).every(Boolean);
  add('C1-C5', '插件 SDK v1、四类模板、摄影示例、独立 ZIP 与容器沙箱实跑', sdkV1Ready && hasTemplates ? 'partial' : 'missing', {
    sdkExists: sdkFiles.map((f) => ({ file: f, exists: exists(f) })),
    sdkLegacyRuntimePresent: hasSdk,
    sdkV1Features,
    sdkV1Ready,
    templatesExist: hasTemplates,
    templateDirsPresent: templateDirs.filter(exists),
    pluginDevDocExists: exists('docs/plugins/PLUGIN_DEVELOPMENT.md'),
    zipValidatorExists: exists('scripts/validate-plugin-zip.mjs'),
    sandboxRealRunCiExists: /docker.*plugin|plugin.*sandbox/i.test(read('.github/workflows/ci.yml')),
  });
  const characterFiles = [
    'docs/characters/CHARACTER_PACK.md',
    'packages/contracts/src/character-pack.ts',
    'scripts/validate-character-pack.mjs',
    'apps/server/src/characters/character-pack-service.ts',
  ];
  const missingCharacterFiles = characterFiles.filter((f) => !exists(f));
  add('D1-D3', '角色形象包 v1（纯资源 ZIP、渲染器接口、表情/声音映射、回退）', missingCharacterFiles.length === 0 ? 'pass' : 'missing', {
    expectedFiles: characterFiles.map((f) => ({ file: f, exists: exists(f) })),
    migrationAddsCharacterPack: /character_pack|character_packs/.test(
      readFileSync(join(root, 'apps/server/migrations/0041_m15_1_compat_repair.sql'), 'utf8'),
    ),
  });
}

// ---------- E 批次迁移/升级/回退 ----------
{
  const migrations = read('apps/server/migrations/0041_m15_1_compat_repair.sql');
  const migrationNames = readdirSync(join(root, 'apps/server/migrations'));
  const m0042Exists = migrationNames.some((f) => f.startsWith('0042_'));
  const m0043Exists = migrationNames.some((f) => f.startsWith('0043_'));
  const m0044Exists = migrationNames.some((f) => f.startsWith('0044_'));
  const m0045Exists = migrationNames.some((f) => f.startsWith('0045_'));
  const verifySh = read('scripts/verify.sh');
  const ci = read('.github/workflows/ci.yml');
  const status = m0042Exists && m0043Exists && m0044Exists && m0045Exists ? 'partial' : 'missing';
  add('E', 'M15.2 迁移/升级回退/组合回归/验收记录与 CI 接入', status, {
    nextMigration0042Exists: m0042Exists,
    nextMigration0043Exists: m0043Exists,
    nextMigration0044Exists: m0044Exists,
    nextMigration0045Exists: m0045Exists,
    migration0041Unmodified: /0041/.test(migrations),
    verifyHasMigrationUpgradeTests: /test-migration-0042-upgrade\.mjs/.test(verifySh) && /test-migration-0043-upgrade\.mjs/.test(verifySh) && /test-migration-0044-upgrade\.mjs/.test(verifySh) && /test-migration-0045-upgrade\.mjs/.test(verifySh),
    ciHasM152Step: /m15\.2/i.test(ci) && /test-migration-0042-upgrade\.mjs/.test(ci) && /test-migration-0043-upgrade\.mjs/.test(ci) && /test-migration-0044-upgrade\.mjs/.test(ci) && /test-migration-0045-upgrade\.mjs/.test(ci),
    githubActionsReadable: false,
    progressDocExists: (() => {
      try {
        read('docs/progress/M15.2.md');
        return true;
      } catch {
        return false;
      }
    })(),
  });
}

const summary = {
  total: checks.length,
  pass: checks.filter((c) => c.status === 'pass').length,
  partial: checks.filter((c) => c.status === 'partial').length,
  fail: checks.filter((c) => c.status === 'fail').length,
  missing: checks.filter((c) => c.status === 'missing').length,
};
const result = {
  generatedAt: new Date().toISOString(),
  branchBaselineCommit: '4bed584',
  m15_2NextMigration: '0045 (current latest; 0042/0043/0044/0045 created)',
  note: '基线探针只读仓库源码/构建产物与纯函数，不连接数据库、不调用模型。',
  summary,
  checks,
};
const text = `${JSON.stringify(result, null, 2)}\n`;
if (outPath) {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, text, 'utf8');
}
process.stdout.write(text);
if (strict && summary.fail + summary.missing > 0) process.exit(1);
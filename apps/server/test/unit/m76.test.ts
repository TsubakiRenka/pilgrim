import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { pluginManifestSchema } from '@pilgrim/contracts';
import { evaluatePolicy } from '../../src/policy/engine.js';
import {
  redactForLog,
  redactLogString,
  summarizeErrorForLog,
  LOG_REDACT_PATHS,
} from '../../src/lib/log-redaction.js';
import {
  computeObservationSalience,
  proactiveThreshold,
} from '../../src/perception/attention-service.js';
import {
  extractExplorationUrl,
  canRunReadonlyExploration,
  explorationDailyLimit,
} from '../../src/autonomy/exploration-service.js';
import {
  resolveRetentionRules,
  computeCutoff,
  DEFAULT_RETENTION_RULES,
} from '../../src/ops/retention-service.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const serverSrc = (rel: string) => readFileSync(join(root, 'apps/server/src', rel), 'utf8');
const webSrc = (rel: string) => readFileSync(join(root, 'apps/web/src', rel), 'utf8');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');
const require = createRequire(import.meta.url);

describe('Phase 6 Ops hardening / product shell / vision extras', () => {
  it('0027 迁移：观察注意力字段、运维索引与 retention_runs 回执表（可重复执行）', () => {
    const sql = read('apps/server/migrations/0027_ops_vision.sql');
    expect(sql).toContain('ALTER TABLE observations ADD COLUMN IF NOT EXISTS attention_score numeric(4,3)');
    expect(sql).toContain('attention_reason text');
    expect(sql).toContain('attention_evaluated_at timestamptz');
    expect(sql).toContain('observations_attention_score_check');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS retention_runs');
    expect(sql).toContain('CREATE INDEX IF NOT EXISTS outbox_status_available_idx');
    expect(sql).toContain('CREATE INDEX IF NOT EXISTS jobs_status_available_idx');
    expect(sql).toContain('CREATE INDEX IF NOT EXISTS audit_records_tenant_created_idx');
    expect(sql).toContain('ALTER TABLE privacy_exports ADD COLUMN IF NOT EXISTS expires_at timestamptz');
    expect(sql).not.toMatch(/DROP TABLE|DROP COLUMN/i);
  });

  it('结构化日志脱敏：敏感键、Bearer/令牌/键值对与错误摘要均不泄露原文', () => {
    const payload = {
      authorization: 'Bearer abcdef123456',
      cookie: 'sid=secret-cookie',
      password: 'p@ssw0rd',
      nested: { token: 'tok_live_123456789', note: '用户纠正原文', safe: 'ok' },
      message: 'Bearer zzzzz999999 and password=hunter2 sk-abcdefgh12345',
      arr: [{ secret: 'xyz', content: '隐私正文' }],
    };
    const redacted = redactForLog(payload) as Record<string, unknown>;
    const text = JSON.stringify(redacted);
    expect(text).not.toContain('abcdef123456');
    expect(text).not.toContain('secret-cookie');
    expect(text).not.toContain('p@ssw0rd');
    expect(text).not.toContain('tok_live_123456789');
    expect(text).not.toContain('用户纠正原文');
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain('sk-abcdefgh12345');
    expect(text).not.toContain('隐私正文');
    expect(text).toContain('[REDACTED]');
    expect((redacted.nested as Record<string, unknown>).safe).toBe('ok');
    expect(redactLogString('Authorization: Bearer eyJhbGciOi.abc.def')).not.toContain('eyJhbGciOi');
    expect(LOG_REDACT_PATHS).toContain('req.headers.authorization');
    expect(LOG_REDACT_PATHS).toContain('req.headers.cookie');
    const err = new Error('token=abcdef123456 failed');
    expect(summarizeErrorForLog(err).message).not.toContain('abcdef123456');
    expect(summarizeErrorForLog('openai sk-zzzzzzzzzzzzzz')).not.toContain('sk-zzzzzzzzzzzzzz');
    const app = serverSrc('http/app.ts');
    expect(app).toContain('redact: { paths: LOG_REDACT_PATHS, censor: \'[REDACTED]\' }');
    expect(app).toContain('Content-Security-Policy');
    expect(app).toContain('Strict-Transport-Security');
  });

  it('Retention Worker：默认规则覆盖全部数据类型、env 覆盖/非法回落、自定义截止时间', () => {
    const ids = DEFAULT_RETENTION_RULES.map((r) => r.id);
    for (const required of [
      'usage_records',
      'audit_records',
      'privacy_exports',
      'dead_letters',
      'jobs_finished',
      'outbox_delivered',
      'context_packages',
      'messages',
      'observations',
      'external_sources_expired',
      'knowledge_archived',
      'media_unmanaged',
    ]) {
      expect(ids).toContain(required);
    }
    const rules = resolveRetentionRules({ RETENTION_DAYS_MESSAGES: '30', RETENTION_DAYS_AUDIT_RECORDS: 'abc' } as never);
    expect(rules.find((r) => r.id === 'messages')?.days).toBe(30);
    expect(rules.find((r) => r.id === 'audit_records')?.days).toBe(365);
    expect(computeCutoff(new Date('2026-03-01T00:00:00Z'), 30).toISOString()).toBe('2026-01-30T00:00:00.000Z');
    const svc = serverSrc('ops/retention-service.ts');
    expect(svc).toContain('SELECT pg_advisory_xact_lock');
    expect(svc).toContain('INSERT INTO retention_runs');
    expect(svc).toContain("action: 'ops.retention_run'");
    expect(svc).toContain('dryRun = opts.dryRun !== false');
    expect(svc).toContain('AND deleted_at IS NULL');
    expect(svc).toContain('reconcileDeletionResiduals');
    const routes = serverSrc('http/routes-ops.ts');
    expect(routes).toContain("app.get('/ops/health'");
    expect(routes).toContain("app.get('/ops/retention'");
    expect(routes).toContain("app.post('/ops/retention/run'");
    expect(routes).toContain("app.get('/ops/deletion-reconcile'");
    expect(routes).toContain("body.dryRun !== false");
    const ops = serverSrc('ops/ops-service.ts');
    expect(ops).toContain('getHealthSummary');
    expect(ops).toContain('failedJobs24h');
    expect(ops).toContain('usage24h');
  });

  it('备份/恢复/CI/verify 脚本：安全闸门、隔离演练、CI 服务与发布检查', () => {
    const backup = read('scripts/backup.sh');
    expect(backup).toContain('pg_dump --format=custom');
    expect(backup).toContain('BACKUP_ENCRYPTION_KEY');
    expect(backup).toContain('sha256sum');
    const restore = read('scripts/restore.sh');
    expect(restore).toContain('RESTORE_ALLOW_NON_TEST');
    expect(restore).toContain('RESTORE_CONFIRM');
    expect(restore).toContain('sha256sum -c');
    expect(restore).toContain('--clean --if-exists');
    expect(restore).toContain('test|restore|drill');
    const drill = read('scripts/restore-drill.sh');
    expect(drill).toContain('companion_restore_drill');
    expect(drill).toContain('CREATE DATABASE');
    expect(drill).toContain('恢复计数不一致');
    expect(drill).toContain('DROP DATABASE');
    const verify = read('scripts/verify.sh');
    expect(verify).toContain('npm run replay');
    expect(verify).toContain('restore-drill.sh');
    expect(verify).toContain('未验证');
    const ci = read('.github/workflows/ci.yml');
    expect(ci).toContain('node-version: \'22\'');
    expect(ci).toContain('npm ci');
    expect(ci).toContain('pgvector/pgvector:pg16');
    expect(ci).toContain('bash scripts/verify.sh');
    expect(ci).toContain('VERIFY_SKIP_BUILD_TEST=0');
    const replay = read('scripts/replay.mjs');
    expect(replay).toContain('fixtures/replay-v03.json');
    expect(replay).toContain('relationship-guards.js');
    expect(replay).toContain('FakeClock');
  });

  it('感知注意力：规则评分（指令/问题/媒体/兴趣/重复/噪声）与阈值、幂等评估接线', () => {
    const cmd = computeObservationSalience({ modality: 'text', text: '@伙伴 请记住 我下周要考试 帮我提醒' });
    expect(cmd.score).toBeGreaterThanOrEqual(0.75);
    expect(cmd.reason).toContain('explicit_or_command');
    const q = computeObservationSalience({ modality: 'text', text: '为什么天空是蓝色的？' });
    expect(q.reason).toContain('question');
    expect(q.score).toBeGreaterThan(0.2);
    const media = computeObservationSalience({ modality: 'image', text: '' });
    expect(media.reason).toContain('media:image');
    const noise = computeObservationSalience({ modality: 'text', text: '嗯嗯' });
    expect(noise.score).toBeLessThan(0.1);
    expect(noise.reason).toContain('low_information');
    const interest = computeObservationSalience({ modality: 'text', text: '我最近喜欢摄影，想长期学习' });
    expect(interest.reason).toContain('goal_or_interest_cue');
    const dup = computeObservationSalience({ modality: 'text', text: '我喜欢摄影', recentDuplicate: true });
    const fresh = computeObservationSalience({ modality: 'text', text: '我喜欢摄影' });
    expect(dup.score).toBeLessThan(fresh.score);
    const withEnv = process.env.ATTENTION_PROACTIVE_THRESHOLD;
    process.env.ATTENTION_PROACTIVE_THRESHOLD = '0.8';
    expect(proactiveThreshold()).toBe(0.8);
    if (withEnv === undefined) delete process.env.ATTENTION_PROACTIVE_THRESHOLD;
    else process.env.ATTENTION_PROACTIVE_THRESHOLD = withEnv;

    const svc = serverSrc('perception/attention-service.ts');
    expect(svc).toContain('attention_evaluated_at IS NULL');
    expect(svc).toContain('attention_score=$4, attention_reason=$5, attention_evaluated_at=$6');
    expect(svc).toContain("action: 'observation.attention_evaluated'");
    expect(svc).not.toContain("jobType: 'proactive.message'");
    expect(svc).not.toContain('attention-proactive:');
    expect(svc).toContain('intakeBehaviorCandidateInTx');
    expect(svc).toContain('attentionBehaviorDedupeKey');
    expect(svc).not.toContain('INSERT INTO knowledge_items');
    const handlers = serverSrc('jobs/handlers.ts');
    expect(handlers).toContain("registerJobHandler('attention.observation'");
    expect(handlers).toContain('evaluateObservationAttention');
    expect(handlers).toContain("jobType: 'attention.observation'");
    expect(handlers).toContain('attention-observation:');
  });

  it('世界状态提案：world.extract 仍只写候选，同时生成待审批 world_state 提案；不自动改身份/目标', () => {
    const svc = serverSrc('autonomy/autonomy-service.ts');
    expect(svc).toContain("targetType: 'world_state'");
    expect(svc).toContain("operation: 'add'");
    expect(svc).toContain('idempotencyKey: `world-proposal:${entryId}`');
    expect(svc).toContain("status: 'candidate'");
    expect(svc).toContain("actorType: 'agent_runtime'");
    expect(svc).toContain('绝');
    expect(svc).not.toContain('UPDATE world_states');
    expect(svc).not.toContain('UPDATE identity_snapshots');
  });

  it('自主只读探索：URL 提取、全部门禁、仅 web.fetch_readonly 经 ActionGateway、调度器接入', () => {
    expect(extractExplorationUrl('长期目标：研究 https://example.com/a?b=1。然后总结')).toBe('https://example.com/a?b=1');
    expect(extractExplorationUrl('没有链接')).toBeNull();
    expect(extractExplorationUrl('javascript:alert(1)')).toBeNull();
    expect(extractExplorationUrl('file:///etc/passwd')).toBeNull();

    expect(canRunReadonlyExploration({ relationshipStatus: 'active', proactiveEnabled: true, consentOk: true, dailyBudgetOk: true }).allowed).toBe(true);
    expect(canRunReadonlyExploration({ relationshipStatus: 'active', proactiveEnabled: false, consentOk: true, dailyBudgetOk: true }).reason).toBe('AUTONOMY_DISABLED');
    expect(canRunReadonlyExploration({ relationshipStatus: 'paused_by_user', proactiveEnabled: true, consentOk: true, dailyBudgetOk: true }).allowed).toBe(false);
    expect(canRunReadonlyExploration({ relationshipStatus: 'ended_by_user', proactiveEnabled: true, consentOk: true, dailyBudgetOk: true }).allowed).toBe(false);
    expect(canRunReadonlyExploration({ relationshipStatus: 'active', proactiveEnabled: true, consentOk: false, dailyBudgetOk: true }).reason).toBe('CONSENT_REQUIRED');
    expect(canRunReadonlyExploration({ relationshipStatus: 'active', proactiveEnabled: true, consentOk: true, dailyBudgetOk: false }).reason).toBe('BUDGET_EXHAUSTED');
    expect(canRunReadonlyExploration({ relationshipStatus: 'active', proactiveEnabled: true, consentOk: true, dailyBudgetOk: true, quietHours: true }).reason).toBe('QUIET_HOURS');
    expect(explorationDailyLimit()).toBeGreaterThan(0);

    const svc = serverSrc('autonomy/exploration-service.ts');
    expect(svc).toContain("toolName: 'web.fetch_readonly'");
    expect(svc).toContain('proposeAction(');
    expect(svc).toContain('executeAction(');
    expect(svc).toContain("actorType: 'agent_runtime'");
    expect(svc).toContain('hasActiveScope(tenantId, userId, \'web.fetch\')');
    expect(svc).toContain('getProactiveSettings');
    expect(svc).toContain('exploration.readonly_skipped');
    expect(svc).not.toContain('safeFetch(');
    expect(svc).not.toContain('fetch(');
    const scheduler = serverSrc('domain/scheduler-service.ts');
    expect(scheduler).toContain('explorationCandidates');
    expect(scheduler).not.toContain("jobType: 'exploration.readonly'");
    expect(scheduler).not.toContain("jobType: 'proactive.message'");
    expect(scheduler).toContain("triggerType: 'exploration_schedule'");
    expect(scheduler).toContain('extractExplorationUrl(g.description)');
    expect(scheduler).toContain("r.status='active'");
    expect(scheduler).toContain('intakeBehaviorCandidate');
    const handlers = serverSrc('jobs/handlers.ts');
    expect(handlers).toContain("registerJobHandler('exploration.readonly'");
    expect(handlers).toContain('runScheduledReadonlyExploration');
    const routes = serverSrc('http/routes-autonomy.ts');
    expect(routes).toContain("app.post('/autonomy/explore'");
    expect(routes).toContain('requireOwner(req)');
    expect(routes).toContain("app.get('/autonomy/world-entries'");
    expect(routes).toContain("app.get('/autonomy/attention'");
    expect(serverSrc('http/app.ts')).toContain('autonomyRoutes');
  });

  it('expression.play / device.control 策略与参考插件：本地可逆允许、设备默认拒绝（确认也不放行）', () => {
    process.env.NODE_ENV = process.env.NODE_ENV ?? 'test';
    process.env.DATABASE_URL = process.env.DATABASE_URL ?? 'postgresql://test:test@127.0.0.1:5432/companion_test';
    process.env.APP_MASTER_KEY = process.env.APP_MASTER_KEY ?? Buffer.alloc(32, 7).toString('base64');
    const expr = evaluatePolicy({
      toolName: 'expression.play',
      arguments: { expression: 'happy', intensity: 0.8, durationMs: 3000 },
    });
    expect(expr.decision).toBe('allow_with_constraints');
    const badExpr = evaluatePolicy({ toolName: 'expression.play', arguments: { expression: '<script>' } });
    expect(badExpr.decision).toBe('deny');
    const device = evaluatePolicy({
      toolName: 'device.control',
      arguments: { deviceId: 'sim-lock-1', action: 'unlock' },
      hasUserConfirmation: true,
    });
    expect(device.decision).toBe('deny');
    expect(device.reasons[0]?.code).toBe('R4_PHYSICAL_DENY');

    for (const [id, kind, action] of [
      ['web-expression', 'output_executor', 'expression.play'],
      ['fake-device', 'tool', 'device.status'],
    ] as const) {
      const raw = JSON.parse(read(`plugins/first-party/${id}/plugin.json`));
      const parsed = pluginManifestSchema.parse(raw);
      expect(parsed.id).toBe(id);
      expect(parsed.kind).toBe(kind);
      expect(parsed.permissions.network).toBe(false);
      expect(parsed.provides?.actions).toContain(action);
      expect(JSON.stringify(parsed.configSchema)).not.toMatch(/token|secret|password/i);
      const dist = read(`plugins/first-party/${id}/dist/index.js`);
      expect(dist).toContain('definePlugin');
    }
    const fake = read('plugins/first-party/fake-device/dist/index.js');
    expect(fake).toContain("errorCode: 'POLICY_DENIED'");
    expect(fake).toContain('simulated: true');
    const webExpr = read('plugins/first-party/web-expression/dist/index.js');
    expect(webExpr).toContain("renderer: 'web-expression'");
    expect(webExpr).not.toContain('fetch(');
    const doc = read('docs/plugins/expression-device.md');
    expect(doc).toContain('device.control');
    expect(doc).toContain('默认拒绝');
    expect(doc).toContain('expression.play');
  });

  it('产品壳：四区导航/她的世界/设置/旧路由兼容/表情展示/保留期面板/PWA/可访问性', () => {
    const nav = webSrc('navigation.ts');
    for (const zone of ["label: '陪伴'", "label: '她的世界'", "label: '共同回忆'", "label: '设置'"]) {
      expect(nav).toContain(zone);
    }
    expect(nav.indexOf("label: '陪伴'")).toBeLessThan(nav.indexOf("label: '她的世界'"));
    expect(nav.indexOf("label: '她的世界'")).toBeLessThan(nav.indexOf("label: '共同回忆'"));
    expect(nav.indexOf("label: '共同回忆'")).toBeLessThan(nav.indexOf("label: '设置'"));
    // 旧地址作为别名保留深链兼容；渠道为实验性延后范围，主入口隐藏。
    expect(nav).toContain("aliases: ['/capabilities']");
    expect(nav).toContain("aliases: ['/channels']");
    const layout = webSrc('components/Layout.tsx');
    expect(layout).toContain('aria-label="四区主导航"');
    expect(layout).toContain("ZONES.map");
    expect(layout).not.toContain("label: '渠道与消息'");
    const app = webSrc('App.tsx');
    expect(app).toContain('path="/growth"');
    expect(app).toContain('path="/system"');
    expect(app).toContain('path="/capabilities"');
    expect(app).toContain('path="/settings"');
    expect(webSrc('pages/Partners.tsx')).toContain('ProactiveSettingsCard');
    expect(webSrc('pages/Growth.tsx')).not.toContain('ProactiveSettingsCard');
    // M15.3.3：她的世界首屏不再堆叠六宫格概览/待办摘要，改为生活化今天视图 + 顶部二级页签。
    expect(webSrc('pages/Growth.tsx')).toContain('data-testid="growth-today"');
    expect(webSrc('pages/Growth.tsx')).not.toContain('world-summary');
    expect(webSrc('pages/Growth.tsx')).not.toContain('/autonomy/world-entries');
    expect(webSrc('pages/Growth.tsx')).not.toContain('/autonomy/attention');
    expect(webSrc('pages/SystemHub.tsx')).toContain('设置');
    expect(webSrc('pages/SystemHub.tsx')).toContain('退出登录');
    expect(webSrc('pages/System.tsx')).toContain('OpsHardeningPanel');
    expect(webSrc('pages/System.tsx')).toContain('/ops/retention/run');
    expect(webSrc('pages/System.tsx')).toContain('/ops/health');
    expect(webSrc('pages/System.tsx')).toContain('window.confirm');
    expect(webSrc('pages/Chat.tsx')).toContain('/actions/effects/latest');
    expect(webSrc('pages/Chat.tsx')).toContain('expressionEffect');
    expect(webSrc('pages/Chat.tsx')).toContain('aria-live="polite"');
    const html = read('apps/web/index.html');
    expect(html).toContain('manifest.webmanifest');
    expect(html).toContain('theme-color');
    const main = webSrc('main.tsx');
    expect(main).toContain('serviceWorker.register');
    expect(main).toContain('isSecureContext');
    const sw = read('apps/web/public/sw.js');
    expect(sw).toContain("url.pathname.startsWith('/api/')");
    expect(sw).toContain("url.pathname === '/healthz'");
    expect(sw).not.toContain('cache.put(req, res)');
    const manifest = JSON.parse(read('apps/web/public/manifest.webmanifest'));
    expect(manifest.start_url).toBe('/chat');
    expect(manifest.display).toBe('standalone');
    const caddy = read('deploy/Caddyfile');
    expect(caddy).toContain('worker-src');
    expect(caddy).toContain('manifest-src');
    const httpsExample = read('deploy/Caddyfile.https.example');
    expect(httpsExample).toContain('Strict-Transport-Security');
    expect(httpsExample).toContain('/internal/*');
    expect(httpsExample).toContain('tls internal');
  });
});
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isExplicitLocalPrivateIp } from '../../src/lib/safe-http.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const serverSrc = (rel: string) => readFileSync(join(root, 'apps/server/src', rel), 'utf8');
const webSrc = (rel: string) => readFileSync(join(root, 'apps/web/src', rel), 'utf8');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

describe('v0.3 复核门禁修复回归（Critical / 隐私安全 / 迁移 / 脚本）', () => {
  it('0029 修复迁移：observations/memory_records 补 owner、外键、重复消息去重与 consent_ref 校验', () => {
    const sql = read('apps/server/migrations/0029_review_fixes.sql');
    expect(sql).toMatch(/ALTER TABLE observations ADD COLUMN IF NOT EXISTS owner_user_id uuid/);
    expect(sql).toMatch(/ALTER TABLE memory_records ADD COLUMN IF NOT EXISTS owner_user_id uuid/);
    expect(sql).toContain('UPDATE observations SET owner_user_id');
    expect(sql).toContain('messages_source_plugin_instance_id_fkey');
    expect(sql).toContain('messages_channel_external_uq');
    expect(sql).toContain(':dup:');
    expect(sql).toContain("external_sources");
    expect(sql).toContain('consent_ref');
    expect(sql).not.toMatch(/DROP TABLE|DROP COLUMN/i);
    // 0028 仍是全注释草稿且被迁移器排除
    const draft = read('apps/server/migrations/0028_contract_draft.sql');
    expect(draft.split('\n').every((l) => l.trim() === '' || l.trim().startsWith('--'))).toBe(true);
    const migrate = serverSrc('db/migrate.ts');
    expect(migrate).toContain("endsWith('_draft.sql')");
    expect(migrate).toContain("endsWith('.draft.sql')");
  });

  it('Critical 真实库：attention 参数类型分离、chat owner 过滤、data-migrate UUID 比较与 sourceId 非空守卫', () => {
    const attention = serverSrc('perception/attention-service.ts');
    expect(attention).toContain('id=$3::uuid');
    expect(attention).toContain('source_ref=$4::text');
    const chat = serverSrc('domain/chat-service.ts');
    expect(chat).toContain("visibility_scope='private' AND (m.owner_user_id=$3 OR m.owner_user_id IS NULL)");
    expect(chat).toContain('m.owner_user_id=$3');
    const proposal = serverSrc('domain/proposal-service.ts');
    expect(proposal).toContain('owner_user_id');
    const migrate = read('scripts/data-migrate.mjs');
    expect(migrate).toContain('dmi.item_id=m.id');
    expect(migrate).not.toContain("m.id::text");
    expect(migrate).toContain('sourceId');
    const feedback = serverSrc('domain/message-feedback-service.ts');
    expect(feedback).not.toContain('.catch(() => undefined)');
    expect(feedback).toContain('createProposalInTx');
    expect(feedback).toContain('proposalId');
  });

  it('safe-http：local_only 仅显式放行私网/环回，拒绝元数据/链路本地/CGNAT；逐跳白名单与跨域去凭据', () => {
    expect(isExplicitLocalPrivateIp('10.1.2.3')).toBe(true);
    expect(isExplicitLocalPrivateIp('192.168.1.5')).toBe(true);
    expect(isExplicitLocalPrivateIp('172.16.0.9')).toBe(true);
    expect(isExplicitLocalPrivateIp('127.0.0.1')).toBe(true);
    expect(isExplicitLocalPrivateIp('169.254.169.254')).toBe(false);
    expect(isExplicitLocalPrivateIp('100.64.0.1')).toBe(false);
    expect(isExplicitLocalPrivateIp('8.8.8.8')).toBe(false);
    const src = serverSrc('lib/safe-http.ts');
    expect(src).toContain('allowedHostSet');
    expect(src).toContain('nextUrl.origin !== validated.url.origin');
    expect(src).toContain('REDIRECT_HOST_NOT_ALLOWED');
    expect(src).toContain('sanitizeHeaders(init.headers, init.allowAuthorization === true)');
    const op = serverSrc('operations/operation-service.ts');
    expect(op).toContain('allowedHosts: op.allowedHosts');
    expect(op).toContain('capability_key');
  });

  it('隐私安全：知识 ACL/去重隔离、权限路由、删除传播、导出与插件上下文/媒体越权', () => {
    const k = serverSrc('knowledge/knowledge-service.ts');
    expect(k).toContain('pg_advisory_xact_lock');
    expect(k).toContain("visibility_scope=$4");
    expect(k).toContain('JOIN external_sources');
    expect(k).toContain('contradicts');
    // 验证任务加载条目/证据/跨条目冲突时均带 owner/可见域来源 ACL。
    const valFn = k.slice(k.indexOf('export async function validateKnowledgeForJob'), k.indexOf('export async function embedKnowledgeForJob'));
    expect(valFn).toContain('k.visibility_scope');
    expect(valFn).toContain('s.visibility_scope');
    expect(valFn).toContain('s2.owner_user_id');
    expect(serverSrc('knowledge/retrieval-service.ts')).toContain("s.visibility_scope='user' AND s.owner_user_id=$3");
    expect(serverSrc('operations/operation-service.ts')).toContain('c.declared_capabilities ? r.capability_key');
    const val = serverSrc('knowledge/validation.ts');
    expect(val.indexOf('contentHash')).toBeLessThan(val.indexOf('doi'));
    expect(serverSrc('http/routes-autonomy.ts')).toContain('requireOwner');
    expect(serverSrc('autonomy/autonomy-service.ts')).toContain('observationId');
    expect(serverSrc('knowledge/source-service.ts')).not.toContain("'interest.evidence_added'");
    const del = serverSrc('privacy/deletion-service.ts');
    expect(del).toContain('world_entries');
    expect(del).toContain('attention_evaluations');
    expect(del).toContain('message_feedback');
    expect(del).toContain('channel_delivery_receipts');
    expect(del).toContain('external_conversation_refs');
    const exp = serverSrc('privacy/export-service.ts');
    expect(exp).toContain('channelIdentityBindings');
    expect(exp).toContain('messageFeedback');
    const manager = serverSrc('plugins/manager.ts');
    expect(manager).toContain('actorFromHostContext');
    expect(manager).not.toContain('ORDER BY created_at LIMIT 1');
    expect(serverSrc('plugins/host.ts')).toContain('host_call_id');
    expect(serverSrc('plugins/zip.ts')).toContain('con|prn|aux|nul');
    expect(serverSrc('media/media-service.ts')).toContain('CONSENT_REQUIRED');
  });

  it('OneBot 插件：默认仅本机监听、无令牌拒绝启动、常量时间鉴权与媒体 SSRF 限制', () => {
    const plugin = read('plugins/experimental/qq-onebot/dist/index.js');
    expect(plugin).toContain("listenHost || '127.0.0.1'");
    expect(plugin).toContain('ACCESS_TOKEN_REQUIRED');
    expect(plugin).toContain('safeTokenEqual');
    expect(plugin).toContain('assertPublicMediaUrl');
    expect(plugin).toContain('redirect');
    expect(plugin).not.toContain("'0.0.0.0'");
  });

  it('保留期/备份恢复/日志脱敏/预算与流式中断/TTS/契约修复接线', () => {
    const ret = serverSrc('ops/retention-service.ts');
    expect(ret).toContain("retention_class <> 'user_managed'");
    expect(ret).not.toContain("privacy_scope <> 'user_managed'");
    expect(ret).toContain("'published'");
    expect(ret).toContain("'dead'");
    expect(ret).toContain('purgeMediaObject');
    expect(ret).toContain('3650');
    const sched = serverSrc('domain/scheduler-service.ts');
    expect(sched).toContain('media.cleanup');
    expect(sched).toContain('ops.retention.dry_run');
    const logger = serverSrc('lib/logger.ts');
    expect(logger).toContain('redactForLog');
    expect(logger).toContain('redactLogString');
    expect(serverSrc('capabilities/gateway.ts')).toContain('streamedText');
    expect(serverSrc('capabilities/gateway.ts')).toContain('estimated: true');
    expect(serverSrc('domain/budget-service.ts')).toContain('UNKNOWN_COST');
    expect(webSrc('pages/Chat.tsx')).toContain('proposed.request.argsHash');
    expect(webSrc('pages/Chat.tsx')).toContain('proposed.request.version');
    const contracts = read('packages/contracts/src/operations.ts');
    expect(contracts).toContain('operationCapabilityRefine');
    const restore = read('scripts/restore.sh');
    expect(restore).toContain('RESTORE_CONFIRM');
    expect(restore).toContain('--single-transaction --exit-on-error');
    expect(restore).toContain('test|restore|drill');
    const drill = read('scripts/restore-drill.sh');
    expect(drill).toContain('NA');
    expect(drill).toContain('SCRIPT_DIR');
    const ci = read('.github/workflows/ci.yml');
    expect(ci).toContain('pgvector/pgvector:pg16');
    expect(ci).toContain('bash scripts/verify.sh');
    const integ = read('scripts/run-integration.mjs');
    expect(integ).toContain('0029_review_fixes.sql');
    expect(integ).toContain('messages_channel_external_uq');
    expect(integ).toContain('新应用 0 个迁移');
  });
});

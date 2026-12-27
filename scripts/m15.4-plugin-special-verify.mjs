#!/usr/bin/env node
// M15.4 QQ/B站专项服务层真实 PostgreSQL 验证（非真实 QQ/B站平台 E2E；不调用真实模型/TTS）。
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (!process.env.DATABASE_URL) { console.error('DATABASE_URL 未配置'); process.exit(2); }
process.env.APP_MASTER_KEY ||= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';
const dist = path.join(root, 'apps/server/dist');
if (!existsSync(path.join(dist, 'domain/qq-group-service.js'))) { console.error('缺少 dist，请先 npm run build:server'); process.exit(2); }
const dbMod = await import(path.join(dist, 'db/pool.js'));
const channelMod = await import(path.join(dist, 'channels/channel-service.js'));
const qqMod = await import(path.join(dist, 'domain/qq-group-service.js'));
const biliMod = await import(path.join(dist, 'domain/bilibili-service.js'));
const pool = dbMod.getPool();
const q = (sql, params) => pool.query(sql, params);
const n = async (sql, params) => Number((await q(sql, params)).rows[0].n);

const T = randomUUID(), U = randomUUID(), A = randomUUID();
await q(`INSERT INTO tenants(id,name) VALUES ($1,'M15.4 专项服务验证')`, [T]);
await q(`INSERT INTO users(id,tenant_id,username,password_hash,role) VALUES ($1,$2,$3,'x','owner')`, [U, T, `m154_${U.slice(0, 8)}`]);
await q(`INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'M15.4 伙伴')`, [A, T]);

const manifestQq = {
  manifestVersion: 1, id: 'qq-onebot', name: 'QQ插件', version: '1.1.0', apiVersion: '1', kind: 'input_channel',
  author: 'Pilgrim', description: 'M15.4 QQ 服务验证', entry: { type: 'process', command: 'node', args: ['dist/index.js'] },
  requires: { capabilities: [] }, permissions: { capabilities: [], network: false, storage: 'plugin', maxConcurrentCalls: 2, maxExecutionMs: 5000 },
  provides: { channel: 'qq' }, configSchema: { type: 'object', properties: {} },
};
const manifestBili = {
  manifestVersion: 1, id: 'bilibili', name: 'B站插件', version: '1.0.0', apiVersion: '1', kind: 'input_channel',
  author: 'Pilgrim', description: 'M15.4 B站服务验证', entry: { type: 'process', command: 'node', args: ['dist/index.js'] },
  requires: { capabilities: [] }, permissions: { capabilities: [], network: false, storage: 'plugin', maxConcurrentCalls: 2, maxExecutionMs: 5000 },
  provides: { channel: 'bilibili' }, configSchema: { type: 'object', properties: {} },
};
async function createInst(pluginId, manifest, key, config) {
  const install = randomUUID(), inst = randomUUID();
  await q(
    `INSERT INTO plugin_installations(id,tenant_id,plugin_id,version,manifest,checksum,source,trust_level,approved_permissions)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6,'builtin','first_party',$7::jsonb)`,
    [install, T, pluginId, manifest.version, JSON.stringify(manifest), 'b'.repeat(64), JSON.stringify(manifest.permissions)],
  );
  await q(
    `INSERT INTO plugin_instances(id,tenant_id,installation_id,instance_key,display_name,config,platform_binding,enabled)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,'{}'::jsonb,true)`,
    [inst, T, install, key, manifest.name, JSON.stringify(config)],
  );
  return inst;
}
const qqInst = await createInst('qq-onebot', manifestQq, 'main', { accountKey: 'main', selfId: '99999', interestTerms: ['摄影'] });
await q(`INSERT INTO channel_agent_bindings(id,tenant_id,agent_id,channel_key,plugin_instance_id,enabled) VALUES ($1,$2,$3,'qq:main',$4,true)`, [randomUUID(), T, A, qqInst]);
await q(`INSERT INTO channel_identity_bindings(id,tenant_id,plugin_instance_id,external_user_id,user_id) VALUES ($1,$2,$3,'owner-qq-1',$4)`, [randomUUID(), T, qqInst, U]);

const env = (over = {}) => ({
  channel: 'qq', accountKey: 'acc-main', externalEventId: `evt-${randomUUID()}`, externalMessageId: `msg-${randomUUID()}`,
  externalConversationId: 'group:88001', conversationType: 'group', externalUserId: '10001',
  text: '普通群消息', media: [], rawMeta: { platform: 'qq', selfId: '99999', accountRef: '99999', senderName: '群友' }, ...over,
});
const results = {};

// QQ01：未授权群在落库前拦截，零副作用
const beforeEvents = await n(`SELECT count(*)::int n FROM social_inbound_events WHERE tenant_id=$1`, [T]);
const denied = await channelMod.ingestChannelEnvelope(T, qqInst, manifestQq, env({ externalConversationId: 'group:88001', externalUserId: '10001' }));
assert.equal(denied.accepted, false);
assert.equal(await n(`SELECT count(*)::int n FROM social_inbound_events WHERE tenant_id=$1`, [T]), beforeEvents);
assert.equal(await n(`SELECT count(*)::int n FROM social_group_context WHERE tenant_id=$1`, [T]), 0);
assert.equal(await n(`SELECT count(*)::int n FROM external_participants WHERE tenant_id=$1`, [T]), 0);
results.unauthorizedGroupNoSideEffects = true;
results.statusBeforeAuth = await qqMod.getQqInstanceStatus(T, qqInst);
assert.equal(results.statusBeforeAuth.groups.length, 0);

// 授权群（新授权默认自然参与），测试群设置与拉黑
const setting = await qqMod.upsertQqGroupSetting(T, qqInst, '88001', { displayName: '摄影群', mode: 'natural' }, { userId: U });
assert.equal(setting.mode, 'natural'); assert.equal(setting.allowNaturalContinuation, true); assert.equal(setting.allowProactiveTopic, false); assert.equal(setting.allowVoice, false);
await assert.rejects(() => qqMod.upsertQqGroupSetting(T, qqInst, '88001', { mode: 'mention', expectedVersion: 99 }, { userId: U }), (e) => e?.code === 'VERSION_CONFLICT');
await qqMod.addQqBlock(T, qqInst, '77777', '测试拉黑', { userId: U });
const blocked = await channelMod.ingestChannelEnvelope(T, qqInst, manifestQq, env({ externalUserId: '77777', externalMessageId: 'blocked-msg' }));
assert.equal(blocked.accepted, false);
assert.equal(await n(`SELECT count(*)::int n FROM social_inbound_events WHERE tenant_id=$1 AND external_message_id='blocked-msg'`, [T]), 0);
await qqMod.removeQqBlock(T, qqInst, '77777');
results.blockedAndVersionConflict = true;

// 自身回声不落库
const echo = await channelMod.ingestChannelEnvelope(T, qqInst, manifestQq, env({ externalUserId: '99999', externalMessageId: 'echo-msg' }));
assert.equal(echo.accepted, false);
assert.equal(await n(`SELECT count(*)::int n FROM social_inbound_events WHERE tenant_id=$1 AND external_message_id='echo-msg'`, [T]), 0);
results.selfEchoDropped = true;

// Q2：手打 @ / 普通消息只观察，不入旧 channel.reply；真实 @ 入 social.reply
const typed = await channelMod.ingestChannelEnvelope(T, qqInst, manifestQq, env({
  externalMessageId: 'typed-at-1', text: '@99999 手打点名', rawMeta: { platform: 'qq', selfId: '99999', accountRef: '99999', segments: [{ kind: 'text', text: '@99999 手打点名' }] },
}));
assert.equal(typed.accepted, true); assert.equal(typed.enqueued, false);
const typedEv = (await q(`SELECT decision, audience, segments FROM social_inbound_events WHERE tenant_id=$1 AND external_message_id='typed-at-1'`, [T])).rows[0];
assert.equal(typedEv.decision.addressKind, 'ambient'); assert.equal(typedEv.segments[0].kind, 'text');
const directed = await channelMod.ingestChannelEnvelope(T, qqInst, manifestQq, env({
  externalMessageId: 'real-at-1', externalUserId: '10002', text: '你好',
  rawMeta: { platform: 'qq', selfId: '99999', accountRef: '99999', senderName: '小明', segments: [{ kind: 'at', target: '99999' }, { kind: 'text', text: '你好' }] },
}));
assert.equal(directed.accepted, true); assert.equal(directed.enqueued, true); assert.equal(directed.addressKind, 'directed');
const directedEv = (await q(`SELECT decision, segments FROM social_inbound_events WHERE tenant_id=$1 AND external_message_id='real-at-1'`, [T])).rows[0];
assert.equal(directedEv.decision.addressKind, 'directed'); assert.equal(directedEv.segments[0].kind, 'at');
const dup = await channelMod.ingestChannelEnvelope(T, qqInst, manifestQq, env({
  externalMessageId: 'real-at-1', externalUserId: '10002', text: '你好',
  rawMeta: { platform: 'qq', selfId: '99999', accountRef: '99999', segments: [{ kind: 'at', target: '99999' }, { kind: 'text', text: '你好' }] },
}));
assert.equal(dup.accepted, false); assert.equal(dup.duplicate, true);
assert.ok(await n(`SELECT count(*)::int n FROM jobs WHERE tenant_id=$1 AND job_type='social.reply'`, [T]) >= 1);
assert.equal(await n(`SELECT count(*)::int n FROM jobs WHERE tenant_id=$1 AND job_type='channel.reply'`, [T]), 0);
assert.equal(await n(`SELECT count(*)::int n FROM messages WHERE tenant_id=$1`, [T]), 0);
assert.equal(await n(`SELECT count(*)::int n FROM social_group_context WHERE tenant_id=$1 AND group_id='88001'`, [T]), 2);
results.directedVsTyped = true; results.noLegacyChannelReplyForGroup = true;

// Q3：引用核实（本人/他人/未知）与兴趣/冷却
const receiptId = randomUUID();
await q(
  `INSERT INTO social_delivery_receipts(id,tenant_id,plugin_instance_id,agent_id,idempotency_key,account_ref,external_conversation_id,external_message_id,status)
   VALUES ($1,$2,$3,$4,'seed-receipt','99999','group:88001','self-msg-1','sent')`, [receiptId, T, qqInst, A],
);
const replySelf = await channelMod.ingestChannelEnvelope(T, qqInst, manifestMq(), env({
  externalMessageId: 'reply-self-1', externalUserId: '10002', text: '接着问',
  rawMeta: { platform: 'qq', selfId: '99999', accountRef: '99999', segments: [{ kind: 'reply', messageId: 'self-msg-1' }, { kind: 'text', text: '接着问' }] },
}));
function manifestMq() { return manifestQq; }
assert.equal(replySelf.enqueued, true); assert.equal(replySelf.addressKind, 'directed');
const replyOther = await channelMod.ingestChannelEnvelope(T, qqInst, manifestQq, env({
  externalMessageId: 'reply-other-1', externalUserId: '10003', text: '回复别人',
  rawMeta: { platform: 'qq', selfId: '99999', accountRef: '99999', segments: [{ kind: 'reply', messageId: 'typed-at-1' }, { kind: 'text', text: '回复别人' }] },
}));
assert.equal(replyOther.accepted, true); assert.equal(replyOther.enqueued, false); assert.equal(replyOther.addressKind, 'other_directed');
const replyUnknown = await channelMod.ingestChannelEnvelope(T, qqInst, manifestQq, env({
  externalMessageId: 'reply-unknown-1', externalUserId: '10004', text: '跨群引用',
  rawMeta: { platform: 'qq', selfId: '99999', accountRef: '99999', segments: [{ kind: 'reply', messageId: 'not-in-this-group' }, { kind: 'text', text: '跨群引用' }] },
}));
assert.equal(replyUnknown.accepted, true); assert.equal(replyUnknown.enqueued, false); assert.equal(replyUnknown.addressKind, 'unknown');
// 群模式切换：仅点名时兴趣消息不插话；旁听绝不回复。
await qqMod.upsertQqGroupSetting(T, qqInst, '88002', { mode: 'mention' }, { userId: U });
const interestMention = await channelMod.ingestChannelEnvelope(T, qqInst, manifestQq, env({ externalConversationId: 'group:88002', externalMessageId: 'interest-mention', text: '聊摄影' }));
assert.equal(interestMention.enqueued, false);
await qqMod.upsertQqGroupSetting(T, qqInst, '88002', { mode: 'listen', expectedVersion: 1 }, { userId: U });
const listenDirect = await channelMod.ingestChannelEnvelope(T, qqInst, manifestQq, env({
  externalConversationId: 'group:88002', externalMessageId: 'listen-direct', text: '点名',
  rawMeta: { platform: 'qq', selfId: '99999', accountRef: '99999', segments: [{ kind: 'at', target: '99999' }, { kind: 'text', text: '点名' }] },
}));
assert.equal(listenDirect.accepted, true); assert.equal(listenDirect.enqueued, false);
results.replyValidationAndModes = true;

// P0：非点名兴趣消息进入 10 秒批量窗口，不逐条入旧回复；主体决策后才会创建 social.reply。
await qqMod.upsertQqGroupSetting(T, qqInst, '88003', { mode: 'natural', enabled: true, displayName: '批量窗口群' }, { userId: U });
// D-04：仅有兴趣命中时，自然参与和未授权的主动参与都不得插话。
const countGroupBatches = () => n(`SELECT count(*)::int n FROM jobs WHERE tenant_id=$1 AND job_type='social.batch' AND payload->>'groupId'='88003'`, [T]);
for (const mode of ['natural', 'active']) {
  if (mode === 'active') await qqMod.upsertQqGroupSetting(T, qqInst, '88003', { mode, allowProactiveTopic: false }, { userId: U });
  const observed = await channelMod.ingestChannelEnvelope(T, qqInst, manifestQq, env({ externalConversationId: 'group:88003', externalMessageId: `observe-${mode}`, text: '今天聊摄影构图' }));
  assert.equal(observed.accepted, true);
  assert.equal(observed.enqueued, false);
  assert.equal(await countGroupBatches(), 0);
}
await qqMod.upsertQqGroupSetting(T, qqInst, '88003', { mode: 'active', allowProactiveTopic: true }, { userId: U });
const batchIngest = await channelMod.ingestChannelEnvelope(T, qqInst, manifestQq, env({ externalConversationId: 'group:88003', externalMessageId: 'batch-msg-1', text: '今天聊摄影构图' }));
assert.equal(batchIngest.accepted, true);
const batchJobs = await countGroupBatches();
const batchReplyJobs = await n(`SELECT count(*)::int n FROM jobs WHERE tenant_id=$1 AND job_type='social.reply' AND payload->>'externalMessageId'='batch-msg-1'`, [T]);
assert.equal(batchJobs, 1, '非点名候选应进入 social.batch');
assert.equal(batchReplyJobs, 0, '批量窗口前不得逐条入 social.reply');
const pendingState = await q(`SELECT pending_items FROM social_group_states WHERE tenant_id=$1 AND plugin_instance_id=$2 AND group_id='88003'`, [T, qqInst]);
assert.ok(Array.isArray(pendingState.rows[0]?.pending_items) && pendingState.rows[0].pending_items.length >= 1, '批量待处理事件应持久化');
results.qqBatchWindow = true;

// Q1/Q12：普通私聊仍沿用既有路径；群授权撤销后发送预检拒绝。
const privateRes = await channelMod.ingestChannelEnvelope(T, qqInst, manifestQq, env({
  externalConversationId: 'private:owner-qq-1', conversationType: 'private', externalUserId: 'owner-qq-1', externalMessageId: 'private-msg-1', text: '私聊',
}));
assert.equal(privateRes.accepted, true); assert.equal(privateRes.enqueued, true);
assert.ok(await n(`SELECT count(*)::int n FROM messages WHERE tenant_id=$1 AND external_message_id='private-msg-1'`, [T]) === 1);
assert.ok(await n(`SELECT count(*)::int n FROM jobs WHERE tenant_id=$1 AND job_type='channel.reply'`, [T]) >= 1);
await qqMod.upsertQqGroupSetting(T, qqInst, '88001', { mode: 'listen', expectedVersion: 1 }, { userId: U });
const preflight = await qqMod.preflightQqGroupSend(T, qqInst, 'group:88001');
assert.equal(preflight.allowed, false); assert.equal(preflight.reason, 'group_listen_only');
const policy = await channelMod.evaluateChannelDeliveryPolicy(T, { pluginInstanceId: qqInst, agentId: A, userId: U, externalConversationId: 'group:88001' });
assert.equal(policy.decision, 'deny');
results.privatePathPreservedAndSendPreflight = true;

// B站：默认关闭/账号状态/证据/观看恢复/写开关阻断/不支持能力显式返回
const biliInst = await createInst('bilibili', manifestBili, 'bili-main', { accountKey: 'main', activityMode: 'manual', interestTerms: ['摄影'] });
await q(`UPDATE plugin_instances SET enabled=true WHERE id=$1`, [biliInst]);
const biliStatus = await biliMod.getBilibiliAccountStatus(T, biliInst);
assert.equal(biliStatus.loginState, 'anonymous');
assert.equal(biliStatus.settings.allowComment, false); assert.equal(biliStatus.settings.allowDm, false);
assert.equal(biliStatus.settings.allowHistorySync, false); assert.equal(biliStatus.settings.allowQqShare, false);
assert.equal(biliStatus.credentialSecretExposed, false);
const followBlocked = await biliMod.discoverBilibiliVideos(T, biliInst, { mode: 'following' });
assert.equal(followBlocked.status, 'blocked'); assert.equal(followBlocked.errorCode, 'LOGIN_REQUIRED');
await q(`UPDATE plugin_instances SET config = config || '{"allowSubtitles":false}'::jsonb WHERE id=$1`, [biliInst]);
const subDisabled = await biliMod.getBilibiliSubtitles(T, biliInst, 'BV1xx411c7mD');
assert.equal(subDisabled.status, 'blocked'); assert.equal(subDisabled.errorCode, 'SUBTITLES_DISABLED');
// 证据校验与观看进度恢复（真实 PG）
const shortHash = createHash('sha256').update('offline-fixture-subtitle').digest('hex');
const badFrame = await biliMod.addBilibiliEvidence(T, biliInst, A, {
  videoRef: 'BV1xx411c7mD', cid: '1001', sourceType: 'frame', startMs: 0, endMs: 30000, actualSampleTimestamps: [50000], contentHash: shortHash,
});
assert.equal(badFrame.status, 'failed'); assert.equal(badFrame.errorCode, 'FRAME_SAMPLE_TIMESTAMPS_INVALID');
const goodEvidence = await biliMod.addBilibiliEvidence(T, biliInst, A, {
  videoRef: 'BV1xx411c7mD', cid: '1001', sourceType: 'subtitle', startMs: 0, endMs: 30000, actualSampleTimestamps: [], contentHash: shortHash, modelRoute: null,
});
assert.equal(goodEvidence.status, 'success');
const prog1 = await biliMod.saveBilibiliWatchProgress(T, A, U, biliInst, {
  bvid: 'BV1xx411c7mD', cid: '1001', durationMs: 120000, playedRanges: [[0, 30000]], subtitleRanges: [[0, 30000]], analyzedFrameMs: [5000], evidenceRefs: [goodEvidence.evidenceId], paused: true, reason: 'night', sourceVersion: 'v1', title: '测试视频',
});
assert.equal(prog1.status, 'success'); assert.equal(prog1.progress.resumeAtMs, 30000); assert.equal(prog1.watched, false); assert.equal(prog1.progress.state, 'paused');
const prog2 = await biliMod.saveBilibiliWatchProgress(T, A, U, biliInst, {
  activityId: prog1.activityId, bvid: 'BV1xx411c7mD', cid: '1001', durationMs: 120000, playedRanges: [[30000, 120000]], sourceVersion: 'v2',
});
assert.equal(prog2.status, 'blocked'); assert.equal(prog2.errorCode, 'SOURCE_VERSION_CHANGED');
const prog3 = await biliMod.saveBilibiliWatchProgress(T, A, U, biliInst, {
  activityId: prog1.activityId, bvid: 'BV1xx411c7mD', cid: '1001', durationMs: 120000, playedRanges: [[30000, 120000]], sourceVersion: 'v1', finished: true,
});
assert.equal(prog3.status, 'success'); assert.equal(prog3.watched, true); assert.equal(prog3.progress.state, 'completed');
const evRows = await biliMod.listBilibiliEvidence(T, biliInst);
assert.ok(evRows.length >= 1);
// 写开关默认阻断（不触网、不伪造成功）；草稿不存在也不越权。
const writeBlocked = await biliMod.writeBilibiliComment(T, A, U, biliInst, {
  draftId: randomUUID(), expectedVersion: 1, contentHash: shortHash, bvid: 'BV1xx411c7mD', message: 'test', idempotencyKey: `write-${randomUUID()}`,
}, {});
assert.equal(writeBlocked.status, 'blocked'); assert.equal(writeBlocked.errorCode, 'WRITE_SWITCH_DISABLED');
await q(`UPDATE plugin_instances SET config = config || '{"allowComment":true}'::jsonb WHERE id=$1`, [biliInst]);
const noLogin = await biliMod.writeBilibiliComment(T, A, U, biliInst, {
  draftId: randomUUID(), expectedVersion: 1, contentHash: shortHash, bvid: 'BV1xx411c7mD', message: 'test', idempotencyKey: `write-${randomUUID()}`,
}, {});
assert.equal(noLogin.status, 'blocked'); assert.equal(noLogin.errorCode, 'LOGIN_REQUIRED');
results.bilibiliDefaultsFeedback = true;
results.bilibiliEvidenceAndResume = true;
results.bilibiliWriteBlockedWithoutLogin = true;
const autoBlocked = await biliMod.runBilibiliAutonomousActivity({ tenantId: T, pluginInstanceId: biliInst });
assert.equal(autoBlocked.status, 'blocked'); assert.equal(autoBlocked.errorCode, 'MANUAL_MODE');
results.bilibiliAutonomousRequiresMode = true;
for (const action of ['dm.reply', 'dm.initiate', 'history.sync', 'dynamic.publish']) {
  const r = biliMod.bilibiliUnsupportedCapability(action);
  assert.equal(r.status, 'unsupported');
  assert.ok(r.errorCode.startsWith('UNSUPPORTED_'));
}
results.bilibiliUnsupportedExplicit = true;
results.qqStatus = await qqMod.getQqInstanceStatus(T, qqInst);
assert.ok(results.qqStatus.groups.some((g) => g.groupId === '88001'));
assert.ok(results.qqStatus.recentReceipts.length >= 1);
results.platformRealE2E = 'NOT_RUN: 无真实 QQ OneBot 网关 / B站授权账号；不得以本脚本替代真实平台 E2E';
console.log(JSON.stringify({ ok: true, results }, null, 2));
await pool.end();

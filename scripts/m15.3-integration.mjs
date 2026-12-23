#!/usr/bin/env node
// M15.3 S2/S5/S6/H2/H3/H5 服务层真实 PostgreSQL 流程验证（不使用虚构 HTTP/mock DB）。
// 运行前置：DATABASE_URL 指向已迁移至 0050 的测试库（scripts/run-integration.mjs 执行后）。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL 未配置：m15.3-integration 需要真实 PostgreSQL 测试库');
  process.exit(2);
}
process.env.APP_MASTER_KEY ||= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';

const dist = path.join(root, 'apps/server/dist');
if (!existsSync(path.join(dist, 'domain/growth-day-service.js'))) {
  console.error('缺少 apps/server/dist，请先 npm run build:server');
  process.exit(2);
}

const dbMod = await import(path.join(dist, 'db/pool.js'));
const growthMod = await import(path.join(dist, 'domain/growth-day-service.js'));
const socialMod = await import(path.join(dist, 'domain/social-service.js'));
const channelMod = await import(path.join(dist, 'channels/channel-service.js'));
const pluginsMod = await import(path.join(dist, 'plugins/manager.js'));
const pool = dbMod.getPool();
const q = (sql, params) => pool.query(sql, params);

const T = randomUUID(), U = randomUUID(), A = randomUUID();
const A2 = randomUUID(), GOAL_CANCELLED = randomUUID();
const INSTALL_CHANNEL = randomUUID(), INST_CHANNEL = randomUUID();
const INSTALL_PROCESSOR = randomUUID(), INST_PROCESSOR = randomUUID();
const CONN = randomUUID(), ROUTE = randomUUID();

const manifestChannel = {
  manifestVersion: 1, id: 'm153-qq-channel-fixture', name: 'M15.3 QQ 渠道夹具', version: '1.0.0', apiVersion: '1',
  kind: 'input_channel', author: 'M15.3 测试', description: '仅用于 H2/H5 入站隔离链路',
  entry: { type: 'process', command: 'node', args: ['index.js'] },
  requires: { capabilities: [] },
  permissions: { capabilities: [], network: false, storage: 'plugin', maxConcurrentCalls: 2, maxExecutionMs: 5000 },
  provides: { channel: 'qq' }, configSchema: { type: 'object', properties: {} },
};
const manifestProcessor = {
  manifestVersion: 1, id: 'm153-processor-fixture', name: 'M15.3 处理器夹具', version: '1.0.0', apiVersion: '1',
  kind: 'input_processor', author: 'M15.3 测试', description: '仅用于 S5 taskPurpose 绑定解析',
  entry: { type: 'process', command: 'node', args: ['index.js'] },
  requires: { capabilities: [{ key: 'llm.chat', schemaVersion: '1' }] },
  permissions: { capabilities: ['llm.chat'], network: false, storage: 'plugin', maxConcurrentCalls: 1, maxExecutionMs: 5000 },
  provides: { actions: ['test.task'] }, configSchema: { type: 'object', properties: {} },
};

await q(`INSERT INTO tenants(id, name) VALUES ($1, 'M15.3 服务级真实流程租户')`, [T]);
await q(`INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,'not-a-real-hash','owner')`, [U, T, `m153_it_${U.slice(0, 8)}`]);
await q(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'M15.3 伙伴一')`, [A, T]);
await q(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'M15.3 伙伴二')`, [A2, T]);
await q(`INSERT INTO goals(id, tenant_id, agent_id, user_id, title, state, origin, motivation, initiated_by) VALUES ($1,$2,$3,$4,'取消目标','cancelled','user_request','user_request','user')`, [GOAL_CANCELLED, T, A, U]);

await q(
  `INSERT INTO plugin_installations(id, tenant_id, plugin_id, version, manifest, checksum, source, trust_level, approved_permissions)
   VALUES ($1,$2,'m153-qq-channel-fixture','1.0.0',$3::jsonb,$4,'upload','first_party',$5::jsonb)`,
  [INSTALL_CHANNEL, T, JSON.stringify(manifestChannel), 'a'.repeat(64), JSON.stringify({ capabilities: [], network: false, storage: 'plugin', maxConcurrentCalls: 2, maxExecutionMs: 5000 })],
);
await q(
  `INSERT INTO plugin_instances(id, tenant_id, installation_id, instance_key, display_name, config, platform_binding, enabled)
   VALUES ($1,$2,$3,'qq-acc-main','QQ 主账号','{}'::jsonb,'{}'::jsonb,true)`,
  [INST_CHANNEL, T, INSTALL_CHANNEL],
);
await q(
  `INSERT INTO channel_agent_bindings(id, tenant_id, agent_id, channel_key, plugin_instance_id, enabled)
   VALUES ($1,$2,$3,'qq:qq-acc-main',$4,true)`,
  [randomUUID(), T, A, INST_CHANNEL],
);
await q(
  `INSERT INTO channel_identity_bindings(id, tenant_id, plugin_instance_id, external_user_id, user_id)
   VALUES ($1,$2,$3,'bound-qq-user-111',$4)`,
  [randomUUID(), T, INST_CHANNEL, U],
);

// M15.4 Q2：显式群授权（默认空=拦截）；普通群消息不再直接入 canonical/旧 channel.reply。
await q(
  `INSERT INTO social_group_settings(id, tenant_id, plugin_instance_id, group_id, display_name, enabled, mode)
   VALUES ($1,$2,$3,'88001','集成测试群',true,'natural')`,
  [randomUUID(), T, INST_CHANNEL],
);

const envelope = (over = {}) => ({
  channel: 'qq', accountKey: 'acc1', externalEventId: randomUUID(), externalMessageId: randomUUID(),
  externalConversationId: 'group-88001', conversationType: 'group', externalUserId: 'bound-qq-user-111',
  text: '夹具消息', media: [], rawMeta: {}, ...over,
});

// H2：未绑定群成员隔离记录，不建 canonical 会话、不排队、不借用已绑定用户。
const convBefore = Number((await q(`SELECT count(*)::int n FROM conversations WHERE tenant_id=$1`, [T])).rows[0].n);
const msgBefore = Number((await q(`SELECT count(*)::int n FROM messages WHERE tenant_id=$1`, [T])).rows[0].n);
const thirdEnv = envelope({ externalEventId: 'evt-third-1', externalMessageId: 'msg-third-1', externalUserId: 'stranger-79001', text: '第三方发言人' });
const third1 = await channelMod.ingestChannelEnvelope(T, INST_CHANNEL, manifestChannel, thirdEnv);
assert.equal(third1.accepted, true); assert.equal(third1.thirdParty, true); assert.equal(third1.enqueued, false); assert.equal(third1.conversationId, '');
const third2 = await channelMod.ingestChannelEnvelope(T, INST_CHANNEL, manifestChannel, thirdEnv);
assert.equal(third2.accepted, false); assert.equal(third2.duplicate, true);
const convAfterThird = Number((await q(`SELECT count(*)::int n FROM conversations WHERE tenant_id=$1`, [T])).rows[0].n);
const msgAfterThird = Number((await q(`SELECT count(*)::int n FROM messages WHERE tenant_id=$1`, [T])).rows[0].n);
assert.equal(convAfterThird, convBefore); assert.equal(msgAfterThird, msgBefore);
const participant = (await q(`SELECT * FROM external_participants WHERE tenant_id=$1 AND external_user_id='stranger-79001'`, [T])).rows[0];
assert.ok(participant && participant.verified_local_user_id === null && String(participant.agent_id) === String(A));
const thirdEvents = Number((await q(`SELECT count(*)::int n FROM social_inbound_events WHERE tenant_id=$1 AND external_message_id='msg-third-1'`, [T])).rows[0].n);
assert.equal(thirdEvents, 1);

// H5：跨账号同原生消息 ID 允许；同账号同会话重复仍去重。
const bound1 = await channelMod.ingestChannelEnvelope(T, INST_CHANNEL, manifestChannel,
  envelope({ eventId: undefined, externalEventId: 'evt-b1', externalMessageId: 'ext-shared', accountKey: 'acc1', externalUserId: 'bound-qq-user-111' }));
assert.equal(bound1.accepted, true); assert.equal(bound1.enqueued, false); assert.equal(bound1.thirdParty, false);
const bound2 = await channelMod.ingestChannelEnvelope(T, INST_CHANNEL, manifestChannel,
  envelope({ externalEventId: 'evt-b2', externalMessageId: 'ext-shared', accountKey: 'acc2', externalUserId: 'bound-qq-user-111' }));
assert.equal(bound2.accepted, true); assert.notEqual(bound2.messageId, bound1.messageId);
const boundDup = await channelMod.ingestChannelEnvelope(T, INST_CHANNEL, manifestChannel,
  envelope({ externalEventId: 'evt-b2-dup', externalMessageId: 'ext-shared', accountKey: 'acc2', externalUserId: 'bound-qq-user-111' }));
assert.equal(boundDup.accepted, false); assert.equal(boundDup.duplicate, true);
const sharedEvents = (await q(`SELECT account_ref, external_message_id FROM social_inbound_events WHERE tenant_id=$1 AND external_message_id='ext-shared' ORDER BY account_ref`, [T])).rows;
assert.deepEqual(sharedEvents.map((r) => r.account_ref), ['acc1', 'acc2']);
const canonicalShared = Number((await q(`SELECT count(*)::int n FROM messages WHERE tenant_id=$1 AND external_message_id='ext-shared'`, [T])).rows[0].n);
assert.equal(canonicalShared, 0, '普通群消息不得写入 canonical 主对话');
// Q2：真实 @ 只触发新社交流水线 social.reply，不触发旧 channel.reply。
const directed = await channelMod.ingestChannelEnvelope(T, INST_CHANNEL, manifestChannel,
  envelope({ externalEventId: 'evt-directed-1', externalMessageId: 'msg-directed-1', externalUserId: 'stranger-79002',
    text: '你好', rawMeta: { selfId: '99999', platform: 'qq', accountRef: 'acc1', senderName: '群友', segments: [{ kind: 'at', target: '99999' }, { kind: 'text', text: '你好' }] } }));
assert.equal(directed.accepted, true);
assert.equal(directed.enqueued, true);
const socialJobs = Number((await q(`SELECT count(*)::int n FROM jobs WHERE tenant_id=$1 AND job_type='social.reply'`, [T])).rows[0].n);
const legacyJobs = Number((await q(`SELECT count(*)::int n FROM jobs WHERE tenant_id=$1 AND job_type='channel.reply' AND payload->>'externalConversationId' LIKE 'group:%'`, [T])).rows[0].n);
assert.ok(socialJobs >= 1, '真实点名应入队 social.reply');
assert.equal(legacyJobs, 0, '群聊不得入队旧 channel.reply');
// 未授权群在落库前拦截：无事件/无缓存/无参与者/无任务副作用。
const denied = await channelMod.ingestChannelEnvelope(T, INST_CHANNEL, manifestChannel,
  envelope({ externalConversationId: 'group-99999', externalEventId: 'evt-denied', externalMessageId: 'msg-denied', externalUserId: 'stranger-79003', text: '未授权群消息' }));
assert.equal(denied.accepted, false);
assert.equal(Number((await q(`SELECT count(*)::int n FROM social_inbound_events WHERE tenant_id=$1 AND external_message_id='msg-denied'`, [T])).rows[0].n), 0);
assert.equal(Number((await q(`SELECT count(*)::int n FROM social_group_context WHERE tenant_id=$1 AND group_id='99999'`, [T])).rows[0].n), 0);
// 手打 @ 文本不是真实点名。
const typedAt = await channelMod.ingestChannelEnvelope(T, INST_CHANNEL, manifestChannel,
  envelope({ externalEventId: 'evt-typed-at', externalMessageId: 'msg-typed-at', externalUserId: 'stranger-79004',
    text: '@99999 手打点名', rawMeta: { selfId: '99999', platform: 'qq', accountRef: 'acc1', segments: [{ kind: 'text', text: '@99999 手打点名' }] } }));
assert.equal(typedAt.accepted, true); assert.equal(typedAt.enqueued, false);
const typedRow = (await q(`SELECT decision FROM social_inbound_events WHERE tenant_id=$1 AND external_message_id='msg-typed-at'`, [T])).rows[0];
assert.notEqual(typedRow?.decision?.addressKind, 'directed');

// S2：暂停保存恢复点 -> 到期续接 -> 约束按组隔离；过期媒体提示重选；已取消目标不补跑；已取消不能重启。
const act1 = await growthMod.createGrowthActivity(T, A, U, {
  kind: 'photo_select', title: '冷色照片挑选', groupKey: 'group-cold', constraints: [{ text: '只看冷色，不要暖色' }], mediaRefs: [],
});
await growthMod.transitionGrowthActivity(T, A, U, String(act1.id), 'pause', {
  reason: 'waiting_user', resumeAfter: new Date(Date.now() - 1000).toISOString(), expectedVersion: 'v1', step: 'picked-3', progress: { chosen: 3 },
});
let actRow = (await q(`SELECT * FROM growth_activities WHERE tenant_id=$1 AND id=$2`, [T, act1.id])).rows[0];
assert.equal(actRow.state, 'paused'); assert.ok(actRow.resume_after); assert.equal(actRow.step, 'picked-3'); assert.equal(actRow.progress.chosen, 3);
const resumed1 = await growthMod.resumeDueGrowthActivities(T, new Date(Date.now() + 1000), 200);
assert.ok(resumed1.resumed >= 1);
actRow = (await q(`SELECT * FROM growth_activities WHERE tenant_id=$1 AND id=$2`, [T, act1.id])).rows[0];
assert.equal(actRow.state, 'active'); assert.equal(actRow.resume_after, null);
const sameGroupConstraints = growthMod.effectiveActivityConstraints(actRow, 'group-cold');
assert.equal(sameGroupConstraints.length, 1); assert.equal(sameGroupConstraints[0].text, '只看冷色，不要暖色');
assert.equal(growthMod.effectiveActivityConstraints(actRow, 'group-warm').length, 0);

const actMedia = await growthMod.createGrowthActivity(T, A, U, {
  kind: 'photo_select', title: '过期媒体活动', groupKey: 'g', constraints: [], mediaRefs: [randomUUID()],
});
await growthMod.transitionGrowthActivity(T, A, U, String(actMedia.id), 'pause', { resumeAfter: new Date(Date.now() - 1000).toISOString() });
await growthMod.resumeDueGrowthActivities(T, new Date(Date.now() + 1000), 200);
const mediaRow = (await q(`SELECT * FROM growth_activities WHERE tenant_id=$1 AND id=$2`, [T, actMedia.id])).rows[0];
assert.equal(mediaRow.state, 'paused'); assert.equal(mediaRow.pause_reason, 'media_expired'); assert.equal(mediaRow.progress.requiresReselect, true);

const actGoal = await growthMod.createGrowthActivity(T, A, U, { goalId: GOAL_CANCELLED, kind: 'photo_study', title: '目标取消后不补跑', groupKey: 'g', constraints: [], mediaRefs: [] });
await growthMod.transitionGrowthActivity(T, A, U, String(actGoal.id), 'pause', { resumeAfter: new Date(Date.now() - 1000).toISOString() });
await growthMod.resumeDueGrowthActivities(T, new Date(Date.now() + 1000), 200);
const goalRow = (await q(`SELECT * FROM growth_activities WHERE tenant_id=$1 AND id=$2`, [T, actGoal.id])).rows[0];
assert.equal(goalRow.state, 'cancelled'); assert.equal(goalRow.pause_reason, 'goal_cancelled');
await assert.rejects(() => growthMod.transitionGrowthActivity(T, A, U, String(actGoal.id), 'resume', {}), (err) => err?.code === 'IDEMPOTENCY_CONFLICT');
const actCancel = await growthMod.createGrowthActivity(T, A, U, { kind: 'other', title: '用户取消', groupKey: 'g', constraints: [], mediaRefs: [] });
await growthMod.transitionGrowthActivity(T, A, U, String(actCancel.id), 'cancel', { reason: 'user_cancelled' });
await assert.rejects(() => growthMod.transitionGrowthActivity(T, A, U, String(actCancel.id), 'resume', {}), (err) => err?.code === 'IDEMPOTENCY_CONFLICT');

// S5：同一实例按 taskPurpose 区分绑定；精准匹配优先，否则回落默认绑定。
await q(
  `INSERT INTO connections(id, tenant_id, connection_key, display_name, adapter, declared_capabilities, config)
   VALUES ($1,$2,'m153-fake-llm','M15.3 Fake LLM','fake','["llm.chat"]'::jsonb,'{}'::jsonb)`,
  [CONN, T],
);
await q(`INSERT INTO capability_routes(id, tenant_id, route_name, capability_key, primary_connection_id, primary_model, is_default) VALUES ($1,$2,'m153-llm','llm.chat',$3,'fake-llm',true)`, [ROUTE, T, CONN]);
await q(
  `INSERT INTO plugin_installations(id, tenant_id, plugin_id, version, manifest, checksum, source, trust_level, approved_permissions)
   VALUES ($1,$2,'m153-processor-fixture','1.0.0',$3::jsonb,$4,'upload','first_party',$5::jsonb)`,
  [INSTALL_PROCESSOR, T, JSON.stringify(manifestProcessor), 'b'.repeat(64), JSON.stringify({ capabilities: ['llm.chat'], network: false, storage: 'plugin', maxConcurrentCalls: 1, maxExecutionMs: 5000 })],
);
await q(
  `INSERT INTO plugin_instances(id, tenant_id, installation_id, instance_key, display_name, config, platform_binding, enabled)
   VALUES ($1,$2,$3,'processor-main','处理器主实例','{}'::jsonb,'{}'::jsonb,true)`,
  [INST_PROCESSOR, T, INSTALL_PROCESSOR],
);
await pluginsMod.setInstanceBindings(T, INST_PROCESSOR, [
  { capabilityKey: 'llm.chat', mode: 'fixed', routeId: ROUTE, taskPurpose: '' },
  { capabilityKey: 'llm.chat', mode: 'deny', taskPurpose: 'private.chat' },
], { userId: U });
const purposePrivate = await pluginsMod.resolveInstanceCapabilityBinding(T, INST_PROCESSOR, 'first_party', 'llm.chat', 'private.chat');
assert.equal(purposePrivate.mode, 'deny');
const purposeDefault = await pluginsMod.resolveInstanceCapabilityBinding(T, INST_PROCESSOR, 'first_party', 'llm.chat', 'group.triage');
assert.equal(purposeDefault.mode, 'fixed'); assert.equal(purposeDefault.routeId, ROUTE);
const purposeRows = (await q(`SELECT task_purpose, mode FROM plugin_route_bindings WHERE tenant_id=$1 AND plugin_instance_id=$2 ORDER BY task_purpose`, [T, INST_PROCESSOR])).rows;
assert.deepEqual(purposeRows, [{ task_purpose: '', mode: 'fixed' }, { task_purpose: 'private.chat', mode: 'deny' }]);

// S6/H3：草稿版本/摘要复核、过期、全局暂停、提交审批与六阶段幂等推进（不接真实平台）。
const future = new Date(Date.now() + 3600_000).toISOString();
const d1 = await socialMod.createSocialDraft(T, A, U, { platform: 'qq', action: 'social.publish', content: '周末摄影活动集合', expiresAt: future });
const draft1Id = String(d1.id);
const sub1 = await socialMod.submitSocialDraftForApproval(T, A, U, draft1Id, { correlationId: 'm153-it-s6' });
assert.equal(sub1.draft.state, 'pending_confirmation'); assert.ok(sub1.draft.approval_action_id);
let row1 = (await q(`SELECT * FROM social_drafts WHERE id=$1`, [draft1Id])).rows[0];
assert.deepEqual(await socialMod.verifyDraftForDispatch(T, U, draft1Id, Number(row1.version), String(row1.content_hash)), { ok: true, reason: null });
const updated = await socialMod.updateSocialDraft(T, U, draft1Id, { expectedVersion: Number(row1.version), content: '周末摄影活动集合（改期）' });
assert.equal(updated.state, 'draft'); assert.equal(Number(updated.version), 2);
const stale = await socialMod.verifyDraftForDispatch(T, U, draft1Id, 1, String(row1.content_hash));
assert.deepEqual(stale, { ok: false, reason: 'draft_version_changed' });
const tampered = await socialMod.verifyDraftForDispatch(T, U, draft1Id, Number(updated.version), '0'.repeat(64));
assert.deepEqual(tampered, { ok: false, reason: 'draft_content_changed' });
await socialMod.submitSocialDraftForApproval(T, A, U, draft1Id, { correlationId: 'm153-it-s6-v2' });
row1 = (await q(`SELECT * FROM social_drafts WHERE id=$1`, [draft1Id])).rows[0];
assert.equal(row1.state, 'pending_confirmation');
const validBeforePause = await socialMod.verifyDraftForDispatch(T, U, draft1Id, Number(row1.version), String(row1.content_hash));
assert.equal(validBeforePause.ok, true);
await q(
  `INSERT INTO plugin_social_policies(id, tenant_id, plugin_instance_id, subject_type, subject_ref, action, mode)
   VALUES ($1,$2,$3,'global','','social.publish','deny')`,
  [randomUUID(), T, INST_CHANNEL],
);
const pausedVerify = await socialMod.verifyDraftForDispatch(T, U, draft1Id, Number(row1.version), String(row1.content_hash));
assert.deepEqual(pausedVerify, { ok: false, reason: 'global_paused' });
await q(`DELETE FROM plugin_social_policies WHERE tenant_id=$1 AND plugin_instance_id=$2 AND subject_type='global'`, [T, INST_CHANNEL]);

const dExp = await socialMod.createSocialDraft(T, A, U, { platform: 'qq', action: 'social.publish', content: '已过期草稿', expiresAt: new Date(Date.now() - 60_000).toISOString() });
await socialMod.submitSocialDraftForApproval(T, A, U, String(dExp.id), {});
const expRow = (await q(`SELECT * FROM social_drafts WHERE id=$1`, [dExp.id])).rows[0];
assert.deepEqual(await socialMod.verifyDraftForDispatch(T, U, String(dExp.id), Number(expRow.version), String(expRow.content_hash)), { ok: false, reason: 'draft_expired' });

const outboxKey = 'm153-outbox-job-1';
const outboxEventId = randomUUID();
const firstRecv = await socialMod.advanceSocialPipeline(T, A, { idempotencyKey: outboxKey, toStage: 'received', payload: { fixture: true } });
const replayRecv = await socialMod.advanceSocialPipeline(T, A, { idempotencyKey: outboxKey, toStage: 'received', payload: { fixture: true } });
assert.equal(String(firstRecv.row.id), String(replayRecv.row.id)); assert.equal(replayRecv.idempotentReplay, true);
await assert.rejects(
  () => socialMod.advanceSocialPipeline(T, A, { idempotencyKey: outboxKey, toStage: 'dispatched', payload: {} }),
  (err) => err?.code === 'VERSION_CONFLICT',
);
let dispatchedRow = null;
for (const stage of ['selected', 'decided', 'dispatched']) {
  const r = await socialMod.advanceSocialPipeline(T, A, { idempotencyKey: outboxKey, toStage: stage, decidedBy: stage === 'decided' ? U : null, payload: { fixture: true } });
  assert.equal(r.row.stage, stage); assert.equal(r.idempotentReplay, false); assert.equal(String(r.row.id), String(firstRecv.row.id));
  const replay = await socialMod.advanceSocialPipeline(T, A, { idempotencyKey: outboxKey, toStage: stage, payload: { fixture: true } });
  assert.equal(replay.idempotentReplay, true); assert.equal(String(replay.row.id), String(firstRecv.row.id));
  if (stage === 'dispatched') {
    dispatchedRow = r.row;
    assert.equal(r.row.receipt.simulated, true); assert.equal(r.row.receipt.delivered, false);
  }
}
const outboxCount = Number((await q(`SELECT count(*)::int n FROM social_outbox_jobs WHERE tenant_id=$1 AND idempotency_key=$2`, [T, outboxKey])).rows[0].n);
assert.equal(outboxCount, 1);
await assert.rejects(
  () => socialMod.advanceSocialPipeline(T, A, { idempotencyKey: outboxKey, toStage: 'received', payload: {} }),
  (err) => err?.code === 'VERSION_CONFLICT',
);

console.log(JSON.stringify({
  ok: true,
  evidenceScope: 'service-level real PostgreSQL; no HTTP/OS process/platform write',
  h2Isolation: { thirdPartyEvents: 1, canonicalConversationsAdded: 0, replyEnqueued: false, duplicateDeduped: true },
  h5CrossAccountScope: { sameExternalMessageAcrossAccounts: 2, sameAccountDuplicateRejected: true },
  s2Growth: { pauseResumePoint: true, resumed: true, constraintsSameGroup: sameGroupConstraints.length, constraintsOtherGroup: 0, mediaExpiredRequiresReselect: true, cancelledGoalNotResumed: true, cancelledActivityRestartRejected: true },
  s5TaskPurpose: { exactDeny: purposePrivate.mode, fallbackFixed: purposeDefault.mode },
  s6Social: { verifyOk: validBeforePause.ok, versionChangedDetected: stale.reason, contentChangedDetected: tampered.reason, expiredDetected: 'draft_expired', globalPauseDetected: pausedVerify.reason, approvalActionCreated: !!sub1.draft.approval_action_id },
  h3Outbox: { singleRowAdvancedStages: ['received','selected','decided','dispatched'], idempotentReplay: true, illegalJumpRejected: true, neverRealPlatform: true, simulatedReceipt: dispatchedRow.receipt },
  transport: 'disabled',
}));
await dbMod.closePool();
process.exit(0);
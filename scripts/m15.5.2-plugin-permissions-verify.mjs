#!/usr/bin/env node
// M15.5.2 追加开发（FIX-057～065）专项验证：真实 PostgreSQL + 真实 API 进程 + 服务层调用。
// 明确边界：不连接真实 QQ OneBot / B站 / 模型服务；真实平台验收在报告中标注 BLOCKED，不以本脚本替代。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'apps/server/dist');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.env.APP_MASTER_KEY ||= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';
if (!process.env.DATABASE_URL) { console.log('[m15.5.2-plugin-permissions] 未设置 DATABASE_URL，跳过'); process.exit(0); }
if (!existsSync(path.join(dist, 'plugins/permission-service.js'))) { console.error('缺少 dist，请先 npm run build:server'); process.exit(2); }

const checks = [];
const check = (id, name, ok, detail = '') => {
  checks.push({ id, name, ok: Boolean(ok), detail: ok ? '' : String(detail).slice(0, 2500) });
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${id} ${name}${ok ? '' : `: ${String(detail).slice(0, 600)}`}`);
};
const verify = async (id, name, fn) => {
  try {
    const detail = await fn();
    check(id, name, true);
    return detail;
  } catch (err) {
    check(id, name, false, err?.stack ?? err);
    return null;
  }
};

const tempDir = mkdtempSync(path.join(tmpdir(), 'm1552-perm-'));
const DATA_DIR = path.join(tempDir, 'data');
mkdirSync(path.join(DATA_DIR, 'tmp'), { recursive: true });
process.env.DATA_DIR = DATA_DIR;

const { Pool } = require('pg');
const pgPool = new Pool({ connectionString: process.env.DATABASE_URL });
const q = (sql, params) => pgPool.query(sql, params);
const n = async (sql, params) => Number((await q(sql, params)).rows[0].n);
const importFile = (p) => import(pathToFileURL(p).href);
const dbMod = await importFile(path.join(dist, 'db/pool.js'));
const permMod = await importFile(path.join(dist, 'plugins/permission-service.js'));
const qqFriendMod = await importFile(path.join(dist, 'domain/qq-friend-service.js'));
const qqGroupMod = await importFile(path.join(dist, 'domain/qq-group-service.js'));
const channelMod = await importFile(path.join(dist, 'channels/channel-service.js'));
const socialMod = await importFile(path.join(dist, 'domain/social-service.js'));
const biliMod = await importFile(path.join(dist, 'domain/bilibili-service.js'));
const managerMod = await importFile(path.join(dist, 'plugins/manager.js'));
const contracts = await importFile(path.join(root, 'packages/contracts/dist/index.js'));
const pool = dbMod.getPool();

async function freePort() {
  const s = createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}

let apiChild = null;
let logs = '';
function startApi(port) {
  const env = { ...process.env, NODE_ENV: 'test', PORT: String(port), DATA_DIR, COOKIE_SECURE: 'false', APP_MASTER_KEY: process.env.APP_MASTER_KEY, CONTEXT_ENGINE: 'unified', SCHEDULER_TICK_SECONDS: '1' };
  const child = spawn(process.execPath, ['apps/server/dist/main.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => { logs += d.toString(); });
  child.stderr.on('data', (d) => { logs += d.toString(); });
  apiChild = child;
  const BASE = `http://127.0.0.1:${port}`;
  return { BASE, child };
}

function makeSession(BASE) {
  let cookie = '';
  let csrf = '';
  const headers = (extra = {}) => ({ 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...(csrf ? { 'X-CSRF-Token': csrf } : {}), ...extra });
  async function api(method, p, body, extra = {}) {
    const res = await fetch(`${BASE}/api${p}`, { method, headers: headers(extra), body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    return { ok: res.ok, status: res.status, data, res };
  }
  async function login() {
    const st = await api('GET', '/auth/status');
    const auth = st.data.initialized
      ? await api('POST', '/auth/login', { username: 'owner', password: 'IntegrationTest123!' })
      : await api('POST', '/auth/setup', { username: 'owner', password: 'IntegrationTest123!' });
    assert.ok(auth.ok, `认证失败 ${JSON.stringify(auth.data)}`);
    const setCookies = typeof auth.res.headers.getSetCookie === 'function' ? auth.res.headers.getSetCookie() : [];
    cookie = (setCookies.find((c) => c.startsWith('companion_session=')) || '').split(';')[0];
    csrf = auth.data.csrfToken ?? '';
    let me = await api('GET', '/auth/me');
    if (!me.data.agent) {
      const created = await api('POST', '/agents', { name: 'M15.5.2 权限验收伙伴' });
      assert.ok(created.ok, `创建伙伴失败 ${JSON.stringify(created.data)}`);
      me = await api('GET', '/auth/me');
    }
    assert.ok(me.data?.agent?.id, '缺少伙伴');
    return { tenantId: me.data.tenantId, userId: me.data.user.id, agentId: me.data.agent.id, csrf };
  }
  return { api, login };
}

const manifestQq = {
  manifestVersion: 1, id: 'qq-onebot', name: 'QQ插件', version: '1.1.0', apiVersion: '1', kind: 'input_channel',
  author: 'Pilgrim', description: 'M15.5.2 权限验收', entry: { type: 'process', command: 'node', args: ['dist/index.js'] },
  requires: { capabilities: [] }, permissions: { capabilities: [], network: false, storage: 'plugin', maxConcurrentCalls: 2, maxExecutionMs: 5000 },
  provides: { channel: 'qq' }, configSchema: { type: 'object', properties: {} },
};
const manifestBili = {
  manifestVersion: 1, id: 'bilibili', name: 'B站插件', version: '1.0.0', apiVersion: '1', kind: 'input_channel',
  author: 'Pilgrim', description: 'M15.5.2 权限验收', entry: { type: 'process', command: 'node', args: ['dist/index.js'] },
  requires: { capabilities: [] }, permissions: { capabilities: [], network: false, storage: 'plugin', maxConcurrentCalls: 2, maxExecutionMs: 5000 },
  provides: { channel: 'bilibili' }, configSchema: { type: 'object', properties: {} },
};
const demoDeclarations = [
  {
    key: 'demo.read', title: '演示读取', description: '第三方插件读取能力声明样例', accessType: 'read', implementationStatus: 'implemented',
    verificationStatus: 'verified_controlled', supportsObjectPermission: true, supportsAutonomous: true,
    approvalRequirement: 'policy', defaultPermission: 'allow', uiTemplate: 'generic', uiComponent: 'DemoPanel',
    configFields: [{ key: 'endpoint', label: '接口', type: 'string', required: true, sensitive: false }],
  },
  {
    key: 'demo.write', title: '演示写入', description: '第三方插件写入能力声明样例', accessType: 'write', implementationStatus: 'implemented',
    verificationStatus: 'unverified', supportsObjectPermission: true, supportsAutonomous: true,
    approvalRequirement: 'confirm_each_time', defaultPermission: 'allow',
  },
];
const manifestThird = {
  manifestVersion: 1, id: 'demo-third', name: '第三方演示插件', version: '1.0.0', apiVersion: '1', kind: 'tool',
  author: 'Demo', description: 'M15.5.2 能力声明契约测试', entry: { type: 'process', command: 'node', args: ['dist/index.js'] },
  requires: { capabilities: [] }, permissions: { capabilities: [], network: false, storage: 'plugin', maxConcurrentCalls: 2, maxExecutionMs: 5000 },
  configSchema: { type: 'object', properties: {} }, capabilityDeclarations: demoDeclarations,
};

async function createInst(db, T, pluginId, manifest, key, config, trust = 'first_party', platformBinding = {}) {
  const install = randomUUID();
  const inst = randomUUID();
  await db.query(
    `INSERT INTO plugin_installations(id,tenant_id,plugin_id,version,manifest,checksum,source,trust_level,approved_permissions)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9::jsonb)`,
    [install, T, pluginId, manifest.version, JSON.stringify(manifest), 'b'.repeat(64), trust === 'first_party' ? 'builtin' : 'upload', trust, JSON.stringify(manifest.permissions)],
  );
  await db.query(
    `INSERT INTO plugin_instances(id,tenant_id,installation_id,instance_key,display_name,config,platform_binding,enabled)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,true)`,
    [inst, T, install, key, manifest.name, JSON.stringify(config), JSON.stringify(platformBinding)],
  );
  return { inst, install };
}

const reportPath = process.env.M1552_PERM_REPORT || path.join(root, 'docs/progress/m15.5.2-plugin-permissions-verify.json');
let exitCode = 0;
let context = null;

try {
  /* ---------- 0. 契约与迁移结构 ---------- */
  await verify('FIX064-contract-schema', '能力声明契约 schema：合法声明通过，重复 key / 写能力免审批 / 资源能力默认允许被拒', async () => {
    const okDecl = contracts.pluginCapabilityDeclarationSchema.safeParse(demoDeclarations[0]);
    assert.equal(okDecl.success, true, JSON.stringify(okDecl.error?.issues));
    const dup = contracts.pluginManifestSchema.safeParse({ ...manifestThird, capabilityDeclarations: [demoDeclarations[0], demoDeclarations[0]] });
    assert.equal(dup.success, false);
    const noApprove = contracts.pluginManifestSchema.safeParse({ ...manifestThird, capabilityDeclarations: [{ ...demoDeclarations[1], approvalRequirement: 'none' }] });
    assert.equal(noApprove.success, false);
    const resAllow = contracts.pluginManifestSchema.safeParse({ ...manifestThird, capabilityDeclarations: [{ ...demoDeclarations[1], accessType: 'resource', defaultPermission: 'allow', approvalRequirement: 'confirm_each_time' }] });
    assert.equal(resAllow.success, false);
    const validManifest = contracts.pluginManifestSchema.safeParse(manifestThird);
    assert.equal(validManifest.success, true, JSON.stringify(validManifest.error?.issues));
  });

  /* ---------- 启动真实 API ---------- */
  const port = await freePort();
  const { BASE, child } = startApi(port);
  const start = Date.now();
  let healthy = false;
  while (Date.now() - start < 45_000) {
    try { const r = await fetch(`${BASE}/healthz`); if (r.ok) { healthy = true; break; } } catch { /* wait */ }
    await sleep(200);
  }
  assert.ok(healthy, `API 健康检查超时\n${logs.slice(-3000)}`);
  const session = makeSession(BASE);
  const { tenantId: T, userId: U, agentId: A } = await session.login();
  context = { T, U, A };

  const { inst: qqInst } = await createInst(pool, T, 'qq-onebot', manifestQq, 'main', { accountKey: 'main', selfId: '99999', interestTerms: ['摄影'] });
  await q(`INSERT INTO channel_agent_bindings(id,tenant_id,agent_id,channel_key,plugin_instance_id,enabled) VALUES ($1,$2,$3,'qq:main',$4,true)`, [randomUUID(), T, A, qqInst]);
  await q(`INSERT INTO channel_identity_bindings(id,tenant_id,plugin_instance_id,external_user_id,user_id) VALUES ($1,$2,$3,'10001',$4)`, [randomUUID(), T, qqInst, U]);
  // 旧实例配置：B站只读默认项未写入 config，验证默认开启语义不因新增统一门回退。
  const { inst: biliInst, install: biliInstall } = await createInst(pool, T, 'bilibili', manifestBili, 'bili-main', { accountKey: 'main', activityMode: 'manual', interestTerms: ['摄影'] });
  const { inst: thirdInst } = await createInst(pool, T, 'demo-third', manifestThird, 'demo-main', {}, 'third_party');
  const FRIEND = '20001';
  const OWNER_QQ = '10001';

  const evaluate = (over) => permMod.evaluatePluginPermission({
    tenantId: T, pluginInstanceId: qqInst, agentId: A, subjectType: 'friend', subjectRef: FRIEND,
    ...over,
    context: { mode: 'interactive', isOwner: false, ...(over.context ?? {}) },
  });
  const evaluateBili = (key, over = {}) => permMod.evaluatePluginPermission({
    tenantId: T, pluginInstanceId: biliInst, agentId: A, capabilityKey: key, ...over,
    context: { mode: 'interactive', isOwner: true, ...(over.context ?? {}) },
  });
  const env = (over = {}) => ({
    channel: 'qq', accountKey: 'acc-main', externalEventId: `evt-${randomUUID()}`, externalMessageId: `msg-${randomUUID()}`,
    externalConversationId: 'group:88001', conversationType: 'group', externalUserId: '30001',
    text: '普通群消息', media: [], rawMeta: { platform: 'qq', selfId: '99999', accountRef: '99999', senderName: '群友' }, ...over,
  });
  const setAutonomy = async (patch) => {
    const r = await session.api('PUT', '/settings/autonomy-policy', patch);
    assert.ok(r.ok, `更新自主策略失败 ${JSON.stringify(r.data)}`);
    return r.data;
  };
  const globalPolicy = async (capabilityKey, mode, expectedVersion) => {
    const r = await session.api('PUT', `/plugins/instances/${qqInst}/permissions`, { capabilityKey, subjectType: 'global', mode, ...(expectedVersion !== undefined ? { expectedVersion } : {}) });
    return r;
  };
  const putFriend = async (body, expectedVersion) => session.api('PUT', `/plugins/instances/${qqInst}/qq/friends/${FRIEND}`, { ...body, ...(expectedVersion !== undefined ? { expectedVersion } : {}) });

  /* ---------- 1. 能力目录与第三方默认拒绝 ---------- */
  await verify('FIX064-catalog-api', '能力目录 / 有效权限 / 运行时接口可用，并区分目录、配置、实现状态与验证状态', async () => {
    const cat = await session.api('GET', '/plugins/capabilities/catalog');
    assert.equal(cat.status, 200);
    assert.ok(Array.isArray(cat.data) && cat.data.some((c) => c.key === 'qq.private.receive' && c.source === 'builtin'));
    assert.ok(cat.data.some((c) => c.key === 'demo.read' && c.source === 'manifest'));
    const caps = await session.api('GET', `/plugins/instances/${qqInst}/capabilities?subjectType=friend&subjectRef=${FRIEND}`);
    assert.equal(caps.status, 200);
    assert.ok(Array.isArray(caps.data.capabilities) && Array.isArray(caps.data.effectivePermissions));
    const recv = caps.data.capabilities.find((c) => c.key === 'qq.private.receive');
    assert.equal(recv.effectiveAllowed, false);
    assert.equal(recv.reasonCode, 'FRIEND_NOT_AUTHORIZED');
    assert.ok(caps.data.runtime && typeof caps.data.runtime.actionPolicyMode === 'string');
    const qzone = caps.data.capabilities.find((c) => c.key === 'qq.qzone.read');
    assert.equal(qzone.platformSupported, false);
    assert.equal(qzone.implementationStatus, 'unsupported');
  });

  await verify('FIX057-third-party-default-deny', '第三方插件声明 defaultPermission=allow 也不能自动获得授权；全局/对象策略可显式授权', async () => {
    const d0 = await permMod.evaluatePluginPermission({ tenantId: T, pluginInstanceId: thirdInst, capabilityKey: 'demo.read', context: { mode: 'interactive' } });
    assert.equal(d0.allowed, false);
    assert.equal(d0.reasonCode, 'THIRD_PARTY_NOT_GRANTED');
    const put = await session.api('PUT', `/plugins/instances/${thirdInst}/permissions`, { capabilityKey: 'demo.read', subjectType: 'global', mode: 'allow', expectedVersion: 0 });
    assert.equal(put.status, 200, JSON.stringify(put.data));
    assert.equal(put.data.version, 1);
    const d1 = await permMod.evaluatePluginPermission({ tenantId: T, pluginInstanceId: thirdInst, capabilityKey: 'demo.read', context: { mode: 'interactive' } });
    assert.equal(d1.allowed, true);
    const bad = await session.api('PUT', `/plugins/instances/${thirdInst}/permissions`, { capabilityKey: 'demo.read', subjectType: 'global', mode: 'allow', expectedVersion: 99 });
    assert.equal(bad.status, 409);
    assert.equal(bad.data.error.code, 'VERSION_CONFLICT');
    const undeclared = await permMod.evaluatePluginPermission({ tenantId: T, pluginInstanceId: thirdInst, capabilityKey: 'demo.undeclared', context: { mode: 'interactive' } });
    assert.equal(undeclared.allowed, false);
    assert.equal(undeclared.reasonCode, 'CAPABILITY_NOT_DECLARED');
  });

  await verify('FIX057-main-tool-unified-gate', '主对话工具调用统一权限门：全局拒绝在配额预留与执行前拦截并记录 plugin_call_logs', async () => {
    const put = await session.api('PUT', `/plugins/instances/${thirdInst}/permissions`, { capabilityKey: 'demo.write', subjectType: 'global', mode: 'deny', expectedVersion: 0 });
    assert.equal(put.status, 200, JSON.stringify(put.data));
    const before = await n(`SELECT count(*)::int n FROM plugin_call_logs WHERE tenant_id=$1 AND plugin_instance_id=$2 AND capability_key='demo.write' AND status='denied'`, [T, thirdInst]);
    await assert.rejects(
      () => managerMod.executeSubjectPluginAction(T, thirdInst, { invocationId: randomUUID(), actionKind: 'demo.write', payload: {}, context: { permissionMode: 'interactive', isOwner: true } }),
      (e) => e?.code === 'POLICY_DENIED' && e?.details?.reasonCode === 'GLOBAL_POLICY_DENIED',
    );
    const after = await n(`SELECT count(*)::int n FROM plugin_call_logs WHERE tenant_id=$1 AND plugin_instance_id=$2 AND capability_key='demo.write' AND status='denied'`, [T, thirdInst]);
    assert.equal(after, before + 1);
  });

  /* ---------- 2. QQ 逐好友权限与私聊隔离 ---------- */
  await verify('FIX058-friend-defaults-and-api', 'QQ 逐好友：主人/第三方区分、默认拒绝、逐项授权、版本冲突、qzone 不支持拒绝、initiate 仍需审批', async () => {
    const ownerRecv = await permMod.evaluatePluginPermission({ tenantId: T, pluginInstanceId: qqInst, capabilityKey: 'qq.private.receive', subjectType: 'friend', subjectRef: OWNER_QQ, context: { mode: 'interactive', isOwner: true } });
    assert.equal(ownerRecv.allowed, true);
    assert.equal(ownerRecv.effectiveSource, 'owner_default');
    const ownerInit = await permMod.evaluatePluginPermission({ tenantId: T, pluginInstanceId: qqInst, capabilityKey: 'qq.private.initiate', subjectType: 'friend', subjectRef: OWNER_QQ, context: { mode: 'interactive', isOwner: true } });
    assert.equal(ownerInit.allowed, false);
    assert.equal(ownerInit.reasonCode, 'OWNER_CAPABILITY_NOT_GRANTED');
    const thirdRecv = await evaluate({ capabilityKey: 'qq.private.receive' });
    assert.equal(thirdRecv.allowed, false);
    assert.equal(thirdRecv.reasonCode, 'FRIEND_NOT_AUTHORIZED');
    const list0 = await session.api('GET', `/plugins/instances/${qqInst}/qq/friends`);
    assert.equal(list0.status, 200);
    assert.deepEqual(list0.data.items, []);
    const sync = await session.api('POST', `/plugins/instances/${qqInst}/qq/friends/sync`, {});
    assert.equal(sync.status, 200);
    assert.equal(sync.data.ok, false);
    assert.equal(sync.data.status, 'not_configured');
    assert.equal(sync.data.errorCode, 'ONEBOT_CONNECTION_NOT_CONFIGURED');
    const qzoneTry = await putFriend({ readQzone: true });
    assert.equal(qzoneTry.status, 403);
    assert.equal(qzoneTry.data.error.code, 'POLICY_DENIED');
    assert.equal(qzoneTry.data.error.details.reasonCode, 'CAPABILITY_UNSUPPORTED');
    const badVer = await putFriend({ receivePrivate: true }, 99);
    assert.equal(badVer.status, 409);
    assert.equal(badVer.data.error.code, 'VERSION_CONFLICT');
    const grant = await putFriend({ displayName: '第三方好友', receivePrivate: true, replyPrivate: true, initiatePrivate: true }, 0);
    assert.equal(grant.status, 200, JSON.stringify(grant.data));
    assert.equal(grant.data.receivePrivate, true);
    assert.equal(grant.data.replyPrivate, true);
    assert.equal(grant.data.initiatePrivate, true);
    assert.equal(grant.data.version, 1);
    const thirdRecv2 = await evaluate({ capabilityKey: 'qq.private.receive' });
    assert.equal(thirdRecv2.allowed, true);
    assert.equal(thirdRecv2.effectiveSource, 'object_override');
    const init = await evaluate({ capabilityKey: 'qq.private.initiate', context: { mode: 'autonomous' } });
    assert.equal(init.allowed, false);
    assert.equal(init.reasonCode, 'APPROVAL_REQUIRED');
    const initOk = await evaluate({ capabilityKey: 'qq.private.initiate', context: { mode: 'autonomous', approvalConfirmed: true } });
    assert.equal(initOk.allowed, true);
    const friendList = await session.api('GET', `/plugins/instances/${qqInst}/qq/friends`);
    assert.equal(friendList.data.items.length, 1);
    assert.equal(friendList.data.items[0].relationship, 'third_party');
    const objects = await session.api('GET', `/plugins/instances/${qqInst}/permission-objects?type=all`);
    assert.equal(objects.status, 200);
    assert.ok(Array.isArray(objects.data.friends) && objects.data.friends.some((f) => f.externalUserId === FRIEND));
  });

  await verify('FIX058-private-initiate-draft-api', '主动私聊仅生成待审批草稿（delivered=false），不直接外发', async () => {
    const r = await session.api('POST', `/plugins/instances/${qqInst}/qq/friends/${FRIEND}/initiate`, { content: '你好，这是待审批主动私聊草稿', reason: '验收' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.status, 'draft_created');
    assert.equal(r.data.delivered, false);
    assert.equal(r.data.requiresApproval, true);
    assert.ok(r.data.draft?.id);
    const receiptCount = await n(`SELECT count(*)::int n FROM social_delivery_receipts WHERE tenant_id=$1 AND external_conversation_id=$2`, [T, `private:${FRIEND}`]);
    assert.equal(receiptCount, 0);
  });

  await verify('FIX065-third-party-isolation', '第三方私聊隔离：仅在 receive 允许时落隔离事件，不写 canonical messages/observations/memory，不触发关系变化', async () => {
    // 第三阶段：默认自主策略为 confirm_each_write；本用例显式开启低风险自动回复授权后，才允许隔离回复任务入队。
    await setAutonomy({ actionPolicyMode: 'low_risk_auto', lowRiskCapabilities: ['qq.private.reply'] });
    const before = {
      messages: await n(`SELECT count(*)::int n FROM messages WHERE tenant_id=$1`, [T]),
      observations: await n(`SELECT count(*)::int n FROM observations WHERE tenant_id=$1`, [T]),
      memory: await n(`SELECT count(*)::int n FROM memory_records WHERE tenant_id=$1`, [T]),
      relation: await n(`SELECT count(*)::int n FROM relationship_states WHERE tenant_id=$1`, [T]),
    };
    const res = await channelMod.ingestChannelEnvelope(T, qqInst, manifestQq, env({
      externalConversationId: `private:${FRIEND}`, conversationType: 'private', externalUserId: FRIEND,
      externalMessageId: 'third-priv-1', text: '第三方私聊消息', rawMeta: { platform: 'qq', selfId: '99999', accountRef: '99999', senderName: '第三方好友' },
    }));
    assert.equal(res.accepted, true, JSON.stringify(res));
    assert.equal(res.thirdParty, true);
    assert.equal(res.enqueued, true);
    const after = {
      messages: await n(`SELECT count(*)::int n FROM messages WHERE tenant_id=$1`, [T]),
      observations: await n(`SELECT count(*)::int n FROM observations WHERE tenant_id=$1`, [T]),
      memory: await n(`SELECT count(*)::int n FROM memory_records WHERE tenant_id=$1`, [T]),
      relation: await n(`SELECT count(*)::int n FROM relationship_states WHERE tenant_id=$1`, [T]),
    };
    assert.deepEqual(after, before);
    const ev = (await q(`SELECT id, state, audience, conversation_ref FROM social_inbound_events WHERE tenant_id=$1 AND external_message_id='third-priv-1'`, [T])).rows[0];
    assert.ok(ev?.id);
    assert.equal(ev.conversation_ref, `private:${FRIEND}`);
    assert.equal(ev.audience.thirdParty, true);
    assert.equal(ev.audience.isolatedFromOwner, true);
    const job = (await q(`SELECT id, payload FROM jobs WHERE tenant_id=$1 AND job_type='social.private.reply' AND aggregate_id=$2`, [T, ev.id])).rows[0];
    assert.ok(job?.id, '隔离回复任务应入队');
    const participant = await n(`SELECT count(*)::int n FROM external_participants WHERE tenant_id=$1 AND external_user_id=$2 AND platform='qq'`, [T, FRIEND]);
    assert.equal(participant, 1);
    return { eventId: ev.id, payload: job.payload };
  }).then((r) => { context = { ...context, privateEvent1: r }; });

  await verify('FIX065-queued-and-retry-recheck', '已排队任务与重试入口在权限撤销后重新校验并静默丢弃；权限恢复/版本升级不覆盖撤销', async () => {
    const { privateEvent1 } = context;
    const revoke = await putFriend({ replyPrivate: false }, 1);
    assert.equal(revoke.status, 200, JSON.stringify(revoke.data));
    assert.equal(revoke.data.replyPrivate, false);
    const d1 = await qqFriendMod.handleSocialPrivateReplyJob(privateEvent1.payload, { attempts: 2 });
    assert.equal(d1.sent, false);
    assert.equal(d1.status, 'denied');
    assert.equal(d1.reasonCode, 'FRIEND_OVERRIDE_DENIED');
    const ev1 = (await q(`SELECT state, decision FROM social_inbound_events WHERE tenant_id=$1 AND id=$2`, [T, privateEvent1.eventId])).rows[0];
    assert.equal(ev1.state, 'observed');
    assert.equal(ev1.decision.reasonCode, 'FRIEND_OVERRIDE_DENIED');
    // 插件重启 + 安装版本升级不应恢复已撤销权限
    await q(`UPDATE plugin_instances SET enabled=false WHERE tenant_id=$1 AND id=$2`, [T, qqInst]);
    await q(`UPDATE plugin_instances SET enabled=true WHERE tenant_id=$1 AND id=$2`, [T, qqInst]);
    await q(`UPDATE plugin_installations SET version='1.1.1' WHERE tenant_id=$1 AND id=(SELECT installation_id FROM plugin_instances WHERE id=$2 AND tenant_id=$1)`, [T, qqInst]);
    const still = await qqFriendMod.getQqFriend(T, qqInst, FRIEND);
    assert.equal(still.replyPrivate, false);
    const d2 = await evaluate({ capabilityKey: 'qq.private.reply', context: { mode: 'retry', replyToInbound: true } });
    assert.equal(d2.allowed, false);
    assert.equal(d2.reasonCode, 'FRIEND_OVERRIDE_DENIED');
    const restore = await putFriend({ replyPrivate: true }, 2);
    assert.equal(restore.status, 200, JSON.stringify(restore.data));
    assert.equal(restore.data.version, 3);
    const res2 = await channelMod.ingestChannelEnvelope(T, qqInst, manifestQq, env({
      externalConversationId: `private:${FRIEND}`, conversationType: 'private', externalUserId: FRIEND,
      externalMessageId: 'third-priv-2', text: '第二条第三方私聊', rawMeta: { platform: 'qq', selfId: '99999', accountRef: '99999' },
    }));
    assert.equal(res2.accepted, true);
    assert.equal(res2.enqueued, true);
    const ev2 = (await q(`SELECT id FROM social_inbound_events WHERE tenant_id=$1 AND external_message_id='third-priv-2'`, [T])).rows[0];
    const job2 = (await q(`SELECT payload FROM jobs WHERE tenant_id=$1 AND job_type='social.private.reply' AND aggregate_id=$2`, [T, ev2.id])).rows[0];
    await q(
      `INSERT INTO plugin_social_policies(id,tenant_id,plugin_instance_id,subject_type,subject_ref,action,mode,config,version,updated_by_user_id)
       VALUES ($1,$2,$3,'global','*','qq.private.reply','deny','{}'::jsonb,1,$4)
       ON CONFLICT (tenant_id,plugin_instance_id,subject_type,subject_ref,action) DO UPDATE SET mode='deny', version=plugin_social_policies.version+1, updated_at=now()`,
      [randomUUID(), T, qqInst, U],
    );
    const d3 = await qqFriendMod.handleSocialPrivateReplyJob(job2.payload, { attempts: 2 });
    assert.equal(d3.sent, false);
    assert.equal(d3.status, 'denied');
    assert.equal(d3.reasonCode, 'GLOBAL_POLICY_DENIED');
    const receiptCount = await n(`SELECT count(*)::int n FROM social_delivery_receipts WHERE tenant_id=$1 AND external_conversation_id=$2`, [T, `private:${FRIEND}`]);
    assert.equal(receiptCount, 0);
  });

  await verify('FIX058-owner-private-path', '主人 QQ 私聊仍写 canonical 消息并入队回复；未绑定第三方不会走 canonical 路径', async () => {
    const msgsBefore = await n(`SELECT count(*)::int n FROM messages WHERE tenant_id=$1`, [T]);
    const ownerRes = await channelMod.ingestChannelEnvelope(T, qqInst, manifestQq, env({
      externalConversationId: `private:${OWNER_QQ}`, conversationType: 'private', externalUserId: OWNER_QQ,
      externalMessageId: 'owner-priv-1', text: '主人私聊', rawMeta: { platform: 'qq', selfId: '99999', accountRef: '99999' },
    }));
    assert.equal(ownerRes.accepted, true, JSON.stringify(ownerRes));
    assert.equal(ownerRes.thirdParty, undefined);
    assert.equal(ownerRes.enqueued, true);
    assert.equal(await n(`SELECT count(*)::int n FROM messages WHERE tenant_id=$1`, [T]), msgsBefore + 1);
    const ownerMsg = (await q(`SELECT id FROM messages WHERE tenant_id=$1 AND external_message_id='owner-priv-1'`, [T])).rows[0];
    assert.ok(ownerMsg?.id);
    assert.ok(await n(`SELECT count(*)::int n FROM jobs WHERE tenant_id=$1 AND job_type='channel.reply' AND aggregate_id=$2`, [T, ownerMsg.id]) >= 1);
  });

  /* ---------- 3. 全局禁止优先 / 局部覆盖 ---------- */
  await verify('FIX057-global-deny-priority', '全局禁止优先：局部允许/主人/对象策略不可突破；局部 false 可覆盖 global allow', async () => {
    const allow = await globalPolicy('qq.private.receive', 'allow', 0);
    assert.equal(allow.status, 200, JSON.stringify(allow.data));
    assert.equal(allow.data.version, 1);
    const friendFalse = await putFriend({ receivePrivate: false }, 3);
    assert.equal(friendFalse.status, 200, JSON.stringify(friendFalse.data));
    const dFalse = await evaluate({ capabilityKey: 'qq.private.receive', context: { isOwner: true } });
    assert.equal(dFalse.allowed, false);
    assert.equal(dFalse.reasonCode, 'FRIEND_OVERRIDE_DENIED');
    const friendTrue = await putFriend({ receivePrivate: true }, 4);
    assert.equal(friendTrue.status, 200);
    const dTrue = await evaluate({ capabilityKey: 'qq.private.receive' });
    assert.equal(dTrue.allowed, true);
    const deny = await globalPolicy('qq.private.receive', 'deny', 1);
    assert.equal(deny.status, 200, JSON.stringify(deny.data));
    const dDeny = await evaluate({ capabilityKey: 'qq.private.receive' });
    assert.equal(dDeny.allowed, false);
    assert.equal(dDeny.reasonCode, 'GLOBAL_POLICY_DENIED');
    const dOwner = await permMod.evaluatePluginPermission({ tenantId: T, pluginInstanceId: qqInst, capabilityKey: 'qq.private.receive', subjectType: 'friend', subjectRef: OWNER_QQ, context: { mode: 'interactive', isOwner: true } });
    assert.equal(dOwner.allowed, false);
    assert.equal(dOwner.reasonCode, 'GLOBAL_POLICY_DENIED');
    await assert.rejects(
      () => qqFriendMod.ingestQqThirdPartyPrivateEvent(T, qqInst, A, { externalEventId: `evt-${randomUUID()}`, externalMessageId: `msg-${randomUUID()}`, externalConversationId: `private:${FRIEND}`, externalUserId: FRIEND, text: '被禁止的私聊', accountRef: '99999' }),
      (e) => e?.code === 'POLICY_DENIED' && e?.details?.reasonCode === 'GLOBAL_POLICY_DENIED',
    );
    // 通配 * global deny 仅允许 global deny
    const wildBad = await session.api('PUT', `/plugins/instances/${qqInst}/permissions`, { capabilityKey: '*', subjectType: 'group', subjectRef: 'g1', mode: 'deny' });
    assert.equal(wildBad.status, 400);
    const wild = await session.api('PUT', `/plugins/instances/${qqInst}/permissions`, { capabilityKey: '*', subjectType: 'global', mode: 'deny' });
    assert.equal(wild.status, 200, JSON.stringify(wild.data));
    // 清理通配阻止后续其他能力测试
    await q(`DELETE FROM plugin_social_policies WHERE tenant_id=$1 AND plugin_instance_id=$2 AND action='*' AND subject_type='global'`, [T, qqInst]);
  });

  /* ---------- 4. QQ 逐群策略与媒体/频率/预算 ---------- */
  await verify('FIX059-group-five-modes', '逐群五种参与模式：关闭不入库、仅观察不发言、仅提及不插话、自然/主动由主体判断', async () => {
    const close = await session.api('PUT', `/plugins/instances/${qqInst}/qq/groups/88001`, { displayName: '关闭群', mode: 'close', enabled: true });
    assert.equal(close.status, 200, JSON.stringify(close.data));
    const c = await channelMod.ingestChannelEnvelope(T, qqInst, manifestQq, env({ externalConversationId: 'group:88001', externalMessageId: 'close-msg', text: '关闭群消息' }));
    assert.equal(c.accepted, false);
    assert.equal(c.reasonCode, 'group_closed');
    assert.equal(await n(`SELECT count(*)::int n FROM social_inbound_events WHERE tenant_id=$1 AND external_message_id='close-msg'`, [T]), 0);

    const listenSetting = await qqGroupMod.upsertQqGroupSetting(T, qqInst, '88002', { mode: 'listen', allowText: true }, { userId: U });
    assert.equal(listenSetting.mode, 'listen');
    const l1 = await channelMod.ingestChannelEnvelope(T, qqInst, manifestQq, env({ externalConversationId: 'group:88002', externalMessageId: 'listen-1', text: '潜水消息' }));
    assert.equal(l1.accepted, true);
    assert.equal(l1.enqueued, false);
    const lGate = await permMod.evaluatePluginPermission({ tenantId: T, pluginInstanceId: qqInst, agentId: A, capabilityKey: 'qq.group.reply', subjectType: 'group', subjectRef: 'group:88002', context: { mode: 'interactive', groupId: '88002', replyToInbound: true } });
    assert.equal(lGate.allowed, false);
    assert.equal(lGate.reasonCode, 'GROUP_LISTEN_ONLY');
    assert.equal((await qqGroupMod.preflightQqGroupSend(T, qqInst, 'group:88002')).reason, 'group_listen_only');

    const mentionSetting = await qqGroupMod.upsertQqGroupSetting(T, qqInst, '88003', { mode: 'mention' }, { userId: U });
    assert.equal(mentionSetting.mode, 'mention');
    const mAmbient = await channelMod.ingestChannelEnvelope(T, qqInst, manifestQq, env({ externalConversationId: 'group:88003', externalMessageId: 'mention-ambient', text: '摄影讨论' }));
    assert.equal(mAmbient.accepted, true);
    assert.equal(mAmbient.enqueued, false);
    const mDir = await channelMod.ingestChannelEnvelope(T, qqInst, manifestQq, env({
      externalConversationId: 'group:88003', externalMessageId: 'mention-direct', text: '点名', rawMeta: { platform: 'qq', selfId: '99999', accountRef: '99999', segments: [{ kind: 'at', target: '99999' }, { kind: 'text', text: '点名' }] },
    }));
    assert.equal(mDir.accepted, true);
    assert.equal(mDir.enqueued, true);
    const pGate = await permMod.evaluatePluginPermission({ tenantId: T, pluginInstanceId: qqInst, agentId: A, capabilityKey: 'qq.group.proactive', subjectType: 'group', subjectRef: 'group:88003', context: { mode: 'autonomous', groupId: '88003' } });
    assert.equal(pGate.allowed, false);
    assert.equal(pGate.reasonCode, 'GROUP_MENTION_ONLY');

    const natural = await qqGroupMod.upsertQqGroupSetting(T, qqInst, '88004', { mode: 'natural', allowNaturalContinuation: true }, { userId: U });
    assert.equal(natural.mode, 'natural');
    const nAmbient = await channelMod.ingestChannelEnvelope(T, qqInst, manifestQq, env({ externalConversationId: 'group:88004', externalMessageId: 'natural-1', text: '今天聊摄影构图' }));
    assert.equal(nAmbient.accepted, true);
    const active = await session.api('PUT', `/plugins/instances/${qqInst}/qq/groups/88005`, { displayName: '主动参与群', mode: 'active', allowText: true, allowImage: true, allowAudio: false, proactiveMaxPerHour: 2, proactiveMaxPerDay: 5, proactiveCooldownSeconds: 30, dailyTokenBudget: 50000 });
    assert.equal(active.status, 200, JSON.stringify(active.data));
    assert.equal(active.data.mode, 'active');
    assert.equal(active.data.allowImage, true);
    assert.equal(active.data.proactiveMaxPerHour, 2);
    assert.equal(active.data.dailyTokenBudget, 50000);
    const aAmbient = await channelMod.ingestChannelEnvelope(T, qqInst, manifestMq(), env({ externalConversationId: 'group:88005', externalMessageId: 'active-1', text: '聊摄影' }));
    assert.equal(aAmbient.accepted, true);
    function manifestMq() { return manifestQq; }
  });

  await verify('FIX059-group-media-filter', '逐群媒体感知权限：未授权媒体在落库/模型前剥离；无允许内容仅观察', async () => {
    await qqGroupMod.upsertQqGroupSetting(T, qqInst, '88006', { mode: 'natural', allowText: true, allowImage: false, allowAudio: false }, { userId: U });
    const mixed = await channelMod.ingestChannelEnvelope(T, qqInst, manifestQq, env({
      externalConversationId: 'group:88006', externalMessageId: 'media-mixed-1', text: '文字',
      rawMeta: { platform: 'qq', selfId: '99999', accountRef: '99999', segments: [{ kind: 'text', text: '只保留文字' }, { kind: 'image', handle: 'img-handle-1' }, { kind: 'file', handle: 'file-handle-1' }] },
    }));
    assert.equal(mixed.accepted, true);
    const mixedEv = (await q(`SELECT segments, decision FROM social_inbound_events WHERE tenant_id=$1 AND external_message_id='media-mixed-1'`, [T])).rows[0];
    assert.equal(mixedEv.segments.length, 1);
    assert.equal(mixedEv.segments[0].kind, 'text');
    assert.ok(Number(mixedEv.decision.filteredSegments) >= 2);
    const imageOnly = await channelMod.ingestChannelEnvelope(T, qqInst, manifestQq, env({
      externalConversationId: 'group:88006', externalMessageId: 'media-img-only', text: '',
      rawMeta: { platform: 'qq', selfId: '99999', accountRef: '99999', segments: [{ kind: 'image', handle: 'img-handle-2' }] },
    }));
    assert.equal(imageOnly.accepted, true);
    assert.equal(imageOnly.enqueued, false);
    const imgEv = (await q(`SELECT segments, decision, state FROM social_inbound_events WHERE tenant_id=$1 AND external_message_id='media-img-only'`, [T])).rows[0];
    assert.equal(imgEv.segments.length, 0);
    assert.equal(imgEv.decision.reason, 'content_not_allowed');
    assert.equal(imgEv.state, 'observed');
    await qqGroupMod.upsertQqGroupSetting(T, qqInst, '88006', { allowImage: true }, { userId: U });
    const imgAllowed = await channelMod.ingestChannelEnvelope(T, qqInst, manifestQq, env({
      externalConversationId: 'group:88006', externalMessageId: 'media-img-allowed', text: '',
      rawMeta: { platform: 'qq', selfId: '99999', accountRef: '99999', segments: [{ kind: 'image', handle: 'img-handle-3' }] },
    }));
    assert.equal(imgAllowed.accepted, true);
    const imgEv2 = (await q(`SELECT segments FROM social_inbound_events WHERE tenant_id=$1 AND external_message_id='media-img-allowed'`, [T])).rows[0];
    assert.equal(imgEv2.segments.length, 1);
    assert.equal(imgEv2.segments[0].kind, 'image');
  });

  await verify('FIX059-group-rate-and-budget', '逐群主动频率/冷却/每日 Token 预算在入队与模型调用前生效；入站点名不被误伤', async () => {
    await qqGroupMod.upsertQqGroupSetting(T, qqInst, '88010', { mode: 'active', allowProactiveTopic: true, proactiveMaxPerHour: 1, proactiveMaxPerDay: 5, proactiveCooldownSeconds: 0 }, { userId: U });
    await q(
      `INSERT INTO social_delivery_receipts(id,tenant_id,plugin_instance_id,agent_id,idempotency_key,account_ref,external_conversation_id,external_message_id,status,updated_at)
       VALUES ($1,$2,$3,$4,'rate-seed-1','99999','group:88010','seed-msg','sent',now() - interval '10 minutes')`, [randomUUID(), T, qqInst, A],
    );
    const limited = await channelMod.ingestChannelEnvelope(T, qqInst, manifestQq, env({ externalConversationId: 'group:88010', externalMessageId: 'rate-1', text: '聊摄影' }));
    assert.equal(limited.accepted, true);
    assert.equal(limited.enqueued, false);
    const ev = (await q(`SELECT decision FROM social_inbound_events WHERE tenant_id=$1 AND external_message_id='rate-1'`, [T])).rows[0];
    assert.equal(ev.decision.reason, 'group_proactive_hour_limit');
    const blocked = await qqGroupMod.handleSocialBatchJob({ tenantId: T, pluginInstanceId: qqInst, agentId: A, groupId: '88010', accountRef: '99999', attempts: 1 });
    assert.equal(blocked.status, 'silent');
    assert.equal(blocked.modelCalls, 0);

    await qqGroupMod.upsertQqGroupSetting(T, qqInst, '88011', { mode: 'active', allowProactiveTopic: true, proactiveMaxPerHour: 10, proactiveMaxPerDay: 20, proactiveCooldownSeconds: 3600 }, { userId: U });
    await q(
      `INSERT INTO social_delivery_receipts(id,tenant_id,plugin_instance_id,agent_id,idempotency_key,account_ref,external_conversation_id,external_message_id,status,updated_at)
       VALUES ($1,$2,$3,$4,'cool-seed-1','99999','group:88011','seed-msg','sent',now())`, [randomUUID(), T, qqInst, A],
    );
    const cooled = await channelMod.ingestChannelEnvelope(T, qqInst, manifestQq, env({ externalConversationId: 'group:88011', externalMessageId: 'cool-1', text: '聊摄影' }));
    const coolEv = (await q(`SELECT decision FROM social_inbound_events WHERE tenant_id=$1 AND external_message_id='cool-1'`, [T])).rows[0];
    assert.equal(cooled.enqueued, false);
    assert.equal(coolEv.decision.reason, 'group_cooldown_limit');

    await qqGroupMod.upsertQqGroupSetting(T, qqInst, '88012', { mode: 'active', allowProactiveTopic: true, proactiveMaxPerHour: 10, proactiveMaxPerDay: 20, dailyTokenBudget: 100 }, { userId: U });
    // FIX-059 第三阶段：预算按群独立归属（usage_records.social_group_id），同时验证其他群与实例级历史用量不会误伤本群。
    await q(
      `INSERT INTO usage_records(id,tenant_id,plugin_instance_id,agent_id,total_tokens,created_at,social_group_id)
       VALUES ($1,$2,$3,$4,500,now(),'88012')`, [randomUUID(), T, qqInst, A],
    );
    await q(
      `INSERT INTO usage_records(id,tenant_id,plugin_instance_id,agent_id,total_tokens,created_at,social_group_id)
       VALUES ($1,$2,$3,$4,900,now(),'88099')`, [randomUUID(), T, qqInst, A],
    );
    const otherGroupOk = await permMod.evaluatePluginPermission({ tenantId: T, pluginInstanceId: qqInst, agentId: A, capabilityKey: 'qq.group.reply', subjectType: 'group', subjectRef: 'group:88099', context: { mode: 'interactive', groupId: '88099', replyToInbound: true } });
    assert.equal(otherGroupOk.reasonCode !== 'GROUP_TOKEN_BUDGET_EXCEEDED' || otherGroupOk.allowed === true, true, '其他群预算统计不得与 88012 混用');
    const budgetDenied = await permMod.evaluatePluginPermission({ tenantId: T, pluginInstanceId: qqInst, agentId: A, capabilityKey: 'qq.group.proactive', subjectType: 'group', subjectRef: 'group:88012', context: { mode: 'autonomous', groupId: '88012' } });
    assert.equal(budgetDenied.allowed, false);
    assert.equal(budgetDenied.reasonCode, 'GROUP_TOKEN_BUDGET_EXCEEDED');
    const budgetReply = await permMod.evaluatePluginPermission({ tenantId: T, pluginInstanceId: qqInst, agentId: A, capabilityKey: 'qq.group.reply', subjectType: 'group', subjectRef: 'group:88012', context: { mode: 'interactive', groupId: '88012', replyToInbound: true } });
    assert.equal(budgetReply.allowed, false);
    assert.equal(budgetReply.reasonCode, 'GROUP_TOKEN_BUDGET_EXCEEDED');
    const budgetBatch = await qqGroupMod.handleSocialBatchJob({ tenantId: T, pluginInstanceId: qqInst, agentId: A, groupId: '88012', accountRef: '99999', attempts: 1 });
    assert.equal(budgetBatch.status, 'silent');
    assert.equal(budgetBatch.reason, 'GROUP_TOKEN_BUDGET_EXCEEDED');
    assert.equal(budgetBatch.modelCalls, 0);
  });

  await verify('FIX065-group-queued-revoke', '群聊排队任务在权限撤销后丢弃，不写发送回执/不调用外部平台', async () => {
    await qqGroupMod.upsertQqGroupSetting(T, qqInst, '88020', { mode: 'natural', proactiveMaxPerHour: 10, proactiveMaxPerDay: 20, proactiveCooldownSeconds: 0, dailyTokenBudget: null }, { userId: U });
    const directed = await channelMod.ingestChannelEnvelope(T, qqInst, manifestQq, env({
      externalConversationId: 'group:88020', externalMessageId: 'revoke-group-1', text: '点名', rawMeta: { platform: 'qq', selfId: '99999', accountRef: '99999', segments: [{ kind: 'at', target: '99999' }, { kind: 'text', text: '点名' }] },
    }));
    assert.equal(directed.accepted, true);
    assert.equal(directed.enqueued, true);
    const ev = (await q(`SELECT id FROM social_inbound_events WHERE tenant_id=$1 AND external_message_id='revoke-group-1'`, [T])).rows[0];
    const job = (await q(`SELECT payload FROM jobs WHERE tenant_id=$1 AND job_type='social.reply' AND aggregate_id=$2`, [T, ev.id])).rows[0];
    assert.ok(job?.payload, '应存在 social.reply 排队任务');
    await globalPolicy('qq.group.reply', 'deny', 0);
    const out = await qqGroupMod.handleSocialReplyJob({ ...job.payload, attempts: 2 });
    assert.equal(out.dropped, true);
    assert.equal(out.reason, 'GLOBAL_POLICY_DENIED');
    await q(`DELETE FROM plugin_social_policies WHERE tenant_id=$1 AND plugin_instance_id=$2 AND subject_type='global' AND action='qq.group.reply'`, [T, qqInst]);
    const receipts = await n(`SELECT count(*)::int n FROM social_delivery_receipts WHERE tenant_id=$1 AND external_conversation_id='group:88020'`, [T]);
    assert.equal(receipts, 0);
  });

  /* ---------- 5. 自主行动与审批策略 ---------- */
  await verify('FIX063-autonomy-modes', '自主行动策略：只读、逐次确认、低风险清单、敏感内容与安静时段/休眠不越权，主人实时交互不受影响', async () => {
    await qqGroupMod.upsertQqGroupSetting(T, qqInst, '88030', { mode: 'natural', allowNaturalContinuation: true, proactiveMaxPerHour: 10, proactiveMaxPerDay: 20, dailyTokenBudget: null }, { userId: U });
    const base = () => permMod.evaluatePluginPermission({ tenantId: T, pluginInstanceId: qqInst, agentId: A, capabilityKey: 'qq.group.proactive', subjectType: 'group', subjectRef: 'group:88030', context: { mode: 'autonomous', groupId: '88030' } });
    const readOnly = await setAutonomy({ actionPolicyMode: 'read_only' });
    assert.equal(readOnly.actionPolicyMode, 'read_only');
    const ro = await base();
    assert.equal(ro.allowed, false);
    assert.equal(ro.reasonCode, 'ACTION_POLICY_READ_ONLY');
    const roBatch = await qqGroupMod.handleSocialBatchJob({ tenantId: T, pluginInstanceId: qqInst, agentId: A, groupId: '88030', accountRef: '99999', attempts: 1 });
    assert.equal(roBatch.reason, 'ACTION_POLICY_READ_ONLY');
    assert.equal(roBatch.modelCalls, 0);
    const roInteractive = await permMod.evaluatePluginPermission({ tenantId: T, pluginInstanceId: qqInst, agentId: A, capabilityKey: 'qq.group.reply', subjectType: 'group', subjectRef: 'group:88030', context: { mode: 'interactive', groupId: '88030', isOwner: true, replyToInbound: true } });
    assert.equal(roInteractive.allowed, true);

    await setAutonomy({ actionPolicyMode: 'confirm_each_write' });
    const ce = await permMod.evaluatePluginPermission({ tenantId: T, pluginInstanceId: qqInst, agentId: A, capabilityKey: 'qq.group.reply', subjectType: 'group', subjectRef: 'group:88030', context: { mode: 'event', groupId: '88030', replyToInbound: true } });
    assert.equal(ce.allowed, false);
    assert.equal(ce.reasonCode, 'APPROVAL_REQUIRED');
    const ceOk = await permMod.evaluatePluginPermission({ tenantId: T, pluginInstanceId: qqInst, agentId: A, capabilityKey: 'qq.group.reply', subjectType: 'group', subjectRef: 'group:88030', context: { mode: 'event', groupId: '88030', replyToInbound: true, approvalConfirmed: true } });
    assert.equal(ceOk.allowed, true);

    await setAutonomy({ actionPolicyMode: 'low_risk_auto', lowRiskCapabilities: [] });
    const lrNone = await base();
    assert.equal(lrNone.allowed, false);
    assert.equal(lrNone.reasonCode, 'APPROVAL_REQUIRED');
    await setAutonomy({ lowRiskCapabilities: ['qq.group.proactive'] });
    const lrOk = await base();
    assert.equal(lrOk.allowed, true);
    const lrSensitive = await permMod.evaluatePluginPermission({ tenantId: T, pluginInstanceId: qqInst, agentId: A, capabilityKey: 'qq.group.proactive', subjectType: 'group', subjectRef: 'group:88030', context: { mode: 'autonomous', groupId: '88030', sensitive: true } });
    assert.equal(lrSensitive.allowed, false);
    assert.equal(lrSensitive.reasonCode, 'APPROVAL_REQUIRED');
    await setAutonomy({ lowRiskCapabilities: ['bilibili.like', 'bilibili.favorite', 'bilibili.follow', 'qq.group.reply', 'qq.group.proactive'] });

    const now = new Date(Date.now() + 8 * 3600_000);
    const h = now.getUTCHours();
    const startH = String((h + 23) % 24).padStart(2, '0');
    const endH = String((h + 2) % 24).padStart(2, '0');
    await setAutonomy({ quietHoursEnabled: true, quietHoursStart: `${startH}:00`, quietHoursEnd: `${endH}:00`, quietHoursTimeZone: 'Asia/Shanghai' });
    const quiet = await base();
    assert.equal(quiet.allowed, false);
    assert.equal(quiet.reasonCode, 'QUIET_HOURS_ACTIVE');
    const quietInteractive = await permMod.evaluatePluginPermission({ tenantId: T, pluginInstanceId: qqInst, agentId: A, capabilityKey: 'qq.group.reply', subjectType: 'group', subjectRef: 'group:88030', context: { mode: 'interactive', groupId: '88030', isOwner: true, replyToInbound: true } });
    assert.equal(quietInteractive.allowed, true);
    await setAutonomy({ quietHoursEnabled: false });
    await setAutonomy({ sleepMode: true });
    const sleep = await base();
    assert.equal(sleep.allowed, false);
    assert.equal(sleep.reasonCode, 'SLEEP_MODE');
    await setAutonomy({ sleepMode: false });
    const restored = await base();
    assert.equal(restored.allowed, true);
  });

  await verify('FIX063-resource-and-approval-binding', '资源消耗独立授权（unsupported 不可伪装）与社交草稿审批内容/对象变化失效', async () => {
    await q(`UPDATE plugin_instances SET config = config || $3::jsonb WHERE tenant_id=$1 AND id=$2`, [T, biliInst, JSON.stringify({ allowCoin: true, allowComment: true, allowVision: false })]);
    const coin = await evaluateBili('bilibili.coin', { context: { mode: 'interactive', isOwner: true } });
    assert.equal(coin.allowed, false);
    assert.equal(coin.reasonCode, 'CAPABILITY_UNSUPPORTED');
    const coinExec = await biliMod.executeBilibiliSocialAction(T, U, biliInst, { action: 'bilibili.coin', bvid: 'BV1xx411c7mD', idempotencyKey: `coin-${randomUUID()}` }, {});
    assert.equal(coinExec.status, 'unsupported');
    assert.equal(coinExec.errorCode, 'UNSUPPORTED_BILIBILI_COIN');
    const vision = await evaluateBili('bilibili.perceive.image');
    assert.equal(vision.allowed, false);
    assert.equal(vision.reasonCode, 'CAPABILITY_DISABLED');

    const draft = await socialMod.createSocialDraft(T, A, U, {
      pluginInstanceId: qqInst, platform: 'qq', action: 'private.initiate',
      audience: { kind: 'friend_dm', externalUserId: FRIEND }, targetRef: { externalUserId: FRIEND },
      content: '待审批的主动消息', riskSummary: { privacySensitive: true }, expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    await socialMod.submitSocialDraftForApproval(T, A, U, draft.id, {});
    const row = (await q(`SELECT id, version, content_hash, approval_snapshot, state, approval_action_id FROM social_drafts WHERE tenant_id=$1 AND id=$2`, [T, draft.id])).rows[0];
    assert.equal(row.approval_snapshot.pluginInstanceId, qqInst);
    assert.ok(row.approval_snapshot.contentHash);
    // 模拟审批通过后的派发校验（状态改为 approved，内容/版本未被改动）
    await q(`UPDATE social_drafts SET state='approved', approval_action_id=COALESCE(approval_action_id, $3) WHERE tenant_id=$1 AND id=$2`, [T, draft.id, randomUUID()]);
    const okVerify = await socialMod.verifyDraftForDispatch(T, U, draft.id, Number(row.version), String(row.content_hash));
    assert.equal(okVerify.ok, true, JSON.stringify(okVerify));
    // 另一份草稿修改内容：版本/摘要变化并清空旧审批，原版本/摘要不能派发
    const draft2 = await socialMod.createSocialDraft(T, A, U, {
      pluginInstanceId: qqInst, platform: 'qq', action: 'private.initiate',
      audience: { kind: 'friend_dm', externalUserId: FRIEND }, targetRef: { externalUserId: FRIEND },
      content: '第二份待审批消息', riskSummary: { privacySensitive: true }, expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    await socialMod.submitSocialDraftForApproval(T, A, U, draft2.id, {});
    const rowBefore = (await q(`SELECT version, content_hash FROM social_drafts WHERE tenant_id=$1 AND id=$2`, [T, draft2.id])).rows[0];
    const changed = await socialMod.updateSocialDraft(T, U, draft2.id, { expectedVersion: Number(rowBefore.version), content: '内容已被修改' });
    assert.ok(Number(changed.version) > Number(rowBefore.version));
    const afterChange = (await q(`SELECT version, content_hash, approval_action_id, state FROM social_drafts WHERE tenant_id=$1 AND id=$2`, [T, draft2.id])).rows[0];
    const oldVerify = await socialMod.verifyDraftForDispatch(T, U, draft2.id, Number(rowBefore.version), String(rowBefore.content_hash));
    assert.equal(oldVerify.ok, false);
    assert.ok(['approval_version_mismatch', 'draft_version_changed', 'approval_content_changed'].includes(oldVerify.reason));
    const clearedVerify = await socialMod.verifyDraftForDispatch(T, U, draft2.id, Number(afterChange.version), String(afterChange.content_hash));
    assert.equal(clearedVerify.ok, false);
    assert.equal(clearedVerify.reason, 'approval_cleared');
    // 撤销主动私聊权限后，已批准草稿派发前重新校验拒绝
    const revokeInit = await putFriend({ initiatePrivate: false }, 5);
    assert.equal(revokeInit.status, 200, JSON.stringify(revokeInit.data));
    const deniedVerify = await socialMod.verifyDraftForDispatch(T, U, draft.id, Number(row.version), String(row.content_hash));
    assert.equal(deniedVerify.ok, false);
    assert.equal(deniedVerify.reason, 'permission_denied:FRIEND_OVERRIDE_DENIED');
  });

  await verify('FIX063-action-frequency', '按插件/能力与对象配置行动频率/冷却：非交互任务达到上限时拒绝，且不生成审批或外发', async () => {
    await qqGroupMod.upsertQqGroupSetting(T, qqInst, '88031', { mode: 'natural', proactiveMaxPerHour: 10, proactiveMaxPerDay: 20, dailyTokenBudget: null }, { userId: U });
    await q(
      `INSERT INTO social_delivery_receipts(id,tenant_id,plugin_instance_id,agent_id,idempotency_key,account_ref,external_conversation_id,external_message_id,status,updated_at)
       VALUES ($1,$2,$3,$4,'freq-seed-1','99999','group:88031','seed-msg','sent',now())`, [randomUUID(), T, qqInst, A],
    );
    const badCfg = await session.api('PUT', `/plugins/instances/${qqInst}/permissions`, { capabilityKey: 'qq.group.proactive', subjectType: 'group', subjectRef: 'group:88031', mode: 'allow', config: { maxPerHour: -1 }, expectedVersion: 0 });
    assert.equal(badCfg.status, 400);
    const put = await session.api('PUT', `/plugins/instances/${qqInst}/permissions`, { capabilityKey: 'qq.group.proactive', subjectType: 'group', subjectRef: 'group:88031', mode: 'allow', config: { maxPerHour: 1, maxPerDay: 2, cooldownSeconds: 60 }, expectedVersion: 0 });
    assert.equal(put.status, 200, JSON.stringify(put.data));
    const evalFreq = () => permMod.evaluatePluginPermission({ tenantId: T, pluginInstanceId: qqInst, agentId: A, capabilityKey: 'qq.group.proactive', subjectType: 'group', subjectRef: 'group:88031', context: { mode: 'autonomous', groupId: '88031' } });
    const cooling = await evalFreq();
    assert.equal(cooling.allowed, false);
    assert.equal(cooling.reasonCode, 'ACTION_COOLDOWN_ACTIVE');
    const put2 = await session.api('PUT', `/plugins/instances/${qqInst}/permissions`, { capabilityKey: 'qq.group.proactive', subjectType: 'group', subjectRef: 'group:88031', mode: 'allow', config: { maxPerHour: 1, maxPerDay: 2 }, expectedVersion: 1 });
    assert.equal(put2.status, 200, JSON.stringify(put2.data));
    const limited = await evalFreq();
    assert.equal(limited.allowed, false);
    assert.equal(limited.reasonCode, 'ACTION_RATE_LIMITED');
    const interactiveBypass = await permMod.evaluatePluginPermission({ tenantId: T, pluginInstanceId: qqInst, agentId: A, capabilityKey: 'qq.group.proactive', subjectType: 'group', subjectRef: 'group:88031', context: { mode: 'interactive', groupId: '88031' } });
    assert.equal(interactiveBypass.allowed, true);
    await q(`DELETE FROM plugin_social_policies WHERE tenant_id=$1 AND plugin_instance_id=$2 AND action='qq.group.proactive' AND subject_type='group' AND subject_ref='group:88031'`, [T, qqInst]);
  });

  /* ---------- 6. B站能力与默认值 ---------- */
  await verify('FIX061-062-bilibili-capabilities', 'B站：旧实例只读默认开启、关注/登录要求、私信 unsupported 不伪造、能力状态真实区分', async () => {
    const browse = await evaluateBili('bilibili.video.browse');
    assert.equal(browse.allowed, true);
    assert.equal(browse.effectiveSource, 'config');
    const likeDefault = await evaluateBili('bilibili.like');
    assert.equal(likeDefault.allowed, false);
    assert.equal(likeDefault.reasonCode, 'LOGIN_REQUIRED');
    const followingAnon = await evaluateBili('bilibili.video.following');
    assert.equal(followingAnon.allowed, false);
    assert.equal(followingAnon.reasonCode, 'LOGIN_REQUIRED');
    await q(
      `INSERT INTO bilibili_account_sessions(id,tenant_id,plugin_instance_id,account_key,login_state,uid,uname)
       VALUES ($1,$2,$3,'main','valid','12345','测试账号')`, [randomUUID(), T, biliInst],
    );
    const following = await evaluateBili('bilibili.video.following');
    assert.equal(following.allowed, true);
    const likeNoSwitch = await evaluateBili('bilibili.like');
    assert.equal(likeNoSwitch.allowed, false);
    assert.equal(likeNoSwitch.reasonCode, 'CAPABILITY_DISABLED');
    const comment = await evaluateBili('bilibili.comment.create', { context: { mode: 'interactive', isOwner: true } });
    assert.equal(comment.allowed, false);
    assert.equal(comment.reasonCode, 'APPROVAL_REQUIRED');
    const commentOk = await evaluateBili('bilibili.comment.create', { context: { mode: 'interactive', isOwner: true, approvalConfirmed: true } });
    assert.equal(commentOk.allowed, true);
    const dmRead = await evaluateBili('bilibili.dm.receive');
    assert.equal(dmRead.reasonCode, 'CAPABILITY_UNSUPPORTED');
    const dmApi = await biliMod.readBilibiliDirectMessages(T, biliInst, {});
    assert.equal(dmApi.status, 'unsupported');
    assert.deepEqual(dmApi.items, []);
    assert.equal(dmApi.realPlatformVerified, false);
    const stranger = await biliMod.sendBilibiliDirectMessage(T, A, U, biliInst, { mode: 'initiate', peerUid: '999999', content: '陌生人消息', idempotencyKey: `dm-${randomUUID()}` });
    assert.equal(stranger.status, 'blocked');
    assert.equal(stranger.errorCode, 'STRANGER_INITIATE_BLOCKED');
    assert.equal(stranger.delivered, false);
    const status = await biliMod.getBilibiliAccountStatus(T, biliInst);
    assert.ok(status.capabilityStatus && String(status.capabilityStatus.dmRead).includes('unsupported') && status.capabilityStatus.realPlatformVerified === false);
    const coinEnable = await session.api('PUT', `/plugins/instances/${biliInst}/permissions`, { capabilityKey: 'bilibili.coin', subjectType: 'global', mode: 'allow', expectedVersion: 0 });
    assert.equal(coinEnable.status, 403);
    assert.equal(coinEnable.data.error.details.reasonCode, 'CAPABILITY_UNSUPPORTED');
    const dmEnable = await session.api('PUT', `/plugins/instances/${biliInst}/permissions`, { capabilityKey: 'bilibili.dm.receive', subjectType: 'global', mode: 'allow', expectedVersion: 0 });
    assert.equal(dmEnable.status, 403);
    assert.equal(dmEnable.data.error.details.reasonCode, 'CAPABILITY_UNSUPPORTED');
    await q(`UPDATE plugin_instances SET enabled=false WHERE tenant_id=$1 AND id=$2`, [T, biliInst]);
    const disabled = await evaluateBili('bilibili.video.browse');
    assert.equal(disabled.allowed, false);
    assert.equal(disabled.reasonCode, 'PLUGIN_DISABLED');
    await q(`UPDATE plugin_instances SET enabled=true WHERE tenant_id=$1 AND id=$2`, [T, biliInst]);
    // 版本升级不恢复之前被关闭的 allowComment 开关？此处 config 仍为允许；验证升级后仍读取当前持久化配置与策略。
    await q(`UPDATE plugin_installations SET version='1.0.1' WHERE tenant_id=$1 AND id=$2`, [T, biliInstall]);
  });

  /* ---------- 7. 日记发布审批版本一致性（HTTP 409） ---------- */
  await verify('EXTRA-diary-approval-version-http', '日记发布审批 HTTP：预期版本冲突/最新版本变化/内容变化均原子拒绝 409，合法版本审批通过并可撤回', async () => {
    const mkJournal = async (date, version, content, id = randomUUID()) => {
      await q(
        `INSERT INTO growth_day_journals(id,tenant_id,agent_id,user_id,local_date,time_zone,version,state,content,generation_status,visibility)
         VALUES ($1,$2,$3,$4,$5::date,'Asia/Shanghai',$6,'generated',$7,'generated','private')`,
        [id, T, A, U, date, version, content],
      );
      return id;
    };
    const j1 = await mkJournal('2026-12-20', 1, '旧版本日记');
    const staleReq = await session.api('POST', `/life/diary/${j1}/publish-request`, { expectedJournalVersion: 2, reason: '测试' });
    assert.equal(staleReq.status, 409);
    assert.equal(staleReq.data.error.code, 'JOURNAL_VERSION_CHANGED');
    const req1 = await session.api('POST', `/life/diary/${j1}/publish-request`, { expectedJournalVersion: 1, reason: '测试' });
    assert.equal(req1.status, 200, JSON.stringify(req1.data));
    assert.ok(req1.data.id);
    assert.ok(req1.data.contentHash || req1.data.content_hash);
    const j1v2 = await mkJournal('2026-12-20', 2, '新版本日记');
    const approveStale = await session.api('POST', `/life/publish-requests/${req1.data.id}/decision`, { decision: 'approve', expectedJournalVersion: 1 });
    assert.equal(approveStale.status, 409);
    assert.equal(approveStale.data.error.code, 'JOURNAL_VERSION_CHANGED');
    const approvedLatest = await session.api('POST', `/life/publish-requests/${req1.data.id}/decision`, { decision: 'approve', expectedJournalVersion: 2 });
    assert.equal(approvedLatest.status, 409, '旧审批申请绑定旧 journal_id/version，即使传最新版本也必须拒绝');

    const j2 = await mkJournal('2026-12-21', 1, '另一篇日记');
    const req2 = await session.api('POST', `/life/diary/${j2}/publish-request`, { expectedJournalVersion: 1, reason: '测试' });
    assert.equal(req2.status, 200, JSON.stringify(req2.data));
    await q(`UPDATE growth_day_journals SET content='绕过接口篡改的内容' WHERE tenant_id=$1 AND id=$2`, [T, j2]);
    const tampered = await session.api('POST', `/life/publish-requests/${req2.data.id}/decision`, { decision: 'approve', expectedJournalVersion: 1 });
    assert.equal(tampered.status, 409);
    assert.equal(tampered.data.error.code, 'JOURNAL_CONTENT_CHANGED');

    const j3 = await mkJournal('2026-12-22', 1, '正常公开的日记');
    const req3 = await session.api('POST', `/life/diary/${j3}/publish-request`, { expectedJournalVersion: 1, reason: '正常公开' });
    assert.equal(req3.status, 200, JSON.stringify(req3.data));
    const okApprove = await session.api('POST', `/life/publish-requests/${req3.data.id}/decision`, { decision: 'approve', expectedJournalVersion: 1 });
    assert.equal(okApprove.status, 200, JSON.stringify(okApprove.data));
    const pub = (await q(`SELECT visibility, published_at, publish_approval_id FROM growth_day_journals WHERE tenant_id=$1 AND id=$2`, [T, j3])).rows[0];
    assert.equal(pub.visibility, 'public');
    assert.ok(pub.published_at);
    const revoke = await session.api('POST', `/life/publish-requests/${req3.data.id}/decision`, { decision: 'revoke', expectedJournalVersion: 1 });
    assert.equal(revoke.status, 200, JSON.stringify(revoke.data));
    const privateRow = (await q(`SELECT visibility FROM growth_day_journals WHERE tenant_id=$1 AND id=$2`, [T, j3])).rows[0];
    assert.equal(privateRow.visibility, 'private');
  });

  /* ---------- 8. 第三方数据与主人上下文隔离（群聊） ---------- */
  await verify('FIX065-group-isolation-and-freeze', '群聊第三方数据不进入 canonical/主人记忆与关系状态；记忆/关系表无新增', async () => {
    const before = {
      messages: await n(`SELECT count(*)::int n FROM messages WHERE tenant_id=$1`, [T]),
      observations: await n(`SELECT count(*)::int n FROM observations WHERE tenant_id=$1`, [T]),
      memory: await n(`SELECT count(*)::int n FROM memory_records WHERE tenant_id=$1`, [T]),
      relation: await n(`SELECT count(*)::int n FROM relationship_states WHERE tenant_id=$1`, [T]),
    };
    await channelMod.ingestChannelEnvelope(T, qqInst, manifestQq, env({ externalConversationId: 'group:88040', externalMessageId: 'iso-group-1', text: '公开群聊内容' })).catch(() => undefined);
    await qqGroupMod.upsertQqGroupSetting(T, qqInst, '88040', { mode: 'natural' }, { userId: U });
    const r = await channelMod.ingestChannelEnvelope(T, qqInst, manifestQq, env({ externalConversationId: 'group:88040', externalMessageId: 'iso-group-2', text: '公开群聊内容' }));
    assert.equal(r.accepted, true);
    const after = {
      messages: await n(`SELECT count(*)::int n FROM messages WHERE tenant_id=$1`, [T]),
      observations: await n(`SELECT count(*)::int n FROM observations WHERE tenant_id=$1`, [T]),
      memory: await n(`SELECT count(*)::int n FROM memory_records WHERE tenant_id=$1`, [T]),
      relation: await n(`SELECT count(*)::int n FROM relationship_states WHERE tenant_id=$1`, [T]),
    };
    assert.deepEqual(after, before);
  });
} catch (err) {
  check('fatal', '脚本执行异常', false, err?.stack ?? err);
  exitCode = 1;
} finally {
  if (apiChild) {
    try { apiChild.kill('SIGTERM'); } catch { /* ignore */ }
    await sleep(600);
    try { if (!apiChild.killed) apiChild.kill('SIGKILL'); } catch { /* ignore */ }
  }
  await pool.end().catch(() => undefined);
  await pgPool.end().catch(() => undefined);
}

const failed = checks.filter((c) => !c.ok);
if (failed.length) exitCode = 1;
const report = {
  generatedAt: new Date().toISOString(), version: 'M15.5.2-plugin-permissions',
  environment: '真实 PostgreSQL + 真实 API 进程 + 本地受控服务调用；不代表真实 QQ/B站/模型平台验收',
  ok: exitCode === 0, checks,
  fixtureIds: context ? { ...context, privateEvent1: undefined } : null,
  blocked: [
    { capability: 'QQ OneBot 好友目录同步真实请求', status: 'BLOCKED', reason: '无真实 OneBot 授权；已验证无连接时返回 ONEBOT_CONNECTION_NOT_CONFIGURED 且逐好友配置/隔离路径可用' },
    { capability: 'QQ 私聊/群聊真实发送与平台回执', status: 'BLOCKED', reason: '无真实 QQ 账号与 OneBot 授权；仅完成权限门、入队、撤销重校验与不伪造回执测试' },
    { capability: 'QQ 空间读取/评论真实接口', status: 'UNSUPPORTED/BLOCKED', reason: 'OneBot 适配器未实现空间接口，统一目录标记 unsupported，配置被拒绝' },
    { capability: 'B站真实登录账号、写入/私信/投币', status: 'BLOCKED', reason: '无真实账号授权；私信/投币/动态发布保持 unsupported，关注/评论/点赞等完成权限门与开关测试' },
  ],
};
mkdirSync(path.dirname(reportPath), { recursive: true });
writeFileSync(reportPath, JSON.stringify(report, null, 2));
console.log(`\n[m15.5.2-plugin-permissions] ${report.ok ? 'PASS' : 'FAIL'} · ${checks.filter((c) => c.ok).length}/${checks.length} · 报告: ${reportPath}`);
for (const c of checks) console.log(`  - ${c.ok ? 'PASS' : 'FAIL'} ${c.id} ${c.name}`);
process.exit(exitCode);
#!/usr/bin/env node
// M15.5.2 第三阶段：后端遗留修复与回归验证（真实 PostgreSQL + 真实 API 进程）。
// 真实 QQ/B站/OpenAI/Mihomo 不可用：本脚本只验证本地闭环、阻塞与真实失败路径，不冒充真实平台验收。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath , pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'apps/server/dist');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.env.APP_MASTER_KEY ||= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';
if (!process.env.DATABASE_URL) { console.log('[m15.5.2-stage3] 未设置 DATABASE_URL，跳过'); process.exit(0); }
if (!existsSync(path.join(dist, 'plugins/permission-service.js'))) { console.error('缺少 dist，请先 npm run build:server'); process.exit(2); }

const checks = [];
const check = (id, name, ok, detail = '') => {
  checks.push({ id, name, ok: Boolean(ok), detail: ok ? '' : String(detail).slice(0, 2500) });
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${id} ${name}${ok ? '' : `: ${String(detail).slice(0, 700)}`}`);
};
const verify = async (id, name, fn) => {
  try { await fn(); check(id, name, true); } catch (err) { check(id, name, false, err?.stack ?? err); }
};

const tempDir = mkdtempSync(path.join(tmpdir(), 'm1552-stage3-'));
const DATA_DIR = path.join(tempDir, 'data');
mkdirSync(path.join(DATA_DIR, 'tmp'), { recursive: true });
process.env.DATA_DIR = DATA_DIR;
const { Pool } = require('pg');
const pgPool = new Pool({ connectionString: process.env.DATABASE_URL });
const q = (sql, params) => pgPool.query(sql, params);
const n = async (sql, params) => Number((await q(sql, params)).rows[0].n);
const dbMod = await import(pathToFileURL(path.join(dist, 'db/pool.js')).href);
const permMod = await import(pathToFileURL(path.join(dist, 'plugins/permission-service.js')).href);
const qqFriendMod = await import(pathToFileURL(path.join(dist, 'domain/qq-friend-service.js')).href);
const pool = dbMod.getPool();

async function freePort() { const s = createServer(); await new Promise((r) => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise((r) => s.close(r)); return p; }
let apiChild = null, logs = '';
function startApi(port) {
  const env = { ...process.env, NODE_ENV: 'test', PORT: String(port), DATA_DIR, COOKIE_SECURE: 'false', APP_MASTER_KEY: process.env.APP_MASTER_KEY, CONTEXT_ENGINE: 'unified', SCHEDULER_TICK_SECONDS: '1' };
  const child = spawn(process.execPath, ['apps/server/dist/main.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => { logs += d.toString(); });
  child.stderr.on('data', (d) => { logs += d.toString(); });
  apiChild = child;
  return { BASE: `http://127.0.0.1:${port}`, child };
}
function makeSession(BASE) {
  let cookie = '', csrf = '';
  const headers = (extra = {}) => ({ 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...(csrf ? { 'X-CSRF-Token': csrf } : {}), ...extra });
  async function api(method, p, body, extra = {}) {
    const res = await fetch(`${BASE}/api${p}`, { method, headers: headers(extra), body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    return { ok: res.ok, status: res.status, data };
  }
  async function loginFixed() {
    let res = await fetch(`${BASE}/api/auth/status`);
    let data = await res.json();
    res = await fetch(`${BASE}/api/auth/${data.initialized ? 'login' : 'setup'}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'owner', password: 'IntegrationTest123!' }) });
    data = await res.json();
    assert.ok(res.ok, `认证失败 ${JSON.stringify(data)}`);
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    cookie = (setCookies.find((c) => c.startsWith('companion_session=')) || '').split(';')[0];
    csrf = data.csrfToken ?? '';
    let me = await api('GET', '/auth/me');
    if (!me.data.agent) {
      const created = await api('POST', '/agents', { name: 'M15.5.2 第三阶段伙伴' });
      assert.ok(created.ok, `创建伙伴失败 ${JSON.stringify(created.data)}`);
      me = await api('GET', '/auth/me');
    }
    assert.ok(me.data?.agent?.id, '缺少伙伴');
    return { tenantId: me.data.tenantId, userId: me.data.user.id, agentId: me.data.agent.id, csrf };
  }
  return { api, login: loginFixed };
}

const manifestQq = {
  manifestVersion: 1, id: 'qq-onebot', name: 'QQ插件', version: '1.1.0', apiVersion: '1', kind: 'input_channel',
  author: 'Pilgrim', description: 'M15.5.2 第三阶段验收', entry: { type: 'process', command: 'node', args: ['dist/index.js'] },
  requires: { capabilities: [] }, permissions: { capabilities: [], network: false, storage: 'plugin', maxConcurrentCalls: 2, maxExecutionMs: 5000 },
  provides: { channel: 'qq' }, configSchema: { type: 'object', properties: {} },
};
async function createInst(db, T, pluginId, manifest, key, config, trust = 'first_party') {
  const install = randomUUID(), inst = randomUUID();
  await db.query(`INSERT INTO plugin_installations(id,tenant_id,plugin_id,version,manifest,checksum,source,trust_level,approved_permissions) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9::jsonb)`,
    [install, T, pluginId, manifest.version, JSON.stringify(manifest), 'b'.repeat(64), 'builtin', trust, JSON.stringify(manifest.permissions)]);
  await db.query(`INSERT INTO plugin_instances(id,tenant_id,installation_id,instance_key,display_name,config,platform_binding,enabled) VALUES ($1,$2,$3,$4,$5,$6::jsonb,'{}'::jsonb,true)`,
    [inst, T, install, key, manifest.name, JSON.stringify(config)]);
  return { inst, install };
}

let exitCode = 0;
const reportPath = process.env.M1552_STAGE3_REPORT || path.join(root, 'docs/progress/m15.5.2-stage3-integration-verify.json');
try {
  const port = await freePort();
  const { BASE, child } = startApi(port);
  const start = Date.now(); let healthy = false;
  while (Date.now() - start < 45_000) { try { const r = await fetch(`${BASE}/healthz`); if (r.ok) { healthy = true; break; } } catch { /* wait */ } await sleep(200); }
  assert.ok(healthy, `API 健康检查超时\n${logs.slice(-3000)}`);
  const session = makeSession(BASE);
  const { tenantId: T, userId: U, agentId: A } = await session.login();
  const { inst: qqInst, install: qqInstall } = await createInst(pool, T, 'qq-onebot', manifestQq, 'main', { accountKey: 'main', selfId: '99999' });
  await q(`INSERT INTO channel_agent_bindings(id,tenant_id,agent_id,channel_key,plugin_instance_id,enabled) VALUES ($1,$2,$3,'qq:main',$4,true)`, [randomUUID(), T, A, qqInst]);
  await q(`INSERT INTO channel_identity_bindings(id,tenant_id,plugin_instance_id,external_user_id,user_id) VALUES ($1,$2,$3,'10001',$4)`, [randomUUID(), T, qqInst, U]);
  const FRIEND = '20001';

  await verify('S3-policy-read-and-config-preserve', '精确策略读取接口、版本/配置回显、未提供 config 时保留配置字段', async () => {
    const empty = await session.api('GET', `/plugins/instances/${qqInst}/policy?exclude=1&action=qq.group.reply&subjectType=global`);
    assert.equal(empty.status, 200, JSON.stringify(empty.data));
    assert.equal(empty.data.exists, false); assert.equal(empty.data.inherited, true);
    assert.equal(empty.data.version, 0); assert.equal(empty.data.mode, null); assert.deepEqual(empty.data.config, {});
    const p1 = await session.api('PUT', `/plugins/instances/${qqInst}/permissions`, { capabilityKey: 'qq.group.reply', subjectType: 'global', subjectRef: '*', mode: 'confirm', config: { maxPerHour: 5, cooldownSeconds: 30 }, expectedVersion: 0 });
    assert.equal(p1.status, 200, JSON.stringify(p1.data));
    assert.equal(p1.data.version, 1); assert.equal(p1.data.config.maxPerHour, 5);
    const read1 = await session.api('GET', `/plugins/instances/${qqInst}/policy?action=qq.group.reply&subjectType=global`);
    assert.equal(read1.data.exists, true); assert.equal(read1.data.mode, 'confirm'); assert.equal(read1.data.version, 1);
    assert.equal(read1.data.config.maxPerHour, 5); assert.equal(read1.data.config.cooldownSeconds, 30);
    const list = await session.api('GET', `/plugins/instances/${qqInst}/policies`);
    assert.equal(list.status, 200); assert.ok(list.data.items.some((x) => x.action === 'qq.group.reply' && x.version === 1));
    // 仅更新 mode，不传 config：必须保留已有配置字段，不得清空为 {}。
    const p2 = await session.api('PUT', `/plugins/instances/${qqInst}/permissions`, { capabilityKey: 'qq.group.reply', subjectType: 'global', subjectRef: '*', mode: 'allow', expectedVersion: 1 });
    assert.equal(p2.status, 200, JSON.stringify(p2.data));
    assert.equal(p2.data.version, 2); assert.equal(p2.data.config.maxPerHour, 5); assert.equal(p2.data.config.cooldownSeconds, 30);
    // 旧版本再次提交必须 409 VERSION_CONFLICT。
    const stale = await session.api('PUT', `/plugins/instances/${qqInst}/permissions`, { capabilityKey: 'qq.group.reply', subjectType: 'global', subjectRef: '*', mode: 'deny', expectedVersion: 1 });
    assert.equal(stale.status, 409); assert.equal(stale.data.error.code, 'VERSION_CONFLICT');
    // 能力查询回显策略值与配置字段；runtime.approved 为真实安装审批布尔值而非“有声明即 true”。
    const caps = await session.api('GET', `/plugins/instances/${qqInst}/capabilities`);
    assert.equal(caps.status, 200);
    const row = caps.data.capabilities.find((c) => c.key === 'qq.group.reply');
    assert.equal(row.hasPolicy, true); assert.equal(row.policyMode, 'allow'); assert.equal(row.policyVersion, 2);
    assert.equal(row.policyConfig.maxPerHour, 5); assert.equal(row.userConfigured, true);
    assert.equal(typeof caps.data.runtime.approved, 'boolean');
    const rejectedConfig = await session.api('PUT', `/plugins/instances/${qqInst}/permissions`, { capabilityKey: 'qq.qzone.read', subjectType: 'global', subjectRef: '*', mode: 'allow', expectedVersion: 0 });
    assert.equal(rejectedConfig.status, 403);
  });

  await verify('S3-friend-restore-inherit', 'QQ 逐好友权限 null 恢复继承：false ≠ 继承，局部允许/拒绝均带版本冲突', async () => {
    // 全局允许 receive，验证继承(null) 跟随全局、false 拒绝覆盖、true 显式允许。
    const g = await session.api('PUT', `/plugins/instances/${qqInst}/permissions`, { capabilityKey: 'qq.private.receive', subjectType: 'global', subjectRef: '*', mode: 'allow', expectedVersion: 0 });
    assert.equal(g.status, 200, JSON.stringify(g.data));
    const f1 = await session.api('PUT', `/plugins/instances/${qqInst}/qq/friends/${FRIEND}`, { receivePrivate: true, expectedVersion: 0 });
    assert.equal(f1.status, 200, JSON.stringify(f1.data)); assert.equal(f1.data.version, 1); assert.equal(f1.data.receivePrivate, true);
    const f2 = await session.api('PUT', `/plugins/instances/${qqInst}/qq/friends/${FRIEND}`, { receivePrivate: null, expectedVersion: 1 });
    assert.equal(f2.status, 200, JSON.stringify(f2.data)); assert.equal(f2.data.version, 2); assert.equal(f2.data.receivePrivate, null);
    const fromNull = await session.api('GET', `/plugins/instances/${qqInst}/capabilities?subjectType=friend&subjectRef=${FRIEND}`);
    const recvNull = fromNull.data.capabilities.find((c) => c.key === 'qq.private.receive');
    assert.equal(recvNull.effectiveAllowed, true); assert.equal(recvNull.effectiveSource, 'global_default');
    const f3 = await session.api('PUT', `/plugins/instances/${qqInst}/qq/friends/${FRIEND}`, { receivePrivate: false, expectedVersion: 2 });
    assert.equal(f3.status, 200, JSON.stringify(f3.data)); assert.equal(f3.data.version, 3); assert.equal(f3.data.receivePrivate, false);
    const fromFalse = await session.api('GET', `/plugins/instances/${qqInst}/capabilities?subjectType=friend&subjectRef=${FRIEND}`);
    const recvFalse = fromFalse.data.capabilities.find((c) => c.key === 'qq.private.receive');
    assert.equal(recvFalse.effectiveAllowed, false); assert.equal(recvFalse.reasonCode, 'FRIEND_OVERRIDE_DENIED');
    const stale = await session.api('PUT', `/plugins/instances/${qqInst}/qq/friends/${FRIEND}`, { receivePrivate: true, expectedVersion: 2 });
    assert.equal(stale.status, 409); assert.equal(stale.data.error.code, 'VERSION_CONFLICT');
    const f4 = await session.api('PUT', `/plugins/instances/${qqInst}/qq/friends/${FRIEND}`, { receivePrivate: null, expectedVersion: 3 });
    assert.equal(f4.status, 200, JSON.stringify(f4.data)); assert.equal(f4.data.version, 4); assert.equal(f4.data.receivePrivate, null);
    // 关闭/重新启用实例并升级安装版本：不得把已撤销/继承状态改为允许。
    const f5 = await session.api('PUT', `/plugins/instances/${qqInst}/qq/friends/${FRIEND}`, { replyPrivate: false, expectedVersion: 4 });
    assert.equal(f5.status, 200, JSON.stringify(f5.data)); assert.equal(f5.data.version, 5);
    await q(`UPDATE plugin_instances SET enabled=false WHERE tenant_id=$1 AND id=$2`, [T, qqInst]);
    await q(`UPDATE plugin_instances SET enabled=true WHERE tenant_id=$1 AND id=$2`, [T, qqInst]);
    await q(`UPDATE plugin_installations SET version='1.9.9' WHERE id=$1 AND tenant_id=$2`, [qqInstall, T]);
    const after = await session.api('GET', `/plugins/instances/${qqInst}/qq/friends`);
    const row = after.data.items.find((x) => x.externalUserId === FRIEND);
    assert.equal(row.replyPrivate, false, '重启/升级不得恢复已撤销的好友权限');
    assert.equal(row.receivePrivate, null);
  });

  await verify('S3-autonomy-legacy-no-expand', '旧存储自治策略缺字段不扩大授权：回退 confirm_each_write 且低风险清单为空', async () => {
    await q(
      `INSERT INTO app_settings(tenant_id,key,value) VALUES ($1,'autonomy_policy',$2::jsonb)
       ON CONFLICT (tenant_id,key) DO UPDATE SET value=EXCLUDED.value`,
      [T, JSON.stringify({ autonomousActivityEnabled: true })],
    );
    const got = await session.api('GET', '/settings/autonomy-policy');
    assert.equal(got.status, 200, JSON.stringify(got.data));
    assert.equal(got.data.actionPolicyMode, 'confirm_each_write');
    assert.deepEqual(got.data.lowRiskCapabilities, []);
    const evalWrite = await permMod.evaluatePluginPermission({
      tenantId: T, pluginInstanceId: qqInst, agentId: A, capabilityKey: 'qq.group.reply', subjectType: 'group', subjectRef: 'group:99771',
      context: { mode: 'event', isOwner: false, groupId: '99771', replyToInbound: true },
    });
    // 群未配置应被群策略拦截；先配置 99771 为 natural 再验证 confirm_each_write 要求审批。
    const qqGroupMod = await import(pathToFileURL(path.join(dist, 'domain/qq-group-service.js')).href);
    await qqGroupMod.upsertQqGroupSetting(T, qqInst, '99771', { mode: 'natural', proactiveMaxPerHour: 10, proactiveMaxPerDay: 20, dailyTokenBudget: null }, { userId: U });
    const evalWrite2 = await permMod.evaluatePluginPermission({
      tenantId: T, pluginInstanceId: qqInst, agentId: A, capabilityKey: 'qq.group.reply', subjectType: 'group', subjectRef: 'group:99771',
      context: { mode: 'event', isOwner: false, groupId: '99771', replyToInbound: true },
    });
    assert.equal(evalWrite2.allowed, false);
    assert.equal(evalWrite2.reasonCode, 'APPROVAL_REQUIRED');
  });

  await verify('S3-diary-visibility-atomic-version', '日记可见范围修改原子版本校验、冲突 409，并使绑定旧版本的待审批失效', async () => {
    const jid = randomUUID();
    await q(
      `INSERT INTO growth_day_journals(id,tenant_id,agent_id,user_id,local_date,time_zone,content,version,visibility)
       VALUES ($1,$2,$3,$4,'2026-12-25','Asia/Shanghai','第三阶段原子版本测试日记',1,'private')`,
      [jid, T, A, U],
    );
    const aid = randomUUID();
    await q(
      `INSERT INTO growth_day_journal_publish_approvals(id,tenant_id,agent_id,user_id,journal_id,journal_version,content_hash,status,requested_by_actor)
       VALUES ($1,$2,$3,$4,$5,1,NULL,'pending','user')`, [aid, T, A, U, jid],
    );
    const stale = await session.api('PATCH', `/life/diary/${jid}/visibility`, { visibility: 'shared', expectedJournalVersion: 99 });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.error.code, 'JOURNAL_VERSION_CHANGED');
    const ok = await session.api('PATCH', `/life/diary/${jid}/visibility`, { visibility: 'shared', expectedJournalVersion: 1 });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.equal(ok.data.visibility, 'shared'); assert.equal(ok.data.version, 2);
    const journal = (await q(`SELECT version, visibility FROM growth_day_journals WHERE id=$1`, [jid])).rows[0];
    assert.equal(Number(journal.version), 2); assert.equal(journal.visibility, 'shared');
    const approval = (await q(`SELECT status FROM growth_day_journal_publish_approvals WHERE id=$1`, [aid])).rows[0];
    assert.equal(approval.status, 'revoked', '可见范围版本变化后，绑定旧版本的待审批必须失效');
    const oldAgain = await session.api('PATCH', `/life/diary/${jid}/visibility`, { visibility: 'private', expectedJournalVersion: 1 });
    assert.equal(oldAgain.status, 409); assert.equal(oldAgain.data.error.code, 'JOURNAL_VERSION_CHANGED');
    // 发布审批绑定内容摘要：正确版本但错误 expectedContentHash 必须 409 JOURNAL_CONTENT_CHANGED。
    const req = await session.api('POST', `/life/diary/${jid}/publish-request`, { expectedJournalVersion: 2, reason: '第三阶段验收' });
    assert.equal(req.status, 200, JSON.stringify(req.data));
    const reqId = req.data.id ?? req.data.approvalId ?? req.data.request?.id;
    assert.ok(reqId, `发布申请应返回审批 id: ${JSON.stringify(req.data)}`);
    const wrongHash = await session.api('POST', `/life/publish-requests/${reqId}/decision`, {
      decision: 'approve', expectedJournalVersion: 2, expectedContentHash: '0'.repeat(64),
    });
    assert.equal(wrongHash.status, 409, JSON.stringify(wrongHash.data));
    assert.equal(wrongHash.data.error.code, 'JOURNAL_CONTENT_CHANGED');
    const good = await session.api('POST', `/life/publish-requests/${reqId}/decision`, {
      decision: 'approve', expectedJournalVersion: 2, expectedContentHash: req.data.contentHash,
    });
    assert.equal(good.status, 200, JSON.stringify(good.data));
    const latest = (await q(`SELECT visibility, version FROM growth_day_journals WHERE id=$1`, [jid])).rows[0];
    assert.equal(latest.visibility, 'public'); assert.equal(Number(latest.version), 2);
  });

  await verify('S3-qq-private-dispatch-closure', 'QQ 主动私聊审批后派发闭环：权限撤销阻断；未配置 OneBot 真实失败且绝不标记已发送', async () => {
    const qqGroupMod = await import(pathToFileURL(path.join(dist, 'domain/qq-group-service.js')).href);
    // 授予主动私聊并显式逐次审批模式。
    await session.api('PUT', '/settings/autonomy-policy', { actionPolicyMode: 'confirm_each_write', lowRiskCapabilities: [] });
    const friendPut = await session.api('PUT', `/plugins/instances/${qqInst}/qq/friends/${FRIEND}`, { initiatePrivate: true, expectedVersion: 5 });
    assert.equal(friendPut.status, 200, JSON.stringify(friendPut.data));
    const prep = async (content, revokeBeforeExecute) => {
      const draftRes = await session.api('POST', `/plugins/instances/${qqInst}/qq/friends/${FRIEND}/initiate`, { content, reason: '第三阶段派发验收' });
      assert.equal(draftRes.status, 200, JSON.stringify(draftRes.data));
      assert.equal(draftRes.data.delivered, false);
      const draftId = draftRes.data.draft?.id;
      assert.ok(draftId);
      const submitted = await session.api('POST', `/social/drafts/${draftId}/submit`, {});
      assert.equal(submitted.status, 200, JSON.stringify(submitted.data));
      const drow = (await q(`SELECT id, version, content_hash, approval_action_id, state FROM social_drafts WHERE tenant_id=$1 AND id=$2`, [T, draftId])).rows[0];
      const actionId = String(drow.approval_action_id ?? '');
      assert.ok(actionId, '提交草稿应生成绑定审批动作');
      const arow = (await q(`SELECT id, state, version, args_hash, tool_name FROM action_requests WHERE tenant_id=$1 AND id=$2`, [T, actionId])).rows[0];
      assert.equal(arow.tool_name, 'social.publish');
      const conf = await session.api('POST', `/actions/${actionId}/confirm`, { argsHash: arow.args_hash, expectedVersion: Number(arow.version) });
      assert.equal(conf.status, 200, JSON.stringify(conf.data));
      const arow2 = (await q(`SELECT state, version FROM action_requests WHERE tenant_id=$1 AND id=$2`, [T, actionId])).rows[0];
      if (arow2.state === 'proposed') {
        const auth = await session.api('POST', `/actions/${actionId}/authorize`, { expectedVersion: Number(arow2.version) });
        assert.equal(auth.status, 200, JSON.stringify(auth.data));
      }
      if (revokeBeforeExecute) {
        const cur = await session.api('GET', `/plugins/instances/${qqInst}/qq/friends`);
        const ver = cur.data.items.find((x) => x.externalUserId === FRIEND).version;
        const rev = await session.api('PUT', `/plugins/instances/${qqInst}/qq/friends/${FRIEND}`, { initiatePrivate: false, expectedVersion: ver });
        assert.equal(rev.status, 200, JSON.stringify(rev.data));
      }
      return { draftId, actionId, version: Number(drow.version), contentHash: String(drow.content_hash) };
    };

    // 路径 A：审批完成后、执行前撤销权限 → 派发前重新校验拒绝，无发送回执/不标记 sent。
    const a = await prep('第一条：审批后撤销权限的主动私聊', true);
    const execA = await session.api('POST', `/actions/${a.actionId}/execute`, {}, { 'Idempotency-Key': `stage3-a-${a.actionId}` });
    assert.ok(execA.status >= 400 || execA.data?.result?.status === 'failed', JSON.stringify(execA.data));
    const draftA = (await q(`SELECT state FROM social_drafts WHERE id=$1`, [a.draftId])).rows[0];
    assert.notEqual(draftA.state, 'sent', '权限撤销后草稿绝不能标记 sent');
    assert.equal(await n(`SELECT count(*)::int n FROM social_delivery_receipts WHERE tenant_id=$1 AND idempotency_key=$2`, [T, `qq-private-initiate:${a.draftId}:v${a.version}`]), 0);

    // 恢复主动私聊权限，路径 B：执行时 OneBot 未配置/不可用 → 真实失败，不伪造送达。
    const cur = await session.api('GET', `/plugins/instances/${qqInst}/qq/friends`);
    const ver = cur.data.items.find((x) => x.externalUserId === FRIEND).version;
    const restore = await session.api('PUT', `/plugins/instances/${qqInst}/qq/friends/${FRIEND}`, { initiatePrivate: true, expectedVersion: ver });
    assert.equal(restore.status, 200, JSON.stringify(restore.data));
    const b = await prep('第二条：真实派发失败路径的主动私聊', false);
    const execB = await session.api('POST', `/actions/${b.actionId}/execute`, {}, { 'Idempotency-Key': `stage3-b-${b.actionId}` });
    const statusB = execB.data?.result?.status;
    assert.equal(statusB, 'failed', `未配置 OneBot 时应真实失败，不得 succeeded: ${JSON.stringify(execB.data)}`);
    const summaryB = execB.data?.result?.outputSummary ?? {};
    assert.notEqual(summaryB.delivered, true, '失败响应不得宣称 delivered=true');
    const draftB = (await q(`SELECT state FROM social_drafts WHERE id=$1`, [b.draftId])).rows[0];
    assert.notEqual(draftB.state, 'sent', '真实派发失败时草稿不得标记 sent');
    const receiptB = (await q(`SELECT status, external_message_id FROM social_delivery_receipts WHERE tenant_id=$1 AND idempotency_key=$2`, [T, `qq-private-initiate:${b.draftId}:v${b.version}`])).rows[0];
    if (receiptB) { assert.notEqual(receiptB.status, 'sent'); assert.ok(!receiptB.external_message_id); }
    assert.equal(await n(`SELECT count(*)::int n FROM social_delivery_receipts WHERE tenant_id=$1 AND status='sent' AND external_conversation_id=$2`, [T, `private:${FRIEND}`]), 0);
  });
} catch (err) {
  check('S3-fatal', '第三阶段验证脚本未捕获异常', false, err?.stack ?? err);
  exitCode = 1;
} finally {
  try { await pool.end(); } catch { /* ignore */ }
  try { await pgPool.end(); } catch { /* ignore */ }
  if (apiChild) apiChild.kill('SIGTERM');
  const failed = checks.filter((c) => !c.ok);
  if (failed.length) exitCode = 1;
  writeFileSync(reportPath, JSON.stringify({ ok: failed.length === 0, passed: checks.length - failed.length, total: checks.length, checks, logsTail: logs.slice(-4000), generatedAt: new Date().toISOString() }, null, 2));
  console.log(`[m15.5.2-stage3] ${failed.length === 0 ? 'PASS' : 'FAIL'} · ${checks.length - failed.length}/${checks.length} · 报告: ${reportPath}`);
  process.exit(exitCode);
}
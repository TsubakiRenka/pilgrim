#!/usr/bin/env node
// M15.4.1 服务层验证：幂等默认实例、QQ OneBot 已认证只读目录/连接测试、真实 PG。
// 使用本地 HTTP 假 OneBot 网关验证协议与错误分支；不冒充真实 QQ 平台端到端。
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (!process.env.DATABASE_URL) { console.error('DATABASE_URL 未配置'); process.exit(2); }
process.env.APP_MASTER_KEY ||= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';
const dist = path.join(root, 'apps/server/dist');
if (!existsSync(path.join(dist, 'domain/qq-onebot-directory.js'))) { console.error('缺少 dist，请先 npm run build:server'); process.exit(2); }

const dbMod = await import(path.join(dist, 'db/pool.js'));
const manager = await import(path.join(dist, 'plugins/manager.js'));
const connMod = await import(path.join(dist, 'connections/connection-service.js'));
const dirMod = await import(path.join(dist, 'domain/qq-onebot-directory.js'));
const qqMod = await import(path.join(dist, 'domain/qq-group-service.js'));
const pool = dbMod.getPool();
const q = (sql, params) => pool.query(sql, params);

const T = randomUUID(), U = randomUUID(), A = randomUUID();
await q(`INSERT INTO tenants(id,name) VALUES ($1,'M15.4.1 服务验证')`, [T]);
await q(`INSERT INTO users(id,tenant_id,username,password_hash,role) VALUES ($1,$2,$3,'x','owner')`, [U, T, `m1541_${U.slice(0, 8)}`]);
await q(`INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'M15.4.1 伙伴')`, [A, T]);

const checks = [];
const check = (name, ok, detail = '') => {
  checks.push({ name, ok: Boolean(ok), detail: ok ? '' : String(detail) });
  if (!ok) console.error(`[FAIL] ${name}: ${detail}`);
  else console.log(`[PASS] ${name}`);
};

// 本地 OneBot HTTP 网关（验证 Bearer 鉴权与真实协议解析；仅测试用）
let expectedToken = 'onebot-test-token';
let mode = 'ok';
const seenAuth = [];
const gateway = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const auth = String(req.headers.authorization ?? '');
    seenAuth.push({ url: req.url, auth, body: Buffer.concat(chunks).toString('utf8') });
    if (mode === 'unauthorized' || auth !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'failed', retcode: 1403, message: 'bad token' }));
      return;
    }
    if (mode === 'server_error') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"status":"failed"}');
      return;
    }
    if (mode === 'retcode_error') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'failed', retcode: 100, data: null }));
      return;
    }
    const send = (data) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', retcode: 0, data }));
    };
    if (req.url === '/get_login_info') return send({ user_id: 10086, nickname: 'PilgrimBot' });
    if (req.url === '/get_friend_list') return send([
      { user_id: 20002, nickname: '好友乙', remark: 'Beta' },
      { user_id: 20001, nickname: '主人', remark: 'Alpha' },
    ]);
    if (req.url === '/get_group_list') return send([
      { group_id: 70002, group_name: '星空群', member_count: 88, max_member_count: 200 },
      { group_id: 70001, group_name: '摄影群', member_count: 12, max_member_count: 500 },
    ]);
    send(null);
  });
});
await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
const port = gateway.address().port;
const baseUrl = `http://127.0.0.1:${port}`;

try {
  // 1. ensureDefaultInstance 幂等创建与多账号保护
  const manifest = {
    manifestVersion: 1, id: 'm1541-fixture', name: 'M15.4.1 夹具插件', version: '1.0.0', apiVersion: '1', kind: 'tool',
    author: 'Test', description: 'fixture', entry: { type: 'process', command: 'node', args: ['dist/index.js'] },
    requires: { capabilities: [] }, permissions: { capabilities: [], network: false, storage: 'plugin', maxConcurrentCalls: 2, maxExecutionMs: 5000 },
    provides: { actions: ['ping'] }, configSchema: { type: 'object', properties: { greeting: { type: 'string', default: 'hello' }, internalMemo: { type: 'string', writeOnly: true, default: 'must-not-copy' } } },
  };
  const install = randomUUID();
  await q(
    `INSERT INTO plugin_installations(id,tenant_id,plugin_id,version,manifest,checksum,source,trust_level,approved_permissions)
     VALUES ($1,$2,'m1541-fixture','1.0.0',$3::jsonb,$4,'builtin','first_party',$5::jsonb)`,
    [install, T, JSON.stringify(manifest), createHash('sha256').update('m1541-fixture').digest('hex'), JSON.stringify(manifest.permissions)],
  );
  const first = await manager.ensureDefaultInstance(T, install, { userId: U });
  const second = await manager.ensureDefaultInstance(T, install, { userId: U });
  check('ensureDefaultInstance 首次创建默认实例且不复制 writeOnly 默认值', first.created === true && first.instance.config.greeting === 'hello' && first.instance.config.internalMemo === undefined, JSON.stringify(first));
  check('ensureDefaultInstance 再次调用幂等复用同一实例', second.created === false && second.instance.id === first.instance.id, JSON.stringify(second));
  await q(
    `INSERT INTO plugin_instances(id,tenant_id,installation_id,instance_key,display_name,config,platform_binding,enabled)
     VALUES ($1,$2,$3,'second-account','第二账号','{}'::jsonb,'{}'::jsonb,false)`,
    [randomUUID(), T, install],
  );
  await assert.rejects(() => manager.ensureDefaultInstance(T, install, { userId: U }), (e) => e?.code === 'PLUGIN_ALREADY_EXISTS');
  check('ensureDefaultInstance 多账号时拒绝默认串用并明确要求选择', true);

  // 2. QQ OneBot 连接 + 目录接口
  const qqManifestPath = path.join(root, 'plugins/first-party/qq-onebot/plugin.json');
  const { readFile } = await import('node:fs/promises');
  const qqManifest = JSON.parse(await readFile(qqManifestPath, 'utf8'));
  const qqInstall = randomUUID(), qqInst = randomUUID();
  await q(
    `INSERT INTO plugin_installations(id,tenant_id,plugin_id,version,manifest,checksum,source,trust_level,approved_permissions)
     VALUES ($1,$2,'qq-onebot','1.1.0',$3::jsonb,$4,'builtin','first_party',$5::jsonb)`,
    [qqInstall, T, JSON.stringify(qqManifest), createHash('sha256').update('qq-onebot').digest('hex'), JSON.stringify(qqManifest.permissions)],
  );
  await q(
    `INSERT INTO plugin_instances(id,tenant_id,installation_id,instance_key,display_name,config,platform_binding,enabled)
     VALUES ($1,$2,$3,'qq-main','QQ插件',$4::jsonb,'{}'::jsonb,true)`,
    [qqInst, T, qqInstall, JSON.stringify({ accountKey: 'main', listenHost: '127.0.0.1', listenPort: 8099, wsPath: '/onebot/v11/ws', selfId: '10086' })],
  );
  const conn = await connMod.createConnection(T, {
    connectionKey: `m1541-qq-${T.slice(0, 8)}`, displayName: 'OneBot 测试网关', kind: 'channel', adapter: 'platform_credential',
    baseUrl, authType: 'bearer', secret: expectedToken, declaredCapabilities: ['channel.qq'], config: { wsUrl: '' },
    dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: true }, enabled: true,
  }, { userId: U });
  await q(`UPDATE plugin_instances SET platform_binding=$1::jsonb WHERE id=$2`, [JSON.stringify({ connectionId: conn.id }), qqInst]);

  const testOk = await dirMod.testQqOneBotConnection(T, qqInst, { userId: U });
  check('OneBot 已认证连接测试读取真实 get_login_info 并校验机器人账号', testOk.ok === true && testOk.bot.userId === '10086' && testOk.selfIdMatches === true, JSON.stringify(testOk));
  check('OneBot 请求携带 Bearer 令牌且不向结果泄漏令牌', seenAuth.some((r) => r.auth === `Bearer ${expectedToken}`) && !JSON.stringify(testOk).includes(expectedToken));

  const friends = await dirMod.listQqOneBotFriends(T, qqInst);
  check('OneBot get_friend_list 返回清洗排序后的真实列表', friends.ok && friends.items.length === 2 && friends.items[0].userId === '20001' && friends.items[1].userId === '20002', JSON.stringify(friends));

  const groups = await dirMod.listQqOneBotGroups(T, qqInst);
  check('OneBot get_group_list 返回真实群名与人数',
    groups.ok && groups.items.length === 2 &&
      groups.items.some((g) => g.groupId === '70001' && g.groupName === '摄影群' && g.memberCount === 12) &&
      groups.items.some((g) => g.groupId === '70002' && g.groupName === '星空群' && g.memberCount === 88),
    JSON.stringify(groups));

  mode = 'unauthorized';
  const badAuth = await dirMod.testQqOneBotConnection(T, qqInst, { userId: U });
  check('OneBot 401 映射为 auth_failed，不伪造成功', badAuth.ok === false && badAuth.status === 'auth_failed' && badAuth.errorCode === 'ONEBOT_AUTH_FAILED', JSON.stringify(badAuth));
  mode = 'ok';
  await q(`UPDATE plugin_instances SET config = config || '{"selfId":"99999"}'::jsonb WHERE id=$1`, [qqInst]);
  const mismatch = await dirMod.testQqOneBotConnection(T, qqInst, { userId: U });
  check('OneBot 返回机器人 QQ 与配置不一致时明确告警', mismatch.ok === true && mismatch.selfIdMatches === false && mismatch.configuredSelfId === '99999', JSON.stringify(mismatch));
  await q(`UPDATE plugin_instances SET config = config || '{"selfId":"10086"}'::jsonb WHERE id=$1`, [qqInst]);

  mode = 'server_error';
  const serverErr = await dirMod.listQqOneBotGroups(T, qqInst);
  check('OneBot 5xx 映射为 unreachable 且列表为空', serverErr.ok === false && serverErr.status === 'unreachable' && serverErr.items.length === 0, JSON.stringify(serverErr));
  mode = 'retcode_error';
  const retErr = await dirMod.listQqOneBotFriends(T, qqInst);
  check('OneBot retcode 非 0 映射为 failed 且不返回伪造列表', retErr.ok === false && retErr.status === 'failed' && retErr.items.length === 0, JSON.stringify(retErr));
  mode = 'ok';

  // 状态中的连接指引与主人/伙伴真实绑定
  await q(`INSERT INTO channel_agent_bindings(id,tenant_id,agent_id,channel_key,plugin_instance_id,enabled) VALUES ($1,$2,$3,'qq:main',$4,true)`, [randomUUID(), T, A, qqInst]);
  await q(`INSERT INTO channel_identity_bindings(id,tenant_id,plugin_instance_id,external_user_id,user_id) VALUES ($1,$2,$3,'20001',$4)`, [randomUUID(), T, qqInst, U]);
  const status = await qqMod.getQqInstanceStatus(T, qqInst);
  check('QQ status 提供实际反向 WS 候选地址、TLS 说明与令牌已配置状态',
    status.connection.candidates.some((c) => c.url === 'ws://127.0.0.1:8099/onebot/v11/ws') &&
      status.connection.tls.direct === 'none' && status.connection.tokenConfigured === true && status.connection.httpConfigured === true,
    JSON.stringify(status.connection));
  check('QQ status 汇总已绑定主人与伙伴，且保留真实未验证边界',
    status.account.owners.some((o) => o.externalUserId === '20001') && status.account.companions.some((c) => c.agentId === A) &&
      status.account.state === 'source_connected_only_after_receipt', JSON.stringify(status.account));

  // 未配置连接时给出明确 not_configured，而不是假装目录为空成功
  const emptyInst = randomUUID();
  await q(
    `INSERT INTO plugin_instances(id,tenant_id,installation_id,instance_key,display_name,config,platform_binding,enabled)
     VALUES ($1,$2,$3,'qq-empty','未连接QQ','{}'::jsonb,'{}'::jsonb,false)`,
    [emptyInst, T, qqInstall],
  );
  const noConn = await dirMod.listQqOneBotFriends(T, emptyInst);
  check('未绑定 OneBot 连接时明确返回 not_configured', noConn.ok === false && noConn.status === 'not_configured' && noConn.errorCode === 'ONEBOT_CONNECTION_NOT_CONFIGURED', JSON.stringify(noConn));
} finally {
  gateway.close();
  await pool.end().catch(() => undefined);
}

const failed = checks.filter((c) => !c.ok);
const report = {
  generatedAt: new Date().toISOString(),
  head: process.env.GIT_HEAD || null,
  scopeNote: '真实 PostgreSQL 16 + 本地受控 OneBot HTTP 网关；验证鉴权、目录、错误映射、幂等默认实例。不代表真实 QQ/OneBot 网关、真实 QQ 账号或真实 B站账号端到端。',
  total: checks.length, passed: checks.length - failed.length, failed: failed.length, checks,
};
const reportPath = process.env.M1541_REPORT_PATH || path.join(root, 'docs/progress/m15.4.1-plugin-service-verify.json');
writeFileSync(reportPath, JSON.stringify(report, null, 2));
console.log(`[m1541-service] ${report.passed}/${report.total} 通过`);
process.exitCode = failed.length ? 1 : 0;
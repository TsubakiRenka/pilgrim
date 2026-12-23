#!/usr/bin/env node
// M15.4.1 B站本地二维码登录：对真实 B站 passport 接口验证二维码生成/轮询/取消/过期/世代并发保护。
// 不包含真实账号扫码确认；该步骤需要项目负责人使用自己的手机完成。
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (!process.env.DATABASE_URL) { console.error('DATABASE_URL 未配置'); process.exit(2); }
process.env.APP_MASTER_KEY ||= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';
const dist = path.join(root, 'apps/server/dist');
if (!existsSync(path.join(dist, 'domain/bilibili-service.js'))) { console.error('缺少 dist，请先 npm run build:server'); process.exit(2); }
const dbMod = await import(path.join(dist, 'db/pool.js'));
const bili = await import(path.join(dist, 'domain/bilibili-service.js'));
const pool = dbMod.getPool();
const q = (sql, params) => pool.query(sql, params);

const T = randomUUID(), U = randomUUID();
await q(`INSERT INTO tenants(id,name) VALUES ($1,'M15.4.1 B站真实接口验证')`, [T]);
await q(`INSERT INTO users(id,tenant_id,username,password_hash,role) VALUES ($1,$2,$3,'x','owner')`, [U, T, `m1541b_${U.slice(0, 8)}`]);
const manifest = JSON.parse(await readFile(path.join(root, 'plugins/first-party/bilibili/plugin.json'), 'utf8'));
const install = randomUUID(), inst = randomUUID();
await q(
  `INSERT INTO plugin_installations(id,tenant_id,plugin_id,version,manifest,checksum,source,trust_level,approved_permissions)
   VALUES ($1,$2,'bilibili',$3,$4::jsonb,$5,'builtin','first_party',$6::jsonb)`,
  [install, T, manifest.version, JSON.stringify(manifest), createHash('sha256').update('bilibili').digest('hex'), JSON.stringify(manifest.permissions)],
);
await q(
  `INSERT INTO plugin_instances(id,tenant_id,installation_id,instance_key,display_name,config,platform_binding,enabled)
   VALUES ($1,$2,$3,'bili-main','B站插件',$4::jsonb,'{}'::jsonb,true)`,
  [inst, T, install, JSON.stringify({ accountKey: 'main', activityMode: 'manual', allowComment: false, allowLike: false, allowFavorite: false, allowFollow: false })],
);
const actor = { userId: U };
const checks = [];
const check = (name, ok, detail = '') => {
  checks.push({ name, ok: Boolean(ok), detail: ok ? '' : String(detail) });
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${name}${ok ? '' : `: ${detail}`}`);
};
const sessionRow = async () => (await q(`SELECT login_state, qr_key, qr_url, generation, qr_expires_at FROM bilibili_account_sessions WHERE tenant_id=$1 AND plugin_instance_id=$2`, [T, inst])).rows[0];

try {
  const first = await bili.generateBilibiliQr(T, inst, actor);
  const urlOk = typeof first.qrUrl === 'string' && /^https:\/\/([a-z0-9-]+\.)*bilibili\.com\//i.test(first.qrUrl);
  check('真实 B站 passport 接口生成二维码（HTTPS B站域名）', first.status === 'qr_pending' && urlOk && Boolean(first.expiresAt), JSON.stringify(first));
  const status1 = await bili.getBilibiliAccountStatus(T, inst);
  check('登录状态接口在待扫码时返回可恢复的待扫码 URL（仅认证后）', status1.loginState === 'qr_pending' && status1.pendingQrUrl === first.qrUrl && status1.credentialSecretExposed === false, JSON.stringify({ loginState: status1.loginState, pending: Boolean(status1.pendingQrUrl) }));

  const [p1, p2] = await Promise.all([bili.pollBilibiliQr(T, inst, actor), bili.pollBilibiliQr(T, inst, actor)]);
  check('真实 B站轮询待扫码返回 qr_pending 且并发轮询不重复绑定',
    p1.status === 'qr_pending' && p2.status === 'qr_pending' && !p1.errorCode && !p2.errorCode,
    JSON.stringify([p1, p2]));
  const rowAfterPending = await sessionRow();
  check('并发待扫码不改变登录世代且仍保持待扫码', rowAfterPending.login_state === 'qr_pending' && Number(rowAfterPending.generation) === 1, JSON.stringify(rowAfterPending));

  const cancelled = await bili.cancelBilibiliQr(T, inst);
  const statusAfterCancel = await bili.getBilibiliAccountStatus(T, inst);
  check('取消扫码登录清空二维码并递增登录世代', cancelled.status === 'cancelled' && cancelled.generationBumped === true && statusAfterCancel.loginState === 'anonymous', JSON.stringify({ cancelled, state: statusAfterCancel.loginState }));
  const pollAfterCancel = await bili.pollBilibiliQr(T, inst, actor);
  check('取消后轮询返回 idle，不误报已登录', pollAfterCancel.status === 'idle' && pollAfterCancel.errorCode === 'NO_PENDING_QR', JSON.stringify(pollAfterCancel));

  const second = await bili.generateBilibiliQr(T, inst, actor);
  assert.equal(second.status, 'qr_pending');
  const row2 = await sessionRow();
  await q(`UPDATE bilibili_account_sessions SET qr_expires_at = now() - interval '1 second' WHERE tenant_id=$1 AND plugin_instance_id=$2`, [T, inst]);
  const expired = await bili.pollBilibiliQr(T, inst, actor);
  const rowExpired = await sessionRow();
  check('二维码到期后轮询返回 expired 并清理二维码，不触网伪装成功',
    expired.status === 'expired' && expired.errorCode === 'QR_EXPIRED' && rowExpired.login_state === 'expired' && rowExpired.qr_key === null,
    JSON.stringify({ expired, rowExpired }));

  const third = await bili.generateBilibiliQr(T, inst, actor);
  assert.equal(third.status, 'qr_pending');
  const row3 = await sessionRow();
  // 模拟网络请求期间用户取消/切换账号：拦截真实轮询的 HTTPS 响应回调作为确定性屏障，
  // 保证在真实网络响应返回前推进登录世代，避免固定 sleep 受网络快慢影响而变成假阴性/假阳性。
  const https = (await import('node:https')).default;
  const realHttpsRequest = https.request;
  let releasePollResponse;
  const pollResponseGate = new Promise((resolve) => { releasePollResponse = resolve; });
  let markPollRequestStarted;
  const pollRequestStarted = new Promise((resolve) => { markPollRequestStarted = resolve; });
  let intercepted = false;
  https.request = function patchedRequest(options, cb) {
    if (!intercepted && options && typeof options === 'object' && String(options.path || '').includes('/x/passport-login/web/qrcode/poll')) {
      intercepted = true;
      return realHttpsRequest.call(https, options, (res) => {
        markPollRequestStarted();
        pollResponseGate.then(() => cb?.(res));
      });
    }
    return realHttpsRequest.apply(https, arguments);
  };
  let superseded;
  let rowSuperseded;
  try {
    const pollInFlight = bili.pollBilibiliQr(T, inst, actor);
    await Promise.race([
      pollRequestStarted,
      new Promise((_, reject) => setTimeout(() => reject(new Error('等待真实 B站 poll 请求发出超时')), 12_000)),
    ]);
    await q(`UPDATE bilibili_account_sessions SET login_state='anonymous', qr_key=NULL, qr_url=NULL, generation=generation+1 WHERE tenant_id=$1 AND plugin_instance_id=$2`, [T, inst]);
    releasePollResponse();
    superseded = await pollInFlight;
    rowSuperseded = await sessionRow();
  } finally {
    releasePollResponse();
    https.request = realHttpsRequest;
  }
  check('轮询进行中发生取消/切号时按登录世代判定 superseded，不回写登录态',
    superseded?.status === 'superseded' && superseded?.errorCode === 'QR_SUPERSEDED' && rowSuperseded?.login_state === 'anonymous' &&
      Number(rowSuperseded?.generation) === Number(row3.generation) + 1 && rowSuperseded?.qr_key === null,
    JSON.stringify({ superseded, rowSuperseded, row3 }));

  const logout = await bili.logoutBilibili(T, inst, actor);
  const statusLogout = await bili.getBilibiliAccountStatus(T, inst);
  check('退出登录清除本地账号与凭据引用', logout.status === 'revoked' && statusLogout.loginState === 'revoked' && !statusLogout.uid && !statusLogout.credentialBound, JSON.stringify({ logout, statusLogout }));

  const test = await bili.generateBilibiliQr(T, inst, actor);
  check('真实 B站接口复核生成可用（用于人工扫码验证入口）', test.status === 'qr_pending', JSON.stringify(test));
} finally {
  await pool.end().catch(() => undefined);
}

const failed = checks.filter((c) => !c.ok);
const report = {
  generatedAt: new Date().toISOString(),
  head: process.env.GIT_HEAD || null,
  realNetwork: true,
  realAccountScan: false,
  scopeNote: '已对真实 B站 passport 接口执行二维码生成、轮询、取消、过期、世代并发与退出验证；未进行真实账号手机扫码确认，因此真实账号登录态仍标记为未验证/需负责人扫码。',
  total: checks.length, passed: checks.length - failed.length, failed: failed.length, checks,
};
const reportPath = process.env.M1541_BILI_REPORT_PATH || path.join(root, 'docs/progress/m15.4.1-bilibili-real-qr.json');
writeFileSync(reportPath, JSON.stringify(report, null, 2));
console.log(`[m1541-bili-real] ${report.passed}/${report.total} 通过`);
process.exitCode = failed.length ? 1 : 0;
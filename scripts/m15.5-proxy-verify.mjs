#!/usr/bin/env node
/** M15.5 模型连接代理适配器隔离验证（本地 HTTPS 目标 + 本地 HTTP CONNECT / SOCKS5 测试代理；无真实外部网络）。 */
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath , pathToFileURL } from 'node:url';
import { safeFetch } from '../apps/server/dist/lib/safe-http.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let tmp = process.env.M155_PROXY_DIR || '';
if (!tmp) {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm155-proxy-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${tmp}/key.pem`, '-out', `${tmp}/cert.pem`, '-days', '1', '-subj', '/CN=93.184.216.34', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'subjectAltName=IP:93.184.216.34'], { stdio: 'ignore' });
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
    stdio: 'inherit',
    env: { ...process.env, NODE_EXTRA_CA_CERTS: `${tmp}/cert.pem`, M155_PROXY_DIR: tmp, M155_PROXY_VERIFY_CHILD: '1' },
  });
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exit(child.status ?? 1);
}
const key = fs.readFileSync(`${tmp}/key.pem`);
const cert = fs.readFileSync(`${tmp}/cert.pem`);

let targetHits = 0;
let directHits = 0;
let connectHits = 0;
let socksHits = 0;
let lastTargetAuth = '';
let lastTargetPath = '';

const target = https.createServer({ key, cert }, (req, res) => {
  targetHits += 1;
  lastTargetAuth = String(req.headers.authorization ?? '');
  lastTargetPath = req.url ?? '';
  if (req.url === '/redirect') {
    res.writeHead(302, { Location: 'http://127.0.0.1:1/private' });
    res.end();
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, path: req.url }));
});
await new Promise((r) => target.listen(0, '127.0.0.1', r));
const targetPort = target.address().port;

const directCounter = http.createServer((_req, res) => { directHits += 1; res.end('direct'); });
await new Promise((r) => directCounter.listen(0, '127.0.0.1', r));

function pipeSockets(a, b) {
  a.pipe(b); b.pipe(a);
  a.on('error', () => b.destroy()); b.on('error', () => a.destroy());
}

const proxySockets = new Set();
function track(s) { proxySockets.add(s); s.on('close', () => proxySockets.delete(s)); return s; }
const httpProxy = net.createServer((client) => {
  track(client);
  let buf = Buffer.alloc(0);
  const onData = (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    const idx = buf.indexOf('\r\n\r\n');
    if (idx < 0) return;
    client.off('data', onData);
    const head = buf.subarray(0, idx).toString('latin1');
    const m = /^CONNECT\s+([^\s]+)\s+HTTP\/1\.[01]/m.exec(head);
    const auth = /^Proxy-Authorization:\s*Basic\s+(\S+)/mi.exec(head)?.[1] ?? '';
    const expected = Buffer.from('proxuser:proxpass').toString('base64');
    connectHits += 1;
    if (!m || auth !== expected) {
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const upstream = track(net.connect(targetPort, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      pipeSockets(client, upstream);
    }));
    upstream.on('error', () => client.destroy());
  };
  client.on('data', onData);
});

await new Promise((r) => httpProxy.listen(0, '127.0.0.1', r));
const httpProxyPort = httpProxy.address().port;

const socksProxy = net.createServer((client) => {
  track(client);
  let stage = 0;
  let buf = Buffer.alloc(0);
  const onData = (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    if (stage === 0) {
      if (buf.length < 2) return;
      const n = buf[1];
      if (buf.length < 2 + n) return;
      const methods = [...buf.subarray(2, 2 + n)];
      buf = buf.subarray(2 + n);
      if (!methods.includes(0x02)) { client.end(Buffer.from([0x05, 0xff])); return; }
      client.write(Buffer.from([0x05, 0x02]));
      stage = 1;
      if (buf.length) onData(Buffer.alloc(0));
    } else if (stage === 1) {
      if (buf.length < 2) return;
      const ulen = buf[1];
      if (buf.length < 2 + ulen + 1) return;
      const plen = buf[2 + ulen];
      if (buf.length < 2 + ulen + 1 + plen) return;
      const user = buf.subarray(2, 2 + ulen).toString();
      const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString();
      buf = buf.subarray(3 + ulen + plen);
      if (user === 'socuser' && pass === 'socpass') {
        client.write(Buffer.from([0x01, 0x00]));
        stage = 2;
        if (buf.length) onData(Buffer.alloc(0));
      } else {
        client.end(Buffer.from([0x01, 0x01]));
      }
    } else if (stage === 2) {
      if (buf.length < 7) return;
      if (buf[0] !== 0x05 || buf[1] !== 0x01) { client.end(Buffer.from([0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0])); return; }
      const atyp = buf[3];
      let host; let rest;
      if (atyp === 0x01) {
        if (buf.length < 10) return;
        host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
        rest = buf.subarray(8);
      } else if (atyp === 0x04) {
        if (buf.length < 22) return;
        const hex = [];
        for (let i = 0; i < 16; i += 2) hex.push(buf.readUInt16BE(4 + i).toString(16));
        host = hex.join(':');
        rest = buf.subarray(20);
      } else {
        client.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0])); return;
      }
      const port = rest.readUInt16BE(0);
      buf = rest.subarray(2);
      client.off('data', onData);
      socksHits += 1;
      // 仅测试夹具：把策略校验后的字面量目标映射到本地 TLS 服务。
      const upstream = track(net.connect(targetPort, '127.0.0.1', () => {
        client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        pipeSockets(client, upstream);
      }));
      upstream.on('error', () => client.destroy());
      void host; void port;
    }
  };
  client.on('data', onData);
});

await new Promise((r) => socksProxy.listen(0, '127.0.0.1', r));
const socksProxyPort = socksProxy.address().port;

const checks = [];
function check(id, ok, detail) {
  checks.push({ id, ok, detail });
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${id}${ok ? '' : `：${JSON.stringify(detail)}`}`);
}

const publicTarget = `https://93.184.216.34:${targetPort}`;
try {
  // 1) HTTP CONNECT：携带目标 Authorization 与代理认证，验证实际经代理且凭据不串用。
  const httpProxyConfig = { protocol: 'http', host: '127.0.0.1', port: httpProxyPort, username: 'proxuser', password: 'proxpass', endpointLabel: `http://127.0.0.1:${httpProxyPort}` };
  const r1 = await safeFetch(`${publicTarget}/v1/chat`, { headers: { Authorization: 'Bearer provider-secret' }, allowAuthorization: true, proxy: httpProxyConfig });
  const t1 = await r1.text();
  if (!t1.trim().startsWith('{') || process.env.M155_PROXY_DEBUG === '1') console.error('R1', r1.status, t1.slice(0, 300));
  let j1; try { j1 = JSON.parse(t1); } catch { j1 = {}; }
  check('E04/S02 HTTP CONNECT 代理实际路由并隔离目标/代理凭据', r1.status === 200 && j1.ok === true && connectHits === 1 && targetHits === 1 && lastTargetAuth === 'Bearer provider-secret' && lastTargetPath === '/v1/chat', { connectHits, targetHits, lastTargetAuth, lastTargetPath });

  // 2) SOCKS5（用户名密码认证）：使用已校验目标 IPv4 字面量建立隧道。
  const socksConfig = { protocol: 'socks5', host: '127.0.0.1', port: socksProxyPort, username: 'socuser', password: 'socpass', endpointLabel: `socks5://127.0.0.1:${socksProxyPort}` };
  const r2 = await safeFetch(`${publicTarget}/v1/stream`, { method: 'POST', headers: { Authorization: 'Bearer provider-secret-2', 'Content-Type': 'application/json' }, body: '{}', allowAuthorization: true, proxy: socksConfig });
  const j2 = await r2.json();
  check('E04/S02 SOCKS5 代理实际路由并绑定已校验 IP', r2.status === 200 && j2.ok === true && socksHits === 1 && targetHits === 2 && lastTargetPath === '/v1/stream', { socksHits, targetHits, lastTargetPath });

  // 3) 本地/私网策略连接与代理组合端口前拒绝，零网络命中。
  const before = targetHits + connectHits + socksHits;
  let localReject = null;
  try {
    await safeFetch('http://127.0.0.1:1/v1/chat', {
      proxy: httpProxyConfig,
      localNetworkPolicy: { protocol: 'http:', hostname: '127.0.0.1', port: '1', origin: 'http://127.0.0.1:1', allowedPaths: ['/v1/chat'], allowQuery: false },
    });
  } catch (err) { localReject = err; }
  check('S02 本地/私网连接禁止借代理外送（策略拒绝且零请求）', localReject?.code === 'POLICY_DENIED' && targetHits + connectHits + socksHits === before, { code: localReject?.code, before });

  // 4) 代理认证错误明确失败，不直连降级。
  let authReject = null;
  try {
    await safeFetch(`${publicTarget}/bad-auth`, { proxy: { ...httpProxyConfig, password: 'wrong' } });
  } catch (err) { authReject = err; }
  check('S03 代理认证错误 fail-closed（PROXY_UNAVAILABLE，无直连降级）', authReject?.code === 'PROXY_UNAVAILABLE' && directHits === 0 && targetHits === 2, { code: authReject?.code, directHits, targetHits });

  // 5) 目标重定向经代理解析后重新校验并拒绝私网目标；跨域不转发 Authorization。
  const beforeRedir = targetHits;
  let redirReject = null;
  try {
    await safeFetch(`${publicTarget}/redirect`, { headers: { Authorization: 'Bearer redirect-secret' }, allowAuthorization: true, proxy: httpProxyConfig });
  } catch (err) { redirReject = err; }
  check('S02 代理场景重定向逐跳重验并拒绝私网目标', !!redirReject && targetHits === beforeRedir + 1 && directHits === 0, { code: redirReject?.code, targetHits });

  // 6) 关闭代理后 fail-closed，不静默直连。
  for (const s of proxySockets) s.destroy();
  await new Promise((r) => httpProxy.close(r));
  const beforeDown = targetHits;
  let downReject = null;
  try { await safeFetch(`${publicTarget}/down`, { proxy: httpProxyConfig }); } catch (err) { downReject = err; }
  check('S03 代理断开后零直连命中并明确失败', downReject?.code === 'PROXY_UNAVAILABLE' && directHits === 0 && targetHits === beforeDown, { code: downReject?.code, directHits, targetHits: targetHits - beforeDown });
} finally {
  target.close(); directCounter.close(); httpProxy.close(); socksProxy.close();
}

const failed = checks.filter((c) => !c.ok);
const report = {
  generatedAt: new Date().toISOString(),
  verificationLevel: 'real-local-services + controlled-local-proxies (no real external network)',
  total: checks.length, passed: checks.length - failed.length, failed: failed.length,
  checks,
};
const out = process.env.M155_PROXY_REPORT_PATH || path.join(root, 'docs/progress/m15.5-proxy-verify.json');
fs.writeFileSync(out, JSON.stringify(report, null, 2));
console.log(`[m15.5-proxy] ${report.passed}/${report.total} 通过`);
process.exit(failed.length ? 1 : 0);
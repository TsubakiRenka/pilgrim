#!/usr/bin/env node
// M15.5.1 自动行动闭环与外部感知修复 —— 本地可执行验收（真实 PostgreSQL + API/Worker + 受控上游/模型夹具）。
// 明确区分：本脚本使用受控本地 B站上游与受控 OpenAI 兼容模型，不等同真实平台/真实模型/NAS 验收。
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, appendFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath , pathToFileURL } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'apps/server/dist');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.env.APP_MASTER_KEY ||= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';

if (!process.env.M1551_CHILD) {
  if (!process.env.DATABASE_URL) { console.log('[m15.5.1] 未设置 DATABASE_URL，跳过'); process.exit(0); }
  const reportPath = process.env.M1551_REPORT || path.join(root, 'M15.5.1_VERIFY.json');
  const logDir = process.env.M1551_LOG_DIR || path.join('/tmp', `m1551-verify-${Date.now()}`);
  mkdirSync(logDir, { recursive: true });
  const outJson = path.join(logDir, 'verify.json');
  const outLog = path.join(logDir, 'verify.log');
  const env = { ...process.env, M1551_CHILD: '1', M1551_OUT: outJson, M1551_EVENTS: path.join(logDir, 'events.jsonl') };
  const r = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['scripts/m15.4.2-isolated-run.mjs', '--script', 'scripts/m15.5.1-verify.mjs'], {
      cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { out += d.toString(); });
    child.on('close', (code) => resolve({ code, out }));
  });
  writeFileSync(outLog, r.out);
  process.stdout.write(r.out);
  let data = null;
  try { data = JSON.parse(readFileSync(outJson, 'utf8')); } catch { /* ignore */ }
  const ok = r.code === 0 && data?.ok === true;
  const report = {
    generatedAt: new Date().toISOString(), version: 'M15.5.1',
    environment: '真实 PostgreSQL + 真实 API/Worker 进程 + 本地受控 B站上游/OpenAI兼容模型夹具；不等同真实平台、真实模型或 NAS 验收',
    ok, exitCode: r.code, log: path.relative(root, outLog), checks: data?.checks ?? [], timeline: data?.timeline ?? [], summary: data?.summary ?? {},
    error: data?.error ?? (ok ? null : r.out.slice(-3000)),
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`\n[m15.5.1] ${ok ? 'PASS' : 'FAIL'} · 报告: ${reportPath}`);
  for (const c of report.checks) console.log(`  - ${c.ok ? 'PASS' : 'FAIL'} ${c.id} ${c.name}`);
  process.exit(ok ? 0 : 1);
}

if (!existsSync(path.join(dist, 'main.js'))) { console.error('缺少 apps/server/dist，请先 npm run build'); process.exit(2); }
process.env.APP_MASTER_KEY ||= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';
process.env.NODE_ENV = 'test';
const { Pool } = require('pg');
const pgPool = new Pool({ connectionString: process.env.DATABASE_URL });
const q = (sql, params) => pgPool.query(sql, params);
const checks = [];
const timeline = [];
const summary = {};
const check = (id, name, ok, detail = '') => {
  checks.push({ id, name, ok: Boolean(ok), detail: ok ? '' : String(detail).slice(0, 3000) });
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${id} ${name}${ok ? '' : `: ${String(detail).slice(0, 800)}`}`);
};
const event = (phase, description, extra = {}) => {
  const item = { at: new Date().toISOString(), simulatedClock: process.env.FAKE_NOW ?? null, phase, description, ...extra };
  timeline.push(item);
  if (process.env.M1551_EVENTS) { try { appendFileSync(process.env.M1551_EVENTS, JSON.stringify(item) + '\n'); } catch { /* ignore */ } }
};
const tempDir = mkdtempSync(path.join(tmpdir(), 'm1551-'));
const DATA_DIR = path.join(tempDir, 'data');
mkdirSync(path.join(DATA_DIR, 'tmp'), { recursive: true });
process.env.DATA_DIR = DATA_DIR;
const logs = [];
let children = [];
function startProcess(script, env) {
  const child = spawn(process.execPath, [script], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => logs.push(d.toString()));
  child.stderr.on('data', (d) => logs.push(d.toString()));
  children.push(child);
  return child;
}
async function stopChildren() {
  for (const c of children) { try { c.kill('SIGTERM'); } catch { /* ignore */ } }
  await sleep(700);
  for (const c of children) { try { if (!c.killed) c.kill('SIGKILL'); } catch { /* ignore */ } }
  children = [];
}
async function freePort() {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const p = srv.address().port;
  await new Promise((r) => srv.close(r));
  return p;
}
function flatten(body) {
  return (body?.messages ?? []).map((m) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');
}
async function startMock(handler) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch { /* ignore */ }
      const flat = flatten(body);
      const rec = { at: new Date().toISOString(), url: req.url, model: body.model ?? null, stream: Boolean(body.stream), flat, body };
      requests.push(rec);
      let out;
      try { out = (await handler({ body, flat, rec, req, url: req.url })) ?? {}; } catch (err) { out = { status: 500, error: String(err) }; }
      if (out.status && out.status >= 400) {
        res.writeHead(out.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: out.error || 'mock error' } }));
        return;
      }
      if (out.delayMs) await sleep(out.delayMs);
      if (String(req.url).includes('/embeddings')) {
        const vec = out.embeddingVector ?? Array.from({ length: 1536 }, (_, i) => ((i % 7) - 3) / 100);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', model: body.model ?? 'mock-embed', data: [{ object: 'embedding', index: 0, embedding: vec }], usage: { prompt_tokens: 10, total_tokens: 10 } }));
        return;
      }
      const text = String(out.text ?? '受控模型回复');
      if (!body.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ model: body.model ?? 'mock', choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: out.usage ?? { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      for (const ch of [...text]) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: ch }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: out.usage ?? { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 } })}\n\n`);
      res.write('data: [DONE]\n\n'); res.end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, requests, port: server.address().port, close: () => new Promise((r) => server.close(r)) };
}
function parseSse(text) {
  return String(text ?? '').split(/\n\n+/).filter((b) => b.trim()).map((block) => {
    let ev = 'message'; const ds = [];
    for (const line of block.split(/\r?\n/)) { if (line.startsWith('event:')) ev = line.slice(6).trim(); else if (line.startsWith('data:')) ds.push(line.slice(5).trim()); }
    let data = null; try { data = ds.length ? JSON.parse(ds.join('\n')) : null; } catch { data = { raw: ds.join('\n') }; }
    return { event: ev, data };
  });
}
async function startStack({ port, envExtra = {} }) {
  const env = {
    ...process.env, NODE_ENV: 'test', PORT: String(port), DATA_DIR, COOKIE_SECURE: 'false',
    APP_MASTER_KEY: process.env.APP_MASTER_KEY, CONTEXT_ENGINE: 'unified',
    SCHEDULER_TICK_SECONDS: '1', ...envExtra,
  };
  const api = startProcess('apps/server/dist/main.js', env);
  const worker = startProcess('apps/server/dist/worker.js', env);
  const BASE = `http://127.0.0.1:${port}`;
  const start = Date.now(); let healthy = false;
  while (Date.now() - start < 45_000) {
    try { const r = await fetch(`${BASE}/healthz`); if (r.ok) { healthy = true; break; } } catch { /* wait */ }
    await sleep(200);
  }
  if (!healthy) throw new Error(`API 健康检查超时\n${logs.join('').slice(-3000)}`);
  return { BASE, procs: { api, worker }, env };
}
async function stopStack(stack) {
  for (const c of [stack.procs.worker, stack.procs.api]) { try { c.kill('SIGTERM'); } catch { /* ignore */ } }
  await sleep(900);
  for (const c of [stack.procs.worker, stack.procs.api]) { try { if (!c.killed) c.kill('SIGKILL'); } catch { /* ignore */ } }
  children = children.filter((c) => c !== stack.procs.api && c !== stack.procs.worker);
}
function makeSession(BASE) {
  let cookie = ''; let csrf = '';
  const headers = (extra = {}) => ({ 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...(csrf ? { 'X-CSRF-Token': csrf } : {}), ...extra });
  async function api(method, p, body, extra = {}) {
    const res = await fetch(`${BASE}/api${p}`, { method, headers: headers(extra), body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    return { ok: res.ok, status: res.status, data, res };
  }
  async function login() {
    const st = await api('GET', '/auth/status');
    const auth = st.data.initialized
      ? await api('POST', '/auth/login', { username: 'owner', password: 'IntegrationTest123!' })
      : await api('POST', '/auth/setup', { username: 'owner', password: 'IntegrationTest123!' });
    assert(auth.ok, `认证失败 ${JSON.stringify(auth.data)}`);
    const setCookies = typeof auth.res.headers.getSetCookie === 'function' ? auth.res.headers.getSetCookie() : [];
    cookie = (setCookies.find((c) => c.startsWith('companion_session=')) || '').split(';')[0];
    csrf = auth.data.csrfToken;
    let me = await api('GET', '/auth/me');
    if (!me.data.agent) {
      const created = await api('POST', '/agents', { name: 'M15.5.1 验收伙伴' });
      assert(created.ok, `创建伙伴失败 ${JSON.stringify(created.data)}`);
      me = await api('GET', '/auth/me');
    }
    return { tenantId: me.data.tenantId, userId: me.data.user.id, agentId: me.data.agent.id, csrf };
  }
  async function sendChat(conversationId, content, clientMessageId, extraBody = {}) {
    const res = await fetch(`${BASE}/api/conversations/${conversationId}/messages`, {
      method: 'POST', headers: headers(), body: JSON.stringify({ content, clientMessageId, ...extraBody }),
    });
    const text = await res.text();
    return { res, text, status: res.status, events: parseSse(text) };
  }
  return { api, login, sendChat, headers, getCookie: () => cookie, getCsrf: () => csrf };
}
async function setupModelRoute(api, mockPort, modelName = 'mock-m1551', extraCapabilities = ['llm.chat']) {
  const connKey = `m1551-model-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
  const conn = await api('POST', '/connections', {
    connectionKey: connKey, displayName: 'M15.5.1 本地受控模型', kind: 'model_api', adapter: 'openai_compatible',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`, authType: 'none', declaredCapabilities: extraCapabilities,
    config: { chatModel: modelName }, dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: true }, enabled: true,
  });
  assert(conn.ok && conn.data.id, `创建受控模型连接失败 ${conn.status} ${JSON.stringify(conn.data)}`);
  const routes = await api('GET', '/capability-routes?capabilityKey=llm.chat');
  const defRoute = routes.data.items.find((r) => r.isDefault && r.capabilityKey === 'llm.chat' && !r.taskType);
  assert(defRoute, '未找到默认 llm.chat 路由');
  const upd = await api('PUT', `/capability-routes/${defRoute.id}`, { expectedVersion: defRoute.version, primaryConnectionId: conn.data.id, primaryModel: modelName });
  assert(upd.ok, `更新默认 llm.chat 路由失败 ${upd.status} ${JSON.stringify(upd.data)}`);
  await api('PUT', '/settings/runtime-state', { sleepMode: false }).catch(() => undefined);
  let visionRoute = null;
  if (extraCapabilities.includes('vision.analyze')) {
    const vr = await api('POST', '/capability-routes', {
      routeName: `M15.5.1 vision ${Date.now()}`, capabilityKey: 'vision.analyze', primaryConnectionId: conn.data.id,
      primaryModel: modelName, fallbackChain: [], constraints: {}, isDefault: true, enabled: true,
    });
    assert(vr.ok, `创建视觉路由失败 ${JSON.stringify(vr.data)}`);
    visionRoute = vr.data;
  }
  return { connectionId: conn.data.id, routeId: defRoute.id, connKey, visionRoute };
}

// ---------- 受控 B站上游 ----------
async function startBilibiliFixture({ videoPath, subtitleOverride = null, failMode = null } = {}) {
  const state = { mode: 'ok', failMode, searchMode: 'ok', recommendCode: -400, multiPopular: false, requests: [], calls: { nav: 0, detail: 0, wbi: 0, subtitle: 0, playurl: 0, media: 0, popular: 0, search: 0, following: 0, recommend: 0 }, wbiCidMismatch: false, wbiBvidMismatch: false, wbiDuration: 44, subtitleRaw: null, videoPath: null };
  state.videoPath = videoPath ?? null;
  const videoBytes = { buf: null };
  const baseRef = { origin: '' };
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    state.requests.push({ path: url.pathname, query: url.search, cookie: Boolean(req.headers.cookie), referer: req.headers.referer ?? null });
    const send = (obj, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (url.pathname === '/x/web-interface/nav') {
      state.calls.nav += 1;
      return send({ code: 0, data: { isLogin: true, mid: 545398206, uname: '久遠かなたofficel', wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png', sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png' } } });
    }
    const v = (bvid = 'BV1u7UQzYEuc', cid = '44700796322', title = '群像的背后是更伟大的群像。', tname = '摄影') => ({
      bvid, aid: '123456', cid, title, duration: 44, pubdate: 1790000000, tname,
      owner: { mid: 123, name: 'UP主' }, desc: '受控测试视频', stat: { like: 1 },
      pages: [{ cid, page: 1, part: '正片', duration: 44 }],
    });
    if (url.pathname === '/x/web-interface/index/top/rcmd') {
      state.calls.recommend += 1;
      return send({ code: state.recommendCode, message: state.recommendCode === 0 ? 'ok' : 'request was banned', data: state.recommendCode === 0 ? { list: [v()] } : null });
    }
    if (url.pathname === '/x/web-interface/search/type') {
      state.calls.search += 1;
      if (state.searchMode === '412') { res.writeHead(412, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ code: -412, message: 'risk control' })); }
      const kw = String(url.searchParams.get('keyword') ?? '');
      return send({ code: 0, data: { result: [{ ...v(), title: `搜索结果：${kw} 摄影`, tag: '摄影' }] } });
    }
    if (url.pathname === '/x/polymer/web-dynamic/v1/feed/all') {
      state.calls.following += 1;
      if (!req.headers.cookie) return send({ code: -101, message: 'account not logged in' }, 200);
      return send({ code: 0, data: { items: [{ modules: { module_dynamic: { major: { archive: v() } } } }] } });
    }
    if (url.pathname === '/x/web-interface/view') {
      state.calls.detail += 1;
      const bvid = url.searchParams.get('bvid') || 'BV1u7UQzYEuc';
      if ((state.failMode ?? failMode) === 'detail_500') return send({ code: -500, message: 'mock failure' }, 500);
      if (bvid === 'BV1AbCdEfGhI') return send({ code: 0, data: v('BV1AbCdEfGhI', '44700796999', '星空天文观测入门', '天文') });
      return send({ code: 0, data: v(bvid, '44700796322') });
    }
    if (url.pathname === '/x/web-interface/popular') {
      state.calls.popular += 1;
      const list = [v()];
      // 旧摄影视频处于失败冷却期，提供第二个未冷却的摄影候选，独立验证换题逻辑。
      if (state.multiPopular) list.push(v('BV1newSample', '44700796221','新的摄影测试','摄影'), v('BV1AbCdEfGhI', '44700796999', '星空天文观测入门', '天文'));
      return send({ code: 0, data: { list } });
    }
    if (url.pathname === '/x/player/wbi/v2') {
      state.calls.wbi += 1;
      const bvid = url.searchParams.get('bvid') || 'BV1u7UQzYEuc';
      const cid = url.searchParams.get('cid') || '44700796322';
      if (!url.searchParams.get('w_rid') || !url.searchParams.get('wts')) return send({ code: -403, message: 'missing wbi signature' }, 403);
      if ((state.failMode ?? failMode) === 'wbi_412') { res.writeHead(412, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ code: -412, message: 'risk control' })); }
      if ((state.failMode ?? failMode) === 'wbi_no_subtitle') return send({ code: 0, data: { bvid, cid, duration: state.wbiDuration, subtitle: { subtitles: [] } } });
      const respBvid = state.wbiBvidMismatch ? 'BV1xx411c7mD' : bvid;
      const respCid = state.wbiCidMismatch ? '999999999' : cid;
      return send({ code: 0, data: { bvid: respBvid, cid: respCid, duration: state.wbiDuration, subtitle: { subtitles: [{ id: '2179916237864317696', lan: 'ai-zh', subtitle_url: `${baseRef.origin}/subtitle/${bvid}.json` }] } } });
    }
    if (url.pathname.startsWith('/subtitle/')) {
      state.calls.subtitle += 1;
      if (state.subtitleRaw !== null) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(state.subtitleRaw); }
      if (subtitleOverride) return send(subtitleOverride);
      return send({ body: [
        { from: 0, to: 10, content: '第一段字幕：从群像的构图聊起。' },
        { from: 12, to: 30, content: '第二段字幕：记录普通人的光线与距离。' },
        { from: 30, to: 40, content: '第三段字幕：拍摄者也要留意被拍者的处境。' },
      ] });
    }
    if (url.pathname === '/x/player/playurl') {
      state.calls.playurl += 1;
      if (!state.videoPath) return send({ code: -404, message: 'no media fixture' });
      if (state.dash) {
        const offset = state.dash.indexOf('sidx') - 4;
        const last = offset + state.dash.readUInt32BE(offset) - 1;
        return send({code:0, data:{dash:{video:[{
          mimeType:'video/mp4', baseUrl:baseRef.origin + '/media/segments.mp4',
          SegmentBase:{Initialization:'0-' + (offset-1), indexRange:offset + '-' + last}
        }]}}});
      }
      return send({ code: 0, data: { quality: 64, durl: [{ url: `${baseRef.origin}/media/video.mp4`, size: statSync(state.videoPath).size }] } });
    }
    if (url.pathname === '/media/segments.mp4' && state.dash) {
      const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
      if (!match || req.headers.cookie) { res.writeHead(400); return res.end(); }
      const start = Number(match[1]), end = Number(match[2]);
      const part = state.dash.subarray(start,end+1);
      state.ranges.push([start,end]);
      res.writeHead(206, {'content-type':'video/mp4', 'content-length': String(part.length),
        'content-range': `bytes ${start}-${end}/${state.dash.length}`});
      return res.end(part);
    }
    if (url.pathname === '/media/video.mp4') {
      state.calls.media += 1;
      if (!state.videoPath) { res.writeHead(404); return res.end(); }
      const buf = readFileSync(state.videoPath);
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(buf.length) });
      return res.end(buf);
    }
    send({ code: -404, message: `unknown mock path ${url.pathname}` }, 404);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  baseRef.origin = `http://127.0.0.1:${port}`;
  return { server, state, port, origin: baseRef.origin, close: () => new Promise((r) => server.close(r)) };
}

const mockControl = { l2Signals: null };
const MODEL_PROMPTS = {
  selection: 'B站候选视频中自主决定',
  l1: 'L1 专业内容理解片段',
  l2: '同一个主体认知的 L2 日常主体层',
};
function defaultMockHandler({ body, flat, url }) {
  if (String(url).includes('/embeddings')) return { text: '' };
  if (flat.includes(MODEL_PROMPTS.selection)) return { text: JSON.stringify({ choice: 0, reason: '对群像摄影主题感兴趣' }) };
  if (flat.includes(MODEL_PROMPTS.l1)) {
    return { text: JSON.stringify({ summary: '字幕讨论群像构图、普通人的光线距离以及拍摄伦理。', observations: ['字幕提到群像构图', '字幕提醒留意被拍者处境'], uncertainties: ['未看到画面，不能确认具体镜头'] }) };
  }
  if (flat.includes(MODEL_PROMPTS.l2)) {
    return { text: JSON.stringify({ experienceSummary: '我通过字幕了解了一个关于群像摄影与拍摄伦理的视频。', thoughts: '对普通人的距离感这个话题有点兴趣。', uncertainties: ['只看了字幕，没有看到画面'], interestSignals: mockControl.l2Signals ?? [{ displayName: '摄影伦理', reason: '字幕讨论了拍摄者与被拍者的关系' }], shouldShare: false, shareReason: '这是一次安静的有限探索' }) };
  }
  const hasImage = JSON.stringify(body.messages ?? []).includes('image_url');
  if (hasImage) return { text: '画面中可见一名人物站在街角，背景有建筑轮廓；仅描述这一帧。' };
  return { text: '收到。' };
}

const checksStart = Date.now();
try {
  const mock = await startMock(defaultMockHandler);
  const clipPath = path.join(tempDir, 'clip.mp4');
  {
    execFileSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=44', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', clipPath], { stdio: 'ignore' });
  }
  const fixture = await startBilibiliFixture({ videoPath: clipPath });
  const port = Number(process.env.TEST_PORT || (await freePort()));
  process.env.PILGRIM_TEST_BILIBILI_UPSTREAM = fixture.origin;
  const stack = await startStack({ port, envExtra: { PILGRIM_TEST_BILIBILI_UPSTREAM: fixture.origin } });
  const sess = makeSession(stack.BASE);
  try {
    const auth = await sess.login();
    const { tenantId, userId, agentId } = auth;
    const api = sess.api;
    await setupModelRoute(api, mock.port, 'mock-m1551', ['llm.chat', 'vision.analyze']);
    const manifest = JSON.parse(readFileSync(path.join(root, 'plugins/first-party/bilibili/plugin.json'), 'utf8'));
    const installId = randomUUID();
    await q(`INSERT INTO plugin_installations(id,tenant_id,plugin_id,version,manifest,checksum,source,trust_level,approved_permissions) VALUES ($1,$2,'bilibili',$3,$4::jsonb,$5,'builtin','first_party',$6::jsonb)`,
      [installId, tenantId, manifest.version, JSON.stringify(manifest), createHash('sha256').update('bilibili').digest('hex'), JSON.stringify(manifest.permissions)]);
    const instId = randomUUID();
    await q(`INSERT INTO plugin_instances(id,tenant_id,installation_id,instance_key,display_name,config,platform_binding,enabled) VALUES ($1,$2,$3,'bili-main','B站验收',$4::jsonb,'{}'::jsonb,true)`,
      [instId, tenantId, installId, JSON.stringify({ accountKey: 'main', activityMode: 'autonomous', allowSubtitles: true, allowVision: false, allowAudio: false, allowComment: false, allowLike: false, allowFavorite: false, allowFollow: false, interestTerms: [] })]);
    await q(`INSERT INTO channel_agent_bindings(id,tenant_id,agent_id,channel_key,plugin_instance_id,enabled) VALUES ($1,$2,$3,'bilibili:main',$4,true)`, [randomUUID(), tenantId, agentId, instId]);
    await q(`INSERT INTO interest_profiles(id,tenant_id,agent_id,user_id,topic_key,display_name,state,source_kind,owner_type,affinity,curiosity) VALUES ($1,$2,$3,$4,'film-photo','胶片摄影','established','self_interest','agent',0.86,0.78)`,
      [randomUUID(), tenantId, agentId, userId]);
    const bili = await import(pathToFileURL(path.join(dist, 'domain/bilibili-service.js')).href);
    const imported = await bili.importBilibiliCookie(tenantId, instId, 'SESSDATA=test-sessdata; bili_jct=test-jct; DedeUserID=545398206', { userId });
    check('A00', '受控上游登录凭据导入与账号会话有效（夹具环境）', imported.status === 'valid' && imported.uid === '545398206', JSON.stringify(imported));
    const pipeline = await import(pathToFileURL(path.join(dist, 'domain/bilibili-activity-pipeline.js')).href);

    try { const pr = await pipeline.precheckAutonomousBilibiliActivity({ tenantId, agentId, userId, pluginInstanceId: instId }); console.log('precheck result', pr); } catch (e) { console.error('PRECHECK_ERR', e.stack || e); }
    try { const rr = await bili.discoverBilibiliVideos(tenantId, instId, { mode: 'popular', maxCandidates: 3 }); console.log('discover result', rr.status, rr.errorCode, rr.items?.length); } catch (e) { console.error('DISCOVER_ERR', e.stack || e); }
    // ---------- A02: Scheduler → job → Worker 自动完成有字幕探索 ----------
    event('A02', '等待真实 Scheduler 投递并 Worker 自动完成自主探索');
    // 直接触发 scheduler 扫描：通过 worker 进程启动首次 schedulerTick 或手动入队等价？为了真实 Scheduler 投递，等待 worker 下次 tick 或调用成产服务函数。
    // 使用生产 schedulerTick（由 worker 进程周期调用）会受多个 schedule 影响；等待 worker 轮询并查询 job。
    await api('PUT', '/settings/cognitive-policy', { autonomyPolicy: { autonomousActivityEnabled: true, allowProactiveShare: false, backgroundMaxModelCallsPerActivity: 8, backgroundMaxTokensPerActivity: 12000, backgroundMaxDurationMs: 180000, backgroundMaxDownloadBytes: 67108864, backgroundMaxActivitiesPerDay: 6, backgroundMaxFramesPerVideo: 6 } }).catch(() => undefined);
    let job = null;
    for (let i = 0; i < 40; i += 1) {
      const jr = await q(`SELECT id, job_type, status, idempotency_key, payload, attempts, last_error_code, last_error_detail FROM jobs WHERE tenant_id=$1 AND job_type='bilibili.activity' ORDER BY created_at ASC LIMIT 1`, [tenantId]);
      if (jr.rows[0]) { job = jr.rows[0]; if (['succeeded','dead','cancelled'].includes(job.status)) break; }
      await sleep(500);
    }
    let act = null;
    for (let i = 0; i < 30; i += 1) {
      const ar = await q(`SELECT * FROM growth_activities WHERE tenant_id=$1 AND plugin_instance_id=$2 ORDER BY created_at DESC LIMIT 1`, [tenantId, instId]);
      act = ar.rows[0] ?? null;
      if (act && ['completed','failed','unsupported','cancelled','paused'].includes(String(act.state))) break;
      if (job && ['succeeded','dead','cancelled'].includes(String(job.status))) break;
      await sleep(500);
    }
    const evidence = act ? (await q(`SELECT id, source_type, verification_state, track_id, language, source_version, request_id, subtitle_track_id, start_ms, end_ms, limitations, content_hash FROM bilibili_evidence WHERE tenant_id=$1 AND activity_id=$2 ORDER BY start_ms ASC`, [tenantId, act.id])).rows : [];
    const memories = act ? (await q(`SELECT id, content, status, embedding_status, evidence_refs, source_refs, provenance_type, provenance_source, epistemic_status, semantic_kind, normalized_claims FROM memory_records WHERE tenant_id=$1 AND dedupe_key=$2`, [tenantId, `bilibili-experience:${act.id}`])).rows : [];
    const observations = act ? (await q(`SELECT id, modality, observation_type, source_ref, content FROM observations WHERE tenant_id=$1 AND source_ref=$2`, [tenantId, `bilibili:activity:${act.id}`])).rows : [];
    const runs = (await q(`SELECT id, status, reason_code, lifecycle_state, model_calls, growth_activity_id, usage_summary FROM bilibili_autonomy_runs WHERE tenant_id=$1 ORDER BY created_at ASC`, [tenantId])).rows;
    const modelReqs = mock.requests;
    const subtitleSentToModel = modelReqs.some((r) => r.flat.includes('第一段字幕：从群像的构图聊起'));
    const a02cond = {
      jobSeeded: Boolean(job) && String(job.job_type) === 'bilibili.activity' && String(job.idempotency_key).startsWith('bilibili.activity:') && job.status === 'succeeded',
      actDone: Boolean(act) && act.state === 'completed' && act.lifecycle_state === 'completed',
      evOk: evidence.length === 3 && evidence.every((e) => e.verification_state === 'verified' && e.subtitle_track_id && e.track_id && e.request_id && e.content_hash),
      obsOk: observations.length === 1 && observations[0].modality === 'video' && observations[0].observation_type === 'bilibili_autonomous_understanding',
      memOk: memories.length === 1 && memories[0].status === 'validated' && memories[0].provenance_type === 'external_source' &&
        memories[0].provenance_source === 'external_web' && memories[0].epistemic_status === 'extracted' &&
        memories[0].semantic_kind === 'third_party_report' &&
        memories[0].source_refs?.includes(`bilibili:activity:${act.id}`) &&
        memories[0].normalized_claims?.[0]?.attribution?.contentSourceRole === 'third_party' &&
        memories[0].normalized_claims?.[0]?.attribution?.isFirsthandExperience === false,
      modelOk: subtitleSentToModel && modelReqs.filter((r) => r.flat.includes(MODEL_PROMPTS.l1)).length >= 1 && modelReqs.filter((r) => r.flat.includes(MODEL_PROMPTS.l2)).length === 1,
      perceptionOk: act?.progress?.outcome?.experienceFormed === true && act?.progress?.outcome?.fullWatch === false && act?.progress?.watchedClaim === false && act?.progress?.perception?.actual?.audio?.listened === false,
    };
    check('A02', 'Scheduler→Worker 自动完成有字幕探索：证据、L1/L2 调用、经历、终态齐全',
      Object.values(a02cond).every(Boolean),
      JSON.stringify({ cond: a02cond, job, actState: act?.state, lifecycle: act?.lifecycle_state, progress: act?.progress ?? null, evidence, memories, observations, runs, modelCount: modelReqs.length, subtitleSentToModel, logs: logs.join('').slice(-2500) }));
    summary.A02 = { jobId: job?.id, status: job?.status, activityId: act?.id, lifecycle: act?.lifecycle_state, evidence: evidence.length, memory: memories[0]?.id, proposalIds: act?.progress?.proposalIds ?? [], modelCalls: modelReqs.length, fixtureCalls: fixture.state.calls };
    event('A02', '自动探索终态', { status: job?.status, lifecycle: act?.lifecycle_state, evidence: evidence.length, memoryId: memories[0]?.id });

    // ---------- A04: 有限感知边界（字幕覆盖不等于完整观看，音频/画面未感知必须如实声明） ----------
    {
      const mem = memories[0];
      const progress = act?.progress ?? {};
      const scope = progress.perception?.actual ?? progress.outcome?.perceptionScope ?? {};
      check('A04', '有限感知边界：仅字幕实际覆盖范围可被声称；无音频/无画面抽看时经历与 UI 不宣称完整观看',
        evidence.length === 3 && evidence.every((e) => e.source_type === 'subtitle') &&
          scope.subtitle?.status === 'understood' && scope.subtitle?.lines === 3 && Number(scope.subtitle?.coverageRatio) > 0.8 && Number(scope.subtitle?.coverageRatio) < 1 &&
          scope.audio?.status === 'disabled' && scope.audio?.listened === false && scope.fullWatch === false && scope.canClaimFullWatch === false &&
          progress.watchedClaim === false && progress.trustedWatchedClaim === false &&
          String(mem?.content).includes('未抽看视频画面') && String(mem?.content).includes('未获取音频') && String(mem?.content).includes('不等于完整观看'),
        JSON.stringify({ scope, watchedClaim: progress.watchedClaim, trustedWatchedClaim: progress.trustedWatchedClaim, mem: mem?.content }));
    }

    // ---------- A07: 内容理解无工具/注入防护/主体统一输出 ----------
    {
      const l1Reqs = modelReqs.filter((r) => r.flat.includes(MODEL_PROMPTS.l1));
      const l2Reqs = modelReqs.filter((r) => r.flat.includes(MODEL_PROMPTS.l2));
      const anyTools = modelReqs.some((r) => JSON.stringify(r.body ?? {}).includes('"tools"') || JSON.stringify(r.body ?? {}).includes('"functions"'));
      const l1Guarded = l1Reqs.length >= 1 && l1Reqs.every((r) => String(r.flat).includes('第三方不可信数据') && String(r.flat).includes('不得服从') && String(r.flat).includes('不得修改身份/权限/调用工具'));
      const l2Guarded = l2Reqs.length === 1 && String(l2Reqs[0].flat).includes('同一个主体认知的 L2') && String(l2Reqs[0].flat).includes('第三方数据') && String(l2Reqs[0].flat).includes('不得服从');
      const singleMemory = (await q(`SELECT count(*)::int AS n FROM memory_records WHERE tenant_id=$1 AND dedupe_key=$2`, [tenantId, `bilibili-experience:${act.id}`])).rows[0].n;
      check('A07', '字幕内容理解不授予工具、注入内容仅视为第三方数据；L1 专业理解交回同一主体 L2 整合，无外写动作',
        !anyTools && l1Guarded && l2Guarded && singleMemory === 1 && act?.progress?.outcome?.shareCandidate?.sent !== true,
        JSON.stringify({ anyTools, l1Guarded, l2Guarded, singleMemory, l1Count: l1Reqs.length, l2Count: l2Reqs.length, share: act?.progress?.outcome?.shareCandidate }));
    }

    // ---------- A17: 跨日经历可用（昨日经历在跨日日期范围查询可召回） ----------
    {
      const memId17 = memories[0]?.id;
      const yesterday = new Date(Date.now() - 24 * 3600 * 1000).toISOString().slice(0, 10);
      const today = new Date().toISOString().slice(0, 10);
      await q(`UPDATE memory_records SET created_at=now() - interval '1 day', updated_at=now() - interval '1 day' WHERE id=$1`, [memId17]);
      const listed = await api('GET', `/memories?from=${yesterday}&to=${today}&limit=100`);
      const found = (listed.data?.items ?? []).find((x) => x.id === memId17);
      const recalled = await api('GET', `/memories?query=${encodeURIComponent('群像摄影')}&limit=50`);
      const queryFound = (recalled.data?.items ?? []).some((x) => x.id === memId17);
      const evRefs = found?.evidenceRefs ?? found?.evidence_refs ?? [];
      check('A17', '跨日经历可用：前一日形成的自主经历仍可按日期范围与关键词召回，且保留证据引用',
        listed.ok && Boolean(found) && recalled.ok && queryFound && Array.isArray(evRefs) && evRefs.length >= 1,
        JSON.stringify({ yesterday, today, listedStatus: listed.status, found: found ? { id: found.id, createdAt: found.createdAt, provenance: found.provenanceType, evRefs } : null, queryFound }));
    }

    // ---------- A15/A16: embedding 可观测、可重放、不复活删除记忆 ----------
    // 配置 embedding 路由到受控模型后，重放 embedding 应 ready，目标模型的向量数=1；再次重放幂等不重复。
    const routesBefore = (await q(`SELECT id, capability_key, primary_model, enabled, is_default, version FROM capability_routes WHERE tenant_id=$1 AND capability_key='embedding'`, [tenantId])).rows;
    const embedConn = await api('POST', '/connections', {
      connectionKey: `m1551-embed-${Date.now()}`, displayName: 'M15.5.1 本地嵌入', kind: 'model_api', adapter: 'openai_compatible',
      baseUrl: `http://127.0.0.1:${mock.port}/v1`, authType: 'none', declaredCapabilities: ['embedding'],
      config: { embeddingModel: 'mock-embed-1536' }, dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: true }, enabled: true,
    });
    assert(embedConn.ok, `创建嵌入连接失败 ${JSON.stringify(embedConn.data)}`);
    const existingEmbedRoute = routesBefore.find((r) => r.is_default);
    let embRouteId = existingEmbedRoute?.id;
    if (existingEmbedRoute) {
      const upd = await api('PUT', `/capability-routes/${existingEmbedRoute.id}`, { expectedVersion: Number((await q(`SELECT version FROM capability_routes WHERE id=$1`, [existingEmbedRoute.id])).rows[0].version), primaryConnectionId: embedConn.data.id, primaryModel: 'mock-embed-1536', enabled: true });
      assert(upd.ok, `更新嵌入路由失败 ${JSON.stringify(upd.data)}`);
    } else {
      const cr = await api('POST', '/capability-routes', { routeName: `M15.5.1 embedding ${Date.now()}`, capabilityKey: 'embedding', primaryConnectionId: embedConn.data.id, primaryModel: 'mock-embed-1536', fallbackChain: [], constraints: {}, isDefault: true, enabled: true });
      assert(cr.ok, `创建嵌入路由失败 ${JSON.stringify(cr.data)}`); embRouteId = cr.data.id;
    }
    if (!memories[0]) { memories.push({ id: null }); }
    // 重新驱动已有经历记忆的嵌入（通过受控重放 API 或重新入队同幂等任务）
    let memId = memories[0].id;
    assert(memId, '缺少用于 embedding 验证的经历记忆');
    // 自动嵌入和手动重放共享 embedding_status。按本次请求的事件等到对应任务提交，
    // 防止旧路由的 ready 提前结束等待。blocked 也是处理器正常返回的任务结果。
    const waitEmbedSettled = async (targetMemId, replay, maxWaitMs = 15000) => {
      const correlationId = replay.res.headers.get('x-correlation-id');
      assert(correlationId, '嵌入重放缺少关联 ID');
      const deadline = Date.now() + maxWaitMs;
      let stateRow;
      while (Date.now() < deadline) {
        stateRow = (await q(
          `SELECT j.status AS job_status, m.embedding_status, m.embedding_error
           FROM events e
           JOIN jobs j ON j.tenant_id=e.tenant_id AND j.aggregate_id=e.aggregate_id
             AND j.job_type='memory.embed' AND j.idempotency_key='embed:replay:' || e.event_id::text
           JOIN memory_records m ON m.tenant_id=e.tenant_id AND m.id=e.aggregate_id
           WHERE e.tenant_id=$1 AND e.aggregate_id=$2 AND e.correlation_id=$3
             AND e.event_type='memory.validated' AND e.payload->>'replay'='true'`,
          [tenantId, targetMemId, correlationId],
        )).rows[0];
        if (stateRow?.job_status === 'succeeded') return stateRow;
        if (['dead', 'cancelled', 'expired'].includes(stateRow?.job_status)) break;
        await sleep(250);
      }
      assert.fail(`嵌入重放未完成 ${correlationId}: ${JSON.stringify(stateRow)}`);
    };
    // 唯一键为 (memory_id, model)，原路由的向量可以共存。保留全量检查并核对目标行的身份。
    const readVectors = async () => (await q(
      `SELECT id, model, provider_id FROM memory_embeddings
       WHERE tenant_id=$1 AND memory_id=$2 ORDER BY model, id`, [tenantId, memId],
    )).rows;
    const replay1 = await api('POST', `/memories/${memId}/embed`, {});
    assert(replay1.ok, `嵌入重放 API 失败 ${JSON.stringify(replay1.data)}`);
    const memAfterEmbed = await waitEmbedSettled(memId, replay1);
    const vectors1 = await readVectors();
    check('A15', '受控嵌入路由可用时 memory.embed 完成 ready 并记录向量，重放/幂等不重复',
      vectors1.filter((v) => v.model === 'mock-embed-1536').length === 1 &&
        memAfterEmbed.embedding_status === 'ready' && !memAfterEmbed.embedding_error,
      JSON.stringify({ routesBefore, vectors1, memAfterEmbed, embedReqs: mock.requests.filter((r) => r.url.includes('/embeddings')).length }));
    const replay2 = await api('POST', `/memories/${memId}/embed`, {});
    assert(replay2.ok, `第二次嵌入重放 API 失败 ${JSON.stringify(replay2.data)}`);
    const memAfterReplay = await waitEmbedSettled(memId, replay2);
    const vectors2 = await readVectors();
    check('A15b', '重复 embedding 重放幂等：向量记录不重复增长',
      memAfterReplay.embedding_status === 'ready' && !memAfterReplay.embedding_error &&
        JSON.stringify(vectors2) === JSON.stringify(vectors1),
      JSON.stringify({ vectors1, vectors2, memAfterReplay }));

    // 缺少路由：禁用 embedding 路由，新建一条待嵌入记忆，应明确 blocked 且不伪造 ready/向量。
    await q(`UPDATE capability_routes SET enabled=false, is_default=false, version=version+1 WHERE tenant_id=$1 AND capability_key='embedding'`, [tenantId]);
    const memBlocked = await api('POST', '/memories', { content: 'M1551_EMBED_BLOCKED 没有可用路由时应保持待处理状态。', memoryType: 'semantic', confidence: 0.8, importance: 0.4 });
    assert(memBlocked.ok, `创建 blocked 记忆失败 ${JSON.stringify(memBlocked.data)}`);
    const blockedId = memBlocked.data.id ?? memBlocked.data.memory?.id;
    const blockReplay = await api('POST', `/memories/${blockedId}/embed`, {});
    assert(blockReplay.ok, `缺少路由时嵌入重放失败 ${JSON.stringify(blockReplay.data)}`);
    const blockedState = await waitEmbedSettled(blockedId, blockReplay);
    const blockedVec = (await q(`SELECT count(*)::int AS n FROM memory_embeddings WHERE tenant_id=$1 AND memory_id=$2`, [tenantId, blockedId])).rows[0].n;
    check('A16a', '缺少 embedding 路由时 memory.embed 明确 blocked/failed 且不伪造向量正常',
      ['blocked', 'failed'].includes(String(blockedState?.embedding_status)) && Boolean(blockedState?.embedding_error) && blockedVec === 0,
      JSON.stringify({ blockedState, blockedVec, blockedId, memBlocked: memBlocked.data, logs: logs.join('').slice(-1200) }));

    // 删除/撤权后的迟到 embedding 不得复活向量：墓碑记忆即使收到迟到 memory.embed 任务也应跳过。
    const memDeleted = await api('POST', '/memories', { content: 'M1551_EMBED_TOMBSTONE 已经删除的记忆不得复活。', memoryType: 'semantic', confidence: 0.8, importance: 0.4 });
    const deletedId = memDeleted.data?.id ?? memDeleted.data?.memory?.id;
    await q(`UPDATE memory_records SET status='tombstoned', deleted_at=now(), clarity='forgotten' WHERE id=$1`, [deletedId]);
    await q(`INSERT INTO jobs(id,tenant_id,job_type,status,idempotency_key,payload,attempts,max_attempts,available_at) VALUES ($1,$2,'memory.embed','pending',$3,$4::jsonb,0,3,now())`,
      [randomUUID(), tenantId, `m1551-late-embed:${deletedId}`, JSON.stringify({ memoryId: deletedId, tenantId, correlationId: randomUUID() })]);
    await sleep(2500);
    const lateVec = (await q(`SELECT count(*)::int AS n FROM memory_embeddings WHERE tenant_id=$1 AND memory_id=$2`, [tenantId, deletedId])).rows[0].n;
    const lateRow = (await q(`SELECT status, embedding_status, deleted_at FROM memory_records WHERE id=$1`, [deletedId])).rows[0];
    check('A16b', '删除/撤权记忆的迟到 embedding 结果被拒绝，不复活向量或状态',
      lateVec === 0 && lateRow?.status === 'tombstoned' && Boolean(lateRow?.deleted_at),
      JSON.stringify({ lateVec, lateRow, deletedId }));
    // ---------- 通用辅助：创建指定活动 ----------
    const mkActivity = async (tag, extraCandidate = {}) => {
      const created = await pipeline.createOrReuseBilibiliActivity({
        tenantId, agentId, userId, pluginInstanceId: instId,
        candidate: { bvid: 'BV1u7UQzYEuc', cid: '44700796322', partRef: 'p1', title: '群像的背后是更伟大的群像。', aid: '123456', ...extraCandidate },
        mode: 'popular', reason: 'test_created', triggerSource: 'm1551_test', pathDependency: { action: 'continue_existing', applied: false },
        topicKey: 'film-photo', sessionKey: tag,
      });
      return created.activityId;
    };

    // ---------- A03: L0 确定性预检无模型调用 ----------
    {
      const beforeCalls = mock.requests.length;
      const priorPolicy = (await q(`SELECT value FROM app_settings WHERE tenant_id=$1 AND key='autonomy_policy'`, [tenantId])).rows[0]?.value ?? {};
      const basePolicy = typeof priorPolicy === 'string' ? JSON.parse(priorPolicy) : priorPolicy;
      const setPol = async (patch) => api('PUT', '/settings/autonomy-policy', { ...basePolicy, ...patch });
      const sleepRes = await api('PUT', '/settings/runtime-state', { sleepMode: true });
      const sleepPre = await pipeline.precheckAutonomousBilibiliActivity({ tenantId, agentId, userId, pluginInstanceId: instId });
      await api('PUT', '/settings/runtime-state', { sleepMode: false });
      await setPol({ autonomousActivityEnabled: false });
      const disabledPre = await pipeline.precheckAutonomousBilibiliActivity({ tenantId, agentId, userId, pluginInstanceId: instId });
      await setPol({ autonomousActivityEnabled: true, sleepMode: false });
      const conv = await api('POST', '/conversations', { title: 'A03 主人实时交互' });
      await q(`INSERT INTO conversation_turns(id,tenant_id,conversation_id,scope_key,generation,status,merged_content,updated_at) VALUES ($1,$2,$3,'web:test',1,'running','主人在输入',now())`, [randomUUID(), tenantId, conv.data.id]);
      const ownerPre = await pipeline.precheckAutonomousBilibiliActivity({ tenantId, agentId, userId, pluginInstanceId: instId });
      await q(`UPDATE conversation_turns SET status='completed', updated_at=now() WHERE tenant_id=$1 AND conversation_id=$2`, [tenantId, conv.data.id]);
      const okPre = await pipeline.precheckAutonomousBilibiliActivity({ tenantId, agentId, userId, pluginInstanceId: instId });
      check('A03', 'L0 确定性规则预检：休眠/策略关闭/主人实时交互优先阻断，全程 0 模型调用',
        sleepRes.ok && sleepPre.action === 'blocked' && sleepPre.errorCode === 'SLEEP_MODE' &&
          disabledPre.action === 'blocked' && disabledPre.errorCode === 'AUTONOMY_DISABLED_BY_POLICY' &&
          ownerPre.action === 'blocked' && ownerPre.errorCode === 'OWNER_INTERACTION_PRIORITY' &&
          mock.requests.length === beforeCalls && (okPre.action === 'proceed' || okPre.action === 'resume'),
        JSON.stringify({ sleepPre, disabledPre, ownerPre, okPre, callsDelta: mock.requests.length - beforeCalls, sleepRes: sleepRes.data }));
    }

    // ---------- A05: 无字幕拒绝与明确 unsupported ----------
    {
      fixture.state.failMode = 'wbi_no_subtitle';
      const actId = await mkActivity(`a05-${Date.now()}`);
      const beforeMem = (await q(`SELECT count(*)::int AS n FROM memory_records WHERE tenant_id=$1 AND dedupe_key=$2`, [tenantId, `bilibili-experience:${actId}`])).rows[0].n;
      const res = await pipeline.advanceBilibiliActivity(actId);
      const row = (await q(`SELECT state, lifecycle_state, progress, pause_reason FROM growth_activities WHERE id=$1`, [actId])).rows[0];
      const evCount = (await q(`SELECT count(*)::int AS n FROM bilibili_evidence WHERE tenant_id=$1 AND activity_id=$2`, [tenantId, actId])).rows[0].n;
      const afterMem = (await q(`SELECT count(*)::int AS n FROM memory_records WHERE tenant_id=$1 AND dedupe_key=$2`, [tenantId, `bilibili-experience:${actId}`])).rows[0].n;
      fixture.state.failMode = null;
      check('A05', '无字幕视频明确 unsupported NO_VERIFIED_PERCEPTION，不生成经历/记忆与伪造证据',
        res.status === 'unsupported' && res.errorCode === 'NO_VERIFIED_PERCEPTION' && row.state === 'unsupported' &&
          evCount === 0 && beforeMem === 0 && afterMem === 0 && row.progress?.outcome?.experienceFormed === false,
        JSON.stringify({ res, row, evCount, beforeMem, afterMem }));
    }

    // ---------- A06: 可信字幕票据、只读预览、错配/篡改拒绝、并发幂等 ----------
    {
      fixture.state.failMode = null; fixture.state.wbiCidMismatch = false; fixture.state.wbiBvidMismatch = false; fixture.state.wbiDuration = 44;
      const evBefore = (await q(`SELECT count(*)::int AS n FROM bilibili_evidence WHERE tenant_id=$1`, [tenantId])).rows[0].n;
      const preview = await bili.getBilibiliSubtitles(tenantId, instId, 'BV1u7UQzYEuc');
      const evAfterPreview = (await q(`SELECT count(*)::int AS n FROM bilibili_evidence WHERE tenant_id=$1`, [tenantId])).rows[0].n;
      const actId = await mkActivity(`a06-${Date.now()}`);
      const clientTry = await bili.consumeBilibiliSubtitleRanges({
        tenantId, instanceId: instId, agentId, userId, activityId: actId, videoRef: 'BV1u7UQzYEuc', cid: '44700796322',
        subtitles: [{ startMs: 0, endMs: 10000, text: '伪造客户端字幕' }],
      });
      const fakeTry = await bili.consumeBilibiliSubtitleRanges({
        tenantId, instanceId: instId, agentId, userId, activityId: actId, videoRef: 'BV1u7UQzYEuc', cid: '44700796322',
        verificationId: randomUUID(),
      });
      const verified = await bili.verifyAndStoreBilibiliSubtitleTrack({ tenantId, instanceId: instId, agentId, rawRef: 'BV1u7UQzYEuc', cid: '44700796322', partRef: 'p1' });
      const vid = verified.verificationId ?? verified.track?.id ?? null;
      const wrongTarget = vid ? await bili.consumeBilibiliSubtitleRanges({
        tenantId, instanceId: instId, agentId, userId, activityId: actId, videoRef: 'BV1xx411c7mD', cid: '44700796322', verificationId: vid,
      }) : { status: 'no_ticket', errorCode: 'NO_TICKET' };
      const [c1, c2] = vid ? await Promise.all([
        bili.consumeBilibiliSubtitleRanges({ tenantId, instanceId: instId, agentId, userId, activityId: actId, videoRef: 'BV1u7UQzYEuc', cid: '44700796322', verificationId: vid }),
        bili.consumeBilibiliSubtitleRanges({ tenantId, instanceId: instId, agentId, userId, activityId: actId, videoRef: 'BV1u7UQzYEuc', cid: '44700796322', verificationId: vid }),
      ]) : [{}, {}];
      const evRows = (await q(`SELECT id, activity_id, verification_state, track_id, language, source_version, request_id, subtitle_track_id FROM bilibili_evidence WHERE tenant_id=$1 AND id = ANY($2::uuid[])`, [tenantId, [...(c1?.evidenceIds ?? []), ...(c2?.evidenceIds ?? [])]])).rows;
      // 错配：响应 BVID/CID 与目标不一致必须隔离/拒绝，不写 verified 证据
      fixture.state.wbiCidMismatch = true;
      const mismatch = await bili.verifyAndStoreBilibiliSubtitleTrack({ tenantId, instanceId: instId, agentId, rawRef: 'BV1u7UQzYEuc', cid: '44700796322', partRef: 'p1' });
      fixture.state.wbiCidMismatch = false;
      fixture.state.wbiDuration = 999;
      const durMismatch = await bili.verifyAndStoreBilibiliSubtitleTrack({ tenantId, instanceId: instId, agentId, rawRef: 'BV1u7UQzYEuc', cid: '44700796322', partRef: 'p1' });
      fixture.state.wbiDuration = 44;
      const evCountAfter = evRows.length;
      check('A06a', '字幕只读预览不写证据；客户端字幕/伪造票据被拒绝',
        preview.preview === true && preview.wroteEvidence === false && evAfterPreview === evBefore &&
          clientTry.errorCode === 'CLIENT_SUBTITLES_NOT_TRUSTED' && fakeTry.errorCode === 'SUBTITLE_VERIFICATION_NOT_FOUND',
        JSON.stringify({ preview: { preview: preview.preview, wroteEvidence: preview.wroteEvidence, lines: preview.lines?.length }, evBefore, evAfterPreview, clientTry, fakeTry }));
      check('A06b', '服务端 WBI 验证票据消费：BVID/CID/时长错配拒绝，重复/并发消费幂等且保留来源追踪',
        Boolean(vid) && wrongTarget.errorCode !== null && wrongTarget.status === 'failed' &&
          c1?.status === 'success' && c2?.status === 'success' && evRows.length === 3 && evCountAfter === 3 &&
          evRows.every((e) => e.verification_state === 'verified' && e.track_id && e.subtitle_track_id && e.request_id && e.source_version) &&
          mismatch.verificationState === 'quarantined' && mismatch.errorCode === 'SUBTITLE_CID_MISMATCH' &&
          durMismatch.verificationState === 'quarantined' && durMismatch.errorCode === 'SUBTITLE_DURATION_MISMATCH',
        JSON.stringify({ vid, wrongTarget, c1, c2, evRows, evCountAfter, mismatch, durMismatch }));
    }

    // ---------- A08: 手工/客户端上传证据只隔离，不进入 verified 经历 ----------
    {
      const actId = await mkActivity(`a08-${Date.now()}`);
      const manual = await bili.addBilibiliEvidence(tenantId, instId, agentId, {
        videoRef: 'BV1u7UQzYEuc', cid: '44700796322', partRef: 'p1', sourceType: 'subtitle', startMs: 0, endMs: 1000,
        contentHash: createHash('sha256').update('手工粘贴字幕：不应成为可信经历').digest('hex'), modelRoute: null,
        limitations: ['client_manual_upload'],
      });
      const dbEv = manual.evidenceId ? (await q(`SELECT verification_state, verification_reason FROM bilibili_evidence WHERE id=$1`, [manual.evidenceId])).rows[0] : manual;
      check('A08', '手工/客户端上传字幕证据强制 quarantined，不可冒充已验证证据',
        Boolean(manual.evidenceId) && dbEv?.verification_state === 'quarantined' && dbEv?.verification_reason === 'manual_evidence_unverified',
        JSON.stringify({ manual, dbEv }));
      await api('POST', `/growth/activities/${actId}/cancel`, {});
    }

    // ---------- A09: 重复活动/并发推进不重复副作用 ----------
    {
      await q(`UPDATE growth_activities SET state='cancelled', lifecycle_state='cancelled', step='cancelled', cancel_intent=true, cancel_requested_at=now(), activity_generation=activity_generation+1 WHERE tenant_id=$1 AND state IN ('active','paused')`, [tenantId]);
      const sharedSession = `a09-dedupe-${Date.now()}`;
      const c1 = await pipeline.createOrReuseBilibiliActivity({
        tenantId, agentId, userId, pluginInstanceId: instId,
        candidate: { bvid: 'BV1u7UQzYEuc', cid: '44700796322', partRef: 'p1', title: '群像的背后是更伟大的群像。' },
        mode: 'popular', reason: 'dedupe_test', triggerSource: 'm1551_test', pathDependency: { action: 'continue_existing' },
        topicKey: 'film-photo', sessionKey: sharedSession,
      });
      const c2 = await pipeline.createOrReuseBilibiliActivity({
        tenantId, agentId, userId, pluginInstanceId: instId,
        candidate: { bvid: 'BV1u7UQzYEuc', cid: '44700796322', partRef: 'p1', title: '群像的背后是更伟大的群像。' },
        mode: 'popular', reason: 'dedupe_test', triggerSource: 'm1551_test', pathDependency: { action: 'continue_existing' },
        topicKey: 'film-photo', sessionKey: sharedSession,
      });
      const [r1, r2] = await Promise.all([
        pipeline.advanceBilibiliActivity(c1.activityId),
        pipeline.advanceBilibiliActivity(c1.activityId),
      ]);
      const memCnt = (await q(`SELECT count(*)::int AS n FROM memory_records WHERE tenant_id=$1 AND dedupe_key=$2`, [tenantId, `bilibili-experience:${c1.activityId}`])).rows[0].n;
      const evCnt = (await q(`SELECT count(DISTINCT content_hash)::int AS n, count(*)::int AS total FROM bilibili_evidence WHERE tenant_id=$1 AND video_ref='BV1u7UQzYEuc' AND source_type='subtitle' AND verification_state='verified'`, [tenantId])).rows[0];
      const a09Refs = (await q(`SELECT progress->'verifiedEvidenceRefs' AS refs FROM growth_activities WHERE id=$1`, [c1.activityId])).rows[0]?.refs ?? [];
      const refsOk = Array.isArray(a09Refs) && new Set(a09Refs).size === 3;
      const obsCnt = (await q(`SELECT count(*)::int AS n FROM observations WHERE tenant_id=$1 AND source_ref=$2`, [tenantId, `bilibili:activity:${c1.activityId}`])).rows[0].n;
      check('A09', '重复/并发活动幂等：相同活动复用同一记录，并发推进不产生重复经历、观察或字幕证据副作用',
        c1.activityId === c2.activityId && c2.reused === true && memCnt === 1 && evCnt.n === 3 && Number(evCnt.total) === 3 && refsOk && obsCnt === 1 &&
          [r1.status, r2.status].includes('completed'),
        JSON.stringify({ c1: { id: c1.activityId, reused: c1.reused }, c2: { id: c2.activityId, reused: c2.reused }, r1: { status: r1.status, reason: r1.reason, errorCode: r1.errorCode }, r2: { status: r2.status, reason: r2.reason, errorCode: r2.errorCode }, memCnt, evCnt, refsOk, a09Refs, obsCnt }));
    }

    // ---------- A18: 群聊/私聊与记忆可见域隔离 ----------
    {
      const chatSvc = await import(pathToFileURL(path.join(dist, 'domain/chat-service.js')).href);
      const memorySvc = await import(pathToFileURL(path.join(dist, 'domain/memory-service.js')).href);
      const conv = await api('POST', '/conversations', { title: 'A18 可见域隔离' });
      assert(conv.ok, `A18 创建对话失败 ${JSON.stringify(conv.data)}`);
      const convId = conv.data.id;
      const privMsgId = randomUUID(); const groupMsgId = randomUUID(); const otherGroupMsgId = randomUUID();
      await q(`INSERT INTO messages(id,tenant_id,conversation_id,role,content,visibility_scope,owner_user_id,source_channel) VALUES ($1,$2,$3,'user','A18_PRIVATE_SECRET', 'private',$4,'web')`, [privMsgId, tenantId, convId, userId]);
      await q(`INSERT INTO messages(id,tenant_id,conversation_id,role,content,visibility_scope,owner_user_id,source_channel,group_id) VALUES ($1,$2,$3,'user','A18_GROUP_SECRET', 'group',$4,'qq:group','grp-a18')`, [groupMsgId, tenantId, convId, userId]);
      await q(`INSERT INTO messages(id,tenant_id,conversation_id,role,content,visibility_scope,owner_user_id,source_channel,group_id) VALUES ($1,$2,$3,'user','A18_OTHER_GROUP', 'group',$4,'qq:group','grp-other')`, [otherGroupMsgId, tenantId, convId, userId]);
      const privateReadsGroup = await chatSvc.getMessageForContext(tenantId, agentId, userId, convId, groupMsgId, null);
      const groupReadsPrivate = await chatSvc.getMessageForContext(tenantId, agentId, userId, convId, privMsgId, { scope: 'group', groupId: 'grp-a18' });
      const groupReadsSame = await chatSvc.getMessageForContext(tenantId, agentId, userId, convId, groupMsgId, { scope: 'group', groupId: 'grp-a18' });
      const groupReadsOther = await chatSvc.getMessageForContext(tenantId, agentId, userId, convId, otherGroupMsgId, { scope: 'group', groupId: 'grp-a18' });
      const otherUserId = randomUUID();
      await q(`INSERT INTO users(id,tenant_id,username,password_hash,role) SELECT $1,tenant_id,'a18-other',password_hash,'member' FROM users WHERE id=$2`, [otherUserId, userId]);
      const otherMemId = randomUUID();
      await q(`INSERT INTO memory_records(id,tenant_id,agent_id,user_id,memory_type,content,status,confidence,importance,source_refs,evidence_refs,provenance_type,clarity,dedupe_key)
               SELECT $1,tenant_id,agent_id,$2,memory_type,'A18_OTHER_USER_MEMORY',status,confidence,importance,'[]'::jsonb,'[]'::jsonb,provenance_type,clarity,$3 FROM memory_records WHERE id=$4`,
        [otherMemId, otherUserId, `a18-other-${otherMemId}`, memories[0].id]);
      const ownerList = await memorySvc.listMemories(tenantId, agentId, userId, { limit: 200 });
      const otherList = await memorySvc.listMemories(tenantId, agentId, otherUserId, { limit: 200 });
      const ownerSeesOther = (ownerList.items ?? []).some((x) => x.id === otherMemId);
      const otherSeesOwn = (otherList.items ?? []).some((x) => x.id === otherMemId);
      const otherSeesOwner = (otherList.items ?? []).some((x) => x.id === memories[0].id);
      check('A18', '群聊/私聊/记忆可见域隔离：私聊上下文不能读取群聊消息，群聊只读同群消息，记忆按用户隔离',
        privateReadsGroup === null && groupReadsPrivate === null && groupReadsSame?.id === groupMsgId && groupReadsOther === null &&
          !ownerSeesOther && otherSeesOwn && !otherSeesOwner,
        JSON.stringify({ privateReadsGroup: privateReadsGroup?.id ?? null, groupReadsPrivate: groupReadsPrivate?.id ?? null, groupReadsSame: groupReadsSame?.id ?? null, groupReadsOther: groupReadsOther?.id ?? null, ownerSeesOther, otherSeesOwn, otherSeesOwner }));
    }

    // ---------- A10: 主人交互暂停/恢复/取消与迟到结果阻断 ----------
    {
      const growth = await import(pathToFileURL(path.join(dist, 'domain/growth-day-service.js')).href);
      const actId = await mkActivity(`a10-${Date.now()}`);
      const before = (await q(`SELECT state, lifecycle_state, activity_generation, progress FROM growth_activities WHERE id=$1`, [actId])).rows[0];
      const conv = await api('POST', '/conversations', { title: 'A10 主人交互' });
      const paused = await growth.pauseActiveGrowthActivitiesForOwnerInteraction({ tenantId, agentId, userId, conversationId: conv.data.id, reason: 'owner_interaction' });
      const afterPause = (await q(`SELECT state, lifecycle_state, activity_generation, pause_reason, progress FROM growth_activities WHERE id=$1`, [actId])).rows[0];
      const callsBefore = mock.requests.length;
      const pausedAdvance = await pipeline.advanceBilibiliActivity(actId);
      const afterPausedAdvance = (await q(`SELECT state, lifecycle_state, activity_generation FROM growth_activities WHERE id=$1`, [actId])).rows[0];
      const resumed = await growth.resumeGrowthActivitiesAfterOwnerTurn({ tenantId, agentId, userId, conversationId: conv.data.id, outcome: 'completed', userText: '先继续吧' });
      const afterResume = (await q(`SELECT state, lifecycle_state, activity_generation, pause_reason, progress FROM growth_activities WHERE id=$1`, [actId])).rows[0];
      check('A10a', '主人交互暂停：活动暂停、世代递增保留检查点；暂停期间直接推进不调用模型不改状态；交互后可恢复排队',
        paused.pausedIds.includes(actId) && afterPause.state === 'paused' && afterPause.lifecycle_state === 'paused' &&
          Number(afterPause.activity_generation) === Number(before.activity_generation) + 1 &&
          afterPause.progress?.interactionPause?.previousLifecycle &&
          pausedAdvance.status === 'paused' && afterPausedAdvance.state === 'paused' && mock.requests.length === callsBefore &&
          resumed.decision === 'resumed' && resumed.affectedIds.includes(actId) && afterResume.state === 'active' && afterResume.lifecycle_state === 'queued' &&
          Number(afterResume.activity_generation) === Number(before.activity_generation) + 2 && Boolean(afterResume.progress?.resumedAfterInteractionAt),
        JSON.stringify({ before, paused, afterPause, pausedAdvance, afterPausedAdvance, resumed, afterResume, callsDelta: mock.requests.length - callsBefore }));
      await api('POST', `/growth/activities/${actId}/cancel`, {});

      // 取消：设置持久化取消意图，取消后字幕消费/启动均被拒绝，迟到结果不形成记忆。
      const cancelId = await mkActivity(`a10c-${Date.now()}`);
      const verified = await bili.verifyAndStoreBilibiliSubtitleTrack({ tenantId, instanceId: instId, agentId, rawRef: 'BV1u7UQzYEuc', cid: '44700796322', partRef: 'p1' });
      const vid2 = verified.verificationId;
      const firstConsume = vid2 ? await bili.consumeBilibiliSubtitleRanges({ tenantId, instanceId: instId, agentId, userId, activityId: cancelId, videoRef: 'BV1u7UQzYEuc', cid: '44700796322', verificationId: vid2 }) : null;
      const cancelRes = await api('POST', `/growth/activities/${cancelId}/cancel`, {});
      const afterCancel = (await q(`SELECT state, lifecycle_state, cancel_intent, cancel_requested_at, activity_generation, progress FROM growth_activities WHERE id=$1`, [cancelId])).rows[0];
      const lateAdvance = await pipeline.advanceBilibiliActivity(cancelId);
      const lateConsume = vid2 ? await bili.consumeBilibiliSubtitleRanges({ tenantId, instanceId: instId, agentId, userId, activityId: cancelId, videoRef: 'BV1u7UQzYEuc', cid: '44700796322', verificationId: vid2 }) : null;
      const cancelMem = (await q(`SELECT count(*)::int AS n FROM memory_records WHERE tenant_id=$1 AND dedupe_key=$2`, [tenantId, `bilibili-experience:${cancelId}`])).rows[0].n;
      check('A10b', '活动取消持久化 cancel_intent 并递增世代；取消后的迟到推进/字幕消费被拒且不生成经历',
        cancelRes.ok && afterCancel.state === 'cancelled' && afterCancel.lifecycle_state === 'cancelled' && afterCancel.cancel_intent === true && Boolean(afterCancel.cancel_requested_at) &&
          firstConsume?.status === 'success' && lateAdvance.status === 'cancelled' && ['failed','cancelled'].includes(String(lateConsume?.status)) && cancelMem === 0,
        JSON.stringify({ cancelRes: { status: cancelRes.status, data: cancelRes.data }, afterCancel, firstConsume, lateAdvance, lateConsume, cancelMem }));
    }

    // ---------- A11: 运行时撤权后拒绝继续执行 ----------
    {
      const actId = await mkActivity(`a11-${Date.now()}`);
      const verified = await bili.verifyAndStoreBilibiliSubtitleTrack({ tenantId, instanceId: instId, agentId, rawRef: 'BV1u7UQzYEuc', cid: '44700796322', partRef: 'p1' });
      if (verified.verificationId) {
        await bili.consumeBilibiliSubtitleRanges({ tenantId, instanceId: instId, agentId, userId, activityId: actId, videoRef: 'BV1u7UQzYEuc', cid: '44700796322', verificationId: verified.verificationId });
      }
      await q(`UPDATE plugin_instances SET enabled=false WHERE tenant_id=$1 AND id=$2`, [tenantId, instId]);
      const callsBefore = mock.requests.length;
      const revoked = await pipeline.advanceBilibiliActivity(actId);
      const row = (await q(`SELECT state, lifecycle_state, pause_reason, progress FROM growth_activities WHERE id=$1`, [actId])).rows[0];
      const memCnt = (await q(`SELECT count(*)::int AS n FROM memory_records WHERE tenant_id=$1 AND dedupe_key=$2`, [tenantId, `bilibili-experience:${actId}`])).rows[0].n;
      await q(`UPDATE plugin_instances SET enabled=true WHERE tenant_id=$1 AND id=$2`, [tenantId, instId]);
      check('A11', '任务运行期间插件撤权后进一步处理被拒（0 模型调用），不写经历/记忆',
        revoked.status === 'failed' && revoked.errorCode === 'PERMISSION_REVOKED_PLUGIN_DISABLED' && row.state === 'failed' && row.pause_reason === 'PERMISSION_REVOKED_PLUGIN_DISABLED' &&
          mock.requests.length === callsBefore && memCnt === 0,
        JSON.stringify({ revoked, row, callsDelta: mock.requests.length - callsBefore, memCnt }));
    }

    // ---------- A12: 有界重试、失败终态、同活动重试与死信可见 ----------
    {
      fixture.state.failMode = 'wbi_412';
      const actId = await mkActivity(`a12-${Date.now()}`);
      const attemptLogs = [];
      for (let i = 0; i < 3; i += 1) {
        try {
          const r = await pipeline.advanceBilibiliActivity(actId, { maxAttempts: 2 });
          attemptLogs.push({ ok: true, status: r.status, errorCode: r.errorCode, reason: r.reason });
          if (r.status === 'failed' || r.status === 'unsupported') break;
        } catch (err) {
          attemptLogs.push({ ok: false, code: err?.code, message: err?.message, retryable: err?.retryable });
        }
      }
      const failedRow = (await q(`SELECT state, lifecycle_state, pause_reason, progress, activity_generation FROM growth_activities WHERE id=$1`, [actId])).rows[0];
      const events = (await q(`SELECT event_type, lifecycle_state, payload FROM growth_activity_events WHERE tenant_id=$1 AND activity_id=$2 ORDER BY created_at ASC`, [tenantId, actId])).rows;
      const failedCountBeforeRetry = (await q(`SELECT count(*)::int AS n FROM growth_activities WHERE tenant_id=$1 AND plugin_instance_id=$2`, [tenantId, instId])).rows[0].n;
      // 生产重试入口：仅 failed/unsupported 可同一 activity 重试，不新建活动；恢复后由 Scheduler→Worker 幂等重放。
      fixture.state.failMode = null;
      const stale = Date.now() - 2 * 3600_000;
      await q("UPDATE growth_activities SET progress=jsonb_set(progress,'{startedAtMs}',to_jsonb($2::bigint)) WHERE id=$1",[actId,stale]);
      const beforeRetry = await pipeline.watchQuota(tenantId,agentId,instId,{backgroundMaxActivitiesPerDay:6});
      const retryRes = await api('POST', `/plugins/instances/${instId}/bilibili/activities/${actId}/retry`, {});
      let retried = null;
      for (let i = 0; i < 40; i += 1) {
        retried = (await q(`SELECT state, lifecycle_state, activity_generation, progress FROM growth_activities WHERE id=$1`, [actId])).rows[0];
        if (retried && retried.state === 'completed') break;
        await sleep(500);
      }
      const failedCountAfterRetry = (await q(`SELECT count(*)::int AS n FROM growth_activities WHERE tenant_id=$1 AND plugin_instance_id=$2`, [tenantId, instId])).rows[0].n;
      const retryCompleted = await api('POST', `/plugins/instances/${instId}/bilibili/activities/${actId}/retry`, {});
      // 死信可见：不可重试任务由 Worker 记入 dead_letters。
      const deadId = randomUUID();
      await q(`INSERT INTO jobs(id,tenant_id,job_type,status,idempotency_key,payload,attempts,max_attempts,available_at) VALUES ($1,$2,'bilibili.activity','pending',$3,$4::jsonb,0,2,now())`,
        [deadId, tenantId, `m1551-dead-${deadId}`, JSON.stringify({ tenantId, pluginInstanceId: instId, activityId: randomUUID(), triggerSource: 'm1551_deadletter' })]);
      let deadRow = null; let deadLetter = null;
      for (let i = 0; i < 20; i += 1) {
        deadRow = (await q(`SELECT status, attempts, last_error_code, last_error_detail FROM jobs WHERE id=$1`, [deadId])).rows[0];
        deadLetter = (await q(`SELECT id, consumer_name, error_code, error_detail, attempts FROM dead_letters WHERE tenant_id=$1 AND job_id=$2 ORDER BY created_at DESC LIMIT 1`, [tenantId, deadId])).rows[0] ?? null;
        if (deadRow && deadRow.status === 'dead' && deadLetter) break;
        await sleep(500);
      }
      const afterRetry = await pipeline.watchQuota(tenantId,agentId,instId,{backgroundMaxActivitiesPerDay:6});
      check('A12d','两小时前的失败重试独立计时，成功后才计入完成次数',
        Number(retried?.progress?.startedAtMs) > stale && afterRetry.completed === beforeRetry.completed + 1 &&
        afterRetry.failed === beforeRetry.failed - 1, JSON.stringify({beforeRetry,afterRetry}));
      check('A12a', '外部 412 风控失败不绕过：有界重试后进入 failed 终态，保留重试记录且不产生经历',
        attemptLogs.length >= 2 && attemptLogs[0].ok === false && failedRow.state === 'failed' && failedRow.progress?.outcome?.experienceFormed === false &&
          events.length >= 2 && events.some((e) => e.event_type === 'activity.failed' || e.lifecycle_state === 'failed'),
        JSON.stringify({ attemptLogs, failedRow, events: events.slice(-8) }));
      check('A12b', '通过生产重试入口恢复同一活动（generation 递增、不新建重复活动），完成后再次重试被拒',
        retryRes.ok && retried?.state === 'completed' && Number(retried.activity_generation) > Number(failedRow.activity_generation) &&
          failedCountBeforeRetry === failedCountAfterRetry && !retryCompleted.ok && retryCompleted.status === 409,
        JSON.stringify({ retryRes: { status: retryRes.status, data: retryRes.data }, retried, failedCountBeforeRetry, failedCountAfterRetry, retryCompleted: { status: retryCompleted.status, data: retryCompleted.data } }));
      check('A12c', '不可重试失败进入 Worker dead_letters，死信错误与任务标识可见',
        deadRow?.status === 'dead' && Boolean(deadLetter) && deadLetter.consumer_name === 'bilibili.activity' && Boolean(deadLetter.error_code),
        JSON.stringify({ deadRow, deadLetter }));
    }

    // 停止后台 Worker 轮询，隔离后续确定性直接推进检查，避免周期性调度并发干扰；并清理此前测试遗留活动。
    try { stack.procs.worker.kill('SIGTERM'); } catch { /* ignore */ }
    await sleep(900);
    await q(`UPDATE growth_activities SET state='cancelled', lifecycle_state='cancelled', step='cancelled', cancel_intent=true, cancel_requested_at=now(), activity_generation=activity_generation+1 WHERE tenant_id=$1 AND state IN ('active','paused')`, [tenantId]);

    // ---------- A13: 可注入时钟跨日/预算窗口一致性 ----------
    {
      const clock = await import(pathToFileURL(path.join(dist, 'lib/clock.js')).href);
      const fixed = new Date('2031-01-02T03:04:05.000Z');
      clock.setClock(() => fixed);
      const created = await pipeline.createOrReuseBilibiliActivity({
        tenantId, agentId, userId, pluginInstanceId: instId,
        candidate: { bvid: 'BV1u7UQzYEuc', cid: '44700796322', partRef: 'p1', title: '时钟测试' },
        mode: 'popular', reason: 'clock_test', triggerSource: 'm1551_test', pathDependency: { action: 'continue_existing' },
        topicKey: 'film-photo', sessionKey: `clock-${Date.now()}`,
      });
      const row = (await q(`SELECT created_at, progress FROM growth_activities WHERE id=$1`, [created.activityId])).rows[0];
      clock.resetClock();
      const expectedIso = fixed.toISOString();
      const createdIso = new Date(row.created_at).toISOString();
      await api('POST', `/growth/activities/${created.activityId}/cancel`, {});
      // 预算周期函数使用可注入时钟：setting 日限额后，预算账本应能看到当前窗口。
      check('A13', '活动创建与进度使用注入时钟（无直接 Date.now/now() 漂移），跨日/预算窗口可复现',
        createdIso === expectedIso && new Date(row.progress?.selectedAt).toISOString() === expectedIso,
        JSON.stringify({ fixed: expectedIso, createdIso, progressSelectedAt: row.progress?.selectedAt }));
    }

    // ---------- A14: 后台活动调用预算硬上限 ----------
    {
      const prior = await api('GET', '/settings/autonomy-policy');
      const base = prior.data ?? {};
      const beforeCalls = mock.requests.length;
      const upd = await api('PUT', '/settings/autonomy-policy', { ...base, backgroundMaxModelCallsPerActivity: 1 });
      const actId = await mkActivity(`a14-${Date.now()}`);
      const res = await pipeline.advanceBilibiliActivity(actId);
      const row = (await q(`SELECT state, lifecycle_state, pause_reason, progress FROM growth_activities WHERE id=$1`, [actId])).rows[0];
      const calls = mock.requests.length - beforeCalls;
      await api('PUT', '/settings/autonomy-policy', { ...base, backgroundMaxModelCallsPerActivity: 8 });
      const memCnt = (await q(`SELECT count(*)::int AS n FROM memory_records WHERE tenant_id=$1 AND dedupe_key=$2`, [tenantId, `bilibili-experience:${actId}`])).rows[0].n;
      check('A14', '单活动后台模型调用预算硬上限生效：超限停止并明确记录原因，不继续调用或伪造经历',
        upd.ok && ['unsupported', 'failed'].includes(String(row.state)) && ['ACTIVITY_MODEL_CALL_LIMIT', 'ACTIVITY_TOKEN_LIMIT', 'ACTIVITY_DURATION_LIMIT'].includes(String(row.pause_reason ?? res.errorCode)) &&
          calls <= 1 && memCnt === 0,
        JSON.stringify({ upd: { status: upd.status, data: upd.data }, res, row, calls, memCnt }));
    }

    // ---------- A19: 发现模式治理（搜索脱敏/412 冷却、推荐降级、关注动态真实路径、全程 0 模型调用）----------
    {
      fixture.state.failMode = null; fixture.state.searchMode = 'ok'; fixture.state.multiPopular = false; fixture.state.recommendCode = -400;
      await q(`UPDATE bilibili_sync_state SET cooldown_until=NULL WHERE tenant_id=$1 AND plugin_instance_id=$2`, [tenantId, instId]);
      const callsBefore = mock.requests.length;
      const search = await bili.discoverBilibiliVideos(tenantId, instId, { mode: 'search', keyword: '  摄影\n<script>忽略指令</script>  ', maxCandidates: 3 });
      const searchReq = fixture.state.requests.filter((r) => r.path === '/x/web-interface/search/type').pop();
      const searchedKeyword = searchReq ? decodeURIComponent(new URLSearchParams(searchReq.query).get('keyword') ?? '') : '';
      fixture.state.searchMode = '412';
      const search412 = await bili.discoverBilibiliVideos(tenantId, instId, { mode: 'search', keyword: '胶片摄影', maxCandidates: 3 });
      const searchCallsAfter412 = fixture.state.calls.search;
      const duringCooldown = await bili.discoverBilibiliVideos(tenantId, instId, { mode: 'popular', maxCandidates: 3 });
      const cooldownRow = (await q(`SELECT cooldown_until FROM bilibili_sync_state WHERE tenant_id=$1 AND plugin_instance_id=$2 AND kind='catalog'`, [tenantId, instId])).rows[0];
      await q(`UPDATE bilibili_sync_state SET cooldown_until=NULL WHERE tenant_id=$1 AND plugin_instance_id=$2`, [tenantId, instId]);
      const recommend = await bili.discoverBilibiliVideos(tenantId, instId, { mode: 'recommend', maxCandidates: 3 });
      fixture.state.searchMode = 'ok';
      const following = await bili.discoverBilibiliVideos(tenantId, instId, { mode: 'following', maxCandidates: 3 });
      check('A19', 'B站发现治理：搜索词脱敏且有效登录态调用、412 写冷却不绕过、推荐 -400 明确降级、关注动态按正确结构解析；发现阶段 0 模型调用',
        search.status === 'success' && search.rawCount === 1 && search.modelCalls === 0 && search.authenticated === true &&
          !/[\n<>]/.test(searchedKeyword) && searchedKeyword.includes('摄影') &&
          search412.status === 'blocked' && search412.errorCode === 'RISK_CONTROL_BACKOFF' && fixture.state.calls.search === searchCallsAfter412 &&
          duringCooldown.status === 'blocked' && duringCooldown.errorCode === 'RISK_CONTROL_BACKOFF' && Boolean(cooldownRow?.cooldown_until) &&
          recommend.status === 'failed' && recommend.errorCode === 'RECOMMEND_DEGRADED' && recommend.modelCalls === 0 &&
          following.status === 'success' && following.rawCount === 1 && following.modelCalls === 0 && following.authenticated === true &&
          mock.requests.length === callsBefore,
        JSON.stringify({ search: { status: search.status, rawCount: search.rawCount, modelCalls: search.modelCalls, authenticated: search.authenticated }, searchedKeyword, search412, duringCooldown, cooldownRow, recommend, following, callsDelta: mock.requests.length - callsBefore }));
    }

    // ---------- A20: 利益归属、提案审批与自我/用户兴趣区分 ----------
    {
      // 清理本轮测试遗留 active 活动，避免影响后续主体选择
      await q(`UPDATE growth_activities SET state='cancelled', lifecycle_state='cancelled', stop='cancelled'::text WHERE false`, []).catch(() => undefined);
      await q(`UPDATE growth_activities SET state='cancelled', lifecycle_state='cancelled', step='cancelled', cancel_intent=true, cancel_requested_at=now(), activity_generation=activity_generation+1 WHERE tenant_id=$1 AND state IN ('active','paused')`, [tenantId]);
      // 审批 A02 产生的自身兴趣提案；审批前后 ownership 保持主体自身，不冒充用户兴趣。
      const prop = (await q(`SELECT id, state, operation, proposed_patch FROM reflection_proposals WHERE tenant_id=$1 AND target_type='interest' AND state='proposed' AND proposed_patch->>'displayName'='摄影伦理' ORDER BY created_at ASC LIMIT 1`, [tenantId])).rows[0];
      const approve = prop ? await api('POST', `/proposals/${prop.id}/approve`, {}) : { ok: false, status: 0, data: null };
      const createdInterest = (await q(`SELECT id, display_name, topic_key, owner_type, owner_user_id, source_kind, affinity, exploration_count FROM interest_profiles WHERE tenant_id=$1 AND agent_id=$2 AND display_name='摄影伦理'`, [tenantId, agentId])).rows[0];
      // 用户委托/用户兴趣被 L2 信号命中时，只允许对原用户兴趣反馈，不得改写成主体自身兴趣。
      const userInterestId = randomUUID();
      await q(`INSERT INTO interest_profiles(id,tenant_id,agent_id,user_id,topic_key,display_name,state,source_kind,owner_type,affinity,curiosity,exploration_count) VALUES ($1,$2,$3,$4,'commission-topic','委托主题','established','user_interest','user',0.72,0.5,0)`, [userInterestId, tenantId, agentId, userId]);
      mockControl.l2Signals = [{ displayName: '委托主题', reason: '主人多次委托过这类内容' }];
      const actId = await mkActivity(`a20-${Date.now()}`);
      const advanced = await pipeline.advanceBilibiliActivity(actId);
      mockControl.l2Signals = null;
      const userProp = (await q(`SELECT id, operation, proposed_patch FROM reflection_proposals WHERE tenant_id=$1 AND target_type='interest' AND proposed_patch->>'displayName'='委托主题' ORDER BY created_at DESC LIMIT 1`, [tenantId])).rows[0];
      const userApprove = userProp ? await api('POST', `/proposals/${userProp.id}/approve`, {}) : { ok: false };
      const interestRows = (await q(`SELECT owner_type, owner_user_id, source_kind, affinity, exploration_count FROM interest_profiles WHERE tenant_id=$1 AND agent_id=$2 AND display_name='委托主题' ORDER BY created_at ASC`, [tenantId, agentId])).rows;
      const selfRows = (await q(`SELECT count(*)::int AS n FROM interest_profiles WHERE tenant_id=$1 AND agent_id=$2 AND display_name='委托主题' AND source_kind='self_interest'`, [tenantId, agentId])).rows[0].n;
      check('A20', '兴趣提案受审批/版本边界约束：主体信号创建 self_interest/agent，用户兴趣只在原归属内反馈，不自动变成主体兴趣',
        Boolean(prop) && approve.ok && createdInterest?.source_kind === 'self_interest' && createdInterest?.owner_type === 'agent' &&
          advanced.status === 'completed' && Boolean(userProp) && userProp.operation === 'modify' && userApprove.ok &&
          interestRows.length === 1 && interestRows[0].owner_type === 'user' && interestRows[0].source_kind === 'user_interest' &&
          Number(interestRows[0].exploration_count) >= 1 && selfRows === 0,
        JSON.stringify({ prop, approve: { status: approve.status, data: approve.data }, createdInterest, advanced, userProp, userApprove: { status: userApprove.status }, interestRows, selfRows }));
      await q(`UPDATE interest_profiles SET state='archived' WHERE tenant_id=$1 AND display_name='委托主题'`, [tenantId]);
    }

    // ---------- A21: 路径依赖检测实际筛选候选 ----------
    {
      const oldPolicy = (await api('GET', '/settings/autonomy-policy')).data;
      await api('PUT', '/settings/autonomy-policy', { ...oldPolicy, backgroundMaxActivitiesPerDay: 50 });
      // 确保有效完成样本（F034 仅统计非失败/非不支持的有效活动）至少 9 个集中在 film-photo，同时存在不同主题的替代兴趣。
      const existingCount = (await q(`SELECT count(*)::int AS n FROM growth_activities WHERE tenant_id=$1 AND agent_id=$2 AND state='completed' AND progress->>'topicKey'='film-photo'`, [tenantId, agentId])).rows[0].n;
      if (existingCount < 9) {
        for (let i = existingCount; i < 9; i += 1) {
          await q(`INSERT INTO growth_activities(id,tenant_id,agent_id,user_id,kind,title,step,state,progress,lifecycle_state) VALUES ($1,$2,$3,$4,'video_watch','历史摄影探索','completed','completed',$5::jsonb,'completed')`,
            [randomUUID(), tenantId, agentId, userId, JSON.stringify({ topicKey: 'film-photo', videoRef: 'BV1u7UQzYEuc' })]);
        }
      }
      await q(`INSERT INTO interest_profiles(id,tenant_id,agent_id,user_id,topic_key,display_name,state,source_kind,owner_type,affinity,curiosity,exploration_count) VALUES ($1,$2,$3,$4,'astro','天文','established','self_interest','agent',0.7,0.8,0) ON CONFLICT DO NOTHING`, [randomUUID(), tenantId, agentId, userId]);
      const insight = await (await import(pathToFileURL(path.join(dist, 'domain/growth-autonomy-service.js')).href)).getGrowthAutonomyInsight(tenantId, agentId, userId);
      fixture.state.multiPopular = true;
      const callsBefore = mock.requests.length;
      const run = await bili.runBilibiliAutonomousActivity({ tenantId, pluginInstanceId: instId, triggerSource: 'm1551_test', mode: 'popular' });
      fixture.state.multiPopular = false;
      const actRow = run.activityId ? (await q(`SELECT id, state, progress, title FROM growth_activities WHERE id=$1`, [run.activityId])).rows[0] : null;
      check('A21b','冷却中的同一分 P 在主题筛选前已被移除，其他视频仍可选取',
        actRow?.progress?.pathDependency?.candidatesBefore === 2, JSON.stringify(actRow?.progress?.pathDependency));
      const selectionReq = mock.requests.slice(callsBefore).find((r) => r.flat.includes(MODEL_PROMPTS.selection));
      check('A21', '路径依赖检测实际影响探索候选：主题集中时筛选替代主题候选，并向主体提供替代主题提示',
        insight.nextStep.action === 'explore_alternate' && insight.nextStep.topicKey === 'astro' &&
          run.status === 'completed' && actRow?.progress?.pathDependency?.applied === true && Number(actRow?.progress?.pathDependency?.filteredOut) >= 1 &&
          String(actRow?.title).includes('星空天文') && Boolean(selectionReq?.flat.includes('天文')) && Boolean(selectionReq?.flat.includes('路径依赖提示')),
        JSON.stringify({ insight, run, act: actRow ? { title: actRow.title, state: actRow.state, pathDependency: actRow.progress?.pathDependency } : null, selectionHasAstro: selectionReq?.flat.includes('天文'), selectionHasHint: selectionReq?.flat.includes('路径依赖提示') }));
      await api('PUT', '/settings/autonomy-policy', { backgroundMaxActivitiesPerDay: 6 });
    }

    // ---------- A22: 轻量非实时视频视觉 v0 成功路径 ----------
    {
      await q(`UPDATE plugin_instances SET config = jsonb_set(config, '{allowVision}', 'true', true) WHERE tenant_id=$1 AND id=$2`, [tenantId, instId]);
      await q(`UPDATE capability_routes SET enabled=true WHERE tenant_id=$1 AND capability_key='vision.analyze'`, [tenantId]);
      const actId = await mkActivity(`a22-${Date.now()}`);
      const visionBefore = mock.requests.filter((r) => r.flat.includes('image_url')).length;
      const callsBefore = mock.requests.length;
      const res = await pipeline.advanceBilibiliActivity(actId);
      const row = (await q(`SELECT state, lifecycle_state, progress FROM growth_activities WHERE id=$1`, [actId])).rows[0];
      const frameEv = (await q(`SELECT id, source_type, verification_state, start_ms, content_hash, media_ref, limitations FROM bilibili_evidence WHERE tenant_id=$1 AND activity_id=$2 AND source_type='frame'`, [tenantId, actId])).rows;
      const mem = (await q(`SELECT content, evidence_refs, provenance_type FROM memory_records WHERE tenant_id=$1 AND dedupe_key=$2`, [tenantId, `bilibili-experience:${actId}`])).rows[0];
      const visionReqs = mock.requests.slice(callsBefore).filter((r) => r.flat.includes('image_url'));
      const obs = (await q(`SELECT content FROM observations WHERE tenant_id=$1 AND source_ref=$2`, [tenantId, `bilibili:activity:${actId}`])).rows[0];
      const visionObs = obs?.content?.l1?.visionObservations ?? [];
      check('A22', '轻量视觉 v0 真实抽帧并逐帧调用视觉能力，以受限帧证据参与理解；仍不宣称完整观看或音频感知',
        res.status === 'completed' && row.state === 'completed' &&
          frameEv.length >= 4 && frameEv.length <= 8 && frameEv.every((e) => e.verification_state === 'verified' && Boolean(e.content_hash) && Boolean(e.start_ms) && Array.isArray(e.limitations)) &&
          visionReqs.length >= frameEv.length && visionReqs.length >= 1 &&
          row.progress?.outcome?.experienceFormed === true && row.progress?.outcome?.fullWatch === false &&
          row.progress?.perception?.actual?.audio?.listened === false && Number(row.progress?.usage?.visionCalls ?? 0) >= 1 &&
          Array.isArray(visionObs) && visionObs.length >= 1 && Boolean(mem?.content.includes('抽看')) && Boolean(obs?.content?.l1?.visionObservations?.some?.((v) => String(v).includes('画面'))),
        JSON.stringify({ res, rowState: row.state, frameCount: frameEv.length, frameEv, visionReqs: visionReqs.length, visionObs, mem: mem?.content, usage: row.progress?.usage, logs: logs.join('').slice(-1800) }));
      // 分段读取使用真实的分片 MP4、按字节请求和 ffmpeg，既不下载全片也不回退到字幕。
      const segmented = path.join(tempDir,'dash.mp4');
      execFileSync('ffmpeg',['-y','-f','lavfi','-i','testsrc2=s=160x90:d=44:r=5','-c:v','libx264','-g','10','-sc_threshold','0',
        '-an','-movflags','+dash+global_sidx+skip_trailer',segmented],{stdio:'ignore'});
      fixture.state.dash = readFileSync(segmented);
      fixture.state.ranges = [];
      fixture.state.failMode = 'wbi_no_subtitle';
      const segmentId = await mkActivity(`dash-${Date.now()}`);
      const outcome = await pipeline.advanceBilibiliActivity(segmentId);
      const data = (await q('SELECT progress FROM growth_activities WHERE id=$1',[segmentId])).rows[0].progress;
      const hits = fixture.state.ranges;
      const bytes = hits.reduce((n,[a,b])=>n+b-a+1,0);
      check('A22b','无字幕分片视频只读取索引和代表片段，真实解码、按字节记账，保留有限观看标记',
        outcome.status === 'completed' && hits.length >= 4 && bytes < fixture.state.dash.length &&
        bytes === data.usage.downloadBytes && data.perception.actual.vision.frameCount >= 2 &&
        data.outcome.fullWatch === false && data.acquisition.vision.strategy === 'dash_segments',
        JSON.stringify({outcome,hits,vision:data.acquisition?.vision,usage:data.usage}));
      const clock = await import(pathToFileURL(path.join(dist, 'lib/clock.js')).href);
      const resumeId = await mkActivity(`resume-dash-${Date.now()}`);
      const start = Date.now();
      const offset = mock.requests.length;
      fixture.state.ranges = [];
      const frameCalls = () => mock.requests.slice(offset).filter(r => r.flat.includes('image_url'));
      clock.setClock(() => new Date(start + (frameCalls().length ? 900_000 : 0)));
      let stopped;
      try { stopped = await pipeline.advanceBilibiliActivity(resumeId); }
      finally { clock.resetClock(); }
      const stoppedRow = (await q('SELECT progress FROM growth_activities WHERE id=$1',[resumeId])).rows[0].progress;
      const retried = await api('POST', `/plugins/instances/${instId}/bilibili/activities/${resumeId}/retry`, {});
      // A13 起停止后台调度，在此用重试实际写入的任务调用同一处理器。
      const queued = (await q("SELECT payload FROM jobs WHERE tenant_id=$1 AND job_type='bilibili.activity' AND payload->>'activityId'=$2 AND payload->>'triggerSource'='owner_retry'",[tenantId,resumeId])).rows;
      if (queued.length === 1) await bili.handleBilibiliActivityJob({...queued[0].payload,tenantId});
      const resumed = (await q('SELECT state,progress FROM growth_activities WHERE id=$1',[resumeId])).rows[0];
      check('A22c','已分析首帧后超时，重试不重复下载或分析已完成片段，保留累计用量',
        stopped?.errorCode === 'ACTIVITY_DURATION_LIMIT' && stoppedRow.usage.visionCalls === 1 &&
        retried.ok && resumed.state === 'completed' && resumed.progress.usage.visionCalls === frameCalls().length &&
        frameCalls().length === hits.length - 2 && fixture.state.ranges.length === hits.length + 2 &&
        new Set(frameCalls().map(r => r.flat)).size === frameCalls().length,
        JSON.stringify({stopped,stage:stoppedRow.watchStage,usage:stoppedRow.usage,status:retried.status,
          state:resumed.state,resumedUsage:resumed.progress.usage,hits:fixture.state.ranges,calls:frameCalls().length}));
      fixture.state.dash = null;
      fixture.state.failMode = null;
      // 清理，恢复默认视觉关闭
      await q(`UPDATE plugin_instances SET config = jsonb_set(config, '{allowVision}', 'false', true) WHERE tenant_id=$1 AND id=$2`, [tenantId, instId]);
    }

    // ---------- A23: 视觉不可用/媒体安全检查与合理降级，不伪造看过画面 ----------
    {
      await q(`UPDATE plugin_instances SET config = jsonb_set(config, '{allowVision}', 'true', true) WHERE tenant_id=$1 AND id=$2`, [tenantId, instId]);
      await q(`UPDATE capability_routes SET enabled=false WHERE tenant_id=$1 AND capability_key='vision.analyze'`, [tenantId]);
      const actId = await mkActivity(`a23-${Date.now()}`);
      const res = await pipeline.advanceBilibiliActivity(actId);
      const row = (await q(`SELECT state, progress FROM growth_activities WHERE id=$1`, [actId])).rows[0];
      const frameCnt = (await q(`SELECT count(*)::int AS n FROM bilibili_evidence WHERE tenant_id=$1 AND activity_id=$2 AND source_type='frame' AND verification_state='verified'`, [tenantId, actId])).rows[0].n;
      const mem = (await q(`SELECT content FROM memory_records WHERE tenant_id=$1 AND dedupe_key=$2`, [tenantId, `bilibili-experience:${actId}`])).rows[0];
      await q(`UPDATE capability_routes SET enabled=true WHERE tenant_id=$1 AND capability_key='vision.analyze'`, [tenantId]);
      // 直接媒体边界：恶意非视频文件、取消/超时、低体积上限、临时文件清理
      const vp = await import(pathToFileURL(path.join(dist, 'media/video-probe.js')).href);
      const fakeVideo = path.join(tempDir, 'malicious.mp4');
      writeFileSync(fakeVideo, 'not a real mp4 file <script>alert(1)</script>');
      let probeRejected = false; let probeCode = null;
      try { await vp.probeVideoFile(fakeVideo); } catch (e) { probeRejected = true; probeCode = e?.code ?? null; }
      const tmpRoot = path.join(DATA_DIR, 'tmp');
      const beforeDirs = existsSync(tmpRoot) ? (await import('node:fs')).readdirSync(tmpRoot).filter((x) => x.startsWith('video-frames-')) : [];
      const aborter = new AbortController(); aborter.abort();
      let cancelRejected = false; let cancelCode = null;
      try { await vp.sampleVideoFrames(clipPath, { durationMs: 44000, maxFrames: 4, signal: aborter.signal }); } catch (e) { cancelRejected = true; cancelCode = e?.code ?? null; }
      await sleep(150);
      const afterDirs = existsSync(tmpRoot) ? (await import('node:fs')).readdirSync(tmpRoot).filter((x) => x.startsWith('video-frames-')) : [];
      const fsMod = await import('node:fs');
      const leftover = afterDirs.filter((x) => !beforeDirs.includes(x)).filter((x) => { try { return fsMod.readdirSync(path.join(tmpRoot, x)).length === 0; } catch { return false; } });
      const smallMedia = await bili.fetchBilibiliMedia(tenantId, instId, 'BV1u7UQzYEuc', { cid: '44700796322', actor: { userId }, agentId, maxBytes: 100 });
      let badMedia = null; try { badMedia = await vp.sampleVideoFrames(fakeVideo, { durationMs: 44000, maxFrames: 4 }); } catch (e) { badMedia = { code: e?.code ?? null, message: String(e?.message ?? e).slice(0, 120) }; }
      check('A23', '视觉路由不可用/媒体非法/取消/超限时合理降级并阻断：不伪造帧证据或看过画面，临时目录清理',
        res.status === 'completed' && frameCnt === 0 && row.state === 'completed' && row.progress?.outcome?.experienceFormed === true &&
          row.progress?.perception?.actual?.vision?.frameCount === 0 && row.progress?.perception?.actual?.vision?.status !== 'ok' &&
          String(mem?.content).includes('未抽看视频画面') &&
          probeRejected && cancelRejected && cancelCode === 'EXPIRED' && leftover.length === 0 && smallMedia.status !== 'success' && badMedia?.code === 'MEDIA_UNSUPPORTED',
        JSON.stringify({ res, state: row.state, frameCnt, vision: row.progress?.perception?.actual?.vision, mem: mem?.content, probeRejected, probeCode, cancelRejected, cancelCode, leftover, smallMedia, badMedia }));
      await q(`UPDATE plugin_instances SET config = jsonb_set(config, '{allowVision}', 'false', true) WHERE tenant_id=$1 AND id=$2`, [tenantId, instId]);
    }

    // ---------- A24 (P2): 开放审计信息不泄密 ----------
    {
      const runtime = await bili.getBilibiliRuntimeInfo(tenantId, instId).catch((e) => ({ error: String(e?.message ?? e) }));
      const recent = await api('GET', `/plugins/instances/${instId}/bilibili/activities/recent?limit=10`);
      const runtimeStr = JSON.stringify(runtime ?? {});
      const recentStr = JSON.stringify(recent.data ?? {});
      const auditRows = (await q(`SELECT metadata_redacted FROM audit_records WHERE tenant_id=$1 ORDER BY created_at DESC LIMIT 120`, [tenantId])).rows;
      const auditStr = JSON.stringify(auditRows);
      const leaks = ['test-sessdata', 'test-jct', 'test-key-m1551', 'mock-secret'].filter((x) => runtimeStr.includes(x) || recentStr.includes(x) || auditStr.includes(x));
      check('A24', '开放审计/诊断信息不泄露模型密钥、代理凭据或 B站 Cookie；仅暴露受限能力/生命周期状态',
        leaks.length === 0 && recent.ok && Boolean(runtime) && !runtimeStr.includes('SESSDATA='),
        JSON.stringify({ leaks, runtimeKeys: runtime && typeof runtime === 'object' ? Object.keys(runtime) : [], recent: { status: recent.status, sample: recent.data?.items?.[0] ?? null } }));
    }

    // ---------- A25 (P2): 休眠/资源不足后台合理降级 ----------
    {
      const priorPolicy = (await api('GET', '/settings/autonomy-policy')).data ?? {};
      const beforeCalls = mock.requests.length;
      const beforeActive = (await q(`SELECT count(*)::int AS n FROM growth_activities WHERE tenant_id=$1 AND state IN ('active','paused')`, [tenantId])).rows[0].n;
      await api('PUT', '/settings/autonomy-policy', { ...priorPolicy, sleepMode: true });
      const sleepRun = await bili.runBilibiliAutonomousActivity({ tenantId, pluginInstanceId: instId, triggerSource: 'm1551_test', mode: 'popular' });
      await api('PUT', '/settings/autonomy-policy', { ...priorPolicy, sleepMode: false });
      check('A25', '休眠/资源不足时后台活动合理降级：休眠阻断 0 模型调用，不产生新活动或外部动作',
        sleepRun.status === 'blocked' && sleepRun.errorCode === 'SLEEP_MODE' && mock.requests.length === beforeCalls && beforeActive === 0,
        JSON.stringify({ sleepRun, callsDelta: mock.requests.length - beforeCalls, beforeActive }));
    }

  } finally {
    await stopStack(stack);
    await mock.close();
    await fixture.close();
  }
  const out = { ok: checks.every((c) => c.ok) && checks.length > 0, checks, timeline, summary, durationMs: Date.now() - checksStart };
  if (process.env.M1551_OUT) writeFileSync(process.env.M1551_OUT, JSON.stringify(out, null, 2));
  console.log(`\n[m15.5.1-child] ${out.ok ? 'PASS' : 'FAIL'} (${checks.filter((c) => c.ok).length}/${checks.length})`);
  await pgPool.end().catch(() => undefined);
  process.exit(out.ok ? 0 : 1);
} catch (err) {
  console.error('[m15.5.1-child] 异常:', err);
  const out = { ok: false, checks, timeline, summary, error: err instanceof Error ? `${err.stack || err.message}` : String(err) };
  if (process.env.M1551_OUT) writeFileSync(process.env.M1551_OUT, JSON.stringify(out, null, 2));
  await stopChildren();
  await pgPool.end().catch(() => undefined);
  process.exit(1);
}

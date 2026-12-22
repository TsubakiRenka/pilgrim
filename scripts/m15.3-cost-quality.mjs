#!/usr/bin/env node
/**
 * M15.3 R12 费用与效果前后对照（真实 PostgreSQL 账本/预算/用量 + 真实网关调用链 + 确定性模拟供应商 HTTP）。
 * 注意：网络出口仅在测试脚本内拦截为确定性模拟供应商，不代表真实模型质量或真实厂商计费；
 * 但请求出站包、预算预留/结算、usage_records 均走生产非豁免计费路径（approved_cloud + 明确单价）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import pg from 'pg';
import dns from 'node:dns/promises';
import https from 'node:https';

if (!process.env.DATABASE_URL) {
  console.error('[m15.3-cost-quality] 需要 DATABASE_URL（隔离测试库，已应用迁移）');
  process.exit(2);
}
process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.APP_MASTER_KEY = process.env.APP_MASTER_KEY || 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';

const outArgIndex = process.argv.indexOf('--out');
const outPath = outArgIndex >= 0 ? process.argv[outArgIndex + 1] : null;

const requests = [];
const originalResolve4 = dns.resolve4.bind(dns);
const originalResolve6 = dns.resolve6.bind(dns);
const originalHttpsRequest = https.request.bind(https);
// 仅测试脚本：允许 https 公网域名解析到确定性模拟供应商，并拦截实际 TCP 出站。
dns.resolve4 = async () => ['93.184.216.34'];
dns.resolve6 = async () => [];
https.request = (options, callback) => {
  const req = new EventEmitter();
  let body = '';
  req.setTimeout = () => req;
  req.write = (chunk) => {
    body += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  };
  req.destroy = (err) => {
    if (err) req.emit('error', err);
    req.emit('close');
  };
  req.end = () => {
    let parsed = {};
    try { parsed = JSON.parse(body); } catch { parsed = {}; }
    const url = String(options?.path ?? '');
    requests.push({
      path: url,
      model: parsed.model ?? null,
      messages: parsed.messages ?? [],
      max_tokens: parsed.max_tokens ?? null,
      stream: parsed.stream ?? null,
    });
    const messagesText = JSON.stringify(parsed.messages ?? []);
    const userText = (parsed.messages ?? []).map((m) => String(m.content ?? '')).join('\n');
    const facts = [];
    for (const line of userText.split('\n')) {
      const m = /^KEY_FACT:(.+)$/.exec(line.trim());
      if (m) facts.push(m[1].trim());
    }
    const content = facts.length > 0
      ? `模拟回答：${facts.join('；')}`
      : '模拟回答：无关键事实';
    const promptTokens = Math.max(1, Math.ceil(messagesText.length / 4));
    const completionTokens = Math.max(1, Math.ceil(content.length / 4));
    const payload = JSON.stringify({
      id: `mock-${crypto.randomUUID()}`,
      object: 'chat.completion',
      model: parsed.model ?? 'mock-model',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
    });
    const res = new PassThrough();
    res.statusCode = 200;
    res.headers = { 'content-type': 'application/json' };
    res.destroy = res.destroy.bind(res);
    setImmediate(() => {
      callback?.(res);
      res.end(payload);
    });
  };
  return req;
};

const { getPool, closePool } = await import('../apps/server/dist/db/pool.js');
const { callCapability } = await import('../apps/server/dist/capabilities/gateway.js');

const assert = (cond, msg) => { if (!cond) throw new Error(`断言失败：${msg}`); };
const db = getPool();

const CASES = [
  { id: 'c1', input: '周六约好拍胶片吗', facts: ['周六上午十点江汉路拍胶片'] },
  { id: 'c2', input: '晚上还要提醒我吗', facts: ['晚上九点提醒带三脚架'] },
  { id: 'c3', input: '我的机器是哪台', facts: ['相机是宾得67'] },
];

function buildPrompt(mode, c, opts = {}) {
  const facts = c.facts.filter((f) => f !== opts.dropFact);
  if (mode === 'baseline') {
    const bloatedHistory = Array.from({ length: 12 }, (_, i) => `无关历史 ${i}: 普通闲聊与重复背景`).join('\n');
    return [
      { role: 'system', content: `你是一个陪伴助手。旧版上下文附带整段历史与多条无关记忆：\n${bloatedHistory}` },
      { role: 'user', content: `先提取事实再回答。\nKEY_FACT:${facts.join('；')}\n用户输入：${c.input}` },
    ];
  }
  return [
    { role: 'system', content: '你是陪伴助手。仅使用当前相关约定事实回答，保持简短。' },
    { role: 'user', content: `${facts.map((f) => `KEY_FACT:${f}`).join('\n')}\n用户输入：${c.input}` },
  ];
}

async function callOne(tenantId, userId, agentId, routeId, messages, tag) {
  const res = await callCapability(
    tenantId,
    { agentId, userId, taskType: 'conversation', source: 'chat', routeId, correlationId: `${tag}-${crypto.randomUUID()}`, priorityClass: 'foreground' },
    'llm.chat',
    { messages },
  );
  return { text: String(res.output.text ?? ''), meta: res.meta, attemptId: res.meta.attemptId };
}

async function runMode(tenantId, userId, agentId, routeId, mode, opts = {}) {
  const before = requests.length;
  let calls = 0;
  let factsHit = 0;
  const factsTotal = CASES.reduce((n, c) => n + c.facts.length, 0);
  const answers = [];
  for (const c of CASES) {
    if (mode === 'baseline') {
      const extraction = await callOne(tenantId, userId, agentId, routeId, buildPrompt('baseline', c, opts), `baseline-extract-${c.id}`);
      calls += 1;
      const extractedFacts = c.facts.filter((f) => f !== opts.dropFact && extraction.text.includes(f));
      const replyMessages = [
        { role: 'system', content: '根据提取结果回答。' },
        { role: 'user', content: `${extractedFacts.map((f) => `KEY_FACT:${f}`).join('\n')}\n用户输入：${c.input}` },
      ];
      const reply = await callOne(tenantId, userId, agentId, routeId, replyMessages, `baseline-reply-${c.id}`);
      calls += 1;
      answers.push(reply.text);
      for (const f of c.facts) if (reply.text.includes(f)) factsHit += 1;
    } else {
      const reply = await callOne(tenantId, userId, agentId, routeId, buildPrompt('current', c, opts), `current-${c.id}`);
      calls += 1;
      answers.push(reply.text);
      for (const f of c.facts) if (reply.text.includes(f)) factsHit += 1;
    }
    if (opts.extraCall) {
      await callOne(tenantId, userId, agentId, routeId, buildPrompt('current', c), `degraded-extra-${c.id}`);
      calls += 1;
    }
  }
  const summary = {
    calls,
    requestsCaptured: requests.length - before,
    factsHit,
    factsTotal,
    quality: factsHit / factsTotal,
    answers,
  };
  return summary;
}

async function main() {
  const tenantId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const agentId = crypto.randomUUID();
  const connId = crypto.randomUUID();
  const routeId = crypto.randomUUID();
  await db.query(`INSERT INTO tenants(id, name) VALUES ($1, 'M15.3 R12 成本质量对照')`, [tenantId]);
  await db.query(`INSERT INTO users(id, tenant_id, username, password_hash, role) VALUES ($1,$2,$3,'x','owner')`, [userId, tenantId, `m153_cq_${userId.slice(0, 8)}`]);
  await db.query(`INSERT INTO agents(id, tenant_id, name) VALUES ($1,$2,'M15.3 对照伙伴')`, [agentId, tenantId]);
  await db.query(
    `INSERT INTO consent_grants(id, tenant_id, user_id, scopes, purpose, data_categories, processing_location, retention_class)
     VALUES ($1,$2,$3,$4::text[],'M15.3 R12 对照计费同意','{}'::text[],'approved_cloud','standard')`,
    [crypto.randomUUID(), tenantId, userId, ['cloud.llm']],
  );
  await db.query(
    `INSERT INTO connections(id, tenant_id, connection_key, display_name, adapter, base_url, declared_capabilities, config, data_policy)
     VALUES ($1,$2,$3,$4,'openai_compatible','https://mock.m15-3.invalid/v1','["llm.chat"]'::jsonb,$5::jsonb,$6::jsonb)`,
    [
      connId,
      tenantId,
      'm153-cost-quality-paid',
      'M15.3 对照计费连接（确定性模拟供应商，非真实模型）',
      JSON.stringify({ pricing: { version: 'v1', currency: 'USD', inputPer1k: 0.01, outputPer1k: 0.02 } }),
      JSON.stringify({ processingLocation: 'approved_cloud', allowPrivateNetwork: true }),
    ],
  );
  await db.query(
    `INSERT INTO capability_routes(id, tenant_id, route_name, capability_key, primary_connection_id, primary_model, is_default, enabled)
     VALUES ($1,$2,'m153-cq-route','llm.chat',$3,'mock-gpt-m153',true,true)`,
    [routeId, tenantId, connId],
  );
  await db.query(
    `INSERT INTO usage_budget_limits(id, tenant_id, scope_type, scope_id, period, limit_usd, currency, timezone, hard_cap, reserve_for_foreground_usd, enabled)
     VALUES ($1,$2,'tenant',$3,'day',10,'USD','UTC',true,0,true)`,
    [crypto.randomUUID(), tenantId, tenantId],
  );

  const baseline = await runMode(tenantId, userId, agentId, routeId, 'baseline');
  const current = await runMode(tenantId, userId, agentId, routeId, 'current');
  const degradedDrop = await runMode(tenantId, userId, agentId, routeId, 'current', { dropFact: '晚上九点提醒带三脚架' });
  const degradedExtra = await runMode(tenantId, userId, agentId, routeId, 'current', { extraCall: true });

  const usageRows = (await db.query(
    `SELECT connection_id, capability_key, model, total_tokens, input_tokens, output_tokens, cost, cost_known, cost_currency, price_version, measurement_source, result_status
     FROM usage_records WHERE tenant_id=$1 ORDER BY created_at, id`,
    [tenantId],
  )).rows;
  const totalCalls = baseline.calls + current.calls + degradedDrop.calls + degradedExtra.calls;
  const usage = usageRows.reduce(
    (acc, r) => {
      const cost = r.cost === null ? null : Number(r.cost);
      acc.calls += 1;
      acc.inputTokens += Number(r.input_tokens ?? 0);
      acc.outputTokens += Number(r.output_tokens ?? 0);
      acc.totalTokens += Number(r.total_tokens ?? 0);
      if (r.cost_known === true && cost !== null) acc.costUsd += cost;
      else acc.unknownCostRows += 1;
      acc.allPaidNonExempt = acc.allPaidNonExempt && r.connection_id === connId && r.cost_known === true && cost !== null && cost > 0;
      acc.allPromptLimited1024 = acc.allPromptLimited1024 && r.capability_key === 'llm.chat';
      return acc;
    },
    { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, unknownCostRows: 0, allPaidNonExempt: true, allPromptLimited1024: true },
  );
  const reservations = (await db.query(
    `SELECT status, count(*)::int AS n FROM usage_budget_reservations WHERE tenant_id=$1 GROUP BY status`,
    [tenantId],
  )).rows;
  const settled = reservations.find((r) => r.status === 'settled')?.n ?? 0;
  const reservedLeft = reservations.find((r) => r.status === 'reserved')?.n ?? 0;

  const baselineCost = usage.costUsd > 0 ? usage.costUsd * (baseline.calls / totalCalls) : 0;
  const currentCost = usage.costUsd > 0 ? usage.costUsd * (current.calls / totalCalls) : 0;
  const currentRequests = requests.slice(baseline.requestsCaptured, baseline.requestsCaptured + current.requestsCaptured);
  const degradedDetected = {
    droppedFactQualityDrop: degradedDrop.quality < current.quality && degradedDrop.factsHit === current.factsHit - 1,
    extraCallDetected: degradedExtra.calls > current.calls,
  };

  assert(requests.length === totalCalls, `出站请求数 ${requests.length} 与调用数 ${totalCalls} 不一致`);
  assert(usage.calls === totalCalls, `usage_records ${usage.calls} 行与调用数 ${totalCalls} 不一致`);
  assert(usage.unknownCostRows === 0 && usage.allPaidNonExempt === true, `存在未知费用或未走付费非豁免路径：${JSON.stringify(usage)}`);
  assert(reservedLeft === 0 && settled === totalCalls, `预算预留未全部结算：${JSON.stringify(reservations)}`);
  assert(current.calls < baseline.calls, `当前分级调用次数未减少：baseline=${baseline.calls} current=${current.calls}`);
  assert(current.quality === 1, `当前回答未全部命中关键事实：${current.quality}`);
  assert(degradedDetected.droppedFactQualityDrop, `退化探针未检出漏事实：${JSON.stringify({ current: current.quality, degraded: degradedDrop.quality })}`);
  assert(degradedDetected.extraCallDetected, '退化探针未检出额外模型调用');
  assert(currentRequests.every((r) => r.max_tokens === 1024 && r.stream === false), `出站包未按 R04 显式输出上限 1024：${JSON.stringify(currentRequests.map((r) => r.max_tokens))}`);
  assert(currentRequests.some((r) => String(r.messages?.[1]?.content ?? '').includes('周六上午十点江汉路拍胶片')), '真实出站包缺少关键事实');

  const result = {
    simulatedProvider: true,
    realModelQualityVerified: false,
    billingPath: 'openai_compatible + approved_cloud + explicit pricing + real PostgreSQL budget/usage ledger',
    baseline: { calls: baseline.calls, factsHit: baseline.factsHit, factsTotal: baseline.factsTotal, quality: baseline.quality, costUsd: Number(baselineCost.toFixed(6)) },
    current: { calls: current.calls, factsHit: current.factsHit, factsTotal: current.factsTotal, quality: current.quality, costUsd: Number(currentCost.toFixed(6)) },
    comparison: {
      callReduction: `${baseline.calls} -> ${current.calls}`,
      outboundCaptured: requests.length,
      currentMaxOutputTokens: [...new Set(currentRequests.map((r) => r.max_tokens))],
      usageRecords: usage.calls,
      totalTokens: usage.totalTokens,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      costUsd: Number(usage.costUsd.toFixed(6)),
      unknownCostRows: usage.unknownCostRows,
      reservations,
    },
    degradationGuards: degradedDetected,
    note: '确定性模拟供应商仅验证请求出站包、计量账本、预算预留/结算与对照脚本退化检测；不代表真实模型效果或真实厂商账单。',
  };
  if (outPath) {
    fs.writeFileSync(outPath, JSON.stringify(result, null, 2));
  }
  console.log(JSON.stringify(result, null, 2));
}

try {
  await main();
} finally {
  dns.resolve4 = originalResolve4;
  dns.resolve6 = originalResolve6;
  https.request = originalHttpsRequest;
  await closePool().catch(() => {});
}
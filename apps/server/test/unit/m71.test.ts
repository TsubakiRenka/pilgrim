import { describe, it, expect } from 'vitest';
import http from 'node:http';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  connectionPricingSchema,
  createCapabilityRouteSchema,
  createConnectionSchema,
  pluginManifestSchema,
} from '@pilgrim/contracts';
import { computeUsageCost } from '../../src/capabilities/pricing.js';
import { safeFetch } from '../../src/lib/safe-http.js';
import { buildLocalNetworkPolicy } from '../../src/policy/local-network.js';

const srcDir = join(dirname(fileURLToPath(import.meta.url)), '../../src');

function allServerSources(dir = srcDir): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...allServerSources(full));
    else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) out.push(full);
  }
  return out;
}

describe('M7.1 R-01/R-05 定价与契约', () => {
  it('价格表 schema 严格校验，Fake 显式全 0 为已知零成本', () => {
    const parsed = connectionPricingSchema.parse({
      version: '2026-12',
      currency: 'USD',
      inputPer1k: 0,
      outputPer1k: 0,
    });
    expect(parsed.currency).toBe('USD');
    expect(connectionPricingSchema.safeParse({ version: 'v', currency: 'USD', extra: 1 }).success).toBe(false);
    expect(connectionPricingSchema.safeParse({ version: 'v', currency: 'USD', inputPer1k: -1 }).success).toBe(false);
    expect(
      createConnectionSchema.parse({ connectionKey: 'k1', displayName: 'K', adapter: 'fake', declaredCapabilities: ['llm.chat'] }).pricing,
    ).toBeUndefined();
  });

  it('按 token / image / audio / character 计算成本，缺失单价返回未知', () => {
    expect(
      computeUsageCost(
        { version: 'p1', currency: 'USD', inputPer1k: 2, outputPer1k: 4 },
        { capabilityKey: 'llm.chat', inputTokens: 1500, outputTokens: 500 },
      ),
    ).toEqual({ cost: 5, costKnown: true, costCurrency: 'USD', priceVersion: 'p1' });
    expect(
      computeUsageCost({ version: 'p1', currency: 'USD', inputPer1k: 2 }, { capabilityKey: 'llm.chat', inputTokens: 100 }),
    ).toMatchObject({ cost: null, costKnown: false });
    expect(
      computeUsageCost(
        { version: 'p1', currency: 'CNY', perImage: 0.2, perAudioSecond: 0.01, perCharacter: 0.0001 },
        { capabilityKey: 'vision.analyze', imageCount: 2 },
      ),
    ).toMatchObject({ cost: 0.4, costKnown: true });
    expect(
      computeUsageCost(
        { version: 'p1', currency: 'CNY', perImage: 0.2, perAudioSecond: 0.01, perCharacter: 0.0001 },
        { capabilityKey: 'audio.transcribe', audioSeconds: 10 },
      ),
    ).toMatchObject({ cost: 0.1, costKnown: true });
    expect(
      computeUsageCost(
        { version: 'p1', currency: 'CNY', perCharacter: 0.0001 },
        { capabilityKey: 'audio.synthesize', characters: 100 },
      ),
    ).toMatchObject({ cost: 0.01, costKnown: true });
    expect(
      computeUsageCost(
        { version: 'fake-zero', currency: 'USD', inputPer1k: 0, outputPer1k: 0, perImage: 0, perAudioSecond: 0, perCharacter: 0 },
        { capabilityKey: 'llm.chat', inputTokens: 999, outputTokens: 999 },
      ),
    ).toEqual({ cost: 0, costKnown: true, costCurrency: 'USD', priceVersion: 'fake-zero' });
    expect(computeUsageCost(null, { capabilityKey: 'llm.chat', inputTokens: 1 })).toMatchObject({ costKnown: false, cost: null });
  });

  it('能力路由约束校验 timeoutMs/maxOutputTokens/temperature/fallback 上限', () => {
    const rid = '11111111-1111-4111-8111-111111111111';
    const ok = createCapabilityRouteSchema.parse({
      routeName: 'r',
      capabilityKey: 'llm.chat',
      primaryConnectionId: rid,
      constraints: { timeoutMs: 1000, maxOutputTokens: 100, temperature: 0.2 },
    });
    expect(ok.constraints.temperature).toBe(0.2);
    expect(() =>
      createCapabilityRouteSchema.parse({
        routeName: 'r',
        capabilityKey: 'llm.chat',
        primaryConnectionId: rid,
        constraints: { temperature: 3 },
      }),
    ).toThrow();
    expect(
      pluginManifestSchema.safeParse({
        manifestVersion: 1,
        id: 'p1',
        name: 'P',
        version: '1.0.0',
        apiVersion: '1',
        kind: 'input_processor',
        entry: { type: 'process', command: 'node' },
        requires: { capabilities: [{ key: 'op.demo.run' }] },
        permissions: { capabilities: [], network: false, storage: 'plugin', maxConcurrentCalls: 1 },
      }).success,
    ).toBe(false);
  });
});

describe('M7.1 R-03 安全 HTTP 出站', () => {
  it('默认拒绝 http、凭据 URL、Cookie/Authorization 头', async () => {
    await expect(safeFetch('http://example.com/')).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    await expect(safeFetch('https://user:pass@example.com/')).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    await expect(safeFetch('https://example.com/', { headers: { Cookie: 'a=b' } })).rejects.toMatchObject({
      code: 'POLICY_DENIED',
    });
    await expect(safeFetch('https://example.com/', { headers: { Authorization: 'Bearer x' } })).rejects.toMatchObject({
      code: 'POLICY_DENIED',
    });
  });

  it('仅显式本地授权策略可访问已授权的本机端点，且禁止重定向与 Cookie 透传', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: '/ok' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, cookie: req.headers.cookie ?? null }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const policyFor = (pathname: string) =>
      buildLocalNetworkPolicy(`http://127.0.0.1:${port}${pathname}`, { allowedPaths: [pathname] });
    try {
      // 未显式授权私网：拒绝。
      await expect(safeFetch(`http://127.0.0.1:${port}/ok`)).rejects.toMatchObject({ code: 'POLICY_DENIED' });
      // 显式绑定 origin+精确路径：允许，且不转发 Cookie。
      const res = await safeFetch(`http://127.0.0.1:${port}/ok`, { localNetworkPolicy: policyFor('/ok') });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, cookie: null });
      // 仅第一方平台适配器在同时配置 allowPlatformCookie 与非空 allowedHosts 时才能发送 Cookie。
      const resWithCookie = await safeFetch(`http://127.0.0.1:${port}/ok`, {
        localNetworkPolicy: policyFor('/ok'),
        headers: { Cookie: 'SESSDATA=test' },
        allowPlatformCookie: true,
        allowedHosts: ['127.0.0.1'],
      });
      expect(resWithCookie.status).toBe(200);
      expect(await resWithCookie.json()).toEqual({ ok: true, cookie: 'SESSDATA=test' });
      await expect(
        safeFetch(`http://127.0.0.1:${port}/ok`, {
          localNetworkPolicy: policyFor('/ok'),
          headers: { Cookie: 'SESSDATA=test' },
          allowPlatformCookie: true,
        }),
      ).rejects.toMatchObject({ code: 'POLICY_DENIED' });
      // 任何 3xx（即使同源其他路径）对已授权本地端点一律拒绝。
      await expect(
        safeFetch(`http://127.0.0.1:${port}/redirect`, { localNetworkPolicy: policyFor('/redirect'), maxRedirects: 1 }),
      ).rejects.toMatchObject({ code: 'POLICY_DENIED' });
      // 路径不在精确白名单：拒绝。
      await expect(
        safeFetch(`http://127.0.0.1:${port}/other`, { localNetworkPolicy: policyFor('/ok') }),
      ).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('业务代码禁止裸 fetch（仅 safe-http.ts 可调用底层 http 请求）', () => {
    const offenders: string[] = [];
    for (const file of allServerSources()) {
      const rel = relative(srcDir, file).replace(/\\/g, '/');
      if (rel === 'lib/safe-http.ts' || rel === 'policy/ssrf.ts') continue;
      const text = readFileSync(file, 'utf8');
      if (/(^|[^A-Za-z0-9_])fetch\s*\(/.test(text)) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
  });
});

describe('M7.1 R-02/R-06 静态接线断言', () => {
  it('网关写入成本字段、流式网关记账、chat-service 不重复记账', () => {
    const gateway = readFileSync(join(srcDir, 'capabilities/gateway.ts'), 'utf8');
    expect(gateway).toContain('cost_known');
    expect(gateway).toContain('price_version');
    expect(gateway).toContain('computeUsageCost');
    expect(gateway).toContain('模型流式响应意外中断');
    expect(gateway).not.toContain('inputTokens: 1,\n            outputTokens: 1');
    const chat = readFileSync(join(srcDir, 'domain/chat-service.ts'), 'utf8');
    expect(chat).not.toContain('INSERT INTO usage_records');
    const llm = readFileSync(join(srcDir, 'llm/gateway.ts'), 'utf8');
    expect(llm).toContain('max_tokens');
    expect(llm).toContain('temperature');
  });

  it('路由/连接并发锁、默认路由删除保护与预算 fail-closed', () => {
    const route = readFileSync(join(srcDir, 'capability-routes/route-service.ts'), 'utf8');
    expect(route).toContain('pg_advisory_xact_lock');
    expect(route).toContain('ROUTE_IS_DEFAULT');
    expect(route).toContain('ROUTE_IN_USE');
    expect(route).toContain('demotedDefaults');
    const conn = readFileSync(join(srcDir, 'connections/connection-service.ts'), 'utf8');
    expect(conn).toContain('connection:${tenantId}:${id}');
    const budget = readFileSync(join(srcDir, 'domain/budget-service.ts'), 'utf8');
    expect(budget).toContain('UNKNOWN_COST');
    expect(budget).toContain('cost_known=false');
    const planning = readFileSync(join(srcDir, 'domain/planning-service.ts'), 'utf8');
    expect(planning).not.toContain('cost: 0,');
    const migration = readFileSync(join(srcDir, '../migrations/0016_usage_cost.sql'), 'utf8');
    expect(migration).toContain('cost_known boolean NOT NULL DEFAULT false');
  });
});
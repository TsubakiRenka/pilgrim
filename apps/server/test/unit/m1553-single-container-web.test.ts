import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetConfigCacheForTests } from '../../src/config.js';
import { buildApp } from '../../src/http/app.js';

describe('M15.5.3 单容器内置 Web SPA 托管与安全响应头隔离', () => {
  let tmpWebDir = '';
  let prevWebDist: string | undefined;
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    process.env.DATABASE_URL ??= 'postgres://test:test@127.0.0.1:5432/test';
    process.env.APP_MASTER_KEY ??= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';
    resetConfigCacheForTests();
    tmpWebDir = mkdtempSync(join(tmpdir(), 'pilgrim-web-dist-'));
    mkdirSync(join(tmpWebDir, 'assets'), { recursive: true });
    writeFileSync(join(tmpWebDir, 'index.html'), '<!doctype html><html><body><div id="root">PILGRIM_SPA</div></body></html>');
    writeFileSync(join(tmpWebDir, 'assets', 'app-abc123.js'), 'console.log("pilgrim");');
    prevWebDist = process.env.WEB_DIST_DIR;
    process.env.WEB_DIST_DIR = tmpWebDir;
    app = await buildApp();
  });

  afterAll(async () => {
    await app?.close();
    if (prevWebDist === undefined) delete process.env.WEB_DIST_DIR;
    else process.env.WEB_DIST_DIR = prevWebDist;
    if (tmpWebDir) rmSync(tmpWebDir, { recursive: true, force: true });
  });

  it('SPA 路由回退返回 index.html、no-store 缓存头与 Web CSP', async () => {
    const res = await app.inject({ method: 'GET', url: '/growth/diary' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('PILGRIM_SPA');
    expect(String(res.headers['cache-control'])).toContain('no-store');
    expect(String(res.headers['content-security-policy'])).toContain("script-src 'self'");
  });

  it('哈希静态资源返回 immutable 缓存头，缺失资源返回 404 不误返 HTML', async () => {
    const ok = await app.inject({ method: 'GET', url: '/assets/app-abc123.js' });
    expect(ok.statusCode).toBe(200);
    expect(String(ok.headers['cache-control'])).toContain('immutable');
    const missing = await app.inject({ method: 'GET', url: '/assets/does-not-exist.js' });
    expect(missing.statusCode).toBe(404);
  });

  it('/api/* 未知接口保持严格 JSON 404 与 default-src none CSP，绝不回退 SPA', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/nonexistent-endpoint' });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
    expect(String(res.headers['content-security-policy'])).toContain("default-src 'none'");
  });

  it('路径穿越请求被严格拦截', async () => {
    const res = await app.inject({ method: 'GET', url: '/..%2f..%2fpackage.json' });
    expect([400, 403, 404]).toContain(res.statusCode);
    expect(res.body).not.toContain('"workspaces"');
  });
});

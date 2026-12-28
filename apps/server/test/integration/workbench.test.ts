import * as transport from '../../src/lib/safe-http.js';
import { test, expect, vi } from 'vitest';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { query, closePool } from '../../src/db/pool.js';
import { buildApp } from '../../src/http/app.js';
import { pending } from '../../src/plugins/private-ledger.js';

test('owner chat -> isolated Workbench HTTP -> SQLite record and scoped reply', async () => {
  expect(process.env.H_PRIVATE_TEST).toBe('isolated');
  expect(new URL(process.env.DATABASE_URL!).hostname).toBe('127.0.0.1');
  const root = resolve(process.env.WORKBENCH_TEST_ROOT!);
  const load = createRequire(import.meta.url);
  const helper = load(resolve(root, 'test/helpers.js'));
  const ctx = await helper.startServer();
  const o = { tenantId: randomUUID(), userId: randomUUID(), agentId: randomUUID() };
  const t = o.tenantId;
  const secret = randomUUID(),
    csrf = randomUUID();
  const app = await buildApp();
  try {
    const login = await helper.login(ctx);
    const { token, client } = await helper.createServiceClient(ctx, login, {
      scopes: ['expense:quick_create'],
    });
    process.env.PILGRIM_WORKBENCH_ORIGIN = ctx.base;
    await query("INSERT INTO tenants(id,name) VALUES ($1,'expense fixture')", [t]);
    await query("INSERT INTO users(id,tenant_id,username,password_hash) VALUES($1,$2,$3,'disabled')", [
      o.userId,
      t,
      'owner-' + t.slice(0, 4),
    ]);
    await query("INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'测试伙伴')", [o.agentId, t]);
    await query(
      "INSERT INTO sessions(id,tenant_id,user_id,token_hash,csrf_token,expires_at) VALUES($1,$2,$3,$4,$5,now()+interval '15 minutes')",
      [randomUUID(), t, o.userId, createHash('sha256').update(secret).digest('hex'), csrf],
    );
    const headers = { cookie: 'companion_session=' + secret, 'x-csrf-token': csrf, 'x-agent-id': o.agentId };
    const url = '/api/agents/' + o.agentId + '/conversation/messages';
    const chat = (content: string, clientMessageId: string = randomUUID()) =>
      app.inject({ method: 'POST', url, headers, payload: { content, clientMessageId } });
    const config = '/api/workbench/expense';
    const connect = { token, allowQuickExpense: true, origin: ctx.base };
    expect((await chat('记账 买菜15块')).body).toContain('还没记');
    expect(
      (
        await app.inject({
          method: 'POST',
          url: config,
          headers: { cookie: headers.cookie },
          payload: connect,
        })
      ).statusCode,
    ).toBe(403);
    const count = () => ctx.db.prepare("SELECT count(*) n FROM items WHERE module='expense'").get().n;
    expect(count()).toBe(0);
    if (process.env.H_SCREEN_DIR) {
      const { chromium } = await import('playwright');
      const base = await app.listen({ host: '127.0.0.1', port: 0 });
      const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
      try {
        const page = await browser.newPage();
        page.setDefaultTimeout(14000);
        await page.context().addCookies([{ url: base, name: 'companion_session', value: secret }]);
        await page.goto(base + '/plugins');
        await page.locator('.wb-connection > summary').click();
        await page.getByLabel('工作台专用令牌').fill(token);
        await page.getByText('验证并开启直记').click();
        await page.getByText(/验证通过。/).waitFor();
        expect(await page.getByLabel('工作台专用令牌').count()).toBe(0);
        expect(count()).toBe(0);
        for (const [width, height] of [
          [1440, 950],
          [390, 844],
        ]) {
          await page.setViewportSize({ width, height });
          await page.waitForTimeout(220);
          await page.screenshot({ path: process.env.H_SCREEN_DIR + '/connect-' + width + '.png' });
        }
        await page.goto(base + '/chat');
        await page.getByLabel('输入消息').fill('记账 买菜15块');
        await page.getByTestId('send-message').click();
        await page
          .getByText(/买菜花了 15 元/)
          .first()
          .waitFor();
        expect(count()).toBe(1);
        expect(ctx.db.prepare("SELECT amount FROM items WHERE title='买菜'").get().amount).toBe(15);
        for (const [width, height] of [
          [390, 844],
          [1440, 950],
        ]) {
          await page.setViewportSize({ width, height });
          await page.waitForTimeout(350);
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
          await page.screenshot({ path: process.env.H_SCREEN_DIR + '/expense-' + width + '.png' });
        }
      } finally {
        await browser.close();
      }
    } else {
      const result = await app.inject({ method: 'POST', url: config, headers, payload: connect });
      expect(result.statusCode).toBe(200);
      expect(result.body.includes(token)).toBe(false);
    }
    const initial = count();
    const other = randomUUID();
    await query("INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'其他伙伴')", [other, t]);
    const cross = await app.inject({
      method: 'POST',
      url: '/api/agents/' + other + '/conversation/messages',
      headers,
      payload: { content: '记账 买菜15块', clientMessageId: randomUUID() },
    });
    expect(cross.body).toContain('还没记');
    expect((await chat('记账 买菜15元打车20元')).body).toContain('还没记');
    expect(count()).toBe(initial);
    const id = randomUUID();
    const repeat = () => chat('记账“咖啡12.05元”', id);
    const results = await Promise.all(Array.from({ length: 6 }, () => repeat()));
    expect(results.some((x) => x.body.includes('12.05 元'))).toBe(true);
    expect((await repeat()).body).toContain('12.05 元');
    expect((await chat('记账 咖啡18元', id)).statusCode).toBe(409);
    expect(count()).toBe(initial + 1);
    expect((await pending(o)).length).toBe(0);
    expect((await query('SELECT id FROM messages WHERE tenant_id=$1', [t])).rowCount).toBe(0);
    // A successful HTTP status with an invalid receipt can never be treated as booked.
    const invalid = vi
      .spyOn(transport, 'safeFetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ ok: true, data: { state: 'pending' } }), { status: 200 }),
      );
    try {
      const uncertainId = randomUUID();
      for (let i = 0; i < 2; i++)
        expect((await chat('记账 车票20元', uncertainId)).body).toContain('没能确认');
      expect(invalid).toHaveBeenCalledTimes(1);
    } finally {
      invalid.mockRestore();
    }
    load(resolve(root, 'agent/auth.js')).setGrants(ctx.db, client.id, []);
    expect((await chat('记账 午饭10元')).body).toContain('没记上');
    expect(count()).toBe(initial + 1);
    expect(
      (await app.inject({ method: 'POST', url: config, headers, payload: { disconnect: true } })).json()
        .stored,
    ).toBe(false);
    console.log(
      'PASS workbench: CSRF, real SQLite, scope, cents, 6x race, conflicting key, no pending, no chat history, revoke and disconnect',
    );
  } finally {
    await app.close();
    await helper.stopServer();
    await closePool();
    delete process.env.PILGRIM_WORKBENCH_ORIGIN;
  }
}, 120000);

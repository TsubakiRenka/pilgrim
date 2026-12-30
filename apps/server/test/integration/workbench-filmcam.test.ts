import { randomUUID, createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { test, expect } from 'vitest';
import { buildApp } from '../../src/http/app.js';
import { query, closePool } from '../../src/db/pool.js';
const config = '/api/workbench/filmcam';
test('主人 Web 私聊经工作台 0.13.0 写入独立 SQLite 并核对回执', async () => {
  expect(process.env.H_PRIVATE_TEST).toBe('isolated');
  expect(new URL(process.env.DATABASE_URL!).hostname).toBe('127.0.0.1');
  const root = resolve(process.env.WORKBENCH_TEST_ROOT!);
  const load = createRequire(import.meta.url);
  const helper = load(resolve(root, 'test/helpers.js'));
  const ctx = await helper.startServer(),
    login = await helper.login(ctx);
  process.env.PILGRIM_WORKBENCH_ORIGIN = ctx.base;
  const app = await buildApp();
  const t = randomUUID(),
    u = randomUUID(),
    a = randomUUID(),
    b = randomUUID(),
    secret = randomUUID(),
    csrf = randomUUID();
  let browser: import('playwright').Browser | undefined;
  let page: import('playwright').Page | undefined;
  try {
    await query("INSERT INTO tenants(id,name) VALUES ($1,'filmcam isolated')", [t]);
    await query("INSERT INTO users(id,tenant_id,username,password_hash) VALUES($1,$2,$3,'disabled')", [
      u,
      t,
      'owner-' + t.slice(0, 8),
    ]);
    for (const id of [a, b])
      await query("INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'测试伙伴')", [id, t]);
    await query(
      "INSERT INTO sessions(id,tenant_id,user_id,token_hash,csrf_token,expires_at) VALUES($1,$2,$3,$4,$5,now()+interval '15 minutes')",
      [randomUUID(), t, u, createHash('sha256').update(secret).digest('hex'), csrf],
    );
    const headers = { cookie: 'companion_session=' + secret, 'x-csrf-token': csrf, 'x-agent-id': a };
    const post = (payload: object, url = config, agent = a) =>
      app.inject({ method: 'POST', url, headers: { ...headers, 'x-agent-id': agent }, payload });
    const chat = (content: string, clientMessageId: string = randomUUID(), agent = a) =>
      post({ content, clientMessageId }, '/api/agents/' + agent + '/conversation/messages', agent);
    const reply = (res: { body: string }) =>
      JSON.parse(res.body.match(/event: filmcam_reply\ndata: (.+)/)?.[1] || '{}');
    const status = async () => app.inject({ method: 'GET', url: config, headers });
    expect((await status()).statusCode).toBe(200);
    const count = () => ctx.db.prepare("SELECT count(*) n FROM items WHERE module='filmcam'").get().n;
    expect(reply(await chat('台账 入库 RB67 12000日元')).text).toContain('连接');
    const { token, client } = await helper.createServiceClient(ctx, login, {
      scopes: [
        'filmcam:read',
        'batch:read',
        'filmcam:direct_stock',
        'filmcam:direct_list',
        'filmcam:direct_cost',
        'filmcam:direct_sell',
      ],
    });
    const grant = { origin: ctx.base, token, version: 0 };
    const expense = await helper.createServiceClient(ctx, login, { scopes: ['expense:quick_create'] });
    expect((await post({ ...grant, token: expense.token, op: 'probe' })).statusCode).toBe(400);
    const ro = await helper.createServiceClient(ctx, login, { scopes: ['filmcam:read', 'batch:read'] });
    expect((await post({ ...grant, token: ro.token, op: 'probe' })).json()).toEqual({ available: [] });
    expect((await post({ ...grant, token: ro.token, op: 'connect', actions: ['stock'] })).statusCode).toBe(
      403,
    );
    const probe = await post({ ...grant, op: 'probe' });
    expect(probe.statusCode).toBe(200);
    expect(probe.body).not.toContain(token);
    const access = { ...grant, op: 'connect', actions: ['stock', 'cost', 'list', 'sell'] };
    async function capture(screen: string) {
      if (!page) return;
      for (const width of [1440, 1024, 768, 320, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        await page.waitForTimeout(200);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        await page.screenshot({ path: process.env.H_SCREEN_DIR + '/' + screen + '-' + width + '.png' });
      }
    }
    if (process.env.H_SCREEN_DIR) {
      const { chromium } = await import('playwright');
      const base = await app.listen({ host: '127.0.0.1', port: 0 });
      browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
      page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      page.setDefaultTimeout(12000);
      await page.context().addCookies([{ url: base, name: 'companion_session', value: secret }]);
      await page.goto(base + '/plugins');
      await page.locator('.wb-connection > summary').click();
      await page.locator('.wb-camera > summary').click();
      await page.getByLabel('台账专用令牌').fill(token);
      await page.getByText('验证台账权限').click();
      await page.getByText('只读连接台账').waitFor();
      for (const option of ['登记入库', '标为在售', '追加费用', '确认售出'])
        await page.locator('.wb-camera').getByLabel(option).check();
      await page.getByText('连接台账并开启直记').click();
      await page.getByText(/已连接。去陪伴页/).waitFor();
      expect(await page.getByLabel('台账专用令牌').count()).toBe(0);
      await page.locator('.wb-camera').scrollIntoViewIfNeeded();
      await capture('connection');
      await page.goto(base + '/chat');
    } else expect((await post(access)).statusCode).toBe(200);
    expect((await post(access)).statusCode).toBe(409);
    expect(count()).toBe(0);
    expect((await status()).json()).toMatchObject({
      connected: true,
      version: 1,
      available: expect.arrayContaining(access.actions),
    });
    expect((await status()).body).not.toContain(token);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: config,
          headers: { cookie: headers.cookie },
          payload: access,
        })
      ).statusCode,
    ).toBe(403);
    expect(reply(await chat('台账 库存', randomUUID(), b)).text).toContain('连接');
    expect((await post(access, config, b)).statusCode).toBe(409);
    const { conversation } = (
      await app.inject({ method: 'GET', url: '/api/agents/' + a + '/conversation', headers })
    ).json();
    const confirm = (ticket: string, conversationId = conversation.id) =>
      post({ ticket, conversationId }, config + '/confirm');
    const attachment = await post(
      { content: '台账 入库 F3 500元', mediaIds: [randomUUID()], clientMessageId: randomUUID() },
      '/api/agents/' + a + '/conversation/messages',
    );
    expect(reply(attachment).text).toContain('单独发送文字');
    expect(reply(await chat('台账 如果卖了 RB67 1800元呢？')).text).toContain('没改台账');
    expect(count()).toBe(0);
    const batch = await helper.adminFetch(ctx, login, '/api/desk/batch', {
      method: 'POST',
      body: {
        title: '日本一批',
        date: '2026-01-01',
        data: { rate: 0.05, tax: 20, shipping: 100, settled: false },
      },
    });
    expect(batch.json.ok).toBe(true);
    const batchId = batch.json.data.item.id;
    const cmid = randomUUID(),
      line = '台账 入库 RB67 12000日元 序列号 7788 批次 ' + batchId;
    const race = await Promise.all(Array.from({ length: 4 }, () => chat(line, cmid)));
    expect(race.map((r) => reply(r).text).join(' ')).toContain('已入库');
    const recorded = reply(await chat(line, cmid));
    expect(recorded.text).toContain('已入库');
    expect((await chat('台账 入库 F3 1000元', cmid)).statusCode).toBe(409);
    expect(count()).toBe(1);
    const id = recorded.text.match(/F-\d+/)[0];
    expect(reply(await chat(line)).text).toContain('序列号');
    expect(reply(await chat('台账 入库 RB67 5000日元 机身号 9988')).text).toContain('已入库');
    expect(count()).toBe(2);
    expect(reply(await chat('台账 库存')).text).toContain('暂估');
    expect(reply(await chat('台账 批次 ' + batchId)).text).toContain('还差 720 元');
    expect(reply(await chat('台账 批次 ' + batchId)).text).toContain('待付货款 600 元');
    expect(reply(await chat('台账 上架 ' + id + ' 2500元')).text).toContain('已上架');
    const choice = reply(await chat('台账 RB67 维修费 80元')).choices;
    expect(choice).toHaveLength(2);
    const ticket = choice.find((c: { label: string }) => c.label.includes('7788')).ticket;
    expect((await confirm('xxx' + ticket.slice(3))).statusCode).toBe(400);
    expect((await confirm(ticket, randomUUID())).statusCode).not.toBe(200);
    expect((await confirm(ticket)).json().text).toContain('已追加费用');
    expect((await confirm(ticket)).json().text).toContain('已追加费用');
    expect(
      (await confirm(choice.find((c: { ticket: string }) => c.ticket !== ticket).ticket)).statusCode,
    ).toBe(409);
    expect(reply(await chat('台账 查 ' + id)).text).toContain('成本 800 元');
    const sell = '台账 售出 ' + id + ' 2500元 手续费 25元';
    expect(reply(await chat(sell + ' 买家未确认收货')).choices).toBeUndefined();
    const preview = reply(await chat(sell));
    expect(preview.choices[0].label).toContain('买家已确认收货');
    expect(reply(await chat('台账 ' + id)).text).toContain('在售');
    expect(reply(await chat('台账 ' + id + ' 运费 10元')).text).toContain('已追加费用');
    expect((await confirm(preview.choices[0].ticket)).json().text).toContain('重新查询');
    expect(reply(await chat('台账 ' + id)).text).toContain('在售');
    if (page) {
      for (const perform of [false, true]) {
        await page.getByLabel('输入消息').fill(sell);
        await page.getByTestId('send-message').click();
        const button = page.getByRole('button', { name: /买家已确认收货，记为已售/ });
        await button.waitFor();
        if (!perform) {
          await capture('sell');
          await page.locator('.camera-choices').getByText('取消').click();
          await page.getByText('已取消，台账没有改动。').waitFor();
          expect(reply(await chat('台账 ' + id)).text).toContain('在售');
        } else {
          await button.click();
          await page.getByText(/已记为已售/).waitFor();
          await capture('recorded');
          await page.reload();
          await page.getByLabel('输入消息').waitFor();
          expect(await page.locator('.expense-turn').count()).toBe(0);
        }
      }
    } else
      expect((await confirm(reply(await chat(sell)).choices[0].ticket)).json().text).toContain('已记为已售');
    expect(reply(await chat('台账 ' + id + ' 快递费 5元')).text).toContain('已追加费用');
    const result = reply(await chat('台账 批次 ' + batchId));
    expect(result.text).toContain('净回款 2,475 元');
    expect(result.text).toContain('已实现利润 1,660 元');
    expect(result.text).toContain('国际运费 100 元 · 税费 20 元');
    expect(result.text).toContain('12,000 日元');
    const kept = await helper.adminFetch(ctx, login, '/api/items', {
      method: 'POST',
      body: {
        module: 'filmcam',
        title: '自用机',
        date: '2026-01-01',
        amount: 2000,
        status: 'stock',
        data: { currency: 'CNY', batchId, keep: true },
      },
    });
    expect(kept.json.ok).toBe(true);
    const costs = reply(await chat('台账 批次 ' + batchId));
    expect(costs.text).toContain('还差 340 元回本');
    expect(costs.text).toContain('自用成本');
    expect(reply(await chat('台账 上架 ' + kept.json.data.item.id)).text).toContain('自用');
    const paid = await helper.adminFetch(ctx, login, '/api/items/' + batchId, {
      method: 'PATCH',
      body: {
        expectedVersion: 1,
        data: { settled: true, rate: 0.04, shipping: 100, tax: 20 },
      },
    });
    expect(paid.json.ok).toBe(true);
    const settled = reply(await chat('台账 批次 ' + batchId));
    expect(settled.text).toContain('还差 220 元回本');
    expect(settled.text).toContain('货款已结清');
    expect(reply(await chat('台账 入库 F3 8000日元 批次 ' + batchId)).text).toContain('没改台账');
    const other = choice.find((c: { ticket: string }) => c.ticket !== ticket).label.match(/F-\d+/)[0];
    expect(reply(await chat('台账 售出 ' + other + ' 1000元 费率 1.6% 买家已确认收货')).text).toContain(
      '已记为已售',
    );
    expect(reply(await chat('台账 ' + other)).text).toContain('净回款 984 元');
    const pending = reply(await chat('台账 RB67 快递费 20元')).choices[0].ticket;
    const auth = load(resolve(root, 'agent/auth.js'));
    auth.setGrants(ctx.db, client.id, ['filmcam:read', 'batch:read']);
    expect((await confirm(pending)).json().text).toContain('权限');
    expect((await status()).json().available).toEqual([]);
    expect((await post({ ...access, actions: [], version: 1 })).statusCode).toBe(200);
    expect((await confirm(pending)).statusCode).toBe(400);
    expect(reply(await chat('台账 入库 F3 1000元')).text).toContain('权限');
    expect(reply(await chat('台账 查 RB67')).text).toContain('已售');
    auth.setGrants(ctx.db, client.id, []);
    expect((await status()).json().available).toBeNull();
    expect(reply(await chat('台账 查 RB67')).text).not.toContain('7788');
    expect((await post({ op: 'disconnect', version: 2 })).statusCode).toBe(200);
    expect((await status()).json()).toMatchObject({ version: 3, stored: false });
    expect((await query('SELECT id FROM messages WHERE tenant_id=$1', [t])).rowCount).toBe(0);
    expect(count()).toBe(3);
    await query("UPDATE users SET role='member' WHERE id=$1", [u]);
    expect((await status()).statusCode).toBe(403);
    expect((await chat('台账 查 RB67')).statusCode).toBe(403);
  } finally {
    await browser?.close();
    delete process.env.PILGRIM_WORKBENCH_ORIGIN;
    await app.close();
    await helper.stopServer();
    await closePool();
  }
});

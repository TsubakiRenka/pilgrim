import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { test, expect } from 'vitest';
import { buildApp } from '../../src/http/app.js';
import { query, closePool } from '../../src/db/pool.js';
import { createConnection } from '../../src/connections/connection-service.js';
import { startInstance, stopInstance } from '../../src/plugins/manager.js';
import { ingestChannelEnvelope } from '../../src/channels/channel-service.js';
import '../../src/jobs/handlers.js';
import { processOneJob } from '../../src/jobs/worker.js';
import { handleQqWorkbench } from '../../src/channels/qq-workbench.js';

test('绑定主人的 QQ 单聊与 Web 独立记账，经过 OneBot 插件、HTTP 和临时 SQLite', async () => {
  expect(process.env.H_PRIVATE_TEST).toBe('isolated');
  expect(new URL(process.env.DATABASE_URL!).hostname).toBe('127.0.0.1');
  const helper = createRequire(import.meta.url)(resolve(process.env.WORKBENCH_TEST_ROOT!, 'test/helpers.js'));
  const ctx = await helper.startServer(),
    login = await helper.login(ctx);
  const origin = (process.env.PILGRIM_WORKBENCH_ORIGIN = ctx.base);
  const t = randomUUID(),
    u = randomUUID(),
    a = randomUUID(),
    i = randomUUID(),
    install = randomUUID(),
    csrf = randomUUID(),
    cookie = randomUUID(),
    secret = randomUUID();
  const self = '10086',
    peer = '12001';
  const replies: string[] = [];
  const gateway = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const ok =
      req.url === '/send_private_msg' &&
      req.headers.authorization === 'Bearer ' + secret &&
      String(body.user_id) === peer &&
      body.message.length === 1 &&
      body.message[0].type === 'text';
    if (ok) replies.push(body.message[0].data.text);
    res.writeHead(ok ? 200 : 400, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        status: ok ? 'ok' : 'failed',
        retcode: ok ? 0 : 1,
        data: { message_id: 999 + replies.length },
      }),
    );
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const port = (gateway.address() as { port: number }).port;
  const tmp = createServer();
  tmp.listen(0, '127.0.0.1');
  await once(tmp, 'listening');
  const listenPort = (tmp.address() as { port: number }).port;
  tmp.close();
  await once(tmp, 'close');
  const app = await buildApp();
  let socket: WebSocket | undefined;
  let browser: import('playwright').Browser | undefined;
  try {
    const manifest = JSON.parse(await readFile(resolve('plugins/first-party/qq-onebot/plugin.json'), 'utf8'));
    await query("INSERT INTO tenants(id,name) VALUES ($1,'workbench test')", [t]);
    await query("INSERT INTO users(id,tenant_id,username,password_hash) VALUES($1,$2,$3,'disabled')", [
      u,
      t,
      'owner-' + u.slice(0, 10),
    ]);
    await query("INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'测试伙伴')", [a, t]);
    await query(
      "INSERT INTO sessions(id,tenant_id,user_id,token_hash,csrf_token,expires_at) VALUES($1,$2,$3,$4,$5,now()+interval '15 minutes')",
      [randomUUID(), t, u, createHash('sha256').update(cookie).digest('hex'), csrf],
    );
    const conn = await createConnection(
      t,
      {
        connectionKey: 'qq-test',
        displayName: '本地 OneBot',
        kind: 'channel',
        adapter: 'platform_credential',
        baseUrl: 'http://127.0.0.1:' + port,
        authType: 'bearer',
        secret,
        declaredCapabilities: ['channel.qq'],
        config: { wsUrl: '' },
        dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: true },
        enabled: true,
      },
      { userId: u },
    );
    await query(
      `INSERT INTO plugin_installations(id,tenant_id,plugin_id,version,manifest,checksum,source,trust_level,approved_permissions)
      VALUES ($1,$2,'qq-onebot',$3,$4,$5,'builtin','first_party',$6)`,
      [install, t, manifest.version, manifest, 'b'.repeat(64), manifest.permissions],
    );
    await query(
      `INSERT INTO plugin_instances(id,tenant_id,installation_id,instance_key,display_name,config,platform_binding,enabled)
      VALUES ($1,$2,$3,'main','QQ插件',$4,$5,true)`,
      [
        i,
        t,
        install,
        { selfId: self, listenPort, accountKey: 'main', listenHost: '127.0.0.1' },
        { connectionId: conn.id },
      ],
    );
    await query(
      "INSERT INTO channel_agent_bindings(id,tenant_id,agent_id,channel_key,plugin_instance_id) VALUES ($1,$2,$3,'qq:main',$4)",
      [randomUUID(), t, a, i],
    );
    await query(
      'INSERT INTO channel_identity_bindings(id,tenant_id,plugin_instance_id,external_user_id,user_id) VALUES ($1,$2,$3,$4,$5)',
      [randomUUID(), t, i, peer, u],
    );
    const headers = { cookie: 'companion_session=' + cookie, 'x-csrf-token': csrf, 'x-agent-id': a };
    const path = '/api/workbench/chat';
    const post = (url: string, payload: object) => app.inject({ method: 'POST', url, headers, payload });
    const prefs = async () => (await app.inject({ method: 'GET', url: path, headers })).json();
    const web = async (content: string) =>
      (await post('/api/agents/' + a + '/conversation/messages', { clientMessageId: randomUUID(), content }))
        .body;
    const { token } = await helper.createServiceClient(ctx, login, {
      scopes: [
        'filmcam:read',
        'batch:read',
        'filmcam:direct_stock',
        'filmcam:direct_cost',
        'filmcam:direct_list',
        'filmcam:direct_sell',
      ],
    });
    const expense = await helper.createServiceClient(ctx, login, { scopes: ['expense:quick_create'] });
    expect(
      (
        await post('/api/workbench/filmcam', {
          op: 'connect',
          origin,
          token,
          version: 0,
          actions: ['stock', 'cost', 'sell', 'list'],
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (await post('/api/workbench/expense', { origin, token: expense.token, allowQuickExpense: true }))
        .statusCode,
    ).toBe(200);
    const current = await prefs();
    expect(current).toMatchObject({ natural: false, qqBinding: null, version: 0 });
    const options = { version: 0, natural: true, qqBinding: current.peers[0].key };
    let idx = 0;
    const envelope = (text: string, over: object = {}) => {
      const id = String(++idx);
      return {
        channel: 'qq',
        accountKey: 'main',
        externalConversationId: 'private:' + peer,
        externalUserId: peer,
        externalMessageId: id,
        externalEventId: 'onebot:' + id,
        conversationType: 'private',
        text,
        receivedAt: new Date().toISOString(),
        rawMeta: {
          actorRef: peer,
          selfId: self,
          accountRef: self,
          messageType: 'private',
          subType: 'friend',
          sourceVersion: 'onebot-v11',
          segments: [{ kind: 'text', text }],
        },
        ...over,
      };
    };
    const ingest = (e: object) => ingestChannelEnvelope(t, i, manifest, e);
    const count = (m = 'filmcam') => ctx.db.prepare('SELECT count(*) n FROM items WHERE module=?').get(m).n;
    expect((await ingest(envelope('记账 买菜10元'))).accepted).toBe(false);
    if (process.env.H_SCREEN_DIR) {
      const { chromium } = await import('playwright');
      const url = await app.listen({ host: '127.0.0.1', port: 0 });
      browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      page.setDefaultTimeout(11000);
      await page.context().addCookies([{ url, name: 'companion_session', value: cookie }]);
      await page.goto(url + '/plugins');
      await page.locator('.wb-connection > summary').click();
      await page.locator('.wb-chat-settings > summary').click();
      await page.getByLabel('允许自然语言记账').check();
      await page.getByLabel('允许操作的主人 QQ').selectOption({ value: options.qqBinding });
      await page.getByText('保存私聊设置').click();
      await page.getByText('已保存私聊设置。').waitFor();
      for (const width of [1440, 1024, 768, 320, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        await page.locator('.wb-chat-settings').scrollIntoViewIfNeeded();
        await page.waitForTimeout(200);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        await page.screenshot({ path: process.env.H_SCREEN_DIR + '/qq-workbench-' + width + '.png' });
      }
      await page.goto(url + '/chat');
      await page.getByLabel('输入消息').fill('帮我查一下库存');
      await page.getByTestId('send-message').click();
      await page
        .getByText(/暂无投入/)
        .first()
        .waitFor();
      await browser.close();
      browser = undefined;
    } else expect((await post(path, options)).statusCode).toBe(200);
    expect((await post(path, options)).statusCode).toBe(409);
    expect(
      (await ingest(envelope('记账 买菜10元', { externalConversationId: 'private:99999' }))).accepted,
    ).toBe(false);
    expect((await ingest(envelope('记账 买菜10元', { receivedAt: '2020-01-01T00:00:00Z' }))).accepted).toBe(
      false,
    );
    expect(count('expense')).toBe(0);
    const forwarded = envelope('记账 买菜15元');
    forwarded.rawMeta.segments.push({ kind: 'reply', text: '' });
    expect(
      (await ingest(envelope('台账 库存', { rawMeta: { ...forwarded.rawMeta, selfId: '19999' } }))).accepted,
    ).toBe(false);
    const group = envelope('台账 入库 X100 800元', {
      externalConversationId: 'group:88888',
      conversationType: 'group',
      rawMeta: { ...forwarded.rawMeta, messageType: 'group', groupId: '88888' },
    });
    expect((await ingest(group)).enqueued).not.toBe(true);
    await expect(
      ingest(envelope('台账 库存', { externalUserId: '19997', externalConversationId: 'private:19997' })),
    ).rejects.toMatchObject({ code: 'CHANNEL_USER_UNBOUND' });
    expect(
      (await query("SELECT id FROM jobs WHERE tenant_id=$1 AND job_type='channel.workbench'", [t])).rowCount,
    ).toBe(0);
    for (const subType of ['group', 'other', null]) {
      const unverified = envelope('记账 买菜10元');
      expect((await ingest({ ...unverified, rawMeta: { ...unverified.rawMeta, subType } })).accepted).toBe(
        false,
      );
    }
    await startInstance(t, i);
    await delay(220);
    socket = new WebSocket('ws://127.0.0.1:' + listenPort + '/onebot/v11/ws?access_token=' + secret);
    await new Promise<void>((ok, bad) => {
      socket!.onopen = () => ok();
      socket!.onerror = () => bad(Error('OneBot 本地连接失败'));
    });
    const send = (message: string, id = ++idx) =>
      socket!.send(
        JSON.stringify({
          post_type: 'message',
          message_type: 'private',
          sub_type: 'friend',
          time: Math.floor(Date.now() / 1000),
          user_id: Number(peer),
          self_id: Number(self),
          message_id: id,
          sender: { user_id: Number(peer) },
          message,
        }),
      );
    async function next() {
      for (let n = 0; n < 80; n++) {
        const result = await query(
          `SELECT j.payload FROM jobs j JOIN workbench_qq_inbox w ON w.event_key=j.payload->>'key'
          AND w.tenant_id=j.tenant_id WHERE j.tenant_id=$1 AND j.job_type='channel.workbench' AND w.payload IS NOT NULL ORDER BY j.created_at`,
          [t],
        );
        if (result.rows[0]) {
          const payload = result.rows[0].payload;
          expect(Object.keys(payload)).toEqual(['key']);
          return payload.key;
        }
        await delay(40);
      }
      throw Error('未收到工作台任务');
    }
    async function reply() {
      const key = await next();
      const before = replies.length;
      for (let n = 0; n < 10 && replies.length === before; n++) {
        if (!(await processOneJob('qq-workbench-test'))) break;
      }
      expect(replies.length).toBe(before + 1);
      await handleQqWorkbench(t, key);
      expect(replies.length).toBe(before + 1);
      return replies.at(-1)!;
    }
    const qq = async (text: string) => {
      send(text);
      return reply();
    };
    await ingest(forwarded);
    expect(await reply()).toContain('单独发送文字');
    expect(count('expense')).toBe(0);
    send('昨天在日本收了台RB67，花了12000日元', ++idx);
    send('昨天在日本收了台RB67，花了12000日元', idx);
    expect(await reply()).toContain('已入库');
    expect(count()).toBe(1);
    expect(await web('这台维修又花了80块')).toContain('哪台');
    expect(await qq('这台维修又花了80块')).toContain('已追加费用');
    expect(await qq('这台上架了，标价2500元')).toContain('已上架');
    expect(await qq('这台发货了，2500元')).toContain('没有记售出');
    expect(await qq('买家确认收货了，帮我记一下')).toContain('成交价');
    const price = envelope('2500元，手续费25元');
    expect((await ingest(price)).enqueued).toBe(true);
    expect(await reply()).toContain('已记为已售');
    // A delayed duplicate must not go to ordinary conversation after the question is consumed.
    expect(await ingest(price)).toMatchObject({ duplicate: true, enqueued: false });
    expect(await qq('台账 F-00001')).toContain('净回款 2,475 元');
    expect(await qq('昨天午饭花了28.50元，帮我记一下')).toContain('28.5');
    expect(await web('帮我记一下，买菜花了15块')).toContain('15 元');
    expect(count('expense')).toBe(2);
    expect(await web('今天收了台RB67，花了1万2日元')).toContain('已入库');
    expect(await web('这台维修又花了80块')).toContain('F-00002');
    const choices = await qq('台账 RB67 维修费 35元');
    const pick = choices.match(/F-00002.*?选 (\d+)/)![1]!;
    expect(await qq('选 ' + pick)).toContain('已追加费用');
    expect(await qq('选 ' + pick)).toContain('已过期');
    const sell = await qq('台账 售出 F-00002 2400元');
    const code = sell.match(/确认收货 (\d+)/)![1]!;
    expect(await qq('选 ' + code)).toContain('买家确认收货');
    expect(await qq('确认收货 ' + code)).toContain('已记为已售');
    expect(await qq('台账 F-00002')).toContain('单机额外费用 115 元');
    expect(
      (await query("SELECT id FROM social_delivery_receipts WHERE tenant_id=$1 AND status='sent'", [t]))
        .rowCount,
    ).toBe(replies.length);
    const msg = envelope('记账 咖啡12元');
    expect((await ingest(msg)).enqueued).toBe(true);
    const queued = await next();
    expect((await post(path, { ...options, qqBinding: null, version: 1 })).statusCode).toBe(200);
    await expect(handleQqWorkbench(t, queued)).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    expect(count('expense')).toBe(2);
    expect((await query('SELECT id FROM messages WHERE tenant_id=$1', [t])).rowCount).toBe(0);
    expect((await query('SELECT id FROM observations WHERE tenant_id=$1', [t])).rowCount).toBe(0);
  } finally {
    await browser?.close();
    socket?.close();
    await stopInstance(i);
    await app.close();
    gateway.close();
    delete process.env.PILGRIM_WORKBENCH_ORIGIN;
    await helper.stopServer();
    await closePool();
  }
});

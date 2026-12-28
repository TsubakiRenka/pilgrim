import { test, expect, vi } from 'vitest';
import { randomUUID, createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { query, closePool } from '../../src/db/pool.js';
import { buildApp } from '../../src/http/app.js';

test('owner Web → Workbench 0.12.0 temporary SQLite → human decision → scoped read/cancel/undo', async () => {
  expect(process.env.H_PRIVATE_TEST).toBe('isolated');
  expect(new URL(process.env.DATABASE_URL!).hostname).toBe('127.0.0.1');
  const helper = createRequire(import.meta.url)(resolve(process.env.WORKBENCH_TEST_ROOT!, 'test/helpers.js'));
  const ctx = await helper.startServer();
  const login = await helper.login(ctx);
  const { token, client } = await helper.createServiceClient(ctx, login, {
    scopes: [
      'memo:read',
      'memo:propose',
      'memo:delete',
      'event:read',
      'event:propose',
      'batch:read',
      'batch:propose',
      'expense:read',
      'expense:propose',
      'filmcam:read',
      'filmcam:propose',
      'film:read',
      'books:read',
      'events:read',
      'files:read',
    ],
  });
  const t = randomUUID(),
    u = randomUUID(),
    a = randomUUID(),
    b = randomUUID(),
    csrf = randomUUID(),
    secret = randomUUID();
  vi.stubEnv('PILGRIM_WORKBENCH_ORIGIN', ctx.base);
  vi.stubEnv('WEB_DIST_DIR', 'apps/web/dist');
  const app = await buildApp();
  const headers = { 'x-csrf-token': csrf, 'x-agent-id': a, cookie: 'companion_session=' + secret };
  const call = async (payload: object, status = 200, endpoint = 'command', agent = a as string) => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/workbench/' + endpoint,
      headers: { ...headers, 'x-agent-id': agent },
      payload,
    });
    expect(r.body).not.toContain(token);
    expect(r.statusCode, r.statusCode === status ? '' : r.body.slice(0, 400)).toBe(status);
    return r.json();
  };
  try {
    await query("INSERT INTO tenants(id,name) VALUES($1,'workbench')", [t]);
    await query("INSERT INTO users(id,tenant_id,username,password_hash) VALUES($1,$2,$3,'disabled')", [
      u,
      t,
      'owner-' + u.slice(0, 8),
    ]);
    for (const id of [a, b])
      await query('INSERT INTO agents(id,tenant_id,name) VALUES($1,$2,$3)', [id, t, '测试' + id.slice(0, 4)]);
    await query(
      "INSERT INTO sessions(id,tenant_id,user_id,token_hash,csrf_token,expires_at) VALUES($1,$2,$3,$4,$5,now()+interval '20 minutes')",
      [randomUUID(), t, u, createHash('sha256').update(secret).digest('hex'), csrf],
    );
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/workbench/access',
          headers: { cookie: headers.cookie },
          payload: { op: 'probe', token, origin: ctx.base },
        })
      ).statusCode,
    ).toBe(403);
    const probe = { op: 'probe', token, origin: ctx.base };
    const caps = await call(probe, 200, 'access');
    const grants = [
      'memo:read',
      'memo:create',
      'memo:update',
      'memo:delete',
      'memo:undo',
      'event:read',
      'events:read',
      'files:read',
    ];
    const config = { ...probe, op: 'connect', version: 0, revision: caps.revision, grants };
    await call({ ...config, grants: ['events:read'] }, 403, 'access');
    const access = await call(config, 200, 'access');
    expect(access.connected).toBe(true);
    await call(config, 409, 'access');
    const version = access.version;
    const memo = { module: 'memo', version };
    const approve = async (pid: string) => {
      const r = await helper.adminFetch(ctx, login, '/api/agent/v1/pending/' + pid + '/approve', {
        method: 'POST',
        body: {},
      });
      expect(r.status).toBe(200);
    };
    expect((await call({ op: 'schema', ...memo })).fields.some((f: any) => f.key === 'title')).toBe(true);
    await call({ op: 'modules', version }, 403, 'command', b);
    await call({ op: 'query', version, module: 'expense' }, 403);
    await call(
      {
        op: 'propose',
        version,
        module: 'event',
        action: 'create',
        fields: { title: '拒绝' },
        requestId: randomUUID(),
      },
      403,
    );
    const create = {
      op: 'propose',
      ...memo,
      action: 'create',
      fields: { title: '日落选片', content: '先选三张' },
      requestId: randomUUID(),
    };
    const count = async () => (await call({ op: 'query', ...memo, q: '日落选片' })).total;
    await call({ ...create, fields: { ...create.fields, action: 'delete' } }, 403);
    const p = await call(create);
    expect(p.status).toBe('pending');
    expect(await count()).toBe(0);
    expect((await call(create)).pendingId).toBe(p.pendingId);
    await call({ ...create, fields: { title: '另一条' } }, 409);
    await approve(p.pendingId);
    const ok = await call({ op: 'pending', version, pendingId: p.pendingId });
    expect(ok.status).toBe('confirmed');
    expect(await count()).toBe(1);
    if (process.env.WB_BROWSER === '1') {
      const base = await app.listen({ host: '127.0.0.1', port: 0 });
      const { chromium } = await import('playwright');
      const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
      try {
        const page = await browser.newPage();
        page.setDefaultTimeout(9500);
        await page.context().addCookies([{ url: base, name: 'companion_session', value: secret }]);
        await page.goto(base + '/chat');
        await page.getByLabel('输入消息').waitFor();
        await page.getByTestId('chat-add-button').click();
        await page.getByRole('menuitem', { name: '私聊工具' }).click();
        await page.getByText('个人工作台 · 真实连接').click();
        await page.getByLabel('工作台功能').selectOption('module:memo');
        await page.getByRole('button', { name: '查询备忘录' }).click();
        await page.getByText('日落选片', { exact: true }).waitFor();
        for (const width of [1440, 1024, 768, 390, 320]) {
          await page.setViewportSize({ width, height: 850 });
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
          ).toBe(true);
          if (process.env.H_SCREEN_DIR && [1440, 390].includes(width))
            await page.screenshot({ path: process.env.H_SCREEN_DIR + '/memo-' + width + '.png' });
        }
        await page.getByRole('button', { name: '新增备忘录' }).click();
        await page.getByLabel(/标题/).fill('取消试验');
        await page.getByRole('button', { name: '提交新增申请' }).click();
        await page.getByText('等待在工作台确认', { exact: false }).first().waitFor();
        await page.getByRole('button', { name: '取消申请' }).click();
        await page.getByText('已取消', { exact: false }).first().waitFor();
        expect((await call({ op: 'query', ...memo, q: '取消试验' })).total).toBe(0);
        await page.goto(base + '/proposals');
        await page.locator('.wb-desk summary').click();
        await page.getByRole('button', { name: '刷新申请记录' }).click();
        await page.getByText('已确认并执行').first().waitFor();
      } finally {
        await browser.close();
      }
    }
    const id = ok.result.itemId;
    const entry = (await call({ op: 'get', ...memo, id })).item;
    expect(entry.data.content).toBe('先选三张');
    const change = {
      ...create,
      id,
      action: 'update',
      expectedVersion: entry.recordVersion,
      requestId: randomUUID(),
      fields: { note: '第二次选片' },
    };
    const edit = await call(change);
    await approve(edit.pendingId);
    await call({ ...change, requestId: randomUUID() }, 409);
    const updated = (await call({ op: 'get', ...memo, id })).item;
    const del = {
      op: 'propose',
      ...memo,
      action: 'delete',
      id,
      expectedVersion: updated.recordVersion,
      requestId: randomUUID(),
    };
    const wait = await call(del);
    expect((await call({ op: 'cancel', pendingId: wait.pendingId, version })).status).toBe('cancelled');
    const undo = await call({ ...del, action: 'undo', original: edit.pendingId, requestId: randomUUID() });
    await approve(undo.pendingId);
    expect((await call({ op: 'get', ...memo, id })).item.data.note).toBeFalsy();
    const history = (await call({ op: 'pending', version })).items;
    expect(history).toHaveLength(process.env.WB_BROWSER === '1' ? 5 : 4);
    const current = (await call({ op: 'get', ...memo, id })).item;
    const removal = await call({ ...del, expectedVersion: current.recordVersion, requestId: randomUUID() });
    await approve(removal.pendingId);
    expect(await count()).toBe(0);
    const deleted = await call({ op: 'pending', version, pendingId: removal.pendingId });
    expect(deleted.status).toBe('confirmed');
    expect(deleted.result?.recordVersion).toBe(current.recordVersion + 1);
    const restoreArgs = {
      ...del,
      action: 'undo',
      original: removal.pendingId,
      expectedVersion: deleted.result.recordVersion,
      requestId: randomUUID(),
    };
    const patched = process.env.WB_RESTORE === '1';
    expect((await call({ op: 'modules', version })).restoreDeleted).toBe(patched);
    if (patched) {
      const restore = await call(restoreArgs);
      expect(restore.status).toBe('pending');
      expect(await count()).toBe(0);
      await approve(restore.pendingId);
      expect(await count()).toBe(1);
      const item = (await call({ op: 'get', ...memo, id })).item;
      expect(item.recordVersion).toBe(current.recordVersion + 2);
      const past = await call({ ...restoreArgs, requestId: randomUUID() });
      const refusal = await helper.adminFetch(
        ctx,
        login,
        '/api/agent/v1/pending/' + past.pendingId + '/approve',
        { method: 'POST', body: {} },
      );
      expect(refusal.status).toBe(409);
      expect(await count()).toBe(1);
    } else {
      await call(restoreArgs, 409);
      expect(await count()).toBe(0);
    }
    expect((await call({ op: 'brief', date: '2026-12-28', version })).memos).toBeInstanceOf(Array);
    expect(
      (await call({ op: 'special', operation: 'list', module: 'files', version })).entries,
    ).toBeInstanceOf(Array);
    await call({ op: 'special', operation: 'text', module: 'files', version, path: '../x.txt' }, 403);
    expect((await call({ op: 'events', version })).items.length).toBeGreaterThan(0);
    expect((await call({ op: 'events', version })).items).toHaveLength(0);
    expect((await query('SELECT * FROM workbench_connections WHERE tenant_id=$1', [t])).rowCount).toBe(0);
    expect(
      JSON.stringify((await query('SELECT * FROM workbench_access WHERE tenant_id=$1', [t])).rows),
    ).not.toContain(token);
    expect((await query('SELECT * FROM messages WHERE tenant_id=$1', [t])).rowCount).toBe(0);
    ctx.db.prepare("DELETE FROM service_grants WHERE client_id=? AND scope='memo:read'").run(client.id);
    await call({ op: 'query', ...memo }, 403);
    const off = await call({ op: 'disconnect', version }, 200, 'access');
    await call({ op: 'modules', version }, 403);
    // A separate, explicitly expanded selection, still without any direct-entry grant.
    const examples = [
      { module: 'event', fields: { title: '交片', date: '2026-12-30' } },
      { module: 'batch', fields: { title: '胶卷批次', amount: 0 } },
      { module: 'expense', fields: { title: '显影费', amount: 12.5, type: 'expense' } },
      { module: 'filmcam', fields: { title: '测试机身', amount: 100, keep: false, sellPrice: 0 } },
    ];
    const expanded = await call(probe, 200, 'access');
    expect(expanded.modules.map((m: { moduleId: string }) => m.moduleId).sort()).toEqual([
      'batch',
      'books',
      'event',
      'expense',
      'files',
      'film',
      'filmcam',
      'memo',
    ]);
    const after = await call(
      {
        ...config,
        version: off.version,
        revision: expanded.revision,
        grants: [
          ...examples.flatMap((e) => [e.module + ':read', e.module + ':create']),
          'film:read',
          'books:read',
        ],
      },
      200,
      'access',
    );
    expect((await call({ op: 'pending', version: after.version })).items).toHaveLength(0);
    for (const example of examples) {
      const request = {
        op: 'propose',
        version: after.version,
        action: 'create',
        requestId: randomUUID(),
        ...example,
      };
      const pending = await call(request);
      expect(pending.status).toBe('pending');
      const records = () =>
        call({ op: 'query', module: example.module, version: after.version, q: example.fields.title });
      expect((await records()).total).toBe(0);
      await approve(pending.pendingId);
      const [record] = (await records()).items;
      expect(record.title).toBe(example.fields.title);
      if (example.module === 'filmcam') expect(record.data).toMatchObject({ keep: false, sellPrice: 0 });
      if (example.module === 'expense') expect(record.amount).toBe(12.5);
    }
    for (const module of ['film', 'books']) {
      expect(await call({ op: 'special', module, operation: 'list', version: after.version })).toBeDefined();
    }
    expect((await query('SELECT * FROM workbench_connections WHERE tenant_id=$1', [t])).rowCount).toBe(0);
    await call({ op: 'disconnect', version: after.version }, 200, 'access');
  } finally {
    vi.unstubAllEnvs();
    await app.close();
    await helper.stopServer();
    await closePool();
  }
});

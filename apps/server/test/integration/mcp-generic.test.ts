import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test, expect, vi } from 'vitest';
import { buildApp } from '../../src/http/app.js';
import { query, closePool } from '../../src/db/pool.js';

test('HTTP MCP • independent owner channels, one-shot approvals, replay and revocation', async () => {
  expect(process.env.H_PRIVATE_TEST).toBe('isolated');
  expect(['localhost', '127.0.0.1']).toContain(new URL(process.env.DATABASE_URL!).hostname);
  const token = randomUUID(),
    cookie = randomUUID(),
    csrf = randomUUID(),
    t = randomUUID(),
    a = randomUUID(),
    u = randomUUID();
  let title = '回显',
    calls = 0;
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer ' + token) {
      res.writeHead(401).end();
      return;
    }
    if (req.method === 'DELETE') {
      res.writeHead(204).end();
      return;
    }
    const buf = [];
    for await (const v of req) buf.push(v);
    const { id, method, params } = JSON.parse(Buffer.concat(buf).toString());
    if (!id) {
      res.writeHead(202).end();
      return;
    }
    let result;
    if (method === 'initialize') {
      res.setHeader('Mcp-Session-Id', 'abc');
      result = {
        protocolVersion: params.protocolVersion,
        serverInfo: { name: 'Local', version: '1' },
        capabilities: { tools: {} },
      };
    } else if (req.headers['mcp-session-id'] !== 'abc') {
      res.writeHead(400).end();
      return;
    } else if (method === 'tools/list') {
      result = {
        tools: [
          { name: 'echo', title, inputSchema: { type: 'object', properties: { value: { type: 'string' } } } },
        ],
      };
    } else if (method === 'tools/call') {
      calls++;
      result = { content: [{ type: 'text', text: params.arguments.value + ' ' + token }] };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n\n');
      return;
    }
    res
      .writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/mcp';
  if (process.env.MCP_BROWSER === '1') vi.stubEnv('WEB_DIST_DIR', 'apps/web/dist');
  const app = await buildApp();
  const headers = { cookie: 'companion_session=' + cookie, 'x-csrf-token': csrf, 'x-agent-id': a };
  const send = (url: string, payload: object) => app.inject({ method: 'POST', url, headers, payload });
  const get = async (path = '') =>
    (await app.inject({ method: 'GET', url: '/api/mcp' + path, headers })).json();
  const post = (path: string, payload: object) => send('/api/mcp/' + path, payload);
  const message = '/mcp echo {"value":"hi"}';
  const web = (clientMessageId = randomUUID()) =>
    send('/api/agents/' + a + '/conversation/messages', { content: message, clientMessageId });
  const input = (bearer: string, text: string, messageId = randomUUID()) =>
    app.inject({
      method: 'POST',
      url: '/api/inputs/messages',
      headers: { authorization: 'Bearer ' + bearer },
      payload: { messageId, text },
    });
  try {
    await query("INSERT INTO tenants(id,name) VALUES ($1,'MCP')", [t]);
    await query("INSERT INTO users(id,tenant_id,username,password_hash) VALUES ($1,$2,$3,'disabled')", [
      u,
      t,
      'mcp-' + u.slice(0, 10),
    ]);
    await query("INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'测试')", [a, t]);
    await query(
      "INSERT INTO sessions(id,tenant_id,user_id,token_hash,csrf_token,expires_at) VALUES($1,$2,$3,$4,$5,now()+interval '15 minutes')",
      [randomUUID(), t, u, createHash('sha256').update(cookie).digest('hex'), csrf],
    );
    expect((await get()).prior).toBe(false);
    await query('INSERT INTO mcp_upgrade(tenant_id,user_id,agent_id) VALUES ($1,$2,$3)', [t, u, a]);
    expect((await get()).prior).toBe(true);
    const first = (await post('inputs', { name: 'A' })).json(),
      second = (await post('inputs', { name: 'B', chat: true })).json();
    expect(first.token).toHaveLength(43);
    const base = { url, token, local: true };
    expect((await post('test', { ...base, local: false })).statusCode).toBeGreaterThanOrEqual(400);
    const testResult = await post('test', base);
    expect(testResult.statusCode, testResult.body).toBe(200);
    const opt = {
      ...base,
      revision: testResult.json().revision,
      grants: { inputs: [first.id] },
      migrate: true,
    };
    title = '变更';
    expect((await post('save', opt)).statusCode).toBe(409);
    title = '回显';
    const saved = await post('save', opt);
    expect(saved.statusCode, saved.body).toBe(200);
    const id = saved.json().id;
    const inv = await get();
    expect(inv.prior).toBe(false);
    for (const secret of [first.token, second.token, token])
      expect(JSON.stringify(inv)).not.toContain(secret);
    expect((await input('bad', message)).statusCode).toBe(401);
    expect((await input(second.token, message)).body).toContain('找不到唯一');
    expect((await input(first.token, '普通问候')).json().handled).toBe(false);
    const req = randomUUID();
    const sent = await web(req);
    expect(sent.body).toContain('待确认');
    const items = (await get('/pending')).items;
    expect(items).toHaveLength(1);
    const expected = items[0];
    expect(expected.args).toEqual({ value: 'hi' });
    const local = await input(first.token, message);
    const code = local.json().text.match(/确认执行 (\d{6})/)?.[1];
    expect(code).toHaveLength(6);
    expect((await get('/pending')).items).toHaveLength(1);
    expect((await input(second.token, '确认执行 ' + code)).body).toContain('不属于');
    const decide = { id: expected.id, digest: expected.digest, approve: true };
    expect((await post('decision', { ...decide, digest: '0'.repeat(64) })).statusCode).toBe(409);
    expect(calls).toBe(0);
    const attempted = await Promise.all([post('decision', decide), post('decision', decide)]);
    expect(attempted.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(attempted.find((r) => r.statusCode === 200)!.json().text).toBe('hi [已隐藏]');
    expect((await web(req)).body).toContain('没有重复执行');
    expect(calls).toBe(1);
    expect((await input(first.token, '确认执行 ' + code)).json().text).toContain('hi');
    expect((await input(first.token, '确认执行 ' + code)).json().text).toContain('已使用');
    expect(calls).toBe(2);
    await web();
    expect((await get('/pending')).items).toHaveLength(1);
    expect((await post('inputs', { id: first.id })).statusCode).toBe(200);
    expect((await get('/pending')).items).toHaveLength(0);
    expect((await input(first.token, '/mcp')).statusCode).toBe(401);
    expect((await get()).services[0].grants.inputs).toEqual([]);
    expect((await post('disable', { id, version: 1 })).statusCode).toBe(409);
    expect((await post('disable', { id, version: 2 })).statusCode).toBe(200);
    expect((await web()).body).toContain('找不到唯一');
    expect((await post('remove', { id, version: 3 })).statusCode).toBe(200);
    expect((await get()).services).toEqual([]);
    if (process.env.MCP_BROWSER === '1') {
      const { chromium } = await import('playwright');
      const origin = await app.listen({ host: '127.0.0.1', port: 0 });
      const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
      try {
        const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
        page.setDefaultTimeout(10000);
        await page.context().addCookies([{ url: origin, name: 'companion_session', value: cookie }]);
        await page.goto(origin + '/preferences');
        await page.getByRole('link', { name: '插件中心', exact: true }).click();
        await page.getByRole('tab', { name: 'MCP 工具' }).click();
        const click = async (name: string) => page.getByRole('button', { name, exact: true }).click();
        await click('添加 MCP');
        await page
          .getByPlaceholder(/mcpServers/)
          .fill(
            JSON.stringify({ mcpServers: { Local: { url, headers: { Authorization: 'Bearer ' + token } } } }),
          );
        await page.getByRole('checkbox', { name: /可信局域网/ }).check();
        await click('测试连接');
        await page.getByRole('checkbox', { name: '网页私聊' }).waitFor();
        const usage = page.getByText('/mcp echo', { exact: true });
        expect(await usage.isVisible()).toBe(false);
        await page.getByText('每次执行前确认 · 查看用法').click();
        await usage.waitFor();
        expect(await page.getByRole('dialog').innerText()).not.toContain(token);
        await click('保存并启用');
        await page.getByText('Local', { exact: true }).waitFor();
        await page.getByRole('link', { name: '陪伴', exact: true }).click();
        await page.getByLabel('输入消息').fill(message);
        await click('发送');
        await page.getByRole('link', { name: /去确认这次操作/ }).click();
        const item = page.locator('[data-pending-source="mcp"]');
        await item.getByText(/"value": "hi"/).waitFor();
        expect(calls).toBe(2);
        await item.getByRole('button', { name: '确认一次' }).click();
        await page.getByText('hi [已隐藏]', { exact: true }).waitFor();
        expect(calls).toBe(3);
        await page.goto(origin + '/plugins?section=mcp');
        await click('停用');
        await page.getByRole('button', { name: '重新连接' }).waitFor();
        expect((await get()).services[0].active).toBe(false);

        // A member retains their own consent and privacy controls, without owner-only settings.
        await query("UPDATE users SET role='member' WHERE id=$1", [u]);
        await page.goto(origin + '/preferences');
        await page.getByRole('link', { name: '权限与隐私', exact: true }).waitFor();
        expect(await page.getByRole('link', { name: '插件中心', exact: true }).count()).toBe(0);
        expect(await page.getByRole('link', { name: '伙伴与人格', exact: true }).count()).toBe(0);
        expect((await post('test', base)).statusCode).toBe(403);
      } finally {
        await browser.close();
      }
    }
  } finally {
    server.close();
    await app.close();
    await closePool();
  }
});

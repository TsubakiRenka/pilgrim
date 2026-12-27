import { test, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { query, closePool } from '../../src/db/pool.js';
import * as m from '../../src/plugins/manager.js';
import { invokePrivate, dispatchApproved } from '../../src/plugins/private-tools.js';
import { pending, decide, receipt, reserve } from '../../src/plugins/private-ledger.js';
import { discoverSubjectTools } from '../../src/domain/subject-tool-service.js';

// ONLY pinned synthetic fixtures. Replace container invocation in this test process, never in server code.
vi.mock('../../src/plugins/sandbox.js', async (orig) => ({
  ...(await orig<typeof import('../../src/plugins/sandbox.js')>()),
  assertPluginRunnable: () => ({ runtime: 'fixture' }),
  verifySandbox: async () => {},
  buildSandboxCommand: ({ pluginDir }: { pluginDir: string }) => ({
    command: process.execPath,
    args: [resolve(pluginDir, 'index.js')],
    env: {},
  }),
}));
test('H × W × Q: PostgreSQL, ZIP, actual stdio, policies, concurrency and recovery', async () => {
  expect(process.env.H_PRIVATE_TEST).toBe('isolated');
  expect(new URL(process.env.DATABASE_URL!).hostname).toBe('127.0.0.1');
  const o = { tenantId: randomUUID(), agentId: randomUUID(), userId: randomUUID() },
    t = o.tenantId;
  try {
    await query("INSERT INTO tenants(id,name) VALUES ($1,'H test')", [t]);
    await query("INSERT INTO users(id,tenant_id,username,password_hash) VALUES ($1,$2,$3,'disabled')", [
      o.userId,
      t,
      'owner-' + t.slice(0, 4),
    ]);
    await query("INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'测试伙伴')", [o.agentId, t]);
    const ids: string[] = [];
    for (const [path, hash] of [
      [process.env.W_ZIP!, '136dd38b7f46ace19e5f0b02b1847d9741c728c7e9ef809e85977a5d1dfac545'],
      [process.env.Q_ZIP!, '7cd142b8d7eaef580737a14c0186ca2787bc4544ffb535bbc87fa3ead17ec4fd'],
    ]) {
      const zip = readFileSync(path);
      expect(createHash('sha256').update(zip).digest('hex')).toBe(hash);
      const preview = await m.previewPluginZip(t, zip);
      const { installation, manifest } = await m.installPluginZip(t, zip, o);
      expect(preview.manifest.id).toBe(manifest.id);
      const spec = {
        installationId: String(installation.id),
        instanceKey: manifest.id,
        displayName: manifest.name,
        config: {},
        platformBinding: {},
        enabled: true,
      };
      await expect(m.createInstance(t, spec, o)).rejects.toThrow();
      await m.approveInstallation(t, spec.installationId, o);
      const instance = await m.createInstance(t, spec, o);
      const id = String(instance.id);
      ids.push(id);
      if (manifest.id === 'pilgrim-qzone')
        await m.setInstanceBindings(t, id, [{ capabilityKey: 'op.qzone.bridge', mode: 'default' }], o);
      expect((await discoverSubjectTools(t, 'web', 'private', o)).some((x) => x.pluginInstanceId === id)).toBe(
        false,
      );
      for (const c of manifest.capabilityDeclarations ?? [])
        await query(
          `INSERT INTO plugin_social_policies
        (id,tenant_id,plugin_instance_id,subject_type,subject_ref,action,mode)
        VALUES($1,$2,$3,'global','*',$4,$5)`,
          [randomUUID(), t, id, c.key, c.accessType === 'read' ? 'allow_simulated' : 'confirm'],
        );
    }
    const tools = await discoverSubjectTools(t, 'web', 'private', o);
    expect(tools.filter((x) => x.privateOnly)).toHaveLength(10);
    for (const ch of ['web', 'qq'] as const)
      expect((await discoverSubjectTools(t, ch, 'group', o)).some((x) => x.privateOnly)).toBe(false);
    expect(
      (await discoverSubjectTools(t, 'web', 'private', { ...o, userId: randomUUID() })).some((x) => x.privateOnly),
    ).toBe(false);
    const run = (name: string, args: Record<string, unknown>, key: string = randomUUID()) =>
      invokePrivate(o, name, args, key);
    const bill = {
      amountMinor: 2850,
      direction: 'expense',
      date: '2026-12-27',
      category: '午餐',
      currency: 'CNY',
    };
    await expect(run('workspace.bills.create', { ...bill, operationId: 'forged' })).rejects.toThrow();
    const start = await run('workspace.bills.create', bill, 'abc');
    expect(start.state).toBe('pending');
    await expect(run('workspace.bills.create', { ...bill, amountMinor: 124 }, 'abc')).rejects.toThrow();
    const approve = async (id: string, yes = true) => {
      const r = (await pending(o)).find((x) => x.id === id)!;
      return decide(o, r.id, r.digest, yes, dispatchApproved);
    };
    await expect(decide(o, start.id, 'bad', true, dispatchApproved)).rejects.toThrow();
    const [r] = await pending(o);
    await Promise.all(Array.from({ length: 10 }, () => decide(o, r.id, r.digest, true, dispatchApproved)));
    expect((await receipt(o, r.id)).state).toBe('succeeded');
    await m.stopInstance(ids[0]);
    expect((await run('workspace.bills.create', bill, 'abc')).id).toBe(r.id);
    expect(
      (await run('workspace.bills.list', { startDate: '2026-12-01', endDate: '2026-12-31' })).result.outputSummary
        .bills,
    ).toHaveLength(1);
    expect((await approve((await run('workspace.bills.create', bill)).id, false)).state).toBe('cancelled');
    expect((await run('qzone.feed.list', {})).state).toBe('succeeded');
    await expect(
      run('qzone.post.create', { text: 'a', audience: 'private', mediaIds: [randomUUID()] }),
    ).rejects.toThrow();
    const otherAgent = randomUUID(),
      imageId = randomUUID();
    await query("INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'Other')", [otherAgent, t]);
    await query(
      `INSERT INTO media_objects(id, tenant_id, agent_id, user_id, kind, mime, size_bytes, sha256, storage_path, retention_class)
      VALUES ($1,$2,$3,$4,'image','image/png',10,$5,$6,'session')`,
      [imageId, t, otherAgent, o.userId, '0'.repeat(64), 'mock/' + imageId],
    );
    await expect(
      run('qzone.post.create', { text: 'a', audience: 'private', mediaIds: [imageId] }),
    ).rejects.toThrow();
    await query('UPDATE media_objects SET agent_id=$2 WHERE id=$1', [imageId, o.agentId]);
    const photo = await run('qzone.post.create', { text: 'a', audience: 'private', mediaIds: [imageId] });
    await query('UPDATE media_objects SET deleted_at=now() WHERE id=$1', [imageId]);
    expect((await approve(photo.id)).state).toBe('failed');
    for (const [name, args] of Object.entries({
      'qzone.post.create': { text: '合成样本', audience: 'private' },
      'qzone.comment.create': { text: 'hi', postId: 'demo' },
      'qzone.post.like': { postId: 'demo' },
    })) {
      const x = await approve((await run(name, args)).id);
      expect(x.result, JSON.stringify(x)).toMatchObject({
        status: 'succeeded',
        outputSummary: { writeCalls: 1, simulated: true },
      });
    }
    expect((await run('qzone.comments.list', { postId: 'demo' })).state).toBe('succeeded');
    const event = {
      title: '整理照片',
      start: '2026-12-27T23:30:00+08:00',
      end: '2026-12-28T00:30:00+08:00',
      timezone: 'Asia/Shanghai',
    };
    const created = await approve((await run('workspace.calendar.create', event)).id);
    expect(created.state, JSON.stringify(created)).toBe('succeeded');
    const list = await run('workspace.calendar.list', {
      rangeStart: event.start,
      rangeEnd: event.end,
      timezone: event.timezone,
    });
    expect(list.result.outputSummary.events).toHaveLength(1);
    const item = list.result.outputSummary.events[0];
    const change = { eventId: item.eventId ?? item.id, expectedVersion: item.version, title: '挑选照片' };
    const updated = await approve((await run('workspace.calendar.update', change)).id);
    expect(updated.state, JSON.stringify(updated)).toBe('succeeded');
    expect((await approve((await run('workspace.calendar.update', change)).id)).state).toBe('failed');
    const expired = await run('workspace.bills.create', bill);
    await query("UPDATE private_plugin_operations SET expires_at=now()-interval '1 second' WHERE id=$1", [
      expired.id,
    ]);
    expect((await receipt(o, expired.id)).state).toBe('expired');
    await expect(m.upgradeInstance(t, ids[0], readFileSync(process.env.Q_ZIP!), o)).rejects.toThrow();
    await m.stopInstance(ids[0]);
    expect((await m.reconcilePluginInstance(t, ids[0], { ignoreBackoff: true })).status).toBe('recovered');
    expect((await m.healthCheckInstance(t, ids[0])).status).toBe('ok');
    const token = randomUUID(),
      csrf = randomUUID();
    await query(
      "INSERT INTO sessions(id,tenant_id,user_id,token_hash,csrf_token,expires_at) VALUES($1,$2,$3,$4,$5,now()+interval '15 minutes')",
      [randomUUID(), t, o.userId, createHash('sha256').update(token).digest('hex'), csrf],
    );
    const { buildApp } = await import('../../src/http/app.js');
    const app = await buildApp();
    try {
      const headers = { cookie: 'companion_session=' + token, 'x-csrf-token': csrf, 'x-agent-id': o.agentId };
      const url = '/api/agents/' + o.agentId + '/conversation/messages';
      const before = (await query('SELECT count(*) FROM messages WHERE tenant_id=$1', [t])).rows[0].count;
      const resp = await app.inject({
        method: 'POST',
        url,
        headers,
        payload: {
          clientMessageId: randomUUID(),
          content: '/tool workspace.bills.create ' + JSON.stringify(bill),
        },
      });
      expect(resp.body.slice(0, 350)).toContain('event: private_tool');
      expect((await query('SELECT count(*) FROM messages WHERE tenant_id=$1', [t])).rows[0].count).toBe(before);
      const pendingRow = (await pending(o))[0];
      const decision = '/api/subject-tools/operations/' + pendingRow.id + '/decision';
      const noCsrf = await app.inject({
        method: 'POST',
        url: decision,
        headers: { cookie: headers.cookie },
        payload: { digest: pendingRow.digest, approve: true },
      });
      expect(noCsrf.statusCode).toBe(403);
      if (process.env.H_SCREEN_DIR) {
        const { chromium } = await import('playwright');
        const base = await app.listen({ host: '127.0.0.1', port: 0 });
        const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
        try {
          const page = await browser.newPage();
          page.on('pageerror', (err) => console.log('page error', err.message));
          await page.context().addCookies([{ url: base, name: 'companion_session', value: token }]);
          for (const [width, height] of [
            [1440, 950],
            [390, 844],
          ]) {
            await page.setViewportSize({ width, height });
            await page.goto(base + '/proposals');
            await page.getByText('确认本次操作', { exact: true }).first().waitFor({ timeout: 6000 });
            await page.waitForTimeout(350);
            await page.screenshot({ path: process.env.H_SCREEN_DIR + '/pending-' + width + '.png' });
            for (const path of ['plugins', 'growth', 'memories', 'system', 'chat']) {
              await page.goto(base + '/' + path);
              await page.locator('main h1').first().waitFor({ timeout: 6000 });
              await page.waitForTimeout(450);
              expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
              await page.screenshot({ path: process.env.H_SCREEN_DIR + '/' + path + '-home-' + width + '.png' });
            }
            await page.locator('button[aria-label^="添加文件"]').click({ timeout: 5000 });
            await page.getByRole('menuitem', { name: '私聊工具' }).click({ timeout: 5000 });
            const list = page.getByLabel('选择工具', { exact: true });
            await list.selectOption('workspace.bills.create', { timeout: 4000 });
            await page.waitForTimeout(300);
            await page.screenshot({ path: process.env.H_SCREEN_DIR + '/chat-' + width + '.png' });
          }
          await page.getByLabel('选择工具', { exact: true }).selectOption('qzone.feed.list');
          await page.getByRole('button', { name: '查询', exact: true }).click({ timeout: 3000 });
          await page.getByText('模拟 · 执行完成', { exact: true }).waitFor({ timeout: 8000 });
          await page.goto(base + '/plugins');
          await page
            .getByTestId('plugin-store-card')
            .filter({ hasText: 'QQ空间' })
            .getByText('权限与隐私')
            .click({ timeout: 8000 });
          const bridge = page.getByRole('button', { name: '关闭模拟桥接' });
          await bridge.waitFor({ timeout: 6000 });
          await page.waitForTimeout(500);
          await page.screenshot({ path: process.env.H_SCREEN_DIR + '/q-permissions.png' });
          await bridge.click();
          await page.getByRole('button', { name: '开启模拟桥接' }).click({ timeout: 6000 });
          await bridge.waitFor({ timeout: 6000 });
          const editor = page.getByRole('button',{name:/调整策略/}).first();
          await editor.click({timeout:6000});
          const saved = page.waitForResponse(res=>res.url().endsWith('/permissions')&&res.request().method()==='PUT',{timeout:8000});
          await page.getByRole('button',{name:'保存策略',exact:true}).click({timeout:5000});
          expect((await saved).ok()).toBe(true);
          await page.goto(base + '/chat');
          const conversation = (await query('SELECT id FROM conversations WHERE tenant_id=$1 LIMIT 1', [t]))
            .rows[0];
          expect(conversation).toBeTruthy();
          const lines = [
            ['user', '今天带着相机去江边了。'],
            ['assistant', '后来赶上日落了吗？'],
            ['user', '赶上了，太阳落山前刚好拍完最后一张。'],
            ['assistant', '最后一张留给了江面，还是岸边的人？'],
            ['user', '一艘渡船，刚好从光里开过去。'],
            ['assistant', '那张洗出来，记得先给我看看。'],
          ];
          for (const [i, [role, content]] of lines.entries())
            await query(
              `INSERT INTO messages(id, tenant_id, conversation_id, role, content, created_at,owner_user_id,source_channel,visibility_scope)
             VALUES ($1,$2,$3,$4,$5,now()-$6*interval '1 minute',$7,'web','private')`,
              [randomUUID(), t, conversation.id, role, content, lines.length - i, o.userId],
            );
          for (const [width, height, theme] of [
            [390, 844, 'light'],
            [1440, 950, 'dark'],
            [1440, 950, 'light'],
          ] as const) {
            await page.setViewportSize({ width, height });
            await page.evaluate((t) => localStorage.setItem('pilgrim:theme', t), theme);
            await page.reload();
            await page.getByText(lines.at(-1)![1], { exact: false }).first().waitFor({ timeout: 7000 });
            await page.waitForTimeout(300);
            await page.screenshot({ path: process.env.H_SCREEN_DIR + '/thread-' + theme + '-' + width + '.png' });
          }
        } finally {
          await browser.close();
        }
      }
      const cancelled = await app.inject({
        method: 'POST',
        url: decision,
        headers,
        payload: { digest: pendingRow.digest, approve: false },
      });
      expect(cancelled.json().state).toBe('cancelled');
    } finally {
      await app.close();
    }
    const next = await run('workspace.bills.create', bill);
    await query("UPDATE plugin_social_policies SET mode='deny' WHERE plugin_instance_id=$1", [ids[0]]);
    expect((await approve(next.id)).state).toBe('failed');
    const trial = await reserve(
      o,
      { action: 'demo', instanceId: ids[0], installationId: randomUUID(), binding: 'v1' },
      {},
      'crash',
    );
    let calls = 0;
    for (let i = 0; i < 2; i++)
      expect(
        (
          await decide(o, trial.id, trial.digest, true, async () => {
            calls++;
            throw Error();
          })
        ).state,
      ).toBe('unknown_external_outcome');
    expect(calls).toBe(1);
    await expect(receipt({ ...o, agentId: randomUUID() }, trial.id)).rejects.toThrow();
    const current = (await query('SELECT installation_id,version FROM plugin_instances WHERE id=$1', [ids[0]]))
      .rows[0];
    await m.updateInstance(t, ids[0], { expectedVersion: current.version, enabled: false }, o);
    expect((await m.reconcilePluginInstance(t, ids[0])).status).toBe('disabled');
    await m.deleteInstance(t, ids[0], o);
    await m.uninstallInstallation(t, current.installation_id, o);
    expect((await receipt(o, r.id)).state).toBe('succeeded');
    expect((await discoverSubjectTools(t, 'web', 'private', o)).some((x) => x.pluginInstanceId === ids[0])).toBe(
      false,
    );
    console.log(
      'PASS ZIP, default deny, 10 tools, scope, forged ID, 10x concurrent approval, restart, cancellation, Q bridge, revocation, unknown, cross-agent',
    );
  } finally {
    await m.stopAllPlugins();
    await closePool();
  }
});

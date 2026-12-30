import { readFileSync } from 'node:fs';
import { test, expect, vi } from 'vitest';
import { randomUUID, createHash } from 'node:crypto';
import { query, closePool } from '../../src/db/pool.js';
import { buildApp } from '../../src/http/app.js';
import { pending } from '../../src/plugins/private-ledger.js';
import { getPool } from '../../src/db/pool.js';
import { queueSpaceWatches, runSpaceWatch } from '../../src/connections/qzone-watch.js';
import { fixture } from '../qzone-fixture.js';

test('Q-R2 owner → PostgreSQL approval → isolated HTTP, exactly one dispatch', async () => {
  expect(process.env.H_PRIVATE_TEST).toBe('isolated');
  expect(['127.0.0.1', 'localhost']).toContain(new URL(process.env.DATABASE_URL!).hostname);
  const o = { tenantId: randomUUID(), userId: randomUUID(), agentId: randomUUID() };
  const t = o.tenantId,
    i = randomUUID(),
    p = randomUUID(),
    secret = randomUUID(),
    csrf = randomUUID();
  const { state, cfg, close } = await fixture();
  if (process.env.QZONE_BROWSER === '1') vi.stubEnv('WEB_DIST_DIR', 'apps/web/dist');
  const app = await buildApp();
  try {
    vi.stubEnv('PILGRIM_QZONE_INSTANCE_ID', i);
    vi.stubEnv('PILGRIM_QZONE_TOKEN', cfg.token);
    vi.stubEnv('PILGRIM_QZONE_ORIGIN', cfg.origin);
    vi.stubEnv('PILGRIM_QZONE_WRITES', '0');
    await query("INSERT INTO tenants(id,name) VALUES ($1,'space fixture')", [t]);
    await query("INSERT INTO users(id,tenant_id,username,password_hash) VALUES($1,$2,$3,'disabled')", [
      o.userId,
      t,
      'owner-' + t.slice(0, 8),
    ]);
    await query("INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'测试伙伴')", [o.agentId, t]);
    await query(
      "INSERT INTO sessions(id,tenant_id,user_id,token_hash,csrf_token,expires_at) VALUES($1,$2,$3,$4,$5,now()+interval '15 minutes')",
      [randomUUID(), t, o.userId, createHash('sha256').update(secret).digest('hex'), csrf],
    );
    const manifest = JSON.parse(readFileSync('plugins/first-party/qq-onebot/plugin.json', 'utf8'));
    const permissions = manifest.permissions;
    await query(
      `INSERT INTO plugin_installations(id,tenant_id,plugin_id,version,manifest,checksum,source,trust_level,approved_permissions)
   VALUES ($1,$2,'qq-onebot','1.0.0',$3,'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb','builtin','first_party',$4)`,
      [p, t, manifest, permissions],
    );
    await query(
      `INSERT INTO plugin_instances(id,tenant_id,installation_id,instance_key,display_name,config,platform_binding,enabled,desired_enabled)
    VALUES ($1,$2,$3,'main','QQ插件','{"accountKey":"main","selfId":"99999"}','{}',true,true)`,
      [i, t, p],
    );
    await query(
      "INSERT INTO channel_agent_bindings(id,tenant_id,agent_id,channel_key,plugin_instance_id,enabled) VALUES ($1,$2,$3,'qq:main',$4,true)",
      [randomUUID(), t, o.agentId, i],
    );
    await query(
      "INSERT INTO qq_friend_permissions(id,tenant_id,plugin_instance_id,external_user_id,is_friend,read_qzone,comment_qzone,reply_qzone_comment) VALUES ($1,$2,$3,'20001',true,true,true,true)",
      [randomUUID(), t, i],
    );
    for (const k of ['like', 'publish'])
      await query(
        "INSERT INTO plugin_social_policies(id,tenant_id,plugin_instance_id,subject_type,subject_ref,action,mode) VALUES ($1,$2,$3,'global','*',$4,'confirm')",
        [randomUUID(), t, i, 'qq.qzone.' + k],
      );
    const headers = { cookie: 'companion_session=' + secret, 'x-csrf-token': csrf, 'x-agent-id': o.agentId };
    const invoke = async (k: string, args: object, key: string = randomUUID(), channel = 'web') =>
      app.inject({
        method: 'POST',
        url: '/api/subject-tools/invoke',
        headers: { ...headers, 'idempotency-key': key },
        payload: { toolName: 'live.qzone.' + k, args, channel },
      });
    const preview = async (k: string, args: object, key?: string) => {
      const r = await invoke(k, args, key);
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json().result.state).toBe('pending');
      return (await pending(o)).find((x) => x.id === r.json().result.id)!;
    };
    const approve = async (x: { id: string; digest: string }) =>
      (
        await app.inject({
          method: 'POST',
          url: '/api/subject-tools/operations/' + x.id + '/decision',
          headers,
          payload: { approve: true, digest: x.digest },
        })
      ).json();
    const author = '20001',
      post = { author, postId: 'abc' },
      comment = { ...post, text: '试试看' };
    expect((await invoke('read', { author: '20003' })).statusCode).toBe(403);
    expect((await invoke('read', { author }, randomUUID(), 'qq')).statusCode).toBe(403);
    expect((await invoke('comment', comment)).statusCode).toBe(403);
    expect(state.calls).toHaveLength(0);
    const page = await invoke('read', { author });
    expect(page.statusCode, page.body).toBe(200);
    const cursor = page.json().result.result.outputSummary.nextCursor;
    expect(cursor).toBeTruthy();
    expect((await invoke('read', { author, cursor })).statusCode).toBe(200);
    expect((await invoke('read', { author, cursor: cursor + 'bad' })).statusCode).toBeGreaterThanOrEqual(400);
    expect((await invoke('read_comments', post)).json().result.result.outputSummary.items[0].parentId).toBe(
      '9',
    );
    vi.stubEnv('PILGRIM_QZONE_WRITES', '1');
    const watch = (mode: string, version: number) =>
      app.inject({
        method: 'POST',
        url: '/api/qzone/watches',
        headers,
        payload: { mode, author, instanceId: i, version },
      });
    expect((await watch('comment', 0)).statusCode).toBe(200);
    expect((await watch('comment', 0)).statusCode).toBe(409);
    const watchRow = async () => (await query('SELECT * FROM qzone_watches WHERE tenant_id=$1', [t])).rows[0];
    const tick = async () => {
      const w = await watchRow();
      await query('UPDATE qzone_watches SET next_at=now() WHERE id=$1', [w.id]);
      await Promise.all([runSpaceWatch(t, w.id, w.version), runSpaceWatch(t, w.id, w.version)]);
      return (await watchRow()).state;
    };
    await queueSpaceWatches(getPool(), t, new Date(Date.now() + 1000));
    expect(
      (await query("SELECT * FROM jobs WHERE tenant_id=$1 AND job_type='qzone.watch'", [t])).rowCount,
    ).toBe(1);
    expect(await tick()).toBe('baseline');
    expect(await tick()).toBe('checked');
    expect(await pending(o)).toHaveLength(0);
    state.postId = 'p2';
    expect(await tick()).toBe('pending');
    const [suggestion] = await pending(o);
    expect(suggestion.args.postExcerpt).toBe(state.postText);
    expect(state.writes).toHaveLength(0);
    state.postText = '原内容已改变';
    expect((await approve(suggestion)).state).toBe('failed');
    expect(state.writes).toHaveLength(0);
    state.postText = '今天拍了照片';
    state.postId = 'p3';
    expect(await tick()).toBe('checked');
    await query("UPDATE qzone_watches SET proposed_at=now()-interval '7 hours' WHERE tenant_id=$1", [t]);
    state.postId = 'p4';
    expect(await tick()).toBe('pending');
    expect((await watch('off', 1)).statusCode).toBe(200);
    expect(await pending(o)).toHaveLength(0);
    const calls = state.calls.length;
    await tick();
    expect(state.calls).toHaveLength(calls);
    expect(state.writes).toHaveLength(0);
    state.postId = 'abc';
    if (process.env.QZONE_BROWSER === '1') {
      const { chromium } = await import('playwright');
      const base = await app.listen({ host: '127.0.0.1', port: 0 });
      const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
      try {
        const web = await browser.newPage();
        web.setDefaultTimeout(20000);
        await web.context().addCookies([{ url: base, name: 'companion_session', value: secret }]);
        await web.goto(base + '/plugins?plugin=qq-onebot&tab=overview');
        await web.getByRole('button', { name: 'QQ 空间', exact: true }).click();
        await web.getByLabel('选择空间好友').selectOption(author);
        await web.getByText(/关注这位好友的新动态/).click();
        await web.getByRole('button', { name: '开启评论建议' }).click();
        await web.getByRole('button', { name: '关闭关注' }).click();
        await web.getByRole('button', { name: '关闭关注' }).waitFor({ state: 'hidden' });
        await web.getByRole('button', { name: '读取动态' }).click();
        await web.getByText('今天拍了照片').waitFor();
        await web.getByRole('button', { name: '写评论' }).click();
        await web.getByLabel('评论这条动态').fill('先预览再取消');
        await web.getByRole('button', { name: '送到待确认中心', exact: true }).click();
        await web.getByRole('link', { name: '核对并确认 →' }).click();
        await web.getByText('真实 QQ 空间 · 评论').waitFor();
        await web.getByText('先预览再取消', { exact: false }).first().waitFor();
        await web
          .locator('.approval-sheet')
          .filter({ hasText: '真实 QQ 空间' })
          .getByRole('button', { name: '取消' })
          .click();
        await web.getByText('真实 QQ 空间 · 评论').waitFor({ state: 'hidden' });
        expect(state.writes).toHaveLength(0);
      } finally {
        await browser.close();
      }
    }
    const key = randomUUID();
    const x = await preview('comment', comment, key);
    expect((await preview('comment', comment, key)).id).toBe(x.id);
    expect((await invoke('comment', { ...comment, text: '换了' }, key)).statusCode).toBe(409);
    expect((await approve({ ...x, digest: '0'.repeat(64) })).error).toBeTruthy();
    expect(state.writes).toHaveLength(0);
    const pair = await Promise.all([approve(x), approve(x)]);
    expect(pair).toContainEqual(expect.objectContaining({ state: 'succeeded' }));
    expect(state.writes).toHaveLength(1);
    expect(state.writes[0]).toMatchObject({
      account: '99999',
      operationDigest: x.digest,
      operationId: x.id,
      params: { content: comment.text, user_id: author },
    });
    expect(
      (await approve(await preview('reply', { ...comment, parentId: '9', replyUin: author }))).state,
    ).toBe('succeeded');
    expect((await approve(await preview('like', post))).state).toBe('succeeded');
    const draft = { text: '测试发布', audience: 'public' };
    state.public = false;
    expect((await approve(await preview('publish', draft))).state).toBe('failed');
    state.public = true;
    expect((await approve(await preview('publish', draft))).state).toBe('succeeded');
    expect(state.writes).toHaveLength(4);
    const consent = randomUUID();
    await query(
      "INSERT INTO consent_grants(id,tenant_id,user_id,scopes,purpose,data_categories,processing_location,retention_class) VALUES ($1,$2,$3,ARRAY['media.image'],'图片测试','{}','approved_cloud','standard')",
      [consent, t, o.userId],
    );
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );
    const { storeMedia } = await import('../../src/media/media-service.js');
    const media = await storeMedia({
      ...o,
      filename: 'test.png',
      buffer: png,
      capturePurpose: 'other',
      sourceChannel: 'web',
      retentionClass: 'session',
    });
    const album = { ...draft, mediaIds: [media.mediaId] };
    expect((await approve(await preview('publish', album))).state).toBe('succeeded');
    expect(state.writes[4].params.message[1].data.file).toBe('base64://' + png.toString('base64'));
    const removed = await preview('publish', album);
    await query('UPDATE consent_grants SET revoked_at=now() WHERE id=$1', [consent]);
    expect((await approve(removed)).state).toBe('failed');
    const revoked = await preview('comment', comment);
    await query(
      'UPDATE qq_friend_permissions SET comment_qzone=false,version=version+1 WHERE plugin_instance_id=$1',
      [i],
    );
    expect((await approve(revoked)).state).toBe('failed');
    expect(state.writes).toHaveLength(5);
    state.ambiguous = true;
    const uncertain = await preview('publish', draft);
    for (let n = 0; n < 2; n++) expect((await approve(uncertain)).state).toBe('unknown_external_outcome');
    expect(state.writes).toHaveLength(6);

    state.ambiguous = false;
    expect((await watch('like', (await watchRow()).version)).statusCode).toBe(200);
    await query("UPDATE qzone_watches SET proposed_at=now()-interval '7 hours' WHERE tenant_id=$1", [t]);
    expect(await tick()).toBe('baseline');
    state.postId = 'p5';
    expect(await tick()).toBe('pending');
    const [like] = await pending(o);
    expect(state.writes).toHaveLength(6);
    expect((await approve(like)).state).toBe('succeeded');
    await approve(like);
    expect(state.writes).toHaveLength(7);
    await query(
      'UPDATE qq_friend_permissions SET read_qzone=false,version=version+1 WHERE plugin_instance_id=$1',
      [i],
    );
    const beforeBlocked = state.calls.length;
    expect(await tick()).toBe('blocked');
    expect(state.calls).toHaveLength(beforeBlocked);
  } finally {
    vi.unstubAllEnvs();
    close();
    await app.close();
    await closePool();
  }
});

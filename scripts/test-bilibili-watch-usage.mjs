// Local HTTP fixtures only. Exercise the priced path even though no real provider is called.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { query, closePool } from '../apps/server/dist/db/pool.js';
import { createConnection } from '../apps/server/dist/connections/connection-service.js';
import { createCapabilityRoute } from '../apps/server/dist/capability-routes/route-service.js';
import {
  importBilibiliCookie,
  handleBilibiliActivityJob,
} from '../apps/server/dist/domain/bilibili-service.js';
import {
  createOrReuseBilibiliActivity,
  advanceBilibiliActivity,
  listRecentBilibiliActivities,
  retryBilibiliActivity,
} from '../apps/server/dist/domain/bilibili-activity-pipeline.js';

async function checkBilibiliWatchUsage() {
  assert.equal(process.env.NODE_ENV, 'test');
  const tenantId = randomUUID(),
    userId = randomUUID(),
    agentId = randomUUID();
  const installation = randomUUID(),
    pluginInstanceId = randomUUID();
  const sample = { bvid: 'BV1u7UQzYEuc', cid: '44700796322', title: '本地字幕测试', duration: 120 };
  const lines = Array.from({ length: 120 }, (_, i) => ({
    from: i,
    to: i + 1,
    content: '第' + i + '行' + '摄影机位和逆光构图。'.repeat(8),
  }));
  const calls = [];
  let status = 200;
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, origin).pathname;
    const send = (data) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(data));
    };
    if (path === '/x/web-interface/view')
      return send({
        code: 0,
        data: {
          ...sample,
          aid: 123456,
          owner: { mid: 42, name: 'test' },
          pages: [{ cid: sample.cid, page: 1, duration: sample.duration, part: 'p1' }],
        },
      });
    if (path === '/x/web-interface/nav')
      return send({
        code: 0,
        data: {
          isLogin: true,
          mid: 42,
          wbi_img: {
            img_url: 'https://i0.hdslb.com/bfs/wbi/' + 'a'.repeat(32) + '.png',
            sub_url: 'https://i0.hdslb.com/bfs/wbi/' + 'b'.repeat(32) + '.png',
          },
        },
      });
    if (path === '/x/player/wbi/v2')
      return send({
        code: 0,
        data: {
          ...sample,
          subtitle: {
            subtitles: [{ id: '1122', lan: 'ai-zh', subtitle_url: origin + '/subtitle/test.json' }],
          },
        },
      });
    if (path === '/subtitle/test.json') return send({ body: lines });
    if (path === '/v1/chat/completions') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      calls.push(body.model);
      if (status !== 200) {
        res.statusCode = status;
        return send({ error: 'private fixture error' });
      }
      const content = JSON.stringify(body.messages).includes('untrusted_bilibili_subtitle_segment')
        ? { summary: '字幕在讨论摄影构图。', observations: ['背景光线'], uncertainties: [] }
        : {
            experienceSummary: '我通过字幕了解了逆光摄影。',
            thoughts: '我想练习逆光构图。',
            uncertainties: ['没有看画面'],
            interestSignals: [],
            shouldShare: false,
          };
      return send({
        model: body.model,
        choices: [
          { message: { role: 'assistant', content: JSON.stringify(content) }, finish_reason: 'stop' },
        ],
        usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 },
      });
    }
    res.statusCode = 404;
    send({ code: -404 });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const prev = process.env.PILGRIM_TEST_BILIBILI_UPSTREAM;
  process.env.PILGRIM_TEST_BILIBILI_UPSTREAM = origin;
  try {
    await query("INSERT INTO tenants(id,name) VALUES($1,'bilibili model usage test')", [tenantId]);
    await query("INSERT INTO users(id,tenant_id,username,password_hash) VALUES ($1,$2,$3,'disabled')", [
      userId,
      tenantId,
      'owner-' + userId.slice(0, 8),
    ]);
    await query("INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'测试伙伴')", [agentId, tenantId]);
    for (const capabilityKey of ['llm.chat', 'vision.analyze']) {
      const vision = capabilityKey === 'vision.analyze';
      const key = vision ? 'frame-model' : 'subtitle-model';
      const conn = await createConnection(
        tenantId,
        {
          connectionKey: key,
          displayName: key,
          kind: 'model_api',
          adapter: vision ? 'fake' : 'openai_compatible',
          baseUrl: vision ? undefined : origin + '/v1',
          authType: 'none',
          declaredCapabilities: [capabilityKey],
          enabled: true,
          config: { chatModel: key, visionModel: key },
          pricing: {
            version: 'local-v1',
            currency: 'USD',
            inputPer1k: 0.001,
            outputPer1k: 0.002,
            perImage: 0.001,
          },
          dataPolicy: {
            processingLocation: vision ? 'approved_cloud' : 'local_only',
            allowPrivateNetwork: !vision,
          },
        },
        { userId },
      );
      await createCapabilityRoute(
        tenantId,
        {
          routeName: key,
          capabilityKey,
          primaryConnectionId: conn.id,
          primaryModel: key,
          fallbackChain: [],
          constraints: {},
          isDefault: true,
          enabled: true,
        },
        { userId },
      );
    }
    const manifest = JSON.parse(
      await readFile(new URL('../plugins/first-party/bilibili/plugin.json', import.meta.url), 'utf8'),
    );
    await query(
      "INSERT INTO plugin_installations(id,tenant_id,plugin_id,version,manifest,checksum,source,trust_level,approved_permissions) VALUES ($1,$2,'bilibili',$3,$4,$5,'builtin','first_party',$6)",
      [installation, tenantId, manifest.version, manifest, 'a'.repeat(64), manifest.permissions],
    );
    await query(
      "INSERT INTO plugin_instances(id,tenant_id,installation_id,instance_key,display_name,config,enabled) VALUES ($1,$2,$3,'main','B站测试',$4,true)",
      [
        pluginInstanceId,
        tenantId,
        installation,
        { activityMode: 'autonomous', allowSubtitles: true, allowVision: true },
      ],
    );
    await query(
      "INSERT INTO channel_agent_bindings(id,tenant_id,agent_id,channel_key,plugin_instance_id) VALUES ($1,$2,$3,'bilibili:main',$4)",
      [randomUUID(), tenantId, agentId, pluginInstanceId],
    );
    const login = await importBilibiliCookie(
      tenantId,
      pluginInstanceId,
      'SESSDATA=test-sessdata; bili_jct=test-jct; DedeUserID=42',
      { userId },
    );
    assert.equal(login.status, 'valid');
    const entry = async (id) =>
      (await listRecentBilibiliActivities(tenantId, agentId, userId)).find((a) => a.id === id);
    const start = async () => {
      const { activityId } = await createOrReuseBilibiliActivity({
        tenantId,
        agentId,
        userId,
        pluginInstanceId,
        candidate: sample,
        mode: 'popular',
        reason: 'fixture',
        triggerSource: 'test',
        pathDependency: {},
        topicKey: null,
        explicitRewatch: true,
      });
      await advanceBilibiliActivity(activityId, { maxAttempts: 1 });
      return entry(activityId);
    };
    const first = await start();
    assert.equal(first.lifecycle, 'completed');
    assert.equal(first.visionError, 'CONSENT_REQUIRED');
    assert.deepEqual(calls, Array(4).fill('subtitle-model'));
    const usage = await query(
      'SELECT u.call_id, u.task_id, u.reason_code, u.total_tokens,r.status FROM usage_records u JOIN usage_budget_reservations r ON r.id=u.budget_reservation_id AND r.call_id=u.call_id AND r.attempt_id=u.attempt_id WHERE u.tenant_id=$1 AND u.task_id=$2',
      [tenantId, first.id],
    );
    assert.equal(usage.rowCount, 4);
    assert.equal(new Set(usage.rows.map((r) => r.call_id)).size, 4);
    assert(usage.rows.every((r) => r.status === 'settled' && Number(r.total_tokens) === 160));
    // A real upstream failure must remain a distinct error, with no upstream body leaked.
    status = 503;
    const failed = await start();
    assert.equal(failed.lifecycle, 'failed');
    assert.equal(failed.watchStage, '理解字幕（1/3）');
    assert.equal(failed.visionError, 'CONSENT_REQUIRED');
    assert.equal(failed.diagnostic.failureStage, 'model');
    assert.equal(failed.perceptionSummary.subtitleLines, 0);
    assert.equal(failed.perceptionSummary.subtitleCoverageRatio, 0);
    assert.equal(failed.perceptionSummary.fetchedSubtitleLines, lines.length);
    assert.equal(failed.usage.modelCalls, 0);
    assert(!JSON.stringify(failed).includes('private fixture error'));

    // Reproduce the old persisted failure, then resume the same activity and its verified track.
    const message = 'invalid input syntax for type uuid: "act-' + failed.id + '-l1-0-g1"';
    await query(
      "UPDATE growth_activities SET progress=jsonb_set(progress,'{lastErrorMessage}',to_jsonb($2::text)) WHERE id=$1",
      [failed.id, message],
    );
    const legacy = await entry(failed.id);
    assert.match(legacy.diagnostic.summary, /调用编号/);
    assert(!JSON.stringify(legacy).includes(message));
    status = 200;
    await retryBilibiliActivity(tenantId, failed.id, { userId });
    const job = (
      await query(
        "SELECT payload FROM jobs WHERE tenant_id=$1 AND job_type='bilibili.activity' AND payload->>'activityId'=$2",
        [tenantId, failed.id],
      )
    ).rows[0];
    assert.equal(job.payload.generation, 2);
    const restored = await handleBilibiliActivityJob({ ...job.payload, tenantId });
    assert.equal(restored.status, 'completed');
    assert.equal(restored.activityId, failed.id);
    assert.equal((await entry(failed.id)).usage.modelCalls, 4);
    const count = calls.length;
    await handleBilibiliActivityJob({ ...job.payload, tenantId });
    assert.equal(calls.length, count);
    assert(calls.every((m) => m === 'subtitle-model'));
    console.log('PASS B站三段字幕和总结的预算结算、视觉授权隔离、旧活动重试与去重');
  } finally {
    if (prev === undefined) delete process.env.PILGRIM_TEST_BILIBILI_UPSTREAM;
    else process.env.PILGRIM_TEST_BILIBILI_UPSTREAM = prev;
    server.close();
    await closePool();
  }
}

await checkBilibiliWatchUsage();

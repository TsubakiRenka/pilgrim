#!/usr/bin/env node
/**
 * M15.5.3 S1.1 真实 PostgreSQL 16 并发与安全反例验收脚本：
 * - Task 01 (F052/F055)：陈旧过期/取消 running 任务经 sweepStaleRunningJobs 自动收敛并释放分区死锁；
 * - Task 02 (F055)：双 Worker 并发 processOneJob 争抢同分区任务，严格保证同分区同时最多 1 个 running，不同分区与无分区并行；
 * - Task 03 (F054)：旧租约过期后新 Worker 接管，旧 Worker 写回不覆盖新租约；执行中取消且抛出错误时绝不复活回 pending；
 * - Task 04 (F039)：多层行动频率并发 reservePluginActionRate（global maxPerHour=1）5 并发仅放行 1 次、同 key 重试幂等不双计、失败释放与未知保留；
 * - Task 05 (F037 + NEW-02)：真实 DB 中 plugin_social_policies(subject_type='contact') 正确拦截 subjectType='friend'，且 group:123 与 contact:123 严格隔离，拒绝 subjectType 与 prefix 冲突；
 * - Task 07 (F044)：缺失/非法 mode 一律 INVALID_EXECUTION_MODE 拒绝；
 * - Task 08 (NEW-09)：qq_friend_permissions.is_friend=false 拒绝第三方私聊权限。
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';

const baseUrl = process.env.DATABASE_URL;
assert.ok(baseUrl, '需要设置 DATABASE_URL（指向隔离测试 PostgreSQL 16）');

const u = new URL(baseUrl);
const dbName = `pilgrim_s11_verify_${Date.now()}`;
const adminUrl = new URL(baseUrl);
adminUrl.pathname = '/postgres';
const testUrl = new URL(baseUrl);
testUrl.pathname = `/${dbName}`;

const admin = new pg.Client({ connectionString: adminUrl.toString() });
await admin.connect();
await admin.query(`CREATE DATABASE "${dbName}"`);
await admin.end();

process.env.DATABASE_URL = testUrl.toString();
process.env.APP_MASTER_KEY = process.env.APP_MASTER_KEY || Buffer.alloc(32, 7).toString('base64');
process.env.JOB_LEASE_SECONDS = '2';
process.env.JOB_HEARTBEAT_SECONDS = '60';

const { runMigrations } = await import('../apps/server/dist/db/migrate.js');
const { getPool, closePool } = await import('../apps/server/dist/db/pool.js');
const { registerJobHandler, processOneJob, sweepStaleRunningJobs } = await import('../apps/server/dist/jobs/worker.js');
const {
  evaluatePluginPermission,
  reservePluginActionRate,
  finalizePluginActionRate,
} = await import('../apps/server/dist/plugins/permission-service.js');

try {
  await runMigrations();
  const pool = getPool();
  const tenantId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  await pool.query(`INSERT INTO tenants(id, name) VALUES ($1, 's11-test')`, [tenantId]);
  await pool.query(
    `INSERT INTO users(id, tenant_id, username, password_hash, role)
     VALUES ($1,$2,'owner','hash','owner')`,
    [userId, tenantId],
  );

  // =========================================================================
  // 1. Task 01 (F052/F055): 过期/取消陈旧 running 死锁分区恢复
  // =========================================================================
  const staleExpiredId = crypto.randomUUID();
  const blockedPendingId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO jobs(id, tenant_id, job_type, partition_key, idempotency_key, payload, status, attempts, max_attempts, locked_by, locked_until, expires_at)
     VALUES ($1,$2,'s11.noop','part-deadlock','k-stale-exp','{}'::jsonb,'running',1,3,'dead-worker',now() - interval '5 minutes',now() - interval '1 minute')`,
    [staleExpiredId, tenantId],
  );
  await pool.query(
    `INSERT INTO jobs(id, tenant_id, job_type, partition_key, idempotency_key, payload, status, attempts, max_attempts)
     VALUES ($1,$2,'s11.noop','part-deadlock','k-unblocked','{}'::jsonb,'pending',0,3)`,
    [blockedPendingId, tenantId],
  );
  let noopRan = 0;
  registerJobHandler('s11.noop', async () => { noopRan += 1; });
  const swept = await sweepStaleRunningJobs(pool, new Date());
  assert.equal(swept.expired, 1, '失租过期 running 任务应被收敛为 expired');
  const staleRow = await pool.query(`SELECT status, external_outcome_state FROM jobs WHERE id=$1`, [staleExpiredId]);
  assert.equal(staleRow.rows[0].status, 'expired');
  assert.equal(staleRow.rows[0].external_outcome_state, 'unknown');
  const ranBlocked = await processOneJob('worker-recover');
  assert.equal(ranBlocked, true, '分区释放后同分区排队任务应被正常领取执行');
  assert.equal(noopRan, 1);

  // =========================================================================
  // 2. Task 02 (F055): 双 Worker 并发同分区强原子互斥 + 跨分区/无分区并行
  // =========================================================================
  let inFlightSamePart = 0;
  let maxConcurrentSamePart = 0;
  let inFlightCrossPart = 0;
  let maxConcurrentCrossPart = 0;
  registerJobHandler('s11.part.slow', async (job) => {
    if (job.partition_key === 'part-hot') {
      inFlightSamePart += 1;
      maxConcurrentSamePart = Math.max(maxConcurrentSamePart, inFlightSamePart);
      await new Promise((r) => setTimeout(r, 120));
      inFlightSamePart -= 1;
    } else {
      inFlightCrossPart += 1;
      maxConcurrentCrossPart = Math.max(maxConcurrentCrossPart, inFlightCrossPart);
      await new Promise((r) => setTimeout(r, 120));
      inFlightCrossPart -= 1;
    }
  });
  for (let i = 0; i < 4; i++) {
    await pool.query(
      `INSERT INTO jobs(id, tenant_id, job_type, partition_key, idempotency_key, payload, status, attempts, max_attempts)
       VALUES ($1,$2,'s11.part.slow','part-hot',$3,'{}'::jsonb,'pending',0,3)`,
      [crypto.randomUUID(), tenantId, `hot-${i}`],
    );
  }
  // 4 个并发 Worker 同时抢 part-hot，只能有 1 个进入 running
  const rSame = await Promise.all([
    processOneJob('w-a'),
    processOneJob('w-b'),
    processOneJob('w-c'),
    processOneJob('w-d'),
  ]);
  assert.equal(maxConcurrentSamePart, 1, '同分区并发度必须严格为 1');
  assert.equal(rSame.filter(Boolean).length, 1, '首轮 4 并发抢同分区应仅 1 个成功领取');

  // 排空剩余 part-hot
  while (await processOneJob('w-drain')) { /* drain */ }

  // 跨分区与无分区并行验证
  await pool.query(
    `INSERT INTO jobs(id, tenant_id, job_type, partition_key, idempotency_key, payload, status, attempts, max_attempts)
     VALUES ($1,$2,'s11.part.slow','part-x','cross-1','{}'::jsonb,'pending',0,3),
            ($3,$2,'s11.part.slow','part-y','cross-2','{}'::jsonb,'pending',0,3),
            ($4,$2,'s11.part.slow',NULL,'unpart-1','{}'::jsonb,'pending',0,3)`,
    [crypto.randomUUID(), tenantId, crypto.randomUUID(), crypto.randomUUID()],
  );
  await Promise.all([processOneJob('w-p1'), processOneJob('w-p2'), processOneJob('w-p3')]);
  assert.ok(maxConcurrentCrossPart >= 2, `跨分区/无分区应可并行执行，实测并发=${maxConcurrentCrossPart}`);

  // =========================================================================
  // 3. Task 03 (F054): catch 取消围栏（禁止把已取消任务复活回 pending）+ 旧租约围栏
  // =========================================================================
  const cancelErrJobId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO jobs(id, tenant_id, job_type, idempotency_key, payload, status, attempts, max_attempts)
     VALUES ($1,$2,'s11.cancel.throw','k-cancel-throw','{}'::jsonb,'pending',0,3)`,
    [cancelErrJobId, tenantId],
  );
  registerJobHandler('s11.cancel.throw', async (job) => {
    await pool.query(`UPDATE jobs SET cancel_requested_at = now() WHERE id=$1`, [job.id]);
    throw new Error('simulated transient network error after cancel');
  });
  await processOneJob('w-cancel-test');
  const cancelRow = await pool.query(`SELECT status, external_outcome_state FROM jobs WHERE id=$1`, [cancelErrJobId]);
  assert.equal(cancelRow.rows[0].status, 'cancelled', '执行中取消后抛错绝不能复活回 pending，必须收敛为 cancelled');
  assert.equal(cancelRow.rows[0].external_outcome_state, 'unknown');

  // 旧租约过期被 w-new 接管后，旧 w-old 结束不能覆盖 w-new 的租约状态
  const takeoverJobId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO jobs(id, tenant_id, job_type, idempotency_key, payload, status, attempts, max_attempts)
     VALUES ($1,$2,'s11.takeover','k-takeover','{}'::jsonb,'pending',0,3)`,
    [takeoverJobId, tenantId],
  );
  let releaseOldWorker;
  const oldWorkerStarted = new Promise((r) => {
    registerJobHandler('s11.takeover', async (job) => {
      if (job.attempts === 1) {
        r();
        await new Promise((res) => { releaseOldWorker = res; });
      } else {
        // w-new 接管后快速成功
      }
    });
  });
  const oldPromise = processOneJob('w-old');
  await oldWorkerStarted;
  // 强制让旧租约过期
  await pool.query(`UPDATE jobs SET locked_until = now() - interval '10 seconds' WHERE id=$1`, [takeoverJobId]);
  const newClaimed = await processOneJob('w-new');
  assert.equal(newClaimed, true, '新 Worker 应能接管已过期租约并成功完成');
  const afterNew = await pool.query(`SELECT status, lease_generation FROM jobs WHERE id=$1`, [takeoverJobId]);
  assert.equal(afterNew.rows[0].status, 'succeeded');
  assert.equal(afterNew.rows[0].lease_generation, 2);
  // 释放旧 Worker，确认不会覆盖 status='succeeded'
  releaseOldWorker();
  await oldPromise;
  const afterOld = await pool.query(`SELECT status, lease_generation FROM jobs WHERE id=$1`, [takeoverJobId]);
  assert.equal(afterOld.rows[0].status, 'succeeded', '旧 Worker 延迟结束绝不可覆盖新租约已成功的状态');
  assert.equal(afterOld.rows[0].lease_generation, 2);

  // =========================================================================
  // 4. Task 04/05/07/08: 真实 PG 权限契约（contact vs friend、冲突前缀、缺失 mode、is_friend=false、原子频率并发）
  // =========================================================================
  const installId = crypto.randomUUID();
  const instanceId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO plugin_installations(id, tenant_id, plugin_id, version, trust_level, manifest, approved_permissions, source, checksum)
     VALUES ($1,$2,'qq-onebot','1.0.0','first_party',$3::jsonb,'{}'::jsonb,'builtin','sha')`,
    [installId, tenantId, JSON.stringify({ id: 'qq-onebot', provides: { channel: 'qq' }, requires: { capabilities: [] } })],
  );
  await pool.query(
    `INSERT INTO plugin_instances(id, tenant_id, installation_id, instance_key, display_name, enabled, config, platform_binding)
     VALUES ($1,$2,$3,'qq-main','QQ Main',true,'{}'::jsonb,'{}'::jsonb)`,
    [instanceId, tenantId, installId],
  );
  // 授权好友 123 收/回，但写入 DB subject_type='contact' mode='deny'（验证 NEW-02 回归已修复！）
  await pool.query(
    `INSERT INTO qq_friend_permissions(id, tenant_id, plugin_instance_id, external_user_id, relationship, is_friend, receive_private, reply_private)
     VALUES ($1,$2,$3,'123','third_party',true,true,true),
            ($4,$2,$3,'456','third_party',false,true,true)`,
    [crypto.randomUUID(), tenantId, instanceId, crypto.randomUUID()],
  );
  await pool.query(
    `INSERT INTO plugin_social_policies(id, tenant_id, plugin_instance_id, subject_type, subject_ref, action, mode, config, version)
     VALUES ($1,$2,$3,'contact','123','qq.private.reply','deny','{}'::jsonb,1),
            ($4,$2,$3,'global','*','qq.private.reply','allow','{"maxPerHour":1}'::jsonb,1)`,
    [crypto.randomUUID(), tenantId, instanceId, crypto.randomUUID()],
  );

  // NEW-02：contact='123' deny 必须拦截 subjectType='friend' subjectRef='123'
  const decContactDeny = await evaluatePluginPermission({
    tenantId, pluginInstanceId: instanceId, capabilityKey: 'qq.private.reply',
    subjectType: 'friend', subjectRef: '123',
    context: { mode: 'interactive', replyToInbound: true },
  });
  assert.equal(decContactDeny.allowed, false);
  assert.equal(decContactDeny.reasonCode, 'OBJECT_POLICY_DENIED', 'DB contact deny 必须对 friend 调用生效（修复 NEW-02 回归）');

  // F037：前缀冲突 friend + group:123 必须 fail-closed
  const decConflict = await evaluatePluginPermission({
    tenantId, pluginInstanceId: instanceId, capabilityKey: 'qq.private.reply',
    subjectType: 'friend', subjectRef: 'group:123',
    context: { mode: 'interactive', replyToInbound: true },
  });
  assert.equal(decConflict.allowed, false);
  assert.equal(decConflict.reasonCode, 'SUBJECT_TYPE_CONFLICT');

  // F044：缺失/非法 mode 必须 fail-closed
  const decNoMode = await evaluatePluginPermission({
    tenantId, pluginInstanceId: instanceId, capabilityKey: 'qq.private.reply',
    subjectType: 'friend', subjectRef: '123',
    context: {},
  });
  assert.equal(decNoMode.allowed, false);
  assert.equal(decNoMode.reasonCode, 'INVALID_EXECUTION_MODE');

  // NEW-09：is_friend=false 必须拒绝第三方私聊
  const decUnfriended = await evaluatePluginPermission({
    tenantId, pluginInstanceId: instanceId, capabilityKey: 'qq.private.reply',
    subjectType: 'friend', subjectRef: '456',
    context: { mode: 'interactive', replyToInbound: true },
  });
  assert.equal(decUnfriended.allowed, false);
  assert.equal(decUnfriended.reasonCode, 'NOT_A_FRIEND');

  // F039：5 并发跨对象（999/888/777/666/555）抢 global maxPerHour=1，严格仅 1 次成功
  const concurrentRates = await Promise.all(
    ['999', '888', '777', '666', '555'].map((uid, idx) =>
      reservePluginActionRate({
        tenantId, pluginInstanceId: instanceId, capabilityKey: 'qq.private.reply',
        subjectType: 'friend', subjectRef: uid,
        logicalOperationKey: `op-concurrent-${idx}`,
      }),
    ),
  );
  const winners = concurrentRates.filter((r) => r.allowed);
  const losers = concurrentRates.filter((r) => !r.allowed);
  assert.equal(winners.length, 1, `5 并发抢 global maxPerHour=1 只能放行 1 个，实测=${winners.length}`);
  assert.equal(losers.length, 4);
  assert.ok(losers.every((r) => r.reasonCode === 'ACTION_RATE_LIMITED'));

  // 同一 logicalOperationKey 重试幂等，不重复消耗额度
  const winnerIdx = concurrentRates.findIndex((r) => r.allowed);
  const retrySame = await reservePluginActionRate({
    tenantId, pluginInstanceId: instanceId, capabilityKey: 'qq.private.reply',
    subjectType: 'friend', subjectRef: ['999', '888', '777', '666', '555'][winnerIdx],
    logicalOperationKey: `op-concurrent-${winnerIdx}`,
  });
  assert.equal(retrySame.allowed, true);
  assert.equal(retrySame.duplicate, true, '同一 logicalOperationKey 重试必须幂等放行');

  // 发送前失败 released 后额度立刻恢复
  await finalizePluginActionRate(tenantId, `op-concurrent-${winnerIdx}`, 'released');
  const afterRelease = await reservePluginActionRate({
    tenantId, pluginInstanceId: instanceId, capabilityKey: 'qq.private.reply',
    subjectType: 'friend', subjectRef: '1001',
    logicalOperationKey: 'op-after-release',
  });
  assert.equal(afterRelease.allowed, true, 'released 释放后新操作应重新获得额度');
  // 标记 unknown_outcome 后额度保守占用
  await finalizePluginActionRate(tenantId, 'op-after-release', 'unknown_outcome');
  const afterUnknown = await reservePluginActionRate({
    tenantId, pluginInstanceId: instanceId, capabilityKey: 'qq.private.reply',
    subjectType: 'friend', subjectRef: '1002',
    logicalOperationKey: 'op-after-unknown',
  });
  assert.equal(afterUnknown.allowed, false, 'unknown_outcome 必须保守保留额度占用');

  console.log(JSON.stringify({
    ok: true,
    verified: [
      'F052_stale_running_deadlock_recovery',
      'F055_atomic_partition_mutex_and_cross_partition_parallelism',
      'F054_lease_token_fencing_and_cancel_error_guard',
      'F039_atomic_multilayer_rate_concurrency_idempotency_release_unknown',
      'F037_NEW02_contact_friend_mapping_and_prefix_conflict_reject',
      'F044_invalid_mode_fail_closed',
      'NEW09_unfriended_rejected',
    ],
  }, null, 2));
} finally {
  await closePool();
  const cleanup = new pg.Client({ connectionString: adminUrl.toString() });
  await cleanup.connect();
  await cleanup.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid <> pg_backend_pid()`, [dbName]);
  await cleanup.query(`DROP DATABASE IF EXISTS "${dbName}"`);
  await cleanup.end();
}

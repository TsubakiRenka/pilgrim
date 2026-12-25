#!/usr/bin/env node
// R05：真实 PostgreSQL 并发争用插件实例额度（20 并发只允许配额内请求取得执行权）。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath , pathToFileURL } from 'node:url';

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL 未配置：R05 并发验证需要真实 PostgreSQL');
  process.exit(2);
}
process.env.APP_MASTER_KEY ||= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dbMod = await import(pathToFileURL(path.join(root, 'apps/server/dist/db/pool.js')).href);
const manager = await import(pathToFileURL(path.join(root, 'apps/server/dist/plugins/manager.js')).href);
const pool = dbMod.getPool();
const q = (sql, params) => pool.query(sql, params);

const T = randomUUID(), INSTALL = randomUUID(), INST = randomUUID();
const manifest = {
  manifestVersion: 1, id: 'm153-r05-fixture', name: 'R05 并发夹具', version: '1.0.0', apiVersion: '1',
  kind: 'input_processor', author: 'M15.3 测试', description: '仅用于真实 PG 并发额度验证',
  entry: { type: 'process', command: 'node', args: ['index.js'] },
  requires: { capabilities: [{ key: 'llm.chat', schemaVersion: '1' }] },
  permissions: { capabilities: ['llm.chat'], network: false, storage: 'plugin', maxConcurrentCalls: 1, maxExecutionMs: 5000 },
  provides: { actions: ['test.r05'] }, configSchema: { type: 'object', properties: {} },
};
await q(`INSERT INTO tenants(id, name) VALUES ($1, 'M15.3 R05 并发租户')`, [T]);
await q(
  `INSERT INTO plugin_installations(id, tenant_id, plugin_id, version, manifest, checksum, source, trust_level, approved_permissions)
   VALUES ($1,$2,'m153-r05-fixture','1.0.0',$3::jsonb,$4,'upload','first_party',$5::jsonb)`,
  [INSTALL, T, JSON.stringify(manifest), 'c'.repeat(64), JSON.stringify({ capabilities: ['llm.chat'], network: false, storage: 'plugin', maxConcurrentCalls: 1, maxExecutionMs: 5000 })],
);
await q(
  `INSERT INTO plugin_instances(id, tenant_id, installation_id, instance_key, display_name, config, platform_binding, enabled)
   VALUES ($1,$2,$3,'r05-instance','R05 实例','{}'::jsonb,'{}'::jsonb,true)`,
  [INST, T, INSTALL],
);
await q(
  `INSERT INTO plugin_instance_quotas(instance_id, tenant_id, max_calls_per_day, max_background_per_hour, max_cost_usd_per_day, updated_at)
   VALUES ($1,$2,1,NULL,NULL,now())`,
  [INST, T],
);
const runBatch = async (n, source) => {
  const results = await Promise.allSettled(Array.from({ length: n }, () => manager.reservePluginQuota(T, INST, source)));
  const ok = results.filter((r) => r.status === 'fulfilled');
  const failed = results.filter((r) => r.status === 'rejected');
  const codes = failed.map((r) => r.reason?.code ?? String(r.reason));
  return { ok, failed, codes };
};
const day = await runBatch(20, 'plugin');
assert.equal(day.ok.length, 1, '每日调用额度 1 时 20 并发应只有 1 个成功');
assert.equal(day.failed.length, 19);
assert.ok(day.codes.every((c) => c === 'RESOURCE_BUDGET_EXCEEDED'));
const activeRows = await q(
  `SELECT count(*)::int n FROM plugin_instance_quota_reservations WHERE tenant_id=$1 AND plugin_instance_id=$2 AND status='reserved'`,
  [T, INST],
);
assert.equal(activeRows.rows[0].n, 1);
// 释放预留后可再次取得执行权；后台频率额度同样 20 并发只过 1 个。
await q(`UPDATE plugin_instance_quota_reservations SET status='released' WHERE tenant_id=$1 AND plugin_instance_id=$2`, [T, INST]);
const again = await runBatch(1, 'plugin');
assert.equal(again.ok.length, 1);
await q(`DELETE FROM plugin_instance_quota_reservations WHERE tenant_id=$1 AND plugin_instance_id=$2`, [T, INST]);
await q(`UPDATE plugin_instance_quotas SET max_calls_per_day=NULL, max_background_per_hour=1 WHERE tenant_id=$1 AND instance_id=$2`, [T, INST]);
const background = await runBatch(20, 'background');
assert.equal(background.ok.length, 1, '后台每小时额度 1 时 20 并发应只有 1 个成功');
assert.equal(background.failed.length, 19);
assert.ok(background.codes.every((c) => c === 'RESOURCE_BUDGET_EXCEEDED'));
assert.equal(manager.reservePluginQuota.length, 3);
console.log(JSON.stringify({
  ok: true,
  evidenceScope: 'real PostgreSQL 16 concurrent transactions; service-level quota atomic reservation',
  dailyLimit: { limit: 1, concurrent: 20, succeeded: day.ok.length, rejected: day.failed.length, codes: [...new Set(day.codes)] },
  releaseAllowsNext: again.ok.length === 1,
  backgroundHourlyLimit: { limit: 1, concurrent: 20, succeeded: background.ok.length, rejected: background.failed.length },
}));
await dbMod.closePool();
process.exit(0);

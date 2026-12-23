#!/usr/bin/env node
// M15.4.1 人设卡版本管理服务级验证（真实 PostgreSQL）：归档/删除/服务端引用检查/并发版本/历史数据不变。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (!process.env.DATABASE_URL) { console.error('DATABASE_URL 未配置'); process.exit(2); }
process.env.APP_MASTER_KEY ||= 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=';
const dist = path.join(root, 'apps/server/dist');
if (!existsSync(path.join(dist, 'domain/persona-service.js'))) { console.error('缺少 dist，请先 npm run build:server'); process.exit(2); }

const dbMod = await import(path.join(dist, 'db/pool.js'));
const persona = await import(path.join(dist, 'domain/persona-service.js'));
const pool = dbMod.getPool();
const q = (sql, params) => pool.query(sql, params);

const T = randomUUID(), U = randomUUID(), M = randomUUID(), A = randomUUID();
await q(`INSERT INTO tenants(id,name) VALUES ($1,'M15.4.1 人设版本验证')`, [T]);
await q(`INSERT INTO users(id,tenant_id,username,password_hash,role) VALUES ($1,$2,$3,'x','owner')`, [U, T, `m1541p_${U.slice(0, 8)}`]);
await q(`INSERT INTO users(id,tenant_id,username,password_hash,role) VALUES ($1,$2,$3,'x','member')`, [M, T, `m1541pm_${M.slice(0, 8)}`]);
await q(`INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'人设验证伙伴')`, [A, T]);
const checks = [];
const check = (name, ok, detail = '') => {
  checks.push({ name, ok: Boolean(ok), detail: ok ? '' : String(detail) });
  if (!ok) console.error(`[FAIL] ${name}: ${detail}`); else console.log(`[PASS] ${name}`);
};
const expectCode = async (fn, code) => {
  try { await fn(); return { ok: false, got: 'resolved' }; }
  catch (e) { return { ok: e?.code === code, got: e?.code, message: e?.message }; }
};

try {
  const v1 = await persona.getPersonaCard(T, A);
  check('初始人设卡创建 v1', v1.version === 1, JSON.stringify(v1));
  const v1SnapshotId = (await q(`SELECT id FROM identity_snapshots WHERE tenant_id=$1 AND agent_id=$2 AND version=1`, [T, A])).rows[0].id;
  const v2 = await persona.updatePersonaCard(T, A, U, { expectedVersion: 1, name: '人设验证伙伴 v2', tagline: '第二版签名', background: '第二版背景' });
  const v3 = await persona.updatePersonaCard(T, A, U, { expectedVersion: 2, name: '人设验证伙伴 v3', tagline: '第三版签名', background: '第三版背景' });
  check('保存生成 v2/v3 且历史快照保留', v2.version === 2 && v3.version === 3 && v3.name === '人设验证伙伴 v3');

  let listed = await persona.listPersonaVersions(T, A);
  check('版本列表包含当前状态与修改摘要', listed.length === 3 && listed.find((v) => v.version === 3)?.isCurrent === true && String(listed.find((v) => v.version === 2)?.changeSummary).includes('名称'), JSON.stringify(listed));

  const archived = await persona.archivePersonaVersion(T, A, U, 1, true, 3);
  check('归档历史版本 v1 成功且不改当前使用版本', Boolean(archived.archivedAt) && (await persona.getPersonaCard(T, A)).version === 3);
  const archiveCurrent = await expectCode(() => persona.archivePersonaVersion(T, A, U, 3, true, 3), 'PERSONA_VERSION_IN_USE');
  check('当前使用版本归档被服务端拒绝', archiveCurrent.ok, JSON.stringify(archiveCurrent));
  const rollbackArchived = await expectCode(() => persona.rollbackPersonaCard(T, A, U, 1, 3), 'PERSONA_VERSION_ARCHIVED');
  check('已归档版本不可直接切换，必须先恢复归档', rollbackArchived.ok, JSON.stringify(rollbackArchived));
  await persona.archivePersonaVersion(T, A, U, 1, false, 3);
  const v4 = await persona.rollbackPersonaCard(T, A, U, 1, 3);
  check('恢复归档后切换版本生成 v4 且历史保留', v4.version === 4 && v4.name === '人设验证伙伴' && (await persona.listPersonaVersions(T, A)).length === 4, JSON.stringify(v4));

  // 历史数据夹具：记忆、关系、成长、对话消息；归档/切换/删除历史版本不得改变
  const memId = randomUUID(), relId = randomUUID(), growthId = randomUUID(), convId = randomUUID(), msgId = randomUUID();
  await q(`INSERT INTO memory_records(id,tenant_id,agent_id,user_id,memory_type,content,provenance_type,card_section) VALUES ($1,$2,$3,$4,'semantic','验证记忆','manual','about_user')`, [memId, T, A, U]);
  await q(`INSERT INTO relationship_states(id,tenant_id,agent_id,user_id,status) VALUES ($1,$2,$3,$4,'active')`, [relId, T, A, U]);
  await q(`INSERT INTO growth_activities(id,tenant_id,agent_id,user_id,kind,title,evidence_refs) VALUES ($1,$2,$3,$4,'other','验证成长活动','[]'::jsonb)`, [growthId, T, A, U]);
  await q(`INSERT INTO conversations(id,tenant_id,agent_id,user_id,title) VALUES ($1,$2,$3,$4,'验证对话')`, [convId, T, A, U]);
  await q(`INSERT INTO messages(id,tenant_id,conversation_id,role,content) VALUES ($1,$2,$3,'user','验证历史消息')`, [msgId, T, convId]);
  const histCounts = async () => {
    const res = await q(
      `SELECT
        (SELECT count(*)::int FROM memory_records WHERE tenant_id=$1 AND agent_id=$2 AND deleted_at IS NULL) AS memories,
        (SELECT count(*)::int FROM relationship_states WHERE tenant_id=$1 AND agent_id=$2) AS relationships,
        (SELECT count(*)::int FROM growth_activities WHERE tenant_id=$1 AND agent_id=$2) AS growth,
        (SELECT count(*)::int FROM messages WHERE tenant_id=$1 AND conversation_id=$3 AND deleted_at IS NULL) AS messages`,
      [T, A, convId],
    );
    return res.rows[0];
  };
  const beforeHist = await histCounts();

  const delCurrent = await expectCode(() => persona.deletePersonaVersion(T, A, U, 4, 4), 'PERSONA_VERSION_IN_USE');
  check('当前使用版本删除被服务端拒绝', delCurrent.ok, JSON.stringify(delCurrent));
  const delStale = await expectCode(() => persona.deletePersonaVersion(T, A, U, 2, 3), 'VERSION_CONFLICT');
  check('并发版本过期（expectedVersion 不匹配）拒绝删除', delStale.ok, JSON.stringify(delStale));
  const archiveStale = await expectCode(() => persona.archivePersonaVersion(T, A, U, 2, true, 3), 'VERSION_CONFLICT');
  check('并发版本过期拒绝归档', archiveStale.ok, JSON.stringify(archiveStale));

  const delV2 = await persona.deletePersonaVersion(T, A, U, 2, 4);
  const v2Row = (await q(`SELECT deleted_at, display_name FROM identity_snapshots WHERE tenant_id=$1 AND agent_id=$2 AND version=2`, [T, A])).rows[0];
  listed = await persona.listPersonaVersions(T, A);
  check('未引用历史版本 v2 软删除成功且不再出现在版本列表', delV2.deleted === true && Boolean(v2Row.deleted_at) && !listed.some((v) => v.version === 2));

  // 引用检查：上下文包引用 v1 快照后，服务端拒绝删除 v1（即使已归档）
  await persona.archivePersonaVersion(T, A, U, 1, true, 4);
  const pkgId = randomUUID();
  await q(`INSERT INTO context_packages(id,tenant_id,agent_id,user_id,task_type,policy_version,package) VALUES ($1,$2,$3,$4,'chat','v1',$5::jsonb)`, [pkgId, T, A, U, JSON.stringify({ provenanceRefs: [`identity_snapshot:${v1SnapshotId}`] })]);
  const delReferenced = await expectCode(() => persona.deletePersonaVersion(T, A, U, 1, 4), 'PERSONA_VERSION_REFERENCED');
  const stillThere = (await q(`SELECT deleted_at FROM identity_snapshots WHERE id=$1`, [v1SnapshotId])).rows[0];
  check('被历史上下文引用的版本删除被拒绝并提示改为归档', delReferenced.ok && stillThere.deleted_at === null && String(delReferenced.message).includes('归档'), JSON.stringify(delReferenced));

  // 成长记录引用 v3 版本号 ref 也拒绝删除
  const gRefId = randomUUID();
  await q(`INSERT INTO growth_activities(id,tenant_id,agent_id,user_id,kind,title,evidence_refs) VALUES ($1,$2,$3,$4,'other','引用成长活动',$5::jsonb)`, [gRefId, T, A, U, JSON.stringify([`identity:${A}:v3`])]);
  const delGrowthRef = await expectCode(() => persona.deletePersonaVersion(T, A, U, 3, 4), 'PERSONA_VERSION_REFERENCED');
  check('被成长记录引用的版本删除被拒绝', delGrowthRef.ok, JSON.stringify(delGrowthRef));

  const afterHist = await histCounts();
  const originalGrowth = (await q(`SELECT title, evidence_refs FROM growth_activities WHERE id=$1`, [growthId])).rows[0];
  check('归档/切换/删除历史版本不改变记忆、关系、成长与历史消息',
    afterHist.memories === beforeHist.memories && afterHist.relationships === beforeHist.relationships && afterHist.messages === beforeHist.messages &&
      afterHist.growth === beforeHist.growth + 1 && originalGrowth?.title === '验证成长活动' && Array.isArray(originalGrowth?.evidence_refs) && originalGrowth.evidence_refs.length === 0,
    JSON.stringify({ beforeHist, afterHist, originalGrowth }));
  check('最终当前人设卡仍为 v4 且名称/签名正确', (await persona.getPersonaCard(T, A)).version === 4 && (await persona.getPersonaCard(T, A)).name === '人设验证伙伴');

  const failed = checks.filter((c) => !c.ok).length;
  const report = { generatedAt: new Date().toISOString(), scopeNote: '真实 PostgreSQL 服务层验证；权限需验证 owner-only 路由/UI 点击；不含真实外部模型/平台', total: checks.length, passed: checks.length - failed, failed, checks };
  const outPath = process.env.M1541_PERSONA_REPORT_PATH || '/tmp/m15.4.1-persona-version-verify.json';
  writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(`[m1541-persona] 完成：${checks.length} 项，失败 ${failed} 项 -> ${outPath}`);
  if (failed) process.exitCode = 1;
} finally {
  await dbMod.closePool().catch(() => undefined);
}

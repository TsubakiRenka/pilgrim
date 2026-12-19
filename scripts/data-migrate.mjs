#!/usr/bin/env node
/**
 * v0.3 数据迁移工具（0017 台账）：Expand → Backfill → Dual-write → Verify → Contract。
 * 用法：
 *   node scripts/data-migrate.mjs --id v03-provenance-backfill-v1 --dry-run
 *   node scripts/data-migrate.mjs --id v03-provenance-backfill-v1 --apply [--resume]
 *   node scripts/data-migrate.mjs --id <id> --status
 * 支持的迁移 id：
 *   v03-provenance-backfill-v1
 *   v03-visibility-backfill-v1
 *   v03-goal-fields-backfill-v1
 *   v03-semantic-reclassify-v1（需 0023 迁移；缺失时标记 skipped）
 */
import pg from 'pg';
import { randomUUID, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const { Client } = pg;

export const MIGRATION_IDS = [
  'v03-provenance-backfill-v1',
  'v03-visibility-backfill-v1',
  'v03-goal-fields-backfill-v1',
  'v03-semantic-reclassify-v1',
];
export const RULE_VERSION = 'v03-backfill-1';

/** 与 apps/server/src/lib/provenance.ts 相同的旧→新映射（固定回填规则 v03-backfill-1）。 */
export function mapLegacyProvenance(legacy, modality) {
  switch (legacy) {
    case 'user_assertion':
      return { source: 'user_input', processing: ['normalized'], epistemic: 'asserted' };
    case 'direct_observation': {
      let source = 'system_generated';
      if (modality === 'web') source = 'external_web';
      else if (modality === 'device') source = 'device_telemetry';
      else if (['text', 'image', 'audio', 'video'].includes(modality)) source = 'user_input';
      return { source, processing: ['normalized'], epistemic: 'observed' };
    }
    case 'external_source':
      return { source: 'external_web', processing: ['parsed'], epistemic: 'extracted' };
    case 'tool_result':
      return { source: 'tool_result', processing: ['normalized'], epistemic: 'observed' };
    case 'inference':
    case 'model_generated':
      return { source: 'system_generated', processing: ['inferred'], epistemic: 'inferred' };
    default:
      return { source: 'system_generated', processing: ['normalized'], epistemic: 'observed' };
  }
}

export function mapGoalOrigin(origin) {
  switch (origin) {
    case 'curiosity':
      return { motivation: 'curiosity', initiatedBy: 'agent' };
    case 'identity':
      return { motivation: 'identity', initiatedBy: 'agent' };
    case 'user_request':
      return { motivation: 'user_request', initiatedBy: 'user' };
    case 'relationship':
      return { motivation: 'relationship', initiatedBy: 'system' };
    case 'maintenance':
      return { motivation: 'maintenance', initiatedBy: 'system' };
    default:
      return { motivation: 'maintenance', initiatedBy: 'system' };
  }
}

function parseArgs(argv) {
  const out = { id: null, mode: null, resume: false, tenant: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--id') out.id = argv[++i] ?? null;
    else if (a === '--dry-run') out.mode = 'dry-run';
    else if (a === '--apply') out.mode = 'apply';
    else if (a === '--status') out.mode = 'status';
    else if (a === '--resume') out.resume = true;
    else if (a === '--tenant') out.tenant = argv[++i] ?? null;
    else if (a === '--help' || a === '-h') out.mode = 'help';
  }
  return out;
}

async function ensureLedger(client) {
  const reg = await client.query(`SELECT to_regclass('public.data_migrations')::text AS reg`);
  if (!reg.rows[0]?.reg) {
    throw new Error('缺少 data_migrations 表，请先执行 0017_data_migrations.sql');
  }
}

async function listTenants(client, tenantFilter) {
  if (tenantFilter) {
    const r = await client.query(`SELECT id FROM tenants WHERE id=$1`, [tenantFilter]);
    return r.rows.map((x) => x.id);
  }
  const r = await client.query(`SELECT id FROM tenants ORDER BY created_at`);
  return r.rows.map((x) => x.id);
}

async function recordItem(client, migrationId, tenantId, itemType, itemId, status, error = null, metadata = {}) {
  await client.query(
    `INSERT INTO data_migration_items(id, migration_id, tenant_id, item_type, item_id, status, attempts, error, metadata, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,1,$7,$8,now())
     ON CONFLICT (migration_id, tenant_id, item_type, item_id) DO UPDATE SET
       status=EXCLUDED.status, attempts=data_migration_items.attempts+1,
       error=EXCLUDED.error, metadata=EXCLUDED.metadata, updated_at=now()`,
    [randomUUID(), migrationId, tenantId, itemType, itemId, status, error ? String(error).slice(0, 1000) : null, JSON.stringify(metadata)],
  );
}

async function backfillProvenance(client, tenantId, dryRun, migrationId) {
  let processed = 0;
  let failed = 0;
  let scanned = 0;
  for (const table of ['observations', 'memory_records']) {
    const modalitySel = table === 'observations' ? 'modality' : `NULL::text AS modality`;
    const { rows } = await client.query(
      `SELECT id, provenance_type, ${modalitySel}, provenance_source, provenance_processing, epistemic_status
       FROM ${table}
       WHERE tenant_id=$1
         AND (provenance_source IS NULL OR epistemic_status IS NULL
              OR provenance_processing IS NULL OR jsonb_array_length(provenance_processing)=0)
       ORDER BY id`,
      [tenantId],
    );
    scanned += rows.length;
    for (const row of rows) {
      const mapped = mapLegacyProvenance(row.provenance_type, row.modality);
      try {
        if (!dryRun) {
          await client.query(`BEGIN`);
          await client.query(
            `UPDATE ${table} SET provenance_source=$2, provenance_processing=$3::jsonb, epistemic_status=$4
             WHERE tenant_id=$1 AND id=$5`,
            [tenantId, mapped.source, JSON.stringify(mapped.processing), mapped.epistemic, row.id],
          );
          await recordItem(client, migrationId, tenantId, table, row.id, 'completed', null, {
            ruleVersion: RULE_VERSION,
            fromLegacy: row.provenance_type,
            modality: row.modality ?? null,
          });
          await client.query(`COMMIT`);
        }
        processed++;
      } catch (err) {
        if (!dryRun) {
          await client.query(`ROLLBACK`).catch(() => undefined);
          await recordItem(client, migrationId, tenantId, table, row.id, 'failed', err?.message ?? err, {
            ruleVersion: RULE_VERSION,
          }).catch(() => undefined);
        }
        failed++;
      }
    }
  }
  return { migrationId, scanned, processed, failed };
}

async function backfillVisibility(client, tenantId, dryRun, migrationId) {
  const { rows: cand } = await client.query(
    `SELECT m.id FROM messages m JOIN conversations c ON c.id=m.conversation_id
     WHERE m.tenant_id=$1 AND m.owner_user_id IS NULL`,
    [tenantId],
  );
  let processed = 0;
  let failed = 0;
  if (!dryRun && cand.length) {
    try {
      await client.query(`BEGIN`);
      await client.query(
        `UPDATE messages m SET owner_user_id = c.user_id
         FROM conversations c
         WHERE m.conversation_id=c.id AND m.tenant_id=$1 AND m.owner_user_id IS NULL`,
        [tenantId],
      );
      for (const row of cand) {
        await recordItem(client, migrationId, tenantId, 'messages', row.id, 'completed', null, { ruleVersion: RULE_VERSION });
      }
      await client.query(`COMMIT`);
      processed = cand.length;
    } catch (err) {
      await client.query(`ROLLBACK`).catch(() => undefined);
      failed = cand.length;
    }
  } else {
    processed = dryRun ? cand.length : 0;
  }
  return { migrationId, scanned: cand.length, processed, failed };
}

async function backfillGoalFields(client, tenantId, dryRun, migrationId) {
  const { rows } = await client.query(
    `SELECT id, origin FROM goals WHERE tenant_id=$1 AND (motivation IS NULL OR initiated_by IS NULL OR interest_refs IS NULL)`,
    [tenantId],
  );
  let processed = 0;
  let failed = 0;
  for (const row of rows) {
    const mapped = mapGoalOrigin(row.origin);
    try {
      if (!dryRun) {
        await client.query(`BEGIN`);
        await client.query(
          `UPDATE goals SET motivation=COALESCE(motivation,$2), initiated_by=COALESCE(initiated_by,$3),
             interest_refs=COALESCE(interest_refs,'[]'::jsonb) WHERE tenant_id=$1 AND id=$4`,
          [tenantId, mapped.motivation, mapped.initiatedBy, row.id],
        );
        await recordItem(client, migrationId, tenantId, 'goals', row.id, 'completed', null, {
          ruleVersion: RULE_VERSION,
          origin: row.origin,
        });
        await client.query(`COMMIT`);
      }
      processed++;
    } catch (err) {
      if (!dryRun) {
        await client.query(`ROLLBACK`).catch(() => undefined);
        await recordItem(client, migrationId, tenantId, 'goals', row.id, 'failed', err?.message ?? err).catch(() => undefined);
      }
      failed++;
    }
  }
  return { migrationId, scanned: rows.length, processed, failed };
}

async function semanticReclassify(client, tenantId, dryRun, migrationId) {
  const reg = await client.query(`SELECT to_regclass('public.knowledge_items')::text AS reg`);
  if (!reg.rows[0]?.reg) {
    return { migrationId, scanned: 0, processed: 0, failed: 0, skipped: true, reason: 'knowledge_engine_not_installed' };
  }
  const { rows } = await client.query(
    `SELECT m.id, m.tenant_id, m.agent_id, m.user_id, m.content, m.provenance_type,
            m.provenance_source, m.visibility_scope, m.retention_class, m.confidence,
            m.source_refs, m.evidence_refs
     FROM memory_records m
     WHERE m.tenant_id=$1 AND m.memory_type='semantic' AND m.status IN ('candidate','validated','active')
       AND (m.provenance_type='external_source' OR m.provenance_source IN ('external_web','external_file'))
       AND m.deleted_at IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM data_migration_items dmi
         WHERE dmi.migration_id=$2 AND dmi.tenant_id=$1 AND dmi.item_type='memory_records'
           AND dmi.item_id=m.id AND dmi.status='completed'
       )
     ORDER BY m.id`,
    [tenantId, migrationId],
  );
  const sha256 = (s) => createHash('sha256').update(String(s), 'utf8').digest('hex');
  const visMap = { private: 'user', internal: 'agent', shared: 'tenant', public: 'public', group: 'agent' };
  let processed = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      if (!dryRun) {
        await client.query(`BEGIN`);
        // 外部来源语义记忆迁移到 knowledge candidate + evidence；原记忆 superseded，不双写 active。
        const content = String(row.content ?? '').trim();
        let sourceId = null;
        const srcRefs = Array.isArray(row.source_refs) ? row.source_refs : [];
        for (const ref of srcRefs) {
          const m = /^source:([0-9a-f-]{36})$/i.exec(String(ref));
          if (m) {
            const found = await client.query(`SELECT id FROM external_sources WHERE tenant_id=$1 AND id=$2`, [tenantId, m[1]]);
            if (found.rows[0]) {
              sourceId = found.rows[0].id;
              break;
            }
          }
        }
        const contentHash = sha256(content.replace(/\s+/g, ' ').trim());
        if (!sourceId) {
          const existing = await client.query(
            `SELECT id FROM external_sources WHERE tenant_id=$1 AND agent_id=$2 AND content_hash=$3 AND owner_user_id=$4 AND deleted_at IS NULL LIMIT 1`,
            [tenantId, row.agent_id, contentHash, row.user_id],
          );
          if (existing.rows[0]) {
            sourceId = existing.rows[0].id;
          } else {
            sourceId = randomUUID();
            const legacySource = row.provenance_source === 'external_file' ? 'external_file' : 'external_web';
            const rawVis = visMap[row.visibility_scope] ?? 'user';
                const srcVis = rawVis === 'user' && !row.user_id ? 'agent' : rawVis;
                await client.query(
              `INSERT INTO external_sources(
                 id, tenant_id, agent_id, owner_user_id, initiated_by, source_type, title,
                 fetched_at, content_hash, permitted_excerpt, summary, provenance_source,
                 provenance_processing, visibility_scope, retention_class, source_status
               ) VALUES ($1,$2,$3,$4,'system','other','历史外部语义记忆（迁移）',now(),$5,$6,$7,$8,'["parsed"]'::jsonb,$9,$10,'available')`,
              [
                sourceId,
                tenantId,
                row.agent_id,
                row.user_id ?? null,
                contentHash,
                content.slice(0, 500),
                content.slice(0, 300),
                legacySource,
                srcVis,
                row.retention_class ?? 'standard',
              ],
            );
          }
        }
        if (!sourceId) throw new Error('数据迁移失败：无法解析或创建 external_sources 记录');
        const itemId = randomUUID();
        const evId = randomUUID();
        const dedupeKey = `k:${sha256(content.toLowerCase()).slice(0, 48)}`;
        const existingItem = await client.query(
          `SELECT id FROM knowledge_items WHERE tenant_id=$1 AND agent_id=$2 AND dedupe_key=$3 AND deleted_at IS NULL LIMIT 1`,
          [tenantId, row.agent_id, dedupeKey],
        );
        let finalItemId = itemId;
        if (existingItem.rows[0]) {
          finalItemId = existingItem.rows[0].id;
        } else {
          const provSource = row.provenance_source === 'external_file' ? 'external_file' : 'external_web';
          const rawVis = visMap[row.visibility_scope] ?? 'user';
          const visScope = rawVis === 'user' && !row.user_id ? 'agent' : rawVis;
          await client.query(
            `INSERT INTO knowledge_items(
               id, tenant_id, agent_id, user_id, owner_user_id, version, knowledge_type, statement,
               summary, epistemic_status, confidence, evidence_refs, relation_refs, visibility_scope,
               retention_class, provenance_source, provenance_processing, dedupe_key,
               validation_rule_version
             ) VALUES ($1,$2,$3,$4,$5,1,'fact',$6,$7,'candidate',$8,'[]'::jsonb,'[]'::jsonb,$9,$10,$11,'["parsed","inferred"]'::jsonb,$12,'v03-d11-1')`,
            [
              itemId,
              tenantId,
              row.agent_id,
              row.user_id ?? null,
              row.user_id ?? null,
              content.slice(0, 2000),
              content.slice(0, 500),
              Number(row.confidence ?? 0.5),
              visScope,
              row.retention_class ?? 'standard',
              provSource,
              dedupeKey,
            ],
          );
        }
        await client.query(
          `INSERT INTO knowledge_evidence(
             id, tenant_id, knowledge_item_id, external_source_id, evidence_role, excerpt_ref,
             excerpt_hash, locator, independence_group, source_reliability, extracted_at, created_at
           ) VALUES ($1,$2,$3,$4,'supports',$5,$6,'历史语义记忆','sha:' || $7, NULL, now(), now())
           ON CONFLICT DO NOTHING`,
          [evId, tenantId, finalItemId, sourceId, content.slice(0, 500), sha256(content.replace(/\s+/g, ' ').trim().slice(0, 1000)), contentHash],
        );
        // 将 evidence_refs 统一重算为证据表中实际存在的 ID，避免重复迁移累积悬空引用。
        await client.query(
          `UPDATE knowledge_items k
           SET evidence_refs = COALESCE((SELECT jsonb_agg(e.id::text) FROM knowledge_evidence e WHERE e.knowledge_item_id=k.id), '[]'::jsonb)
           WHERE k.id=$1 AND k.tenant_id=$2`,
          [finalItemId, tenantId],
        );
        await client.query(
          `UPDATE memory_records SET status='superseded', updated_at=now(), version=version+1
           WHERE tenant_id=$1 AND id=$2 AND status IN ('candidate','validated','active')`,
          [tenantId, row.id],
        );
        await recordItem(client, migrationId, tenantId, 'memory_records', row.id, 'completed', null, {
          ruleVersion: RULE_VERSION,
          action: 'external_semantic_reclassified_to_knowledge',
          knowledgeItemId: finalItemId,
          externalSourceId: sourceId,
        });
        await client.query(`COMMIT`);
      }
      processed++;
    } catch (err) {
      if (!dryRun) {
        await client.query(`ROLLBACK`).catch(() => undefined);
        await recordItem(client, migrationId, tenantId, 'memory_records', row.id, 'failed', err?.message ?? err).catch(() => undefined);
      }
      failed++;
    }
  }
  return { migrationId, scanned: rows.length, processed, failed };
}

export async function runMigration(client, { id, mode, resume, tenant }) {
  const dryRun = mode === 'dry-run';
  const tenants = await listTenants(client, tenant);
  const results = [];
  for (const tenantId of tenants) {
    if (mode === 'apply') {
      await client.query(
        `INSERT INTO data_migrations(id, tenant_id, status, dry_run, started_at, total_items, processed_items, failed_items, updated_at)
         VALUES ($1,$2,'running',false,now(),0,0,0,now())
         ON CONFLICT (id, tenant_id) DO UPDATE SET
           status = CASE WHEN data_migrations.status='completed' AND $3 THEN data_migrations.status ELSE 'running' END,
           dry_run=false,
           started_at = COALESCE(data_migrations.started_at, now()),
           completed_at = NULL, last_error=NULL, updated_at=now()`,
        [id, tenantId, resume ? 1 : 0],
      );
    }
    let result;
    try {
      switch (id) {
        case 'v03-provenance-backfill-v1':
          result = await backfillProvenance(client, tenantId, dryRun, id);
          break;
        case 'v03-visibility-backfill-v1':
          result = await backfillVisibility(client, tenantId, dryRun, id);
          break;
        case 'v03-goal-fields-backfill-v1':
          result = await backfillGoalFields(client, tenantId, dryRun, id);
          break;
        case 'v03-semantic-reclassify-v1':
          result = await semanticReclassify(client, tenantId, dryRun, id);
          break;
        default:
          throw new Error(`未知迁移 id：${id}`);
      }
      result.tenantId = tenantId;
      if (mode === 'apply') {
        const status = result.failed > 0 ? 'failed' : result.skipped ? 'needs_review' : 'completed';
        await client.query(
          `UPDATE data_migrations SET status=$3, total_items=$4, processed_items=$5, failed_items=$6,
             completed_at=CASE WHEN $3='completed' THEN now() ELSE NULL END,
             last_error=$7, metadata=metadata || $8::jsonb, updated_at=now()
           WHERE id=$1 AND tenant_id=$2`,
          [
            id,
            tenantId,
            status,
            result.scanned,
            result.processed,
            result.failed,
            result.failed > 0 ? `${result.failed} items failed; see data_migration_items` : null,
            JSON.stringify({ ruleVersion: RULE_VERSION, skipped: result.skipped ?? false, reason: result.reason ?? null }),
          ],
        );
      }
    } catch (err) {
      if (mode === 'apply') {
        await client.query(
          `UPDATE data_migrations SET status='failed', last_error=$3, updated_at=now() WHERE id=$1 AND tenant_id=$2`,
          [id, tenantId, String(err?.message ?? err).slice(0, 1000)],
        ).catch(() => undefined);
      }
      result = { migrationId: id, tenantId, scanned: 0, processed: 0, failed: 1, error: String(err?.message ?? err) };
    }
    results.push(result);
  }
  return results;
}

async function printStatus(client, id, tenant) {
  const params = [];
  let sql = `SELECT * FROM data_migrations WHERE 1=1`;
  if (id) {
    params.push(id);
    sql += ` AND id=$${params.length}`;
  }
  if (tenant) {
    params.push(tenant);
    sql += ` AND tenant_id=$${params.length}`;
  }
  sql += ` ORDER BY updated_at DESC`;
  const { rows } = await client.query(sql, params);
  console.log(JSON.stringify({ migrations: rows }, null, 2));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.mode === 'help' || !args.mode) {
    console.log(`用法: node scripts/data-migrate.mjs --id <id> --dry-run|--apply|--status [--resume] [--tenant <uuid>]
支持 id: ${MIGRATION_IDS.join(', ')}`);
    if (!args.mode) process.exitCode = 2;
    return;
  }
  if (args.mode !== 'status' && !MIGRATION_IDS.includes(args.id)) {
    console.error(`未知迁移 id: ${args.id}`);
    process.exitCode = 2;
    return;
  }
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await ensureLedger(client);
    if (args.mode === 'status') {
      await printStatus(client, args.id, args.tenant);
      return;
    }
    const results = await runMigration(client, args);
    const failed = results.reduce((n, r) => n + (r.failed ?? 0), 0);
    console.log(JSON.stringify({ mode: args.mode, id: args.id, ruleVersion: RULE_VERSION, results }, null, 2));
    if (failed > 0 || results.some((r) => r.error)) process.exitCode = 1;
  } finally {
    await client.end();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
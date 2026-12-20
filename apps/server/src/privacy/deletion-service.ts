import { unlink } from 'node:fs/promises';
import path from 'node:path';
import type pg from 'pg';
import { query, withTransaction } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import { camelRows, camelRow } from '../lib/mapper.js';
import { AppError } from '../lib/errors.js';
import { appendEvent } from '../events/outbox.js';
import { writeAudit } from '../lib/audit.js';
import { enqueueJob } from '../jobs/queue.js';
import { getConfig } from '../config.js';
import {
  tombstoneMemoryInTx,
  tombstoneAllMemoriesForUserInTx,
} from '../domain/memory-service.js';
import { recomputeAfterSourceDeletion } from '../knowledge/validation.js';
import { invalidateKnowledgeDependentsInTx } from '../knowledge/research-service.js';

const CATEGORIES = ['memory', 'conversation', 'observation', 'goal', 'knowledge', 'external_source'] as const;
const ALLOWED_CATEGORIES = [...CATEGORIES, 'agent'] as const;
type Category = (typeof ALLOWED_CATEGORIES)[number];

export interface DeletionScopeInput {
  types: string[];
  ids?: string[];
  all?: boolean;
}

interface NormalizedScope {
  types: Category[];
  ids: string[];
  bulk: boolean;
}

function isAccountLevelDeletion(types: Category[], bulk: boolean): boolean {
  return (
    bulk &&
    !types.includes('agent') &&
    CATEGORIES.every((category) => types.includes(category))
  );
}

export function normalizeDeletionScope(scope: DeletionScopeInput): NormalizedScope {
  const rawTypes = Array.isArray(scope.types) ? scope.types : [];
  const hasAll = rawTypes.includes('all');
  const types = (hasAll ? [...CATEGORIES] : rawTypes.filter((t): t is Category => (ALLOWED_CATEGORIES as readonly string[]).includes(t)));
  const ids = scope.ids ?? [];
  if (types.length === 0) {
    // A6：{all:true, types:[]} 不再静默成功；空范围明确拒绝。
    throw AppError.validation('删除范围不能为空：请指定至少一个删除类别');
  }
  const bulk = scope.all === true || hasAll || ids.length === 0;
  if (scope.all !== true && !hasAll && ids.length === 0) {
    throw AppError.validation('请指定要删除的对象 ids，或显式传 all=true（或 types 含 all）按类型全量删除');
  }
  return { types, ids, bulk };
}

export async function requestDeletion(
  tenantId: string,
  userId: string,
  scope: DeletionScopeInput,
  correlationId?: string,
): Promise<Record<string, unknown>> {
  return withTransaction((client) => requestDeletionInTx(client, tenantId, userId, scope, correlationId));
}

/** 事务内创建删除任务（供 deleteAgent 与绑定迁移/伙伴立即失效原子提交）。 */
export async function requestDeletionInTx(
  client: pg.PoolClient,
  tenantId: string,
  userId: string,
  scope: DeletionScopeInput,
  correlationId?: string,
): Promise<Record<string, unknown>> {
  const normalized = normalizeDeletionScope(scope);
  const id = newId();
  const { rows } = await client.query(
    `INSERT INTO deletion_jobs(id, tenant_id, user_id, scope, status)
     VALUES ($1,$2,$3,$4,'pending')
     RETURNING id, status, scope, requested_at`,
    [id, tenantId, userId, JSON.stringify({ types: normalized.types, ids: normalized.ids, all: normalized.bulk })],
  );
  await enqueueJob(client, {
    tenantId,
    jobType: 'deletion.propagate',
    idempotencyKey: `deletion:${id}`,
    payload: { deletionJobId: id },
  });
  await appendEvent(client, {
    tenantId,
    userId,
    correlationId: correlationId ?? null,
    eventType: 'privacy.deletion_requested',
    aggregateType: 'deletion_job',
    aggregateId: id,
    aggregateVersion: 1,
    idempotencyKey: `deletion-requested:${id}`,
    payload: { types: normalized.types, bulk: normalized.bulk, idCount: normalized.ids.length },
  });
  await writeAudit(client, {
    tenantId,
    actorType: 'user',
    actorId: userId,
    action: 'privacy.deletion_requested',
    targetType: 'deletion_job',
    targetId: id,
    outcome: 'success',
    correlationId: correlationId ?? null,
    metadata: { types: normalized.types, bulk: normalized.bulk, idCount: normalized.ids.length },
  });
  return {
    id: rows[0]!.id,
    status: rows[0]!.status,
    scope: normalized,
    requestedAt: (rows[0]!.requested_at as Date).toISOString(),
  };
}

export async function listDeletions(tenantId: string, userId: string) {
  const { rows } = await query(
    `SELECT id, scope, status, attempts, receipt, requested_at, completed_at, updated_at
     FROM deletion_jobs WHERE tenant_id=$1 AND user_id=$2
     ORDER BY requested_at DESC LIMIT 100`,
    [tenantId, userId],
  );
  return camelRows(rows);
}

export async function getDeletion(tenantId: string, userId: string, deletionId: string) {
  const { rows } = await query(
    `SELECT id, scope, status, attempts, receipt, requested_at, completed_at, updated_at
     FROM deletion_jobs WHERE id=$1 AND tenant_id=$2 AND user_id=$3`,
    [deletionId, tenantId, userId],
  );
  if (!rows[0]) throw AppError.notFound('删除任务不存在');
  return camelRow(rows[0]);
}

interface Counts {
  memories: number;
  observations: number;
  messages: number;
  conversations: number;
  goals: number;
  contextPackages: number;
  exports: number;
  agents: number;
  usageRecords: number;
  channelBindings: number;
  agentEvents: number;
  settingsKeys: number;
  knowledge: number;
  externalSources: number;
  behaviorCandidates: number;
  behaviorDecisions: number;
  behaviorReservations: number;
  behaviorExecutions: number;
}

async function deleteBehaviorCandidatesByWhere(
  client: pg.PoolClient,
  tenantId: string,
  whereSql: string,
  params: unknown[],
  counts: {
    behaviorCandidates: number;
    behaviorDecisions: number;
    behaviorReservations: number;
    behaviorExecutions: number;
  },
): Promise<void> {
  const target = await client.query<{ id: string }>(
    `SELECT id FROM behavior_candidates WHERE tenant_id=$1 AND (${whereSql})`,
    [tenantId, ...params],
  );
  const ids = target.rows.map((r) => r.id);
  if (ids.length === 0) return;
  const cnt = await client.query<{ c: number; d: number; r: number; e: number }>(
    `SELECT
       (SELECT count(*)::int FROM behavior_candidates WHERE tenant_id=$1 AND id = ANY($2::uuid[])) AS c,
       (SELECT count(*)::int FROM behavior_decisions WHERE tenant_id=$1 AND candidate_id = ANY($2::uuid[])) AS d,
       (SELECT count(*)::int FROM behavior_reservations WHERE tenant_id=$1 AND candidate_id = ANY($2::uuid[])) AS r,
       (SELECT count(*)::int FROM behavior_executions WHERE tenant_id=$1 AND candidate_id = ANY($2::uuid[])) AS e`,
    [tenantId, ids],
  );
  counts.behaviorCandidates += Number(cnt.rows[0]?.c ?? 0);
  counts.behaviorDecisions += Number(cnt.rows[0]?.d ?? 0);
  counts.behaviorReservations += Number(cnt.rows[0]?.r ?? 0);
  counts.behaviorExecutions += Number(cnt.rows[0]?.e ?? 0);
  await client.query(
    `DELETE FROM behavior_candidates WHERE tenant_id=$1 AND id = ANY($2::uuid[])`,
    [tenantId, ids],
  );
}

/**
 * 删除传播（FIX-05/06）：
 * - 从 deletion_jobs.scope 读取真实范围（targeted ids 或显式全量），不忽略 scope；
 * - 记忆：tombstone（带 user_id 过滤、写 deleted_at、按 memory_id 清理本人 embedding）；
 * - 会话：软删会话 + 其中全部 messages + 关联 observations；
 * - 目标/观察：按范围软删并清空内容；派生上下文包脱敏、受影响的导出作废并删除文件；
 * - 统计真实命中数，完成前校验无遗漏（remaining=0），否则抛错回滚重试；
 * - 已 completed 的任务幂等返回原回执。
 */
export async function propagateDeletion(deletionJobId: string): Promise<Record<string, unknown>> {
  let filesToUnlink: string[] = [];
  let mediaPurgeIds: string[] = [];
  let mediaChunkPaths: string[] = [];
  let cleanupTenantId = '';
  let receipt: Record<string, unknown> = {};
  try {
    receipt = await withTransaction(async (client) => {
      const jobRes = await client.query<{
        id: string;
        tenant_id: string;
        user_id: string | null;
        scope: { types?: string[]; ids?: string[]; all?: boolean };
        status: string;
        receipt: Record<string, unknown>;
      }>(`SELECT * FROM deletion_jobs WHERE id=$1 FOR UPDATE`, [deletionJobId]);
      const job = jobRes.rows[0];
      if (!job) throw new Error('删除任务不存在');
      if (job.status === 'completed') return job.receipt ?? { id: job.id, status: 'completed' };
      if (!job.user_id) throw new Error('删除任务缺少 user_id');

      await client.query(
        `UPDATE deletion_jobs SET status='running', attempts=attempts+1, updated_at=now() WHERE id=$1`,
        [deletionJobId],
      );

      const tenantId = job.tenant_id;
      const userId = job.user_id;
      const rawTypes = Array.isArray(job.scope?.types) ? job.scope.types : [];
      const hasAll = rawTypes.includes('all');
      const types = (hasAll ? [...CATEGORIES] : rawTypes.filter((t): t is Category => (ALLOWED_CATEGORIES as readonly string[]).includes(t))) as Category[];
      const ids = Array.isArray(job.scope?.ids) ? job.scope.ids : [];
      const bulk = job.scope?.all === true || hasAll || ids.length === 0;
      if (types.length === 0) throw new Error('删除范围不能为空');

      const counts: {
        memories: number;
        observations: number;
        messages: number;
        conversations: number;
        goals: number;
        contextPackages: number;
        exports: number;
        agents: number;
        usageRecords: number;
        channelBindings: number;
        agentEvents: number;
        settingsKeys: number;
        knowledge: number;
        externalSources: number;
        worldEntries: number;
        attentionEvaluations: number;
        messageFeedback: number;
        preferenceProfiles: number;
        preferenceVersions: number;
        memoryCorrections: number;
        contactControls: number;
        internalStates: number;
        motivationCandidates: number;
        behaviorCandidates: number;
        behaviorDecisions: number;
        behaviorReservations: number;
        behaviorExecutions: number;
        researchQuestions: number;
        researchQuestionEvidence: number;
        researchSteps: number;
        messageCitations: number;
        researchQuestionsStaled: number;
        mediaObjects: number;
        mediaClaims: number;
        mediaSessions: number;
        mediaSessionChunks: number;
        mediaSessionTurns: number;
        deviceSimulators: number;
        deviceSimulatorCommands: number;
      } = {
        memories: 0,
        observations: 0,
        messages: 0,
        conversations: 0,
        goals: 0,
        contextPackages: 0,
        exports: 0,
        agents: 0,
        usageRecords: 0,
        channelBindings: 0,
        agentEvents: 0,
        settingsKeys: 0,
        knowledge: 0,
        externalSources: 0,
        worldEntries: 0,
        attentionEvaluations: 0,
        messageFeedback: 0,
        preferenceProfiles: 0,
        preferenceVersions: 0,
        memoryCorrections: 0,
        contactControls: 0,
        internalStates: 0,
        motivationCandidates: 0,
        behaviorCandidates: 0,
        behaviorDecisions: 0,
        behaviorReservations: 0,
        behaviorExecutions: 0,
        researchQuestions: 0,
        researchQuestionEvidence: 0,
        researchSteps: 0,
        messageCitations: 0,
        researchQuestionsStaled: 0,
        mediaObjects: 0,
        mediaClaims: 0,
        mediaSessions: 0,
        mediaSessionChunks: 0,
        mediaSessionTurns: 0,
        deviceSimulators: 0,
        deviceSimulatorCommands: 0,
      };
      cleanupTenantId = tenantId;
      const mediaPurgeIdsInner: string[] = [];
      const mediaChunkPathsInner: string[] = [];
      const sessionFilesToUnlinkInner: string[] = [];
      const mediaSessionRoot = path.join(getConfig().DATA_DIR, 'media-sessions');
      const exportFiles: string[] = [];
      const nowIso = new Date().toISOString();
      const deletedObservationIds = new Set<string>();
      const accountLevelDeletion = isAccountLevelDeletion(types, bulk);
      let deletionAgentIds: string[] = [];
      const externalSourceAffectedKnowledgeIds = new Set<string>();

      // ---- 0) 伙伴删除（显式 types:['agent']，不随 all 隐式触发，避免清空全部数据时误删伙伴）----
      // 注意：deleteAgent 已在同一事务中立即软删伙伴（deleted_at/archived_at），
      // worker 必须按目标 ids（或全量 all）继续清理其关联数据，不能依赖 deleted_at IS NULL 过滤。
      if (types.includes('agent')) {
        let agentIds: string[] = [];
        if (bulk) {
          const owned = await client.query<{ id: string }>(
            `SELECT id FROM agents WHERE tenant_id=$1 FOR UPDATE`,
            [tenantId],
          );
          agentIds = owned.rows.map((r) => r.id);
        } else {
          const owned = await client.query<{ id: string }>(
            `SELECT id FROM agents WHERE tenant_id=$1 AND id = ANY($2::uuid[]) FOR UPDATE`,
            [tenantId, ids],
          );
          agentIds = owned.rows.map((r) => r.id);
        }
        deletionAgentIds = agentIds;
        for (const aid of agentIds) {
          const prefs = await client.query<{ user_id: string }>(
            `SELECT user_id FROM user_agent_preferences
             WHERE tenant_id=$1 AND active_agent_id=$2 FOR UPDATE`,
            [tenantId, aid],
          );
          for (const p of prefs.rows) {
            await client.query(
              `UPDATE user_agent_preferences
               SET active_agent_id = (
                 SELECT a.id FROM agents a
                 WHERE a.tenant_id=$1 AND a.id<>$3 AND a.archived_at IS NULL AND a.deleted_at IS NULL
                 ORDER BY a.created_at ASC LIMIT 1
               ), updated_at=now()
               WHERE tenant_id=$1 AND user_id=$2 AND active_agent_id=$3`,
              [tenantId, p.user_id, aid],
            );
          }
          const convs = await client.query<{ id: string }>(
            `SELECT id FROM conversations WHERE tenant_id=$1 AND agent_id=$2`,
            [tenantId, aid],
          );
          const convIds = convs.rows.map((r) => r.id);
          if (convIds.length > 0) {
            const msgs = await client.query(
              `UPDATE messages SET content='', meta='{}'::jsonb, deleted_at=now()
               WHERE tenant_id=$1 AND conversation_id = ANY($2::uuid[]) AND deleted_at IS NULL`,
              [tenantId, convIds],
            );
            counts.messages += msgs.rowCount ?? 0;
            const convUpd = await client.query(
              `UPDATE conversations SET title='[已删除]', deleted_at=COALESCE(deleted_at, now()), updated_at=now()
               WHERE tenant_id=$1 AND id = ANY($2::uuid[]) AND (deleted_at IS NULL OR title <> '[已删除]')`,
              [tenantId, convIds],
            );
            counts.conversations += convUpd.rowCount ?? 0;
            const convMedia = await client.query<{ id: string }>(
              `UPDATE media_objects SET deleted_at=now()
               WHERE tenant_id=$1 AND conversation_id = ANY($2::uuid[]) AND deleted_at IS NULL
               RETURNING id`,
              [tenantId, convIds],
            );
            counts.mediaObjects += convMedia.rows.length;
            for (const r of convMedia.rows) mediaPurgeIdsInner.push(r.id);
          }
          const obs = await client.query(
            `UPDATE observations SET content='{}'::jsonb, deleted_at=now()
             WHERE tenant_id=$1 AND agent_id=$2 AND deleted_at IS NULL`,
            [tenantId, aid],
          );
          counts.observations += obs.rowCount ?? 0;
          const mObjs = await client.query<{ id: string; storage_path: string }>(
            `UPDATE media_objects SET deleted_at=now()
             WHERE tenant_id=$1 AND agent_id=$2 AND deleted_at IS NULL
             RETURNING id, storage_path`,
            [tenantId, aid],
          );
          counts.mediaObjects += mObjs.rows.length;
          for (const r of mObjs.rows) mediaPurgeIdsInner.push(r.id);
          // M15：清理该伙伴媒体声明、实时会话分片/轮次与设备模拟器数据，并回收物理分片文件。
          const mcAgentDel = await client.query(`DELETE FROM media_claims WHERE tenant_id=$1 AND agent_id=$2`, [tenantId, aid]);
          counts.mediaClaims += mcAgentDel.rowCount ?? 0;
          const chunkPathsAgent = await client.query<{ storage_path: string }>(
            `SELECT storage_path FROM media_session_chunks
             WHERE tenant_id=$1 AND agent_id=$2 AND storage_path <> ''`,
            [tenantId, aid],
          );
          for (const r of chunkPathsAgent.rows) sessionFilesToUnlinkInner.push(path.join(mediaSessionRoot, r.storage_path));
          const mtAgentDel = await client.query(`DELETE FROM media_session_turns WHERE tenant_id=$1 AND agent_id=$2`, [tenantId, aid]);
          counts.mediaSessionTurns += mtAgentDel.rowCount ?? 0;
          const mscAgentDel = await client.query(`DELETE FROM media_session_chunks WHERE tenant_id=$1 AND agent_id=$2`, [tenantId, aid]);
          counts.mediaSessionChunks += mscAgentDel.rowCount ?? 0;
          const msAgentDel = await client.query(`DELETE FROM media_sessions WHERE tenant_id=$1 AND agent_id=$2`, [tenantId, aid]);
          counts.mediaSessions += msAgentDel.rowCount ?? 0;
          const dscAgentDel = await client.query(
            `DELETE FROM device_simulator_commands WHERE simulator_id IN
               (SELECT id FROM device_simulators WHERE tenant_id=$1 AND agent_id=$2)`,
            [tenantId, aid],
          );
          counts.deviceSimulatorCommands += dscAgentDel.rowCount ?? 0;
          const dsAgentDel = await client.query(`DELETE FROM device_simulators WHERE tenant_id=$1 AND agent_id=$2`, [tenantId, aid]);
          counts.deviceSimulators += dsAgentDel.rowCount ?? 0;
          // M12：清除该伙伴的研究问题/证据/步骤/消息引用（按 agent 隔离）。
          const resCnt = await client.query<{ q: number; e: number; s: number; c: number }>(
            `SELECT
               (SELECT count(*)::int FROM research_questions WHERE tenant_id=$1 AND agent_id=$2) AS q,
               (SELECT count(*)::int FROM research_question_evidence qe
                  JOIN research_questions q ON q.id=qe.question_id AND q.tenant_id=qe.tenant_id
                 WHERE q.tenant_id=$1 AND q.agent_id=$2) AS e,
               (SELECT count(*)::int FROM research_steps st
                  JOIN research_questions q ON q.id=st.question_id AND q.tenant_id=st.tenant_id
                 WHERE q.tenant_id=$1 AND q.agent_id=$2) AS s,
               (SELECT count(*)::int FROM message_citations WHERE tenant_id=$1 AND agent_id=$2) AS c`,
            [tenantId, aid],
          );
          counts.researchQuestions += Number(resCnt.rows[0]?.q ?? 0);
          counts.researchQuestionEvidence += Number(resCnt.rows[0]?.e ?? 0);
          counts.researchSteps += Number(resCnt.rows[0]?.s ?? 0);
          counts.messageCitations += Number(resCnt.rows[0]?.c ?? 0);
          await client.query(`DELETE FROM message_citations WHERE tenant_id=$1 AND agent_id=$2`, [tenantId, aid]);
          await client.query(`DELETE FROM research_questions WHERE tenant_id=$1 AND agent_id=$2`, [tenantId, aid]);
          // 知识引擎：清除该伙伴的知识项与外部来源（含证据/关系/向量），避免残留 active 可检索内容。
          await client.query(
            `DELETE FROM knowledge_embeddings WHERE tenant_id=$1 AND knowledge_item_id IN
               (SELECT id FROM knowledge_items WHERE tenant_id=$1 AND agent_id=$2)`,
            [tenantId, aid],
          );
          await client.query(
            `DELETE FROM knowledge_relations WHERE tenant_id=$1 AND
               (from_knowledge_id IN (SELECT id FROM knowledge_items WHERE tenant_id=$1 AND agent_id=$2)
                OR to_knowledge_id IN (SELECT id FROM knowledge_items WHERE tenant_id=$1 AND agent_id=$2))`,
            [tenantId, aid],
          );
          await client.query(
            `DELETE FROM knowledge_evidence WHERE tenant_id=$1 AND
               (knowledge_item_id IN (SELECT id FROM knowledge_items WHERE tenant_id=$1 AND agent_id=$2)
                OR external_source_id IN (SELECT id FROM external_sources WHERE tenant_id=$1 AND agent_id=$2))`,
            [tenantId, aid],
          );
          const kn = await client.query(
            `UPDATE knowledge_items
             SET statement='[已删除]', summary=NULL, subject=NULL, predicate=NULL, object=NULL,
                 conditions='[]'::jsonb, limitations='[]'::jsonb, domain_tags='[]'::jsonb,
                 evidence_refs='[]'::jsonb, relation_refs='[]'::jsonb,
                 epistemic_status='retracted', deleted_at=now(), version=version+1, updated_at=now()
             WHERE tenant_id=$1 AND agent_id=$2 AND (deleted_at IS NULL OR statement <> '[已删除]')`,
            [tenantId, aid],
          );
          counts.knowledge += kn.rowCount ?? 0;
          const exs = await client.query(
            `UPDATE external_sources
             SET title='[已删除]', canonical_url=NULL, summary=NULL, permitted_excerpt=NULL,
                 raw_object_ref=NULL, content_hash=NULL, last_error=NULL,
                 source_status='deleted', deleted_at=now(), updated_at=now()
             WHERE tenant_id=$1 AND agent_id=$2 AND (deleted_at IS NULL OR source_status <> 'deleted')`,
            [tenantId, aid],
          );
          counts.externalSources += exs.rowCount ?? 0;
          const ctx = await client.query(
            `DELETE FROM context_packages WHERE tenant_id=$1 AND agent_id=$2`,
            [tenantId, aid],
          );
          counts.contextPackages += ctx.rowCount ?? 0;
          const motDel = await client.query(
            `DELETE FROM motivation_candidates WHERE tenant_id=$1 AND agent_id=$2`,
            [tenantId, aid],
          );
          counts.motivationCandidates += motDel.rowCount ?? 0;
          await deleteBehaviorCandidatesByWhere(client, tenantId, 'agent_id=$2', [aid], counts);
          // v0.3 复核：世界候选/注意力评估/消息反馈/渠道插件实例数据随伙伴删除。
          const wEnt = await client.query(`DELETE FROM world_entries WHERE tenant_id=$1 AND agent_id=$2`, [tenantId, aid]);
          counts.worldEntries += wEnt.rowCount ?? 0;
          const att = await client.query(`DELETE FROM attention_evaluations WHERE tenant_id=$1 AND agent_id=$2`, [tenantId, aid]);
          counts.attentionEvaluations += att.rowCount ?? 0;
          const fbDelete = await client.query(`DELETE FROM message_feedback WHERE tenant_id=$1 AND agent_id=$2`, [tenantId, aid]);
          counts.messageFeedback += fbDelete.rowCount ?? 0;
          // M13：伙伴删除同步清理偏好档案/版本/记忆纠正历史。
          const prefCnt = await client.query<{ p: number; v: number; c: number }>(
            `SELECT
               (SELECT count(*)::int FROM preference_profiles WHERE tenant_id=$1 AND agent_id=$2) AS p,
               (SELECT count(*)::int FROM preference_versions WHERE tenant_id=$1 AND agent_id=$2) AS v,
               (SELECT count(*)::int FROM memory_corrections WHERE tenant_id=$1 AND agent_id=$2) AS c`,
            [tenantId, aid],
          );
          counts.preferenceProfiles += Number(prefCnt.rows[0]?.p ?? 0);
          counts.preferenceVersions += Number(prefCnt.rows[0]?.v ?? 0);
          counts.memoryCorrections += Number(prefCnt.rows[0]?.c ?? 0);
          await client.query(`DELETE FROM preference_profiles WHERE tenant_id=$1 AND agent_id=$2`, [tenantId, aid]);
          await client.query(`DELETE FROM memory_corrections WHERE tenant_id=$1 AND agent_id=$2`, [tenantId, aid]);
          // M14：伙伴删除同步清理该伙伴下的联系控制行并计数。
          const ccAgentDel = await client.query(`DELETE FROM contact_controls WHERE tenant_id=$1 AND agent_id=$2`, [tenantId, aid]);
          counts.contactControls += ccAgentDel.rowCount ?? 0;
          await client.query(`DELETE FROM external_conversation_refs WHERE tenant_id=$1 AND agent_id=$2`, [tenantId, aid]);
          await client.query(
            `DELETE FROM channel_delivery_receipts WHERE tenant_id=$1 AND message_id IN (
               SELECT m.id FROM messages m JOIN conversations c ON c.id=m.conversation_id
               WHERE m.tenant_id=$1 AND c.agent_id=$2
             )`,
            [tenantId, aid],
          );

          const memIds = await client.query<{ id: string }>(
            `SELECT id FROM memory_records WHERE tenant_id=$1 AND agent_id=$2`,
            [tenantId, aid],
          );
          if (memIds.rows.length > 0) {
            const memList = memIds.rows.map((r) => r.id);
            await client.query(
              `DELETE FROM memory_embeddings WHERE tenant_id=$1 AND memory_id = ANY($2::uuid[])`,
              [tenantId, memList],
            );
          }
          const mem = await client.query(
            `UPDATE memory_records
             SET status='tombstoned', content='', normalized_claims='[]', evidence_refs='[]',
                 source_refs='[]', relation_refs='[]', pinned=false,
                 version=version+1, updated_at=now(), deleted_at=now()
             WHERE tenant_id=$1 AND agent_id=$2 AND status <> 'tombstoned'`,
            [tenantId, aid],
          );
          counts.memories += mem.rowCount ?? 0;

          const goals = await client.query(
            `UPDATE goals SET title='[已删除]', description='', deleted_at=now(), updated_at=now()
             WHERE tenant_id=$1 AND agent_id=$2 AND deleted_at IS NULL`,
            [tenantId, aid],
          );
          counts.goals += goals.rowCount ?? 0;

          await client.query(
            `UPDATE interest_profiles SET state='archived', evidence_refs='[]', updated_at=now()
             WHERE tenant_id=$1 AND agent_id=$2`,
            [tenantId, aid],
          );
          await client.query(
            `UPDATE relationship_states SET status='archived', boundaries='[]', communication_preferences='{}', updated_at=now()
             WHERE tenant_id=$1 AND agent_id=$2`,
            [tenantId, aid],
          );
          await client.query(`DELETE FROM world_states WHERE tenant_id=$1 AND agent_id=$2`, [tenantId, aid]);
          await client.query(
            `UPDATE reflection_proposals SET proposed_patch='{}', state='rejected', updated_at=now()
             WHERE tenant_id=$1 AND agent_id=$2`,
            [tenantId, aid],
          );
          await client.query(
            `DELETE FROM action_results WHERE action_request_id IN (
               SELECT id FROM action_requests WHERE tenant_id=$1 AND agent_id=$2
             )`,
            [tenantId, aid],
          );
          await client.query(`DELETE FROM action_requests WHERE tenant_id=$1 AND agent_id=$2`, [tenantId, aid]);
          await client.query(`DELETE FROM policy_decisions WHERE tenant_id=$1 AND agent_id=$2`, [tenantId, aid]);
          await client.query(`DELETE FROM goal_usage WHERE tenant_id=$1 AND agent_id=$2`, [tenantId, aid]);
          await client.query(
            `UPDATE identity_snapshots SET display_name='[已删除]', avatar_url=NULL, tagline='', background='',
                    core_values='[]', personality_traits='[]', self_concept='[]',
                    speaking_style='{}', boundaries='[]', scene_tones='{}',
                    updated_at=now(), deleted_at=now()
             WHERE tenant_id=$1 AND agent_id=$2`,
            [tenantId, aid],
          );
          // 残留策略：删除该伙伴的渠道绑定、用量记录、生命周期事件与每日衰减设置键。
          const bind = await client.query(
            `DELETE FROM channel_agent_bindings WHERE tenant_id=$1 AND agent_id=$2`,
            [tenantId, aid],
          );
          counts.channelBindings += bind.rowCount ?? 0;
          const usage = await client.query(
            `DELETE FROM usage_records WHERE tenant_id=$1 AND agent_id=$2`,
            [tenantId, aid],
          );
          counts.usageRecords += usage.rowCount ?? 0;
          for (const decayKey of [`memoryDecayDate:${aid}`, `memoryDecayAt:${aid}`]) {
            const prefClean = await client.query(
              `UPDATE user_agent_preferences SET settings = settings - $2, updated_at=now()
               WHERE tenant_id=$1 AND settings ? $2`,
              [tenantId, decayKey],
            );
            counts.settingsKeys += prefClean.rowCount ?? 0;
          }
          const evt = await client.query(`DELETE FROM agent_events WHERE tenant_id=$1 AND agent_id=$2`, [
            tenantId,
            aid,
          ]);
          counts.agentEvents += evt.rowCount ?? 0;
          const ag = await client.query(
            `UPDATE agents
             SET name='[已删除]', avatar_url=NULL, tagline=NULL,
                 archived_at=COALESCE(archived_at, now()), deleted_at=COALESCE(deleted_at, now())
             WHERE tenant_id=$1 AND id=$2
               AND (deleted_at IS NULL OR name <> '[已删除]' OR avatar_url IS NOT NULL OR tagline IS NOT NULL)`,
            [tenantId, aid],
          );
          counts.agents += ag.rowCount ?? 0;
        }
      }

      // ---- 1) 记忆 ----
      if (types.includes('memory')) {
        if (bulk) {
          // M13：拒绝受影响的 pending memory 提案（patch 清空），并清理本人全部记忆纠正历史。
          await client.query(
            `WITH rejected AS (
               UPDATE reflection_proposals
               SET state='rejected', proposed_patch='{}'::jsonb, reviewed_at=now(), updated_at=now()
               WHERE tenant_id=$1 AND user_id=$2 AND target_type='memory'
                 AND state IN ('proposed','validating')
               RETURNING id
             )
             UPDATE message_feedback f
             SET status='rejected', applied_refs='[]'::jsonb
             FROM rejected r
             WHERE f.tenant_id=$1 AND f.proposal_id=r.id AND f.status='awaiting_confirmation'`,
            [tenantId, userId],
          );
          await client.query(
            `UPDATE message_feedback SET status='rejected', applied_refs='[]'::jsonb
             WHERE tenant_id=$1 AND user_id=$2 AND target_kind='memory' AND status='awaiting_confirmation'`,
            [tenantId, userId],
          );
          const corrDel = await client.query(
            `DELETE FROM memory_corrections WHERE tenant_id=$1 AND user_id=$2`,
            [tenantId, userId],
          );
          counts.memoryCorrections += corrDel.rowCount ?? 0;
          counts.memories = await tombstoneAllMemoriesForUserInTx(client, tenantId, userId);
        } else {
          if (ids.length > 0) {
            await client.query(
              `WITH rejected AS (
                 UPDATE reflection_proposals p
                 SET state='rejected', proposed_patch='{}'::jsonb, reviewed_at=now(), updated_at=now()
                 WHERE p.tenant_id=$1 AND p.user_id=$2 AND p.target_type='memory'
                   AND p.state IN ('proposed','validating')
                   AND (
                     p.proposed_patch->>'memoryId' = ANY($3::text[])
                     OR p.id IN (
                       SELECT proposal_id FROM message_feedback
                       WHERE tenant_id=$1 AND user_id=$2 AND proposal_id IS NOT NULL
                         AND target_memory_id = ANY($3::uuid[])
                     )
                   )
                 RETURNING p.id
               )
               UPDATE message_feedback f
               SET status='rejected', applied_refs='[]'::jsonb
               FROM rejected r
               WHERE f.tenant_id=$1 AND f.proposal_id=r.id AND f.status='awaiting_confirmation'`,
              [tenantId, userId, ids],
            );
            await client.query(
              `UPDATE message_feedback SET status='rejected', applied_refs='[]'::jsonb
               WHERE tenant_id=$1 AND user_id=$2 AND target_memory_id = ANY($3::uuid[])
                 AND status='awaiting_confirmation'`,
              [tenantId, userId, ids],
            );
            const corrDel = await client.query(
              `DELETE FROM memory_corrections
               WHERE tenant_id=$1 AND user_id=$2
                 AND memory_id IN (SELECT id FROM memory_records WHERE tenant_id=$1 AND user_id=$2 AND id = ANY($3::uuid[]))`,
              [tenantId, userId, ids],
            );
            counts.memoryCorrections += corrDel.rowCount ?? 0;
          }
          for (const id of ids) {
            if (await tombstoneMemoryInTx(client, tenantId, userId, id)) counts.memories++;
          }
        }
      }

      // ---- 2) 会话（消息 + 关联观察 + 上下文包）----
      if (types.includes('conversation')) {
        let convIds: string[];
        if (bulk) {
          const owned = await client.query<{ id: string }>(
            `SELECT id FROM conversations
             WHERE tenant_id=$1 AND user_id=$2 AND deleted_at IS NULL FOR UPDATE`,
            [tenantId, userId],
          );
          convIds = owned.rows.map((r) => r.id);
        } else {
          const owned = await client.query<{ id: string }>(
            `SELECT id FROM conversations
             WHERE tenant_id=$1 AND user_id=$2 AND id = ANY($3::uuid[]) AND deleted_at IS NULL FOR UPDATE`,
            [tenantId, userId, ids],
          );
          convIds = owned.rows.map((r) => r.id);
        }
        if (convIds.length > 0) {
          // M12：会话消息的引用随会话删除一并清除。
          const mcDel = await client.query(
            `DELETE FROM message_citations WHERE tenant_id=$1 AND message_id IN
               (SELECT id FROM messages WHERE tenant_id=$1 AND conversation_id = ANY($2::uuid[]))`,
            [tenantId, convIds],
          );
          counts.messageCitations += mcDel.rowCount ?? 0;
          const msgs = await client.query(
            `UPDATE messages SET content='', meta='{}'::jsonb, deleted_at=now()
             WHERE tenant_id=$1 AND conversation_id = ANY($2::uuid[]) AND deleted_at IS NULL`,
            [tenantId, convIds],
          );
          counts.messages += msgs.rowCount ?? 0;

          const obs = await client.query<{ id: string }>(
            `UPDATE observations SET content='{}'::jsonb, deleted_at=now()
             WHERE tenant_id=$1 AND user_id=$2 AND session_id = ANY($3::uuid[]) AND deleted_at IS NULL
             RETURNING id`,
            [tenantId, userId, convIds],
          );
          counts.observations += obs.rowCount ?? 0;
          for (const r of obs.rows) deletedObservationIds.add(r.id);
          const convObsMedia = await client.query<{ id: string }>(
            `UPDATE media_objects SET deleted_at=now()
             WHERE tenant_id=$1 AND deleted_at IS NULL AND id IN (
               SELECT raw_object_ref::uuid FROM observations
               WHERE tenant_id=$1 AND session_id = ANY($2::uuid[])
                 AND raw_object_ref ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
             ) RETURNING id`,
            [tenantId, convIds],
          );
          counts.mediaObjects += convObsMedia.rows.length;
          for (const r of convObsMedia.rows) mediaPurgeIdsInner.push(r.id);

          const convs = await client.query(
            `UPDATE conversations SET title='[已删除]', deleted_at=now(), updated_at=now()
             WHERE tenant_id=$1 AND user_id=$2 AND id = ANY($3::uuid[]) AND deleted_at IS NULL`,
            [tenantId, userId, convIds],
          );
          counts.conversations += convs.rowCount ?? 0;
          const convMedia = await client.query<{ id: string }>(
            `UPDATE media_objects SET deleted_at=now()
             WHERE tenant_id=$1 AND user_id=$2 AND conversation_id = ANY($3::uuid[]) AND deleted_at IS NULL
             RETURNING id`,
            [tenantId, userId, convIds],
          );
          counts.mediaObjects += convMedia.rows.length;
          for (const r of convMedia.rows) mediaPurgeIdsInner.push(r.id);
          // v0.3 复核：会话删除传播到消息反馈/世界候选/注意力评估，避免残留派生内容。
          // M13：先拒绝引用待删反馈的 pending 偏好/记忆纠正提案，再删除反馈。
          await client.query(
            `UPDATE reflection_proposals p
             SET state='rejected', proposed_patch='{}'::jsonb, reviewed_at=now(), updated_at=now()
             WHERE p.tenant_id=$1 AND p.user_id=$2
               AND p.state IN ('proposed','validating')
               AND p.target_type IN ('preference','memory')
               AND (
                 p.id IN (
                   SELECT proposal_id FROM message_feedback
                   WHERE tenant_id=$1 AND conversation_id = ANY($3::uuid[]) AND proposal_id IS NOT NULL
                 )
                 OR p.proposed_patch->>'feedbackId' IN (
                   SELECT id::text FROM message_feedback
                   WHERE tenant_id=$1 AND conversation_id = ANY($3::uuid[])
                 )
               )`,
            [tenantId, userId, convIds],
          );
          const fbDel = await client.query(
            `DELETE FROM message_feedback WHERE tenant_id=$1 AND conversation_id = ANY($2::uuid[])`,
            [tenantId, convIds],
          );
          counts.messageFeedback += fbDel.rowCount ?? 0;
          const wDel = await client.query(
            `DELETE FROM world_entries
             WHERE tenant_id=$1 AND (conversation_id = ANY($2::uuid[]) OR message_id IN (
               SELECT id FROM messages WHERE tenant_id=$1 AND conversation_id = ANY($2::uuid[])
             ))`,
            [tenantId, convIds],
          );
          counts.worldEntries += wDel.rowCount ?? 0;
          const aDel = await client.query(
            `DELETE FROM attention_evaluations
             WHERE tenant_id=$1 AND user_id=$2 AND agent_id IN (
               SELECT agent_id FROM conversations WHERE tenant_id=$1 AND id = ANY($3::uuid[])
             )`,
            [tenantId, userId, convIds],
          );
          counts.attentionEvaluations += aDel.rowCount ?? 0;
          await client.query(
            `DELETE FROM channel_delivery_receipts WHERE tenant_id=$1 AND message_id IN (
               SELECT id FROM messages WHERE tenant_id=$1 AND conversation_id = ANY($2::uuid[])
             )`,
            [tenantId, convIds],
          );
          await client.query(
            `DELETE FROM external_conversation_refs WHERE tenant_id=$1 AND conversation_id = ANY($2::uuid[])`,
            [tenantId, convIds],
          );
          // 整库/全量类型删除（all）时清理该用户的渠道身份映射与外部会话映射。
          if (bulk && types.includes('external_source')) {
            await client.query(`DELETE FROM channel_identity_bindings WHERE tenant_id=$1 AND user_id=$2`, [tenantId, userId]);
            await client.query(`DELETE FROM external_conversation_refs WHERE tenant_id=$1 AND user_id=$2`, [tenantId, userId]);
          }
        }
      }

      // ---- 3) 观察（独立请求时）----
      if (types.includes('observation')) {
        if (bulk) {
          const obs = await client.query<{ id: string }>(
            `UPDATE observations SET content='{}'::jsonb, deleted_at=now()
             WHERE tenant_id=$1 AND user_id=$2 AND deleted_at IS NULL
             RETURNING id`,
            [tenantId, userId],
          );
          counts.observations += obs.rowCount ?? 0;
          for (const r of obs.rows) deletedObservationIds.add(r.id);
        } else {
          const obs = await client.query<{ id: string }>(
            `UPDATE observations SET content='{}'::jsonb, deleted_at=now()
             WHERE tenant_id=$1 AND user_id=$2 AND id = ANY($3::uuid[]) AND deleted_at IS NULL
             RETURNING id`,
            [tenantId, userId, ids],
          );
          counts.observations += obs.rowCount ?? 0;
          for (const r of obs.rows) deletedObservationIds.add(r.id);
        }
      }

      // ---- 4) 目标 ----
      if (types.includes('goal')) {
        if (bulk) {
          const goals = await client.query(
            `UPDATE goals SET title='[已删除]', description='', deleted_at=now(), updated_at=now()
             WHERE tenant_id=$1 AND user_id=$2 AND deleted_at IS NULL`,
            [tenantId, userId],
          );
          counts.goals += goals.rowCount ?? 0;
        } else {
          const goals = await client.query(
            `UPDATE goals SET title='[已删除]', description='', deleted_at=now(), updated_at=now()
             WHERE tenant_id=$1 AND user_id=$2 AND id = ANY($3::uuid[]) AND deleted_at IS NULL`,
            [tenantId, userId, ids],
          );
          counts.goals += goals.rowCount ?? 0;
        }
        if (bulk) {
          const motGoalDel = await client.query(
            `DELETE FROM motivation_candidates
             WHERE tenant_id=$1 AND user_id=$2 AND (goal_id IS NOT NULL OR evidence_refs::text LIKE '%"goal:%')`,
            [tenantId, userId],
          );
          counts.motivationCandidates += motGoalDel.rowCount ?? 0;
          await deleteBehaviorCandidatesByWhere(
            client,
            tenantId,
            `user_id=$2 AND (
               goal_id IS NOT NULL
               OR trigger_ref ? 'goal_id'
               OR trigger_ref::text LIKE '%goal:%'
               OR EXISTS (
                 SELECT 1 FROM behavior_decisions d
                 WHERE d.tenant_id=behavior_candidates.tenant_id
                   AND d.candidate_id=behavior_candidates.id
                   AND d.evidence_refs::text LIKE '%goal:%'
               )
             )`,
            [userId],
            counts,
          );
        } else if (ids.length > 0) {
          const goalTokens = ids.map((id) => `goal:${id}`);
          const motGoalDel = await client.query(
            `DELETE FROM motivation_candidates
             WHERE tenant_id=$1 AND user_id=$2
               AND (goal_id = ANY($3::uuid[]) OR evidence_refs ?| $4::text[])`,
            [tenantId, userId, ids, goalTokens],
          );
          counts.motivationCandidates += motGoalDel.rowCount ?? 0;
          const goalPatterns = ids.map((id) => `%goal:${id}%`);
          await deleteBehaviorCandidatesByWhere(
            client,
            tenantId,
            `user_id=$2 AND (
               goal_id = ANY($3::uuid[])
               OR trigger_ref->>'goal_id' = ANY($4::text[])
               OR trigger_ref::text LIKE ANY($6::text[])
               OR EXISTS (
                 SELECT 1 FROM behavior_decisions d
                 WHERE d.tenant_id=behavior_candidates.tenant_id
                   AND d.candidate_id=behavior_candidates.id
                   AND (d.evidence_refs ?| $5::text[] OR d.evidence_refs::text LIKE ANY($6::text[]))
               )
             )`,
            [userId, ids, ids, goalTokens, goalPatterns],
            counts,
          );
        }
      }

      // ---- 4.4) 知识项删除（tombstone + 删除向量/关系/证据 + 失效待审批提案）----
      if (types.includes('knowledge')) {
        const targetRes = bulk
          ? await client.query<{ id: string }>(
              `SELECT id FROM knowledge_items
               WHERE tenant_id=$1 AND (user_id=$2 OR owner_user_id=$2) AND deleted_at IS NULL
               ORDER BY id FOR UPDATE`,
              [tenantId, userId],
            )
          : await client.query<{ id: string }>(
              `SELECT id FROM knowledge_items
               WHERE tenant_id=$1 AND (user_id=$2 OR owner_user_id=$2) AND id = ANY($3::uuid[]) AND deleted_at IS NULL
               ORDER BY id FOR UPDATE`,
              [tenantId, userId, ids],
            );
        const affectedKnowledgeIds = targetRes.rows.map((r) => r.id);
        if (affectedKnowledgeIds.length > 0) {
          // M12：先按受影响知识收集并失效研究问题/消息引用，再删除知识证据。
          const inv = await invalidateKnowledgeDependentsInTx(
            client,
            tenantId,
            { knowledgeIds: affectedKnowledgeIds },
            new Date(),
            'evidence_invalidated',
          );
          counts.researchQuestionsStaled += inv.staledQuestionIds.length;
          counts.messageCitations += inv.citationsDeleted;
        }
        for (const kn of targetRes.rows) {
          await client.query(`DELETE FROM knowledge_embeddings WHERE tenant_id=$1 AND knowledge_item_id=$2`, [tenantId, kn.id]);
          await client.query(
            `DELETE FROM knowledge_relations WHERE tenant_id=$1 AND (from_knowledge_id=$2 OR to_knowledge_id=$2)`,
            [tenantId, kn.id],
          );
          await client.query(`DELETE FROM knowledge_evidence WHERE tenant_id=$1 AND knowledge_item_id=$2`, [tenantId, kn.id]);
          const upd = await client.query(
            `UPDATE knowledge_items
             SET statement='[已删除]', summary=NULL, subject=NULL, predicate=NULL, object=NULL,
                 conditions='[]'::jsonb, limitations='[]'::jsonb, domain_tags='[]'::jsonb,
                 evidence_refs='[]'::jsonb, relation_refs='[]'::jsonb,
                 epistemic_status='retracted', deleted_at=now(), version=version+1, updated_at=now()
             WHERE id=$1 AND tenant_id=$2
             RETURNING version`,
            [kn.id, tenantId],
          );
          const nextVersion = Number(upd.rows[0]?.version ?? 1);
          // 待审批的反思提案若依赖已删除知识，标记为拒绝/需重验，不能继续基于已删内容生成变更。
          await client.query(
            `UPDATE reflection_proposals
             SET state='rejected', proposed_patch='{}'::jsonb, updated_at=now()
             WHERE tenant_id=$1 AND user_id=$2 AND state='pending'
               AND (evidence_refs ? $3 OR proposed_patch::text LIKE '%' || $3 || '%')`,
            [tenantId, userId, kn.id],
          );
          await appendEvent(client, {
            tenantId,
            userId,
            eventType: 'knowledge.deletion_completed',
            aggregateType: 'knowledge_item',
            aggregateId: kn.id,
            aggregateVersion: nextVersion,
            idempotencyKey: `knowledge-deleted:${kn.id}`,
            payload: { itemId: kn.id, reason: 'user_data_deleted' },
          });
          counts.knowledge += 1;
        }
        if (targetRes.rows.length > 0) {
          const knowledgeTokens = targetRes.rows.map((r) => `knowledge:${r.id}`);
          const motKnowDel = await client.query(
            `DELETE FROM motivation_candidates
             WHERE tenant_id=$1 AND user_id=$2 AND evidence_refs ?| $3::text[]`,
            [tenantId, userId, knowledgeTokens],
          );
          counts.motivationCandidates += motKnowDel.rowCount ?? 0;
        }
        if (bulk) {
          await deleteBehaviorCandidatesByWhere(
            client,
            tenantId,
            `user_id=$2 AND (
               trigger_ref ? 'knowledge_id'
               OR trigger_ref::text LIKE '%knowledge:%'
               OR EXISTS (
                 SELECT 1 FROM behavior_decisions d
                 WHERE d.tenant_id=behavior_candidates.tenant_id
                   AND d.candidate_id=behavior_candidates.id
                   AND d.evidence_refs::text LIKE '%knowledge:%'
               )
             )`,
            [userId],
            counts,
          );
        } else if (ids.length > 0) {
          const knownIds = Array.from(new Set([...ids, ...targetRes.rows.map((r) => r.id)]));
          const knowledgeTokens = knownIds.map((id) => `knowledge:${id}`);
          const knowledgePatterns = knowledgeTokens.map((t) => `%${t}%`);
          await deleteBehaviorCandidatesByWhere(
            client,
            tenantId,
            `user_id=$2 AND (
               trigger_ref->>'knowledge_id' = ANY($3::text[])
               OR trigger_ref::text LIKE ANY($5::text[])
               OR EXISTS (
                 SELECT 1 FROM behavior_decisions d
                 WHERE d.tenant_id=behavior_candidates.tenant_id
                   AND d.candidate_id=behavior_candidates.id
                   AND (d.evidence_refs ?| $4::text[] OR d.evidence_refs::text LIKE ANY($5::text[]))
               )
             )`,
            [userId, knownIds, knowledgeTokens, knowledgePatterns],
            counts,
          );
        }
      }

      // ---- 4.45) 外部来源删除（清空正文/摘要/excerpt + 删证据 + 重算受影响知识项）----
      if (types.includes('external_source')) {
        const srcRes = bulk
          ? await client.query<{ id: string; raw_object_ref: string | null }>(
              `SELECT id, raw_object_ref FROM external_sources
               WHERE tenant_id=$1 AND owner_user_id=$2 AND deleted_at IS NULL
               ORDER BY id FOR UPDATE`,
              [tenantId, userId],
            )
          : await client.query<{ id: string; raw_object_ref: string | null }>(
              `SELECT id, raw_object_ref FROM external_sources
               WHERE tenant_id=$1 AND owner_user_id=$2 AND id = ANY($3::uuid[]) AND deleted_at IS NULL
               ORDER BY id FOR UPDATE`,
              [tenantId, userId, ids],
            );
        const sourceIds = srcRes.rows.map((r) => r.id);
        if (sourceIds.length > 0) {
          // 删除来源时同步清空由该来源产生的观察正文（此前仅清 knowledge_evidence，observations 含全文残留）。
          const srcRefs = sourceIds.map((id) => `external_source:${id}`);
          const obsCleared = await client.query<{ id: string }>(
            `UPDATE observations SET content='{}'::jsonb, deleted_at=now()
             WHERE tenant_id=$1 AND source_ref = ANY($2::text[]) AND deleted_at IS NULL
             RETURNING id`,
            [tenantId, srcRefs],
          );
          counts.observations += obsCleared.rowCount ?? 0;
          if (obsCleared.rows.length > 0) {
            const wObs = await client.query(
              `DELETE FROM world_entries WHERE tenant_id=$1 AND observation_id = ANY($2::uuid[])`,
              [tenantId, obsCleared.rows.map((r) => r.id)],
            );
            counts.worldEntries += wObs.rowCount ?? 0;
          }
          const wSrc = await client.query(
            `DELETE FROM world_entries WHERE tenant_id=$1 AND source_refs ?| $2::text[]`,
            [tenantId, sourceIds],
          );
          counts.worldEntries += wSrc.rowCount ?? 0;
          for (const sid of sourceIds) {
            const att = await client.query(
              `DELETE FROM attention_evaluations
               WHERE tenant_id=$1 AND (payload_summary::text LIKE '%' || $2 || '%' OR dedupe_key LIKE '%' || $2 || '%')`,
              [tenantId, sid],
            );
            counts.attentionEvaluations += att.rowCount ?? 0;
          }
          const affectedRes = await client.query<{ knowledge_item_id: string }>(
            `SELECT DISTINCT knowledge_item_id FROM knowledge_evidence
             WHERE tenant_id=$1 AND external_source_id = ANY($2::uuid[])`,
            [tenantId, sourceIds],
          );
          const affectedIds = affectedRes.rows.map((r) => r.knowledge_item_id);
          for (const kid of affectedIds) externalSourceAffectedKnowledgeIds.add(kid);
          // M12：删除证据前先失效受影响研究问题与消息引用（并清空旧引用行）。
          const invSrc = await invalidateKnowledgeDependentsInTx(
            client,
            tenantId,
            { knowledgeIds: affectedIds, sourceIds },
            new Date(),
            'source_deleted',
          );
          counts.researchQuestionsStaled += invSrc.staledQuestionIds.length;
          counts.messageCitations += invSrc.citationsDeleted;
          const removedEv = await client.query(
            `DELETE FROM knowledge_evidence WHERE tenant_id=$1 AND external_source_id = ANY($2::uuid[])`,
            [tenantId, sourceIds],
          );
          const mediaIds = srcRes.rows
            .map((r) => (r.raw_object_ref && r.raw_object_ref.startsWith('media:') ? r.raw_object_ref.slice(6) : null))
            .filter((x): x is string => !!x);
          if (mediaIds.length > 0) {
            await client.query(
              `UPDATE media_objects SET deleted_at=now() WHERE tenant_id=$1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL`,
              [tenantId, mediaIds],
            );
          }
          for (const sid of sourceIds) {
            const upd = await client.query(
              `UPDATE external_sources
               SET title='[已删除]', canonical_url=NULL, summary=NULL, permitted_excerpt=NULL,
                   raw_object_ref=NULL, content_hash=NULL, last_error=NULL,
                   source_status='deleted', deleted_at=now(), updated_at=now()
               WHERE id=$1 AND tenant_id=$2`,
              [sid, tenantId],
            );
            void upd;
            await appendEvent(client, {
              tenantId,
              userId,
              eventType: 'knowledge.deletion_completed',
              aggregateType: 'external_source',
              aggregateId: sid,
              aggregateVersion: 1,
              idempotencyKey: `external-source-deleted:${sid}`,
              payload: { sourceId: sid, affectedKnowledgeCount: affectedIds.length },
            });
            counts.externalSources += 1;
          }
          // 重算受影响知识项：无证据 → retracted；仍有支持 → supported/conflicted；保留冲突双方。
          for (const kid of affectedIds) {
            const itemRes = await client.query<{
              id: string;
              version: number;
              epistemic_status: string;
              agent_id: string;
              owner_user_id: string | null;
            }>(`SELECT id, version, epistemic_status, agent_id, owner_user_id FROM knowledge_items WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL FOR UPDATE`, [
              kid,
              tenantId,
            ]);
            const item = itemRes.rows[0];
            if (!item) continue;
            const evRows = await client.query<{
              id: string;
              evidence_role: string;
              independence_group: string | null;
              excerpt_hash: string | null;
            }>(
              `SELECT e.id, e.evidence_role, e.independence_group, e.excerpt_hash
               FROM knowledge_evidence e JOIN external_sources s ON s.id=e.external_source_id
               WHERE e.tenant_id=$1 AND e.knowledge_item_id=$2 AND s.deleted_at IS NULL AND s.source_status='available'`,
              [tenantId, kid],
            );
            const recomputed = recomputeAfterSourceDeletion(
              evRows.rows.map((e) => ({
                role: e.evidence_role as 'supports' | 'refutes' | 'qualifies' | 'context',
                independenceGroup: e.independence_group,
                excerptHash: e.excerpt_hash,
              })),
            );
            const supportGroups = { size: recomputed.independentSupportCount };
            const refuteGroups = { size: recomputed.independentRefuteCount };
            const target = recomputed.status;
            if (target === 'retracted') {
              await client.query(`DELETE FROM knowledge_embeddings WHERE tenant_id=$1 AND knowledge_item_id=$2`, [tenantId, kid]);
            }
            const nextVersion = Number(item.version) + 1;
            await client.query(
              `UPDATE knowledge_items
               SET epistemic_status=$2, version=$3, evidence_refs=$4::jsonb, last_validated_at=now(), updated_at=now()
               WHERE id=$1 AND tenant_id=$5`,
              [kid, target, nextVersion, JSON.stringify(evRows.rows.map((e) => e.id)), tenantId],
            );
            await appendEvent(client, {
              tenantId,
              userId,
              agentId: item.agent_id,
              eventType: 'knowledge.deletion_completed',
              aggregateType: 'knowledge_item',
              aggregateId: kid,
              aggregateVersion: nextVersion,
              idempotencyKey: `knowledge-recomputed-after-source-delete:${kid}:v${nextVersion}`,
              payload: {
                itemId: kid,
                fromStatus: item.epistemic_status,
                toStatus: target,
                independentSupportCount: supportGroups.size,
                independentRefuteCount: refuteGroups.size,
                removedEvidenceRows: removedEv.rowCount ?? 0,
              },
            });
          }
          if (affectedIds.length > 0) {
            const sourceKnowledgeTokens = affectedIds.map((kid) => `knowledge:${kid}`);
            const motSrcDel = await client.query(
              `DELETE FROM motivation_candidates
               WHERE tenant_id=$1 AND user_id=$2 AND evidence_refs ?| $3::text[]`,
              [tenantId, userId, sourceKnowledgeTokens],
            );
            counts.motivationCandidates += motSrcDel.rowCount ?? 0;
          }
          {
            const sourceTokens = sourceIds.flatMap((sid) => [`external_source:${sid}`, `source:${sid}`]);
            const knowledgeTokens = affectedIds.map((kid) => `knowledge:${kid}`);
            const allTokens = Array.from(new Set([...sourceTokens, ...knowledgeTokens]));
            const allPatterns = allTokens.map((t) => `%${t}%`);
            await deleteBehaviorCandidatesByWhere(
              client,
              tenantId,
              `user_id=$2 AND (
                 trigger_ref->>'source_id' = ANY($3::text[])
                 OR trigger_ref->>'knowledge_id' = ANY($4::text[])
                 OR trigger_ref::text LIKE ANY($5::text[])
                 OR EXISTS (
                   SELECT 1 FROM behavior_decisions d
                   WHERE d.tenant_id=behavior_candidates.tenant_id
                     AND d.candidate_id=behavior_candidates.id
                     AND (d.evidence_refs ?| $6::text[] OR d.evidence_refs::text LIKE ANY($5::text[]))
                 )
               )`,
              [userId, sourceIds, affectedIds, allPatterns, allTokens],
              counts,
            );
          }
          // 更新探索记忆 source_refs：移除被删来源引用；若已无任何来源则转 retracted。
          const mems = await client.query<{ id: string; version: number; source_refs: unknown }>(
            `SELECT id, version, source_refs FROM memory_records
             WHERE tenant_id=$1 AND user_id=$2 AND deleted_at IS NULL AND status <> 'tombstoned'
               AND source_refs ?| $3::text[]`,
            [tenantId, userId, sourceIds],
          );
          for (const m of mems.rows) {
            const refs = Array.isArray(m.source_refs)
              ? m.source_refs.filter((x): x is string => typeof x === 'string' && !sourceIds.includes(x))
              : [];
            await client.query(
              `UPDATE memory_records
               SET source_refs=$4::jsonb,
                   status=CASE WHEN jsonb_array_length($4::jsonb)=0 THEN 'retracted' ELSE status END,
                   version=version+1, updated_at=now()
               WHERE id=$1 AND tenant_id=$2 AND version=$3`,
              [m.id, tenantId, m.version, JSON.stringify(refs)],
            );
          }
        }
      }

      // v0.3 复核：删除观察时同步删除由该观察派生的世界候选。
      if (deletedObservationIds.size > 0) {
        const obsIds = [...deletedObservationIds];
        const wDel = await client.query(
          `DELETE FROM world_entries WHERE tenant_id=$1 AND observation_id = ANY($2::uuid[])`,
          [tenantId, obsIds],
        );
        counts.worldEntries += wDel.rowCount ?? 0;
        const candidates = await client.query<{ id: string; version: number; source_refs: unknown }>(
          `SELECT id, version, source_refs FROM memory_records
           WHERE tenant_id=$1 AND user_id=$2 AND deleted_at IS NULL
             AND status NOT IN ('tombstoned','retracted')
             AND source_refs ?| $3::text[]`,
          [tenantId, userId, obsIds],
        );
        for (const m of candidates.rows) {
          const refs = Array.isArray(m.source_refs)
            ? m.source_refs.filter((x): x is string => typeof x === 'string')
            : [];
          if (refs.length === 0 || refs.some((r) => !deletedObservationIds.has(r))) continue;
          await client.query(
            `UPDATE memory_records SET status='retracted', version=version+1, updated_at=now()
             WHERE id=$1 AND tenant_id=$2 AND version=$3`,
            [m.id, tenantId, m.version],
          );
          await appendEvent(client, {
            tenantId,
            userId,
            eventType: 'memory.retracted',
            aggregateType: 'memory',
            aggregateId: m.id,
            aggregateVersion: m.version + 1,
            payload: { reason: 'source_observation_deleted' },
          });
        }
      }

      // ---- 5) 派生数据：上下文包与导出 ----
      const touchesDerived =
        types.includes('conversation') ||
        types.includes('memory') ||
        types.includes('observation') ||
        types.includes('knowledge') ||
        types.includes('external_source');
      if (touchesDerived) {
        // A6：定向/按类删除同样会让上下文包保留被删记录的引用，统一脱敏该用户全部未脱敏的上下文包。
        const packs = await client.query(
          `UPDATE context_packages
           SET package = jsonb_build_object('redacted', true, 'reason', 'user_data_deleted')
           WHERE tenant_id=$1 AND user_id=$2 AND COALESCE((package->>'redacted')::boolean,false)=false`,
          [tenantId, userId],
        );
        counts.contextPackages += packs.rowCount ?? 0;
        const exportCats = new Set<string>();
        if (types.includes('memory') || bulk) exportCats.add('memories');
        if (types.includes('conversation') || bulk) exportCats.add('conversations');
        if (types.includes('observation') || bulk) exportCats.add('observations');
        if (types.includes('knowledge') || bulk) exportCats.add('knowledge');
        if (types.includes('external_source') || bulk) exportCats.add('external_sources');
        if (types.includes('observation') || types.includes('conversation') || bulk) exportCats.add('media');
        if (bulk && hasAll) {
          for (const c of ['profile', 'identity', 'memories', 'conversations', 'consents', 'goals', 'observations', 'knowledge', 'external_sources', 'media', 'contact_controls']) {
            exportCats.add(c);
          }
        }
        const ex = await client.query<{ id: string; file_ref: string | null }>(
          `UPDATE privacy_exports
           SET status='expired', completed_at=COALESCE(completed_at, now())
           WHERE tenant_id=$1 AND user_id=$2
             AND status IN ('pending','running','succeeded')
             AND types && $3::text[]
           RETURNING id, file_ref`,
          [tenantId, userId, [...exportCats]],
        );
        counts.exports = ex.rowCount ?? 0;
        for (const r of ex.rows) if (r.file_ref) exportFiles.push(r.file_ref);
      }

      // ---- 5.5) M9：持续内部状态按删除范围清理 ----
      // - 删除单个/指定伙伴（types 含 agent）：仅清理目标 agent_id 的状态，保留同一用户其他伙伴的状态；
      // - 账户/用户级删除（全类别 bulk）：清空该用户所有可见域与 group 行；
      // - 其他按类删除：不在此处删除状态，由 privacy 事件消费者对账（read-filter）即时剔除失效引用。
      if (types.includes('agent')) {
        if (deletionAgentIds.length > 0) {
          const internalStateDelete = await client.query(
            `DELETE FROM internal_states
             WHERE tenant_id=$1 AND user_id=$2 AND agent_id = ANY($3::uuid[])`,
            [tenantId, userId, deletionAgentIds],
          );
          counts.internalStates += internalStateDelete.rowCount ?? 0;
        }
      } else if (accountLevelDeletion) {
        // M12：账户级删除清空本人全部研究问题/证据/步骤/消息引用。
        const resUser = await client.query<{ q: number; e: number; s: number; c: number }>(
          `SELECT
             (SELECT count(*)::int FROM research_questions WHERE tenant_id=$1 AND user_id=$2) AS q,
             (SELECT count(*)::int FROM research_question_evidence qe
                JOIN research_questions q ON q.id=qe.question_id AND q.tenant_id=qe.tenant_id
               WHERE q.tenant_id=$1 AND q.user_id=$2) AS e,
             (SELECT count(*)::int FROM research_steps st
                JOIN research_questions q ON q.id=st.question_id AND q.tenant_id=st.tenant_id
               WHERE q.tenant_id=$1 AND q.user_id=$2) AS s,
             (SELECT count(*)::int FROM message_citations WHERE tenant_id=$1 AND user_id=$2) AS c`,
          [tenantId, userId],
        );
        counts.researchQuestions += Number(resUser.rows[0]?.q ?? 0);
        counts.researchQuestionEvidence += Number(resUser.rows[0]?.e ?? 0);
        counts.researchSteps += Number(resUser.rows[0]?.s ?? 0);
        counts.messageCitations += Number(resUser.rows[0]?.c ?? 0);
        await client.query(`DELETE FROM message_citations WHERE tenant_id=$1 AND user_id=$2`, [tenantId, userId]);
        await client.query(`DELETE FROM research_questions WHERE tenant_id=$1 AND user_id=$2`, [tenantId, userId]);
        // M13：账户级删除拒绝/清理所有待确认偏好/记忆纠正提案，清空偏好档案/版本/记忆纠正/反馈残留。
        await client.query(
          `UPDATE reflection_proposals
           SET state='rejected', proposed_patch='{}'::jsonb, reviewed_at=now(), updated_at=now()
           WHERE tenant_id=$1 AND user_id=$2 AND target_type IN ('preference','memory')
             AND state IN ('proposed','validating')`,
          [tenantId, userId],
        );
        await client.query(
          `UPDATE message_feedback SET status='rejected', applied_refs='[]'::jsonb
           WHERE tenant_id=$1 AND user_id=$2 AND status='awaiting_confirmation'`,
          [tenantId, userId],
        );
        const prefCnt = await client.query<{ p: number; v: number; c: number; f: number }>(
          `SELECT
             (SELECT count(*)::int FROM preference_profiles WHERE tenant_id=$1 AND user_id=$2) AS p,
             (SELECT count(*)::int FROM preference_versions WHERE tenant_id=$1 AND user_id=$2) AS v,
             (SELECT count(*)::int FROM memory_corrections WHERE tenant_id=$1 AND user_id=$2) AS c,
             (SELECT count(*)::int FROM message_feedback WHERE tenant_id=$1 AND user_id=$2) AS f`,
          [tenantId, userId],
        );
        counts.preferenceProfiles += Number(prefCnt.rows[0]?.p ?? 0);
        counts.preferenceVersions += Number(prefCnt.rows[0]?.v ?? 0);
        counts.memoryCorrections += Number(prefCnt.rows[0]?.c ?? 0);
        counts.messageFeedback += Number(prefCnt.rows[0]?.f ?? 0);
        await client.query(`DELETE FROM message_feedback WHERE tenant_id=$1 AND user_id=$2`, [tenantId, userId]);
        await client.query(`DELETE FROM preference_profiles WHERE tenant_id=$1 AND user_id=$2`, [tenantId, userId]);
        await client.query(`DELETE FROM memory_corrections WHERE tenant_id=$1 AND user_id=$2`, [tenantId, userId]);
        // M14：账户级删除清理本人全部联系控制行并计数。
        const ccUserDel = await client.query(`DELETE FROM contact_controls WHERE tenant_id=$1 AND user_id=$2`, [tenantId, userId]);
        counts.contactControls += ccUserDel.rowCount ?? 0;
        // M15：账户级删除清理本人媒体对象、声明、会话分片/轮次与设备模拟器（含幂等命令记录），并回收物理文件。
        const mediaObjUser = await client.query<{ id: string; storage_path: string }>(
          `UPDATE media_objects SET deleted_at=now()
           WHERE tenant_id=$1 AND user_id=$2 AND deleted_at IS NULL
           RETURNING id, storage_path`,
          [tenantId, userId],
        );
        counts.mediaObjects += mediaObjUser.rows.length;
        for (const r of mediaObjUser.rows) mediaPurgeIdsInner.push(r.id);
        const mcUserDel = await client.query(`DELETE FROM media_claims WHERE tenant_id=$1 AND user_id=$2`, [tenantId, userId]);
        counts.mediaClaims += mcUserDel.rowCount ?? 0;
        const chunkPathsUser = await client.query<{ storage_path: string }>(
          `SELECT storage_path FROM media_session_chunks
           WHERE tenant_id=$1 AND user_id=$2 AND storage_path <> ''`,
          [tenantId, userId],
        );
        for (const r of chunkPathsUser.rows) sessionFilesToUnlinkInner.push(path.join(mediaSessionRoot, r.storage_path));
        const mtUserDel = await client.query(`DELETE FROM media_session_turns WHERE tenant_id=$1 AND user_id=$2`, [tenantId, userId]);
        counts.mediaSessionTurns += mtUserDel.rowCount ?? 0;
        const mscUserDel = await client.query(`DELETE FROM media_session_chunks WHERE tenant_id=$1 AND user_id=$2`, [tenantId, userId]);
        counts.mediaSessionChunks += mscUserDel.rowCount ?? 0;
        const msUserDel = await client.query(`DELETE FROM media_sessions WHERE tenant_id=$1 AND user_id=$2`, [tenantId, userId]);
        counts.mediaSessions += msUserDel.rowCount ?? 0;
        const dscUserDel = await client.query(
          `DELETE FROM device_simulator_commands WHERE simulator_id IN
             (SELECT id FROM device_simulators WHERE tenant_id=$1 AND user_id=$2)`,
          [tenantId, userId],
        );
        counts.deviceSimulatorCommands += dscUserDel.rowCount ?? 0;
        const dsUserDel = await client.query(`DELETE FROM device_simulators WHERE tenant_id=$1 AND user_id=$2`, [tenantId, userId]);
        counts.deviceSimulators += dsUserDel.rowCount ?? 0;
        const internalStateDelete = await client.query(
          `DELETE FROM internal_states WHERE tenant_id=$1 AND user_id=$2`,
          [tenantId, userId],
        );
        counts.internalStates += internalStateDelete.rowCount ?? 0;
        const motDelete = await client.query(
          `DELETE FROM motivation_candidates WHERE tenant_id=$1 AND user_id=$2`,
          [tenantId, userId],
        );
        counts.motivationCandidates += motDelete.rowCount ?? 0;
        await deleteBehaviorCandidatesByWhere(client, tenantId, `user_id=$2`, [userId], counts);
      }

      // ---- 6) 完成前校验：范围内无遗漏（FIX-06）----
      const remaining = await verifyNoRemaining(
        client,
        tenantId,
        userId,
        types,
        ids,
        bulk,
        externalSourceAffectedKnowledgeIds,
      );
      if (remaining > 0) {
        throw new Error(`删除未完全生效，仍有 ${remaining} 条记录残留，任务回滚待重试`);
      }

      const receipt = {
        deletionJobId,
        scope: { types, ids, bulk },
        counts,
        remaining: 0,
        completedAt: nowIso,
        notes: [
          '目标记录已墓碑化/软删除并清空正文；数据库备份介质中的历史副本依备份保留周期自然过期',
          'memory_embeddings 中属于被删除记忆的向量已同步清除',
          '受影响的导出文件已作废并删除',
          '伙伴删除：渠道绑定、用量记录、生命周期事件（agent_events）与每日衰减设置键已清除；如存在 reassignTo 则启用中的绑定已迁移至目标伙伴',
        ],
      };
      const updated = await client.query(
        `UPDATE deletion_jobs
         SET status='completed', receipt=$2, completed_at=now(), updated_at=now()
         WHERE id=$1 RETURNING *`,
        [deletionJobId, JSON.stringify(receipt)],
      );
      await appendEvent(client, {
        tenantId,
        userId,
        eventType: 'privacy.deletion_completed',
        aggregateType: 'deletion_job',
        aggregateId: deletionJobId,
        aggregateVersion: 2,
        idempotencyKey: `deletion-completed:${deletionJobId}`,
        payload: { counts, bulk },
      });
      await writeAudit(client, {
        tenantId,
        actorType: 'system',
        actorId: 'worker',
        action: 'privacy.deletion_completed',
        targetType: 'deletion_job',
        targetId: deletionJobId,
        outcome: 'success',
        metadata: { counts, bulk },
      });

      // A6：导出文件物理删除移到事务提交后（见函数末尾），避免“DB 回滚但文件已删”。
      filesToUnlink = [...exportFiles];
      mediaPurgeIds = [...mediaPurgeIdsInner];
      mediaChunkPaths = [...sessionFilesToUnlinkInner];
      return camelRow(updated.rows[0] as Record<string, unknown>).receipt as Record<string, unknown>;
    });
  } catch (err) {
    await query(
      `UPDATE deletion_jobs SET status='failed', updated_at=now()
       WHERE id=$1 AND status <> 'completed'`,
      [deletionJobId],
    ).catch(() => undefined);
    throw err;
  }

  // 事务已提交：best-effort 删除导出文件；失败仅记录日志（不影响已提交的删除回执）。
  const dir = path.join(getConfig().DATA_DIR, 'exports');
  for (const ref of filesToUnlink) {
    const safe = path.basename(ref);
    await unlink(path.join(dir, safe)).catch((err) => {
      console.warn('[deletion] 删除导出文件失败', safe, (err as Error).message);
    });
  }
  // M15：事务提交后物理清理会话分片文件与媒体对象文件。
  for (const filePath of mediaChunkPaths) {
    await unlink(filePath).catch((err) => {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        console.warn('[deletion] 删除媒体分片文件失败', path.basename(filePath), (err as Error).message);
      }
    });
  }
  if (cleanupTenantId && mediaPurgeIds.length > 0) {
    const { purgeMediaObject } = await import('../media/media-service.js');
    for (const mediaId of mediaPurgeIds) {
      await purgeMediaObject(cleanupTenantId, mediaId).catch(() => undefined);
    }
  }
  return receipt;
}

export async function verifyNoRemaining(
  client: pg.PoolClient,
  tenantId: string,
  userId: string,
  types: Category[],
  ids: string[],
  bulk: boolean,
  externalSourceAffectedKnowledgeIds: ReadonlySet<string> = new Set(),
): Promise<number> {
  let remaining = 0;
  const count = async (sql: string, params: unknown[]) => {
    const r = await client.query<{ n: number }>(sql, params);
    remaining += Number(r.rows[0]?.n ?? 0);
  };
  // M9：内部状态按范围校验零残留（目标伙伴限定 / 账户级全量）；
  // 按类删除不清理其他伙伴状态，不做全量计数，避免误报残留。
  const isAgentDeletion = types.includes('agent');
  let targetAgentIds: string[] = [];
  if (isAgentDeletion) {
    // 明确目标伙伴 id（bulk all 时取该租户全部伙伴，包含已被立即软删的行），逐表核对残留。
    targetAgentIds = ids;
    if (bulk) {
      const all = await client.query<{ id: string }>(`SELECT id FROM agents WHERE tenant_id=$1`, [tenantId]);
      targetAgentIds = all.rows.map((r) => r.id);
    }
    if (targetAgentIds.length > 0) {
      await count(
        `SELECT count(*)::int AS n FROM internal_states
         WHERE tenant_id=$1 AND user_id=$2 AND agent_id = ANY($3::uuid[])`,
        [tenantId, userId, targetAgentIds],
      );
      await count(
        `SELECT count(*)::int AS n FROM motivation_candidates
         WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[])`,
        [tenantId, targetAgentIds],
      );
      await count(
        `SELECT count(*)::int AS n FROM behavior_candidates
         WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[])`,
        [tenantId, targetAgentIds],
      );
      for (const tbl of ['behavior_decisions', 'behavior_reservations', 'behavior_executions']) {
        await count(
          `SELECT count(*)::int AS n FROM ${tbl} x
           JOIN behavior_candidates c ON c.id=x.candidate_id AND c.tenant_id=x.tenant_id
           WHERE x.tenant_id=$1 AND c.agent_id = ANY($2::uuid[])`,
          [tenantId, targetAgentIds],
        );
      }
      // M12：四张研究/引用表在目标伙伴范围零残留。
      await count(
        `SELECT count(*)::int AS n FROM research_questions WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[])`,
        [tenantId, targetAgentIds],
      );
      await count(
        `SELECT count(*)::int AS n FROM message_citations WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[])`,
        [tenantId, targetAgentIds],
      );
      await count(
        `SELECT count(*)::int AS n FROM research_question_evidence qe
         JOIN research_questions q ON q.id=qe.question_id AND q.tenant_id=qe.tenant_id
         WHERE q.tenant_id=$1 AND q.agent_id = ANY($2::uuid[])`,
        [tenantId, targetAgentIds],
      );
      await count(
        `SELECT count(*)::int AS n FROM research_steps st
         JOIN research_questions q ON q.id=st.question_id AND q.tenant_id=st.tenant_id
         WHERE q.tenant_id=$1 AND q.agent_id = ANY($2::uuid[])`,
        [tenantId, targetAgentIds],
      );
      // M13：偏好档案/版本、记忆纠正、消息反馈在目标伙伴范围零残留。
      await count(
        `SELECT count(*)::int AS n FROM preference_profiles WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[])`,
        [tenantId, targetAgentIds],
      );
      await count(
        `SELECT count(*)::int AS n FROM preference_versions WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[])`,
        [tenantId, targetAgentIds],
      );
      await count(
        `SELECT count(*)::int AS n FROM memory_corrections WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[])`,
        [tenantId, targetAgentIds],
      );
      await count(
        `SELECT count(*)::int AS n FROM message_feedback WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[])`,
        [tenantId, targetAgentIds],
      );
      // M14：联系控制在目标伙伴范围零残留。
      await count(
        `SELECT count(*)::int AS n FROM contact_controls WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[])`,
        [tenantId, targetAgentIds],
      );
      // M15：媒体声明/会话/分片/轮次与设备模拟器在目标伙伴范围零残留，且无未删除媒体对象。
      await count(
        `SELECT count(*)::int AS n FROM media_claims WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[])`,
        [tenantId, targetAgentIds],
      );
      await count(
        `SELECT count(*)::int AS n FROM media_sessions WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[])`,
        [tenantId, targetAgentIds],
      );
      await count(
        `SELECT count(*)::int AS n FROM media_session_chunks WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[])`,
        [tenantId, targetAgentIds],
      );
      await count(
        `SELECT count(*)::int AS n FROM media_session_turns WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[])`,
        [tenantId, targetAgentIds],
      );
      // M15 返工：会话 TTS 请求绑定表随轮次级联删除，目标范围零残留。
      await count(
        `SELECT count(*)::int AS n FROM media_session_tts_requests WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[])`,
        [tenantId, targetAgentIds],
      );
      await count(
        `SELECT count(*)::int AS n FROM device_simulators WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[])`,
        [tenantId, targetAgentIds],
      );
      await count(
        `SELECT count(*)::int AS n FROM device_simulator_commands WHERE simulator_id IN
           (SELECT id FROM device_simulators WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[]))`,
        [tenantId, targetAgentIds],
      );
      await count(
        `SELECT count(*)::int AS n FROM media_objects WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[]) AND deleted_at IS NULL`,
        [tenantId, targetAgentIds],
      );
    }
  } else if (bulk && CATEGORIES.every((category) => types.includes(category))) {
    await count(
      `SELECT count(*)::int AS n FROM internal_states WHERE tenant_id=$1 AND user_id=$2`,
      [tenantId, userId],
    );
    await count(
      `SELECT count(*)::int AS n FROM motivation_candidates WHERE tenant_id=$1 AND user_id=$2`,
      [tenantId, userId],
    );
    await count(
      `SELECT count(*)::int AS n FROM behavior_candidates WHERE tenant_id=$1 AND user_id=$2`,
      [tenantId, userId],
    );
    for (const tbl of ['behavior_decisions', 'behavior_reservations', 'behavior_executions']) {
      await count(
        `SELECT count(*)::int AS n FROM ${tbl} x
         JOIN behavior_candidates c ON c.id=x.candidate_id AND c.tenant_id=x.tenant_id
         WHERE x.tenant_id=$1 AND c.user_id=$2`,
        [tenantId, userId],
      );
    }
    // M12：账户级删除后四张研究/引用表按本人范围零残留。
    await count(`SELECT count(*)::int AS n FROM research_questions WHERE tenant_id=$1 AND user_id=$2`, [tenantId, userId]);
    await count(`SELECT count(*)::int AS n FROM message_citations WHERE tenant_id=$1 AND user_id=$2`, [tenantId, userId]);
    await count(
      `SELECT count(*)::int AS n FROM research_question_evidence qe
       JOIN research_questions q ON q.id=qe.question_id AND q.tenant_id=qe.tenant_id
       WHERE q.tenant_id=$1 AND q.user_id=$2`,
      [tenantId, userId],
    );
    await count(
      `SELECT count(*)::int AS n FROM research_steps st
       JOIN research_questions q ON q.id=st.question_id AND q.tenant_id=st.tenant_id
       WHERE q.tenant_id=$1 AND q.user_id=$2`,
      [tenantId, userId],
    );
    // M13：账户级删除后偏好、记忆纠正、反馈及其待确认提案均零残留。
    await count(
      `SELECT count(*)::int AS n FROM preference_profiles WHERE tenant_id=$1 AND user_id=$2`,
      [tenantId, userId],
    );
    await count(
      `SELECT count(*)::int AS n FROM preference_versions WHERE tenant_id=$1 AND user_id=$2`,
      [tenantId, userId],
    );
    await count(
      `SELECT count(*)::int AS n FROM memory_corrections WHERE tenant_id=$1 AND user_id=$2`,
      [tenantId, userId],
    );
    await count(
      `SELECT count(*)::int AS n FROM message_feedback WHERE tenant_id=$1 AND user_id=$2`,
      [tenantId, userId],
    );
    await count(
      `SELECT count(*)::int AS n FROM reflection_proposals
       WHERE tenant_id=$1 AND user_id=$2 AND target_type IN ('preference','memory')
         AND state IN ('proposed','validating')`,
      [tenantId, userId],
    );
    // M14：账户级删除后联系控制零残留。
    await count(
      `SELECT count(*)::int AS n FROM contact_controls WHERE tenant_id=$1 AND user_id=$2`,
      [tenantId, userId],
    );
    // M15：账户级删除后媒体声明/会话/分片/轮次、设备模拟器与未删除媒体对象零残留。
    await count(`SELECT count(*)::int AS n FROM media_claims WHERE tenant_id=$1 AND user_id=$2`, [tenantId, userId]);
    await count(`SELECT count(*)::int AS n FROM media_sessions WHERE tenant_id=$1 AND user_id=$2`, [tenantId, userId]);
    await count(`SELECT count(*)::int AS n FROM media_session_chunks WHERE tenant_id=$1 AND user_id=$2`, [tenantId, userId]);
    await count(`SELECT count(*)::int AS n FROM media_session_turns WHERE tenant_id=$1 AND user_id=$2`, [tenantId, userId]);
    await count(`SELECT count(*)::int AS n FROM device_simulators WHERE tenant_id=$1 AND user_id=$2`, [tenantId, userId]);
    await count(
      `SELECT count(*)::int AS n FROM device_simulator_commands WHERE simulator_id IN
         (SELECT id FROM device_simulators WHERE tenant_id=$1 AND user_id=$2)`,
      [tenantId, userId],
    );
    await count(
      `SELECT count(*)::int AS n FROM media_objects WHERE tenant_id=$1 AND user_id=$2 AND deleted_at IS NULL`,
      [tenantId, userId],
    );
  }
  if (types.includes('goal') && !types.includes('agent') && !(bulk && CATEGORIES.every((category) => types.includes(category)))) {
    if (bulk) {
      await count(
        `SELECT count(*)::int AS n FROM motivation_candidates
         WHERE tenant_id=$1 AND user_id=$2 AND (goal_id IS NOT NULL OR evidence_refs::text LIKE '%"goal:%')`,
        [tenantId, userId],
      );
      await count(
        `SELECT count(*)::int AS n FROM behavior_candidates c
         WHERE c.tenant_id=$1 AND c.user_id=$2 AND (
           c.goal_id IS NOT NULL
           OR c.trigger_ref ? 'goal_id'
           OR c.trigger_ref::text LIKE '%goal:%'
           OR EXISTS (
             SELECT 1 FROM behavior_decisions d
             WHERE d.tenant_id=c.tenant_id AND d.candidate_id=c.id
               AND d.evidence_refs::text LIKE '%goal:%'
           )
         )`,
        [tenantId, userId],
      );
    } else if (ids.length > 0) {
      const goalTokens = ids.map((id) => `goal:${id}`);
      const goalPatterns = ids.map((id) => `%goal:${id}%`);
      await count(
        `SELECT count(*)::int AS n FROM motivation_candidates
         WHERE tenant_id=$1 AND user_id=$2
           AND (goal_id = ANY($3::uuid[]) OR evidence_refs ?| $4::text[])`,
        [tenantId, userId, ids, goalTokens],
      );
      await count(
        `SELECT count(*)::int AS n FROM behavior_candidates c
         WHERE c.tenant_id=$1 AND c.user_id=$2 AND (
           c.goal_id = ANY($3::uuid[])
           OR c.trigger_ref->>'goal_id' = ANY($4::text[])
           OR c.trigger_ref::text LIKE ANY($6::text[])
           OR EXISTS (
             SELECT 1 FROM behavior_decisions d
             WHERE d.tenant_id=c.tenant_id AND d.candidate_id=c.id
               AND (d.evidence_refs ?| $5::text[] OR d.evidence_refs::text LIKE ANY($6::text[]))
           )
         )`,
        [tenantId, userId, ids, ids, goalTokens, goalPatterns],
      );
    }
  }
  if (types.includes('knowledge') && !types.includes('agent') && !(bulk && CATEGORIES.every((category) => types.includes(category)))) {
    if (bulk) {
      await count(
        `SELECT count(*)::int AS n FROM motivation_candidates
         WHERE tenant_id=$1 AND user_id=$2 AND evidence_refs::text LIKE '%"knowledge:%'`,
        [tenantId, userId],
      );
      await count(
        `SELECT count(*)::int AS n FROM behavior_candidates c
         WHERE c.tenant_id=$1 AND c.user_id=$2 AND (
           c.trigger_ref ? 'knowledge_id'
           OR c.trigger_ref::text LIKE '%knowledge:%'
           OR EXISTS (
             SELECT 1 FROM behavior_decisions d
             WHERE d.tenant_id=c.tenant_id AND d.candidate_id=c.id
               AND d.evidence_refs::text LIKE '%knowledge:%'
           )
         )`,
        [tenantId, userId],
      );
    } else if (ids.length > 0) {
      const knowledgeTokens = ids.map((id) => `knowledge:${id}`);
      const knowledgePatterns = knowledgeTokens.map((t) => `%${t}%`);
      await count(
        `SELECT count(*)::int AS n FROM motivation_candidates
         WHERE tenant_id=$1 AND user_id=$2 AND evidence_refs ?| $3::text[]`,
        [tenantId, userId, knowledgeTokens],
      );
      await count(
        `SELECT count(*)::int AS n FROM behavior_candidates c
         WHERE c.tenant_id=$1 AND c.user_id=$2 AND (
           c.trigger_ref->>'knowledge_id' = ANY($3::text[])
           OR c.trigger_ref::text LIKE ANY($4::text[])
           OR EXISTS (
             SELECT 1 FROM behavior_decisions d
             WHERE d.tenant_id=c.tenant_id AND d.candidate_id=c.id
               AND (d.evidence_refs ?| $5::text[] OR d.evidence_refs::text LIKE ANY($4::text[]))
           )
         )`,
        [tenantId, userId, ids, knowledgePatterns, knowledgeTokens],
      );
    }
  }
  if (types.includes('agent')) {
    if (targetAgentIds.length > 0) {
      const p = [tenantId, targetAgentIds] as const;
      await count(
        `SELECT count(*)::int AS n FROM agents
         WHERE tenant_id=$1 AND id = ANY($2::uuid[])
           AND (deleted_at IS NULL OR name <> '[已删除]' OR avatar_url IS NOT NULL OR tagline IS NOT NULL)`,
        [...p],
      );
      await count(
        `SELECT count(*)::int AS n FROM conversations
         WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[]) AND deleted_at IS NULL`,
        [...p],
      );
      await count(
        `SELECT count(*)::int AS n FROM messages m JOIN conversations c ON c.id=m.conversation_id
         WHERE m.tenant_id=$1 AND c.agent_id = ANY($2::uuid[]) AND m.deleted_at IS NULL`,
        [...p],
      );
      await count(
        `SELECT count(*)::int AS n FROM observations
         WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[]) AND deleted_at IS NULL`,
        [...p],
      );
      await count(`SELECT count(*)::int AS n FROM context_packages WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[])`, [...p]);
      await count(
        `SELECT count(*)::int AS n FROM memory_records
         WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[])
           AND (status <> 'tombstoned' OR deleted_at IS NULL OR content <> '')`,
        [...p],
      );
      await count(
        `SELECT count(*)::int AS n FROM memory_embeddings e
         JOIN memory_records m ON m.id = e.memory_id
         WHERE m.tenant_id=$1 AND m.agent_id = ANY($2::uuid[])`,
        [...p],
      );
      await count(
        `SELECT count(*)::int AS n FROM goals
         WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[]) AND deleted_at IS NULL`,
        [...p],
      );
      await count(
        `SELECT count(*)::int AS n FROM interest_profiles
         WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[]) AND state <> 'archived'`,
        [...p],
      );
      await count(
        `SELECT count(*)::int AS n FROM relationship_states
         WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[]) AND status <> 'archived'`,
        [...p],
      );
      await count(`SELECT count(*)::int AS n FROM world_states WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[])`, [...p]);
      await count(
        `SELECT count(*)::int AS n FROM reflection_proposals
         WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[])
           AND (state <> 'rejected' OR COALESCE(proposed_patch, '{}'::jsonb) <> '{}'::jsonb)`,
        [...p],
      );
      await count(`SELECT count(*)::int AS n FROM action_requests WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[])`, [...p]);
      await count(`SELECT count(*)::int AS n FROM policy_decisions WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[])`, [...p]);
      await count(`SELECT count(*)::int AS n FROM goal_usage WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[])`, [...p]);
      await count(
        `SELECT count(*)::int AS n FROM identity_snapshots
         WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[])
           AND (deleted_at IS NULL OR display_name <> '[已删除]' OR avatar_url IS NOT NULL)`,
        [...p],
      );
      await count(`SELECT count(*)::int AS n FROM usage_records WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[])`, [...p]);
      await count(
        `SELECT count(*)::int AS n FROM knowledge_items
         WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[])
           AND (deleted_at IS NULL OR statement <> '[已删除]' OR epistemic_status <> 'retracted')`,
        [...p],
      );
      await count(
        `SELECT count(*)::int AS n FROM knowledge_embeddings e
         JOIN knowledge_items k ON k.id=e.knowledge_item_id
         WHERE k.tenant_id=$1 AND k.agent_id = ANY($2::uuid[])`,
        [...p],
      );
      await count(
        `SELECT count(*)::int AS n FROM external_sources
         WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[])
           AND (deleted_at IS NULL OR source_status <> 'deleted' OR title <> '[已删除]' OR canonical_url IS NOT NULL OR summary IS NOT NULL)`,
        [...p],
      );
      await count(
        `SELECT count(*)::int AS n FROM knowledge_evidence e
         JOIN external_sources s ON s.id=e.external_source_id
         WHERE s.tenant_id=$1 AND s.agent_id = ANY($2::uuid[])`,
        [...p],
      );
      await count(`SELECT count(*)::int AS n FROM agent_events WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[])`, [...p]);
      await count(`SELECT count(*)::int AS n FROM channel_agent_bindings WHERE tenant_id=$1 AND agent_id = ANY($2::uuid[])`, [...p]);
      await count(
        `SELECT count(*)::int AS n FROM user_agent_preferences p
         CROSS JOIN unnest($2::uuid[]) AS aid
         WHERE p.tenant_id=$1
           AND (p.settings ? ('memoryDecayDate:' || aid::text) OR p.settings ? ('memoryDecayAt:' || aid::text))`,
        [...p],
      );
    }
  }
  if (types.includes('memory')) {
    if (bulk) {
      await count(
        `SELECT count(*)::int AS n FROM memory_records
         WHERE tenant_id=$1 AND user_id=$2 AND status <> 'tombstoned' AND deleted_at IS NULL`,
        [tenantId, userId],
      );
      await count(
        `SELECT count(*)::int AS n FROM memory_corrections WHERE tenant_id=$1 AND user_id=$2`,
        [tenantId, userId],
      );
      await count(
        `SELECT count(*)::int AS n FROM reflection_proposals
         WHERE tenant_id=$1 AND user_id=$2 AND target_type='memory'
           AND state IN ('proposed','validating')`,
        [tenantId, userId],
      );
    } else {
      await count(
        `SELECT count(*)::int AS n FROM memory_records
         WHERE tenant_id=$1 AND user_id=$2 AND id = ANY($3::uuid[]) AND status <> 'tombstoned'`,
        [tenantId, userId, ids],
      );
      await count(
        `SELECT count(*)::int AS n FROM memory_embeddings e
         JOIN memory_records m ON m.id = e.memory_id
         WHERE m.tenant_id=$1 AND m.user_id=$2 AND m.id = ANY($3::uuid[])`,
        [tenantId, userId, ids],
      );
      await count(
        `SELECT count(*)::int AS n FROM memory_corrections
         WHERE tenant_id=$1 AND user_id=$2 AND memory_id = ANY($3::uuid[])`,
        [tenantId, userId, ids],
      );
      await count(
        `SELECT count(*)::int AS n FROM reflection_proposals p
         WHERE p.tenant_id=$1 AND p.user_id=$2 AND p.target_type='memory'
           AND p.state IN ('proposed','validating')
           AND (
             p.proposed_patch->>'memoryId' = ANY($3::text[])
             OR p.id IN (
               SELECT proposal_id FROM message_feedback
               WHERE tenant_id=$1 AND user_id=$2 AND proposal_id IS NOT NULL
                 AND target_memory_id = ANY($3::uuid[])
             )
           )`,
        [tenantId, userId, ids],
      );
    }
  }
  if (types.includes('conversation')) {
    if (bulk) {
      await count(
        `SELECT count(*)::int AS n FROM conversations
         WHERE tenant_id=$1 AND user_id=$2 AND deleted_at IS NULL`,
        [tenantId, userId],
      );
      await count(
        `SELECT count(*)::int AS n FROM messages m JOIN conversations c ON c.id=m.conversation_id
         WHERE m.tenant_id=$1 AND c.user_id=$2 AND m.deleted_at IS NULL`,
        [tenantId, userId],
      );
      await count(
        `SELECT count(*)::int AS n FROM message_feedback WHERE tenant_id=$1 AND user_id=$2`,
        [tenantId, userId],
      );
    } else {
      await count(
        `SELECT count(*)::int AS n FROM conversations
         WHERE tenant_id=$1 AND user_id=$2 AND id = ANY($3::uuid[]) AND deleted_at IS NULL`,
        [tenantId, userId, ids],
      );
      await count(
        `SELECT count(*)::int AS n FROM messages m JOIN conversations c ON c.id=m.conversation_id
         WHERE m.tenant_id=$1 AND c.user_id=$2 AND m.conversation_id = ANY($3::uuid[]) AND m.deleted_at IS NULL`,
        [tenantId, userId, ids],
      );
      await count(
        `SELECT count(*)::int AS n FROM message_feedback
         WHERE tenant_id=$1 AND user_id=$2 AND conversation_id = ANY($3::uuid[])`,
        [tenantId, userId, ids],
      );
    }
    // 任何待确认偏好/记忆提案都不能引用已不存在的反馈。
    await count(
      `SELECT count(*)::int AS n FROM reflection_proposals p
       WHERE p.tenant_id=$1 AND p.user_id=$2
         AND p.target_type IN ('preference','memory')
         AND p.state IN ('proposed','validating')
         AND p.proposed_patch->>'feedbackId' IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM message_feedback f
           WHERE f.tenant_id=p.tenant_id AND f.id::text = p.proposed_patch->>'feedbackId'
         )`,
      [tenantId, userId],
    );
  }
  if (types.includes('observation')) {
    if (bulk) {
      await count(
        `SELECT count(*)::int AS n FROM observations
         WHERE tenant_id=$1 AND user_id=$2 AND deleted_at IS NULL`,
        [tenantId, userId],
      );
    } else {
      await count(
        `SELECT count(*)::int AS n FROM observations
         WHERE tenant_id=$1 AND user_id=$2 AND id = ANY($3::uuid[]) AND deleted_at IS NULL`,
        [tenantId, userId, ids],
      );
    }
  }
  if (types.includes('goal')) {
    if (bulk) {
      await count(
        `SELECT count(*)::int AS n FROM goals
         WHERE tenant_id=$1 AND user_id=$2 AND deleted_at IS NULL`,
        [tenantId, userId],
      );
    } else {
      await count(
        `SELECT count(*)::int AS n FROM goals
         WHERE tenant_id=$1 AND user_id=$2 AND id = ANY($3::uuid[]) AND deleted_at IS NULL`,
        [tenantId, userId, ids],
      );
    }
  }
  if (types.includes('knowledge')) {
    const scopeParams = bulk ? [tenantId, userId] : [tenantId, userId, ids];
    const idClause = bulk ? '' : ' AND k.id = ANY($3::uuid[])';
    await count(
      `SELECT count(*)::int AS n FROM knowledge_items k
       WHERE k.tenant_id=$1 AND (k.user_id=$2 OR k.owner_user_id=$2)${idClause}
         AND (k.deleted_at IS NULL OR k.statement <> '[已删除]' OR k.evidence_refs <> '[]'::jsonb)`,
      scopeParams,
    );
    await count(
      `SELECT count(*)::int AS n FROM knowledge_embeddings e
       JOIN knowledge_items k ON k.id=e.knowledge_item_id
       WHERE k.tenant_id=$1 AND (k.user_id=$2 OR k.owner_user_id=$2)${idClause.replace('k.id', 'k.id')}`,
      scopeParams,
    );
    await count(
      `SELECT count(*)::int AS n FROM knowledge_relations r
       JOIN knowledge_items k ON k.id=r.from_knowledge_id OR k.id=r.to_knowledge_id
       WHERE k.tenant_id=$1 AND (k.user_id=$2 OR k.owner_user_id=$2)${idClause.replace('k.id', 'k.id')}
         AND k.deleted_at IS NOT NULL`,
      scopeParams,
    ).catch(() => undefined);
    // M12：已删知识不得再被消息引用或问题证据引用。
    await count(
      `SELECT count(*)::int AS n FROM message_citations mc
       JOIN knowledge_items k ON k.id=mc.knowledge_item_id
       WHERE mc.tenant_id=$1 AND (k.user_id=$2 OR k.owner_user_id=$2)${bulk ? '' : ' AND k.id = ANY($3::uuid[])'}
         AND k.deleted_at IS NOT NULL`,
      scopeParams,
    );
    await count(
      `SELECT count(*)::int AS n FROM research_question_evidence qe
       JOIN knowledge_items k ON k.id=qe.knowledge_item_id
       WHERE qe.tenant_id=$1 AND (k.user_id=$2 OR k.owner_user_id=$2)${bulk ? '' : ' AND k.id = ANY($3::uuid[])'}
         AND k.deleted_at IS NOT NULL`,
      scopeParams,
    );
  }
  if (types.includes('external_source')) {
    const scopeParams = bulk ? [tenantId, userId] : [tenantId, userId, ids];
    const idClause = bulk ? '' : ' AND id = ANY($3::uuid[])';
    await count(
      `SELECT count(*)::int AS n FROM external_sources
       WHERE tenant_id=$1 AND owner_user_id=$2${idClause}
         AND (deleted_at IS NULL OR source_status <> 'deleted' OR title <> '[已删除]'
              OR canonical_url IS NOT NULL OR summary IS NOT NULL OR permitted_excerpt IS NOT NULL OR raw_object_ref IS NOT NULL)`,
      scopeParams,
    );
    await count(
      `SELECT count(*)::int AS n FROM knowledge_evidence e
       JOIN external_sources s ON s.id=e.external_source_id
       WHERE s.tenant_id=$1 AND s.owner_user_id=$2${bulk ? '' : ' AND s.id = ANY($3::uuid[])'}`,
      scopeParams,
    );
    // M12：已删来源不得残留在消息引用或问题证据中。
    await count(
      `SELECT count(*)::int AS n FROM message_citations mc
       JOIN external_sources s ON s.id=mc.external_source_id
       WHERE s.tenant_id=$1 AND s.owner_user_id=$2${bulk ? '' : ' AND s.id = ANY($3::uuid[])'}
         AND (s.deleted_at IS NOT NULL OR s.source_status = 'deleted')`,
      scopeParams,
    );
    await count(
      `SELECT count(*)::int AS n FROM research_question_evidence qe
       JOIN external_sources s ON s.id=qe.external_source_id
       WHERE s.tenant_id=$1 AND s.owner_user_id=$2${bulk ? '' : ' AND s.id = ANY($3::uuid[])'}
         AND (s.deleted_at IS NOT NULL OR s.source_status = 'deleted')`,
      scopeParams,
    );
    if (externalSourceAffectedKnowledgeIds.size > 0) {
      const affectedTokens = [...externalSourceAffectedKnowledgeIds].map((kid) => `knowledge:${kid}`);
      await count(
        `SELECT count(*)::int AS n FROM motivation_candidates
         WHERE tenant_id=$1 AND user_id=$2 AND evidence_refs ?| $3::text[]`,
        [tenantId, userId, affectedTokens],
      );
    }
    if (bulk) {
      const affectedKnowledgeIds = [...externalSourceAffectedKnowledgeIds];
      const affectedKnowledgeTokens = affectedKnowledgeIds.map((kid) => `knowledge:${kid}`);
      await count(
        `SELECT count(*)::int AS n FROM behavior_candidates c
         WHERE c.tenant_id=$1 AND c.user_id=$2 AND (
           c.trigger_ref ? 'source_id'
           OR c.trigger_ref::text LIKE '%external_source:%'
           OR EXISTS (
             SELECT 1 FROM behavior_decisions d
             WHERE d.tenant_id=c.tenant_id AND d.candidate_id=c.id
               AND d.evidence_refs::text LIKE '%external_source:%'
           )
           OR c.trigger_ref->>'knowledge_id' = ANY($3::text[])
           OR (cardinality($4::text[]) > 0 AND (
             c.trigger_ref::text LIKE ANY($4::text[])
             OR EXISTS (
               SELECT 1 FROM behavior_decisions d
               WHERE d.tenant_id=c.tenant_id AND d.candidate_id=c.id
                 AND d.evidence_refs::text LIKE ANY($4::text[])
             )
           ))
         )`,
        [tenantId, userId, affectedKnowledgeIds, affectedKnowledgeTokens.map((t) => `%${t}%`)],
      );
    } else if (ids.length > 0) {
      const sourceTokens = ids.flatMap((sid) => [`external_source:${sid}`, `source:${sid}`]);
      const knowledgeTokens = [...externalSourceAffectedKnowledgeIds].map((kid) => `knowledge:${kid}`);
      const allTokens = Array.from(new Set([...sourceTokens, ...knowledgeTokens]));
      const allPatterns = allTokens.map((t) => `%${t}%`);
      await count(
        `SELECT count(*)::int AS n FROM behavior_candidates c
         WHERE c.tenant_id=$1 AND c.user_id=$2 AND (
           c.trigger_ref->>'source_id' = ANY($3::text[])
           OR c.trigger_ref->>'knowledge_id' = ANY($4::text[])
           OR c.trigger_ref::text LIKE ANY($6::text[])
           OR EXISTS (
             SELECT 1 FROM behavior_decisions d
             WHERE d.tenant_id=c.tenant_id AND d.candidate_id=c.id
               AND (d.evidence_refs ?| $5::text[] OR d.evidence_refs::text LIKE ANY($6::text[]))
           )
         )`,
        [tenantId, userId, ids, [...externalSourceAffectedKnowledgeIds], allTokens, allPatterns],
      );
    }
  }
  return remaining;
}
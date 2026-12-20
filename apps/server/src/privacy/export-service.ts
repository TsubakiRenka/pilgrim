import { mkdir, writeFile, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { query, withTransaction } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import { camelRows } from '../lib/mapper.js';
import { AppError } from '../lib/errors.js';
import { enqueueJob } from '../jobs/queue.js';
import { writeAudit } from '../lib/audit.js';
import { appendEvent } from '../events/outbox.js';
import { getConfig } from '../config.js';

export const EXPORT_TYPES = [
  'profile',
  'identity',
  'memories',
  'conversations',
  'consents',
  'goals',
  'observations',
  'knowledge',
  'external_sources',
  'research',
  'feedback',
  'preferences',
  'contact_controls',
  'media',
] as const;
export type ExportType = (typeof EXPORT_TYPES)[number];

/** FIX-14/19：导出类型白名单与请求类型一一对应，不再无条件导出全部数据。 */
export function normalizeExportTypes(types: string[] | undefined): ExportType[] {
  if (!types || types.length === 0) return ['profile', 'memories', 'conversations'];
  const out: ExportType[] = [];
  for (const t of types) {
    if (!(EXPORT_TYPES as readonly string[]).includes(t)) {
      throw AppError.validation(`不支持的导出类型：${String(t).slice(0, 40)}`);
    }
    if (!out.includes(t as ExportType)) out.push(t as ExportType);
  }
  return out;
}

/** 纯函数：按请求的类型集合挑选导出分区（供单测验证只导出所请求的数据）。 */
export function selectExportSections(
  sections: Record<string, unknown>,
  types: ExportType[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const want = new Set(types);
  if (want.has('profile')) {
    out.user = sections.user ?? null;
    out.agents = sections.agents ?? [];
    out.channelIdentityBindings = sections.channelIdentityBindings ?? [];
    out.externalConversationRefs = sections.externalConversationRefs ?? [];
    out.internalStates = sections.internalStates ?? [];
    out.motivationCandidates = sections.motivationCandidates ?? [];
    out.behavior = sections.behavior ?? [];
  }
  if (want.has('identity')) out.identity = sections.identity ?? [];
  if (want.has('memories')) out.memories = sections.memories ?? [];
  if (want.has('conversations')) {
    out.conversations = sections.conversations ?? [];
    out.messages = sections.messages ?? [];
    out.messageFeedback = sections.messageFeedback ?? [];
  }
  if (want.has('consents')) out.consents = sections.consents ?? [];
  if (want.has('goals')) out.goals = sections.goals ?? [];
  if (want.has('observations')) {
    out.observations = sections.observations ?? [];
    out.worldEntries = sections.worldEntries ?? [];
    out.attentionEvaluations = sections.attentionEvaluations ?? [];
  }
  if (want.has('knowledge')) {
    out.knowledge = sections.knowledge ?? [];
    out.knowledgeEvidence = sections.knowledgeEvidence ?? [];
  }
  if (want.has('external_sources')) out.externalSources = sections.externalSources ?? [];
  if (want.has('research')) {
    out.researchQuestions = sections.researchQuestions ?? [];
    out.researchSteps = sections.researchSteps ?? [];
    out.researchCitations = sections.researchCitations ?? [];
  }
  if (want.has('feedback')) out.messageFeedback = sections.messageFeedback ?? [];
  if (want.has('preferences')) {
    out.preferenceProfiles = sections.preferenceProfiles ?? [];
    out.preferenceVersions = sections.preferenceVersions ?? [];
    out.memoryCorrections = sections.memoryCorrections ?? [];
  }
  if (want.has('contact_controls')) {
    out.contactControls = sections.contactControls ?? [];
  }
  if (want.has('media')) {
    out.mediaObjects = sections.mediaObjects ?? [];
    out.mediaClaims = sections.mediaClaims ?? [];
    out.mediaSessions = sections.mediaSessions ?? [];
    out.deviceSimulators = sections.deviceSimulators ?? [];
  }
  return out;
}

export async function requestExport(
  tenantId: string,
  userId: string,
  types: string[],
  correlationId?: string,
) {
  const cleanTypes = normalizeExportTypes(types);
  return withTransaction(async (client) => {
    const id = newId();
    await client.query(
      `INSERT INTO privacy_exports(id, tenant_id, user_id, types, status)
       VALUES ($1,$2,$3,$4,'pending')`,
      [id, tenantId, userId, cleanTypes],
    );
    await enqueueJob(client, {
      tenantId,
      jobType: 'data.export',
      idempotencyKey: `export:${id}`,
      payload: { exportId: id },
    });
    await appendEvent(client, {
      tenantId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'privacy.export_requested',
      aggregateType: 'privacy_export',
      aggregateId: id,
      aggregateVersion: 1,
      idempotencyKey: `export-requested:${id}`,
      payload: { types: cleanTypes },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'privacy.export_requested',
      targetType: 'privacy_export',
      targetId: id,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: { types: cleanTypes },
    });
    return { id, status: 'pending', types: cleanTypes };
  });
}

export async function listExports(tenantId: string, userId: string) {
  const { rows } = await query<{
    id: string;
    types: string[];
    status: string;
    bytes: number | null;
    error: string | null;
    requested_at: Date;
    completed_at: Date | null;
    expires_at: Date | null;
  }>(
    `SELECT id, types, status, bytes, error, requested_at, completed_at, expires_at
     FROM privacy_exports WHERE tenant_id=$1 AND user_id=$2
     ORDER BY requested_at DESC LIMIT 100`,
    [tenantId, userId],
  );
  const now = Date.now();
  return rows.map((r) => ({
    id: r.id,
    types: r.types,
    // 统一直出有效状态：succeeded 但已过期 → expired（FIX-14/19）。
    status:
      r.status === 'succeeded' && r.expires_at && new Date(r.expires_at).getTime() <= now
        ? 'expired'
        : r.status,
    bytes: r.bytes,
    error: r.error,
    requestedAt: r.requested_at.toISOString(),
    completedAt: r.completed_at ? r.completed_at.toISOString() : null,
    expiresAt: r.expires_at ? r.expires_at.toISOString() : null,
  }));
}

async function collectData(tenantId: string, userId: string, types: ExportType[]) {
  const want = new Set(types);
  const sections: Record<string, unknown> = {};

  const tasks: Promise<void>[] = [];
  if (want.has('profile')) {
    tasks.push(
      Promise.all([
        query(`SELECT id, username, role, created_at FROM users WHERE id=$1 AND tenant_id=$2`, [
          userId,
          tenantId,
        ]),
        query(`SELECT id, name, created_at FROM agents WHERE tenant_id=$1`, [tenantId]),
      ]).then(([user, agents]) => {
        sections.user = user.rows[0] ?? null;
        sections.agents = agents.rows;
      }),
    );
    tasks.push(
      Promise.all([
        query(
          `SELECT plugin_instance_id, external_user_id, created_at FROM channel_identity_bindings
           WHERE tenant_id=$1 AND user_id=$2 ORDER BY created_at`,
          [tenantId, userId],
        ),
        query(
          `SELECT plugin_instance_id, external_conversation_id, conversation_id, last_seen_at, created_at
           FROM external_conversation_refs WHERE tenant_id=$1 AND user_id=$2 ORDER BY created_at`,
          [tenantId, userId],
        ),
      ]).then(([bindings, refs]) => {
        sections.channelIdentityBindings = bindings.rows;
        sections.externalConversationRefs = refs.rows;
      }),
    );
    tasks.push(
      query(
        `SELECT id, tenant_id, agent_id, user_id, visibility_scope, group_id, current_focus_ref,
                open_question_refs, recent_experience_refs, activity_level, cognitive_load,
                expressive_mood, next_review_at, version, last_event_id, created_at, updated_at
         FROM internal_states
         WHERE tenant_id=$1 AND user_id=$2
         ORDER BY visibility_scope, group_id NULLS FIRST, id`,
        [tenantId, userId],
      ).then((r) => {
        sections.internalStates = r.rows;
      }),
    );
    tasks.push(
      query(
        `SELECT id, tenant_id, agent_id, user_id, visibility_scope, group_id, motivation,
                initiated_by, question, evidence_refs, evidence_version, stop_condition, state,
                priority, goal_id, trigger_event_id, trigger_event_type, next_review_at,
                review_deadline, reason_code, version, created_at, updated_at
         FROM motivation_candidates
         WHERE tenant_id=$1 AND user_id=$2
         ORDER BY created_at ASC, id`,
        [tenantId, userId],
      ).then((r) => {
        sections.motivationCandidates = r.rows;
      }),
    );
    tasks.push(
      Promise.all([
        query(
          `SELECT id, agent_id, purpose, trigger_kind, trigger_type, trigger_ref,
                  subject_type, subject_id, goal_id, dedupe_key, event_depth, state,
                  reason_code, next_review_at, expires_at, version, created_at, updated_at
           FROM behavior_candidates
           WHERE tenant_id=$1 AND user_id=$2 AND visibility_scope='private'
           ORDER BY created_at ASC, id`,
          [tenantId, userId],
        ),
        query(
          `SELECT d.id, d.candidate_id, d.decision_key, d.candidate_version, d.outcome,
                  d.reason_code, d.policy_version, d.evidence_refs, d.constraint_snapshot,
                  d.budget_bucket, d.budget_units, d.next_review_at, d.expires_at, d.decided_at
           FROM behavior_decisions d
           JOIN behavior_candidates c ON c.id=d.candidate_id AND c.tenant_id=d.tenant_id
           WHERE d.tenant_id=$1 AND c.user_id=$2 AND c.visibility_scope='private'
           ORDER BY d.decided_at ASC, d.id`,
          [tenantId, userId],
        ),
        query(
          `SELECT r.id, r.candidate_id, r.decision_id, r.bucket, r.units, r.state,
                  r.expires_at, r.created_at, r.updated_at
           FROM behavior_reservations r
           JOIN behavior_candidates c ON c.id=r.candidate_id AND c.tenant_id=r.tenant_id
           WHERE r.tenant_id=$1 AND c.user_id=$2 AND c.visibility_scope='private'
           ORDER BY r.created_at ASC, r.id`,
          [tenantId, userId],
        ),
        query(
          `SELECT e.id, e.candidate_id, e.decision_id, e.executor, e.state, e.reason_code,
                  e.action_request_id, e.message_id, e.proposal_id, e.result_ref,
                  e.created_at, e.updated_at
           FROM behavior_executions e
           JOIN behavior_candidates c ON c.id=e.candidate_id AND c.tenant_id=e.tenant_id
           WHERE e.tenant_id=$1 AND c.user_id=$2 AND c.visibility_scope='private'
           ORDER BY e.created_at ASC, e.id`,
          [tenantId, userId],
        ),
      ]).then(([candidates, decisions, reservations, executions]) => {
        sections.behavior = [
          ...candidates.rows.map((r) => ({ recordType: 'candidate', ...r })),
          ...decisions.rows.map((r) => ({ recordType: 'decision', ...r })),
          ...reservations.rows.map((r) => ({ recordType: 'reservation', ...r })),
          ...executions.rows.map((r) => ({ recordType: 'execution', ...r })),
        ];
      }),
    );
  }
  if (want.has('identity')) {
    tasks.push(
      query(
        `SELECT version, display_name, background, core_values, personality_traits,
                self_concept, invariants, created_at
         FROM identity_snapshots WHERE tenant_id=$1 AND deleted_at IS NULL ORDER BY version`,
        [tenantId],
      ).then((r) => {
        sections.identity = r.rows;
      }),
    );
  }
  if (want.has('memories')) {
    tasks.push(
      query(
        `SELECT memory_type, status, content, provenance_type, confidence, importance, created_at
         FROM memory_records
         WHERE tenant_id=$1 AND user_id=$2 AND deleted_at IS NULL AND status <> 'tombstoned'`,
        [tenantId, userId],
      ).then((r) => {
        sections.memories = r.rows;
      }),
    );
  }
  if (want.has('conversations')) {
    tasks.push(
      Promise.all([
        query(
          `SELECT id, title, created_at, updated_at FROM conversations
           WHERE tenant_id=$1 AND user_id=$2 AND deleted_at IS NULL`,
          [tenantId, userId],
        ),
        query(
          // FIX-14：导出的消息必须过滤软删消息与已删会话。
          `SELECT m.conversation_id, m.role, m.content, m.created_at
           FROM messages m JOIN conversations c ON c.id=m.conversation_id
           WHERE m.tenant_id=$1 AND c.user_id=$2
             AND m.deleted_at IS NULL AND c.deleted_at IS NULL
             AND m.visibility_scope='private' AND (m.owner_user_id=$2 OR m.owner_user_id IS NULL)
           ORDER BY m.created_at`,
          [tenantId, userId],
        ),
      ]).then(([convs, msgs]) => {
        sections.conversations = convs.rows;
        sections.messages = msgs.rows;
      }),
    );
  }
  if (want.has('conversations') || want.has('feedback')) {
    tasks.push(
      query(
        `SELECT id, agent_id, conversation_id, message_id, signal, note_redacted, confidence, status, applied_refs,
                category, scope_kind, scope_key, explicit_request, target_kind, proposal_id,
                target_memory_id, client_request_id, created_at, applied_at
         FROM message_feedback WHERE tenant_id=$1 AND user_id=$2 ORDER BY created_at`,
        [tenantId, userId],
      ).then((r) => {
        sections.messageFeedback = r.rows;
      }),
    );
  }
  if (want.has('preferences')) {
    tasks.push(
      Promise.all([
        query(
          `SELECT id, agent_id, profile_key, category, state, current_version_no, created_at, updated_at
           FROM preference_profiles
           WHERE tenant_id=$1 AND user_id=$2 ORDER BY created_at, id`,
          [tenantId, userId],
        ),
        query(
          `SELECT id, agent_id, profile_id, version_no, statement, normalized_claims, category,
                  scope_kind, scope_key, explicit_request, source_kind, source_feedback_id,
                  source_proposal_id, confidence, status, created_at, superseded_at
           FROM preference_versions
           WHERE tenant_id=$1 AND user_id=$2 ORDER BY created_at, id`,
          [tenantId, userId],
        ),
        query(
          `SELECT id, agent_id, memory_id, proposal_id, feedback_id, old_content, new_content,
                  old_normalized_claims, new_normalized_claims, memory_version_before,
                  memory_version_after, status, created_at, rolled_back_at
           FROM memory_corrections
           WHERE tenant_id=$1 AND user_id=$2 ORDER BY created_at, id`,
          [tenantId, userId],
        ),
      ]).then(([profiles, versions, corrections]) => {
        sections.preferenceProfiles = profiles.rows;
        sections.preferenceVersions = versions.rows;
        sections.memoryCorrections = corrections.rows;
      }),
    );
  }
  if (want.has('contact_controls')) {
    tasks.push(
      query(
        `SELECT id, agent_id, kind, topic_key, source_message_id, state, created_at, updated_at, resumed_at
         FROM contact_controls
         WHERE tenant_id=$1 AND user_id=$2 ORDER BY created_at, id`,
        [tenantId, userId],
      ).then((r) => {
        sections.contactControls = r.rows;
      }),
    );
  }
  if (want.has('media')) {
    tasks.push(
      Promise.all([
        query(
          `SELECT id AS "mediaId", kind, mime, size_bytes, sha256, retention_class, consent_ref,
                  source_channel, capture_source, capture_purpose, conversation_id, created_at, deleted_at,
                  (deleted_at IS NULL AND COALESCE((metadata->>'purgeStatus'),'') <> 'purged') AS readable
           FROM media_objects WHERE tenant_id=$1 AND user_id=$2 ORDER BY created_at, id`,
          [tenantId, userId],
        ),
        query(
          `SELECT id, media_id AS "mediaId", observation_id AS "observationId", text, created_at
           FROM media_claims WHERE tenant_id=$1 AND user_id=$2 ORDER BY created_at, id`,
          [tenantId, userId],
        ),
        query(
          `SELECT id, conversation_id AS "conversationId", mode, state, epoch, started_at, ended_at, expires_at, end_reason
           FROM media_sessions WHERE tenant_id=$1 AND user_id=$2 ORDER BY started_at, id`,
          [tenantId, userId],
        ),
        query(
          `SELECT id, device_type AS "deviceType", name, capabilities, state, version, created_at, updated_at
           FROM device_simulators WHERE tenant_id=$1 AND user_id=$2 ORDER BY created_at, id`,
          [tenantId, userId],
        ),
      ]).then(([mediaRows, claimRows, sessionRows, simRows]) => {
        sections.mediaObjects = mediaRows.rows;
        sections.mediaClaims = claimRows.rows;
        sections.mediaSessions = sessionRows.rows;
        sections.deviceSimulators = simRows.rows;
      }),
    );
  }
  if (want.has('consents')) {
    tasks.push(
      query(
        `SELECT scopes, purpose, processing_location, provider_id, retention_class, granted_at,
                expires_at, revoked_at
         FROM consent_grants WHERE tenant_id=$1 AND user_id=$2`,
        [tenantId, userId],
      ).then((r) => {
        sections.consents = r.rows;
      }),
    );
  }
  if (want.has('goals')) {
    tasks.push(
      query(
        `SELECT title, description, state, origin, priority, created_at
         FROM goals WHERE tenant_id=$1 AND user_id=$2 AND deleted_at IS NULL`,
        [tenantId, userId],
      ).then((r) => {
        sections.goals = r.rows;
      }),
    );
  }
  if (want.has('observations')) {
    tasks.push(
      Promise.all([
        query(
          `SELECT modality, observation_type, content, provenance_type, observed_at
           FROM observations WHERE tenant_id=$1 AND user_id=$2 AND deleted_at IS NULL`,
          [tenantId, userId],
        ),
        query(
          `SELECT id, agent_id, statement, confidence, source_refs, status, created_at
           FROM world_entries WHERE tenant_id=$1 AND user_id=$2 ORDER BY created_at`,
          [tenantId, userId],
        ),
        query(
          `SELECT id, agent_id, event_type, decision, reason, proposal_ids, payload_summary, created_at
           FROM attention_evaluations WHERE tenant_id=$1 AND user_id=$2 ORDER BY created_at`,
          [tenantId, userId],
        ),
      ]).then(([obs, world, attention]) => {
        sections.observations = obs.rows;
        sections.worldEntries = world.rows;
        sections.attentionEvaluations = attention.rows;
      }),
    );
  }
  if (want.has('knowledge')) {
    tasks.push(
      query(
        `SELECT id, agent_id, knowledge_type, subject, predicate, object, statement, summary,
                conditions, limitations, domain_tags, epistemic_status, confidence, evidence_refs,
                relation_refs, visibility_scope, provenance_source, provenance_processing,
                dedupe_key, last_validated_at, validation_rule_version, version, created_at, updated_at
         FROM knowledge_items
         WHERE tenant_id=$1 AND (user_id=$2 OR owner_user_id=$2) AND deleted_at IS NULL`,
        [tenantId, userId],
      ).then((r) => {
        sections.knowledge = r.rows;
      }),
    );
    tasks.push(
      query(
        `SELECT e.id, e.knowledge_item_id, e.external_source_id, e.evidence_role,
                CASE WHEN s.deleted_at IS NULL AND s.source_status <> 'deleted' THEN e.excerpt_ref ELSE NULL END AS excerpt_ref,
                e.excerpt_hash, e.locator, e.independence_group, e.source_reliability, e.extracted_at
         FROM knowledge_evidence e
         JOIN knowledge_items k ON k.id=e.knowledge_item_id
         JOIN external_sources s ON s.id=e.external_source_id
         WHERE e.tenant_id=$1 AND (k.user_id=$2 OR k.owner_user_id=$2)
           AND k.deleted_at IS NULL AND s.deleted_at IS NULL AND s.source_status <> 'deleted'`,
        [tenantId, userId],
      ).then((r) => {
        sections.knowledgeEvidence = r.rows;
      }),
    );
  }
  if (want.has('external_sources')) {
    tasks.push(
      query(
        `SELECT id, agent_id, source_type, canonical_url, title, author_public_ref, published_at,
                fetched_at, content_hash, permitted_excerpt, summary, visibility_scope,
                retention_class, source_status, provenance_source, provenance_processing, created_at, updated_at
         FROM external_sources
         WHERE tenant_id=$1 AND owner_user_id=$2 AND deleted_at IS NULL AND source_status <> 'deleted'`,
        [tenantId, userId],
      ).then((r) => {
        sections.externalSources = r.rows;
      }),
    );
  }
  if (want.has('research')) {
    tasks.push(
      Promise.all([
        query(
          `SELECT id, agent_id, conversation_id, question, stop_condition, state, reason_code,
                  conclusion, missing_evidence, remaining_questions, max_rounds, rounds_used,
                  max_model_calls, model_calls_used, deadline_at, answered_at, version, created_at, updated_at
             FROM research_questions
            WHERE tenant_id=$1 AND user_id=$2
            ORDER BY created_at`,
          [tenantId, userId],
        ),
        query(
          `SELECT st.question_id, count(*)::int AS step_count, max(st.created_at) AS last_step_at
             FROM research_steps st
             JOIN research_questions q ON q.id=st.question_id AND q.tenant_id=st.tenant_id
            WHERE st.tenant_id=$1 AND q.user_id=$2
            GROUP BY st.question_id
            ORDER BY st.question_id`,
          [tenantId, userId],
        ),
        query(
          `SELECT 'question_citation' AS record_type, qe.question_id, qe.citation_index,
                  qe.role, qe.knowledge_status, qe.knowledge_item_id, qe.knowledge_evidence_id,
                  qe.external_source_id, qe.created_at
             FROM research_question_evidence qe
             JOIN research_questions q ON q.id=qe.question_id AND q.tenant_id=qe.tenant_id
            WHERE qe.tenant_id=$1 AND q.user_id=$2 AND q.state NOT IN ('stale','expired','cancelled')
           UNION ALL
           SELECT 'message_citation' AS record_type, mc.question_id, mc.citation_index,
                  mc.evidence_role AS role, mc.knowledge_status, mc.knowledge_item_id,
                  mc.knowledge_evidence_id, mc.external_source_id, mc.created_at
             FROM message_citations mc
             JOIN messages m ON m.id=mc.message_id AND m.tenant_id=mc.tenant_id
             JOIN conversations c ON c.id=m.conversation_id AND c.tenant_id=m.tenant_id
            WHERE mc.tenant_id=$1 AND mc.user_id=$2 AND mc.invalidated_at IS NULL
              AND m.deleted_at IS NULL AND c.deleted_at IS NULL AND c.user_id=$2`,
          [tenantId, userId],
        ),
      ]).then(([questions, steps, citations]) => {
        sections.researchQuestions = questions.rows;
        sections.researchSteps = steps.rows;
        sections.researchCitations = citations.rows;
      }),
    );
  }
  await Promise.all(tasks);
  return {
    exportedAt: new Date().toISOString(),
    types,
    ...selectExportSections(sections, types),
  };
}

/** Worker 执行：按请求类型生成 JSON 导出文件并更新状态。幂等。 */
export async function runExport(exportId: string): Promise<void> {
  const { rows } = await query<{
    id: string;
    tenant_id: string;
    user_id: string;
    types: string[];
    status: string;
  }>(`SELECT id, tenant_id, user_id, types, status FROM privacy_exports WHERE id=$1`, [exportId]);
  const row = rows[0];
  if (!row || row.status === 'succeeded' || row.status === 'expired') return;

  try {
    await query(`UPDATE privacy_exports SET status='running' WHERE id=$1`, [exportId]);
    const types = normalizeExportTypes(row.types);
    const data = await collectData(row.tenant_id, row.user_id, types);
    const dir = path.join(getConfig().DATA_DIR, 'exports');
    await mkdir(dir, { recursive: true });
    const fileName = `${exportId}.json`;
    const filePath = path.join(dir, fileName);
    const json = JSON.stringify(data, null, 2);
    await writeFile(filePath, json, 'utf8');
    const size = (await stat(filePath)).size;

    await query(
      `UPDATE privacy_exports
       SET status='succeeded', file_ref=$2, bytes=$3, error=NULL, completed_at=now(),
           expires_at=now() + interval '7 days'
       WHERE id=$1`,
      [exportId, fileName, size],
    );
  } catch (err) {
    await query(
      `UPDATE privacy_exports SET status='failed', error=$2, completed_at=now() WHERE id=$1`,
      [exportId, err instanceof Error ? err.message.slice(0, 500) : '导出失败'],
    );
    throw err;
  }
}

/** 鉴权后返回导出文件路径（仅允许本人、成功状态、未过期；过期即标 expired 并拒绝）。 */
export async function getExportFile(
  tenantId: string,
  userId: string,
  exportId: string,
): Promise<{ filePath: string; fileName: string }> {
  const { rows } = await query<{
    file_ref: string | null;
    status: string;
    expires_at: Date | null;
  }>(
    `SELECT file_ref, status, expires_at FROM privacy_exports
     WHERE id=$1 AND tenant_id=$2 AND user_id=$3`,
    [exportId, tenantId, userId],
  );
  const row = rows[0];
  if (!row) throw AppError.notFound('导出不存在');
  if (row.status === 'expired' || (row.expires_at && new Date(row.expires_at).getTime() <= Date.now())) {
    await query(`UPDATE privacy_exports SET status='expired' WHERE id=$1 AND status <> 'expired'`, [
      exportId,
    ]);
    throw new AppError('EXPIRED', '导出文件已过期，请重新申请导出');
  }
  if (row.status !== 'succeeded' || !row.file_ref) {
    throw AppError.validation('导出尚未完成或已失败');
  }
  // file_ref 由服务端生成（uuid.json），仍做 basename 防穿越。
  const safeName = path.basename(row.file_ref);
  const filePath = path.join(getConfig().DATA_DIR, 'exports', safeName);
  try {
    await stat(filePath);
  } catch {
    throw new AppError('EXPIRED', '导出文件已不存在，请重新申请导出');
  }
  return { filePath, fileName: `pilgrim-export-${exportId}.json` };
}

/** FIX-22：清理过期导出：标记 expired、删除物理文件、写审计与事件。返回清理数量。 */
export async function cleanupExpiredExports(tenantId?: string): Promise<number> {
  const params: unknown[] = [];
  let where = `status IN ('succeeded','failed') AND expires_at IS NOT NULL AND expires_at <= now()`;
  if (tenantId) {
    params.push(tenantId);
    where += ` AND tenant_id=$1`;
  }
  const { rows } = await query<{ id: string; tenant_id: string; file_ref: string | null }>(
    `SELECT id, tenant_id, file_ref FROM privacy_exports WHERE ${where} LIMIT 500`,
    params,
  );
  if (rows.length === 0) return 0;
  const dir = path.join(getConfig().DATA_DIR, 'exports');
  for (const r of rows) {
    if (r.file_ref) {
      await unlink(path.join(dir, path.basename(r.file_ref))).catch(() => undefined);
    }
  }
  const ids = rows.map((r) => r.id);
  await withTransaction(async (client) => {
    await client.query(
      `UPDATE privacy_exports SET status='expired' WHERE id = ANY($1::uuid[]) AND status <> 'expired'`,
      [ids],
    );
    await writeAudit(client, {
      tenantId: rows[0]!.tenant_id,
      actorType: 'system',
      actorId: 'worker',
      action: 'privacy.export_cleanup',
      targetType: 'privacy_export',
      targetId: null,
      outcome: 'success',
      metadata: { count: ids.length },
    });
    await appendEvent(client, {
      tenantId: rows[0]!.tenant_id,
      eventType: 'privacy.export_cleaned',
      aggregateType: 'privacy_export',
      aggregateId: rows[0]!.id,
      aggregateVersion: 1,
      idempotencyKey: `export-cleanup:${ids[0]}:${ids.length}`,
      payload: { count: ids.length },
    });
  });
  return ids.length;
}
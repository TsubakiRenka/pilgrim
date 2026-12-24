import type pg from 'pg';
import { query, withTransaction } from '../db/pool.js';
import { isUuid, newId } from '../lib/ids.js';
import { camelRows, camelRow } from '../lib/mapper.js';
import { AppError } from '../lib/errors.js';
import { appendEvent } from '../events/outbox.js';
import { writeAudit } from '../lib/audit.js';
import {
  dedupeKeyOf,
  detectConflict,
  transitionMemory,
  tombstoneMemoryInTx,
} from './memory-service.js';
import {
  transitionGoalInTx,
  transitionRelationshipInTx,
  transitionInterest,
  createInterest,
} from './goal-relationship-service.js';
import { applyPreferenceProposalInTx } from './preference-service.js';
import { applyMemoryCorrectionInTx } from './memory-correction-service.js';

const PROPOSAL_COLUMNS = `id, tenant_id, agent_id, user_id, target_type, operation,
  proposed_patch, evidence_refs, confidence, rationale, state, expected_target_version,
  policy_decision_id, result_ref, created_at, reviewed_at, applied_at, updated_at`;

type TxClient = pg.PoolClient;

/**
 * A1：数据库行在事务内部保持明确的 snake_case 类型；
 * 仅在响应边界通过 camelRow 转成 API 字段，避免事务逻辑混用两种命名。
 */
export interface ProposalRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  user_id: string | null;
  target_type: string;
  operation: string;
  proposed_patch: Record<string, unknown>;
  evidence_refs: string[];
  confidence: number;
  rationale: string;
  state: string;
  expected_target_version: number | null;
  policy_decision_id: string | null;
  result_ref: string | null;
  created_at: Date | string;
  reviewed_at: Date | string | null;
  applied_at: Date | string | null;
  updated_at: Date | string;
}

export async function listProposals(
  tenantId: string,
  agentId: string,
  userId: string,
  filter: { state?: string; targetType?: string } = {},
) {
  const params: unknown[] = [tenantId, agentId, userId];
  const cond: string[] = ['tenant_id=$1', 'agent_id=$2', 'user_id=$3'];
  if (filter.state) {
    params.push(filter.state);
    cond.push(`state=$${params.length}`);
  }
  if (filter.targetType) {
    params.push(filter.targetType);
    cond.push(`target_type=$${params.length}`);
  }
  const { rows } = await query(
    `SELECT ${PROPOSAL_COLUMNS} FROM reflection_proposals
     WHERE ${cond.join(' AND ')}
     ORDER BY created_at DESC LIMIT 200`,
    params,
  );
  return camelRows(rows);
}

export interface CreateProposalInput {
  targetType: string;
  operation: string;
  proposedPatch: Record<string, unknown>;
  evidenceRefs?: string[];
  confidence?: number;
  rationale?: string;
  expectedTargetVersion?: number | null;
  /** M5.6：幂等键（同一键返回既有提案，不重复落库/发事件）。 */
  idempotencyKey?: string;
  /** M5.6：审计主体覆盖（默认 user）。反思任务使用 agent_runtime。 */
  actorType?: 'user' | 'agent_runtime' | 'system' | 'worker';
  actorId?: string;
}

/** 在调用方事务内创建提案（用于与业务写入/注意力评估同事务，失败一起回滚可重试）。 */
export async function createProposalInTx(
  client: TxClient,
  tenantId: string,
  agentId: string,
  userId: string,
  input: CreateProposalInput,
  correlationId?: string,
) {
  if (input.idempotencyKey) {
    // 同一幂等键串行化，避免并发双写提案后事件键冲突留下孤儿行。
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `${tenantId}:${input.idempotencyKey}`,
    ]);
    const prior = await client.query<{ aggregate_id: string }>(
      `SELECT aggregate_id FROM events
       WHERE tenant_id=$1 AND idempotency_key=$2 LIMIT 1`,
      [tenantId, input.idempotencyKey],
    );
    if (prior.rows[0]) {
      const existing = await client.query(
        `SELECT ${PROPOSAL_COLUMNS} FROM reflection_proposals
         WHERE id=$1 AND tenant_id=$2 LIMIT 1`,
        [prior.rows[0].aggregate_id, tenantId],
      );
      if (existing.rows[0]) return camelRow(existing.rows[0] as Record<string, unknown>);
    }
  }
  const id = newId();
  const { rows } = await client.query(
    `INSERT INTO reflection_proposals(
       id, tenant_id, agent_id, user_id, target_type, operation, proposed_patch,
       evidence_refs, confidence, rationale, state, expected_target_version
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'proposed',$11)
     RETURNING ${PROPOSAL_COLUMNS}`,
    [
      id,
      tenantId,
      agentId,
      userId,
      input.targetType,
      input.operation,
      JSON.stringify(input.proposedPatch ?? {}),
      JSON.stringify(input.evidenceRefs ?? []),
      input.confidence ?? 0.5,
      input.rationale ?? '',
      input.expectedTargetVersion ?? null,
    ],
  );
  await appendEvent(client, {
    tenantId,
    agentId,
    userId,
    correlationId: correlationId ?? null,
    eventType: 'reflection.proposed',
    aggregateType: 'reflection_proposal',
    aggregateId: id,
    aggregateVersion: 1,
    idempotencyKey: input.idempotencyKey ?? `proposal-created:${id}`,
    payload: { targetType: input.targetType, operation: input.operation },
  });
  await writeAudit(client, {
    tenantId,
    actorType: input.actorType ?? 'user',
    actorId: input.actorId ?? userId,
    action: 'proposal.create',
    targetType: 'reflection_proposal',
    targetId: id,
    outcome: 'success',
    correlationId: correlationId ?? null,
    metadata: { targetType: input.targetType, operation: input.operation },
  });
  return camelRow(rows[0] as Record<string, unknown>);
}

export async function createProposal(
  tenantId: string,
  agentId: string,
  userId: string,
  input: CreateProposalInput,
  correlationId?: string,
) {
  return withTransaction((client) => createProposalInTx(client, tenantId, agentId, userId, input, correlationId));
}

/**
 * 记忆候选写入（FIX-13）：
 * - 同一用户/Agent 内归一化内容完全相同的候选去重（不重复入库）；
 * - 与既有 active/validated 记忆判定为矛盾时：新候选与旧记忆均标记 conflicted 并保留各自来源，
 *   写 memory.conflict_detected 事件，不自动覆盖任何一方。
 */
export async function createMemoryCandidate(
  client: TxClient,
  input: {
    tenantId: string;
    agentId: string;
    userId: string;
    content: string;
    memoryType: string;
    evidenceRefs?: string[];
    provenanceType?: string;
    /** M5.6：来源引用（如反馈闭环写入 actionId），用于按来源幂等检索。 */
    sourceRefs?: string[];
    /** 候选置信度（0..1，默认 0.5）；反馈闭环传入 0.35。 */
    confidence?: number;
    /** A5：派生记忆继承原始消息的可见范围（默认 private）。 */
    visibilityScope?: 'private' | 'group' | 'public';
    groupId?: string | null;
  },
): Promise<{ id: string; conflicted: boolean } | null> {
  const dedupeKey = dedupeKeyOf(input.content);
  // B2：并发提取同一去重键时串行化（配合 0010 的 memory_dedupe_uq 唯一索引兜底）。
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
    `memory-card:${input.tenantId}:${input.agentId}:${input.userId}:${dedupeKey}`,
  ]);
  const existing = await client.query<{
    id: string;
    content: string;
    status: string;
    version: number;
  }>(
    `SELECT id, content, status, version FROM memory_records
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND dedupe_key=$4
       AND deleted_at IS NULL
       AND status IN ('candidate','validated','active','conflicted')
     LIMIT 1`,
    [input.tenantId, input.agentId, input.userId, dedupeKey],
  );
  if (existing.rows[0]) return null;

  const actives = await client.query<{ id: string; content: string; status: string; version: number }>(
    `SELECT id, content, status, version FROM memory_records
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
       AND deleted_at IS NULL AND status IN ('active','validated')
     ORDER BY updated_at DESC LIMIT 200`,
    [input.tenantId, input.agentId, input.userId],
  );
  const conflicting = actives.rows.filter(
    (r) => detectConflict(input.content, r.content) === 'contradicts',
  );

  const id = newId();
  const status = conflicting.length > 0 ? 'conflicted' : 'candidate';
  const confidence =
    typeof input.confidence === 'number' && Number.isFinite(input.confidence)
      ? Math.min(1, Math.max(0, input.confidence))
      : 0.5;
  const visScope = input.visibilityScope ?? 'private';
  await client.query(
    `INSERT INTO memory_records(
       id, tenant_id, agent_id, user_id, owner_user_id, memory_type, status, content,
       provenance_type, source_refs, evidence_refs, confidence, importance, dedupe_key,
       visibility_scope, group_id
     ) VALUES ($1,$2,$3,$4,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
    [
      id,
      input.tenantId,
      input.agentId,
      input.userId,
      input.memoryType,
      status,
      input.content,
      input.provenanceType ?? 'agent_inference',
      JSON.stringify(input.sourceRefs ?? []),
      JSON.stringify(input.evidenceRefs ?? []),
      confidence,
      0.5,
      dedupeKey,
      visScope,
      visScope === 'group' ? (input.groupId ?? null) : null,
    ],
  );

  if (conflicting.length > 0) {
    for (const old of conflicting) {
      if (old.status !== 'conflicted') {
        await client.query(
          `UPDATE memory_records SET status='conflicted', version=version+1, updated_at=now()
           WHERE id=$1 AND tenant_id=$2 AND status IN ('active','validated')`,
          [old.id, input.tenantId],
        );
      }
      await appendEvent(client, {
        tenantId: input.tenantId,
        agentId: input.agentId,
        userId: input.userId,
        eventType: 'memory.conflict_detected',
        aggregateType: 'memory',
        aggregateId: id,
        aggregateVersion: 1,
        payload: { newMemoryId: id, existingMemoryId: old.id },
      });
    }
    await appendEvent(client, {
      tenantId: input.tenantId,
      agentId: input.agentId,
      userId: input.userId,
      eventType: 'memory.candidate_created',
      aggregateType: 'memory',
      aggregateId: id,
      aggregateVersion: 1,
      payload: { status },
    });
    return { id, conflicted: true };
  }

  await appendEvent(client, {
    tenantId: input.tenantId,
    agentId: input.agentId,
    userId: input.userId,
    eventType: 'memory.candidate_created',
    aggregateType: 'memory',
    aggregateId: id,
    aggregateVersion: 1,
    payload: { status },
  });
  return { id, conflicted: false };
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}
function strArray(v: unknown): string[] | undefined {
  return Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : undefined;
}

async function applyIdentity(
  client: TxClient,
  tenantId: string,
  agentId: string,
  userId: string,
  proposal: ProposalRow,
  correlationId?: string,
): Promise<string> {
  const operation = String(proposal.operation);
  if (!['add', 'modify'].includes(operation)) {
    throw AppError.validation(`身份提案不支持操作 ${operation}`);
  }
  // 并发 APPLY 串行化，避免两个提案基于同一旧版本生成相同 version 撞唯一键。
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`identity:${agentId}`]);
  const cur = await client.query<{
    version: number;
    display_name: string;
    background: string;
    core_values: unknown;
    personality_traits: unknown;
    self_concept: unknown;
    invariants: unknown;
    tagline: string;
    avatar_url: string | null;
    speaking_style: unknown;
    scene_tones: unknown;
    boundaries: unknown;
  }>(
    `SELECT version, display_name, background, core_values, personality_traits,
            self_concept, invariants, tagline, avatar_url, speaking_style, scene_tones, boundaries
     FROM identity_snapshots
     WHERE tenant_id=$1 AND agent_id=$2 AND deleted_at IS NULL
     ORDER BY version DESC LIMIT 1 FOR UPDATE`,
    [tenantId, agentId],
  );
  const current = cur.rows[0];
  if (!current) throw AppError.notFound('身份快照不存在');
  const expected = proposal.expected_target_version;
  if (expected !== null && expected !== undefined && Number(expected) !== current.version) {
    throw AppError.conflict('VERSION_CONFLICT', '身份快照版本已变化，提案已失效', {
      currentVersion: current.version,
    });
  }

  const patch = (proposal.proposed_patch ?? {}) as Record<string, unknown>;
  // 只合并 patch 中实际提供的字段；未提供字段保持旧值（不使用默认值覆盖）。
  const displayName = str(patch.displayName) ?? current.display_name;
  const background = typeof patch.background === 'string' ? patch.background : current.background;
  const coreValues = strArray(patch.coreValues) ?? (current.core_values as string[]);
  const personalityTraits = strArray(patch.personalityTraits) ?? (current.personality_traits as string[]);
  const selfConcept = strArray(patch.selfConcept) ?? (current.self_concept as string[]);
  // FIX-10：不变量永不被告警提案覆盖（保持旧值）。
  const invariants = current.invariants as string[];
  if (!displayName || displayName.trim().length === 0) {
    throw AppError.validation('身份显示名不能为空');
  }

  const newVersion = current.version + 1;
  const newId_ = newId();
  const inserted = await client.query(
    `INSERT INTO identity_snapshots(
       id, tenant_id, agent_id, version, display_name, background, core_values,
       personality_traits, self_concept, invariants, source_proposal_id,
       tagline, avatar_url, speaking_style, scene_tones, boundaries
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15::jsonb,$16::jsonb)
     RETURNING id`,
    [
      newId_,
      tenantId,
      agentId,
      newVersion,
      displayName,
      background,
      JSON.stringify(coreValues),
      JSON.stringify(personalityTraits),
      JSON.stringify(selfConcept),
      JSON.stringify(invariants),
      String(proposal.id),
      current.tagline ?? '',
      current.avatar_url ?? null,
      JSON.stringify(current.speaking_style ?? {}),
      JSON.stringify(current.scene_tones ?? {}),
      JSON.stringify(current.boundaries ?? []),
    ],
  );
  if (displayName !== current.display_name) {
    await client.query(
      `UPDATE agents SET name=$3 WHERE id=$1 AND tenant_id=$2 AND archived_at IS NULL AND deleted_at IS NULL`,
      [agentId, tenantId, displayName],
    );
  }
  await appendEvent(client, {
    tenantId,
    agentId,
    userId,
    correlationId: correlationId ?? null,
    eventType: 'identity.updated',
    aggregateType: 'identity_snapshot',
    aggregateId: newId_,
    aggregateVersion: newVersion,
    idempotencyKey: `identity-updated:${newVersion}:${agentId}`,
    payload: { version: newVersion, displayName, sourceProposalId: proposal.id },
  });
  return String(inserted.rows[0]!.id);
}

async function applyMemory(
  client: TxClient,
  tenantId: string,
  agentId: string,
  userId: string,
  proposal: ProposalRow,
  correlationId?: string,
): Promise<string> {
  const operation = String(proposal.operation);
  const patch = (proposal.proposed_patch ?? {}) as Record<string, unknown>;
  if (operation === 'modify' && patch.correction === true) {
    return applyMemoryCorrectionInTx(client, tenantId, agentId, userId, proposal, correlationId);
  }
  const expected = proposal.expected_target_version as number | null | undefined;
  const evidenceRefs = [
    ...(Array.isArray(proposal.evidence_refs) ? (proposal.evidence_refs as string[]) : []),
    String(proposal.id),
  ];

  if (operation === 'add') {
    const content = str(patch.content);
    const memoryType = str(patch.memoryType) ?? 'semantic';
    if (!content) throw AppError.validation('记忆提案缺少 content');
    const id = newId();
    await client.query(
      `INSERT INTO memory_records(
         id, tenant_id, agent_id, user_id, memory_type, status, content,
         provenance_type, evidence_refs, confidence, importance, dedupe_key
       ) VALUES ($1,$2,$3,$4,$5,'active',$6,'agent_inference',$7,$8,$9,$10)`,
      [
        id,
        tenantId,
        agentId,
        userId,
        memoryType,
        content,
        JSON.stringify(evidenceRefs),
        Number(proposal.confidence ?? 0.5),
        Number(patch.importance ?? 0.5),
        dedupeKeyOf(content),
      ],
    );
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'memory.validated',
      aggregateType: 'memory',
      aggregateId: id,
      aggregateVersion: 1,
      payload: { proposalId: proposal.id, operation: 'add' },
    });
    return id;
  }

  const memoryId = str(patch.memoryId) ?? str(proposal.result_ref);
  if (!memoryId) throw AppError.validation('记忆提案缺少 memoryId');
  const cur = await client.query<{ id: string; status: string; version: number; content: string }>(
    `SELECT id, status, version, content FROM memory_records
     WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4
       AND deleted_at IS NULL AND status <> 'tombstoned'
     FOR UPDATE`,
    [memoryId, tenantId, agentId, userId],
  );
  const memory = cur.rows[0];
  if (!memory) throw AppError.notFound('目标记忆不存在或不属于当前用户');
  if (expected !== null && expected !== undefined && Number(expected) !== memory.version) {
    throw AppError.conflict('VERSION_CONFLICT', '目标记忆版本已变化，提案已失效', {
      currentVersion: memory.version,
    });
  }

  if (operation === 'retract') {
    await transitionMemory(tenantId, agentId, userId, memoryId, 'retract', memory.version, correlationId, client);
    return memoryId;
  }
  if (operation === 'modify') {
    const content = str(patch.content);
    if (!content) throw AppError.validation('记忆修改缺少 content');
    const upd = await client.query(
      `UPDATE memory_records
       SET content=$5, dedupe_key=$6, version=version+1, updated_at=now(),
           evidence_refs = evidence_refs || $7::jsonb
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4 AND version=$8
       RETURNING id`,
      [memoryId, tenantId, agentId, userId, content, dedupeKeyOf(content), JSON.stringify(evidenceRefs), memory.version],
    );
    if ((upd.rowCount ?? 0) === 0) throw AppError.conflict('VERSION_CONFLICT', '目标记忆版本冲突');
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'memory.validated',
      aggregateType: 'memory',
      aggregateId: memoryId,
      aggregateVersion: memory.version + 1,
      payload: { proposalId: proposal.id, operation: 'modify' },
    });
    return memoryId;
  }
  if (operation === 'supersede') {
    const content = str(patch.content);
    if (!content) throw AppError.validation('记忆替代缺少 content');
    await transitionMemory(tenantId, agentId, userId, memoryId, 'supersede', memory.version, correlationId, client);
    const newId_ = newId();
    await client.query(
      `INSERT INTO memory_records(
         id, tenant_id, agent_id, user_id, memory_type, status, content,
         provenance_type, evidence_refs, derived_from, confidence, importance, dedupe_key
       ) VALUES ($1,$2,$3,$4,$5,'active',$6,'agent_inference',$7,$8,$9,$10,$11)`,
      [
        newId_,
        tenantId,
        agentId,
        userId,
        str(patch.memoryType) ?? 'semantic',
        content,
        JSON.stringify(evidenceRefs),
        JSON.stringify([memoryId]),
        Number(proposal.confidence ?? 0.5),
        Number(patch.importance ?? 0.5),
        dedupeKeyOf(content),
      ],
    );
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'memory.validated',
      aggregateType: 'memory',
      aggregateId: newId_,
      aggregateVersion: 1,
      payload: { proposalId: proposal.id, operation: 'supersede', supersedes: memoryId },
    });
    return newId_;
  }
  throw AppError.validation(`记忆提案不支持操作 ${operation}`);
}

async function applyGoalStrategy(
  client: TxClient,
  tenantId: string,
  agentId: string,
  userId: string,
  proposal: ProposalRow,
  correlationId?: string,
): Promise<string> {
  const patch = (proposal.proposed_patch ?? {}) as Record<string, unknown>;
  const goalId = str(patch.goalId) ?? str(proposal.result_ref);
  const toState = str(patch.toState);
  if (!goalId || !toState) throw AppError.validation('goal_strategy 提案需要 goalId 与 toState');
  const cur = await client.query<{ version: number }>(
    `SELECT version FROM goals
     WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND deleted_at IS NULL
       AND (user_id=$4 OR user_id IS NULL)
     FOR UPDATE`,
    [goalId, tenantId, agentId, userId],
  );
  if (!cur.rows[0]) throw AppError.notFound('目标不存在');
  const expected = proposal.expected_target_version;
  const expectedVersion =
    expected !== null && expected !== undefined ? Number(expected) : cur.rows[0].version;
  if (expectedVersion !== cur.rows[0].version) {
    throw AppError.conflict('VERSION_CONFLICT', '目标版本已变化，提案已失效', {
      currentVersion: cur.rows[0].version,
    });
  }
  // 只能通过合法迁移写入（transitionGoalInTx 内部校验状态机并写事件/审计）。
  await transitionGoalInTx(client, {
    tenantId,
    agentId,
    userId,
    goalId,
    toState,
    expectedVersion,
    correlationId,
    actorType: 'agent_runtime',
  });
  return goalId;
}

async function applyRelationship(
  client: TxClient,
  tenantId: string,
  agentId: string,
  userId: string,
  proposal: ProposalRow,
  correlationId?: string,
): Promise<string> {
  const patch = (proposal.proposed_patch ?? {}) as Record<string, unknown>;
  const toState = str(patch.toState);
  if (!toState) throw AppError.validation('relationship 提案需要 toState');
  const cur = await client.query<{ id: string; version: number }>(
    `SELECT id, version FROM relationship_states WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 FOR UPDATE`,
    [tenantId, agentId, userId],
  );
  if (!cur.rows[0]) throw AppError.notFound('关系状态不存在');
  const expected = proposal.expected_target_version;
  const expectedVersion =
    expected !== null && expected !== undefined ? Number(expected) : cur.rows[0].version;
  if (expectedVersion !== cur.rows[0].version) {
    throw AppError.conflict('VERSION_CONFLICT', '关系状态版本已变化，提案已失效', {
      currentVersion: cur.rows[0].version,
    });
  }
  await transitionRelationshipInTx(client, {
    tenantId,
    agentId,
    userId,
    toState,
    expectedVersion,
    correlationId,
    actorType: 'agent_runtime',
  });
  return cur.rows[0].id;
}

function normalizeFactText(v: unknown): string | null {
  if (typeof v === 'string') {
    const t = v.trim();
    return t.length ? t : null;
  }
  if (v && typeof v === 'object' && typeof (v as { statement?: unknown }).statement === 'string') {
    const t = (v as { statement: string }).statement.trim();
    return t.length ? t : null;
  }
  return null;
}

/**
 * A3：区分两类世界状态提案：
 * - 整组替换：patch.facts 数组（手工维护/旧调用方），严格校验预期版本后整体覆盖；
 * - 单条合并：patch.entryId + statement + sourceRefs + expectedVersion（自动抽取），
 *   在事务内完成条目归属校验、去重、追加合并、版本递增与候选状态回写。
 * 旧格式（只有 statement 没有 entryId）仅在能唯一映射到 world_entries 候选时兼容应用；
 * 无法可靠映射则保持待审，提示重新生成，绝不猜测写入。
 */
async function applyWorldState(
  client: TxClient,
  tenantId: string,
  agentId: string,
  userId: string,
  proposal: ProposalRow,
  correlationId?: string,
): Promise<string> {
  const patch = (proposal.proposed_patch ?? {}) as Record<string, unknown>;
  const scopeKey = str(patch.scopeKey) ?? 'default';
  const hadEntryId = str(patch.entryId);
  let entryId = hadEntryId;
  let statement = str(patch.statement)?.trim();
  let sourceRefs = strArray(patch.sourceRefs) ?? [];
  const replacingFacts = Array.isArray(patch.facts);
  if (!entryId && !replacingFacts && statement) {
    // 旧格式提取提案：先查找可唯一映射的候选条目，再转为单条合并。
    const legacy = await client.query<{ id: string; statement: string; source_refs: unknown }>(
      `SELECT id, statement, source_refs FROM world_entries
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND statement=$4
       ORDER BY created_at DESC LIMIT 2`,
      [tenantId, agentId, userId, statement],
    );
    if (legacy.rows.length === 1) {
      entryId = legacy.rows[0]!.id;
      statement = legacy.rows[0]!.statement.trim();
      sourceRefs = Array.isArray(legacy.rows[0]!.source_refs)
        ? (legacy.rows[0]!.source_refs as unknown[]).filter((x): x is string => typeof x === 'string')
        : sourceRefs;
    } else if (legacy.rows.length > 1) {
      throw AppError.validation('旧格式世界状态提案匹配到多个候选条目，无法可靠映射，请重新生成并待审');
    } else {
      throw AppError.validation('旧格式世界状态提案缺少可可靠映射的候选条目，请重新生成并待审');
    }
  }
  const singleEntry = !!entryId;
  if (!singleEntry && !replacingFacts) {
    throw AppError.validation('world_state 提案需要 facts 数组或单条 entryId/statement');
  }

  const cur = await client.query<{ id: string; version: number; facts: unknown }>(
    `SELECT id, version, facts FROM world_states
     WHERE tenant_id=$1 AND agent_id=$2 AND scope_key=$3 AND (user_id=$4 OR user_id IS NULL)
     ORDER BY (user_id IS NULL) ASC
     LIMIT 1 FOR UPDATE`,
    [tenantId, agentId, scopeKey, userId],
  );
  const expected = proposal.expected_target_version ?? (singleEntry ? patch.expectedVersion : null);
  const hasExpected = expected !== null && expected !== undefined;
  const expectedVersion = hasExpected ? Number(expected) : null;
  let entryRow: { id: string; user_id: string | null; statement: string; status: string; source_refs: unknown } | null = null;

  if (singleEntry) {
    if (!isUuid(entryId)) throw AppError.validation('world_state 单条提案的 entryId 非法');
    if (!statement) {
      const fallback = await client.query<{ id: string; user_id: string | null; statement: string; status: string; source_refs: unknown }>(
        `SELECT id, user_id, statement, status, source_refs FROM world_entries
         WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 FOR UPDATE`,
        [entryId, tenantId, agentId],
      );
      entryRow = fallback.rows[0] ?? null;
      statement = entryRow?.statement.trim();
    } else {
      const found = await client.query<{ id: string; user_id: string | null; statement: string; status: string; source_refs: unknown }>(
        `SELECT id, user_id, statement, status, source_refs FROM world_entries
         WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 FOR UPDATE`,
        [entryId, tenantId, agentId],
      );
      entryRow = found.rows[0] ?? null;
    }
    if (!entryRow) throw AppError.notFound('世界状态候选条目不存在');
    if (entryRow.user_id && entryRow.user_id !== userId) {
      throw AppError.notFound('世界状态候选条目不存在或不属于当前用户');
    }
    if (!statement) statement = entryRow.statement.trim();
    if (!statement) throw AppError.validation('world_state 单条提案缺少 statement');
    if (sourceRefs.length === 0) {
      sourceRefs = Array.isArray(entryRow.source_refs)
        ? (entryRow.source_refs as unknown[]).filter((x): x is string => typeof x === 'string')
        : [];
    }
  }

  const statementText = statement ?? '';
  if (singleEntry && !statementText) throw AppError.validation('world_state 单条提案缺少 statement');
  const facts = replacingFacts
    ? (patch.facts as unknown[])
    : [statementText];

  if (!cur.rows[0]) {
    if (!singleEntry && hasExpected && expectedVersion !== 0) {
      throw AppError.conflict('VERSION_CONFLICT', '世界状态版本已变化，提案已失效');
    }
    const id = newId();
    await client.query(
      `INSERT INTO world_states(id, tenant_id, agent_id, user_id, scope_key, facts, version)
       VALUES ($1,$2,$3,$4,$5,$6,1)`,
      [id, tenantId, agentId, userId, scopeKey, JSON.stringify(facts)],
    );
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'world_state.updated',
      aggregateType: 'world_state',
      aggregateId: id,
      aggregateVersion: 1,
      payload: {
        scopeKey,
        proposalId: proposal.id,
        ...(singleEntry ? { mode: 'single_entry', entryId, statement, sourceRefs } : { mode: 'replace_facts' }),
      },
    });
    if (singleEntry) {
      await client.query(
        `UPDATE world_entries SET status='confirmed'
         WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND status='candidate'`,
        [entryId, tenantId, agentId],
      );
    }
    return id;
  }

  const current = cur.rows[0];
  if (!singleEntry && hasExpected && expectedVersion !== current.version) {
    throw AppError.conflict('VERSION_CONFLICT', '世界状态版本已变化，提案已失效', {
      currentVersion: current.version,
    });
  }

  let nextFacts: unknown[];
  let merged = false;
  if (singleEntry) {
    const existing = Array.isArray(current.facts) ? current.facts : [];
    const normalized = new Set(
      existing.map(normalizeFactText).filter((x): x is string => !!x).map((x) => x.toLowerCase()),
    );
    const key = statementText.toLowerCase();
    // 单条合并是追加式操作：即使其他条目已把版本推进，也不覆盖旧事实；仅在不存在时追加。
    if (normalized.has(key)) {
      nextFacts = existing;
      merged = false;
    } else {
      nextFacts = [...existing, statementText];
      merged = true;
    }
  } else {
    nextFacts = facts;
    merged = true;
  }

  const upd = await client.query(
    `UPDATE world_states SET facts=$4, version=version+1, updated_at=now()
     WHERE id=$1 AND tenant_id=$2 AND version=$3
     RETURNING id`,
    [current.id, tenantId, current.version, JSON.stringify(nextFacts)],
  );
  if ((upd.rowCount ?? 0) === 0) throw AppError.conflict('VERSION_CONFLICT', '世界状态版本冲突');
  await appendEvent(client, {
    tenantId,
    agentId,
    userId,
    correlationId: correlationId ?? null,
    eventType: 'world_state.updated',
    aggregateType: 'world_state',
    aggregateId: current.id,
    aggregateVersion: current.version + 1,
    payload: {
      scopeKey,
      proposalId: proposal.id,
      ...(singleEntry
        ? { mode: 'single_entry', entryId, statement, sourceRefs, merged, expectedVersion }
        : { mode: 'replace_facts' }),
    },
  });
  if (singleEntry) {
    await client.query(
      `UPDATE world_entries SET status='confirmed'
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND status='candidate'`,
      [entryId, tenantId, agentId],
    );
  }
  return current.id;
}

async function applyInterest(
  client: TxClient,
  tenantId: string,
  agentId: string,
  userId: string,
  proposal: ProposalRow,
  correlationId?: string,
): Promise<string> {
  const patch = (proposal.proposed_patch ?? {}) as Record<string, unknown>;
  const topicKey = str(patch.topicKey);
  if (!topicKey) throw AppError.validation('interest 提案需要 topicKey');
  const displayName = str(patch.displayName) ?? topicKey;
  const evidenceRefs = Array.isArray(proposal.evidence_refs) ? (proposal.evidence_refs as string[]) : [];

  const cur = await client.query<{ id: string; version: number; state: string; display_name: string; evidence_refs: unknown }>(
    `SELECT id, version, state, display_name, evidence_refs FROM interest_profiles
     WHERE tenant_id=$1 AND agent_id=$2 AND topic_key=$3 AND (user_id=$4 OR user_id IS NULL)
     ORDER BY (user_id IS NULL) ASC
     LIMIT 1 FOR UPDATE`,
    [tenantId, agentId, topicKey, userId],
  );
  if (!cur.rows[0]) {
    if (proposal.operation === 'retract' || proposal.operation === 'supersede') {
      throw AppError.notFound('目标兴趣不存在');
    }
    const created = (await createInterest(
      tenantId,
      agentId,
      userId,
      {
        topicKey,
        displayName,
        evidenceRefs,
        ownerType: patch.ownerType === 'user' || patch.ownerType === 'joint' ? patch.ownerType : 'agent',
        sourceKind: typeof patch.sourceKind === 'string' ? (patch.sourceKind as never) : undefined,
        sourceText: `${displayName} ${topicKey} ${typeof patch.summary === 'string' ? patch.summary : ''}`,
      },
      correlationId,
      client,
    )) as Record<string, unknown>;
    const id = String(created.id);
    const state = str(patch.state);
    if (state && state !== 'discovered') {
      await transitionInterest(tenantId, agentId, userId, id, state, 1, correlationId, client);
    }
    return id;
  }
  const interest = cur.rows[0];
  const expected = proposal.expected_target_version;
  if (expected !== null && expected !== undefined && Number(expected) !== interest.version) {
    throw AppError.conflict('VERSION_CONFLICT', '兴趣版本已变化，提案已失效', {
      currentVersion: interest.version,
    });
  }
  const oldEvidence = Array.isArray(interest.evidence_refs) ? (interest.evidence_refs as string[]) : [];
  const mergedEvidence = [...new Set([...oldEvidence, ...evidenceRefs, String(proposal.id)])];
  const affinity = typeof patch.affinity === 'number' && Number.isFinite(patch.affinity)
    ? Math.min(1, Math.max(0, patch.affinity))
    : null;
  const affinityDelta = typeof patch.affinityDelta === 'number' && Number.isFinite(patch.affinityDelta)
    ? Math.max(-0.2, Math.min(0.2, patch.affinityDelta))
    : null;
  const explorationDelta = typeof patch.explorationCountDelta === 'number' && Number.isFinite(patch.explorationCountDelta)
    ? Math.max(0, Math.min(10, Math.trunc(patch.explorationCountDelta)))
    : 0;
  const upd = await client.query(
    `UPDATE interest_profiles
     SET display_name=$4, evidence_refs=$5::jsonb,
         affinity = CASE WHEN $7::double precision IS NOT NULL THEN $7::double precision
                         WHEN $8::double precision IS NOT NULL THEN LEAST(1, GREATEST(0, affinity + $8::double precision))
                         ELSE affinity END,
         exploration_count = COALESCE(exploration_count,0) + $9::int,
         version=version+1, updated_at=now()
     WHERE tenant_id=$1 AND agent_id=$2 AND id=$3 AND version=$6
     RETURNING version`,
    [tenantId, agentId, interest.id, displayName, JSON.stringify(mergedEvidence), interest.version, affinity, affinityDelta, explorationDelta],
  );
  if ((upd.rowCount ?? 0) === 0) throw AppError.conflict('VERSION_CONFLICT', '兴趣版本冲突');
  await appendEvent(client, {
    tenantId,
    agentId,
    userId,
    correlationId: correlationId ?? null,
    eventType: 'interest.updated',
    aggregateType: 'interest',
    aggregateId: interest.id,
    aggregateVersion: interest.version + 1,
    payload: { proposalId: proposal.id, operation: proposal.operation },
  });
  const toState = str(patch.state);
  if (toState && toState !== interest.state) {
    await transitionInterest(
      tenantId,
      agentId,
      userId,
      interest.id,
      toState,
      interest.version + 1,
      correlationId,
      client,
    );
  }
  return interest.id;
}

/** 在提案批准事务内应用 patch；任何校验/版本冲突都抛出并回滚整笔事务。 */
async function applyPatch(
  client: TxClient,
  tenantId: string,
  agentId: string,
  userId: string,
  proposal: ProposalRow,
  correlationId?: string,
): Promise<string> {
  switch (proposal.target_type) {
    case 'identity':
      return applyIdentity(client, tenantId, agentId, userId, proposal, correlationId);
    case 'memory':
      return applyMemory(client, tenantId, agentId, userId, proposal, correlationId);
    case 'goal_strategy':
      return applyGoalStrategy(client, tenantId, agentId, userId, proposal, correlationId);
    case 'relationship':
      return applyRelationship(client, tenantId, agentId, userId, proposal, correlationId);
    case 'world_state':
      return applyWorldState(client, tenantId, agentId, userId, proposal, correlationId);
    case 'interest':
      return applyInterest(client, tenantId, agentId, userId, proposal, correlationId);
    case 'preference':
      return applyPreferenceProposalInTx(client, tenantId, agentId, userId, proposal, correlationId);
    default:
      throw AppError.validation(`不支持的提案目标类型：${String(proposal.target_type)}`);
  }
}

/**
 * 批准提案（FIX-11/17）：proposed → validating → applied 在同一事务内完成，
 * 应用失败整体回滚（不会出现“已批准但未落地”或“伪造 applied”），并写 approved 事件与审计。
 */
export async function approveProposal(
  tenantId: string,
  agentId: string,
  userId: string,
  proposalId: string,
  correlationId?: string,
) {
  return withTransaction(async (client) => {
    const cur = await client.query<ProposalRow>(
      `SELECT ${PROPOSAL_COLUMNS} FROM reflection_proposals
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 FOR UPDATE`,
      [proposalId, tenantId, agentId],
    );
    if (!cur.rows[0]) throw AppError.notFound('提案不存在');
    const proposal = cur.rows[0];
    if (proposal.user_id && proposal.user_id !== userId) {
      throw new AppError('FORBIDDEN', '该提案不属于当前用户');
    }
    if (proposal.state !== 'proposed') {
      throw AppError.conflict('VERSION_CONFLICT', `当前提案状态为 ${proposal.state}，不可批准`);
    }

    const validating = await client.query(
      `UPDATE reflection_proposals SET state='validating', reviewed_at=now(), updated_at=now()
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND state='proposed'`,
      [proposalId, tenantId, agentId],
    );
    if ((validating.rowCount ?? 0) === 0) {
      throw AppError.conflict('VERSION_CONFLICT', '提案状态已变化');
    }

    const resultRef = await applyPatch(client, tenantId, agentId, userId, proposal, correlationId);

    const upd = await client.query<ProposalRow>(
      `UPDATE reflection_proposals
       SET state='applied', result_ref=$3, applied_at=now(), updated_at=now()
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$4 AND state='validating'
       RETURNING ${PROPOSAL_COLUMNS}`,
      [proposalId, tenantId, resultRef, agentId],
    );
    if ((upd.rowCount ?? 0) === 0) throw AppError.conflict('VERSION_CONFLICT', '提案状态已变化');

    // M13：批准后同步把关联的待确认消息反馈置为 applied，并写入生效结果引用。
    await client.query(
      `UPDATE message_feedback
       SET status='applied', applied_at=COALESCE(applied_at, now()),
           applied_refs = CASE WHEN applied_refs ? $3::text THEN applied_refs ELSE applied_refs || to_jsonb($3::text) END
       WHERE tenant_id=$1 AND agent_id=$2 AND proposal_id=$4 AND status='awaiting_confirmation'`,
      [tenantId, agentId, resultRef, proposalId],
    );

    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'reflection.approved',
      aggregateType: 'reflection_proposal',
      aggregateId: proposalId,
      aggregateVersion: 1,
      idempotencyKey: `proposal-approved:${proposalId}`,
      payload: { targetType: proposal.target_type, operation: proposal.operation, resultRef },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'proposal.approve',
      targetType: 'reflection_proposal',
      targetId: proposalId,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: { targetType: proposal.target_type, operation: proposal.operation, resultRef },
    });
    return camelRow(upd.rows[0] as unknown as Record<string, unknown>);
  });
}

/** 拒绝提案（FIX-11）：写 reflection.rejected 事件与审计（原实现无事件）。 */
export async function rejectProposal(
  tenantId: string,
  agentId: string,
  userId: string,
  proposalId: string,
  reason?: string,
  correlationId?: string,
) {
  return withTransaction(async (client) => {
    const cur = await client.query<ProposalRow>(
      `SELECT ${PROPOSAL_COLUMNS} FROM reflection_proposals
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 FOR UPDATE`,
      [proposalId, tenantId, agentId],
    );
    if (!cur.rows[0]) throw AppError.notFound('提案不存在');
    const proposal = cur.rows[0];
    if (proposal.user_id && proposal.user_id !== userId) {
      throw new AppError('FORBIDDEN', '该提案不属于当前用户');
    }
    if (!['proposed', 'validating'].includes(proposal.state)) {
      throw AppError.conflict('VERSION_CONFLICT', `当前提案状态为 ${proposal.state}，不可拒绝`);
    }
    const upd = await client.query<ProposalRow>(
      `UPDATE reflection_proposals
       SET state='rejected', reviewed_at=now(), updated_at=now()
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND state IN ('proposed','validating')
       RETURNING ${PROPOSAL_COLUMNS}`,
      [proposalId, tenantId, agentId],
    );
    if ((upd.rowCount ?? 0) === 0) throw AppError.conflict('VERSION_CONFLICT', '提案状态已变化');
    // M13：拒绝提案时同步拒绝关联的待确认反馈（不再保留 awaiting_confirmation）。
    await client.query(
      `UPDATE message_feedback
       SET status='rejected', applied_refs='[]'::jsonb
       WHERE tenant_id=$1 AND agent_id=$2 AND proposal_id=$3 AND status='awaiting_confirmation'`,
      [tenantId, agentId, proposalId],
    );
    const safeReason = (reason ?? '').slice(0, 500);
    // A3：拒绝世界状态提案只回写候选条目状态，不修改已生效的 world_states。
    if (proposal.target_type === 'world_state') {
      const patch = (proposal.proposed_patch ?? {}) as Record<string, unknown>;
      const entryId = typeof patch.entryId === 'string' && isUuid(patch.entryId) ? patch.entryId : null;
      if (entryId) {
        await client.query(
          `UPDATE world_entries SET status='dismissed'
           WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND status='candidate'`,
          [entryId, tenantId, agentId],
        );
      } else if (typeof patch.statement === 'string' && patch.statement.trim()) {
        await client.query(
          `UPDATE world_entries SET status='dismissed'
           WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND statement=$4 AND status='candidate'`,
          [tenantId, agentId, proposal.user_id, patch.statement.trim()],
        );
      }
    }
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'reflection.rejected',
      aggregateType: 'reflection_proposal',
      aggregateId: proposalId,
      aggregateVersion: 1,
      idempotencyKey: `proposal-rejected:${proposalId}`,
      payload: { targetType: proposal.target_type, reason: safeReason },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'proposal.reject',
      targetType: 'reflection_proposal',
      targetId: proposalId,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: { targetType: proposal.target_type, reason: safeReason },
    });
    return camelRow(upd.rows[0] as unknown as Record<string, unknown>);
  });
}
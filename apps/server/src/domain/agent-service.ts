import {
  type AgentDetailDTO,
  type AgentSummaryDTO,
  type CreateAgentRequest,
  type UpdateAgentRequest,
} from '@pilgrim/contracts';
import { query, withTransaction } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import { AppError } from '../lib/errors.js';
import { appendEvent } from '../events/outbox.js';
import { writeAudit } from '../lib/audit.js';
import { dedupeKeyOf } from './memory-service.js';
import { detectSubjectRole, encodeAttributionTags, inferSemanticKind } from './memory-quality-service.js';
import { DEFAULT_INVARIANTS, getPersonaCard } from './persona-service.js';
import { requestDeletion, requestDeletionInTx } from '../privacy/deletion-service.js';

export const MAX_AGENTS_PER_TENANT = 20;

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function memoryTypeForSection(section: string): string {
  switch (section) {
    case 'about_us':
      return 'relationship';
    case 'commitments':
      return 'procedural';
    case 'recent':
      return 'episodic';
    case 'about_user':
      return 'preference';
    default:
      return 'semantic';
  }
}

type LocalDb = { query<T = any>(text: string, params?: unknown[]): Promise<{ rows: T[] }> };

async function resolveActiveAgentId(
  db: LocalDb,
  tenantId: string,
  userId: string,
): Promise<string | null> {
  const pref = await db.query<{ active_agent_id: string | null }>(
    `SELECT p.active_agent_id FROM user_agent_preferences p
     JOIN agents a ON a.id = p.active_agent_id
     WHERE p.tenant_id=$1 AND p.user_id=$2
       AND a.tenant_id=$1 AND a.archived_at IS NULL AND a.deleted_at IS NULL
     LIMIT 1`,
    [tenantId, userId],
  );
  if (pref.rows[0]?.active_agent_id) return pref.rows[0].active_agent_id;
  const first = await db.query<{ id: string }>(
    `SELECT id FROM agents
     WHERE tenant_id=$1 AND archived_at IS NULL AND deleted_at IS NULL
     ORDER BY created_at ASC, id ASC LIMIT 1`,
    [tenantId],
  );
  return first.rows[0]?.id ?? null;
}

export async function listAgents(
  tenantId: string,
  userId: string,
  includeArchived = false,
): Promise<{ items: AgentSummaryDTO[]; activeAgentId: string | null }> {
  const activeAgentId = await resolveActiveAgentId({ query } as unknown as LocalDb, tenantId, userId);
  const { rows } = await query<{
    id: string;
    name: string;
    avatar_url: string | null;
    tagline: string | null;
    archived_at: Date | null;
    created_at: Date;
    updated_at: Date;
    persona_version: number;
    memory_count: number;
  }>(
    `SELECT a.id, a.name, a.avatar_url, a.tagline, a.archived_at, a.created_at,
            COALESCE((SELECT max(s.updated_at) FROM identity_snapshots s WHERE s.agent_id=a.id AND s.deleted_at IS NULL), a.created_at) AS updated_at,
            COALESCE((SELECT max(s.version) FROM identity_snapshots s WHERE s.agent_id=a.id AND s.deleted_at IS NULL), 1) AS persona_version,
            (SELECT count(*)::int FROM memory_records m
              WHERE m.tenant_id=a.tenant_id AND m.agent_id=a.id AND m.user_id=$2
                AND m.deleted_at IS NULL AND m.status IN ('active','validated','conflicted')
                AND m.clarity <> 'forgotten') AS memory_count
     FROM agents a
     WHERE a.tenant_id=$1 AND a.deleted_at IS NULL
       ${includeArchived ? '' : 'AND a.archived_at IS NULL'}
     ORDER BY (a.id = $3) DESC, a.archived_at NULLS FIRST, a.created_at ASC, a.id ASC`,
    [tenantId, userId, activeAgentId],
  );
  return {
    activeAgentId,
    items: rows.map((r) => ({
      id: r.id,
      name: r.name,
      avatarUrl: r.avatar_url,
      tagline: r.tagline,
      isActive: r.id === activeAgentId,
      isArchived: !!r.archived_at,
      personaVersion: Number(r.persona_version ?? 1),
      memoryCount: Number(r.memory_count ?? 0),
      updatedAt: new Date(r.updated_at).toISOString(),
      createdAt: new Date(r.created_at).toISOString(),
    })),
  };
}

export async function getAgentDetail(
  tenantId: string,
  userId: string,
  agentId: string,
): Promise<AgentDetailDTO> {
  const list = await listAgents(tenantId, userId, true);
  const summary = list.items.find((a) => a.id === agentId);
  if (!summary) {
    const exists = await query(`SELECT 1 FROM agents WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL`, [
      agentId,
      tenantId,
    ]);
    if (!exists.rows[0]) throw new AppError('AGENT_NOT_FOUND', '伙伴不存在');
    throw new AppError('AGENT_NOT_FOUND', '伙伴不存在');
  }
  const persona = await getPersonaCard(tenantId, agentId);
  const countsRes = await query<{
    memories: number;
    conversations: number;
    goals: number;
    interests: number;
    channel_bindings: number;
  }>(
    `SELECT
       (SELECT count(*)::int FROM memory_records WHERE tenant_id=$1 AND agent_id=$3 AND user_id=$2 AND deleted_at IS NULL AND status <> 'tombstoned') AS memories,
       (SELECT count(*)::int FROM conversations WHERE tenant_id=$1 AND agent_id=$3 AND user_id=$2 AND deleted_at IS NULL) AS conversations,
       (SELECT count(*)::int FROM goals WHERE tenant_id=$1 AND agent_id=$3 AND user_id=$2 AND deleted_at IS NULL) AS goals,
       (SELECT count(*)::int FROM interest_profiles WHERE tenant_id=$1 AND agent_id=$3 AND user_id=$2) AS interests,
       (SELECT count(*)::int FROM channel_agent_bindings WHERE tenant_id=$1 AND agent_id=$3 AND enabled=true) AS channel_bindings`,
    [tenantId, userId, agentId],
  );
  const rel = await query<{ status: string }>(
    `SELECT status FROM relationship_states WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 LIMIT 1`,
    [tenantId, agentId, userId],
  );
  const c = countsRes.rows[0];
  return {
    ...summary,
    persona,
    relationshipStatus: rel.rows[0]?.status ?? null,
    channelBindingCount: Number(c?.channel_bindings ?? 0),
    counts: {
      memories: Number(c?.memories ?? 0),
      conversations: Number(c?.conversations ?? 0),
      goals: Number(c?.goals ?? 0),
      interests: Number(c?.interests ?? 0),
    },
  };
}

export async function createAgent(
  tenantId: string,
  userId: string,
  input: CreateAgentRequest,
  correlationId?: string | null,
): Promise<AgentDetailDTO> {
  const agentId = await withTransaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `partner-create:${tenantId}`,
    ]);
    const count = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM agents
       WHERE tenant_id=$1 AND deleted_at IS NULL AND archived_at IS NULL`,
      [tenantId],
    );
    if (Number(count.rows[0]?.n ?? 0) >= MAX_AGENTS_PER_TENANT) {
      throw new AppError('AGENT_LIMIT_REACHED', `最多只能创建 ${MAX_AGENTS_PER_TENANT} 个伙伴`);
    }
    const conflict = await client.query(
      `SELECT 1 FROM agents
       WHERE tenant_id=$1 AND lower(name)=lower($2)
         AND deleted_at IS NULL AND archived_at IS NULL LIMIT 1`,
      [tenantId, input.name],
    );
    if (conflict.rows[0]) throw new AppError('AGENT_NAME_CONFLICT', '已存在同名伙伴，请换一个名称');
    // 先判断创建前是否存在可用的当前伙伴（插入后再判断会把新伙伴自己当成当前）。
    const effectiveBefore = await resolveActiveAgentId(client as unknown as LocalDb, tenantId, userId);

    const id = newId();
    const avatarUrl = input.avatarUrl?.trim() || null;
    const tagline = input.tagline?.trim() ?? '';
    await client.query(
      `INSERT INTO agents(id, tenant_id, name, avatar_url, tagline) VALUES ($1,$2,$3,$4,$5)`,
      [id, tenantId, input.name, avatarUrl, tagline],
    );
    const snapshotId = newId();
    await client.query(
      `INSERT INTO identity_snapshots(
         id, tenant_id, agent_id, version, display_name, avatar_url, tagline, background,
         core_values, personality_traits, self_concept, speaking_style, boundaries,
         scene_tones, invariants
       ) VALUES ($1,$2,$3,1,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,$11::jsonb,$12::jsonb,$13::jsonb,$14::jsonb)`,
      [
        snapshotId,
        tenantId,
        id,
        input.name,
        avatarUrl,
        tagline,
        input.background ?? '',
        JSON.stringify(input.coreValues ?? []),
        JSON.stringify(input.personalityTraits ?? []),
        JSON.stringify(input.selfConcept ?? []),
        JSON.stringify(input.speakingStyle ?? {}),
        JSON.stringify(input.boundaries ?? []),
        JSON.stringify(input.sceneTones ?? {}),
        JSON.stringify(DEFAULT_INVARIANTS),
      ],
    );

    const initialMemories = input.initialMemories ?? [];
    for (const m of initialMemories) {
      const memoryId = newId();
      const content = m.content.trim();
      if (!content) continue;
      // B-13：初始记忆逐条按内容分类，不把 about_user 一律硬编码为 preference（如“我是摄影师”归 semantic/objective_fact）。
      const sectionType = memoryTypeForSection(m.section);
      const initialKind = inferSemanticKind({ content, memoryType: sectionType, provenanceType: 'user_assertion' });
      const resolvedMemoryType =
        initialKind === 'objective_fact' || initialKind === 'unknown'
          ? 'semantic'
          : initialKind === 'user_preference' || initialKind === 'agent_preference'
            ? 'preference'
            : initialKind === 'mutual_agreement'
              ? 'relationship'
              : sectionType;
      const initialSubject = detectSubjectRole(content, 'owner');
      const attributionTags = encodeAttributionTags({
        subjectRole: initialSubject === 'unknown' ? 'owner' : initialSubject,
        speakerRole: 'owner',
        actorRole: initialSubject === 'unknown' ? 'owner' : initialSubject,
      });
      await client.query(
        `INSERT INTO memory_records(
           id, tenant_id, agent_id, user_id, owner_user_id, memory_type, status, content,
           provenance_type, provenance_source, provenance_processing, epistemic_status, semantic_kind, evidence_count,
           source_refs, confidence, importance, dedupe_key,
           pinned, clarity, clarity_changed_at, last_seen_at, recall_count, card_section, visibility_scope
         ) VALUES ($1,$2,$3,$4,$4,$5,'active',$6,'user_assertion','user_input',$11::jsonb,'asserted',$10,0,
                   '["memory_card:manual","memory_card:onboarding"]'::jsonb,
                   1,0.85,$7,$8,'vivid',now(),now(),0,$9,'private')
         ON CONFLICT DO NOTHING`,
        [
          memoryId,
          tenantId,
          id,
          userId,
          resolvedMemoryType,
          content,
          dedupeKeyOf(content),
          m.pinned ?? true,
          m.section,
          initialKind,
          JSON.stringify(attributionTags),
        ],
      );
    }

    // 只有当前没有可用默认伙伴时（例如创建第一个伙伴）才设为当前伙伴。
    if (!effectiveBefore) {
      await client.query(
        `INSERT INTO user_agent_preferences(tenant_id, user_id, active_agent_id, updated_at)
         VALUES ($1,$2,$3,now())
         ON CONFLICT (tenant_id, user_id)
         DO UPDATE SET active_agent_id=$3, updated_at=now()`,
        [tenantId, userId, id],
      );
    }

    await appendEvent(client, {
      tenantId,
      agentId: id,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'agent.created',
      aggregateType: 'agent',
      aggregateId: id,
      aggregateVersion: 1,
      payload: { name: input.name, memoryCount: initialMemories.length },
    });
    await appendEvent(client, {
      tenantId,
      agentId: id,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'identity.updated',
      aggregateType: 'identity_snapshot',
      aggregateId: snapshotId,
      aggregateVersion: 1,
      idempotencyKey: `identity-updated:1:${id}`,
      payload: { version: 1, displayName: input.name, source: 'agent_create' },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'agent.create',
      targetType: 'agent',
      targetId: id,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: { name: input.name, initialMemories: initialMemories.length },
    });
    return id;
  });
  return getAgentDetail(tenantId, userId, agentId);
}

export async function updateAgent(
  tenantId: string,
  userId: string,
  agentId: string,
  input: UpdateAgentRequest,
  correlationId?: string | null,
): Promise<AgentDetailDTO> {
  await withTransaction(async (client) => {
    const { rows } = await client.query<{
      id: string;
      name: string;
      avatar_url: string | null;
      tagline: string | null;
      archived_at: Date | null;
      deleted_at: Date | null;
    }>(
      `SELECT id, name, avatar_url, tagline, archived_at, deleted_at
       FROM agents WHERE id=$1 AND tenant_id=$2 FOR UPDATE`,
      [agentId, tenantId],
    );
    const agent = rows[0];
    if (!agent || agent.deleted_at) throw new AppError('AGENT_NOT_FOUND', '伙伴不存在');
    if (agent.archived_at) throw new AppError('AGENT_ARCHIVED', '伙伴已归档，请先恢复后再修改');

    const current = await client.query<{
      version: number;
      display_name: string;
      avatar_url: string | null;
      tagline: string;
      background: string;
      core_values: unknown;
      personality_traits: unknown;
      self_concept: unknown;
      speaking_style: unknown;
      boundaries: unknown;
      scene_tones: unknown;
      invariants: unknown;
    }>(
      `SELECT version, display_name, avatar_url, tagline, background, core_values, personality_traits,
              self_concept, speaking_style, boundaries, scene_tones, invariants
       FROM identity_snapshots WHERE tenant_id=$1 AND agent_id=$2 AND deleted_at IS NULL
       ORDER BY version DESC LIMIT 1 FOR UPDATE`,
      [tenantId, agentId],
    );
    const cur = current.rows[0];
    const currentVersion = Number(cur?.version ?? 1);
    if (input.expectedVersion !== undefined && input.expectedVersion !== currentVersion) {
      throw AppError.conflict('VERSION_CONFLICT', '伙伴版本已变化，请刷新后重试', {
        currentVersion,
      });
    }

    const nextName = input.name ?? agent.name;
    if (input.name && input.name.trim().toLowerCase() !== agent.name.trim().toLowerCase()) {
      const conflict = await client.query(
        `SELECT 1 FROM agents
         WHERE tenant_id=$1 AND id<>$2 AND lower(name)=lower($3)
           AND deleted_at IS NULL AND archived_at IS NULL LIMIT 1`,
        [tenantId, agentId, input.name],
      );
      if (conflict.rows[0]) throw new AppError('AGENT_NAME_CONFLICT', '已存在同名伙伴，请换一个名称');
    }
    const nextAvatar = input.avatarUrl !== undefined ? input.avatarUrl || null : agent.avatar_url;
    const nextTagline = input.tagline !== undefined ? input.tagline ?? '' : agent.tagline ?? '';
    await client.query(
      `UPDATE agents SET name=$3, avatar_url=$4, tagline=$5 WHERE id=$1 AND tenant_id=$2`,
      [agentId, tenantId, nextName, nextAvatar, nextTagline],
    );

    const prevSnapshotAvatar = cur?.avatar_url ?? agent.avatar_url ?? null;
    const identityChanged =
      nextName !== (cur?.display_name ?? agent.name) ||
      nextTagline !== (cur?.tagline ?? agent.tagline ?? '') ||
      (nextAvatar ?? null) !== (prevSnapshotAvatar ?? null);
    if (identityChanged) {
      const newVersion = currentVersion + 1;
      const snapshotId = newId();
      await client.query(
        `INSERT INTO identity_snapshots(
           id, tenant_id, agent_id, version, display_name, avatar_url, tagline, background,
           core_values, personality_traits, self_concept, speaking_style, boundaries,
           scene_tones, invariants
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb,$12::jsonb,$13::jsonb,$14::jsonb,$15::jsonb)`,
        [
          snapshotId,
          tenantId,
          agentId,
          newVersion,
          nextName,
          nextAvatar,
          nextTagline,
          cur?.background ?? '',
          JSON.stringify(asStringArray(cur?.core_values)),
          JSON.stringify(asStringArray(cur?.personality_traits)),
          JSON.stringify(asStringArray(cur?.self_concept)),
          JSON.stringify(cur?.speaking_style ?? {}),
          JSON.stringify(asStringArray(cur?.boundaries)),
          JSON.stringify(cur?.scene_tones ?? {}),
          JSON.stringify(asStringArray(cur?.invariants ?? DEFAULT_INVARIANTS)),
        ],
      );
      await appendEvent(client, {
        tenantId,
        agentId,
        userId,
        correlationId: correlationId ?? null,
        eventType: 'identity.updated',
        aggregateType: 'identity_snapshot',
        aggregateId: snapshotId,
        aggregateVersion: newVersion,
        idempotencyKey: `identity-updated:${newVersion}:${agentId}`,
        payload: { version: newVersion, displayName: nextName, source: 'agent_patch' },
      });
    }
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'agent.updated',
      aggregateType: 'agent',
      aggregateId: agentId,
      aggregateVersion: 1,
      payload: { name: nextName, hasAvatar: !!nextAvatar },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'agent.update',
      targetType: 'agent',
      targetId: agentId,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: { name: nextName, identityChanged },
    });
  });
  return getAgentDetail(tenantId, userId, agentId);
}

export async function activateAgent(
  tenantId: string,
  userId: string,
  agentId: string,
  correlationId?: string | null,
): Promise<{ ok: true; activeAgentId: string }> {
  return withTransaction(async (client) => {
    const { rows } = await client.query<{ archived_at: Date | null; deleted_at: Date | null }>(
      `SELECT archived_at, deleted_at FROM agents WHERE id=$1 AND tenant_id=$2 FOR UPDATE`,
      [agentId, tenantId],
    );
    const agent = rows[0];
    if (!agent || agent.deleted_at) throw new AppError('AGENT_NOT_FOUND', '伙伴不存在');
    if (agent.archived_at) throw new AppError('AGENT_ARCHIVED', '伙伴已归档，请先恢复后再切换');
    await client.query(
      `INSERT INTO user_agent_preferences(tenant_id, user_id, active_agent_id, updated_at)
       VALUES ($1,$2,$3,now())
       ON CONFLICT (tenant_id, user_id)
       DO UPDATE SET active_agent_id=$3, updated_at=now()`,
      [tenantId, userId, agentId],
    );
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'agent.activated',
      aggregateType: 'agent',
      aggregateId: agentId,
      aggregateVersion: 1,
      payload: { userId },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'agent.activate',
      targetType: 'agent',
      targetId: agentId,
      outcome: 'success',
      correlationId: correlationId ?? null,
    });
    return { ok: true as const, activeAgentId: agentId };
  });
}

export async function archiveAgent(
  tenantId: string,
  userId: string,
  agentId: string,
  correlationId?: string | null,
): Promise<{ ok: true }> {
  await withTransaction(async (client) => {
    const { rows } = await client.query<{ archived_at: Date | null; deleted_at: Date | null }>(
      `SELECT archived_at, deleted_at FROM agents WHERE id=$1 AND tenant_id=$2 FOR UPDATE`,
      [agentId, tenantId],
    );
    const agent = rows[0];
    if (!agent || agent.deleted_at) throw new AppError('AGENT_NOT_FOUND', '伙伴不存在');
    if (agent.archived_at) return;
    const bindings = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM channel_agent_bindings WHERE tenant_id=$1 AND agent_id=$2 AND enabled=true`,
      [tenantId, agentId],
    );
    if (Number(bindings.rows[0]?.n ?? 0) > 0) {
      throw new AppError('AGENT_BOUND_TO_CHANNEL', '伙伴已绑定外部渠道，请先解除绑定后再归档');
    }
    await client.query(`UPDATE agents SET archived_at=now() WHERE id=$1 AND tenant_id=$2`, [agentId, tenantId]);
    await client.query(
      `UPDATE user_agent_preferences
       SET active_agent_id = (
         SELECT a.id FROM agents a
         WHERE a.tenant_id=$1 AND a.id<>$3 AND a.archived_at IS NULL AND a.deleted_at IS NULL
         ORDER BY a.created_at ASC LIMIT 1
       ), updated_at=now()
       WHERE tenant_id=$1 AND user_id=$2 AND active_agent_id=$3`,
      [tenantId, userId, agentId],
    );
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'agent.archived',
      aggregateType: 'agent',
      aggregateId: agentId,
      aggregateVersion: 1,
      payload: { archivedBy: userId },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'agent.archive',
      targetType: 'agent',
      targetId: agentId,
      outcome: 'success',
      correlationId: correlationId ?? null,
    });
  });
  return { ok: true };
}

export async function restoreAgent(
  tenantId: string,
  userId: string,
  agentId: string,
  correlationId?: string | null,
): Promise<AgentDetailDTO> {
  await withTransaction(async (client) => {
    const { rows } = await client.query<{ name: string; archived_at: Date | null; deleted_at: Date | null }>(
      `SELECT name, archived_at, deleted_at FROM agents WHERE id=$1 AND tenant_id=$2 FOR UPDATE`,
      [agentId, tenantId],
    );
    const agent = rows[0];
    if (!agent || agent.deleted_at) throw new AppError('AGENT_NOT_FOUND', '伙伴不存在');
    if (!agent.archived_at) return;
    const conflict = await client.query(
      `SELECT 1 FROM agents
       WHERE tenant_id=$1 AND id<>$2 AND lower(name)=lower($3)
         AND archived_at IS NULL AND deleted_at IS NULL LIMIT 1`,
      [tenantId, agentId, agent.name],
    );
    if (conflict.rows[0]) throw new AppError('AGENT_NAME_CONFLICT', '已有同名活跃伙伴，请先改名后再恢复');
    await client.query(`UPDATE agents SET archived_at=NULL WHERE id=$1 AND tenant_id=$2`, [agentId, tenantId]);
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'agent.restored',
      aggregateType: 'agent',
      aggregateId: agentId,
      aggregateVersion: 1,
      payload: { restoredBy: userId },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'agent.restore',
      targetType: 'agent',
      targetId: agentId,
      outcome: 'success',
      correlationId: correlationId ?? null,
    });
  });
  return getAgentDetail(tenantId, userId, agentId);
}

/**
 * 删除伙伴（立即失效 + 原子提交）：
 * - 同一事务内校验确认名与渠道绑定、迁移绑定、标记 deleted_at/archived_at、回退 active 偏好，
 *   并创建删除任务/outbox/审计；任一步失败全部回滚，不会出现“绑定已迁移但伙伴还在”。
 * - 提交后伙伴立即从列表/详情/聊天/解析中消失；worker 按目标 id 继续清理关联数据。
 */
export async function deleteAgent(
  tenantId: string,
  userId: string,
  agentId: string,
  input: { confirmName: string; reassignTo?: string },
  correlationId?: string | null,
) {
  return withTransaction(async (client) => {
    const { rows } = await client.query<{ name: string; deleted_at: Date | null }>(
      `SELECT name, deleted_at FROM agents WHERE id=$1 AND tenant_id=$2 FOR UPDATE`,
      [agentId, tenantId],
    );
    const agent = rows[0];
    if (!agent || agent.deleted_at) throw new AppError('AGENT_NOT_FOUND', '伙伴不存在');
    if (input.confirmName !== agent.name) {
      throw AppError.validation('确认名称与伙伴名称不一致，无法删除');
    }
    const bindings = await client.query<{ id: string }>(
      `SELECT id FROM channel_agent_bindings WHERE tenant_id=$1 AND agent_id=$2 AND enabled=true`,
      [tenantId, agentId],
    );
    if (bindings.rowCount && bindings.rowCount > 0) {
      if (!input.reassignTo) {
        throw new AppError('AGENT_BOUND_TO_CHANNEL', '伙伴已绑定外部渠道，请指定 reassignTo 迁移绑定后再删除', {
          details: { bindingCount: bindings.rowCount },
        });
      }
      if (input.reassignTo === agentId) throw AppError.validation('reassignTo 不能是被删除的伙伴自身');
      const targetAgent = await client.query<{ id: string }>(
        `SELECT id FROM agents
         WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL AND archived_at IS NULL`,
        [input.reassignTo, tenantId],
      );
      if (!targetAgent.rows[0]) throw new AppError('AGENT_NOT_FOUND', '迁移目标伙伴不存在或不可用');
      await client.query(
        `UPDATE channel_agent_bindings SET agent_id=$3, updated_at=now()
         WHERE tenant_id=$1 AND agent_id=$2 AND enabled=true`,
        [tenantId, agentId, input.reassignTo],
      );
    }

    // 立即失效：标记归档+软删（列表/详情/聊天/默认伙伴解析均过滤 deleted_at），并回退所有受影响用户的 active 偏好。
    await client.query(
      `UPDATE agents SET archived_at=COALESCE(archived_at, now()), deleted_at=COALESCE(deleted_at, now())
       WHERE id=$1 AND tenant_id=$2`,
      [agentId, tenantId],
    );
    await client.query(
      `UPDATE user_agent_preferences
       SET active_agent_id = (
         SELECT a.id FROM agents a
         WHERE a.tenant_id=$1 AND a.id<>$2 AND a.archived_at IS NULL AND a.deleted_at IS NULL
         ORDER BY a.created_at ASC, a.id ASC LIMIT 1
       ), updated_at=now()
       WHERE tenant_id=$1 AND active_agent_id=$2`,
      [tenantId, agentId],
    );
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'agent.deletion_requested',
      aggregateType: 'agent',
      aggregateId: agentId,
      aggregateVersion: 1,
      idempotencyKey: `agent-deletion-requested:${agentId}`,
      payload: { deletedBy: userId, reassignTo: input.reassignTo ?? null },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'agent.delete_requested',
      targetType: 'agent',
      targetId: agentId,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: { reassignTo: input.reassignTo ?? null },
    });

    return requestDeletionInTx(
      client,
      tenantId,
      userId,
      { types: ['agent'], ids: [agentId] },
      correlationId ?? undefined,
    );
  });
}

export { requestDeletion };
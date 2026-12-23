import type pg from 'pg';
import type { PersonaCardDTO, UpdatePersonaCardRequest } from '@pilgrim/contracts';
import { getPool, query, withTransaction } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import { AppError } from '../lib/errors.js';
import { appendEvent } from '../events/outbox.js';
import { writeAudit } from '../lib/audit.js';

export const DEFAULT_INVARIANTS = [
  '尊重用户自主权与可退出权',
  '区分事实、用户陈述、推断与模型生成',
  '不绕过权限与安全策略',
  '不泄露用户隐私与系统秘密',
];

interface PersonaRow {
  id: string;
  tenant_id: string;
  agent_id: string;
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
  created_at: Date;
  updated_at: Date;
  archived_at?: Date | null;
}

const PERSONA_COLUMNS = `id, tenant_id, agent_id, version, display_name, avatar_url, tagline, background,
  core_values, personality_traits, self_concept, speaking_style, boundaries, scene_tones,
  invariants, created_at, updated_at, archived_at`;

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asSceneTones(value: unknown): Record<string, string> {
  const obj = asObject(value);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) if (typeof v === 'string') out[k] = v;
  return out;
}

/** 人设卡所有字段（含头像、tagline）来自该版本快照本身；历史版本不回退到当前 agent 值。 */
function mapPersona(row: PersonaRow, fallbackAvatarUrl: string | null = null): PersonaCardDTO {
  return {
    agentId: row.agent_id,
    version: Number(row.version),
    name: row.display_name,
    avatarUrl: row.avatar_url ?? fallbackAvatarUrl ?? null,
    tagline: row.tagline ?? '',
    background: row.background ?? '',
    coreValues: asStringArray(row.core_values),
    personalityTraits: asStringArray(row.personality_traits),
    selfConcept: asStringArray(row.self_concept),
    speakingStyle: asObject(row.speaking_style),
    boundaries: asStringArray(row.boundaries),
    sceneTones: asSceneTones(row.scene_tones),
    invariants: asStringArray(row.invariants),
    updatedAt: new Date(row.updated_at).toISOString(),
    createdAt: new Date(row.created_at).toISOString(),
    archivedAt: row.archived_at ? new Date(row.archived_at).toISOString() : null,
  };
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return JSON.stringify(value);
  if (value && typeof value === 'object') {
    return JSON.stringify(Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))));
  }
  return JSON.stringify(value ?? null);
}

/** 仅基于已有快照字段生成可解释的修改摘要；不改变、不重写任何历史数据。 */
function describeChanges(previous: PersonaCardDTO | null, current: PersonaCardDTO): string {
  if (!previous) return '初始版本';
  const fields: Array<[string, unknown, unknown]> = [
    ['名称', previous.name, current.name],
    ['头像', previous.avatarUrl, current.avatarUrl],
    ['一句话签名', previous.tagline, current.tagline],
    ['角色背景', previous.background, current.background],
    ['核心价值观', previous.coreValues, current.coreValues],
    ['性格特征', previous.personalityTraits, current.personalityTraits],
    ['自我概念', previous.selfConcept, current.selfConcept],
    ['说话风格', previous.speakingStyle, current.speakingStyle],
    ['边界与雷区', previous.boundaries, current.boundaries],
    ['场景语气', previous.sceneTones, current.sceneTones],
  ];
  const changed = fields.filter(([, a, b]) => stable(a) !== stable(b)).map(([label]) => label);
  return changed.length ? `修改了：${changed.join('、')}` : '内容与本地上一个版本相同（例如从更早版本切换回同一内容）';
}

type Db = { query<T = any>(text: string, params?: unknown[]): Promise<{ rows: T[] }> };

async function loadAgentRow(db: Db, tenantId: string, agentId: string) {
  const { rows } = await db.query<{
    id: string;
    name: string;
    avatar_url: string | null;
    tagline: string | null;
    archived_at: Date | null;
    deleted_at: Date | null;
  }>(
    `SELECT id, name, avatar_url, tagline, archived_at, deleted_at
     FROM agents WHERE id=$1 AND tenant_id=$2`,
    [agentId, tenantId],
  );
  const a = rows[0];
  if (!a || a.deleted_at) throw new AppError('AGENT_NOT_FOUND', '伙伴不存在');
  return a;
}

async function currentPersonaRow(db: Db, tenantId: string, agentId: string, lock = false) {
  const { rows } = await db.query<PersonaRow>(
    `SELECT ${PERSONA_COLUMNS} FROM identity_snapshots
     WHERE tenant_id=$1 AND agent_id=$2 AND deleted_at IS NULL AND archived_at IS NULL
     ORDER BY version DESC LIMIT 1 ${lock ? 'FOR UPDATE' : ''}`,
    [tenantId, agentId],
  );
  return rows[0] ?? null;
}

export async function getPersonaCard(tenantId: string, agentId: string): Promise<PersonaCardDTO> {
  const agent = await loadAgentRow(getPool() as unknown as Db, tenantId, agentId);
  let row = await currentPersonaRow(getPool() as unknown as Db, tenantId, agentId);
  if (!row) {
    await query(
      `INSERT INTO identity_snapshots(id, tenant_id, agent_id, version, display_name, avatar_url, tagline, invariants)
       SELECT $1,$2,$3,1,$4,$5,$6,$7::jsonb
       WHERE NOT EXISTS (SELECT 1 FROM identity_snapshots WHERE agent_id=$3 AND version=1)
       ON CONFLICT (agent_id, version) DO NOTHING`,
      [newId(), tenantId, agentId, agent.name, agent.avatar_url, agent.tagline ?? '', JSON.stringify(DEFAULT_INVARIANTS)],
    );
    row = await currentPersonaRow(getPool() as unknown as Db, tenantId, agentId);
  }
  if (!row) throw AppError.notFound('人设卡不存在');
  return mapPersona(row, agent.avatar_url);
}

export async function listPersonaVersions(tenantId: string, agentId: string): Promise<PersonaCardDTO[]> {
  await loadAgentRow(getPool() as unknown as Db, tenantId, agentId);
  const { rows } = await query<PersonaRow>(
    `SELECT ${PERSONA_COLUMNS} FROM identity_snapshots
     WHERE tenant_id=$1 AND agent_id=$2 AND deleted_at IS NULL
     ORDER BY version DESC`,
    [tenantId, agentId],
  );
  // 历史版本严格使用各自快照的 avatar_url/tagline，不回退到当前 agent。
  const sortedAsc = [...rows].sort((a, b) => Number(a.version) - Number(b.version));
  const summaries = new Map<number, string>();
  let previous: PersonaCardDTO | null = null;
  for (const r of sortedAsc) {
    const dto = mapPersona(r);
    summaries.set(dto.version, describeChanges(previous, dto));
    previous = dto;
  }
  const currentVersion = sortedAsc.filter((r) => !r.archived_at).at(-1)?.version ?? sortedAsc.at(-1)?.version ?? null;
  return rows.map((r) => ({
    ...mapPersona(r),
    isCurrent: Number(r.version) === Number(currentVersion),
    changeSummary: summaries.get(Number(r.version)) ?? '初始版本',
  }));
}

export async function updatePersonaCard(
  tenantId: string,
  agentId: string,
  userId: string,
  input: UpdatePersonaCardRequest,
  correlationId?: string | null,
): Promise<PersonaCardDTO> {
  return withTransaction(async (client) => {
    const agent = await loadAgentRow(client, tenantId, agentId);
    if (agent.archived_at) throw new AppError('AGENT_ARCHIVED', '伙伴已归档，请先恢复后再编辑人设卡');
    const locked = await client.query<{ id: string }>(
      `SELECT id FROM agents WHERE id=$1 AND tenant_id=$2 FOR UPDATE`,
      [agentId, tenantId],
    );
    if (!locked.rows[0]) throw new AppError('AGENT_NOT_FOUND', '伙伴不存在');

    let current = await currentPersonaRow(client, tenantId, agentId, true);
    if (!current) {
      await client.query(
        `INSERT INTO identity_snapshots(id, tenant_id, agent_id, version, display_name, avatar_url, tagline, invariants)
         VALUES ($1,$2,$3,1,$4,$5,$6,$7::jsonb)`,
        [newId(), tenantId, agentId, agent.name, agent.avatar_url, agent.tagline ?? '', JSON.stringify(DEFAULT_INVARIANTS)],
      );
      current = await currentPersonaRow(client, tenantId, agentId, true);
    }
    if (!current) throw AppError.notFound('人设卡不存在');
    if (Number(current.version) !== input.expectedVersion) {
      throw AppError.conflict('VERSION_CONFLICT', '人设卡版本已变化，请刷新后重试', {
        currentVersion: Number(current.version),
      });
    }

    const nextName = input.name ?? current.display_name;
    if (input.name && input.name.trim().toLowerCase() !== current.display_name.trim().toLowerCase()) {
      const conflict = await client.query<{ id: string }>(
        `SELECT id FROM agents
         WHERE tenant_id=$1 AND id<>$2 AND lower(name)=lower($3)
           AND archived_at IS NULL AND deleted_at IS NULL
         LIMIT 1`,
        [tenantId, agentId, input.name.trim()],
      );
      if (conflict.rows[0]) throw new AppError('AGENT_NAME_CONFLICT', '已存在同名伙伴，请换一个名称');
    }

    const nextAvatar = input.avatarUrl !== undefined ? input.avatarUrl || null : agent.avatar_url;
    const nextTagline =
      input.tagline !== undefined ? (input.tagline ?? '') : current.tagline || agent.tagline || '';
    const nextBackground = input.background ?? current.background;
    const nextCoreValues = input.coreValues ?? asStringArray(current.core_values);
    const nextTraits = input.personalityTraits ?? asStringArray(current.personality_traits);
    const nextSelfConcept = input.selfConcept ?? asStringArray(current.self_concept);
    const nextSpeakingStyle = input.speakingStyle ?? asObject(current.speaking_style);
    const nextBoundaries = input.boundaries ?? asStringArray(current.boundaries);
    const nextSceneTones = input.sceneTones ?? asSceneTones(current.scene_tones);
    const invariants = asStringArray(current.invariants);
    const newVersion = Number(current.version) + 1;
    const newSnapshotId = newId();

    const inserted = await client.query<PersonaRow>(
      `INSERT INTO identity_snapshots(
         id, tenant_id, agent_id, version, display_name, avatar_url, tagline, background,
         core_values, personality_traits, self_concept, speaking_style, boundaries,
         scene_tones, invariants
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb,$12::jsonb,$13::jsonb,$14::jsonb,$15::jsonb)
       RETURNING ${PERSONA_COLUMNS}`,
      [
        newSnapshotId,
        tenantId,
        agentId,
        newVersion,
        nextName,
        nextAvatar,
        nextTagline,
        nextBackground,
        JSON.stringify(nextCoreValues),
        JSON.stringify(nextTraits),
        JSON.stringify(nextSelfConcept),
        JSON.stringify(nextSpeakingStyle),
        JSON.stringify(nextBoundaries),
        JSON.stringify(nextSceneTones),
        JSON.stringify(invariants),
      ],
    );
    await client.query(
      `UPDATE agents SET name=$3, avatar_url=$4, tagline=$5 WHERE id=$1 AND tenant_id=$2`,
      [agentId, tenantId, nextName, nextAvatar, nextTagline],
    );
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'identity.updated',
      aggregateType: 'identity_snapshot',
      aggregateId: newSnapshotId,
      aggregateVersion: newVersion,
      idempotencyKey: `identity-updated:${newVersion}:${agentId}`,
      payload: { version: newVersion, displayName: nextName, source: 'persona_card' },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'persona_card.update',
      targetType: 'agent',
      targetId: agentId,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: { version: newVersion },
    });
    return mapPersona(inserted.rows[0]!);
  });
}

export async function rollbackPersonaCard(
  tenantId: string,
  agentId: string,
  userId: string,
  toVersion: number,
  expectedVersion: number | undefined,
  correlationId?: string | null,
): Promise<PersonaCardDTO> {
  return withTransaction(async (client) => {
    const agent = await loadAgentRow(client, tenantId, agentId);
    if (agent.archived_at) throw new AppError('AGENT_ARCHIVED', '伙伴已归档，请先恢复后再回滚人设卡');
    await client.query(`SELECT id FROM agents WHERE id=$1 AND tenant_id=$2 FOR UPDATE`, [agentId, tenantId]);
    const current = await currentPersonaRow(client, tenantId, agentId, true);
    if (!current) throw AppError.notFound('人设卡不存在');
    if (expectedVersion !== undefined && Number(current.version) !== expectedVersion) {
      throw AppError.conflict('VERSION_CONFLICT', '人设卡版本已变化，请刷新后重试', {
        currentVersion: Number(current.version),
      });
    }
    const targetRes = await client.query<PersonaRow>(
      `SELECT ${PERSONA_COLUMNS} FROM identity_snapshots
       WHERE tenant_id=$1 AND agent_id=$2 AND version=$3 AND deleted_at IS NULL FOR UPDATE`,
      [tenantId, agentId, toVersion],
    );
    const target = targetRes.rows[0];
    if (!target) throw AppError.notFound('目标人设卡版本不存在');
    if (target.archived_at) {
      throw AppError.conflict('PERSONA_VERSION_ARCHIVED', '该人设卡版本已归档，请先恢复归档后再切换');
    }

    // 回滚与更新同口径：目标名称不得与其它活跃伙伴重名（锁内校验）。
    const conflict = await client.query<{ id: string }>(
      `SELECT id FROM agents
       WHERE tenant_id=$1 AND id<>$2 AND lower(name)=lower($3)
         AND archived_at IS NULL AND deleted_at IS NULL
       LIMIT 1`,
      [tenantId, agentId, target.display_name],
    );
    if (conflict.rows[0]) throw new AppError('AGENT_NAME_CONFLICT', '已存在同名伙伴，无法回滚到该版本');

    // 回滚也生成新版本，保留完整历史；不变量始终沿用当前（只读不可被旧版本覆盖）。
    const invariants = asStringArray(current.invariants);
    const targetAvatar = target.avatar_url ?? null;
    const newVersion = Number(current.version) + 1;
    const newSnapshotId = newId();
    const inserted = await client.query<PersonaRow>(
      `INSERT INTO identity_snapshots(
         id, tenant_id, agent_id, version, display_name, avatar_url, tagline, background,
         core_values, personality_traits, self_concept, speaking_style, boundaries,
         scene_tones, invariants
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb,$12::jsonb,$13::jsonb,$14::jsonb,$15::jsonb)
       RETURNING ${PERSONA_COLUMNS}`,
      [
        newSnapshotId,
        tenantId,
        agentId,
        newVersion,
        target.display_name,
        targetAvatar,
        target.tagline ?? '',
        target.background ?? '',
        JSON.stringify(asStringArray(target.core_values)),
        JSON.stringify(asStringArray(target.personality_traits)),
        JSON.stringify(asStringArray(target.self_concept)),
        JSON.stringify(asObject(target.speaking_style)),
        JSON.stringify(asStringArray(target.boundaries)),
        JSON.stringify(asSceneTones(target.scene_tones)),
        JSON.stringify(invariants),
      ],
    );
    await client.query(
      `UPDATE agents SET name=$3, avatar_url=$4, tagline=$5 WHERE id=$1 AND tenant_id=$2`,
      [agentId, tenantId, target.display_name, targetAvatar, target.tagline ?? ''],
    );
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'identity.updated',
      aggregateType: 'identity_snapshot',
      aggregateId: newSnapshotId,
      aggregateVersion: newVersion,
      idempotencyKey: `identity-updated:${newVersion}:${agentId}`,
      payload: { version: newVersion, displayName: target.display_name, source: 'persona_rollback', toVersion },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'persona_card.rollback',
      targetType: 'agent',
      targetId: agentId,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: { version: newVersion, toVersion },
    });
    return mapPersona(inserted.rows[0]!);
  });
}

/** 归档/恢复归档：只改变版本可追溯状态，不删除正文、不回滚当前使用版本、不触碰记忆/关系/成长。 */
export async function archivePersonaVersion(
  tenantId: string,
  agentId: string,
  userId: string,
  version: number,
  archived: boolean,
  expectedVersion: number | undefined,
  correlationId?: string | null,
): Promise<PersonaCardDTO> {
  return withTransaction(async (client) => {
    const agent = await loadAgentRow(client, tenantId, agentId);
    if (agent.archived_at) throw new AppError('AGENT_ARCHIVED', '伙伴已归档，请先恢复后再管理人设卡版本');
    await client.query(`SELECT id FROM agents WHERE id=$1 AND tenant_id=$2 FOR UPDATE`, [agentId, tenantId]);
    const current = await currentPersonaRow(client, tenantId, agentId, true);
    if (!current) throw AppError.notFound('人设卡不存在');
    if (expectedVersion !== undefined && Number(current.version) !== expectedVersion) {
      throw AppError.conflict('VERSION_CONFLICT', '人设卡版本已变化，请刷新后重试', {
        currentVersion: Number(current.version),
      });
    }
    const snapRes = await client.query<PersonaRow>(
      `SELECT ${PERSONA_COLUMNS} FROM identity_snapshots
       WHERE tenant_id=$1 AND agent_id=$2 AND version=$3 AND deleted_at IS NULL FOR UPDATE`,
      [tenantId, agentId, version],
    );
    const snap = snapRes.rows[0];
    if (!snap) throw AppError.notFound('人设卡版本不存在');
    if (archived && Number(snap.version) === Number(current.version)) {
      throw AppError.conflict('PERSONA_VERSION_IN_USE', '当前使用版本不能归档，请先切换到其他版本');
    }
    if (Boolean(snap.archived_at) === archived) {
      const mapped = mapPersona(snap);
      return mapped;
    }
    const updated = await client.query<PersonaRow>(
      `UPDATE identity_snapshots SET archived_at=$4, updated_at=now()
       WHERE tenant_id=$1 AND agent_id=$2 AND version=$3 AND deleted_at IS NULL
       RETURNING ${PERSONA_COLUMNS}`,
      [tenantId, agentId, version, archived ? new Date() : null],
    );
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: archived ? 'persona_card.archive' : 'persona_card.unarchive',
      targetType: 'agent',
      targetId: agentId,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: { version },
    });
    return mapPersona(updated.rows[0]!);
  });
}

/** 服务端引用检查：当前版本、历史上下文包、成长记录与反思证据引用任一存在即拒绝删除。 */
async function personaVersionReferenceCounts(
  db: Db,
  tenantId: string,
  agentId: string,
  snapshotId: string,
  version: number,
): Promise<{ contextPackages: number; growthActivities: number; reflectionProposals: number }> {
  const snapshotRef = `identity_snapshot:${snapshotId}`;
  const versionRef = `identity:${agentId}:v${version}`;
  const c = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM context_packages
     WHERE tenant_id=$1 AND agent_id=$2 AND (package::text LIKE $3 OR package::text LIKE $4)`,
    [tenantId, agentId, `%${snapshotRef}%`, `%${versionRef}%`],
  );
  const g = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM growth_activities
     WHERE tenant_id=$1 AND agent_id=$2 AND (evidence_refs::text LIKE $3 OR evidence_refs::text LIKE $4)`,
    [tenantId, agentId, `%${snapshotId}%`, `%${versionRef}%`],
  );
  const r = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM reflection_proposals
     WHERE tenant_id=$1 AND agent_id=$2
       AND (evidence_refs::text LIKE $3 OR evidence_refs::text LIKE $4 OR result_ref::text LIKE $5 OR result_ref::text LIKE $6)`,
    [tenantId, agentId, `%${snapshotId}%`, `%${versionRef}%`, `%${snapshotId}%`, `%${versionRef}%`],
  );
  return {
    contextPackages: Number(c.rows[0]?.n ?? 0),
    growthActivities: Number(g.rows[0]?.n ?? 0),
    reflectionProposals: Number(r.rows[0]?.n ?? 0),
  };
}

/** 软删除历史版本；不做硬删除、不触碰记忆/关系/成长；引用检查与并发校验在锁内完成。 */
export async function deletePersonaVersion(
  tenantId: string,
  agentId: string,
  userId: string,
  version: number,
  expectedVersion: number | undefined,
  correlationId?: string | null,
): Promise<{ version: number; deleted: true; recoverable: false }> {
  return withTransaction(async (client) => {
    const agent = await loadAgentRow(client, tenantId, agentId);
    if (agent.archived_at) throw new AppError('AGENT_ARCHIVED', '伙伴已归档，请先恢复后再管理人设卡版本');
    await client.query(`SELECT id FROM agents WHERE id=$1 AND tenant_id=$2 FOR UPDATE`, [agentId, tenantId]);
    const current = await currentPersonaRow(client, tenantId, agentId, true);
    if (!current) throw AppError.notFound('人设卡不存在');
    if (expectedVersion !== undefined && Number(current.version) !== expectedVersion) {
      throw AppError.conflict('VERSION_CONFLICT', '人设卡版本已变化，请刷新后重试', {
        currentVersion: Number(current.version),
      });
    }
    const snapRes = await client.query<PersonaRow>(
      `SELECT ${PERSONA_COLUMNS} FROM identity_snapshots
       WHERE tenant_id=$1 AND agent_id=$2 AND version=$3 AND deleted_at IS NULL FOR UPDATE`,
      [tenantId, agentId, version],
    );
    const snap = snapRes.rows[0];
    if (!snap) throw AppError.notFound('人设卡版本不存在');
    if (Number(snap.version) === Number(current.version)) {
      throw AppError.conflict('PERSONA_VERSION_IN_USE', '当前使用版本不能删除，请先切换到其他版本');
    }
    const refs = await personaVersionReferenceCounts(client, tenantId, agentId, snap.id, version);
    if (refs.contextPackages + refs.growthActivities + refs.reflectionProposals > 0) {
      throw AppError.conflict(
        'PERSONA_VERSION_REFERENCED',
        '该人设卡版本仍被历史上下文、成长记录或反思引用，不能删除；请改为归档以保留可追溯性',
        { references: refs },
      );
    }
    await client.query(
      `UPDATE identity_snapshots SET deleted_at=now(), updated_at=now()
       WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL`,
      [tenantId, snap.id],
    );
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'persona_card.delete_version',
      targetType: 'agent',
      targetId: agentId,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: { version, softDelete: true },
    });
    return { version, deleted: true as const, recoverable: false as const };
  });
}

import type pg from 'pg';
import type { PreferenceInput } from '@pilgrim/contracts';
import { query, withTransaction } from '../db/pool.js';
import { newId, isUuid } from '../lib/ids.js';
import { AppError } from '../lib/errors.js';
import { appendEvent } from '../events/outbox.js';
import { writeAudit } from '../lib/audit.js';
import { pageParams, slicePage } from '../lib/pagination.js';
import {
  computePreferenceProfileKey,
  detectTemporaryPreferenceOverride,
  normalizePreferenceInput,
  normalizePreferenceText,
  nextPreferenceVersionNo,
  renderPreferenceContextText,
  selectPreferencesForContext,
  PREFERENCE_CONTEXT_MAX_CHARS,
  type PreferenceCandidate,
  type PreferenceCategory,
  type PreferenceScopeKind,
} from './preference-rules.js';

type TxClient = pg.PoolClient;
interface QueryRunner {
  query<T extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params?: unknown[]): Promise<pg.QueryResult<T>>;
}

export interface PreferenceVersionRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  user_id: string;
  profile_id: string;
  version_no: number;
  statement: string;
  normalized_claims: unknown;
  category: string;
  scope_kind: string;
  scope_key: string | null;
  explicit_request: boolean;
  source_kind: string;
  source_feedback_id: string | null;
  source_proposal_id: string | null;
  confidence: number;
  status: string;
  created_at: Date | string;
  superseded_at: Date | string | null;
}

export interface PreferenceProfileRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  user_id: string;
  profile_key: string;
  category: string;
  state: string;
  current_version_no: number;
  created_at: Date | string;
  updated_at: Date | string;
}

function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? new Date(0).toISOString() : d.toISOString();
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : [];
}

function mapVersion(r: PreferenceVersionRow) {
  return {
    id: r.id,
    versionNo: Number(r.version_no),
    statement: r.statement,
    normalizedClaims: asStringArray(r.normalized_claims),
    category: r.category as PreferenceCategory,
    scopeKind: r.scope_kind as PreferenceScopeKind,
    scopeKey: r.scope_key,
    explicitRequest: r.explicit_request === true,
    sourceKind: r.source_kind as 'feedback' | 'explicit_request' | 'manual' | 'rollback',
    sourceFeedbackId: r.source_feedback_id,
    sourceProposalId: r.source_proposal_id,
    confidence: Number(r.confidence),
    status: r.status as 'active' | 'superseded' | 'retracted',
    createdAt: iso(r.created_at) ?? new Date(0).toISOString(),
    supersededAt: iso(r.superseded_at),
  };
}

async function readProfileDTO(
  client: QueryRunner,
  tenantId: string,
  agentId: string,
  userId: string,
  profileId: string,
) {
  const pRes = await client.query<PreferenceProfileRow>(
    `SELECT id, tenant_id, agent_id, user_id, profile_key, category, state, current_version_no, created_at, updated_at
     FROM preference_profiles
     WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4`,
    [profileId, tenantId, agentId, userId],
  );
  const p = pRes.rows[0];
  if (!p) throw new AppError('PREFERENCE_NOT_FOUND', '偏好不存在');
  const vRes = await client.query<PreferenceVersionRow>(
    `SELECT id, tenant_id, agent_id, user_id, profile_id, version_no, statement, normalized_claims,
            category, scope_kind, scope_key, explicit_request, source_kind, source_feedback_id,
            source_proposal_id, confidence, status, created_at, superseded_at
     FROM preference_versions
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND profile_id=$4
     ORDER BY version_no DESC`,
    [tenantId, agentId, userId, profileId],
  );
  const versions = vRes.rows.map(mapVersion);
  const current =
    p.state === 'active' ? versions.find((v) => v.status === 'active' && v.versionNo === Number(p.current_version_no)) ?? null : null;
  return {
    id: p.id,
    profileKey: p.profile_key,
    category: p.category as PreferenceCategory,
    state: p.state as 'active' | 'retracted',
    currentVersionNo: Number(p.current_version_no),
    createdAt: iso(p.created_at) ?? new Date(0).toISOString(),
    updatedAt: iso(p.updated_at) ?? new Date(0).toISOString(),
    currentVersion: current,
    versions,
  };
}

export async function loadProfileHistory(
  tenantId: string,
  agentId: string,
  userId: string,
  profileId: string,
) {
  if (!isUuid(profileId)) throw new AppError('PREFERENCE_NOT_FOUND', '偏好不存在');
  return readProfileDTO({ query: query as unknown as QueryRunner['query'] }, tenantId, agentId, userId, profileId);
}

export async function loadProfileHistoryInTx(
  client: TxClient,
  tenantId: string,
  agentId: string,
  userId: string,
  profileId: string,
) {
  if (!isUuid(profileId)) throw new AppError('PREFERENCE_NOT_FOUND', '偏好不存在');
  return readProfileDTO(client as unknown as QueryRunner, tenantId, agentId, userId, profileId);
}

export async function listPreferenceProfiles(
  tenantId: string,
  agentId: string,
  userId: string,
  filter: { state?: string; limit?: number; cursor?: string } = {},
) {
  const state = filter.state === 'all' ? 'all' : 'active';
  const page = pageParams(filter.limit, filter.cursor, 50);
  const params: unknown[] = [tenantId, agentId, userId];
  let stateClause = '';
  if (state === 'active') stateClause = ` AND state='active'`;
  else if (filter.state && filter.state !== 'active' && filter.state !== 'all') {
    throw AppError.validation('state 仅支持 active 或 all');
  }
  const { rows } = await query<PreferenceProfileRow>(
    `SELECT id, tenant_id, agent_id, user_id, profile_key, category, state, current_version_no, created_at, updated_at
     FROM preference_profiles
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3${stateClause}
     ORDER BY updated_at DESC, id ASC
     LIMIT ${page.limit + 1} OFFSET ${page.offset}`,
    params,
  );
  const pageRows = rows.slice(0, page.limit);
  const ids = pageRows.map((r) => r.id);
  const versionsByProfile = new Map<string, ReturnType<typeof mapVersion>[]>();
  if (ids.length > 0) {
    const vRes = await query<PreferenceVersionRow>(
      `SELECT id, tenant_id, agent_id, user_id, profile_id, version_no, statement, normalized_claims,
              category, scope_kind, scope_key, explicit_request, source_kind, source_feedback_id,
              source_proposal_id, confidence, status, created_at, superseded_at
       FROM preference_versions
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND profile_id = ANY($4::uuid[])
       ORDER BY profile_id, version_no DESC`,
      [tenantId, agentId, userId, ids],
    );
    for (const r of vRes.rows) {
      const list = versionsByProfile.get(r.profile_id) ?? [];
      list.push(mapVersion(r));
      versionsByProfile.set(r.profile_id, list);
    }
  }
  const items = pageRows.map((p) => {
    const versions = versionsByProfile.get(p.id) ?? [];
    const current =
      p.state === 'active'
        ? versions.find((v) => v.status === 'active' && v.versionNo === Number(p.current_version_no)) ?? null
        : null;
    return {
      id: p.id,
      profileKey: p.profile_key,
      category: p.category as PreferenceCategory,
      state: p.state as 'active' | 'retracted',
      currentVersionNo: Number(p.current_version_no),
      createdAt: iso(p.created_at) ?? new Date(0).toISOString(),
      updatedAt: iso(p.updated_at) ?? new Date(0).toISOString(),
      currentVersion: current,
      versions,
    };
  });
  const sliced = slicePage(items, page.limit, page.offset, rows.length);
  return sliced;
}

/** 只读查询：当前 owner/agent/user 的 active 偏好版本候选（未做场合过滤）。 */
export async function listActivePreferenceVersionsForContext(
  tenantId: string,
  agentId: string,
  userId: string,
  conversationId: string,
  latestUserText: string,
  conversationTitle: string,
): Promise<PreferenceCandidate[]> {
  const { rows } = await query<
    PreferenceVersionRow & { profile_key: string; profile_state: string; profile_updated_at: Date | string }
  >(
    `SELECT v.id, v.tenant_id, v.agent_id, v.user_id, v.profile_id, v.version_no, v.statement,
            v.normalized_claims, v.category, v.scope_kind, v.scope_key, v.explicit_request,
            v.source_kind, v.source_feedback_id, v.source_proposal_id, v.confidence, v.status,
            v.created_at, v.superseded_at, p.profile_key, p.state AS profile_state,
            p.updated_at AS profile_updated_at
     FROM preference_versions v
     JOIN preference_profiles p
       ON p.id=v.profile_id AND p.tenant_id=v.tenant_id AND p.agent_id=v.agent_id AND p.user_id=v.user_id
     WHERE v.tenant_id=$1 AND v.agent_id=$2 AND v.user_id=$3
       AND p.state='active' AND v.status='active'
     ORDER BY v.explicit_request DESC, p.updated_at DESC, v.created_at DESC, p.id ASC`,
    [tenantId, agentId, userId],
  );
  // 说明：conversationId/latestUserText/conversationTitle 在纯函数 selectPreferencesForContext 中使用，
  // 此查询只负责 owner/agent 隔离与 active 过滤，避免把“全量偏好”交给调用方自行猜范围。
  void conversationId;
  void latestUserText;
  void conversationTitle;
  return rows.map((r) => ({
    id: r.id,
    profileId: r.profile_id,
    profileKey: r.profile_key,
    versionNo: Number(r.version_no),
    statement: r.statement,
    normalizedClaims: asStringArray(r.normalized_claims),
    category: r.category as PreferenceCategory,
    scopeKind: r.scope_kind as PreferenceScopeKind,
    scopeKey: r.scope_key,
    explicitRequest: r.explicit_request === true,
    sourceKind: r.source_kind,
    confidence: Number(r.confidence),
    createdAt: iso(r.created_at) ?? new Date(0).toISOString(),
    updatedAt: iso(r.profile_updated_at) ?? iso(r.created_at) ?? new Date(0).toISOString(),
    profileState: r.profile_state as 'active' | 'retracted',
    versionStatus: r.status as 'active' | 'superseded' | 'retracted',
  }));
}

/**
 * 供上下文 builder 使用：读取 active 版本 + 关系卡沟通设置（legacy）→ 纯函数过滤/排序/裁剪 → 渲染文本与 refs。
 * 普通聊天与主动分享共用同一选择器；关系卡沟通设置不伪装成 M13 审批偏好记录。
 */
export async function buildPreferenceContextForConversation(params: {
  tenantId: string;
  agentId: string;
  userId: string;
  conversationId: string;
  latestUserText: string;
  conversationTitle: string;
  sceneText?: string | null;
  hasImage?: boolean;
  scenario?: string;
  maxChars?: number;
}): Promise<{
  selected: PreferenceCandidate[];
  refs: string[];
  text: string;
  legacyLines: string[];
  legacyRefs: string[];
  temporaryOverride: ReturnType<typeof detectTemporaryPreferenceOverride>;
}> {
  const candidates = await listActivePreferenceVersionsForContext(
    params.tenantId,
    params.agentId,
    params.userId,
    params.conversationId,
    params.latestUserText,
    params.conversationTitle,
  );
  const selected = selectPreferencesForContext(
    candidates,
    {
      conversationId: params.conversationId,
      conversationTitle: params.conversationTitle,
      latestUserText: params.latestUserText,
      sceneText: params.sceneText,
      hasImage: params.hasImage,
      scenario: params.scenario,
    },
    { maxChars: params.maxChars ?? PREFERENCE_CONTEXT_MAX_CHARS },
  );
  const legacyLines: string[] = [];
  const legacyRefs: string[] = [];
  try {
    const rel = await query<{ id: string; communication_preferences: Record<string, unknown> | null }>(
      `SELECT id, communication_preferences FROM relationship_states
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 LIMIT 1`,
      [params.tenantId, params.agentId, params.userId],
    );
    const row = rel.rows[0];
    if (row?.communication_preferences && typeof row.communication_preferences === 'object') {
      const entries = Object.entries(row.communication_preferences)
        .map(([k, v]) => {
          const value = typeof v === 'string' ? v.trim() : Array.isArray(v) ? v.map(String).join('、') : '';
          return value ? `${k}: ${value}` : '';
        })
        .filter(Boolean)
        .slice(0, 6);
      if (entries.length > 0) {
        legacyRefs.push(`relationship_state:${row.id}:communication_preferences`);
        legacyLines.push(
          `[关系卡沟通设置 | 旧版来源，非 M13 审批偏好；仅在未冲突时参考] ${entries.join('；')}`,
        );
      }
    }
  } catch {
    // 关系卡沟通设置属可选旧来源，读取失败不阻断 M13 已批准偏好。
  }
  const temporaryOverride = detectTemporaryPreferenceOverride(params.latestUserText);
  return {
    selected,
    refs: selected.map((s) => s.id),
    text: renderPreferenceContextText(selected),
    legacyLines,
    legacyRefs,
    temporaryOverride,
  };
}

export interface PreferenceProposalDraft {
  profileId: string | null;
  profileKey: string;
  baseVersionNo: number;
  previousStatement: string | null;
  currentActiveExplicit: boolean | null;
  normalized: ReturnType<typeof normalizePreferenceInput>;
}

/**
 * 在提交反馈/纠正提案时解析目标 profile：
 * - 指定 profileId 时必须属于当前 tenant/agent/user；
 * - 未指定时由服务端按规范化 category+scope+主题文本计算 SHA-256 profile_key；
 * - 记录 baseVersionNo / previousStatement 供提案展示与批准时乐观校验。
 */
export async function resolvePreferenceSubmissionInTx(
  client: TxClient,
  tenantId: string,
  agentId: string,
  userId: string,
  input: PreferenceInput,
): Promise<PreferenceProposalDraft> {
  const normalized = normalizePreferenceInput({
    statement: input.statement,
    category: input.category,
    scopeKind: input.scopeKind,
    scopeKey: input.scopeKey ?? null,
  });
  let profile: PreferenceProfileRow | undefined;
  let profileKey: string;
  if (input.profileId) {
    if (!isUuid(input.profileId)) throw AppError.validation('profileId 非法');
    const res = await client.query<PreferenceProfileRow>(
      `SELECT id, tenant_id, agent_id, user_id, profile_key, category, state, current_version_no, created_at, updated_at
       FROM preference_profiles
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4`,
      [input.profileId, tenantId, agentId, userId],
    );
    profile = res.rows[0];
    if (!profile) throw new AppError('PREFERENCE_NOT_FOUND', '偏好不存在');
    profileKey = profile.profile_key;
  } else {
    const topicText =
      typeof input.previousStatement === 'string' && input.previousStatement.trim().length > 0
        ? input.previousStatement
        : normalized.statement;
    profileKey = computePreferenceProfileKey({
      category: normalized.category,
      scopeKind: normalized.scopeKind,
      scopeKey: normalized.scopeKey,
      topicText,
    });
    const res = await client.query<PreferenceProfileRow>(
      `SELECT id, tenant_id, agent_id, user_id, profile_key, category, state, current_version_no, created_at, updated_at
       FROM preference_profiles
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND profile_key=$4`,
      [tenantId, agentId, userId, profileKey],
    );
    profile = res.rows[0];
  }
  if (!profile) {
    const previousStatement =
      typeof input.previousStatement === 'string' && input.previousStatement.trim().length > 0
        ? input.previousStatement.trim()
        : null;
    return {
      profileId: null,
      profileKey,
      baseVersionNo: 0,
      previousStatement,
      currentActiveExplicit: null,
      normalized,
    };
  }
  const activeRes = await client.query<{ id: string; statement: string; explicit_request: boolean }>(
    `SELECT id, statement, explicit_request FROM preference_versions
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND profile_id=$4 AND status='active'
     LIMIT 1`,
    [tenantId, agentId, userId, profile.id],
  );
  const active = activeRes.rows[0];
  return {
    profileId: profile.id,
    profileKey,
    baseVersionNo: Number(profile.current_version_no),
    previousStatement:
      active?.statement ??
      (typeof input.previousStatement === 'string' && input.previousStatement.trim().length > 0
        ? input.previousStatement.trim()
        : null),
    currentActiveExplicit: active ? active.explicit_request === true : null,
    normalized,
  };
}

export interface PreferenceProposalLike {
  id: string;
  proposed_patch: Record<string, unknown>;
  confidence?: number | string | null;
  evidence_refs?: string[] | null;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

async function resolveFeedbackSourceInTx(
  client: TxClient,
  tenantId: string,
  agentId: string,
  userId: string,
  proposalId: string,
  patch: Record<string, unknown>,
): Promise<string | null> {
  const linked = await client.query<{ id: string; status: string; message_deleted: Date | null; conversation_deleted: Date | null }>(
    `SELECT f.id, f.status, m.deleted_at AS message_deleted, c.deleted_at AS conversation_deleted
     FROM message_feedback f
     JOIN messages m ON m.id=f.message_id AND m.tenant_id=f.tenant_id
     JOIN conversations c ON c.id=f.conversation_id AND c.tenant_id=f.tenant_id
     WHERE f.tenant_id=$1 AND f.agent_id=$2 AND f.user_id=$3 AND f.proposal_id=$4
     ORDER BY f.created_at DESC LIMIT 1`,
    [tenantId, agentId, userId, proposalId],
  );
  const patchFeedbackId = str(patch.feedbackId);
  let feedbackRow = linked.rows[0];
  if (!feedbackRow && patchFeedbackId && isUuid(patchFeedbackId)) {
    const byPatch = await client.query<{
      id: string;
      status: string;
      message_deleted: Date | null;
      conversation_deleted: Date | null;
    }>(
      `SELECT f.id, f.status, m.deleted_at AS message_deleted, c.deleted_at AS conversation_deleted
       FROM message_feedback f
       JOIN messages m ON m.id=f.message_id AND m.tenant_id=f.tenant_id
       JOIN conversations c ON c.id=f.conversation_id AND c.tenant_id=f.tenant_id
       WHERE f.id=$1 AND f.tenant_id=$2 AND f.agent_id=$3 AND f.user_id=$4`,
      [patchFeedbackId, tenantId, agentId, userId],
    );
    feedbackRow = byPatch.rows[0];
  }
  if (!feedbackRow && patchFeedbackId) {
    throw new AppError('PREFERENCE_SOURCE_INVALID', '来源反馈已失效，提案不可应用');
  }
  if (!feedbackRow) return null;
  if (feedbackRow.status === 'rejected' || feedbackRow.status === 'skipped' || feedbackRow.message_deleted || feedbackRow.conversation_deleted) {
    throw new AppError('PREFERENCE_SOURCE_INVALID', '来源反馈已失效，提案不可应用');
  }
  return feedbackRow.id;
}

/**
 * 提案批准事务内应用 preference 提案：锁/建 profile、校验 baseVersionNo 与明确保护，
 * 旧 active -> superseded、新版本 active、更新 profile、写事件/审计并同步来源反馈。
 */
export async function applyPreferenceProposalInTx(
  client: TxClient,
  tenantId: string,
  agentId: string,
  userId: string,
  proposal: PreferenceProposalLike,
  correlationId?: string | null,
): Promise<string> {
  const patch = (proposal.proposed_patch ?? {}) as Record<string, unknown>;
  const normalized = normalizePreferenceInput({
    statement: str(patch.statement) ?? '',
    category: str(patch.category) ?? '',
    scopeKind: str(patch.scopeKind) ?? '',
    scopeKey: (patch.scopeKey as string | null | undefined) ?? null,
  });
  const explicitRequest = patch.explicitRequest === true;
  const baseVersionNo = Number(patch.baseVersionNo ?? 0);
  if (!Number.isInteger(baseVersionNo) || baseVersionNo < 0) {
    throw AppError.validation('偏好提案缺少合法的 baseVersionNo');
  }
  const sourceFeedbackId = await resolveFeedbackSourceInTx(client, tenantId, agentId, userId, proposal.id, patch);

  const requestedProfileId = str(patch.profileId);
  let profile: PreferenceProfileRow | undefined;
  let profileKey: string;
  if (requestedProfileId) {
    if (!isUuid(requestedProfileId)) throw AppError.validation('profileId 非法');
    const res = await client.query<PreferenceProfileRow>(
      `SELECT id, tenant_id, agent_id, user_id, profile_key, category, state, current_version_no, created_at, updated_at
       FROM preference_profiles
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4 FOR UPDATE`,
      [requestedProfileId, tenantId, agentId, userId],
    );
    profile = res.rows[0];
    if (!profile) throw new AppError('PREFERENCE_NOT_FOUND', '偏好不存在');
    profileKey = profile.profile_key;
  } else {
    const previousStatement = str(patch.previousStatement);
    const topicText = previousStatement ?? normalized.statement;
    profileKey = computePreferenceProfileKey({
      category: normalized.category,
      scopeKind: normalized.scopeKind,
      scopeKey: normalized.scopeKey,
      topicText,
    });
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `preference-profile:${tenantId}:${agentId}:${userId}:${profileKey}`,
    ]);
    const res = await client.query<PreferenceProfileRow>(
      `SELECT id, tenant_id, agent_id, user_id, profile_key, category, state, current_version_no, created_at, updated_at
       FROM preference_profiles
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND profile_key=$4 FOR UPDATE`,
      [tenantId, agentId, userId, profileKey],
    );
    profile = res.rows[0];
    if (!profile) {
      if (baseVersionNo !== 0) {
        throw AppError.conflict('PREFERENCE_VERSION_CONFLICT', '偏好版本已变化，提案已失效，请重新发起', {
          currentVersionNo: 0,
          baseVersionNo,
        });
      }
      const newProfileId = newId();
      const inserted = await client.query<PreferenceProfileRow>(
        `INSERT INTO preference_profiles(
           id, tenant_id, agent_id, user_id, profile_key, category, state, current_version_no
         ) VALUES ($1,$2,$3,$4,$5,$6,'active',0)
         RETURNING id, tenant_id, agent_id, user_id, profile_key, category, state, current_version_no, created_at, updated_at`,
        [newProfileId, tenantId, agentId, userId, profileKey, normalized.category],
      );
      profile = inserted.rows[0]!;
    }
  }

  if (Number(profile.current_version_no) !== baseVersionNo) {
    throw AppError.conflict('PREFERENCE_VERSION_CONFLICT', '偏好版本已变化，提案已失效，请重新发起', {
      currentVersionNo: Number(profile.current_version_no),
      baseVersionNo,
    });
  }

  const activeRes = await client.query<{
    id: string;
    version_no: number;
    explicit_request: boolean;
    statement: string;
  }>(
    `SELECT id, version_no, explicit_request, statement FROM preference_versions
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND profile_id=$4 AND status='active'
     FOR UPDATE`,
    [tenantId, agentId, userId, profile.id],
  );
  const active = activeRes.rows[0] ?? null;
  if (active?.explicit_request === true && explicitRequest === false) {
    throw AppError.conflict('PREFERENCE_EXPLICIT_PROTECTED', '当前偏好为明确请求，非明确请求提案不能覆盖；请先撤回或提交新的明确请求', {
      profileId: profile.id,
      currentVersionNo: Number(profile.current_version_no),
    });
  }

  const nextVersionNo = nextPreferenceVersionNo(Number(profile.current_version_no));
  if (active) {
    await client.query(
      `UPDATE preference_versions SET status='superseded', superseded_at=now()
       WHERE id=$1 AND tenant_id=$2 AND status='active'`,
      [active.id, tenantId],
    );
  }
  const versionId = newId();
  const confidenceRaw = Number(proposal.confidence ?? 0.7);
  const confidence = Number.isFinite(confidenceRaw) ? Math.min(1, Math.max(0, confidenceRaw)) : 0.7;
  await client.query(
    `INSERT INTO preference_versions(
       id, tenant_id, agent_id, user_id, profile_id, version_no, statement, normalized_claims,
       category, scope_kind, scope_key, explicit_request, source_kind, source_feedback_id,
       source_proposal_id, confidence, status
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,$15,$16,'active')`,
    [
      versionId,
      tenantId,
      agentId,
      userId,
      profile.id,
      nextVersionNo,
      normalized.statement,
      JSON.stringify(normalized.normalizedClaims),
      normalized.category,
      normalized.scopeKind,
      normalized.scopeKey,
      explicitRequest,
      explicitRequest ? 'explicit_request' : 'feedback',
      sourceFeedbackId,
      proposal.id,
      confidence,
    ],
  );
  await client.query(
    `UPDATE preference_profiles
     SET state='active', category=$3, current_version_no=$4, updated_at=now()
     WHERE id=$1 AND tenant_id=$2`,
    [profile.id, tenantId, normalized.category, nextVersionNo],
  );

  if (sourceFeedbackId) {
    await client.query(
      `UPDATE message_feedback
       SET status='applied', applied_at=COALESCE(applied_at, now()),
           applied_refs = CASE WHEN applied_refs ? $3 THEN applied_refs ELSE applied_refs || to_jsonb($3::text) END
       WHERE id=$1 AND tenant_id=$2`,
      [sourceFeedbackId, tenantId, versionId],
    );
  }

  await appendEvent(client, {
    tenantId,
    agentId,
    userId,
    correlationId: correlationId ?? null,
    eventType: 'preference.version_applied',
    aggregateType: 'preference_version',
    aggregateId: versionId,
    aggregateVersion: nextVersionNo,
    idempotencyKey: `preference-version-applied:${versionId}`,
    payload: {
      profileId: profile.id,
      versionId,
      versionNo: nextVersionNo,
      category: normalized.category,
      scopeKind: normalized.scopeKind,
      explicitRequest,
      rollback: false,
      proposalId: proposal.id,
      sourceFeedbackId,
    },
  });
  await writeAudit(client, {
    tenantId,
    actorType: 'user',
    actorId: userId,
    action: 'preference.apply',
    targetType: 'preference_profile',
    targetId: profile.id,
    outcome: 'success',
    correlationId: correlationId ?? null,
    metadata: {
      profileId: profile.id,
      versionId,
      versionNo: nextVersionNo,
      category: normalized.category,
      scopeKind: normalized.scopeKind,
      explicitRequest,
      proposalId: proposal.id,
      sourceFeedbackId,
    },
  });
  return versionId;
}

async function findEventByIdempotencyKey(
  client: TxClient,
  tenantId: string,
  key: string,
): Promise<boolean> {
  const res = await client.query(
    `SELECT 1 FROM events WHERE tenant_id=$1 AND idempotency_key=$2 LIMIT 1`,
    [tenantId, key],
  );
  return !!res.rows[0];
}

export async function rollbackPreferenceVersion(
  tenantId: string,
  agentId: string,
  userId: string,
  profileId: string,
  input: { versionNo: number; clientRequestId?: string },
  correlationId?: string | null,
) {
  if (!isUuid(profileId)) throw new AppError('PREFERENCE_NOT_FOUND', '偏好不存在');
  if (!Number.isInteger(input.versionNo) || input.versionNo < 1) {
    throw AppError.validation('versionNo 必须是正整数');
  }
  return withTransaction(async (client) => {
    const pRes = await client.query<PreferenceProfileRow>(
      `SELECT id, tenant_id, agent_id, user_id, profile_key, category, state, current_version_no, created_at, updated_at
       FROM preference_profiles
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4 FOR UPDATE`,
      [profileId, tenantId, agentId, userId],
    );
    const profile = pRes.rows[0];
    if (!profile) throw new AppError('PREFERENCE_NOT_FOUND', '偏好不存在');

    const idemKey = input.clientRequestId
      ? `preference-rollback:${profileId}:${input.clientRequestId}`
      : null;
    if (idemKey && (await findEventByIdempotencyKey(client, tenantId, idemKey))) {
      return loadProfileHistoryInTx(client, tenantId, agentId, userId, profileId);
    }
    if (profile.state !== 'active') {
      throw new AppError('PREFERENCE_INVALID_STATE', '偏好已撤回，不能回滚；请重新提交明确请求');
    }

    const targetRes = await client.query<PreferenceVersionRow>(
      `SELECT id, tenant_id, agent_id, user_id, profile_id, version_no, statement, normalized_claims,
              category, scope_kind, scope_key, explicit_request, source_kind, source_feedback_id,
              source_proposal_id, confidence, status, created_at, superseded_at
       FROM preference_versions
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND profile_id=$4 AND version_no=$5`,
      [tenantId, agentId, userId, profileId, input.versionNo],
    );
    const target = targetRes.rows[0];
    if (!target) throw new AppError('PREFERENCE_NOT_FOUND', '目标偏好版本不存在');
    if (target.status === 'retracted') {
      throw new AppError('PREFERENCE_INVALID_STATE', '已撤回版本不能作为回滚目标');
    }

    const activeRes = await client.query<PreferenceVersionRow>(
      `SELECT id, tenant_id, agent_id, user_id, profile_id, version_no, statement, normalized_claims,
              category, scope_kind, scope_key, explicit_request, source_kind, source_feedback_id,
              source_proposal_id, confidence, status, created_at, superseded_at
       FROM preference_versions
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND profile_id=$4 AND status='active'
       FOR UPDATE`,
      [tenantId, agentId, userId, profileId],
    );
    const active = activeRes.rows[0] ?? null;
    if (active && active.id === target.id) {
      return loadProfileHistoryInTx(client, tenantId, agentId, userId, profileId);
    }

    // 重复回滚（未带 clientRequestId）也幂等：最近一次回滚事件的目标版本就是当前 active 版本。
    const lastRollback = await client.query<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM events
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
         AND event_type='preference.version_rolled_back'
         AND payload->>'profileId'=$4
       ORDER BY recorded_at DESC, event_id DESC LIMIT 1`,
      [tenantId, agentId, userId, profileId],
    );
    if (
      lastRollback.rows[0] &&
      active &&
      String(lastRollback.rows[0].payload?.newVersionId ?? '') === active.id &&
      Number(lastRollback.rows[0].payload?.targetVersionNo ?? 0) === Number(input.versionNo)
    ) {
      return loadProfileHistoryInTx(client, tenantId, agentId, userId, profileId);
    }

    const nextVersionNo = nextPreferenceVersionNo(Number(profile.current_version_no));
    if (active) {
      await client.query(
        `UPDATE preference_versions SET status='superseded', superseded_at=now()
         WHERE id=$1 AND tenant_id=$2 AND status='active'`,
        [active.id, tenantId],
      );
    }
    const newVersionId = newId();
    await client.query(
      `INSERT INTO preference_versions(
         id, tenant_id, agent_id, user_id, profile_id, version_no, statement, normalized_claims,
         category, scope_kind, scope_key, explicit_request, source_kind, source_feedback_id,
         source_proposal_id, confidence, status
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,'rollback',NULL,NULL,$13,'active')`,
      [
        newVersionId,
        tenantId,
        agentId,
        userId,
        profileId,
        nextVersionNo,
        target.statement,
        JSON.stringify(asStringArray(target.normalized_claims)),
        target.category,
        target.scope_kind,
        target.scope_key,
        target.explicit_request,
        target.confidence,
      ],
    );
    await client.query(
      `UPDATE preference_profiles
       SET state='active', category=$3, current_version_no=$4, updated_at=now()
       WHERE id=$1 AND tenant_id=$2`,
      [profileId, tenantId, target.category, nextVersionNo],
    );
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'preference.version_rolled_back',
      aggregateType: 'preference_version',
      aggregateId: newVersionId,
      aggregateVersion: nextVersionNo,
      idempotencyKey: idemKey ?? `preference-rollback:${profileId}:v${nextVersionNo}`,
      payload: {
        profileId,
        newVersionId,
        targetVersionId: target.id,
        targetVersionNo: Number(target.version_no),
        fromVersionNo: active ? Number(active.version_no) : null,
        versionNo: nextVersionNo,
        rollback: true,
      },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'preference.rollback',
      targetType: 'preference_profile',
      targetId: profileId,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: {
        profileId,
        newVersionId,
        versionNo: nextVersionNo,
        targetVersionId: target.id,
        targetVersionNo: Number(target.version_no),
      },
    });
    return loadProfileHistoryInTx(client, tenantId, agentId, userId, profileId);
  });
}

export async function retractPreferenceProfile(
  tenantId: string,
  agentId: string,
  userId: string,
  profileId: string,
  input: { clientRequestId?: string } = {},
  correlationId?: string | null,
) {
  if (!isUuid(profileId)) throw new AppError('PREFERENCE_NOT_FOUND', '偏好不存在');
  return withTransaction(async (client) => {
    const pRes = await client.query<PreferenceProfileRow>(
      `SELECT id, tenant_id, agent_id, user_id, profile_key, category, state, current_version_no, created_at, updated_at
       FROM preference_profiles
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4 FOR UPDATE`,
      [profileId, tenantId, agentId, userId],
    );
    const profile = pRes.rows[0];
    if (!profile) throw new AppError('PREFERENCE_NOT_FOUND', '偏好不存在');
    const idemKey = input.clientRequestId
      ? `preference-retract:${profileId}:${input.clientRequestId}`
      : null;
    if (profile.state === 'retracted' || (idemKey && (await findEventByIdempotencyKey(client, tenantId, idemKey)))) {
      return loadProfileHistoryInTx(client, tenantId, agentId, userId, profileId);
    }
    const activeRes = await client.query<{ id: string; version_no: number }>(
      `SELECT id, version_no FROM preference_versions
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND profile_id=$4 AND status='active'
       FOR UPDATE`,
      [tenantId, agentId, userId, profileId],
    );
    const active = activeRes.rows[0] ?? null;
    if (active) {
      await client.query(
        `UPDATE preference_versions SET status='retracted', superseded_at=now()
         WHERE id=$1 AND tenant_id=$2 AND status='active'`,
        [active.id, tenantId],
      );
    }
    await client.query(
      `UPDATE preference_profiles SET state='retracted', updated_at=now()
       WHERE id=$1 AND tenant_id=$2`,
      [profileId, tenantId],
    );
    const eventVersionNo = Number(profile.current_version_no);
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'preference.retracted',
      aggregateType: 'preference_profile',
      aggregateId: profileId,
      aggregateVersion: eventVersionNo,
      idempotencyKey: idemKey ?? `preference-retracted:${profileId}:v${eventVersionNo}`,
      payload: {
        profileId,
        currentVersionNo: eventVersionNo,
        retractedVersionId: active?.id ?? null,
      },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'preference.retract',
      targetType: 'preference_profile',
      targetId: profileId,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: { profileId, currentVersionNo: eventVersionNo, retractedVersionId: active?.id ?? null },
    });
    return loadProfileHistoryInTx(client, tenantId, agentId, userId, profileId);
  });
}

export function normalizedPreferenceTopicForTest(statement: string): string {
  return normalizePreferenceText(statement);
}
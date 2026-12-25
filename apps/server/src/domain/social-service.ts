import { createHash } from 'node:crypto';
import { query, withTransaction } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import { AppError } from '../lib/errors.js';
import { writeAudit } from '../lib/audit.js';
import { proposeAction } from '../actions/gateway.js';

export type SocialAudience =
  | { kind: 'owner_dm'; userId: string }
  | { kind: 'contact_dm'; peerId: string }
  | { kind: 'group'; groupId: string }
  | { kind: 'post'; objectId: string; visibility: string; threadId?: string }
  | { kind: 'internal'; taskId: string };

export type SocialSegment =
  | { kind: 'text'; text: string }
  | { kind: 'at'; target: string }
  | { kind: 'reply'; messageId: string }
  | { kind: 'image'; handle: string; durationMs?: number; source?: string }
  | { kind: 'audio'; handle: string; durationMs?: number; source?: string }
  | { kind: 'file'; handle: string };

export interface SocialEvent {
  tenantId: string;
  agentId: string;
  instanceId: string;
  accountRef: string;
  platform: 'qq' | 'bilibili';
  eventType: string;
  externalEventId: string;
  externalMessageId?: string;
  conversationRef: string;
  actorRef: string;
  audience: SocialAudience;
  occurredAt: string;
  receivedAt?: string;
  replyTo?: string;
  rootId?: string;
  segments: SocialSegment[];
  sourceVersion?: string;
  consentVersion?: string;
  correlationId?: string;
}

/** Q2/H2：保留结构化消息段；只有纯文本才允许被当正文，不把 CQ/回复/文件 ID 拼成文本。 */
export function parseOneBotSegments(raw: unknown): { text: string; segments: SocialSegment[]; rawText: string } {
  const message = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const msg = message.message ?? message.raw_message;
  const segments: SocialSegment[] = [];
  let rawText = '';
  if (Array.isArray(msg)) {
    for (const seg of msg) {
      if (!seg || typeof seg !== 'object') continue;
      const type = String((seg as Record<string, unknown>).type ?? '');
      const data = ((seg as Record<string, unknown>).data ?? {}) as Record<string, unknown>;
      if (type === 'text') {
        const t = String(data.text ?? '');
        if (t) {
          rawText += t;
          segments.push({ kind: 'text', text: t });
        }
      } else if (type === 'at') {
        const target = String(data.qq ?? '');
        if (target) segments.push({ kind: 'at', target });
      } else if (type === 'reply') {
        const messageId = String(data.id ?? '');
        if (messageId) segments.push({ kind: 'reply', messageId });
      } else if (type === 'image' || type === 'record') {
        const handle = String(data.file ?? data.url ?? data.id ?? '');
        if (handle) {
          if (type === 'record') {
            segments.push({
              kind: 'audio',
              handle,
              durationMs: typeof data.duration === 'number' ? data.duration : undefined,
              source: typeof data.url === 'string' ? 'url' : 'file_id',
            });
          } else {
            segments.push({ kind: 'image', handle, source: typeof data.url === 'string' ? 'url' : 'file_id' });
          }
        }
      } else if (type === 'file') {
        const handle = String(data.file_id ?? data.id ?? data.file ?? '');
        if (handle) segments.push({ kind: 'file', handle });
      }
    }
  } else if (typeof msg === 'string') {
    // 仅在可信网关明确给纯文本时按文本处理；普通文本不二次解释 CQ 码。
    rawText = msg;
    if (msg) segments.push({ kind: 'text', text: msg });
  }
  const text = segments
    .filter((s): s is { kind: 'text'; text: string } => s.kind === 'text')
    .map((s) => s.text)
    .join('')
    .trim();
  return { text, segments, rawText };
}

export interface SocialSelectInput {
  platform: 'qq' | 'bilibili';
  accountRef: string;
  selfId?: string;
  mode: 'close' | 'mention' | 'natural' | 'quiet';
  trialRun?: boolean;
  allowedGroups?: string[];
  actorRef: string;
  conversationRef: string;
  externalMessageId?: string;
  segments: SocialSegment[];
  seenMessageIds?: Set<string>;
  sentBySelfIds?: Set<string>;
  /** S3/H2：按场合隔离自己已发出的平台消息 ID；给出时不再使用全局 sentBySelfIds，跨群引用不误触发。 */
  sentBySelfIdsByConversation?: Record<string, string[]>;
  interestTerms?: string[];
  maxMedia?: number;
  maxChars?: number;
}

export interface SocialSelectResult {
  decision: 'drop' | 'observe' | 'batch' | 'reply';
  reasons: string[];
  directSignal: boolean;
  interestSignal: boolean;
  duplicate: boolean;
  /** 未选中时永远为空：先筛选后取媒体，未选中附件零下载/零转写/零视觉调用。 */
  mediaSelected: Array<{ kind: 'image' | 'audio' | 'file'; handle: string }>;
  text: string;
  trialRun: boolean;
  simulatedReply: string | null;
}

/** Q2/P04：纯规则先筛后取；点名/引用优先，手打号码、@全体、跨群引用不误触发。 */
export function evaluateSocialSelect(input: SocialSelectInput): SocialSelectResult {
  const reasons: string[] = [];
  const maxMedia = input.maxMedia ?? 2;
  const maxChars = input.maxChars ?? 1200;
  const text = input.segments
    .filter((s): s is { kind: 'text'; text: string } => s.kind === 'text')
    .map((s) => s.text)
    .join('')
    .trim();
  const media = input.segments.filter(
    (s): s is Extract<SocialSegment, { kind: 'image' | 'audio' | 'file' }> =>
      s.kind === 'image' || s.kind === 'audio' || s.kind === 'file',
  );
  const done = (decision: SocialSelectResult['decision'], extra: Partial<SocialSelectResult> = {}): SocialSelectResult => ({
    decision,
    reasons: [...reasons, ...(extra.reasons ?? [])],
    directSignal: extra.directSignal ?? false,
    interestSignal: extra.interestSignal ?? false,
    duplicate: extra.duplicate ?? false,
    mediaSelected: extra.mediaSelected ?? [],
    text,
    trialRun: Boolean(input.trialRun),
    simulatedReply: extra.simulatedReply ?? null,
  });

  if (input.mode === 'close') return done('drop', { reasons: ['group_closed'] });
  if (input.platform === 'qq' && input.allowedGroups && input.allowedGroups.length > 0 && input.conversationRef.startsWith('group:')) {
    const gid = input.conversationRef.slice('group:'.length);
    if (!input.allowedGroups.includes(gid)) return done('drop', { reasons: ['group_not_allowed'] });
  }
  if (input.selfId && input.actorRef === String(input.selfId)) return done('drop', { reasons: ['self_echo'] });
  if (input.externalMessageId && input.seenMessageIds?.has(String(input.externalMessageId))) {
    return done('drop', { reasons: ['duplicate'], duplicate: true });
  }

  const atTargets = input.segments.filter((s): s is { kind: 'at'; target: string } => s.kind === 'at');
  const replySegs = input.segments.filter((s): s is { kind: 'reply'; messageId: string } => s.kind === 'reply');
  const realAt =
    input.platform === 'qq' &&
    Boolean(input.selfId) &&
    atTargets.some((a) => a.target === String(input.selfId));
  // @全体 永不算点名；reply 必须匹配同账号、同群、她自己发出的已发回执。
  // 给出按场合索引的已发 ID 时严格限定当前会话；旧调用方仍可使用全局集合。
  const scopedSelfIds = input.sentBySelfIdsByConversation
    ? new Set(input.sentBySelfIdsByConversation[input.conversationRef] ?? [])
    : input.sentBySelfIds;
  const realReply = input.platform === 'qq' && replySegs.some((r) => scopedSelfIds?.has(r.messageId));
  const directSignal = realAt || realReply;
  const terms = input.interestTerms ?? [];
  const interestSignal = terms.some((t) => t.length > 0 && text.includes(t));

  if (input.mode === 'quiet') {
    return done(input.trialRun ? 'observe' : 'observe', {
      reasons: ['quiet_observe'],
      directSignal,
      interestSignal,
      mediaSelected: [],
    });
  }
  if (input.mode === 'mention' && !directSignal) {
    return done('drop', { reasons: ['not_mentioned'], interestSignal });
  }
  if (input.mode === 'natural' && !directSignal && !interestSignal) {
    return done('drop', { reasons: ['no_direct_or_interest_signal'] });
  }
  if (text.length > maxChars && !directSignal) return done('drop', { reasons: ['text_over_limit'] });

  const selectedMedia = media.slice(0, maxMedia).map((m) => ({ kind: m.kind, handle: m.handle }));
  if (input.trialRun) {
    return done('observe', {
      reasons: directSignal ? ['trial_run_direct_match'] : ['trial_run_interest_match'],
      directSignal,
      interestSignal,
      mediaSelected: [],
      simulatedReply: directSignal ? '（试运行）命中真实点名/引用，未发送。' : '（试运行）命中兴趣，未发送。',
    });
  }
  return done(media.length > 0 || directSignal || interestSignal ? 'reply' : 'batch', {
    reasons: directSignal ? ['direct_signal'] : ['interest_signal'],
    directSignal,
    interestSignal,
    mediaSelected: selectedMedia,
    simulatedReply: directSignal ? '已命中，候选回复（等待代码层生成/投递）。' : null,
  });
}

export function dedupeKeyForSocialEvent(input: {
  platform: string;
  accountRef: string;
  conversationRef: string;
  actorRef: string;
  externalEventId: string;
  externalMessageId?: string;
}): string {
  // 平台账号 + 场合 + 原生消息 ID 为稳定去重作用域；缺少消息 ID 时才退回事件 ID。
  const basis = input.externalMessageId
    ? [input.platform, input.accountRef, input.conversationRef, input.externalMessageId].join('|')
    : [input.platform, input.accountRef, input.conversationRef, input.actorRef, input.externalEventId].join('|');
  return createHash('sha256').update(basis).digest('hex');
}

export async function recordInboundSocialEvent(
  tenantId: string,
  agentId: string,
  input: Omit<SocialEvent, 'tenantId' | 'agentId'>,
): Promise<{ id: string; duplicate: boolean }> {
  const dedupeKey = dedupeKeyForSocialEvent(input);
  const id = newId();
  const res = await query<{ id: string }>(
    `INSERT INTO social_inbound_events(
       id, tenant_id, agent_id, plugin_instance_id, platform, account_ref, dedupe_key,
       external_event_id, external_message_id, conversation_ref, actor_ref, audience,
       event_type, occurred_at, reply_to, root_id, segments, source_version, consent_version, correlation_id
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16,$17::jsonb,$18,$19,$20)
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [
      id,
      tenantId,
      agentId,
      input.instanceId,
      input.platform,
      input.accountRef,
      dedupeKey,
      input.externalEventId,
      input.externalMessageId ?? null,
      input.conversationRef,
      input.actorRef,
      JSON.stringify(input.audience),
      input.eventType,
      input.occurredAt,
      input.replyTo ?? null,
      input.rootId ?? null,
      JSON.stringify(input.segments),
      input.sourceVersion ?? 'v1',
      input.consentVersion ?? null,
      input.correlationId ?? null,
    ],
  );
  if (!res.rows[0]) return { id: '', duplicate: true };
  return { id, duplicate: false };
}

export async function getSocialPolicy(tenantId: string, instanceId: string, subjectType: string, subjectRef: string, action: string) {
  const res = await query(
    `SELECT id, mode, config, version, updated_at FROM plugin_social_policies
     WHERE tenant_id=$1 AND plugin_instance_id=$2 AND subject_type=$3 AND subject_ref=$4 AND action=$5`,
    [tenantId, instanceId, subjectType, subjectRef, action],
  );
  const r = res.rows[0];
  if (!r) return { mode: 'deny' as const, config: {}, version: 0 };
  return { mode: String(r.mode), config: (r.config ?? {}) as Record<string, unknown>, version: Number(r.version) };
}

export async function upsertSocialPolicy(
  tenantId: string,
  instanceId: string,
  input: {
    subjectType: 'account' | 'group' | 'contact' | 'object' | 'global';
    subjectRef: string;
    action: string;
    mode: 'deny' | 'draft' | 'confirm' | 'allow_simulated' | 'allow';
    config?: Record<string, unknown>;
    expectedVersion?: number;
  },
  actor: { userId: string; correlationId?: string | null },
) {
  const existing = await query(
    `SELECT id, version FROM plugin_social_policies
     WHERE tenant_id=$1 AND plugin_instance_id=$2 AND subject_type=$3 AND subject_ref=$4 AND action=$5`,
    [tenantId, instanceId, input.subjectType, input.subjectRef, input.action],
  );
  const row = existing.rows[0];
  if (row && input.expectedVersion !== undefined && Number(row.version) !== input.expectedVersion) {
    throw AppError.conflict('VERSION_CONFLICT', '社交策略已被更新，请刷新后重试');
  }
  const id = newId();
  const res = await query(
    `INSERT INTO plugin_social_policies(
       id, tenant_id, plugin_instance_id, subject_type, subject_ref, action, mode, config, updated_by_user_id
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)
     ON CONFLICT (tenant_id, plugin_instance_id, subject_type, subject_ref, action)
     DO UPDATE SET mode=EXCLUDED.mode, config=EXCLUDED.config, version=plugin_social_policies.version+1,
                   updated_by_user_id=EXCLUDED.updated_by_user_id, updated_at=now()
     WHERE $10::int IS NULL OR plugin_social_policies.version=$10
     RETURNING id, mode, config, version, updated_at`,
    [
      id,
      tenantId,
      instanceId,
      input.subjectType,
      input.subjectRef,
      input.action,
      input.mode,
      JSON.stringify(input.config ?? {}),
      actor.userId,
      input.expectedVersion ?? null,
    ],
  );
  if (!res.rows[0]) throw AppError.conflict('VERSION_CONFLICT', '社交策略版本冲突');
  await withTransaction(async (client) => {
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'plugin.social_policy.update',
      targetType: 'plugin_instance',
      targetId: instanceId,
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
      metadata: { action: input.action, subjectType: input.subjectType, subjectRef: input.subjectRef, mode: input.mode },
    });
  });
  return res.rows[0];
}

const SOCIAL_ACTIONS: Record<string, string[]> = {
  qq: ['private.reply', 'group.reply', 'group.observe', 'voice.receive', 'voice.send', 'qzone.publish', 'qzone.comment', 'qzone.reply', 'qzone.notifications'],
  bilibili: ['video.import', 'video.play', 'video.subtitles', 'video.frames', 'comment.list', 'comment.create', 'comment.reply', 'comment.notifications', 'dm.receive', 'dm.reply', 'dm.initiate'],
};

/** H4/P01：按实例展示实现/模拟/平台限制/缺授权/暂停及原因；只读，无真实发送。 */
export async function listSocialCapabilities(tenantId: string, instanceId: string) {
  const inst = await query(
    `SELECT i.id, i.enabled, i.config, p.manifest, p.trust_level, p.deleted_at
     FROM plugin_instances i JOIN plugin_installations p ON p.id=i.installation_id
     WHERE i.tenant_id=$1 AND i.id=$2`,
    [tenantId, instanceId],
  );
  const row = inst.rows[0];
  if (!row || row.deleted_at) throw new AppError('PLUGIN_NOT_FOUND', '插件实例不存在');
  const manifest = (row.manifest ?? {}) as Record<string, unknown>;
  const pluginId = String(manifest.id ?? '');
  const platform: 'qq' | 'bilibili' = pluginId === 'bilibili' ? 'bilibili' : 'qq';
  const displayName = platform === 'qq' ? 'QQ插件' : 'B站插件';
  const policyRows = await query(
    `SELECT action, mode, subject_type, subject_ref, version, updated_at FROM plugin_social_policies
     WHERE tenant_id=$1 AND plugin_instance_id=$2`,
    [tenantId, instanceId],
  );
  const policyByAction = new Map(policyRows.rows.map((p) => [String(p.action), p]));
  const writeRestricted = platform === 'bilibili'
    ? new Set(['comment.create', 'comment.reply', 'dm.reply', 'dm.initiate'])
    : new Set(['voice.send', 'qzone.publish', 'qzone.comment', 'qzone.reply']);
  const items = (SOCIAL_ACTIONS[platform] ?? []).map((action) => {
    const policy = policyByAction.get(action);
    const mode = policy ? String(policy.mode) : 'confirm';
    const restricted = writeRestricted.has(action);
    const status = !row.enabled
      ? 'disabled'
      : mode === 'deny'
        ? 'paused'
        : restricted
          ? 'draft_only_platform_unverified'
          : platform === 'bilibili'
            ? 'simulated'
            : 'implemented';
    return {
      action,
      displayName: action,
      // 平台写入权限未核实：即使本地批准也只生成草稿/模拟，不能宣称真实可用。
      implemented: true,
      platformPermission: restricted ? 'unverified_or_restricted' : 'available_for_read_or_owner_dm',
      accountAuthorization: platform === 'bilibili' ? 'offline_import_only' : 'requires_channel_connection',
      status,
      simulatedOnly: status !== 'implemented',
      policyMode: mode,
      policyVersion: policy ? Number(policy.version) : null,
      lastEvidenceAt: null,
      reason: restricted
        ? '平台开放接口/管理规范未核实可用写入权限；保留草稿与模拟回执，不直接外发。'
        : mode === 'deny'
          ? '本地策略为拒绝。'
          : '真实收发仍需账号连接/平台授权与验收证据。',
    };
  });
  return {
    instanceId,
    pluginId,
    displayName,
    platform,
    enabled: row.enabled === true,
    trustLevel: row.trust_level,
    note: '能力、权限与验证状态分开保存；当前平台写入能力均未完成真实账号验收，不把模拟通过写成真实可用。',
    items,
  };
}

/** H4：服务端强制模拟的社交回放，不接真实传输、不调用模型。 */
export async function replaySocial(
  tenantId: string,
  instanceId: string,
  input: { mode: SocialSelectInput['mode']; allowedGroups?: string[]; selfId?: string; interestTerms?: string[]; events: Array<Partial<SocialEvent> & { segments?: SocialSegment[]; externalMessageId?: string; externalEventId?: string; actorRef?: string; conversationRef?: string }> },
) {
  const inst = await query(
    `SELECT i.id, i.enabled, p.manifest FROM plugin_instances i JOIN plugin_installations p ON p.id=i.installation_id
     WHERE i.tenant_id=$1 AND i.id=$2 AND p.deleted_at IS NULL`,
    [tenantId, instanceId],
  );
  if (!inst.rows[0]) throw new AppError('PLUGIN_NOT_FOUND', '插件实例不存在');
  const manifest = (inst.rows[0].manifest ?? {}) as Record<string, unknown>;
  const platform: 'qq' | 'bilibili' = String(manifest.id ?? '') === 'bilibili' ? 'bilibili' : 'qq';
  const seen = new Set<string>();
  const results = [];
  let skipped = 0;
  let selected = 0;
  const mediaSelected: string[] = [];
  for (const raw of input.events) {
    const segments = raw.segments ?? [];
    const res = evaluateSocialSelect({
      platform,
      accountRef: String(raw.accountRef ?? 'fixture'),
      selfId: input.selfId ?? '70001',
      mode: input.mode,
      trialRun: true,
      allowedGroups: input.allowedGroups,
      actorRef: String(raw.actorRef ?? '79001'),
      conversationRef: String(raw.conversationRef ?? 'group:88001'),
      externalMessageId: raw.externalMessageId,
      segments,
      seenMessageIds: seen,
      sentBySelfIds: new Set(['601']),
      interestTerms: input.interestTerms ?? ['胶片摄影'],
    });
    if (raw.externalMessageId) seen.add(raw.externalMessageId);
    if (res.decision === 'drop' || res.decision === 'observe') skipped += 1;
    else selected += 1;
    for (const m of res.mediaSelected) mediaSelected.push(m.handle);
    results.push(res);
  }
  return {
    simulated: true,
    transport: 'disabled',
    modelCalls: 0,
    mediaDownloads: 0,
    mediaHandlesEligible: mediaSelected.length,
    counters: { total: input.events.length, skipped, selected, ignored: skipped },
    decisions: results,
  };
}

export function socialContentHash(content: string, audience: unknown, mediaRefs: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify({ content, audience, mediaRefs }))
    .digest('hex');
}

export async function createSocialDraft(
  tenantId: string,
  agentId: string,
  userId: string,
  input: {
    pluginInstanceId?: string | null;
    platform: 'qq' | 'bilibili';
    action: string;
    audience?: Record<string, unknown>;
    targetRef?: Record<string, unknown>;
    content: string;
    mediaRefs?: unknown[];
    riskSummary?: Record<string, unknown>;
    expiresAt?: string | null;
  },
) {
  const id = newId();
  const hash = socialContentHash(input.content, input.audience ?? {}, input.mediaRefs ?? []);
  const res = await query(
    `INSERT INTO social_drafts(
       id, tenant_id, agent_id, user_id, plugin_instance_id, platform, action, audience, target_ref,
       content, content_hash, media_refs, risk_summary, expires_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12::jsonb,$13::jsonb,$14)
     RETURNING *`,
    [
      id,
      tenantId,
      agentId,
      userId,
      input.pluginInstanceId ?? null,
      input.platform,
      input.action,
      JSON.stringify(input.audience ?? {}),
      JSON.stringify(input.targetRef ?? {}),
      input.content,
      hash,
      JSON.stringify(input.mediaRefs ?? []),
      JSON.stringify(input.riskSummary ?? {}),
      input.expiresAt ?? null,
    ],
  );
  return res.rows[0];
}

export async function updateSocialDraft(
  tenantId: string,
  userId: string,
  draftId: string,
  input: {
    expectedVersion: number;
    content?: string;
    audience?: Record<string, unknown>;
    targetRef?: Record<string, unknown>;
    mediaRefs?: unknown[];
    action?: string;
    pluginInstanceId?: string | null;
    expiresAt?: string | null;
  },
) {
  const cur = await query(`SELECT * FROM social_drafts WHERE tenant_id=$1 AND user_id=$2 AND id=$3`, [tenantId, userId, draftId]);
  const row = cur.rows[0];
  if (!row) throw new AppError('NOT_FOUND', '草稿不存在');
  if (Number(row.version) !== input.expectedVersion) {
    throw AppError.conflict('VERSION_CONFLICT', '草稿已更新，请按最新版本编辑');
  }
  if (['approved', 'queued', 'sent'].includes(String(row.state))) {
    throw AppError.conflict('IDEMPOTENCY_CONFLICT', '已批准/已外发内容需生成新版本，不可直接改写');
  }
  const content = input.content ?? String(row.content ?? '');
  const audience = input.audience ?? ((row.audience ?? {}) as Record<string, unknown>);
  const targetRef = input.targetRef ?? ((row.target_ref ?? {}) as Record<string, unknown>);
  const mediaRefs = input.mediaRefs ?? (Array.isArray(row.media_refs) ? row.media_refs : []);
  const hash = socialContentHash(content, audience, mediaRefs);
  const changed =
    hash !== String(row.content_hash ?? '') ||
    (input.action && input.action !== String(row.action)) ||
    (input.pluginInstanceId !== undefined && input.pluginInstanceId !== row.plugin_instance_id);
  const nextVersion = changed ? Number(row.version) + 1 : Number(row.version);
  const res = await query(
    `UPDATE social_drafts
     SET content=$4, audience=$5::jsonb, target_ref=$6::jsonb, media_refs=$7::jsonb,
         action=COALESCE($8, action), plugin_instance_id=COALESCE($9, plugin_instance_id),
         expires_at=COALESCE($10, expires_at), content_hash=$11, version=$12,
         state='draft', approval_action_id=NULL, approval_snapshot='{}'::jsonb, updated_at=now()
     WHERE tenant_id=$1 AND user_id=$2 AND id=$3
     RETURNING *`,
    [
      tenantId,
      userId,
      draftId,
      content,
      JSON.stringify(audience),
      JSON.stringify(targetRef),
      JSON.stringify(mediaRefs),
      input.action ?? null,
      input.pluginInstanceId ?? null,
      input.expiresAt ?? null,
      hash,
      nextVersion,
    ],
  );
  return { ...res.rows[0], versionChanged: changed };
}

/** S6/H4：提交草稿走现有动作系统逐稿批准；绑定内容版本快照与附件摘要。 */
export async function submitSocialDraftForApproval(
  tenantId: string,
  agentId: string,
  userId: string,
  draftId: string,
  actor: { correlationId?: string | null },
) {
  const cur = await query(`SELECT * FROM social_drafts WHERE tenant_id=$1 AND user_id=$2 AND id=$3`, [tenantId, userId, draftId]);
  const row = cur.rows[0];
  if (!row) throw new AppError('NOT_FOUND', '草稿不存在');
  if (!['draft', 'rejected'].includes(String(row.state))) {
    throw AppError.conflict('IDEMPOTENCY_CONFLICT', `草稿当前状态 ${row.state} 不可提交`);
  }
  const snapshot = {
    draftId,
    version: Number(row.version),
    pluginInstanceId: row.plugin_instance_id ?? null,
    platform: row.platform,
    action: row.action,
    audience: row.audience,
    targetRef: row.target_ref,
    content: row.content,
    contentHash: row.content_hash,
    mediaRefs: row.media_refs,
    riskSummary: row.risk_summary,
    expiresAt: row.expires_at ? new Date(String(row.expires_at)).toISOString() : null,
  };
  const proposed = await proposeAction(tenantId, agentId, { userId, correlationId: actor.correlationId ?? undefined }, {
    toolName: 'social.publish',
    arguments: snapshot as unknown as Record<string, unknown>,
    rationale: '公开草稿逐稿审批（第一版仅模拟投递，不直接外发）',
    idempotencyKey: `social-draft:${draftId}:v${row.version}`,
  });
  const actionId = String((proposed as { request?: { id?: string } }).request?.id ?? (proposed as { id?: string }).id ?? '');
  const res = await query(
    `UPDATE social_drafts SET state='pending_confirmation', approval_action_id=$4, approval_snapshot=$5::jsonb, updated_at=now()
     WHERE tenant_id=$1 AND user_id=$2 AND id=$3 RETURNING *`,
    [tenantId, userId, draftId, actionId || null, JSON.stringify(snapshot)],
  );
  return { draft: res.rows[0], action: proposed };
}

/** 执行前复核：版本、内容摘要、有效期与全局暂停；不匹配即失效，不静默改投。 */
export async function verifyDraftForDispatch(tenantId: string, userId: string, draftId: string, version: number, contentHash: string) {
  const cur = await query(`SELECT * FROM social_drafts WHERE tenant_id=$1 AND user_id=$2 AND id=$3`, [tenantId, userId, draftId]);
  const row = cur.rows[0];
  if (!row) return { ok: false, reason: 'draft_not_found' };
  if (Number(row.version) !== version) return { ok: false, reason: 'draft_version_changed' };
  if (String(row.content_hash) !== contentHash) return { ok: false, reason: 'draft_content_changed' };
  if (row.expires_at && new Date(String(row.expires_at)).getTime() < Date.now()) return { ok: false, reason: 'draft_expired' };
  // 审批快照绑定：提交审批时的版本/内容摘要/插件实例必须与当前草稿一致；内容变化后原审批失效。
  const snapshot = (row.approval_snapshot ?? {}) as Record<string, unknown>;
  if (String(snapshot.draftId ?? '') === draftId) {
    if (Number(snapshot.version) !== Number(row.version)) return { ok: false, reason: 'approval_version_mismatch' };
    if (String(snapshot.contentHash ?? '') !== String(row.content_hash ?? '')) return { ok: false, reason: 'approval_content_changed' };
    const snapPlugin = snapshot.pluginInstanceId ? String(snapshot.pluginInstanceId) : null;
    const curPlugin = row.plugin_instance_id ? String(row.plugin_instance_id) : null;
    if (snapPlugin !== curPlugin) return { ok: false, reason: 'approval_scope_changed' };
  } else if (['pending_confirmation', 'approved', 'queued'].includes(String(row.state))) {
    return { ok: false, reason: 'approval_snapshot_missing' };
  }
  if (row.state === 'draft' && String(row.approval_action_id ?? '') === '') {
    // 内容已修改会清空审批并回到 draft；不允许拿旧版本/旧摘要派发。
    return { ok: false, reason: 'approval_cleared' };
  }
  // S6：平台全局暂停（subject_type=global 且 mode=deny）时拒绝派发；不静默改投。
  const paused = await query<{ mode: string }>(
    `SELECT mode FROM plugin_social_policies
     WHERE tenant_id=$1 AND subject_type='global'
       AND subject_ref IN ('', '*') AND action=$3
       AND ($2::uuid IS NULL OR plugin_instance_id=$2)
     LIMIT 1`,
    [tenantId, row.plugin_instance_id, row.action],
  );
  if (paused.rows[0]?.mode === 'deny') return { ok: false, reason: 'global_paused' };
  // 统一权限门：已批准草稿派发前按当前库中权限/对象策略/自主行动策略重新校验（撤销立即生效）。
  if (row.plugin_instance_id) {
    const platform = String(row.platform ?? '');
    const action = String(row.action ?? '');
    const audience = (row.audience ?? {}) as Record<string, unknown>;
    const targetRef = (row.target_ref ?? {}) as Record<string, unknown>;
    let capabilityKey: string | null = null;
    let subjectType: 'object' | 'friend' | 'group' = 'object';
    let subjectRef = '';
    if (platform === 'qq' && /private\.initiate|dm\.initiate/.test(action)) {
      capabilityKey = 'qq.private.initiate'; subjectType = 'friend';
      subjectRef = String(audience.externalUserId ?? targetRef.externalUserId ?? '');
    } else if (platform === 'qq' && /group\.(reply|proactive)/.test(action)) {
      capabilityKey = /proactive/.test(action) ? 'qq.group.proactive' : 'qq.group.reply'; subjectType = 'group';
      subjectRef = String(audience.groupId ?? targetRef.groupId ?? audience.conversationId ?? targetRef.conversationId ?? '');
    } else if (platform === 'bilibili' && /comment\.(create|reply)/.test(action)) {
      capabilityKey = /reply/.test(action) ? 'bilibili.comment.reply' : 'bilibili.comment.create';
      const rawVideo = String(targetRef.videoRef ?? targetRef.bvid ?? audience.videoRef ?? '').trim();
      subjectRef = rawVideo ? (rawVideo.startsWith('video:') ? rawVideo : `video:${rawVideo}`) : '';
    } else if (platform === 'bilibili' && /(like|favorite|follow|coin|dynamic\.publish|dm\.)/.test(action)) {
      capabilityKey = action.startsWith('bilibili.') ? action : `bilibili.${action}`;
      // F043：按真实目标实体前缀绑定（follow -> up:UID，favorite -> folder:ID，like -> video:BVID）。
      if (capabilityKey === 'bilibili.follow') {
        const upUid = String(targetRef.ownerUid ?? targetRef.upUid ?? targetRef.targetRef ?? '').trim();
        subjectRef = upUid ? (upUid.startsWith('up:') ? upUid : `up:${upUid}`) : '';
      } else if (capabilityKey === 'bilibili.favorite') {
        const folder = String(targetRef.folderId ?? targetRef.targetRef ?? '').trim();
        subjectRef = folder ? (folder.startsWith('folder:') ? folder : `folder:${folder}`) : '';
      } else if (capabilityKey === 'bilibili.like') {
        const v = String(targetRef.videoRef ?? targetRef.bvid ?? targetRef.targetRef ?? '').trim();
        subjectRef = v ? (v.startsWith('video:') ? v : `video:${v}`) : '';
      } else {
        subjectRef = String(targetRef.videoRef ?? targetRef.targetRef ?? audience.externalUserId ?? '');
      }
    }
    if (capabilityKey) {
      const { evaluatePluginPermission } = await import('../plugins/permission-service.js');
      const gate = await evaluatePluginPermission({
        tenantId,
        pluginInstanceId: String(row.plugin_instance_id),
        agentId: String(row.agent_id ?? ''),
        capabilityKey,
        subjectType,
        subjectRef: subjectRef || undefined,
        context: {
          mode: 'autonomous', isOwner: false, approvalConfirmed: true,
          sensitive: Boolean((row.risk_summary as Record<string, unknown> | null)?.privacySensitive || (row.risk_summary as Record<string, unknown> | null)?.requiresExplicitApproval),
        },
      });
      if (!gate.allowed && gate.reasonCode !== 'APPROVAL_REQUIRED') {
        return { ok: false, reason: `permission_denied:${gate.reasonCode ?? 'denied'}` };
      }
      if (!gate.allowed && gate.reasonCode === 'APPROVAL_REQUIRED') {
        return { ok: false, reason: 'approval_invalidated' };
      }
    }
  }
  return { ok: true, reason: null };
}

/**
 * H3：社交六段式流水。固定顺序 received → selected → decided → dispatched → reconciled；
 * 幂等键冲突时仅当同事件返回已存在记录，不重复派发。dispatch 第一版只写模拟回执，不宣称真实发送。
 */
export async function advanceSocialPipeline(
  tenantId: string,
  agentId: string,
  input: {
    idempotencyKey: string;
    eventId?: string | null;
    pluginInstanceId?: string | null;
    direction?: 'inbound' | 'outbound';
    toStage: 'received' | 'selected' | 'decided' | 'dispatched' | 'reconciled' | 'failed' | 'dropped';
    payload?: Record<string, unknown>;
    receipt?: Record<string, unknown>;
    decidedBy?: string | null;
  },
) {
  if (!input.idempotencyKey.trim()) throw AppError.validation('缺少 idempotencyKey');
  const order = ['received', 'selected', 'decided', 'dispatched', 'reconciled'] as const;
  return withTransaction(async (client) => {
    const cur = await client.query<Record<string, unknown>>(
      `SELECT * FROM social_outbox_jobs WHERE tenant_id=$1 AND idempotency_key=$2 FOR UPDATE`,
      [tenantId, input.idempotencyKey],
    );
    const row = cur.rows[0];
    if (row) {
      if (String(row.event_id ?? '') !== String(input.eventId ?? '')) {
        throw AppError.conflict('IDEMPOTENCY_CONFLICT', '同一幂等键被用于不同社交事件');
      }
      if (String(row.stage) === input.toStage) return { row, idempotentReplay: true };
      const fromIdx = order.indexOf(String(row.stage) as (typeof order)[number]);
      const toIdx = order.indexOf(input.toStage as (typeof order)[number]);
      const allowed = input.toStage === 'failed' || input.toStage === 'dropped' || (fromIdx >= 0 && toIdx === fromIdx + 1);
      if (!allowed) {
        throw AppError.conflict('VERSION_CONFLICT', `流水阶段不可从 ${row.stage} 跳到 ${input.toStage}`);
      }
      const receiptPatch =
        input.toStage === 'dispatched' && !input.receipt
          ? { simulated: true, delivered: false, note: '未接入真实平台，仅模拟回执' }
          : input.receipt ?? {};
      const upd = await client.query<Record<string, unknown>>(
        `UPDATE social_outbox_jobs
         SET stage=$3, payload=payload || $4::jsonb, receipt=receipt || $5::jsonb,
             decided_by=COALESCE($6, decided_by), updated_at=now()
         WHERE tenant_id=$1 AND idempotency_key=$2 RETURNING *`,
        [
          tenantId,
          input.idempotencyKey,
          input.toStage,
          JSON.stringify(input.payload ?? {}),
          JSON.stringify(receiptPatch),
          input.decidedBy ?? null,
        ],
      );
      return { row: upd.rows[0]!, idempotentReplay: false };
    }
    if (input.toStage !== 'received') {
      throw AppError.conflict('VERSION_CONFLICT', '流水首阶段必须为 received');
    }
    const id = newId();
    const ins = await client.query<Record<string, unknown>>(
      `INSERT INTO social_outbox_jobs(
         id, tenant_id, agent_id, plugin_instance_id, event_id, idempotency_key, direction, stage, payload, receipt, decided_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,'received',$8::jsonb,$9::jsonb,$10)
       RETURNING *`,
      [
        id,
        tenantId,
        agentId,
        input.pluginInstanceId ?? null,
        input.eventId ?? null,
        input.idempotencyKey,
        input.direction ?? 'outbound',
        JSON.stringify(input.payload ?? {}),
        JSON.stringify(input.receipt ?? {}),
        input.decidedBy ?? null,
      ],
    );
    return { row: ins.rows[0]!, idempotentReplay: false };
  });
}

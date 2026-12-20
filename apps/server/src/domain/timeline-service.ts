import type { TimelineItem, TimelineKind, TimelinePhase } from '@pilgrim/contracts';
import { query } from '../db/pool.js';
import { AppError } from '../lib/errors.js';
import { contactTopicLabel, isContactTopicKey } from './contact-rules.js';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const PER_SOURCE_LIMIT = 400;

const ALLOWED_KINDS: readonly TimelineKind[] = [
  'feedback',
  'preference',
  'memory',
  'knowledge',
  'research',
  'behavior',
  'action',
  'proactive',
  'relationship',
  'motivation',
  'contact_control',
];

function iso(value: Date | string | null | undefined): string {
  if (!value) return new Date(0).toISOString();
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? new Date(0).toISOString() : d.toISOString();
}

export function encodeCursor(item: { occurredAt: string; id: string }): string {
  return Buffer.from(JSON.stringify([item.occurredAt, item.id]), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string): { occurredAt: string; id: string } {
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'string'
    ) {
      return { occurredAt: parsed[0], id: parsed[1] };
    }
  } catch {
    // fall through
  }
  throw AppError.validation('cursor 非法');
}

export function sortDesc(a: TimelineItem, b: TimelineItem): number {
  const ta = Date.parse(a.occurredAt);
  const tb = Date.parse(b.occurredAt);
  if (tb !== ta) return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
  return b.id.localeCompare(a.id);
}

export function isAfterCursor(item: TimelineItem, cursor: { occurredAt: string; id: string }): boolean {
  const ti = Date.parse(item.occurredAt);
  const tc = Date.parse(cursor.occurredAt);
  const ni = Number.isFinite(ti) ? ti : 0;
  const nc = Number.isFinite(tc) ? tc : 0;
  if (ni !== nc) return ni < nc;
  return item.id.localeCompare(cursor.id) < 0;
}

export function feedbackPhase(status: string): { phase: TimelinePhase; resultCode: string } {
  switch (status) {
    case 'applied':
      return { phase: 'completed', resultCode: 'applied' };
    case 'awaiting_confirmation':
      return { phase: 'queued', resultCode: 'awaiting_confirmation' };
    case 'pending':
      return { phase: 'queued', resultCode: 'pending' };
    case 'rejected':
      return { phase: 'skipped', resultCode: 'rejected' };
    case 'skipped':
      return { phase: 'skipped', resultCode: 'skipped' };
    case 'failed':
      return { phase: 'failed', resultCode: 'failed' };
    default:
      return { phase: 'attempted', resultCode: status };
  }
}

function feedbackTitle(row: {
  signal: string;
  status: string;
  target_kind: string | null;
  has_note: boolean;
}): string {
  if (row.status === 'awaiting_confirmation') {
    if (row.target_kind === 'preference') return '偏好反馈提案待确认';
    if (row.target_kind === 'memory') return '记忆纠正提案待确认';
    return '反馈提案待确认';
  }
  if (row.status === 'rejected') return '反馈提案已拒绝';
  if (row.status === 'applied') {
    if (row.target_kind === 'preference') return '偏好反馈提案已生效';
    if (row.target_kind === 'memory') return '记忆纠正提案已生效';
    if ((row.signal === 'positive' || row.signal === 'negative') && !row.has_note) {
      return '已记录反馈（不推断偏好）';
    }
    if (row.signal === 'positive' || row.signal === 'negative') return '反馈已应用（仅生成候选）';
    return '反馈已应用';
  }
  if (row.status === 'pending') return '反馈待处理';
  if (row.status === 'failed') return '反馈处理失败';
  if (row.status === 'skipped') return '反馈已跳过';
  return '反馈记录';
}

export function knowledgePhase(status: string): TimelinePhase {
  if (status === 'supported' || status === 'validated') return 'completed';
  if (status === 'candidate') return 'queued';
  if (status === 'conflicted') return 'attempted';
  return 'skipped';
}

export function researchPhase(state: string): TimelinePhase {
  if (state === 'cancelled') return 'skipped';
  return 'completed';
}

const RESEARCH_LABELS: Record<string, string> = {
  answered: '已得出结论',
  conflicted: '存在证据冲突',
  insufficient: '证据不足',
  stale: '已过期',
  expired: '已过期',
  cancelled: '已取消',
};

export interface TimelineFilter {
  types?: string[] | string | null;
  limit?: number | string | null;
  cursor?: string | null;
}

export async function listGrowthTimeline(
  tenantId: string,
  agentId: string,
  userId: string,
  filter: TimelineFilter = {},
): Promise<{ items: TimelineItem[]; nextCursor: string | null }> {
  const requested = Array.isArray(filter.types)
    ? filter.types
    : typeof filter.types === 'string'
      ? filter.types.split(',').map((s) => s.trim())
      : [];
  const allowed = new Set<string>(ALLOWED_KINDS);
  const kinds = new Set<TimelineKind>();
  for (const r of requested) {
    if (allowed.has(r)) kinds.add(r as TimelineKind);
  }
  // 如果显式传入了 types 但全部不在白名单，则按白名单过滤结果为空。
  if (requested.length > 0 && kinds.size === 0) return { items: [], nextCursor: null };
  const want = (kind: TimelineKind) => kinds.size === 0 || kinds.has(kind);

  const limitRaw = Number(filter.limit ?? DEFAULT_LIMIT);
  const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(MAX_LIMIT, limitRaw) : DEFAULT_LIMIT;
  const cursor = filter.cursor ? decodeCursor(filter.cursor) : null;

  const items: TimelineItem[] = [];

  if (want('feedback')) {
    const res = await query<{
      id: string;
      conversation_id: string;
      message_id: string;
      proposal_id: string | null;
      signal: string;
      status: string;
      category: string | null;
      scope_kind: string | null;
      explicit_request: boolean;
      target_kind: string | null;
      has_note: boolean;
      created_at: Date | string;
      applied_at: Date | string | null;
    }>(
      `SELECT id, conversation_id, message_id, proposal_id, signal, status, category, scope_kind,
              explicit_request, target_kind,
              (note_redacted IS NOT NULL AND note_redacted <> '') AS has_note,
              created_at, applied_at
       FROM message_feedback
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
       ORDER BY created_at DESC LIMIT $4`,
      [tenantId, agentId, userId, PER_SOURCE_LIMIT],
    );
    for (const r of res.rows) {
      const { phase, resultCode } = feedbackPhase(r.status);
      const refs: TimelineItem['refs'] = [
        { type: 'message', id: r.message_id },
        { type: 'conversation', id: r.conversation_id },
      ];
      if (r.proposal_id) refs.push({ type: 'reflection_proposal', id: r.proposal_id });
      items.push({
        id: `feedback:${r.id}`,
        kind: 'feedback',
        phase,
        resultCode,
        title: feedbackTitle(r),
        summary: r.category ? `类别：${r.category}${r.scope_kind ? `；范围：${r.scope_kind}` : ''}` : undefined,
        occurredAt: iso(r.applied_at ?? r.created_at),
        refs,
      });
    }
  }

  if (want('preference')) {
    const res = await query<{
      id: string;
      profile_id: string;
      version_no: number;
      category: string;
      scope_kind: string;
      scope_key: string | null;
      explicit_request: boolean;
      source_kind: string;
      status: string;
      created_at: Date | string;
      superseded_at: Date | string | null;
      profile_state: string;
    }>(
      `SELECT v.id, v.profile_id, v.version_no, v.category, v.scope_kind, v.scope_key,
              v.explicit_request, v.source_kind, v.status, v.created_at, v.superseded_at,
              p.state AS profile_state
       FROM preference_versions v
       JOIN preference_profiles p
         ON p.id=v.profile_id AND p.tenant_id=v.tenant_id AND p.agent_id=v.agent_id AND p.user_id=v.user_id
       WHERE v.tenant_id=$1 AND v.agent_id=$2 AND v.user_id=$3
       ORDER BY v.created_at DESC LIMIT $4`,
      [tenantId, agentId, userId, PER_SOURCE_LIMIT],
    );
    for (const r of res.rows) {
      const active = r.status === 'active' && r.profile_state === 'active';
      const isRollback = r.source_kind === 'rollback';
      const title = active
        ? isRollback
          ? `偏好回滚已生成新版本 v${r.version_no}`
          : `偏好版本 v${r.version_no} 已生效`
        : r.status === 'retracted' || r.profile_state === 'retracted'
          ? '偏好已撤回'
          : `偏好历史版本 v${r.version_no} 已替代`;
      const resultCode = active ? (isRollback ? 'rollback_active' : 'active') : r.status === 'retracted' ? 'retracted' : 'superseded';
      items.push({
        id: `preference:${r.id}`,
        kind: 'preference',
        phase: 'completed',
        resultCode,
        title,
        summary: `类别：${r.category}；范围：${r.scope_kind}${r.explicit_request ? '；明确请求' : ''}`,
        occurredAt: iso(r.status === 'active' ? r.created_at : r.superseded_at ?? r.created_at),
        refs: [
          { type: 'preference_profile', id: r.profile_id },
          { type: 'preference_version', id: r.id },
        ],
      });
    }
  }

  if (want('memory')) {
    const corr = await query<{
      id: string;
      memory_id: string;
      version_before: number;
      version_after: number;
      status: string;
      created_at: Date | string;
      rolled_back_at: Date | string | null;
    }>(
      `SELECT id, memory_id, memory_version_before AS version_before,
              memory_version_after AS version_after, status, created_at, rolled_back_at
       FROM memory_corrections
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
       ORDER BY created_at DESC LIMIT $4`,
      [tenantId, agentId, userId, PER_SOURCE_LIMIT],
    );
    for (const r of corr.rows) {
      items.push({
        id: `memory:${r.id}`,
        kind: 'memory',
        phase: 'completed',
        resultCode: r.status,
        title: r.status === 'rolled_back' ? '记忆纠正已回滚（保留新版本）' : '记忆已纠正并生成新版本',
        summary: `版本 ${r.version_before} → ${r.version_after}`,
        occurredAt: iso(r.status === 'rolled_back' ? r.rolled_back_at ?? r.created_at : r.created_at),
        refs: [
          { type: 'memory', id: r.memory_id },
          { type: 'memory_correction', id: r.id },
        ],
      });
    }
    const ev = await query<{
      event_id: string;
      event_type: string;
      aggregate_id: string;
      occurred_at: Date | string;
      payload: Record<string, unknown>;
    }>(
      `SELECT event_id, event_type, aggregate_id, occurred_at, payload
       FROM events
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
         AND event_type IN ('memory.retracted','memory.superseded')
       ORDER BY occurred_at DESC LIMIT $4`,
      [tenantId, agentId, userId, PER_SOURCE_LIMIT],
    );
    for (const r of ev.rows) {
      items.push({
        id: `memory_event:${r.event_id}`,
        kind: 'memory',
        phase: 'completed',
        resultCode: r.event_type === 'memory.retracted' ? 'retracted' : 'superseded',
        title: r.event_type === 'memory.retracted' ? '记忆已撤回/遗忘' : '记忆已替代失效',
        summary: r.payload?.reason ? `原因：${String(r.payload.reason)}` : undefined,
        occurredAt: iso(r.occurred_at),
        refs: [{ type: 'memory', id: r.aggregate_id }],
      });
    }
  }

  if (want('knowledge')) {
    const res = await query<{
      id: string;
      epistemic_status: string;
      updated_at: Date | string;
      created_at: Date | string;
    }>(
      `SELECT id, epistemic_status, updated_at, created_at
       FROM knowledge_items
       WHERE tenant_id=$1 AND agent_id=$2 AND deleted_at IS NULL
         AND (user_id=$3 OR owner_user_id=$3)
       ORDER BY updated_at DESC LIMIT $4`,
      [tenantId, agentId, userId, PER_SOURCE_LIMIT],
    );
    for (const r of res.rows) {
      items.push({
        id: `knowledge:${r.id}`,
        kind: 'knowledge',
        phase: knowledgePhase(r.epistemic_status),
        resultCode: r.epistemic_status,
        title: '知识条目当前状态',
        summary: `当前状态：${r.epistemic_status}`,
        occurredAt: iso(r.updated_at ?? r.created_at),
        refs: [{ type: 'knowledge_item', id: r.id }],
      });
    }
  }

  if (want('research')) {
    const res = await query<{
      id: string;
      state: string;
      updated_at: Date | string;
      created_at: Date | string;
      answered_at: Date | string | null;
    }>(
      `SELECT id, state, updated_at, created_at, answered_at
       FROM research_questions
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
         AND state IN ('answered','conflicted','insufficient','stale','expired','cancelled')
       ORDER BY COALESCE(answered_at, updated_at, created_at) DESC LIMIT $4`,
      [tenantId, agentId, userId, PER_SOURCE_LIMIT],
    );
    for (const r of res.rows) {
      items.push({
        id: `research:${r.id}`,
        kind: 'research',
        phase: researchPhase(r.state),
        resultCode: r.state,
        title: `研究问题当前状态：${RESEARCH_LABELS[r.state] ?? r.state}`,
        summary: `当前状态：${r.state}`,
        occurredAt: iso(r.answered_at ?? r.updated_at ?? r.created_at),
        refs: [{ type: 'research_question', id: r.id }],
      });
    }
  }

  if (want('behavior')) {
    const res = await query<{
      id: string;
      candidate_id: string;
      decision_id: string;
      executor: string;
      state: string;
      reason_code: string | null;
      action_request_id: string | null;
      message_id: string | null;
      proposal_id: string | null;
      created_at: Date | string;
      updated_at: Date | string;
    }>(
      `SELECT e.id, e.candidate_id, e.decision_id, e.executor, e.state, e.reason_code,
              e.action_request_id, e.message_id, e.proposal_id, e.created_at, e.updated_at
       FROM behavior_executions e
       JOIN behavior_candidates c ON c.id=e.candidate_id AND c.tenant_id=e.tenant_id
       WHERE e.tenant_id=$1 AND c.agent_id=$2 AND c.user_id=$3
       ORDER BY e.updated_at DESC LIMIT $4`,
      [tenantId, agentId, userId, PER_SOURCE_LIMIT],
    );
    for (const r of res.rows) {
      let phase: TimelinePhase = 'attempted';
      if (r.state === 'queued') phase = 'queued';
      else if (r.state === 'succeeded') phase = 'completed';
      else if (r.state === 'skipped') phase = 'skipped';
      else if (r.state === 'failed' || r.state === 'unknown_external_outcome') phase = 'failed';
      const refs: TimelineItem['refs'] = [
        { type: 'behavior_candidate', id: r.candidate_id },
        { type: 'behavior_decision', id: r.decision_id },
        { type: 'behavior_execution', id: r.id },
      ];
      if (r.action_request_id) refs.push({ type: 'action_request', id: r.action_request_id });
      if (r.message_id) refs.push({ type: 'message', id: r.message_id });
      if (r.proposal_id) refs.push({ type: 'reflection_proposal', id: r.proposal_id });
      items.push({
        id: `behavior:${r.id}`,
        kind: 'behavior',
        phase,
        resultCode: r.state,
        title: `行为执行：${r.executor}（${r.state}）`,
        summary: r.reason_code ? `原因码：${r.reason_code}` : undefined,
        occurredAt: iso(
          ['succeeded', 'skipped', 'failed', 'unknown_external_outcome'].includes(r.state)
            ? r.updated_at
            : r.created_at,
        ),
        refs,
      });
    }
  }

  if (want('action')) {
    const req = await query<{
      id: string;
      tool_name: string;
      state: string;
      created_at: Date | string;
      updated_at: Date | string;
    }>(
      `SELECT id, tool_name, state, created_at, updated_at
       FROM action_requests
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
       ORDER BY updated_at DESC LIMIT $4`,
      [tenantId, agentId, userId, PER_SOURCE_LIMIT],
    );
    for (const r of req.rows) {
      let phase: TimelinePhase = 'attempted';
      if (r.state === 'proposed') phase = 'planned';
      else if (r.state === 'authorized') phase = 'queued';
      else if (r.state === 'succeeded') phase = 'completed';
      else if (r.state === 'cancelled') phase = 'skipped';
      else if (['failed', 'timed_out', 'unknown_external_outcome'].includes(r.state)) phase = 'failed';
      items.push({
        id: `action_request:${r.id}`,
        kind: 'action',
        phase,
        resultCode: r.state,
        title: `外部动作请求：${r.tool_name}（${r.state}）`,
        occurredAt: iso(
          ['succeeded', 'failed', 'timed_out', 'cancelled', 'unknown_external_outcome'].includes(r.state)
            ? r.updated_at
            : r.created_at,
        ),
        refs: [{ type: 'action_request', id: r.id }],
      });
    }
    const res = await query<{
      id: string;
      action_request_id: string;
      tool_name: string;
      status: string;
      created_at: Date | string;
      completed_at: Date | string | null;
    }>(
      `SELECT r.id, r.action_request_id, ar.tool_name, r.status, r.created_at, r.completed_at
       FROM action_results r
       JOIN action_requests ar ON ar.id=r.action_request_id AND ar.tenant_id=r.tenant_id
       WHERE r.tenant_id=$1 AND ar.agent_id=$2 AND ar.user_id=$3
       ORDER BY COALESCE(r.completed_at, r.created_at) DESC LIMIT $4`,
      [tenantId, agentId, userId, PER_SOURCE_LIMIT],
    );
    for (const r of res.rows) {
      let phase: TimelinePhase = 'attempted';
      if (r.status === 'succeeded') phase = 'completed';
      else if (r.status === 'failed' || r.status === 'timed_out') phase = 'failed';
      else if (r.status === 'cancelled') phase = 'skipped';
      items.push({
        id: `action_result:${r.id}`,
        kind: 'action',
        phase,
        resultCode: r.status,
        title: `动作结果：${r.tool_name}（${r.status}）`,
        occurredAt: iso(r.completed_at ?? r.created_at),
        refs: [
          { type: 'action_request', id: r.action_request_id },
          { type: 'action_result', id: r.id },
        ],
      });
    }
  }

  if (want('proactive')) {
    const res = await query<{
      event_id: string;
      event_type: string;
      aggregate_id: string;
      occurred_at: Date | string;
      payload: Record<string, unknown>;
    }>(
      `SELECT event_id, event_type, aggregate_id, occurred_at, payload
       FROM events
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
         AND event_type IN ('proactive.message.requested','proactive.message.created')
       ORDER BY occurred_at DESC LIMIT $4`,
      [tenantId, agentId, userId, PER_SOURCE_LIMIT],
    );
    for (const r of res.rows) {
      const requested = r.event_type === 'proactive.message.requested';
      const refs: TimelineItem['refs'] = [{ type: 'event', id: r.event_id }];
      if (typeof r.payload?.jobId === 'string') refs.push({ type: 'proactive_job', id: r.payload.jobId });
      if (typeof r.payload?.messageId === 'string') refs.push({ type: 'message', id: r.payload.messageId });
      const ctx = (r.payload?.proactiveContext && typeof r.payload.proactiveContext === 'object'
        ? r.payload.proactiveContext
        : {}) as Record<string, unknown>;
      const summaryParts = [ctx.topicLabel, ctx.whyNow].filter((x): x is string => typeof x === 'string' && x.length > 0);
      items.push({
        id: `proactive:${r.event_id}`,
        kind: 'proactive',
        phase: requested ? 'attempted' : 'completed',
        resultCode: requested ? 'requested' : 'created',
        title: requested ? '主动消息请求已创建（等待发送）' : '主动消息已生成',
        summary: summaryParts.length > 0 ? summaryParts.join('；') : undefined,
        occurredAt: iso(r.occurred_at),
        refs,
      });
    }
    // M14：skipped/failed 来自审计（proactive.message.skipped / proactive.message outcome=failure），不泄漏正文。
    const audits = await query<{
      id: string;
      action: string;
      reason_code: string | null;
      metadata: Record<string, unknown>;
      created_at: Date | string;
    }>(
      `SELECT id, action, reason_code, metadata_redacted AS metadata, created_at
       FROM audit_records
       WHERE tenant_id=$1 AND actor_id='proactive' AND target_type='user' AND target_id=$2
         AND metadata_redacted->>'agentId'=$3
         AND (action='proactive.message.skipped' OR (action='proactive.message' AND outcome='failure'))
       ORDER BY created_at DESC LIMIT $4`,
      [tenantId, userId, agentId, PER_SOURCE_LIMIT],
    );
    for (const a of audits.rows) {
      const skipped = a.action === 'proactive.message.skipped';
      const meta = a.metadata && typeof a.metadata === 'object' ? a.metadata : {};
      const refs: TimelineItem['refs'] = [{ type: 'audit_record', id: a.id }];
      if (typeof meta.jobId === 'string') refs.push({ type: 'proactive_job', id: meta.jobId });
      const reason = a.reason_code ?? (typeof meta.reasonCode === 'string' ? meta.reasonCode : null);
      const summaryParts = [
        reason ? `原因：${reason}` : null,
        typeof meta.topicLabel === 'string' ? `类别：${meta.topicLabel}` : null,
        typeof meta.whyNow === 'string' ? `为什么现在：${meta.whyNow}` : null,
      ].filter((x): x is string => !!x);
      items.push({
        id: `proactive_audit:${a.id}`,
        kind: 'proactive',
        phase: skipped ? 'skipped' : 'failed',
        resultCode: skipped ? 'skipped' : 'failed',
        title: skipped ? '主动消息已跳过' : '主动消息生成失败',
        summary: summaryParts.length > 0 ? summaryParts.join('；') : undefined,
        occurredAt: iso(a.created_at),
        refs,
      });
    }
  }

  if (want('contact_control')) {
    const res = await query<{
      event_id: string;
      event_type: string;
      aggregate_id: string;
      occurred_at: Date | string;
      payload: Record<string, unknown>;
    }>(
      `SELECT event_id, event_type, aggregate_id, occurred_at, payload
       FROM events
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
         AND event_type IN ('contact_control.created','contact_control.resumed')
       ORDER BY occurred_at DESC LIMIT $4`,
      [tenantId, agentId, userId, PER_SOURCE_LIMIT],
    );
    for (const r of res.rows) {
      const created = r.event_type === 'contact_control.created';
      const kind = typeof r.payload?.kind === 'string' ? r.payload.kind : null;
      const topicKey = typeof r.payload?.topicKey === 'string' ? r.payload.topicKey : null;
      const label =
        topicKey && isContactTopicKey(topicKey)
          ? contactTopicLabel(topicKey)
          : null;
      const kindLabel = kind === 'pause_all' ? '暂停全部主动提醒' : kind === 'reduce_topic' ? '减少此类提醒' : '联系节奏调整';
      const summary = created
        ? `${kindLabel}${label ? `：${label}` : ''}`
        : `已恢复：${kindLabel}${label ? `（${label}）` : ''}`;
      items.push({
        id: `contact_control:${r.event_id}`,
        kind: 'contact_control',
        phase: 'completed',
        resultCode: created ? 'created' : 'resumed',
        title: created ? '已设置联系节奏控制' : '已恢复主动提醒',
        summary,
        occurredAt: iso(r.occurred_at),
        refs: [
          { type: 'event', id: r.event_id },
          { type: 'contact_control', id: r.aggregate_id },
        ],
      });
    }
  }

  if (want('relationship')) {
    const res = await query<{
      event_id: string;
      aggregate_id: string;
      occurred_at: Date | string;
      payload: Record<string, unknown>;
    }>(
      `SELECT event_id, aggregate_id, occurred_at, payload
       FROM events
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND event_type='relationship.updated'
       ORDER BY occurred_at DESC LIMIT $4`,
      [tenantId, agentId, userId, PER_SOURCE_LIMIT],
    );
    for (const r of res.rows) {
      items.push({
        id: `relationship:${r.event_id}`,
        kind: 'relationship',
        phase: 'completed',
        resultCode: typeof r.payload?.toState === 'string' ? r.payload.toState : 'updated',
        title: '关系状态已更新',
        summary: typeof r.payload?.toState === 'string' ? `当前状态：${r.payload.toState}` : undefined,
        occurredAt: iso(r.occurred_at),
        refs: [{ type: 'relationship_state', id: r.aggregate_id }],
      });
    }
  }

  if (want('motivation')) {
    const res = await query<{
      event_id: string;
      event_type: string;
      aggregate_id: string;
      occurred_at: Date | string;
      payload: Record<string, unknown>;
    }>(
      `SELECT event_id, event_type, aggregate_id, occurred_at, payload
       FROM events
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
         AND event_type IN ('motivation.candidate_created','motivation.candidate_updated')
       ORDER BY occurred_at DESC LIMIT $4`,
      [tenantId, agentId, userId, PER_SOURCE_LIMIT],
    );
    for (const r of res.rows) {
      const state = typeof r.payload?.state === 'string' ? r.payload.state : null;
      let phase: TimelinePhase = 'attempted';
      if (state === 'pending' || state === 'proposed' || state === 'evaluating') phase = 'queued';
      else if (state === 'active' || state === 'completed') phase = 'completed';
      else if (state === 'rejected' || state === 'cancelled' || state === 'expired') phase = 'skipped';
      items.push({
        id: `motivation:${r.event_id}`,
        kind: 'motivation',
        phase,
        resultCode: state ?? r.event_type,
        title: r.event_type === 'motivation.candidate_created' ? '动机候选已创建' : '动机候选状态已更新',
        summary: state ? `当前状态：${state}` : undefined,
        occurredAt: iso(r.occurred_at),
        refs: [{ type: 'motivation_candidate', id: r.aggregate_id }],
      });
    }
  }

  const dedup = new Map<string, TimelineItem>();
  for (const item of items) {
    if (!dedup.has(item.id)) dedup.set(item.id, item);
  }
  const sorted = [...dedup.values()].sort(sortDesc);
  const afterCursor = cursor ? sorted.filter((item) => isAfterCursor(item, cursor)) : sorted;
  const page = afterCursor.slice(0, limit);
  const hasMore = afterCursor.length > limit;
  return {
    items: page,
    nextCursor: hasMore && page.length > 0 ? encodeCursor(page[page.length - 1]!) : null,
  };
}
import { normalizeAssistantOutput } from '@pilgrim/contracts';
import { query } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import { AppError } from '../lib/errors.js';
import { createHash } from 'node:crypto';

/** 业务日期必须是 YYYY-MM-DD；按所选时区生成 UTC 半开区间 [start,end)。 */
export function parseLocalDate(date: string): { y: number; m: number; d: number } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) throw AppError.validation('date 需为 YYYY-MM-DD');
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) {
    throw AppError.validation('无效日期');
  }
  return { y, m: mo, d };
}

function tzOffsetMs(instant: Date, timeZone: string): number {
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    throw AppError.validation('无效时区');
  }
  const parts = Object.fromEntries(fmt.formatToParts(instant).map((p) => [p.type, p.value])) as Record<string, string>;
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
  return asUtc - instant.getTime();
}

function localMidnightUtc(y: number, m: number, d: number, timeZone: string): Date {
  const utcGuess = Date.UTC(y, m - 1, d, 0, 0, 0);
  let ms = utcGuess - tzOffsetMs(new Date(utcGuess), timeZone);
  // 夏令时切换日再迭代一次校正偏移。
  ms = utcGuess - tzOffsetMs(new Date(ms), timeZone);
  return new Date(ms);
}

export function localDateRangeUtc(date: string, timeZone: string): { start: Date; end: Date; startIso: string; endIso: string } {
  const { y, m, d } = parseLocalDate(date);
  const start = localMidnightUtc(y, m, d, timeZone);
  const next = new Date(Date.UTC(y, m - 1, d + 1));
  const end = localMidnightUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), timeZone);
  return { start, end, startIso: start.toISOString(), endIso: end.toISOString() };
}

async function tableExists(name: string): Promise<boolean> {
  const res = await query<{ reg: string | null }>(`SELECT to_regclass($1)::text AS reg`, [`public.${name}`]);
  return Boolean(res.rows[0]?.reg);
}

export interface GrowthDayResult {
  date: string;
  timeZone: string;
  range: { start: string; end: string };
  today: Array<{ id: string; source: string; title: string; occurredAt: string; refs: unknown[] }>;
  leftForTomorrow: Array<{ id: string; title: string; state: string; pauseReason: string | null; resumeAfter: string | null; progress: unknown }>;
  pendingDecisions: Array<{
    id: string;
    draftId?: string;
    toolName: string;
    state: string;
    createdAt: string;
    platform?: string;
    action?: string;
    content?: string;
    audience?: Record<string, unknown>;
    contentHash?: string;
    draftVersion?: number;
    actionState?: string | null;
    argsHash?: string | null;
    actionVersion?: number | null;
    expiresAt?: string | null;
  }>;
  diary: { state: string; version: number; content: string; facts: unknown[]; feelings: unknown[]; speculation: unknown[]; evidenceRefs: unknown[] } | null;
  diaryStatus: 'available' | 'not_generated' | 'paused';
  modelCalls: 0;
}

/** S1：按本地日期聚合“她的今天”；客观时间线不调用模型，不用首页前三条冒充整天。 */
export async function getGrowthDay(tenantId: string, agentId: string, userId: string, date: string, timeZone: string): Promise<GrowthDayResult> {
  const range = localDateRangeUtc(date, timeZone || 'Asia/Shanghai');
  const today: GrowthDayResult['today'] = [];
  if (await tableExists('growth_activities')) {
    const acts = await query(
      `SELECT id, kind, title, step, state, pause_reason, resume_after, progress, updated_at
       FROM growth_activities
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
         AND updated_at >= $4 AND updated_at < $5
       ORDER BY updated_at ASC, id ASC LIMIT 400`,
      [tenantId, agentId, userId, range.start, range.end],
    );
    for (const r of acts.rows) {
      today.push({
        id: `activity:${r.id}`,
        source: 'growth_activity',
        title: `${String(r.title)} · ${String(r.step)}`,
        occurredAt: new Date(String(r.updated_at)).toISOString(),
        refs: [{ type: 'growth_activity', id: r.id }],
      });
    }
  }
  if (await tableExists('messages')) {
    const msgs = await query(
      `SELECT m.id, m.role, m.content, m.created_at, m.conversation_id
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       WHERE m.tenant_id=$1 AND m.created_at >= $2 AND m.created_at < $3 AND c.agent_id=$4
       ORDER BY m.created_at ASC, m.id ASC LIMIT 400`,
      [tenantId, range.start, range.end, agentId],
    );
    for (const r of msgs.rows) {
      const isAssistant = r.role === 'assistant';
      const rawContent = String(r.content ?? '');
      const canonical = isAssistant ? normalizeAssistantOutput(rawContent).content : rawContent;
      if (isAssistant && !canonical.trim()) continue;
      const text = canonical.replace(/\s+/g, ' ').trim().slice(0, 80);
      today.push({
        id: `message:${r.id}`,
        source: 'conversation',
        title: `${isAssistant ? '她说' : '你说'}：${text || '（媒体/语音）'}`,
        occurredAt: new Date(String(r.created_at)).toISOString(),
        refs: [{ type: 'message', id: r.id }, { type: 'conversation', id: r.conversation_id }],
      });
    }
  }
  today.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));

  let leftForTomorrow: GrowthDayResult['leftForTomorrow'] = [];
  if (await tableExists('growth_activities')) {
    const pending = await query(
      `SELECT id, title, state, pause_reason, resume_after, progress
       FROM growth_activities
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND state IN ('active','paused')
       ORDER BY COALESCE(resume_after, updated_at) ASC LIMIT 50`,
      [tenantId, agentId, userId],
    );
    leftForTomorrow = pending.rows.map((r) => ({
      id: String(r.id),
      title: String(r.title),
      state: String(r.state),
      pauseReason: r.pause_reason ? String(r.pause_reason) : null,
      resumeAfter: r.resume_after ? new Date(String(r.resume_after)).toISOString() : null,
      progress: r.progress ?? {},
    }));
  }

  let pendingDecisions: GrowthDayResult['pendingDecisions'] = [];
  if (await tableExists('social_drafts')) {
    const drafts = await query(
      `SELECT d.id, d.platform, d.action, d.audience, d.content, d.content_hash, d.version AS draft_version,
              d.expires_at, d.state, d.created_at, d.approval_action_id, a.tool_name,
              a.state AS action_state, a.args_hash, a.version AS action_version
       FROM social_drafts d LEFT JOIN action_requests a ON a.id = d.approval_action_id
       WHERE d.tenant_id=$1 AND d.agent_id=$2 AND d.user_id=$3 AND d.state IN ('pending_confirmation','approved','queued')
       ORDER BY d.updated_at DESC LIMIT 50`,
      [tenantId, agentId, userId],
    );
    pendingDecisions = drafts.rows.map((r) => ({
      id: String(r.approval_action_id ?? r.id),
      draftId: String(r.id),
      toolName: String(r.tool_name ?? r.action),
      state: String(r.state),
      createdAt: new Date(String(r.created_at)).toISOString(),
      platform: String(r.platform ?? ''),
      action: String(r.action ?? ''),
      content: String(r.content ?? ''),
      audience: (r.audience ?? {}) as Record<string, unknown>,
      contentHash: String(r.content_hash ?? ''),
      draftVersion: Number(r.draft_version ?? 1),
      actionState: r.action_state === null || r.action_state === undefined ? null : String(r.action_state),
      argsHash: r.args_hash === null || r.args_hash === undefined ? null : String(r.args_hash),
      actionVersion: r.action_version === null || r.action_version === undefined ? null : Number(r.action_version),
      expiresAt: r.expires_at ? new Date(String(r.expires_at)).toISOString() : null,
    }));
  }

  let diary: GrowthDayResult['diary'] = null;
  let diaryStatus: GrowthDayResult['diaryStatus'] = 'not_generated';
  if (await tableExists('growth_day_journals')) {
    const d = await query(
      `SELECT state, version, content, facts, feelings, speculation, evidence_refs
       FROM growth_day_journals
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND local_date=$4
       ORDER BY version DESC LIMIT 1`,
      [tenantId, agentId, userId, date],
    );
    if (d.rows[0]) {
      const r = d.rows[0];
      diary = {
        state: String(r.state),
        version: Number(r.version),
        content: String(r.content ?? ''),
        facts: Array.isArray(r.facts) ? r.facts : [],
        feelings: Array.isArray(r.feelings) ? r.feelings : [],
        speculation: Array.isArray(r.speculation) ? r.speculation : [],
        evidenceRefs: Array.isArray(r.evidence_refs) ? r.evidence_refs : [],
      };
      diaryStatus = diary.state === 'paused' ? 'paused' : 'available';
    }
  }
  return {
    date,
    timeZone: timeZone || 'Asia/Shanghai',
    range: { start: range.startIso, end: range.endIso },
    today,
    leftForTomorrow,
    pendingDecisions,
    diary,
    diaryStatus,
    modelCalls: 0,
  };
}

/** S1：生成/更新日记投影；无素材保持空白，事实与感受/推测分开，同一事实集不重复产生版本。 */
export async function generateGrowthDayDiary(
  tenantId: string,
  agentId: string,
  userId: string,
  date: string,
  timeZone: string,
) {
  const day = await getGrowthDay(tenantId, agentId, userId, date, timeZone);
  const facts = day.today.map((t) => ({ text: t.title, occurredAt: t.occurredAt, refs: t.refs }));
  const sourceHash = createHash('sha256').update(JSON.stringify(facts)).digest('hex');
  if (day.diary) {
    const existing = await query(
      `SELECT source_hash, version FROM growth_day_journals WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND local_date=$4 ORDER BY version DESC LIMIT 1`,
      [tenantId, agentId, userId, date],
    );
    if (String(existing.rows[0]?.source_hash ?? '') === sourceHash) return { ...day, diaryStatus: 'available' as const };
  }
  const current = await query(
    `SELECT COALESCE(MAX(version),0)::int AS v FROM growth_day_journals WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND local_date=$4`,
    [tenantId, agentId, userId, date],
  );
  const version = Number(current.rows[0]?.v ?? 0) + 1;
  const content = facts.length
    ? `今天记录了 ${facts.length} 件小事：${facts.slice(0, 4).map((f) => f.text).join('；')}${facts.length > 4 ? ' 等' : ''}。`
    : '';
  const pinned = await query(
    `SELECT paused FROM growth_day_journal_settings WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`,
    [tenantId, agentId, userId],
  ).catch(() => ({ rows: [] as Record<string, unknown>[] }));
  if (pinned.rows[0]?.paused) return { ...day, diaryStatus: 'paused' as const };
  const id = newId();
  await query(
    `INSERT INTO growth_day_journals(
       id, tenant_id, agent_id, user_id, local_date, time_zone, version, state, content,
       facts, feelings, speculation, evidence_refs, source_hash
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,'generated',$8,$9::jsonb,'[]'::jsonb,'[]'::jsonb,$10::jsonb,$11)`,
    [
      id,
      tenantId,
      agentId,
      userId,
      date,
      day.timeZone,
      version,
      content,
      JSON.stringify(facts),
      JSON.stringify(facts.flatMap((f) => f.refs)),
      sourceHash,
    ],
  );
  const after = await getGrowthDay(tenantId, agentId, userId, date, timeZone);
  return after;
}

export async function setGrowthDiaryPaused(tenantId: string, agentId: string, userId: string, paused: boolean) {
  await query(
    `CREATE TABLE IF NOT EXISTS growth_day_journal_settings (
       tenant_id uuid NOT NULL, agent_id uuid NOT NULL, user_id uuid NOT NULL,
       paused boolean NOT NULL DEFAULT false, updated_at timestamptz NOT NULL DEFAULT now(),
       PRIMARY KEY (tenant_id, agent_id, user_id)
     )`,
    [],
  ).catch(() => undefined);
  await query(
    `INSERT INTO growth_day_journal_settings(tenant_id, agent_id, user_id, paused)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT (tenant_id, agent_id, user_id) DO UPDATE SET paused=EXCLUDED.paused, updated_at=now()`,
    [tenantId, agentId, userId, paused],
  );
  return { paused };
}

/** S2/H4：活动状态机；拒绝/取消后不补跑，恢复从最后确认步骤继续。 */
export async function createGrowthActivity(
  tenantId: string,
  agentId: string,
  userId: string,
  input: {
    goalId?: string | null;
    interestId?: string | null;
    kind: 'photo_select' | 'photo_study' | 'video_watch' | 'other';
    title: string;
    step?: string;
    progress?: Record<string, unknown>;
    evidenceRefs?: unknown[];
    inputVersion?: string;
    resumeAfter?: string | null;
    groupKey?: string | null;
    constraints?: unknown[];
    mediaRefs?: unknown[];
  },
) {
  const id = newId();
  const res = await query(
    `INSERT INTO growth_activities(
       id, tenant_id, agent_id, user_id, goal_id, interest_id, kind, title, step, progress,
       evidence_refs, input_version, state, resume_after, group_key, constraints, media_refs
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12,$13,$14,$15,$16::jsonb,$17::jsonb)
     RETURNING *`,
    [
      id,
      tenantId,
      agentId,
      userId,
      input.goalId ?? null,
      input.interestId ?? null,
      input.kind,
      input.title,
      input.step ?? 'planned',
      JSON.stringify(input.progress ?? {}),
      JSON.stringify(input.evidenceRefs ?? []),
      input.inputVersion ?? 'v1',
      'active',
      input.resumeAfter ?? null,
      input.groupKey ?? null,
      JSON.stringify(input.constraints ?? []),
      JSON.stringify(input.mediaRefs ?? []),
    ],
  );
  return res.rows[0];
}

/** S2：同日/同组约束续接；不同组或换模型不泛化（只返回 scope 匹配的约束）。 */
export function effectiveActivityConstraints(
  row: { group_key?: string | null; constraints?: unknown },
  currentGroupKey: string | null,
): Array<{ text?: string; scope?: string | null; [key: string]: unknown }> {
  if (!row.group_key || row.group_key !== currentGroupKey) return [];
  const list = Array.isArray(row.constraints) ? row.constraints : [];
  return list.filter((c): c is Record<string, unknown> => !!c && typeof c === 'object') as Array<{ text?: string; scope?: string | null }>;
}

/** S2：跨隔天/重启扫描到期暂停活动；目标取消不补跑，过期媒体只提示重选。 */
export async function resumeDueGrowthActivities(tenantId: string, now = new Date(), limit = 50) {
  const due = await query(
    `SELECT id, agent_id, user_id FROM growth_activities
     WHERE tenant_id=$1 AND state='paused' AND resume_after IS NOT NULL AND resume_after <= $2
     ORDER BY resume_after ASC, id ASC LIMIT $3`,
    [tenantId, now, Math.max(1, Math.min(200, limit))],
  );
  const result = { resumed: 0, pausedForMedia: 0, cancelledForGoal: 0 };
  for (const r of due.rows) {
    const after = await transitionGrowthActivity(tenantId, String(r.agent_id), String(r.user_id), String(r.id), 'resume', {
      resumeAfter: null,
    });
    if (after?.state === 'cancelled') result.cancelledForGoal += 1;
    else if (after?.state === 'paused') result.pausedForMedia += 1;
    else if (after?.state === 'active') result.resumed += 1;
  }
  return result;
}

export async function transitionGrowthActivity(
  tenantId: string,
  agentId: string,
  userId: string,
  activityId: string,
  action: 'pause' | 'resume' | 'cancel',
  input: { reason?: string; expectedVersion?: string; resumeAfter?: string | null; step?: string; progress?: Record<string, unknown> } = {},
) {
  const cur = await query(
    `SELECT * FROM growth_activities WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND id=$4`,
    [tenantId, agentId, userId, activityId],
  );
  const row = cur.rows[0];
  if (!row) throw new AppError('NOT_FOUND', '活动不存在');
  if (input.expectedVersion && String(row.input_version) !== input.expectedVersion) {
    throw AppError.conflict('VERSION_CONFLICT', '活动已更新，请刷新后重试');
  }
  if (row.state === 'cancelled') throw AppError.conflict('IDEMPOTENCY_CONFLICT', '已取消活动不能恢复或修改');
  if (action === 'cancel') {
    const res = await query(
      `UPDATE growth_activities
       SET state='cancelled', lifecycle_state='cancelled', step='cancelled',
           cancel_intent=true, cancel_requested_at=now(), activity_generation=activity_generation+1,
           pause_reason=$4, completed_at=now(),
           progress=COALESCE(progress,'{}'::jsonb) || jsonb_build_object(
             'lifecycle','cancelled','cancelledAt',now(),'cancelReason',$4::text,
             'lifecycleHistory', COALESCE(progress->'lifecycleHistory','[]'::jsonb) || jsonb_build_array(jsonb_build_object('lifecycle','cancelled','at',now(),'reasonCode',$4::text))
           ),
           updated_at=now()
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND id=$5 RETURNING *`,
      [tenantId, agentId, userId, input.reason ?? 'user_cancelled', activityId],
    );
    return res.rows[0];
  }
  if (action === 'pause') {
    const res = await query(
      `UPDATE growth_activities
       SET state='paused', lifecycle_state='paused', pause_reason=$4, resume_after=$6::timestamptz,
           activity_generation=activity_generation+1,
           step=COALESCE($7::text, step), progress=COALESCE($8::jsonb, progress) || jsonb_build_object(
             'lifecycle','paused','resumeAfter', $6::timestamptz,
             'pausedFromLifecycle', COALESCE(lifecycle_state, step, 'selected')
           ), updated_at=now()
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND id=$5 RETURNING *`,
      [
        tenantId, agentId, userId, input.reason ?? 'paused', activityId,
        input.resumeAfter ?? null,
        input.step ?? null,
        input.progress ? JSON.stringify(input.progress) : null,
      ],
    );
    return res.rows[0];
  }
  if (row.state === 'completed') return row;
  // S2：目标已取消/归档则不再补跑；用户取消或拒绝也不恢复。
  if (row.goal_id) {
    const goal = await query(`SELECT state, deleted_at FROM goals WHERE tenant_id=$1 AND id=$2`, [tenantId, row.goal_id]);
    const g = goal.rows[0];
    if (g && (g.deleted_at || ['cancelled', 'archived'].includes(String(g.state)))) {
      const cancelled = await query(
        `UPDATE growth_activities
         SET state='cancelled', lifecycle_state='cancelled', step='cancelled',
             cancel_intent=true, cancel_requested_at=now(), activity_generation=activity_generation+1,
             pause_reason='goal_cancelled', completed_at=now(), updated_at=now()
         WHERE tenant_id=$1 AND id=$2 RETURNING *`,
        [tenantId, activityId],
      );
      return cancelled.rows[0];
    }
  }
  // S2：媒体引用过期只提示重新选择，不假装仍能看到。
  const mediaRefs = Array.isArray(row.media_refs) ? row.media_refs : [];
  const mediaIds = mediaRefs
    .map((m) => (typeof m === 'string' ? m : m && typeof m === 'object' && typeof (m as Record<string, unknown>).mediaId === 'string' ? (m as Record<string, unknown>).mediaId as string : ''))
    .filter(Boolean);
  if (mediaIds.length > 0) {
    const live = await query(`SELECT id FROM media_objects WHERE tenant_id=$1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL`, [tenantId, mediaIds]);
    const liveSet = new Set(live.rows.map((m) => String(m.id)));
    if (mediaIds.some((id) => !liveSet.has(id))) {
      const paused = await query(
        `UPDATE growth_activities
         SET state='paused', lifecycle_state='paused', pause_reason='media_expired', resume_after=NULL,
             activity_generation=activity_generation+1,
             progress = COALESCE(progress, '{}'::jsonb) || '{"requiresReselect":true,"lifecycle":"paused","pausedFromLifecycle":"acquiring"}'::jsonb,
             updated_at=now()
         WHERE tenant_id=$1 AND id=$2 RETURNING *`,
        [tenantId, activityId],
      );
      return paused.rows[0];
    }
  }
  const res = await query(
    `UPDATE growth_activities
     SET state='active', lifecycle_state=CASE WHEN kind='video_watch' AND plugin_instance_id IS NOT NULL THEN 'queued' ELSE COALESCE(lifecycle_state,'selected') END,
         pause_reason=NULL, resume_after=$4,
         step=CASE WHEN kind='video_watch' AND plugin_instance_id IS NOT NULL THEN 'queued' ELSE COALESCE($5, step) END,
         activity_generation=CASE WHEN state='paused' THEN activity_generation+1 ELSE activity_generation END,
         progress=COALESCE($6::jsonb, progress) || jsonb_build_object(
           'lifecycle', CASE WHEN kind='video_watch' AND plugin_instance_id IS NOT NULL THEN 'queued' ELSE COALESCE(progress->>'lifecycle','selected') END,
           'resumedAt', now(),
           'lifecycleHistory', COALESCE(progress->'lifecycleHistory','[]'::jsonb) || jsonb_build_array(jsonb_build_object('lifecycle','queued','at',now(),'reasonCode','activity_resumed'))
         ), updated_at=now()
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND id=$7 RETURNING *`,
    [
      tenantId,
      agentId,
      userId,
      input.resumeAfter ?? null,
      input.step ?? null,
      input.progress ? JSON.stringify(input.progress) : null,
      activityId,
    ],
  );
  return res.rows[0];
}
/* ============================================================================
 * M15.5 收尾：主人实时交互与后台自主活动的协调
 * 主人发来消息时先保存真实活动进度并暂停；对话结束后再按当前情况决定恢复/保持暂停/取消。
 * ========================================================================== */

export interface InteractionPauseResult {
  pausedIds: string[];
  preserved: Array<{ id: string; step: string | null; progress: Record<string, unknown> }>;
}

export async function pauseActiveGrowthActivitiesForOwnerInteraction(input: {
  tenantId: string;
  agentId: string;
  userId: string;
  conversationId: string;
  reason?: string;
}): Promise<InteractionPauseResult> {
  const rows = await query<{ id: string; step: string | null; progress: unknown; state: string }>(
    `SELECT id, step, progress, state FROM growth_activities
      WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND state='active'
      ORDER BY updated_at DESC`,
    [input.tenantId, input.agentId, input.userId],
  );
  const pausedIds: string[] = [];
  const preserved: InteractionPauseResult['preserved'] = [];
  for (const row of rows.rows) {
    const progress = row.progress && typeof row.progress === 'object' ? (row.progress as Record<string, unknown>) : {};
    const snapshot = {
      ...progress,
      interactionPause: {
        conversationId: input.conversationId,
        pausedAt: new Date().toISOString(),
        previousStep: row.step,
        previousState: row.state,
        reason: input.reason ?? 'owner_interaction',
      },
    };
    const upd = await query<{ id: string }>(
      `UPDATE growth_activities
          SET state='paused', lifecycle_state='paused', pause_reason=$4, resume_after=NULL,
              activity_generation=activity_generation+1,
              progress=$5::jsonb || jsonb_build_object('lifecycle','paused','interactionPause',
                COALESCE($5::jsonb->'interactionPause','{}'::jsonb) || jsonb_build_object('previousLifecycle', COALESCE(lifecycle_state, step, 'selected'))),
              updated_at=now()
        WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND id=$6 AND state='active'
        RETURNING id`,
      [input.tenantId, input.agentId, input.userId, input.reason ?? 'owner_interaction', JSON.stringify(snapshot), row.id],
    );
    if (upd.rows[0]) {
      pausedIds.push(row.id);
      preserved.push({ id: row.id, step: row.step, progress: { ...progress } });
    }
  }
  return { pausedIds, preserved };
}

export async function resumeGrowthActivitiesAfterOwnerTurn(input: {
  tenantId: string;
  agentId: string;
  userId: string;
  conversationId: string;
  outcome: 'completed' | 'cancelled' | 'failed';
  userText?: string | null;
}): Promise<{ decision: 'resumed' | 'stayed_paused' | 'cancelled' | 'none'; affectedIds: string[] }> {
  const paused = await query<{ id: string; progress: unknown }>(
    `SELECT id, progress FROM growth_activities
      WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
        AND state='paused' AND pause_reason='owner_interaction'`,
    [input.tenantId, input.agentId, input.userId],
  );
  if (paused.rows.length === 0) return { decision: 'none', affectedIds: [] };
  const ids = paused.rows.map((r) => String(r.id));
  if (input.outcome !== 'completed') {
    await query(
      `UPDATE growth_activities
          SET pause_reason='interaction_interrupted', lifecycle_state='paused',
              progress=COALESCE(progress,'{}'::jsonb) || $4::jsonb, updated_at=now()
        WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND id = ANY($5::uuid[])`,
      [input.tenantId, input.agentId, input.userId, JSON.stringify({ lastInteractionOutcome: input.outcome }), ids],
    );
    return { decision: 'stayed_paused', affectedIds: ids };
  }
  const text = String(input.userText ?? '').trim();
  if (/(取消|不做了|别继续|不用继续|停止这个活动|不要做了)/.test(text)) {
    await query(
      `UPDATE growth_activities
          SET state='cancelled', lifecycle_state='cancelled', step='cancelled',
              cancel_intent=true, cancel_requested_at=now(), activity_generation=activity_generation+1,
              pause_reason='user_cancelled_after_interaction', completed_at=now(),
              progress=COALESCE(progress,'{}'::jsonb) || $4::jsonb, updated_at=now()
        WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND id = ANY($5::uuid[])`,
      [input.tenantId, input.agentId, input.userId, JSON.stringify({ lastInteractionOutcome: 'user_cancelled', lifecycle: 'cancelled' }), ids],
    );
    return { decision: 'cancelled', affectedIds: ids };
  }
  if (/(先停|暂停|等一下|先别继续|先歇会|先休息)/.test(text)) {
    await query(
      `UPDATE growth_activities
          SET pause_reason='user_paused', lifecycle_state='paused',
              progress=COALESCE(progress,'{}'::jsonb) || $4::jsonb, updated_at=now()
        WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND id = ANY($5::uuid[])`,
      [input.tenantId, input.agentId, input.userId, JSON.stringify({ lastInteractionOutcome: 'user_paused', lifecycle: 'paused' }), ids],
    );
    return { decision: 'stayed_paused', affectedIds: ids };
  }
  const resumed = await query<{ id: string }>(
    `UPDATE growth_activities
        SET state='active', lifecycle_state='queued', step=CASE WHEN kind='video_watch' AND plugin_instance_id IS NOT NULL THEN 'queued' ELSE step END,
            pause_reason=NULL, resume_after=NULL, activity_generation=activity_generation+1,
            progress=(COALESCE(progress,'{}'::jsonb) - 'interactionPause')
              || jsonb_build_object('resumedAfterInteractionAt', now(), 'interactionConversationId', $4::text,
                   'lifecycle','queued',
                   'lifecycleHistory', COALESCE(progress->'lifecycleHistory','[]'::jsonb) || jsonb_build_array(jsonb_build_object('lifecycle','queued','at',now(),'reasonCode','owner_interaction_completed'))),
            updated_at=now()
      WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
        AND state='paused' AND pause_reason='owner_interaction' AND id = ANY($5::uuid[])
      RETURNING id`,
    [input.tenantId, input.agentId, input.userId, input.conversationId, ids],
  );
  return { decision: 'resumed', affectedIds: resumed.rows.map((r) => String(r.id)) };
}

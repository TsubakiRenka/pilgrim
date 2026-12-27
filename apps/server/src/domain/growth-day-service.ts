import { normalizeAssistantOutput } from '@pilgrim/contracts';
import { query, withTransaction } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import { AppError } from '../lib/errors.js';
import { createHash } from 'node:crypto';
import { completeChat, preflightCapability } from '../capabilities/gateway.js';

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
  diary: {
    id: string;
    state: string;
    version: number;
    content: string;
    facts: unknown[];
    feelings: unknown[];
    speculation: unknown[];
    evidenceRefs: unknown[];
    tier: string;
    generationStatus: string;
    degradedReason: string | null;
    emptyReason: string | null;
    modelCalls: number;
    visibility: 'private' | 'shared' | 'public';
    publishedAt: string | null;
    publishApprovalId: string | null;
    contentKind: string;
    l1Material: Record<string, unknown>;
  } | null;
  diaryStatus: 'available' | 'not_generated' | 'paused';
  modelCalls: number;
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
      `SELECT id, state, version, content, facts, feelings, speculation, evidence_refs,
              tier, generation_status, degraded_reason, empty_reason, model_calls,
              visibility, published_at, publish_approval_id, content_kind, l1_material
       FROM growth_day_journals
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND local_date=$4
       ORDER BY version DESC LIMIT 1`,
      [tenantId, agentId, userId, date],
    );
    if (d.rows[0]) {
      const r = d.rows[0];
      diary = {
        id: String(r.id),
        state: String(r.state),
        version: Number(r.version),
        content: String(r.content ?? ''),
        facts: Array.isArray(r.facts) ? r.facts : [],
        feelings: Array.isArray(r.feelings) ? r.feelings : [],
        speculation: Array.isArray(r.speculation) ? r.speculation : [],
        evidenceRefs: Array.isArray(r.evidence_refs) ? r.evidence_refs : [],
        tier: String(r.tier ?? 'L0'),
        generationStatus: String(r.generation_status ?? 'generated'),
        degradedReason: r.degraded_reason ? String(r.degraded_reason) : null,
        emptyReason: r.empty_reason ? String(r.empty_reason) : null,
        modelCalls: Number(r.model_calls ?? 0),
        visibility: (['private','shared','public'].includes(String(r.visibility)) ? String(r.visibility) : 'private') as 'private' | 'shared' | 'public',
        publishedAt: r.published_at ? new Date(String(r.published_at)).toISOString() : null,
        publishApprovalId: r.publish_approval_id ? String(r.publish_approval_id) : null,
        contentKind: String(r.content_kind ?? 'diary'),
        l1Material: r.l1_material && typeof r.l1_material === 'object' && !Array.isArray(r.l1_material)
          ? (r.l1_material as Record<string, unknown>)
          : {},
      };
      diaryStatus = diary.state === 'paused' ? 'paused' : 'available';
    }
  }
  const callSummary = diary ? { modelCalls: diary.modelCalls } : { modelCalls: 0 };
  return {
    date,
    timeZone: timeZone || 'Asia/Shanghai',
    range: { start: range.startIso, end: range.endIso },
    today,
    leftForTomorrow,
    pendingDecisions,
    diary,
    diaryStatus,
    modelCalls: callSummary.modelCalls,
  };
}

interface DiaryCandidate {
  id: string;
  kind: 'conversation' | 'activity' | 'goal' | 'shared_experience' | 'knowledge' | 'moment';
  text: string;
  occurredAt: string;
  refs: unknown[];
}

function technicalDiaryText(raw: string): string {
  // 技术协议/工具结果/动作提案不是个人经历；先剥离再判断是否仍有真实交流内容。
  return raw
    .replace(/```action-proposal[\s\S]*?```/gi, ' ')
    .replace(/<action_proposal>[\s\S]*?<\/action_proposal>/gi, ' ')
    .replace(/```(?:json)?\s*[\s\S]*?```/gi, (m) => (m.length > 400 ? ' ' : m))
    .replace(/\[(?:工具结果|tool_result|action_result)[^\]]*\]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isTechnicalDiaryPhrase(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (/^(?:\/|\{|\[|错误|error|failed|denied|success|ok\b)/i.test(t)) return true;
  if (/(?:action-proposal|tool_result|plugin_call|voice\.speak|插件调用|执行动作|状态机|生命周期|heartbeat|健康检查)/i.test(t)) return true;
  return false;
}

/**
 * S1/M15.5.2：只收集“真实生活事件”作为日记素材；
 * 请求、失败、删除、状态机/生命周期进度、工具结果与技术日志一律不进入候选。
 */
async function collectDiaryCandidates(tenantId: string, agentId: string, userId: string, range: { start: Date; end: Date }): Promise<DiaryCandidate[]> {
  const out: DiaryCandidate[] = [];
  // 1) 真实对话：排除工具/系统消息、纯技术内容、动作提案和工具结果。
  // C-05：早晚双窗口联合采样（最早 120 条 + 最晚 120 条，按 created_at ASC, id ASC 稳定去重排序），
  // 确保超 200 条消息、同时间戳、迟到与跨日/时区边界下绝不漏掉晚间重要事件。
  if (await tableExists('messages')) {
    const msgs = await query(
      `SELECT id, role, content, created_at, conversation_id, meta FROM (
         (SELECT m.id, m.role, m.content, m.created_at, m.conversation_id, m.meta
          FROM messages m
          JOIN conversations c ON c.id = m.conversation_id
          WHERE m.tenant_id=$1 AND m.created_at >= $2 AND m.created_at < $3
            AND c.agent_id=$4 AND c.user_id=$5 AND m.deleted_at IS NULL
            AND c.deleted_at IS NULL
            AND m.role IN ('user','assistant')
            AND COALESCE((m.meta->>'technicalOnly')::boolean, false) = false
          ORDER BY m.created_at ASC, m.id ASC LIMIT 120)
         UNION
         (SELECT m.id, m.role, m.content, m.created_at, m.conversation_id, m.meta
          FROM messages m
          JOIN conversations c ON c.id = m.conversation_id
          WHERE m.tenant_id=$1 AND m.created_at >= $2 AND m.created_at < $3
            AND c.agent_id=$4 AND c.user_id=$5 AND m.deleted_at IS NULL
            AND c.deleted_at IS NULL
            AND m.role IN ('user','assistant')
            AND COALESCE((m.meta->>'technicalOnly')::boolean, false) = false
          ORDER BY m.created_at DESC, m.id DESC LIMIT 120)
       ) sampled
       ORDER BY created_at ASC, id ASC`,
      [tenantId, range.start, range.end, agentId, userId],
    );
    for (const r of msgs.rows) {
      const meta = (r.meta ?? {}) as Record<string, unknown>;
      if (meta.skipDiary === true || meta.skipMemoryExtract === true) continue;
      // C-02：私人日记严格排除群聊与第三方私聊消息（即使 meta 缺失，也检查行级 visibility_scope / group_id）。
      const rowVis = typeof (r as Record<string, unknown>).visibility_scope === 'string' ? String((r as Record<string, unknown>).visibility_scope) : null;
      const rowGroupId = (r as Record<string, unknown>).group_id ?? null;
      const vis = rowVis ?? (typeof meta.visibilityScope === 'string' ? meta.visibilityScope : typeof meta.visibility_scope === 'string' ? meta.visibility_scope : 'private');
      const channel = typeof meta.channel === 'string' ? meta.channel : '';
      if (vis !== 'private' || rowGroupId || meta.groupId || meta.group_id || meta.thirdParty === true || meta.third_party === true || channel === 'qq_group' || channel === 'qq_third_party') {
        continue;
      }
      let text = String(r.content ?? '');
      if (String(r.role) === 'assistant') {
        try { text = normalizeAssistantOutput(text).content; } catch { /* keep */ }
      }
      text = technicalDiaryText(text);
      if (text.length < 4 || text.length > 300) {
        if (text.length < 4) continue;
        text = `${text.slice(0, 300)}…`;
      }
      if (isTechnicalDiaryPhrase(text)) continue;
      const speaker: 'owner' | 'agent' = String(r.role) === 'assistant' ? 'agent' : 'owner';
      out.push({
        id: `message:${r.id}`,
        kind: 'conversation',
        speaker,
        // 对话参与者 ≠ 事件共同经历参与者：普通对话默认仅记录 speaker 为事件线索，不默认归为双方共同经历。
        conversationParticipants: ['owner', 'agent'],
        eventParticipants: [speaker],
        text: text.slice(0, 160),
        occurredAt: new Date(String(r.created_at)).toISOString(),
        refs: [{ type: 'message', id: r.id }, { type: 'conversation', id: r.conversation_id }],
      } as DiaryCandidate & { speaker?: string; conversationParticipants?: string[]; eventParticipants?: string[] });
    }
  }
  // 2) 成长活动：仅 completed 或“有真实证据/产出的进行中活动”；失败/取消/状态切换不计入。
  if (await tableExists('growth_activities')) {
    const acts = await query(
      `SELECT id, kind, title, state, step, progress, evidence_refs, updated_at, completed_at
       FROM growth_activities
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
         AND COALESCE(completed_at, updated_at) >= $4 AND COALESCE(completed_at, updated_at) < $5
         AND state IN ('completed','active','watching')
       ORDER BY COALESCE(completed_at, updated_at) ASC, id ASC LIMIT 80`,
      [tenantId, agentId, userId, range.start, range.end],
    );
    for (const r of acts.rows) {
      const title = String(r.title ?? '').replace(/\s+/g, ' ').trim();
      if (!title || isTechnicalDiaryPhrase(title)) continue;
      const state = String(r.state);
      const progress = (r.progress ?? {}) as Record<string, unknown>;
      const evidenceCount = Array.isArray(r.evidence_refs) ? r.evidence_refs.length : 0;
      // 未完成且没有证据的活动只是进行中的状态机，不算当天成长事件。
      if (state !== 'completed' && evidenceCount === 0 && !progress.watchedClaim && !progress.summary) continue;
      if (progress.failed === true || progress.error || progress.cancelled === true) continue;
      const when = new Date(String(r.completed_at ?? r.updated_at)).toISOString();
      const text = state === 'completed' ? `完成了「${title}」` : `认真探索了「${title}」`;
      out.push({
        id: `activity:${r.id}`,
        kind: 'activity',
        text,
        occurredAt: when,
        refs: [{ type: 'growth_activity', id: r.id }],
      });
    }
  }
  // 3) 已完成的 Goal（非状态变更/失败/取消）。
  if (await tableExists('goals')) {
    const goals = await query(
      `SELECT id, title, state, updated_at FROM goals
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND deleted_at IS NULL
         AND state='completed' AND updated_at >= $4 AND updated_at < $5
       ORDER BY updated_at ASC LIMIT 40`,
      [tenantId, agentId, userId, range.start, range.end],
    );
    for (const r of goals.rows) {
      const title = String(r.title ?? '').trim();
      if (!title || isTechnicalDiaryPhrase(title)) continue;
      out.push({ id: `goal:${r.id}`, kind: 'goal', text: `完成了心愿「${title}」`, occurredAt: new Date(String(r.updated_at)).toISOString(), refs: [{ type: 'goal', id: r.id }] });
    }
  }
  // 4) 共同经历（仅 active；dismissed/retracted 不参与）。
  if (await tableExists('shared_experiences')) {
    const shared = await query(
      `SELECT id, title, summary, occurred_at FROM shared_experiences
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND status='active'
         AND occurred_at >= $4 AND occurred_at < $5
       ORDER BY occurred_at ASC LIMIT 40`,
      [tenantId, agentId, userId, range.start, range.end],
    );
    for (const r of shared.rows) {
      const title = String(r.title ?? '').trim();
      if (!title || isTechnicalDiaryPhrase(title)) continue;
      out.push({
        id: `shared:${r.id}`, kind: 'shared_experience',
        speaker: 'joint',
        eventParticipants: ['owner', 'agent'],
        text: `和你一起经历了「${title}」`,
        occurredAt: new Date(String(r.occurred_at)).toISOString(),
        refs: [{ type: 'shared_experience', id: r.id }],
      } as DiaryCandidate & { speaker?: string; eventParticipants?: string[] });
    }
  }
  // 5) 已验证/有支持的探索知识（candidate 未验证内容不写成成就）。
  if (await tableExists('knowledge_items')) {
    const know = await query(
      `SELECT id, statement, summary, created_at FROM knowledge_items
       WHERE tenant_id=$1 AND agent_id=$2 AND owner_user_id=$3 AND deleted_at IS NULL
         AND epistemic_status IN ('validated','supported')
         AND created_at >= $4 AND created_at < $5
       ORDER BY created_at ASC LIMIT 20`,
      [tenantId, agentId, userId, range.start, range.end],
    );
    for (const r of know.rows) {
      const statement = String(r.summary ?? r.statement ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
      if (!statement || isTechnicalDiaryPhrase(statement)) continue;
      out.push({ id: `knowledge:${r.id}`, kind: 'knowledge', text: `弄明白了一件新事：${statement}`, occurredAt: new Date(String(r.created_at)).toISOString(), refs: [{ type: 'knowledge', id: r.id }] });
    }
  }
  // 6) 显式成长瞬间。
  if (await tableExists('growth_moments')) {
    const moments = await query(
      `SELECT id, title, occurred_at FROM growth_moments
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND status='active'
         AND occurred_at >= $4 AND occurred_at < $5 ORDER BY occurred_at ASC LIMIT 40`,
      [tenantId, agentId, userId, range.start, range.end],
    );
    for (const r of moments.rows) {
      const title = String(r.title ?? '').trim();
      if (!title || isTechnicalDiaryPhrase(title)) continue;
      out.push({ id: `moment:${r.id}`, kind: 'moment', text: `记住了「${title}」这个片刻`, occurredAt: new Date(String(r.occurred_at)).toISOString(), refs: [{ type: 'growth_moment', id: r.id }] });
    }
  }
  // 去重：同文本或同引用只保留一条；F005 避免按时间盲截前 24 条丢掉晚间和重要事件：
  // 优先保留 shared_experience/goal/moment/activity/knowledge，再用早/晚平衡抽样补充 conversation，最后按时间排序输出。
  const seen = new Set<string>();
  const deduped: DiaryCandidate[] = [];
  for (const c of out.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))) {
    // C-13：去重键纳入 speaker，确保双方同文消息（如双方都说“我很累”）各自保留可追溯证据。
    const spk = (c as { speaker?: string }).speaker ?? 'system';
    const key = `${c.kind}:${spk}:${c.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(c);
  }
  if (deduped.length <= 24) return deduped;
  const priorityOrder: Record<DiaryCandidate['kind'], number> = {
    shared_experience: 0,
    goal: 1,
    moment: 2,
    activity: 3,
    knowledge: 4,
    conversation: 5,
  };
  const nonConv = deduped
    .filter((c) => c.kind !== 'conversation')
    .sort((a, b) => priorityOrder[a.kind] - priorityOrder[b.kind] || b.occurredAt.localeCompare(a.occurredAt))
    .slice(0, 14);
  const convAll = deduped.filter((c) => c.kind === 'conversation');
  const convQuota = Math.max(0, 24 - nonConv.length);
  let pickedConv: DiaryCandidate[] = [];
  if (convAll.length <= convQuota) {
    pickedConv = convAll;
  } else if (convQuota > 0) {
    // 保留最早开端 + 最晚收尾 + 均匀抽样中段，保证晚间与关键转折不被早间闲聊挤掉。
    const headCount = Math.min(2, Math.floor(convQuota / 3));
    const tailCount = Math.max(1, convQuota - headCount);
    pickedConv = [...convAll.slice(0, headCount), ...convAll.slice(-tailCount)];
  }
  return [...nonConv, ...pickedConv]
    .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))
    .slice(0, 24);
}

const inFlightDiaryGenerations = new Map<string, Promise<unknown>>();

function extractGroundingTokens(text: string): string[] {
  const tokens = text.match(/[\u4e00-\u9fff]{2,}|[a-zA-Z0-9_]{3,}/g) ?? [];
  const stop = new Set(['今天', '我们', '一起', '感觉', '觉得', '记录', '一个', '一些', '事情', '片刻', '完成', '认真', '留下', '记得']);
  const out = new Set<string>();
  for (const t of tokens) {
    if (t.length >= 2 && !stop.has(t)) {
      out.add(t.toLowerCase());
      if (/^[\u4e00-\u9fff]{4,}$/.test(t)) {
        for (let i = 0; i < t.length - 1; i += 2) {
          const seg = t.slice(i, i + 2);
          if (!stop.has(seg)) out.add(seg);
        }
      }
    }
  }
  return Array.from(out);
}

const DIARY_META_LEAK_RE = /\b(L0|L1|L2|L3|JSON|action-proposal|tool_result|plugin_call)\b|(?:状态机|系统提示词|模型调用|底层工具)/i;
const DIARY_ATTRIBUTION_RE = /(听你说|你说|主人说|你今天|你去|你提到|朋友|他去|她去|你打算|你想)/;
const DIARY_FIRST_PERSON_ACTION_RE = /(今天我|我去|我也去|我也体验|后来我.*去|所以我.*去|我们一起|我们俩|我独自|我亲自|我今天去|我今天也去|我今天也体验)/;
const DIARY_OWNER_ACTION_RE = /(你去|你今天去|你也去|主人去|你看了|你今天看)/;
const DIARY_THIRD_PARTY_HEARSAY_RE = /(朋友|同事|家人|父母|老板|同学|室友|那个人|别人|有人|他|她).{0,6}(说|提到|去|看|买|玩)/;
const DIARY_THIRD_PARTY_REF_RE = /(朋友|同事|家人|父母|老板|同学|室友|他|她|别人)/;
const DIARY_FUTURE_OR_NEG_RE = /(明天|打算|计划|想去|准备去|没去|没有去|还没去|未去)/;
const DIARY_COMPLETED_TODAY_RE = /(今天.*(已经)?去.*了|已经去.*了|玩得很|去了.*很)/;

function extractJointEventTokens(text: string): string[] {
  const cleaned = text
    .replace(/(?:今天|昨天|明天|我们|大家|一起|共同|经历|完成|记录|开心|感觉|真好|顺便|还有|然后|互相|彼此|一个|一些|一下|真是|特别|非常)/g, ' ')
    .replace(/[，。！？、；：""''（）【】\s了的在去和与]+/g, ' ')
    .trim();
  const out = new Set<string>();
  for (const part of cleaned.split(/\s+/)) {
    if (!part) continue;
    if (/^[a-zA-Z0-9_]{3,}$/.test(part)) {
      out.add(part.toLowerCase());
    } else if (/^[\u4e00-\u9fff]{2,}$/.test(part)) {
      if (part.length <= 3) {
        out.add(part);
      } else {
        for (let i = 0; i < part.length - 1; i += 2) {
          out.add(part.slice(i, i + 2));
        }
        if (part.length % 2 === 1) {
          out.add(part.slice(-2));
        }
      }
    }
  }
  return Array.from(out);
}

const DIARY_CONCRETE_EVENT_RE = /(?:海边|露营|采矿|爬山|旅游|出国|滑雪|游泳|潜水|跳伞|演唱会|音乐会|游乐园|书架|整理|买房|考上|结婚|开车|做饭|看动画|电影院)/g;

/**
 * 共同经历事件级证据匹配（无关键词重叠率启发式）：
 * 1) 1-to-1 事件绑定：每条 joint 事实必须绑定到且仅绑定到 1 条数据库中已确认的 shared_experience；
 *    多条 shared_experience 不得合并到同一条事实中互相背书；若一句话包含多个事件，必须拆分为多条事实分别绑定。
 * 2) 锚点与异源事件隔离：该事实必须至少命中目标 shared_experience 的一个有效锚点（允许同义改写），
 *    且不得夹带其他候选记录中的专属事件词，也不得引入目标记录中不存在的具体外部活动/地点。
 */
function isJointFactSupportedBySharedExperience(
  factText: string,
  refCandidates: Array<{ text: string; kind: string }>,
  allCandidates?: Iterable<{ text: string; kind: string }>,
): boolean {
  if (refCandidates.length !== 1 || refCandidates[0]!.kind !== 'shared_experience') {
    return false;
  }
  const target = refCandidates[0]!;
  const targetLower = target.text.toLowerCase();
  const factLower = factText.toLowerCase();

  // 1) 至少存在一个来自目标 shared_experience 的有效内容锚点（允许同义表达，不要求关键词重叠率）
  const targetTokens = extractJointEventTokens(target.text);
  const hasAnchor =
    targetTokens.some((tok) => factLower.includes(tok)) ||
    Array.from(new Set((target.text.match(/[\u4e00-\u9fff]/g) ?? []).filter((ch) => !'今天昨天明天我们一起共同经历完成记录开心感觉真好和与了的在去'.includes(ch)))).filter((ch) => factText.includes(ch)).length >= 2;
  if (!hasAnchor) return false;

  // 2) 不得引入目标 shared_experience 中不存在的具体外部活动/地点（防无关虚构事件）
  const concreteMentions = factText.match(DIARY_CONCRETE_EVENT_RE) ?? [];
  for (const mention of concreteMentions) {
    if (!targetLower.includes(mention.toLowerCase())) {
      return false;
    }
  }

  // 3) 不得夹带其他候选记录中的专属事件词（防单引用偷渡跨记录拼接）
  if (allCandidates) {
    for (const other of allCandidates) {
      if (other === target || other.text === target.text) continue;
      const otherTokens = extractJointEventTokens(other.text).filter((tok) => !targetLower.includes(tok));
      if (otherTokens.some((tok) => factLower.includes(tok))) {
        return false;
      }
    }
  }

  return true;
}

function splitDiaryClauses(content: string): string[] {
  return content
    .split(/[。！？!?\n；;，,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
}

function parseDiaryModelOutput(
  text: string,
  allowedRefs: Set<string>,
  groundingCorpus?: string,
  candidateByRefId?: Map<string, { text: string; speaker?: string; kind: string; eventParticipants?: string[] }>,
  stage: 'L1' | 'L2' = 'L2',
): {
  content: string; facts: Array<{ text: string; occurredAt?: string; refs: unknown[]; subject?: string; actor?: string; experienceType?: string; tense?: string; negated?: boolean }>; feelings: unknown[]; speculation: unknown[];
} | null {
  let t = text.trim();
  const fence = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(t);
  if (fence) t = fence[1]!.trim();
  let json: unknown;
  try { json = JSON.parse(t); } catch { return null; }
  if (!json || typeof json !== 'object') return null;
  const obj = json as Record<string, unknown>;
  const content = typeof obj.content === 'string' ? obj.content.trim() : '';
  if (!content || content.length > 1200) return null;
  // F027：正文质量与技术词/元信息泄漏门禁。
  if (isTechnicalDiaryPhrase(content) || DIARY_META_LEAK_RE.test(content)) return null;
  const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  const factsRaw = arr(obj.facts);
  const facts: Array<{ text: string; occurredAt?: string; refs: unknown[]; subject?: string; actor?: string; experienceType?: string; tense?: string; negated?: boolean }> = [];
  for (const f of factsRaw.slice(0, 8)) {
    if (!f || typeof f !== 'object') continue;
    const item = f as Record<string, unknown>;
    const ft = typeof item.text === 'string' ? item.text.trim() : '';
    if (!ft) continue;
    // 模型总结的事实必须带真实候选引用；任何未知引用都拒绝整份输出，避免日记编造。
    const refs = Array.isArray(item.refs) ? item.refs : [];
    if (refs.length === 0 || refs.some((r) => typeof r !== 'string' || !allowedRefs.has(r))) return null;
    facts.push({
      text: ft,
      ...(item.occurredAt ? { occurredAt: String(item.occurredAt) } : {}),
      ...(typeof item.subject === 'string' ? { subject: item.subject } : {}),
      ...(typeof item.actor === 'string' ? { actor: item.actor } : {}),
      ...(typeof item.experienceType === 'string' ? { experienceType: item.experienceType } : {}),
      ...(typeof item.tense === 'string' ? { tense: item.tense } : {}),
      ...(typeof item.negated === 'boolean' ? { negated: item.negated } : {}),
      refs,
    });
  }
  // C-01：严禁将模型自生成的 facts 混入 groundingCorpus（禁止自证）；仅以原始可信候选为依据。
  if (groundingCorpus) {
    const rawTokens = extractGroundingTokens(groundingCorpus);
    if (rawTokens.length > 0) {
      const lowered = content.toLowerCase();
      const grounded = rawTokens.some((tok) => lowered.includes(tok));
      if (!grounded) return null;
      // C-01：逐句防幻觉门禁——若某分句声称具体实体/外部动作（如“火星采矿”）且与原始素材零重叠，直接拒绝。
      const rawLower = groundingCorpus.toLowerCase();
      for (const clause of splitDiaryClauses(content)) {
        if (/(独自|飞去|去了|采矿|出海|爬山|旅游|出国|买下|考上)/.test(clause)) {
          const cTokens = extractGroundingTokens(clause).filter((tok) => !['独自', '开心', '休息', '早点', '晚安', '辛苦'].includes(tok));
          if (cTokens.length > 0 && !cTokens.some((tok) => rawLower.includes(tok))) {
            return null;
          }
        }
      }
    }
  }
  // C-16：服务端主体、时态与否定一致性门禁（在 L2 第一人称正文阶段强制校验，覆盖省略主语如“滑雪累了一天”与模型伪造 joint 绕过）。
  if (stage === 'L2' && candidateByRefId && candidateByRefId.size > 0) {
    const clauses = splitDiaryClauses(content);
    for (const f of facts) {
      const refCandidates = (f.refs as string[]).map((rid) => candidateByRefId.get(rid)).filter((x): x is { text: string; speaker?: string; kind: string; eventParticipants?: string[] } => Boolean(x));
      if (refCandidates.length === 0) continue;
      // 严禁信任模型自报的 subject/actor === 'joint'，也禁止单条 shared_experience 为同一事实中混入的其他独立事件背书，
      // 且禁止将多条 shared_experience 拼接成虚构事件：必须由同一条已确认 shared_experience 记录实际支持该具体事件。
      const isVerifiedJoint = isJointFactSupportedBySharedExperience(f.text, refCandidates, candidateByRefId.values());
      if ((f.subject === 'joint' || f.actor === 'joint') && !isVerifiedJoint) {
        return null;
      }
      const rawJoined = refCandidates.map((rc) => rc.text).join(' ');
      const isThirdParty =
        f.subject === 'third_party' || f.actor === 'third_party' ||
        (f.subject !== 'owner' && f.actor !== 'owner' && DIARY_THIRD_PARTY_HEARSAY_RE.test(rawJoined));
      const isAgentOnly =
        !isVerifiedJoint && !isThirdParty &&
        (refCandidates.every((rc) => rc.kind === 'conversation' && rc.speaker === 'agent') || f.subject === 'agent' || f.actor === 'agent');
      const isOwnerOrThirdParty =
        !isAgentOnly &&
        ((!isVerifiedJoint && refCandidates.some((rc) => rc.kind === 'conversation' && rc.speaker === 'owner')) ||
          f.subject === 'owner' || f.actor === 'owner' || isThirdParty);
      const actionTokens = extractGroundingTokens(rawJoined).filter((tok) => !['今天', '昨天', '明天', '一天', '真的', '很累', '晚安', '休息', '以后', '想体'].includes(tok));
      const isFutureOrNegated =
        f.tense === 'future_plan' || f.negated === true || DIARY_FUTURE_OR_NEG_RE.test(rawJoined);

      for (const clause of clauses) {
        const hitsAction = actionTokens.some((tok) => clause.toLowerCase().includes(tok));
        if (!hitsAction) continue;
        if (isThirdParty) {
          // 测试 G：第三方转述不得写成“我去/你去”，且提及该活动时必须保留第三方指代
          if (DIARY_FIRST_PERSON_ACTION_RE.test(clause) || DIARY_OWNER_ACTION_RE.test(clause)) return null;
          if (!DIARY_THIRD_PARTY_REF_RE.test(clause)) return null;
        } else if (isOwnerOrThirdParty) {
          const hasAttr = DIARY_ATTRIBUTION_RE.test(clause);
          // 1) 无论句首是否带有“你说/听你说”，只要同分句出现第一人称动作声称（如“你说天气好所以我去滑雪了”“听你说后我也去滑雪了”），一律拒绝，防止前缀绕过！
          if (DIARY_FIRST_PERSON_ACTION_RE.test(clause) && !/(以后|想|打算|希望)/.test(clause)) return null;
          // 2) 禁止省略主语（如“滑雪累了一天”在第一人称日记语境下会默认归属“我”）
          if (!hasAttr && !/(你|主人|朋友|他|她)/.test(clause)) return null;
        } else if (isAgentOnly) {
          // 测试 B：彼方独自行为不得写成主人经历（如“你今天看了动画”）
          if (DIARY_OWNER_ACTION_RE.test(clause)) return null;
        }
        if (isFutureOrNegated && DIARY_COMPLETED_TODAY_RE.test(clause) && !DIARY_FUTURE_OR_NEG_RE.test(clause)) {
          return null;
        }
      }
    }
  }
  return { content, facts, feelings: arr(obj.feelings).slice(0, 8), speculation: arr(obj.speculation).slice(0, 8) };
}

/**
 * S1/M15.5.2 + M15.5.3 统一正式日记门禁（F004/F005/F006/F026/F027/F028/F059）：
 * - 无有效生活事件时生成空日记（不凑数、不把技术日志当经历）；
 * - 存在真实候选事件时，正式日记必须经模型链路（L1 提炼 -> L2 主体反思，带统一主体锚点与正文 grounding 门禁）；
 * - 严禁 L0 模板拼接或 L1/L2 模型失败降级落库冒充正式 state='generated' 日记；
 * - 模型调用前先按候选输入指纹去重（F028），无增量变化不重复消耗模型额度；
 * - 历史既有日记行绝不删除或篡改。
 */
export async function generateGrowthDayDiary(
  tenantId: string,
  agentId: string,
  userId: string,
  date: string,
  timeZone: string,
  opts: { now?: Date; useModel?: boolean; force?: boolean; overwriteUserEdit?: boolean; previewOnly?: boolean; modelTier?: 'L1' | 'L2' } = {},
) {
  const tz = timeZone || 'Asia/Shanghai';
  // C-04：同日并发合并锁——20 并发请求共享同一在途生成 Promise，杜绝重复扣费与竞态双写。
  const lockKey = `${tenantId}:${agentId}:${userId}:${date}:${opts.previewOnly ? 'preview' : 'save'}:${opts.force ? 'force' : 'auto'}`;
  const existingInFlight = inFlightDiaryGenerations.get(lockKey);
  if (existingInFlight) {
    return existingInFlight as ReturnType<typeof generateGrowthDayDiaryInner>;
  }
  const task = generateGrowthDayDiaryInner(tenantId, agentId, userId, date, tz, opts).finally(() => {
    if (inFlightDiaryGenerations.get(lockKey) === task) {
      inFlightDiaryGenerations.delete(lockKey);
    }
  });
  inFlightDiaryGenerations.set(lockKey, task);
  return task;
}

async function generateGrowthDayDiaryInner(
  tenantId: string,
  agentId: string,
  userId: string,
  date: string,
  tz: string,
  opts: { now?: Date; useModel?: boolean; force?: boolean; overwriteUserEdit?: boolean; previewOnly?: boolean; modelTier?: 'L1' | 'L2' } = {},
) {
  const day = await getGrowthDay(tenantId, agentId, userId, date, tz);
  const pinned = await query(
    `SELECT paused FROM growth_day_journal_settings WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3`,
    [tenantId, agentId, userId],
  ).catch(() => ({ rows: [] as Record<string, unknown>[] }));
  if (pinned.rows[0]?.paused) return { ...day, diaryStatus: 'paused' as const };
  const range = localDateRangeUtc(date, tz);
  const candidates = await collectDiaryCandidates(tenantId, agentId, userId, range);
  const allowedRefIds = new Set<string>();
  const refObjectById = new Map<string, unknown>();
  const candidateByRefId = new Map<string, { text: string; speaker?: string; kind: string; eventParticipants?: string[] }>();
  for (const c of candidates) for (const r of c.refs) {
    if (r && typeof r === 'object' && typeof (r as Record<string, unknown>).id === 'string') {
      const rid = String((r as Record<string, unknown>).id);
      allowedRefIds.add(rid);
      if (!refObjectById.has(rid)) refObjectById.set(rid, r);
      if (!candidateByRefId.has(rid)) {
        candidateByRefId.set(rid, {
          text: c.text,
          speaker: (c as { speaker?: string }).speaker,
          kind: c.kind,
          eventParticipants: (c as { eventParticipants?: string[] }).eventParticipants,
        });
      }
    }
  }
  const useModel = opts.useModel !== false;
  const requestedTier = opts.modelTier ?? 'L2';
  const emptyReason = candidates.length === 0 ? 'no_meaningful_events' : null;

  // F004：存在真实候选但显式禁用了模型（useModel=false）时，不得用 L0 模板拼接冒充正式日记。
  if (candidates.length > 0 && !useModel) {
    return {
      ...day,
      diaryStatus: 'model_required' as const,
      generationStatus: 'skipped_no_model' as const,
      reasonCode: 'MODEL_REQUIRED_FOR_FORMAL_DIARY',
      modelCalls: 0,
    };
  }

  // F028：模型调用前先计算输入指纹，若最新正式日记的输入指纹完全一致且未强制刷新，则 0 次模型调用直接返回。
  const inputFingerprint = createHash('sha256')
    .update(JSON.stringify({ version: 'diary-input-v5', date, tz, requestedTier: candidates.length === 0 ? 'L0' : requestedTier, candidates }))
    .digest('hex');
  const latest = await query(
    `SELECT id, source_hash, version, state, tier, generation_status, l1_material
     FROM growth_day_journals
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND local_date=$4
     ORDER BY version DESC LIMIT 1`,
    [tenantId, agentId, userId, date],
  );
  const latestRow = latest.rows[0] as Record<string, unknown> | undefined;
  const latestL1Mat = latestRow?.l1_material && typeof latestRow.l1_material === 'object'
    ? (latestRow.l1_material as Record<string, unknown>)
    : {};
  // C-04：用户手动编辑/纠正过的日记受保护——后台自动生成或普通刷新不得覆盖用户编辑，除非显式确认 overwriteUserEdit=true（或 previewOnly）。
  if (
    !opts.previewOnly &&
    !opts.overwriteUserEdit &&
    latestRow &&
    String(latestRow.state ?? '') !== 'deleted' &&
    latestL1Mat.editedByUser === true
  ) {
    return { ...day, protectedUserEdit: true, modelCalls: 0 };
  }
  if (
    !opts.previewOnly &&
    !opts.force &&
    latestRow &&
    String(latestRow.state ?? '') === 'generated' &&
    String(latestRow.generation_status ?? 'generated') === 'generated' &&
    String(latestL1Mat.inputFingerprint ?? '') === inputFingerprint
  ) {
    return { ...day, reusedByFingerprint: true, modelCalls: 0 };
  }

  let content = '';
  let facts: unknown[] = [];
  let feelings: unknown[] = [];
  let speculation: unknown[] = [];
  let tier: 'L0' | 'L1' | 'L2' = 'L0';
  let generationStatus: 'generated' | 'degraded' = 'generated';
  let degradedReason: string | null = null;
  let modelCalls = 0;
  let l1Material: Record<string, unknown> = { inputFingerprint };

  if (candidates.length > 0) {
    const candidatePayload = candidates.map((c) => ({
      kind: c.kind,
      speaker: (c as { speaker?: string }).speaker ?? 'system',
      eventParticipants: (c as { eventParticipants?: string[] }).eventParticipants ?? [],
      text: c.text,
      occurredAt: c.occurredAt,
      refs: c.refs.filter((r) => r && typeof r === 'object' && (r as Record<string, unknown>).id).map((r) => String((r as Record<string, unknown>).id)),
    }));
    const groundingCorpus = candidates.map((c) => c.text).join(' ');
    let l1Ok = false;
    try {
      await preflightCapability(tenantId, { agentId, userId, taskType: 'summarization', source: 'diary.l1', priorityClass: 'background', cognitiveTier: 'L1', taskPurpose: 'life_diary_l1' } as never, 'llm.chat');
      modelCalls += 1;
      const l1Prompt = [
        {
          role: 'system' as const,
          content: '你是日记素材提炼器（L1）。只依据给定候选素材，严格区分 speaker（owner=主人 / agent=伙伴 / third_party=第三方）与实际行动者 actor、陈述性质（direct=亲历 / reported=转述 / plan=计划）、时态（past/present/future_plan）与否定状态；不得把主人或第三方的经历当成伙伴亲历，不得编造候选之外的经历。只输出 JSON：{"content":"一句素材摘要","facts":[{"text":"...","subject":"owner|agent|third_party|joint","actor":"owner|agent|third_party|joint","experienceType":"direct|reported|plan","tense":"past|present|future_plan","negated":false,"occurredAt":"...","refs":["候选引用id"]}],"feelings":["..."],"speculation":["..."]}。',
        },
        { role: 'user' as const, content: JSON.stringify({ date, timeZone: tz, candidates: candidatePayload }) },
      ];
      const l1Res = await completeChat(
        tenantId,
        { agentId, userId, taskType: 'summarization', source: 'diary.l1', priorityClass: 'background', cognitiveTier: 'L1', taskPurpose: 'life_diary_l1' } as never,
        { messages: l1Prompt, taskType: 'summarization', timeoutMs: 45000, maxOutputTokens: 1200 },
      );
      const l1Parsed = parseDiaryModelOutput(l1Res.text, allowedRefIds, groundingCorpus, candidateByRefId, 'L1');
      if (l1Parsed && l1Parsed.facts.length > 0) {
        l1Material = {
          inputFingerprint,
          summary: l1Parsed.content,
          facts: l1Parsed.facts,
          feelings: l1Parsed.feelings,
          speculation: l1Parsed.speculation,
          generatedByModel: true,
        };
        l1Ok = true;
      } else {
        generationStatus = 'degraded';
        degradedReason = 'L1_MODEL_OUTPUT_INVALID_OR_UNGROUNDED';
      }
    } catch (err) {
      generationStatus = 'degraded';
      degradedReason = `L1_${(err as { code?: string } | null)?.code ?? 'MODEL_UNAVAILABLE'}`;
    }

    // F004 + F006：L1 失败或输出不合格 → 绝不降级为 L0 模板并写入正式日记！
    if (!l1Ok) {
      return {
        ...day,
        diaryStatus: 'failed' as const,
        generationStatus: 'failed' as const,
        reasonCode: degradedReason ?? 'L1_FAILED',
        modelCalls,
      };
    }

    if (requestedTier === 'L1') {
      const l1Parsed = l1Material as { summary: string; facts: Array<{ text: string; occurredAt?: string; refs: string[] }>; feelings: unknown[]; speculation: unknown[] };
      content = l1Parsed.facts.slice(0, 3).map((f) => f.text).join('；') || l1Parsed.summary;
      facts = l1Parsed.facts.map((f) => ({ ...f, refs: f.refs.map((rid) => refObjectById.get(String(rid))).filter(Boolean) }));
      feelings = l1Parsed.feelings;
      speculation = l1Parsed.speculation;
      tier = 'L1';
    } else {
      // F026：为 L2 日记主体注入统一身份锚点与关系边界（而非孤立裸 prompt）。
      const [idRes, relRes] = await Promise.all([
        query<{ display_name: string | null; core_values: unknown; personality_traits: unknown; speaking_style: unknown; boundaries: unknown }>(
          `SELECT display_name, core_values, personality_traits, speaking_style, boundaries
           FROM identity_profiles WHERE tenant_id=$1 AND agent_id=$2 LIMIT 1`,
          [tenantId, agentId],
        ).catch(() => ({ rows: [] as Array<{ display_name: string | null; core_values: unknown; personality_traits: unknown; speaking_style: unknown; boundaries: unknown }> })),
        query<{ status: string | null; boundaries: unknown }>(
          `SELECT status, boundaries FROM relationship_states WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 LIMIT 1`,
          [tenantId, agentId, userId],
        ).catch(() => ({ rows: [] as Array<{ status: string | null; boundaries: unknown }> })),
      ]);
      const idAnchor = idRes.rows[0];
      const relAnchor = relRes.rows[0];
      const anchorBlock = idAnchor
        ? `\n[统一 L2 主体锚点]\n伙伴名：${String(idAnchor.display_name ?? '伙伴')}\n价值观：${JSON.stringify(idAnchor.core_values ?? [])}\n特质：${JSON.stringify(idAnchor.personality_traits ?? [])}\n表达风格：${JSON.stringify(idAnchor.speaking_style ?? {})}\n边界：${JSON.stringify(idAnchor.boundaries ?? [])}\n关系状态：${String(relAnchor?.status ?? 'active')}；关系边界：${JSON.stringify(relAnchor?.boundaries ?? [])}`
        : '';
      let l2Ok = false;
      try {
        await preflightCapability(tenantId, { agentId, userId, taskType: 'reflection', source: 'diary.l2', priorityClass: 'background', cognitiveTier: 'L2', taskPurpose: 'life_diary_l2' } as never, 'llm.chat');
        modelCalls += 1;
        const l2Prompt = [
          {
            role: 'system' as const,
            content: '你是日记主体反思者（L2）。只依据 L1 提炼材料，用第一人称写 1-3 句自然、克制、有温度的日记。硬性规则：第一人称“我”始终且仅指伙伴本人，严禁将主人或第三方的经历、计划或否定事件写成“我”或“我们”的亲历，也不要写省略主语易被误解为“我”的句子；不得加入 L1 未支持的经历、感受或判断，不要列清单，不要提及模型/工具/状态机。只输出 JSON：{"content":"...","facts":[{"text":"...","subject":"owner|agent|third_party|joint","actor":"owner|agent|third_party|joint","experienceType":"direct|reported|plan","tense":"past|present|future_plan","negated":false,"occurredAt":"...","refs":["候选引用id"]}],"feelings":["..."],"speculation":["..."]}。' + anchorBlock,
          },
          { role: 'user' as const, content: JSON.stringify({ date, timeZone: tz, l1Material }) },
        ];
        const l2Res = await completeChat(
          tenantId,
          { agentId, userId, taskType: 'reflection', source: 'diary.l2', priorityClass: 'background', cognitiveTier: 'L2', taskPurpose: 'life_diary_l2' } as never,
          { messages: l2Prompt, taskType: 'reflection', timeoutMs: 45000, maxOutputTokens: 1200 },
        );
        const l2Parsed = parseDiaryModelOutput(l2Res.text, allowedRefIds, groundingCorpus, candidateByRefId, 'L2');
        if (!l2Parsed) {
          generationStatus = 'degraded';
          degradedReason = 'L2_MODEL_OUTPUT_INVALID_OR_UNGROUNDED';
        } else {
          content = l2Parsed.content;
          facts = l2Parsed.facts.map((f) => ({ ...f, refs: f.refs.map((rid) => refObjectById.get(String(rid))).filter(Boolean) }));
          feelings = l2Parsed.feelings;
          speculation = l2Parsed.speculation;
          tier = 'L2';
          l2Ok = true;
        }
      } catch (err) {
        generationStatus = 'degraded';
        degradedReason = `L2_${(err as { code?: string } | null)?.code ?? 'MODEL_UNAVAILABLE'}`;
      }
      // F006：L2 失败或输出不合格 → 绝不降级成 L1 拼接/L0 模板冒充正式日记落库！
      if (!l2Ok) {
        return {
          ...day,
          diaryStatus: 'failed' as const,
          generationStatus: 'failed' as const,
          reasonCode: degradedReason ?? 'L2_FAILED',
          modelCalls,
        };
      }
    }
  }

  const evidenceRefs = candidates.flatMap((c) => c.refs);
  // C-18：预览模式只返回候选生成结果与当前版本对比，不写入数据库，需用户确认后再正式落库。
  if (opts.previewOnly) {
    return {
      ...day,
      previewOnly: true as const,
      currentVersion: latestRow ? Number(latestRow.version ?? 0) : 0,
      previewDiary: {
        date,
        timeZone: tz,
        content,
        facts,
        feelings,
        speculation,
        evidenceRefs,
        tier,
        generationStatus,
        emptyReason,
        candidateCount: candidates.length,
      },
      modelCalls,
    };
  }
  const sourceHash = createHash('sha256').update(JSON.stringify({ version: 'diary-v4', date, tz, candidates, content, facts, feelings, speculation, tier, generationStatus, degradedReason, l1Material })).digest('hex');
  if (
    !opts.force &&
    latestRow &&
    String(latestRow.source_hash ?? '') === sourceHash &&
    String(latestRow.state ?? '') === 'generated'
  ) {
    return getGrowthDay(tenantId, agentId, userId, date, tz);
  }
  const diaryLockKey = `diary-write:${tenantId}:${agentId}:${userId}:${date}`;
  const writeOutcome = await withTransaction(async (client) => {
    // 同一事务连接上获取事务级咨询锁（提交/回滚自动释放，绝不跨连接、绝不吞掉锁获取错误）。
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [diaryLockKey]);
    const freshLatest = await client.query(
      `SELECT version, state, source_hash, l1_material FROM growth_day_journals
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND local_date=$4
       ORDER BY version DESC LIMIT 1`,
      [tenantId, agentId, userId, date],
    );
    const fl = freshLatest.rows[0] as Record<string, unknown> | undefined;
    const flMat = fl?.l1_material && typeof fl.l1_material === 'object' ? (fl.l1_material as Record<string, unknown>) : {};
    if (!opts.overwriteUserEdit && fl && String(fl.state ?? '') !== 'deleted' && flMat.editedByUser === true) {
      return { kind: 'protected_user_edit' as const };
    }
    if (!opts.force && fl && String(fl.state ?? '') === 'generated' && (String(fl.source_hash ?? '') === sourceHash || String(flMat.inputFingerprint ?? '') === inputFingerprint)) {
      return { kind: 'reused' as const };
    }
    const version = Number(fl?.version ?? 0) + 1;
    const journalId = newId();
    await client.query(
      `INSERT INTO growth_day_journals(
         id, tenant_id, agent_id, user_id, local_date, time_zone, version, state, content,
         facts, feelings, speculation, evidence_refs, source_hash,
         tier, generation_status, degraded_reason, model_calls, empty_reason, visibility, content_kind, l1_material
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,'generated',$8,$9::jsonb,$10::jsonb,$11::jsonb,$12::jsonb,$13,
                 $14,$15,$16,$17,$18,'private','diary',$19::jsonb)`,
      [
        journalId, tenantId, agentId, userId, date, tz, version, content,
        JSON.stringify(facts), JSON.stringify(feelings), JSON.stringify(speculation),
        JSON.stringify(evidenceRefs), sourceHash, tier, generationStatus, degradedReason, modelCalls, emptyReason,
        JSON.stringify(l1Material),
      ],
    );
    return { kind: 'inserted' as const };
  });
  if (writeOutcome.kind === 'protected_user_edit') {
    return { ...(await getGrowthDay(tenantId, agentId, userId, date, tz)), protectedUserEdit: true, modelCalls };
  }
  if (writeOutcome.kind === 'reused') {
    return { ...(await getGrowthDay(tenantId, agentId, userId, date, tz)), reusedByFingerprint: true, modelCalls };
  }
  return getGrowthDay(tenantId, agentId, userId, date, tz);
}

/** C-18：列出指定日期的全部历史日记版本（保留原版，支持对比与回退）。 */
export async function listGrowthDiaryVersions(
  tenantId: string,
  agentId: string,
  userId: string,
  date: string,
) {
  const res = await query<Record<string, unknown>>(
    `SELECT id, version, state, content, facts, feelings, speculation, tier, generation_status,
            visibility, l1_material, created_at, updated_at
     FROM growth_day_journals
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND local_date=$4
     ORDER BY version DESC`,
    [tenantId, agentId, userId, date],
  );
  return {
    date,
    items: res.rows.map((r) => {
      const mat = r.l1_material && typeof r.l1_material === 'object' ? (r.l1_material as Record<string, unknown>) : {};
      return {
        id: String(r.id),
        version: Number(r.version),
        state: String(r.state ?? 'generated'),
        content: String(r.content ?? ''),
        tier: String(r.tier ?? 'L2'),
        visibility: String(r.visibility ?? 'private'),
        editedByUser: mat.editedByUser === true,
        correctedFromVersion: typeof mat.correctedFromVersion === 'number' ? mat.correctedFromVersion : null,
        restoredFromVersion: typeof mat.restoredFromVersion === 'number' ? mat.restoredFromVersion : null,
        correctionReason: typeof mat.correctionReason === 'string' ? mat.correctionReason : null,
        createdAt: r.created_at ? new Date(String(r.created_at)).toISOString() : null,
      };
    }),
  };
}

/** C-18：用户手动编辑/纠正某日日记——乐观锁校验 expectedVersion（409），新建 version+1 并标记 editedByUser=true，绝不删除/覆盖旧版本行。 */
export async function correctGrowthDayDiary(
  tenantId: string,
  agentId: string,
  userId: string,
  date: string,
  input: { content: string; expectedVersion: number; reason?: string | null; timeZone?: string },
) {
  const text = String(input.content ?? '').trim();
  if (!text || text.length > 2400) {
    throw AppError.validation('日记正文长度需在 1～2400 字之间');
  }
  const tz = input.timeZone || 'Asia/Shanghai';
  const diaryLockKey = `diary-write:${tenantId}:${agentId}:${userId}:${date}`;
  await withTransaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [diaryLockKey]);
    const latest = await client.query<Record<string, unknown>>(
      `SELECT * FROM growth_day_journals
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND local_date=$4
       ORDER BY version DESC LIMIT 1`,
      [tenantId, agentId, userId, date],
    );
    const cur = latest.rows[0];
    if (!cur) throw AppError.notFound('当日尚无日记记录可纠正');
    if (Number(cur.version) !== Number(input.expectedVersion)) {
      throw AppError.conflict('VERSION_CONFLICT', '日记版本已变更，请刷新后重试');
    }
    const nextVer = Number(cur.version) + 1;
    const prevMat = cur.l1_material && typeof cur.l1_material === 'object' ? (cur.l1_material as Record<string, unknown>) : {};
    const nextMat = {
      ...prevMat,
      editedByUser: true,
      correctedFromVersion: Number(cur.version),
      correctionReason: input.reason ? String(input.reason).slice(0, 300) : null,
      correctedAt: new Date().toISOString(),
    };
    const sourceHash = createHash('sha256').update(JSON.stringify({ version: 'diary-user-edit', date, nextVer, text })).digest('hex');
    await client.query(
      `INSERT INTO growth_day_journals(
         id, tenant_id, agent_id, user_id, local_date, time_zone, version, state, content,
         facts, feelings, speculation, evidence_refs, source_hash,
         tier, generation_status, degraded_reason, model_calls, empty_reason, visibility, content_kind, l1_material
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,'generated',$8,$9::jsonb,$10::jsonb,$11::jsonb,$12::jsonb,$13,
                 $14,'generated',NULL,0,NULL,$15,'diary',$16::jsonb)`,
      [
        newId(), tenantId, agentId, userId, date, String(cur.time_zone ?? tz), nextVer, text,
        JSON.stringify(cur.facts ?? []), JSON.stringify(cur.feelings ?? []), JSON.stringify(cur.speculation ?? []),
        JSON.stringify(cur.evidence_refs ?? []), sourceHash,
        String(cur.tier ?? 'L2'), String(cur.visibility ?? 'private'), JSON.stringify(nextMat),
      ],
    );
  });
  return getGrowthDay(tenantId, agentId, userId, date, tz);
}

/** C-18：恢复到指定的历史版本——校验当前 expectedVersion（409），复制目标版本为新版本 version+1，完整保留历史追溯。 */
export async function restoreGrowthDiaryVersion(
  tenantId: string,
  agentId: string,
  userId: string,
  date: string,
  input: { targetVersion: number; expectedVersion: number; timeZone?: string },
) {
  const tz = input.timeZone || 'Asia/Shanghai';
  const diaryLockKey = `diary-write:${tenantId}:${agentId}:${userId}:${date}`;
  await withTransaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [diaryLockKey]);
    const latestRes = await client.query<Record<string, unknown>>(
      `SELECT version FROM growth_day_journals
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND local_date=$4
       ORDER BY version DESC LIMIT 1`,
      [tenantId, agentId, userId, date],
    );
    const targetRes = await client.query<Record<string, unknown>>(
      `SELECT * FROM growth_day_journals
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND local_date=$4 AND version=$5
       LIMIT 1`,
      [tenantId, agentId, userId, date, input.targetVersion],
    );
    const latest = latestRes.rows[0];
    if (!latest) throw AppError.notFound('当日尚无日记记录');
    if (Number(latest.version) !== Number(input.expectedVersion)) {
      throw AppError.conflict('VERSION_CONFLICT', '日记版本已变更，请刷新后重试');
    }
    const target = targetRes.rows[0];
    if (!target) throw AppError.notFound(`未找到版本 v${input.targetVersion}`);
    const nextVer = Number(latest.version) + 1;
    const targetMat = target.l1_material && typeof target.l1_material === 'object' ? (target.l1_material as Record<string, unknown>) : {};
    const nextMat = {
      ...targetMat,
      restoredFromVersion: Number(input.targetVersion),
      restoredAt: new Date().toISOString(),
    };
    const sourceHash = createHash('sha256').update(JSON.stringify({ version: 'diary-restore', date, nextVer, from: input.targetVersion, content: target.content })).digest('hex');
    await client.query(
      `INSERT INTO growth_day_journals(
         id, tenant_id, agent_id, user_id, local_date, time_zone, version, state, content,
         facts, feelings, speculation, evidence_refs, source_hash,
         tier, generation_status, degraded_reason, model_calls, empty_reason, visibility, content_kind, l1_material
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,'generated',$8,$9::jsonb,$10::jsonb,$11::jsonb,$12::jsonb,$13,
                 $14,'generated',NULL,0,$15,$16,'diary',$17::jsonb)`,
      [
        newId(), tenantId, agentId, userId, date, String(target.time_zone ?? tz), nextVer, String(target.content ?? ''),
        JSON.stringify(target.facts ?? []), JSON.stringify(target.feelings ?? []), JSON.stringify(target.speculation ?? []),
        JSON.stringify(target.evidence_refs ?? []), sourceHash,
        String(target.tier ?? 'L2'), target.empty_reason ?? null, String(target.visibility ?? 'private'), JSON.stringify(nextMat),
      ],
    );
  });
  return getGrowthDay(tenantId, agentId, userId, date, tz);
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
  // C-08：同一活动防重复创建——若已存在同类型、同标题（或同 groupKey）的未终态（active/paused/watching）活动，直接幂等返回既有记录。
  const cleanTitle = input.title.trim();
  const existingAct = await query(
    `SELECT * FROM growth_activities
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND kind=$4
       AND state IN ('active','paused','watching')
       AND COALESCE(cancel_intent, false) = false
       AND (title=$5 OR ($6::text IS NOT NULL AND group_key=$6))
     ORDER BY updated_at DESC LIMIT 1`,
    [tenantId, agentId, userId, input.kind, cleanTitle, input.groupKey ?? null],
  ).catch(() => ({ rows: [] as Record<string, unknown>[] }));
  if (existingAct.rows[0]) {
    return { ...existingAct.rows[0], deduplicated: true };
  }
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

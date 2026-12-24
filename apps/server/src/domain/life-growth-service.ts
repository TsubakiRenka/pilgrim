import { createHash } from 'node:crypto';
import type pg from 'pg';
import { query, withTransaction } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import { AppError } from '../lib/errors.js';
import { writeAudit } from '../lib/audit.js';
import { normalizeAssistantOutput } from '@pilgrim/contracts';

function sha256(v: string): string {
  return createHash('sha256').update(v).digest('hex');
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function isTechnicalText(raw: string): boolean {
  const t = raw
    .replace(/```action-proposal[\s\S]*?```/gi, ' ')
    .replace(/<action_proposal>[\s\S]*?<\/action_proposal>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (t.length < 4) return true;
  if (/^(?:\/|\{|\[|error|failed|denied|success|ok\b)/i.test(t)) return true;
  if (/(?:action-proposal|tool_result|plugin_call|voice\.speak|插件调用|执行动作|状态机|生命周期|heartbeat|健康检查|取消活动|活动已暂停|活动已恢复)/i.test(t)) return true;
  return false;
}

function ymdInTz(d: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  } catch {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  }
}

// ---------------- 日记列表 / 可见性 / 发布审批 ----------------

export interface JournalListQuery {
  from?: string;
  to?: string;
  view?: 'all' | 'private' | 'shared' | 'public';
  limit?: number;
  timeZone?: string;
}

export async function listDiaryJournals(
  tenantId: string,
  agentId: string,
  userId: string,
  q: JournalListQuery = {},
) {
  const limit = Math.max(1, Math.min(100, Number(q.limit ?? 30)));
  const params: unknown[] = [tenantId, agentId, userId];
  const where = [`j.tenant_id=$1`, `j.agent_id=$2`, `j.user_id=$3`, `j.state <> 'deleted'`];
  if (q.from) { params.push(q.from); where.push(`j.local_date >= $${params.length}::date`); }
  if (q.to) { params.push(q.to); where.push(`j.local_date <= $${params.length}::date`); }
  const view = q.view ?? 'all';
  if (view === 'private') where.push(`j.visibility='private'`);
  if (view === 'shared') where.push(`j.visibility IN ('shared','public')`);
  if (view === 'public') {
    // 公开视图只显示“明确批准且版本一致”的日记，审批失效/版本变更后自动不可见。
    where.push(`j.visibility='public' AND j.published_at IS NOT NULL AND EXISTS (
      SELECT 1 FROM growth_day_journal_publish_approvals a
       WHERE a.id=j.publish_approval_id AND a.tenant_id=j.tenant_id AND a.journal_id=j.id
         AND a.journal_version=j.version AND a.status='approved'
         AND (a.expires_at IS NULL OR a.expires_at > now())
    )`);
  }
  params.push(limit);
  const { rows } = await query(
    `SELECT j.id, to_char(j.local_date, 'YYYY-MM-DD') AS local_date, j.time_zone, j.version, j.state, j.content, j.tier, j.generation_status,
            j.degraded_reason, j.empty_reason, j.model_calls, j.visibility, j.published_at,
            j.publish_approval_id, j.facts, j.feelings, j.speculation, j.evidence_refs,
            j.source_hash, j.created_at, j.updated_at
     FROM growth_day_journals j
     WHERE ${where.join(' AND ')}
     ORDER BY j.local_date DESC, j.version DESC
     LIMIT $${params.length}`,
    params,
  );
  return {
    items: rows.map((r) => ({
      id: String(r.id),
      localDate: String(r.local_date).slice(0, 10),
      timeZone: String(r.time_zone),
      version: Number(r.version),
      state: String(r.state),
      content: String(r.content ?? ''),
      tier: String(r.tier ?? 'L0'),
      generationStatus: String(r.generation_status ?? 'generated'),
      degradedReason: r.degraded_reason ? String(r.degraded_reason) : null,
      emptyReason: r.empty_reason ? String(r.empty_reason) : null,
      modelCalls: Number(r.model_calls ?? 0),
      visibility: String(r.visibility ?? 'private'),
      publishedAt: r.published_at ? new Date(String(r.published_at)).toISOString() : null,
      publishApprovalId: r.publish_approval_id ? String(r.publish_approval_id) : null,
      facts: r.facts ?? [],
      feelings: r.feelings ?? [],
      speculation: r.speculation ?? [],
      evidenceRefs: r.evidence_refs ?? [],
      sourceHash: r.source_hash ? String(r.source_hash) : null,
      createdAt: new Date(String(r.created_at)).toISOString(),
      updatedAt: new Date(String(r.updated_at)).toISOString(),
      contentKind: 'diary',
    })),
    nextCursor: null,
    view,
  };
}

async function loadOwnedJournal(client: pg.PoolClient | null, tenantId: string, agentId: string, userId: string, id: string) {
  const sql = `SELECT * FROM growth_day_journals WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4 FOR UPDATE`;
  const res = client
    ? await client.query(sql, [id, tenantId, agentId, userId])
    : await query(sql, [id, tenantId, agentId, userId]);
  const row = res.rows[0] as Record<string, unknown> | undefined;
  if (!row) throw new AppError('NOT_FOUND', '日记不存在');
  return row;
}

export async function updateDiaryVisibility(
  tenantId: string,
  agentId: string,
  userId: string,
  journalId: string,
  input: { visibility: 'private' | 'shared' | 'public'; correlationId?: string | null },
) {
  if (!['private', 'shared', 'public'].includes(input.visibility)) throw AppError.validation('visibility 仅支持 private/shared/public');
  if (input.visibility === 'public') {
    // 不允许直接改成 public；必须通过发布审批接口，由真实审批动作写入 published_at/approval_id。
    throw new AppError('APPROVAL_REQUIRED', '公开发布必须创建发布审批并由所有者确认，不能直接修改可见性');
  }
  return withTransaction(async (client) => {
    const row = await loadOwnedJournal(client, tenantId, agentId, userId, journalId);
    if (String(row.state) === 'deleted') throw AppError.conflict('JOURNAL_DELETED', '已删除日记不能修改可见性');
    const updated = await client.query(
      `UPDATE growth_day_journals
       SET visibility=$5, shared_at=CASE WHEN $5='shared' THEN COALESCE(shared_at, now()) ELSE shared_at END,
           published_at=CASE WHEN $5='private' THEN NULL ELSE published_at END,
           updated_at=now()
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4
       RETURNING id, visibility, shared_at, published_at, version`,
      [journalId, tenantId, agentId, userId, input.visibility],
    );
    if (input.visibility === 'private' && row.visibility === 'public') {
      await client.query(
        `UPDATE growth_day_journal_publish_approvals SET status='revoked', decided_at=now(), updated_at=now()
         WHERE tenant_id=$1 AND journal_id=$2 AND status='approved'`,
        [tenantId, journalId],
      );
    }
    await writeAudit(client, {
      tenantId, actorType: 'user', actorId: userId, action: 'growth.journal.visibility.update',
      targetType: 'growth_day_journal', targetId: journalId, outcome: 'success', correlationId: input.correlationId ?? null,
      metadata: { from: String(row.visibility ?? 'private'), to: input.visibility, version: Number(row.version) },
    });
    return { id: journalId, visibility: String(updated.rows[0]?.visibility), publishedAt: updated.rows[0]?.published_at ?? null };
  });
}

export async function requestJournalPublish(
  tenantId: string,
  agentId: string,
  userId: string,
  journalId: string,
  input: { reason?: string; requestedByActor?: 'user' | 'agent'; correlationId?: string | null },
) {
  return withTransaction(async (client) => {
    const row = await loadOwnedJournal(client, tenantId, agentId, userId, journalId);
    if (String(row.state) !== 'generated') throw AppError.conflict('JOURNAL_NOT_AVAILABLE', '仅已生成日记可申请公开');
    if (!String(row.content ?? '').trim()) throw AppError.validation('空日记不能申请公开发布');
    const existing = await client.query(
      `SELECT id, status, journal_version FROM growth_day_journal_publish_approvals
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND journal_id=$4 AND journal_version=$5
         AND status IN ('pending','approved') ORDER BY created_at DESC LIMIT 1`,
      [tenantId, agentId, userId, journalId, Number(row.version)],
    );
    if (existing.rows[0]) {
      return {
        id: String(existing.rows[0].id), journalId, journalVersion: Number(row.version),
        status: String(existing.rows[0].status), duplicate: true,
      };
    }
    const id = newId();
    await client.query(`UPDATE growth_day_journal_publish_approvals SET status='revoked', decided_at=now(), updated_at=now()
      WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND journal_id=$4 AND status='pending'`, [tenantId, agentId, userId, journalId]);
    const ins = await client.query(
      `INSERT INTO growth_day_journal_publish_approvals(
         id, tenant_id, agent_id, user_id, journal_id, journal_version, status, requested_by_actor, reason, expires_at
       ) VALUES ($1,$2,$3,$4,$5,$6,'pending',$7,$8,now() + interval '7 days')
       RETURNING id, status, journal_version, created_at, expires_at`,
      [id, tenantId, agentId, userId, journalId, Number(row.version), input.requestedByActor ?? 'agent', input.reason ?? null],
    );
    await writeAudit(client, {
      tenantId, actorType: 'agent_runtime', actorId: 'journal.publish', action: 'growth.journal.publish.request',
      targetType: 'growth_day_journal', targetId: journalId, outcome: 'success', correlationId: input.correlationId ?? null,
      metadata: { approvalId: id, journalVersion: Number(row.version) },
    });
    return {
      id: String(ins.rows[0]!.id), journalId, journalVersion: Number(ins.rows[0]!.journal_version),
      status: String(ins.rows[0]!.status), expiresAt: new Date(String(ins.rows[0]!.expires_at)).toISOString(),
    };
  });
}

export async function listJournalPublishRequests(tenantId: string, agentId: string, userId: string, status?: string) {
  const params: unknown[] = [tenantId, agentId, userId];
  let extra = '';
  if (status && ['pending', 'approved', 'rejected', 'revoked'].includes(status)) {
    params.push(status); extra = ` AND status=$${params.length}`;
  }
  const { rows } = await query(
    `SELECT id, journal_id, journal_version, status, requested_by_actor, reason, approver_user_id,
            decided_at, expires_at, created_at, updated_at
     FROM growth_day_journal_publish_approvals
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 ${extra}
     ORDER BY created_at DESC LIMIT 100`,
    params,
  );
  return { items: rows.map((r) => ({
    id: String(r.id), journalId: String(r.journal_id), journalVersion: Number(r.journal_version),
    status: String(r.status), requestedByActor: String(r.requested_by_actor),
    reason: r.reason ? String(r.reason) : null,
    approverUserId: r.approver_user_id ? String(r.approver_user_id) : null,
    decidedAt: r.decided_at ? new Date(String(r.decided_at)).toISOString() : null,
    expiresAt: r.expires_at ? new Date(String(r.expires_at)).toISOString() : null,
    createdAt: new Date(String(r.created_at)).toISOString(),
  })) };
}

export async function decideJournalPublish(
  tenantId: string,
  agentId: string,
  userId: string,
  approvalId: string,
  input: { decision: 'approve' | 'reject' | 'revoke'; reason?: string; correlationId?: string | null },
) {
  if (!['approve', 'reject', 'revoke'].includes(input.decision)) throw AppError.validation('decision 非法');
  return withTransaction(async (client) => {
    const cur = await client.query(
      `SELECT * FROM growth_day_journal_publish_approvals
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4 FOR UPDATE`,
      [approvalId, tenantId, agentId, userId],
    );
    const row = cur.rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new AppError('NOT_FOUND', '发布审批不存在');
    const journal = await loadOwnedJournal(client, tenantId, agentId, userId, String(row.journal_id));
    if (input.decision === 'approve') {
      if (String(row.status) !== 'pending') throw AppError.conflict('APPROVAL_NOT_PENDING', '仅待审批请求可批准');
      if (Number(row.journal_version) !== Number(journal.version)) throw AppError.conflict('JOURNAL_VERSION_CHANGED', '日记版本已变化，请重新申请发布');
      if (String(journal.state) !== 'generated' || !String(journal.content ?? '').trim()) throw AppError.conflict('JOURNAL_NOT_AVAILABLE', '日记不可公开');
      if (row.expires_at && new Date(String(row.expires_at)).getTime() <= Date.now()) throw AppError.conflict('APPROVAL_EXPIRED', '审批请求已过期');
      await client.query(
        `UPDATE growth_day_journal_publish_approvals SET status='approved', approver_user_id=$2, decided_at=now(),
           reason=COALESCE($3, reason), updated_at=now() WHERE id=$1`,
        [approvalId, userId, input.reason ?? null],
      );
      await client.query(
        `UPDATE growth_day_journals SET visibility='public', published_at=now(), publish_approval_id=$2, updated_at=now()
         WHERE id=$1 AND tenant_id=$3`,
        [String(row.journal_id), approvalId, tenantId],
      );
    } else if (input.decision === 'reject') {
      if (String(row.status) !== 'pending') throw AppError.conflict('APPROVAL_NOT_PENDING', '仅待审批请求可拒绝');
      await client.query(
        `UPDATE growth_day_journal_publish_approvals SET status='rejected', approver_user_id=$2, decided_at=now(),
           reason=COALESCE($3, reason), updated_at=now() WHERE id=$1`,
        [approvalId, userId, input.reason ?? null],
      );
    } else {
      if (String(row.status) !== 'approved') throw AppError.conflict('APPROVAL_NOT_APPROVED', '仅已批准发布可撤回');
      await client.query(
        `UPDATE growth_day_journal_publish_approvals SET status='revoked', approver_user_id=$2, decided_at=now(),
           reason=COALESCE($3, reason), updated_at=now() WHERE id=$1`,
        [approvalId, userId, input.reason ?? null],
      );
      await client.query(
        `UPDATE growth_day_journals SET visibility='private', published_at=NULL, publish_approval_id=NULL, updated_at=now()
         WHERE id=$1 AND tenant_id=$2`,
        [String(row.journal_id), tenantId],
      );
    }
    await writeAudit(client, {
      tenantId, actorType: 'user', actorId: userId, action: `growth.journal.publish.${input.decision}`,
      targetType: 'growth_day_journal', targetId: String(row.journal_id), outcome: 'success',
      correlationId: input.correlationId ?? null,
      metadata: { approvalId, journalVersion: Number(row.journal_version), reason: input.reason ?? null },
    });
    return { id: approvalId, journalId: String(row.journal_id), status: input.decision === 'approve' ? 'approved' : input.decision === 'reject' ? 'rejected' : 'revoked' };
  });
}

// ---------------- 共同经历与成长瞬间（真实引用、去重、语义筛选、允许为空） ----------------

interface DeriveCandidate {
  title: string;
  summary: string;
  occurredAt: string;
  eventRefs: unknown[];
  evidenceRefs: unknown[];
}

async function collectSharedCandidates(tenantId: string, agentId: string, userId: string, sinceDays: number, timeZone: string): Promise<DeriveCandidate[]> {
  const since = new Date(Date.now() - sinceDays * 24 * 3600 * 1000);
  const out: DeriveCandidate[] = [];
  // 1) 有真实交流内容的对话（按日聚合，排除工具/技术/命令与动作提案）。
  const msgs = await query(
    `SELECT m.id, m.role, m.content, m.meta, m.created_at, m.conversation_id, m.visibility_scope
     FROM messages m JOIN conversations c ON c.id=m.conversation_id
     WHERE m.tenant_id=$1 AND c.agent_id=$2 AND c.user_id=$3 AND m.deleted_at IS NULL
       AND m.created_at >= $4 AND m.role IN ('user','assistant')
       AND m.visibility_scope='private'
       AND COALESCE((m.meta->>'technicalOnly')::boolean, false)=false
     ORDER BY m.created_at ASC LIMIT 500`,
    [tenantId, agentId, userId, since],
  );
  const byDay = new Map<string, { texts: string[]; refs: unknown[]; occurredAt: string }>();
  for (const r of msgs.rows) {
    const meta = asRecord(r.meta);
    if (meta.skipDiary === true || meta.skipMemoryExtract === true) continue;
    let text = String(r.content ?? '');
    if (String(r.role) === 'assistant') { try { text = normalizeAssistantOutput(text).content; } catch { /* */ } }
    text = text.replace(/```action-proposal[\s\S]*?```/gi, ' ').replace(/<action_proposal>[\s\S]*?<\/action_proposal>/gi, ' ').replace(/\s+/g, ' ').trim();
    if (text.length < 8 || isTechnicalText(text)) continue;
    const day = ymdInTz(new Date(String(r.created_at)), timeZone);
    const entry = byDay.get(day) ?? { texts: [], refs: [], occurredAt: new Date(String(r.created_at)).toISOString() };
    entry.texts.push(text.slice(0, 180));
    entry.refs.push({ type: 'message', id: String(r.id) }, { type: 'conversation', id: String(r.conversation_id) });
    entry.occurredAt = new Date(String(r.created_at)).toISOString();
    byDay.set(day, entry);
  }
  for (const [day, entry] of byDay) {
    // 至少一来一回且含真实用户表达，才构成“共同经历”候选；否则只是零散输入/状态提示。
    const hasUser = entry.texts.length >= 1 && msgs.rows.some((r) => String(r.role) === 'user' && ymdInTz(new Date(String(r.created_at)), timeZone) === day && !isTechnicalText(String(r.content ?? '')));
    if (!hasUser) continue;
    const first = entry.texts.find((t) => t.length >= 10) ?? entry.texts[0]!;
    out.push({
      title: `和你的对话：${first.slice(0, 26)}${first.length > 26 ? '…' : ''}`,
      summary: `这一天我们聊了${entry.texts.length}句，我想记住其中的「${first.slice(0, 60)}」。`,
      occurredAt: entry.occurredAt,
      eventRefs: entry.refs.slice(0, 12),
      evidenceRefs: entry.refs.slice(0, 12),
    });
  }
  // 2) 已完成的共同活动/目标/已有成长瞬间；失败、取消、请求、删除、状态机事件不参与。
  const acts = await query(
    `SELECT id, title, completed_at, updated_at FROM growth_activities
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND state='completed'
       AND COALESCE(completed_at, updated_at) >= $4 ORDER BY updated_at DESC LIMIT 50`,
    [tenantId, agentId, userId, since],
  );
  for (const r of acts.rows) {
    const title = String(r.title ?? '').trim();
    if (!title || isTechnicalText(title)) continue;
    out.push({
      title: `一起完成：${title}`,
      summary: `我们认真完成了「${title}」。`,
      occurredAt: new Date(String(r.completed_at ?? r.updated_at)).toISOString(),
      eventRefs: [{ type: 'growth_activity', id: String(r.id) }],
      evidenceRefs: [{ type: 'growth_activity', id: String(r.id) }],
    });
  }
  const goals = await query(
    `SELECT id, title, updated_at FROM goals
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND deleted_at IS NULL
       AND state='completed' AND updated_at >= $4 ORDER BY updated_at DESC LIMIT 30`,
    [tenantId, agentId, userId, since],
  );
  for (const r of goals.rows) {
    const title = String(r.title ?? '').trim();
    if (!title || isTechnicalText(title)) continue;
    out.push({
      title: `一起实现：${title}`,
      summary: `我们一起把「${title}」这件惦记的事做成了。`,
      occurredAt: new Date(String(r.updated_at)).toISOString(),
      eventRefs: [{ type: 'goal', id: String(r.id) }],
      evidenceRefs: [{ type: 'goal', id: String(r.id) }],
    });
  }
  return out;
}

function semanticScoreFor(c: DeriveCandidate): number {
  let score = 0.45;
  if (c.title.length >= 8) score += 0.15;
  if (c.summary.length >= 20) score += 0.1;
  if (c.eventRefs.length >= 2) score += 0.1;
  if (/对话|完成|实现|一起/.test(c.title)) score += 0.1;
  return Math.min(1, Number(score.toFixed(4)));
}

export async function listSharedExperiences(tenantId: string, agentId: string, userId: string, limit = 50) {
  const { rows } = await query(
    `SELECT * FROM shared_experiences WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
     ORDER BY occurred_at DESC LIMIT $4`,
    [tenantId, agentId, userId, Math.max(1, Math.min(100, limit))],
  );
  return { items: rows.map(mapSharedRow) };
}

function mapSharedRow(r: Record<string, unknown>) {
  return {
    id: String(r.id), title: String(r.title), summary: String(r.summary ?? ''),
    occurredAt: new Date(String(r.occurred_at)).toISOString(),
    eventRefs: r.event_refs ?? [], evidenceRefs: r.evidence_refs ?? [],
    participants: r.participants ?? [],
    sourceType: String(r.source_type), sourceRef: r.source_ref ? String(r.source_ref) : null,
    dedupeKey: String(r.dedupe_key), status: String(r.status), visibility: String(r.visibility),
    createdAt: new Date(String(r.created_at)).toISOString(), updatedAt: new Date(String(r.updated_at)).toISOString(),
  };
}

export async function createSharedExperience(
  tenantId: string,
  agentId: string,
  userId: string,
  input: { title: string; summary?: string; occurredAt: string; eventRefs?: unknown[]; evidenceRefs?: unknown[]; visibility?: 'private' | 'shared'; correlationId?: string | null },
) {
  const title = input.title.trim();
  if (!title) throw AppError.validation('title 必填');
  if (isTechnicalText(title)) throw AppError.validation('技术日志/状态机事件不能作为共同经历');
  const when = new Date(input.occurredAt);
  if (Number.isNaN(when.getTime())) throw AppError.validation('occurredAt 需为合法时间');
  const visibility = input.visibility === 'private' ? 'private' : 'shared';
  const day = ymdInTz(when, 'Asia/Shanghai');
  const dedupeKey = sha256(`manual:${day}:${title.toLowerCase()}`);
  return withTransaction(async (client) => {
    const existed = await client.query(
      `SELECT id, status FROM shared_experiences WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND dedupe_key=$4 LIMIT 1`,
      [tenantId, agentId, userId, dedupeKey],
    );
    if (existed.rows[0]) {
      if (String(existed.rows[0].status) === 'active') {
        const row = await client.query(`SELECT * FROM shared_experiences WHERE id=$1`, [String(existed.rows[0].id)]);
        return { ...mapSharedRow(row.rows[0]!), duplicate: true };
      }
      throw AppError.conflict('SHARED_EXPERIENCE_DISMISSED', '相同经历已被忽略/撤回，不自动重新创建');
    }
    const id = newId();
    const ins = await client.query(
      `INSERT INTO shared_experiences(
         id, tenant_id, agent_id, user_id, title, summary, occurred_at, event_refs, evidence_refs,
         participants, source_type, source_ref, dedupe_key, status, visibility
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,'manual',NULL,$11,'active',$12)
       RETURNING *`,
      [id, tenantId, agentId, userId, title, (input.summary ?? '').slice(0, 1000), when,
        JSON.stringify(input.eventRefs ?? []), JSON.stringify(input.evidenceRefs ?? []),
        JSON.stringify([{ type: 'user', id: userId }, { type: 'agent', id: agentId }]), dedupeKey, visibility],
    );
    await writeAudit(client, {
      tenantId, actorType: 'user', actorId: userId, action: 'shared_experience.create',
      targetType: 'shared_experience', targetId: id, outcome: 'success', correlationId: input.correlationId ?? null,
      metadata: { title, visibility },
    });
    return { ...mapSharedRow(ins.rows[0]!), duplicate: false };
  });
}

export async function deriveSharedExperiences(
  tenantId: string,
  agentId: string,
  userId: string,
  opts: { sinceDays?: number; timeZone?: string; minScore?: number; correlationId?: string | null } = {},
) {
  const sinceDays = Math.max(1, Math.min(90, opts.sinceDays ?? 14));
  const tz = opts.timeZone ?? 'Asia/Shanghai';
  const minScore = opts.minScore ?? 0.6;
  const candidates = await collectSharedCandidates(tenantId, agentId, userId, sinceDays, tz);
  const created: string[] = [];
  const skipped: Array<{ title: string; reason: string }> = [];
  for (const c of candidates) {
    const score = semanticScoreFor(c);
    if (score < minScore) { skipped.push({ title: c.title, reason: 'below_semantic_threshold' }); continue; }
    if (isTechnicalText(c.title) || isTechnicalText(c.summary)) { skipped.push({ title: c.title, reason: 'technical_content' }); continue; }
    const day = ymdInTz(new Date(c.occurredAt), tz);
    const dedupeKey = sha256(`derived:${day}:${c.title.toLowerCase()}`);
    const res = await withTransaction(async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`shared:${tenantId}:${dedupeKey}`]);
      const existed = await client.query(`SELECT id, status FROM shared_experiences WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND dedupe_key=$4 LIMIT 1`, [tenantId, agentId, userId, dedupeKey]);
      if (existed.rows[0]) return { created: null, reason: `existing_${String(existed.rows[0].status)}` };
      const id = newId();
      await client.query(
        `INSERT INTO shared_experiences(
           id, tenant_id, agent_id, user_id, title, summary, occurred_at, event_refs, evidence_refs,
           participants, source_type, source_ref, dedupe_key, status, visibility
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,'derived',$11,$12,'active','shared')`,
        [id, tenantId, agentId, userId, c.title, c.summary, new Date(c.occurredAt),
          JSON.stringify(c.eventRefs), JSON.stringify(c.evidenceRefs),
          JSON.stringify([{ type: 'user', id: userId }, { type: 'agent', id: agentId }]), `semantic:${score.toFixed(2)}`, dedupeKey],
      );
      await writeAudit(client, {
        tenantId, actorType: 'agent_runtime', actorId: 'shared_experience.derive', action: 'shared_experience.derive',
        targetType: 'shared_experience', targetId: id, outcome: 'success', correlationId: opts.correlationId ?? null,
        metadata: { title: c.title, semanticScore: score, refCount: c.eventRefs.length },
      });
      return { created: id, reason: null };
    });
    if (res.created) created.push(res.created);
    else if (res.reason) skipped.push({ title: c.title, reason: res.reason });
  }
  return { scanned: candidates.length, createdIds: created, createdCount: created.length, skipped, items: created.length ? (await listSharedExperiences(tenantId, agentId, userId, 100)).items.filter((i) => created.includes(i.id)) : [] };
}

export async function updateSharedExperienceStatus(
  tenantId: string, agentId: string, userId: string, id: string,
  input: { status: 'dismissed' | 'retracted'; correlationId?: string | null },
) {
  if (!['dismissed', 'retracted'].includes(input.status)) throw AppError.validation('status 仅支持 dismissed/retracted');
  return withTransaction(async (client) => {
    const res = await client.query(
      `UPDATE shared_experiences SET status=$5, updated_at=now()
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4 AND status='active'
       RETURNING *`,
      [id, tenantId, agentId, userId, input.status],
    );
    if (!res.rows[0]) throw new AppError('NOT_FOUND', '共同经历不存在或已处理');
    await writeAudit(client, {
      tenantId, actorType: 'user', actorId: userId, action: `shared_experience.${input.status}`,
      targetType: 'shared_experience', targetId: id, outcome: 'success', correlationId: input.correlationId ?? null,
      metadata: { status: input.status },
    });
    return mapSharedRow(res.rows[0]!);
  });
}

export async function deriveGrowthMoments(
  tenantId: string, agentId: string, userId: string,
  opts: { sinceDays?: number; timeZone?: string; minScore?: number; correlationId?: string | null } = {},
) {
  const since = new Date(Date.now() - Math.max(1, Math.min(90, opts.sinceDays ?? 30)) * 24 * 3600 * 1000);
  const candidates: Array<DeriveCandidate & { sourceType: 'derived'; sourceRef: string }> = [];
  const acts = await query(
    `SELECT id, title, completed_at, updated_at, evidence_refs FROM growth_activities
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND state='completed'
       AND COALESCE(completed_at, updated_at) >= $4 ORDER BY updated_at DESC LIMIT 60`,
    [tenantId, agentId, userId, since],
  );
  for (const r of acts.rows) {
    const title = String(r.title ?? '').trim();
    if (!title || isTechnicalText(title)) continue;
    candidates.push({
      title: `完成「${title}」`, summary: `认真做完了一件有意义的事：${title}`,
      occurredAt: new Date(String(r.completed_at ?? r.updated_at)).toISOString(),
      eventRefs: [{ type: 'growth_activity', id: String(r.id) }], evidenceRefs: r.evidence_refs ?? [],
      sourceType: 'derived', sourceRef: `growth_activity:${r.id}`,
    });
  }
  const goals = await query(
    `SELECT id, title, updated_at FROM goals WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
       AND deleted_at IS NULL AND state='completed' AND updated_at >= $4 ORDER BY updated_at DESC LIMIT 40`,
    [tenantId, agentId, userId, since],
  );
  for (const r of goals.rows) {
    const title = String(r.title ?? '').trim();
    if (!title || isTechnicalText(title)) continue;
    candidates.push({
      title: `目标达成：${title}`, summary: `把「${title}」这件惦记的事完成了。`,
      occurredAt: new Date(String(r.updated_at)).toISOString(),
      eventRefs: [{ type: 'goal', id: String(r.id) }], evidenceRefs: [{ type: 'goal', id: String(r.id) }],
      sourceType: 'derived', sourceRef: `goal:${r.id}`,
    });
  }
  const know = await query(
    `SELECT id, summary, statement, created_at, evidence_refs FROM knowledge_items
     WHERE tenant_id=$1 AND agent_id=$2 AND owner_user_id=$3 AND deleted_at IS NULL
       AND epistemic_status IN ('validated','supported') AND created_at >= $4 ORDER BY created_at DESC LIMIT 30`,
    [tenantId, agentId, userId, since],
  );
  for (const r of know.rows) {
    const text = String(r.summary ?? r.statement ?? '').replace(/\s+/g, ' ').trim().slice(0, 140);
    if (!text || isTechnicalText(text)) continue;
    candidates.push({
      title: `弄懂了一点新东西`, summary: text,
      occurredAt: new Date(String(r.created_at)).toISOString(),
      eventRefs: [{ type: 'knowledge', id: String(r.id) }], evidenceRefs: r.evidence_refs ?? [],
      sourceType: 'derived', sourceRef: `knowledge:${r.id}`,
    });
  }
  const minScore = opts.minScore ?? 0.6;
  const created: string[] = [];
  const skipped: Array<{ title: string; reason: string }> = [];
  for (const c of candidates) {
    const score = semanticScoreFor(c);
    if (score < minScore) { skipped.push({ title: c.title, reason: 'below_semantic_threshold' }); continue; }
    const dedupeKey = sha256(`${c.sourceRef}`);
    const res = await withTransaction(async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`moment:${tenantId}:${dedupeKey}`]);
      const existed = await client.query(`SELECT id, status FROM growth_moments WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND dedupe_key=$4 LIMIT 1`, [tenantId, agentId, userId, dedupeKey]);
      if (existed.rows[0]) return { id: null, reason: `existing_${String(existed.rows[0].status)}` };
      const id = newId();
      await client.query(
        `INSERT INTO growth_moments(id, tenant_id, agent_id, user_id, title, summary, occurred_at,
           event_refs, evidence_refs, source_type, source_ref, dedupe_key, semantic_score, status, visibility)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,'derived',$10,$11,$12,'active','shared')`,
        [id, tenantId, agentId, userId, c.title, c.summary, new Date(c.occurredAt),
          JSON.stringify(c.eventRefs), JSON.stringify(c.evidenceRefs), c.sourceRef, dedupeKey, score.toFixed(4)],
      );
      await writeAudit(client, {
        tenantId, actorType: 'agent_runtime', actorId: 'growth_moment.derive', action: 'growth.moment.derive',
        targetType: 'growth_moment', targetId: id, outcome: 'success', correlationId: opts.correlationId ?? null,
        metadata: { sourceRef: c.sourceRef, semanticScore: score },
      });
      return { id, reason: null };
    });
    if (res.id) created.push(res.id);
    else if (res.reason) skipped.push({ title: c.title, reason: res.reason });
  }
  return { scanned: candidates.length, createdIds: created, createdCount: created.length, skipped };
}

export async function listGrowthMoments(tenantId: string, agentId: string, userId: string, opts: { includeDismissed?: boolean; limit?: number } = {}) {
  const params: unknown[] = [tenantId, agentId, userId];
  let extra = '';
  if (!opts.includeDismissed) extra = ` AND status='active'`;
  params.push(Math.max(1, Math.min(100, opts.limit ?? 50)));
  const { rows } = await query(
    `SELECT * FROM growth_moments WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 ${extra}
     ORDER BY occurred_at DESC LIMIT $${params.length}`,
    params,
  );
  return { items: rows.map(mapMomentRow) };
}

function mapMomentRow(r: Record<string, unknown>) {
  return {
    id: String(r.id), title: String(r.title), summary: String(r.summary ?? ''),
    occurredAt: new Date(String(r.occurred_at)).toISOString(),
    eventRefs: r.event_refs ?? [], evidenceRefs: r.evidence_refs ?? [],
    sourceType: String(r.source_type), sourceRef: r.source_ref ? String(r.source_ref) : null,
    dedupeKey: String(r.dedupe_key), semanticScore: Number(r.semantic_score ?? 0),
    status: String(r.status), visibility: String(r.visibility),
    createdAt: new Date(String(r.created_at)).toISOString(),
  };
}

export async function createGrowthMoment(
  tenantId: string, agentId: string, userId: string,
  input: { title: string; summary?: string; occurredAt: string; eventRefs?: unknown[]; visibility?: 'private' | 'shared'; correlationId?: string | null },
) {
  const title = input.title.trim();
  if (!title) throw AppError.validation('title 必填');
  if (isTechnicalText(title)) throw AppError.validation('技术日志/状态机事件不能作为成长瞬间');
  const when = new Date(input.occurredAt);
  if (Number.isNaN(when.getTime())) throw AppError.validation('occurredAt 需为合法时间');
  const dedupeKey = sha256(`manual:${ymdInTz(when, 'Asia/Shanghai')}:${title.toLowerCase()}`);
  return withTransaction(async (client) => {
    const existed = await client.query(`SELECT id, status FROM growth_moments WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND dedupe_key=$4 LIMIT 1`, [tenantId, agentId, userId, dedupeKey]);
    if (existed.rows[0]) {
      if (String(existed.rows[0].status) === 'active') {
        const row = await client.query(`SELECT * FROM growth_moments WHERE id=$1`, [String(existed.rows[0].id)]);
        return { ...mapMomentRow(row.rows[0]!), duplicate: true };
      }
      throw AppError.conflict('GROWTH_MOMENT_DISMISSED', '相同成长瞬间已被忽略，不自动重新创建');
    }
    const id = newId();
    const ins = await client.query(
      `INSERT INTO growth_moments(id, tenant_id, agent_id, user_id, title, summary, occurred_at,
         event_refs, evidence_refs, source_type, source_ref, dedupe_key, semantic_score, status, visibility)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,'manual',NULL,$10,0.8,'active',$11) RETURNING *`,
      [id, tenantId, agentId, userId, title, (input.summary ?? '').slice(0, 1000), when,
        JSON.stringify(input.eventRefs ?? []), JSON.stringify(input.eventRefs ?? []), dedupeKey,
        input.visibility === 'private' ? 'private' : 'shared'],
    );
    await writeAudit(client, {
      tenantId, actorType: 'user', actorId: userId, action: 'growth.moment.create',
      targetType: 'growth_moment', targetId: id, outcome: 'success', correlationId: input.correlationId ?? null,
      metadata: { title },
    });
    return { ...mapMomentRow(ins.rows[0]!), duplicate: false };
  });
}

export async function dismissGrowthMoment(tenantId: string, agentId: string, userId: string, id: string) {
  return withTransaction(async (client) => {
    const res = await client.query(
      `UPDATE growth_moments SET status='dismissed', updated_at=now()
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4 AND status='active' RETURNING *`,
      [id, tenantId, agentId, userId],
    );
    if (!res.rows[0]) throw new AppError('NOT_FOUND', '成长瞬间不存在或已忽略');
    return mapMomentRow(res.rows[0]!);
  });
}
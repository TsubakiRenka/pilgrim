import { createHash } from 'node:crypto';
import type pg from 'pg';
import { query, withTransaction } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import { AppError } from '../lib/errors.js';
import { writeAudit } from '../lib/audit.js';
import { normalizeAssistantOutput } from '@pilgrim/contracts';
import { completeChat } from '../capabilities/gateway.js';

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
            j.source_hash, j.created_at, j.updated_at, j.l1_material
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
      l1Material: r.l1_material && typeof r.l1_material === 'object' && !Array.isArray(r.l1_material)
        ? (r.l1_material as Record<string, unknown>) : {},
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

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => stableJson(v)).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson((value as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** 日记公开审批绑定的内容摘要：正文 + 事实/感受/推测/证据引用（不含可变元数据）。 */
export function journalContentHash(row: Record<string, unknown>): string {
  const payload = {
    content: String(row.content ?? ''),
    facts: row.facts ?? [],
    feelings: row.feelings ?? [],
    speculation: row.speculation ?? [],
    evidenceRefs: row.evidence_refs ?? [],
  };
  return createHash('sha256').update(stableJson(payload)).digest('hex');
}

/** 同一 local_date 最新日记（含所有历史版本中版本号最高者），用于审批并发校验。 */
async function loadLatestJournalForDate(
  client: pg.PoolClient,
  tenantId: string, agentId: string, userId: string, localDate: string | Date,
): Promise<Record<string, unknown> | null> {
  const res = await client.query(
    `SELECT * FROM growth_day_journals
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND local_date=$4::date AND state <> 'deleted'
     ORDER BY version DESC, updated_at DESC, created_at DESC, id DESC LIMIT 1 FOR UPDATE`,
    [tenantId, agentId, userId, localDate],
  );
  return (res.rows[0] as Record<string, unknown> | undefined) ?? null;
}

export async function updateDiaryVisibility(
  tenantId: string,
  agentId: string,
  userId: string,
  journalId: string,
  input: {
    visibility: 'private' | 'shared' | 'public';
    correlationId?: string | null;
    /** 客户端已看到的日记版本（乐观锁）。提供时执行原子校验；UI 始终提供。 */
    expectedJournalVersion?: number;
  },
) {
  if (!['private', 'shared', 'public'].includes(input.visibility)) throw AppError.validation('visibility 仅支持 private/shared/public');
  if (input.visibility === 'public') {
    // 不允许直接改成 public；必须通过发布审批接口，由真实审批动作写入 published_at/approval_id。
    throw new AppError('APPROVAL_REQUIRED', '公开发布必须创建发布审批并由所有者确认，不能直接修改可见性');
  }
  if (input.expectedJournalVersion !== undefined && (!Number.isInteger(input.expectedJournalVersion) || input.expectedJournalVersion < 1)) {
    throw AppError.validation('expectedJournalVersion 必须为正整数');
  }
  return withTransaction(async (client) => {
    const row = await loadOwnedJournal(client, tenantId, agentId, userId, journalId);
    if (String(row.state) === 'deleted') throw AppError.conflict('JOURNAL_DELETED', '已删除日记不能修改可见性');
    // 锁住同一 local_date 的最新行：并发写入新版本后，旧版本或旧 expectedVersion 必须被拒绝。
    const latest = await loadLatestJournalForDate(client, tenantId, agentId, userId, row.local_date as string | Date);
    if (!latest) throw AppError.conflict('JOURNAL_VERSION_CHANGED', '日记最新版本不存在或已删除');
    const actualVersion = Number(latest.version);
    const latestId = String(latest.id);
    const actualContentHash = journalContentHash(latest);
    if (latestId !== journalId || (input.expectedJournalVersion !== undefined && input.expectedJournalVersion !== actualVersion)) {
      throw AppError.conflict('JOURNAL_VERSION_CHANGED', '日记版本已变化，请刷新到最新版本后重试', {
        expectedJournalVersion: input.expectedJournalVersion ?? null,
        actualJournalVersion: actualVersion,
        latestJournalId: latestId,
        actualContentHash,
      });
    }
    const nextVersion = actualVersion + 1;
    const updated = await client.query(
      `UPDATE growth_day_journals
       SET visibility=$5, shared_at=CASE WHEN $5='shared' THEN COALESCE(shared_at, now()) ELSE shared_at END,
           published_at=CASE WHEN $5='private' THEN NULL ELSE published_at END,
           version=$6, updated_at=now()
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4 AND version=$7
       RETURNING id, visibility, shared_at, published_at, version`,
      [journalId, tenantId, agentId, userId, input.visibility, nextVersion, actualVersion],
    );
    if (!updated.rows[0]) throw AppError.conflict('JOURNAL_VERSION_CHANGED', '日记版本在提交时发生变化，请刷新后重试');
    // 版本变化后，绑定旧版本/旧内容的待处理或已批准公开申请一律失效，不能继续被批准或维持公开。
    await client.query(
      `UPDATE growth_day_journal_publish_approvals SET status='revoked', decided_at=now(), updated_at=now()
       WHERE tenant_id=$1 AND journal_id=$2 AND status IN ('pending','approved')
         AND (journal_version <> $3 OR COALESCE(content_hash, '') <> $4)`,
      [tenantId, journalId, nextVersion, actualContentHash],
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
      metadata: { from: String(row.visibility ?? 'private'), to: input.visibility, fromVersion: actualVersion, version: nextVersion },
    });
    return {
      id: journalId, visibility: String(updated.rows[0]?.visibility), version: Number(updated.rows[0]?.version ?? nextVersion),
      publishedAt: updated.rows[0]?.published_at ?? null,
    };
  });
}

export async function requestJournalPublish(
  tenantId: string,
  agentId: string,
  userId: string,
  journalId: string,
  input: { reason?: string; requestedByActor?: 'user' | 'agent'; correlationId?: string | null; expectedJournalVersion?: number },
) {
  return withTransaction(async (client) => {
    const row = await loadOwnedJournal(client, tenantId, agentId, userId, journalId);
    const latest = await loadLatestJournalForDate(client, tenantId, agentId, userId, row.local_date as string | Date);
    if (!latest) throw AppError.conflict('JOURNAL_NOT_AVAILABLE', '日记不存在或已删除');
    const latestVersion = Number(latest.version);
    if (latest.id !== row.id || latestVersion !== Number(row.version) ||
        (input.expectedJournalVersion !== undefined && input.expectedJournalVersion !== latestVersion)) {
      throw AppError.conflict('JOURNAL_VERSION_CHANGED', '日记已有更新版本，请基于最新版本重新申请发布', {
        expectedJournalVersion: input.expectedJournalVersion ?? null,
        actualJournalVersion: latestVersion,
        latestJournalId: String(latest.id),
        approvalJournalId: journalId,
        approvalJournalVersion: Number(row.version),
      });
    }
    if (String(latest.state) !== 'generated') throw AppError.conflict('JOURNAL_NOT_AVAILABLE', '仅已生成日记可申请公开');
    if (!String(latest.content ?? '').trim()) throw AppError.validation('空日记不能申请公开发布');
    const contentHash = journalContentHash(latest);
    const targetId = String(latest.id);
    const targetVersion = Number(latest.version);
    const existing = await client.query(
      `SELECT id, status, journal_version, content_hash FROM growth_day_journal_publish_approvals
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND journal_id=$4 AND journal_version=$5
         AND status IN ('pending','approved') ORDER BY created_at DESC LIMIT 1`,
      [tenantId, agentId, userId, targetId, targetVersion],
    );
    if (existing.rows[0] && String(existing.rows[0].content_hash ?? contentHash) === contentHash) {
      return {
        id: String(existing.rows[0].id), journalId: targetId, journalVersion: targetVersion,
        contentHash, status: String(existing.rows[0].status), duplicate: true,
      };
    }
    const id = newId();
    await client.query(`UPDATE growth_day_journal_publish_approvals SET status='revoked', decided_at=now(), updated_at=now()
      WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND journal_id=$4 AND status='pending'`, [tenantId, agentId, userId, targetId]);
    const ins = await client.query(
      `INSERT INTO growth_day_journal_publish_approvals(
         id, tenant_id, agent_id, user_id, journal_id, journal_version, content_hash, status, requested_by_actor, reason, expires_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',$8,$9,now() + interval '7 days')
       RETURNING id, status, journal_version, content_hash, created_at, expires_at`,
      [id, tenantId, agentId, userId, targetId, targetVersion, contentHash, input.requestedByActor ?? 'agent', input.reason ?? null],
    );
    await writeAudit(client, {
      tenantId, actorType: 'agent_runtime', actorId: 'journal.publish', action: 'growth.journal.publish.request',
      targetType: 'growth_day_journal', targetId, outcome: 'success', correlationId: input.correlationId ?? null,
      metadata: { approvalId: id, journalVersion: targetVersion, contentHash },
    });
    return {
      id: String(ins.rows[0]!.id), journalId: targetId, journalVersion: Number(ins.rows[0]!.journal_version),
      contentHash: String(ins.rows[0]!.content_hash), status: String(ins.rows[0]!.status),
      expiresAt: new Date(String(ins.rows[0]!.expires_at)).toISOString(),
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
    `SELECT id, journal_id, journal_version, content_hash, status, requested_by_actor, reason, approver_user_id,
            decided_at, expires_at, created_at, updated_at
     FROM growth_day_journal_publish_approvals
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 ${extra}
     ORDER BY created_at DESC LIMIT 100`,
    params,
  );
  return { items: rows.map((r) => ({
    id: String(r.id), journalId: String(r.journal_id), journalVersion: Number(r.journal_version),
    contentHash: r.content_hash ? String(r.content_hash) : null,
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
  input: { decision: 'approve' | 'reject' | 'revoke'; reason?: string; correlationId?: string | null; expectedJournalVersion?: number; expectedContentHash?: string },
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
    const approvalJournalId = String(row.journal_id);
    const approvalJournalVersion = Number(row.journal_version);
    const journal = await loadOwnedJournal(client, tenantId, agentId, userId, approvalJournalId);
    if (input.decision === 'approve') {
      if (String(row.status) !== 'pending') throw AppError.conflict('APPROVAL_NOT_PENDING', '仅待审批请求可批准');
      // 原子校验同一 local_date 最新版本（锁最新行）+ 预期版本 + 审批绑定版本/日记 ID + 内容摘要。
      const latest = await loadLatestJournalForDate(client, tenantId, agentId, userId, journal.local_date as string | Date);
      if (!latest) throw AppError.conflict('JOURNAL_NOT_AVAILABLE', '日记不存在或已删除');
      const actualVersion = Number(latest.version);
      const conflictBase = {
        expectedJournalVersion: input.expectedJournalVersion ?? null,
        actualJournalVersion: actualVersion,
        latestJournalId: String(latest.id),
        approvalJournalId,
        approvalJournalVersion,
        approvalContentHash: row.content_hash ? String(row.content_hash) : journalContentHash(journal),
        actualContentHash: journalContentHash(latest),
      };
      if ((input.expectedJournalVersion !== undefined && input.expectedJournalVersion !== actualVersion) ||
          String(latest.id) !== approvalJournalId || approvalJournalVersion !== actualVersion) {
        throw AppError.conflict('JOURNAL_VERSION_CHANGED', '日记版本已变化，原审批已失效，请基于最新版本重新申请', conflictBase);
      }
      const approvalHash = row.content_hash ? String(row.content_hash) : journalContentHash(journal);
      const latestHash = journalContentHash(latest);
      if (approvalHash !== latestHash || (input.expectedContentHash !== undefined && input.expectedContentHash !== approvalHash)) {
        throw AppError.conflict('JOURNAL_CONTENT_CHANGED', '日记内容或审批绑定内容已变化，原审批不再匹配，请重新申请', conflictBase);
      }
      if (String(latest.state) !== 'generated' || !String(latest.content ?? '').trim()) {
        throw AppError.conflict('JOURNAL_NOT_AVAILABLE', '日记不可公开');
      }
      if (row.expires_at && new Date(String(row.expires_at)).getTime() <= Date.now()) {
        throw AppError.conflict('APPROVAL_EXPIRED', '审批请求已过期');
      }
      const updApproval = await client.query(
        `UPDATE growth_day_journal_publish_approvals SET status='approved', approver_user_id=$2, decided_at=now(),
           reason=COALESCE($3, reason), updated_at=now()
         WHERE id=$1 AND status='pending' AND journal_version=$4 AND journal_id=$5 RETURNING id`,
        [approvalId, userId, input.reason ?? null, approvalJournalVersion, approvalJournalId],
      );
      if (!updApproval.rows[0]) throw AppError.conflict('APPROVAL_NOT_PENDING', '审批状态已变化，请刷新后重试');
      const updJournal = await client.query(
        `UPDATE growth_day_journals SET visibility='public', published_at=now(), publish_approval_id=$2, updated_at=now()
         WHERE id=$1 AND tenant_id=$3 AND version=$4 RETURNING id`,
        [approvalJournalId, approvalId, tenantId, approvalJournalVersion],
      );
      if (!updJournal.rows[0]) {
        throw AppError.conflict('JOURNAL_VERSION_CHANGED', '日记版本在审批提交时发生变化，请重新申请', conflictBase);
      }
    } else if (input.decision === 'reject') {
      if (String(row.status) !== 'pending') throw AppError.conflict('APPROVAL_NOT_PENDING', '仅待审批请求可拒绝');
      await client.query(
        `UPDATE growth_day_journal_publish_approvals SET status='rejected', approver_user_id=$2, decided_at=now(),
           reason=COALESCE($3, reason), updated_at=now() WHERE id=$1 AND status='pending'`,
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
         WHERE id=$1 AND tenant_id=$2 AND version=$3`,
        [approvalJournalId, tenantId, approvalJournalVersion],
      );
    }
    await writeAudit(client, {
      tenantId, actorType: 'user', actorId: userId, action: `growth.journal.publish.${input.decision}`,
      targetType: 'growth_day_journal', targetId: approvalJournalId, outcome: 'success',
      correlationId: input.correlationId ?? null,
      metadata: {
        approvalId, journalVersion: approvalJournalVersion, expectedJournalVersion: input.expectedJournalVersion ?? null,
        reason: input.reason ?? null,
      },
    });
    return {
      id: approvalId, journalId: approvalJournalId,
      status: input.decision === 'approve' ? 'approved' : input.decision === 'reject' ? 'rejected' : 'revoked',
      journalVersion: approvalJournalVersion,
    };
  });
}

// ---------------- 共同经历与成长瞬间（真实引用、去重、语义筛选、允许为空） ----------------

interface DeriveCandidate {
  title: string;
  summary: string;
  occurredAt: string;
  eventRefs: unknown[];
  evidenceRefs: unknown[];
  sourceKind?: string;
  sourceRef?: string;
  /** 模型精炼前的语义分数，避免模型改写标题后把真实候选误判为低分。 */
  baseScore?: number;
}

interface DerivedMomentCandidate extends DeriveCandidate {
  sourceType: 'derived';
  sourceRef: string;
  sourceKind: string;
}

function refKey(ref: unknown): string {
  if (typeof ref === 'string') return ref;
  if (ref && typeof ref === 'object') {
    const r = ref as Record<string, unknown>;
    if (typeof r.type === 'string' && typeof r.id === 'string') return `${r.type}:${r.id}`;
    try { return JSON.stringify(ref); } catch { return String(ref); }
  }
  return String(ref);
}

function uniqueRefs(refs: unknown[]): unknown[] {
  const seen = new Set<string>();
  const out: unknown[] = [];
  for (const r of refs) {
    const k = refKey(r);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(r);
  }
  return out;
}

function normalizeTitle(title: string): string {
  return title.toLowerCase().replace(/[\s，。,.!！?？:：;；、"'“”‘’（）()【】\[\]「」:—-]+/g, '');
}

function titleSimilarity(a: string, b: string): number {
  const x = normalizeTitle(a), y = normalizeTitle(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.length >= 4 && y.length >= 4 && (x.includes(y) || y.includes(x))) return 0.85;
  const grams = (s: string) => { const set = new Set<string>(); for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2)); return set; };
  const gx = grams(x), gy = grams(y);
  if (gx.size === 0 || gy.size === 0) return 0;
  let inter = 0;
  for (const g of gx) if (gy.has(g)) inter += 1;
  return inter / (gx.size + gy.size - inter);
}

function isLowSignalChat(text: string): boolean {
  const t = text.replace(/[，。,.!！?？~～…\s"'“”‘’]/g, '').toLowerCase();
  if (!t) return true;
  if (/^(嗯+|哦+|喔+|好的?|好呀|好滴|哈哈+|呵呵+|hhhh?|ok|okay|收到|谢谢|感谢|你好|您好|在吗|早安|午安|晚安|拜拜|再见)+$/.test(t)) return true;
  return t.length < 4;
}

function isExcludedLifeRecordText(text: string): boolean {
  if (isTechnicalText(text)) return true;
  return /(?:任务失败|执行失败|失败任务|报错|异常退出|exception|error|failed|失败|超时|timeout|状态切换|已取消|已暂停|已恢复|technicalOnly)/i.test(text);
}

function asFailuredProgress(progress: unknown): boolean {
  const p = asRecord(progress);
  if (p.failed === true || p.success === false || typeof p.error === 'string' || typeof p.errorCode === 'string') return true;
  return false;
}

function safeParseModelJson(text: string): unknown {
  let t = text.trim();
  const fence = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(t);
  if (fence) t = fence[1]!.trim();
  try { return JSON.parse(t); } catch { return null; }
}

async function refineLifeCandidatesWithModel(
  tenantId: string,
  agentId: string,
  userId: string,
  kind: 'growth' | 'shared',
  candidates: DeriveCandidate[],
  timeZone: string,
  correlationId?: string | null,
): Promise<{ items: DeriveCandidate[]; modelUsed: boolean; degradedReason: string | null }> {
  if (candidates.length === 0) return { items: [], modelUsed: false, degradedReason: null };
  const kindLabel = kind === 'growth' ? '成长瞬间' : '共同经历';
  const system = `你是${kindLabel}提炼器。只依据候选列表提炼有长期或情感价值的${kindLabel}，可以调整标题与摘要，也可以跳过日常寒暄、玩笑、临时情绪、失败任务、技术日志与状态变化。不得新增候选没有支持的经历、人物、感受或判断；不得改变候选 id。只输出严格 JSON：{"items":[{"id":"c-1","title":"...","summary":"..."}],"skipped":[{"id":"c-2","reason":"..."}]}。`;
  const payload = {
    timeZone,
    items: candidates.map((c, i) => ({
      id: `c-${i + 1}`,
      title: c.title,
      summary: c.summary,
      occurredAt: c.occurredAt,
      sourceKind: c.sourceKind ?? null,
    })),
  };
  try {
    const res = await completeChat(
      tenantId,
      {
        agentId, userId, correlationId: correlationId ?? undefined,
        taskType: 'summarization', source: `life.${kind}.refine`, priorityClass: 'background',
        cognitiveTier: 'L1', taskPurpose: `life_${kind}_refine`,
      },
      {
        messages: [{ role: 'system', content: system }, { role: 'user', content: JSON.stringify(payload) }],
        taskType: 'summarization', timeoutMs: 30_000, maxOutputTokens: 1200,
      },
    );
    const parsed = safeParseModelJson(res.text);
    // F031：模型失败或返回非法/越界 JSON 时，严禁把未提炼的原始噪声候选直接落入正式记录；返回空数组并记录降级原因。
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { items: [], modelUsed: false, degradedReason: 'MODEL_OUTPUT_INVALID' };
    }
    const obj = parsed as Record<string, unknown>;
    const rawItems = Array.isArray(obj.items) ? obj.items : [];
    const rawSkipped = Array.isArray(obj.skipped) ? obj.skipped : [];
    const idMap = new Map<string, number>();
    candidates.forEach((_, i) => idMap.set(`c-${i + 1}`, i));
    const seenIds = new Set<string>();
    for (const entry of [...rawItems, ...rawSkipped]) {
      if (!entry || typeof entry !== 'object') continue;
      const id = String((entry as Record<string, unknown>).id ?? '');
      if (id && !idMap.has(id)) return { items: [], modelUsed: false, degradedReason: 'MODEL_OUTPUT_UNKNOWN_ID' };
    }
    const refined: DeriveCandidate[] = [];
    for (const entry of rawItems) {
      if (!entry || typeof entry !== 'object') continue;
      const r = entry as Record<string, unknown>;
      const id = String(r.id ?? '');
      if (!idMap.has(id) || seenIds.has(id)) continue;
      seenIds.add(id);
      const base = candidates[idMap.get(id)!]!;
      const title = typeof r.title === 'string' ? r.title.trim().slice(0, 200) : '';
      const summary = typeof r.summary === 'string' ? r.summary.trim().slice(0, 1000) : '';
      if (!title || !summary) continue;
      if (isTechnicalText(title) || isTechnicalText(summary) || isExcludedLifeRecordText(summary)) continue;
      refined.push({ ...base, title, summary, baseScore: semanticScoreFor(base) });
    }
    return { items: refined, modelUsed: true, degradedReason: null };
  } catch (err) {
    return {
      items: [],
      modelUsed: false,
      degradedReason: (err as { code?: string } | null)?.code ?? 'MODEL_UNAVAILABLE',
    };
  }
}

async function collectSharedCandidates(tenantId: string, agentId: string, userId: string, sinceDays: number, timeZone: string, now?: Date): Promise<DeriveCandidate[]> {
  const since = new Date((now ?? new Date()).getTime() - sinceDays * 24 * 3600 * 1000);
  const out: DeriveCandidate[] = [];
  // 1) 有真实交流内容的对话（按日聚合，排除工具/技术/命令、动作提案、寒暄与低信号往返）。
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
  // F030：按 (day, conversation_id) 严格匹配真实的“用户发问 -> 助手顺序回复”往返，避免拼凑无关会话的消息。
  const byConvDay = new Map<string, { pairs: Array<{ user: string; assistant: string }>; pendingUser: string | null; refs: unknown[]; occurredAt: string }>();
  for (const r of msgs.rows) {
    const meta = asRecord(r.meta);
    if (meta.skipDiary === true || meta.skipMemoryExtract === true) continue;
    let text = String(r.content ?? '');
    if (String(r.role) === 'assistant') { try { text = normalizeAssistantOutput(text).content; } catch { /* */ } }
    text = text.replace(/```action-proposal[\s\S]*?```/gi, ' ').replace(/<action_proposal>[\s\S]*?<\/action_proposal>/gi, ' ').replace(/\s+/g, ' ').trim();
    if (text.length < 8 || isTechnicalText(text) || isExcludedLifeRecordText(text) || isLowSignalChat(text)) continue;
    const day = ymdInTz(new Date(String(r.created_at)), timeZone);
    const key = `${day}:${String(r.conversation_id)}`;
    const entry = byConvDay.get(key) ?? { pairs: [], pendingUser: null, refs: [], occurredAt: new Date(String(r.created_at)).toISOString() };
    if (String(r.role) === 'user') {
      entry.pendingUser = text.slice(0, 180);
      entry.refs.push({ type: 'message', id: String(r.id) }, { type: 'conversation', id: String(r.conversation_id) });
    } else if (entry.pendingUser) {
      entry.pairs.push({ user: entry.pendingUser, assistant: text.slice(0, 180) });
      entry.pendingUser = null;
      entry.refs.push({ type: 'message', id: String(r.id) }, { type: 'conversation', id: String(r.conversation_id) });
      entry.occurredAt = new Date(String(r.created_at)).toISOString();
    }
    byConvDay.set(key, entry);
  }
  for (const [, entry] of byConvDay) {
    if (entry.pairs.length < 1) continue;
    const bestPair = entry.pairs.find((p) => p.user.length >= 10 && p.assistant.length >= 10) ?? entry.pairs[0]!;
    out.push({
      title: `和你的对话：${bestPair.user.slice(0, 26)}${bestPair.user.length > 26 ? '…' : ''}`,
      summary: `我们聊了「${bestPair.user.slice(0, 60)}」，我说「${bestPair.assistant.slice(0, 70)}」。`,
      occurredAt: entry.occurredAt,
      eventRefs: uniqueRefs(entry.refs).slice(0, 16),
      evidenceRefs: uniqueRefs(entry.refs).slice(0, 16),
      sourceKind: 'conversation',
    });
  }
  // F029：已完成的活动/目标仅在存在真实共同参与证据时才作为“共同经历”（solo 自主 B站看视频等不得被写成“一起完成/我们”）。
  const acts = await query(
    `SELECT id, kind, title, completed_at, updated_at, evidence_refs, progress, plugin_instance_id FROM growth_activities
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND state='completed'
       AND COALESCE(completed_at, updated_at) >= $4 ORDER BY updated_at DESC LIMIT 50`,
    [tenantId, agentId, userId, since],
  );
  for (const r of acts.rows) {
    const title = String(r.title ?? '').trim();
    if (!title || isExcludedLifeRecordText(title) || asFailuredProgress(r.progress)) continue;
    const progress = asRecord(r.progress);
    const evArr = Array.isArray(r.evidence_refs) ? r.evidence_refs : [];
    const hasUserConvEvidence = evArr.some((ref) => {
      if (typeof ref === 'string') return ref.startsWith('message:') || ref.startsWith('conversation:') || ref.startsWith('media:');
      if (ref && typeof ref === 'object') {
        const t = String((ref as Record<string, unknown>).type ?? '');
        return t === 'message' || t === 'conversation' || t === 'media';
      }
      return false;
    });
    const explicitlyJoint = progress.jointParticipation === true || progress.ownerInvolved === true || progress.sharedWithOwner === true;
    const isSoloAutonomousPlugin = Boolean(r.plugin_instance_id) && String(r.kind) === 'video_watch' && !explicitlyJoint;
    if (isSoloAutonomousPlugin || (!explicitlyJoint && !hasUserConvEvidence)) continue;
    const ev = evArr.length > 0 ? evArr : [{ type: 'growth_activity', id: String(r.id) }];
    out.push({
      title: `一起完成：${title}`,
      summary: `我们认真完成了「${title}」。`,
      occurredAt: new Date(String(r.completed_at ?? r.updated_at)).toISOString(),
      eventRefs: [{ type: 'growth_activity', id: String(r.id) }],
      evidenceRefs: uniqueRefs(ev as unknown[]),
      sourceKind: 'activity',
    });
  }
  const goals = await query(
    `SELECT id, title, updated_at, evidence_refs, owner_type FROM goals
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND deleted_at IS NULL
       AND state='completed' AND updated_at >= $4 ORDER BY updated_at DESC LIMIT 30`,
    [tenantId, agentId, userId, since],
  );
  for (const r of goals.rows) {
    const title = String(r.title ?? '').trim();
    if (!title || isExcludedLifeRecordText(title)) continue;
    // F029：仅共同目标（joint）或带有真实对话/互动证据的目标可记为“一起实现”，纯主体个人目标归成长瞬间。
    const evArr = Array.isArray(r.evidence_refs) ? r.evidence_refs : [];
    const isJointGoal = String(r.owner_type ?? '') === 'joint' || evArr.some((x) => typeof x === 'string' && (x.startsWith('message:') || x.startsWith('conversation:')));
    if (!isJointGoal) continue;
    out.push({
      title: `一起实现：${title}`,
      summary: `我们一起把「${title}」这件惦记的事做成了。`,
      occurredAt: new Date(String(r.updated_at)).toISOString(),
      eventRefs: [{ type: 'goal', id: String(r.id) }],
      evidenceRefs: [{ type: 'goal', id: String(r.id) }],
      sourceKind: 'goal',
    });
  }
  return out;
}

function semanticScoreFor(c: DeriveCandidate): number {
  let score = c.sourceKind === 'conversation' ? 0.25 : 0.5;
  if (c.title.length >= 8) score += 0.15;
  if (c.summary.length >= 20) score += 0.1;
  if (c.eventRefs.length >= 2) score += 0.1;
  if (/对话|完成|实现|一起/.test(c.title)) score += 0.1;
  const computed = Math.min(1, Number(score.toFixed(4)));
  return c.baseScore !== undefined ? Math.max(computed, c.baseScore) : computed;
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
  const derivation = r.derivation && typeof r.derivation === 'object' && !Array.isArray(r.derivation) ? r.derivation as Record<string, unknown> : {};
  return {
    id: String(r.id), title: String(r.title), summary: String(r.summary ?? ''),
    occurredAt: new Date(String(r.occurred_at)).toISOString(),
    eventRefs: r.event_refs ?? [], evidenceRefs: r.evidence_refs ?? [],
    participants: r.participants ?? [],
    sourceType: String(r.source_type), sourceRef: r.source_ref ? String(r.source_ref) : null,
    dedupeKey: String(r.dedupe_key), status: String(r.status), visibility: String(r.visibility),
    createdAt: new Date(String(r.created_at)).toISOString(), updatedAt: new Date(String(r.updated_at)).toISOString(),
    mergedFrom: Array.isArray(r.merged_from) ? r.merged_from : [],
    derivation,
    uncertainty: typeof derivation.uncertainty === 'string' ? derivation.uncertainty : 'observed',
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
  opts: { sinceDays?: number; timeZone?: string; minScore?: number; useModel?: boolean; now?: Date; correlationId?: string | null } = {},
) {
  const sinceDays = Math.max(1, Math.min(90, opts.sinceDays ?? 14));
  const tz = opts.timeZone ?? 'Asia/Shanghai';
  const minScore = opts.minScore ?? 0.6;
  const rawCandidates = await collectSharedCandidates(tenantId, agentId, userId, sinceDays, tz, opts.now);
  const refined = opts.useModel === true
    ? await refineLifeCandidatesWithModel(tenantId, agentId, userId, 'shared', rawCandidates, tz, opts.correlationId)
    : { items: rawCandidates, modelUsed: false, degradedReason: null };
  const candidates = refined.items;
  const created: string[] = [];
  const mergedIds: string[] = [];
  const skipped: Array<{ title: string; reason: string }> = [];
  for (const c of candidates) {
    const score = semanticScoreFor(c);
    if (score < minScore) { skipped.push({ title: c.title, reason: 'below_semantic_threshold' }); continue; }
    if (isTechnicalText(c.title) || isTechnicalText(c.summary) || isExcludedLifeRecordText(c.title) || isExcludedLifeRecordText(c.summary)) { skipped.push({ title: c.title, reason: 'technical_content' }); continue; }
    if (c.eventRefs.length === 0) { skipped.push({ title: c.title, reason: 'no_source_refs' }); continue; }
    const day = ymdInTz(new Date(c.occurredAt), tz);
    const refHash = uniqueRefs(c.eventRefs).map(refKey).sort().slice(0, 4).join(',');
    const dedupeKey = sha256(`derived:${day}:${refHash || normalizeTitle(c.title)}`);
    const res = await withTransaction(async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`shared:${tenantId}:${agentId}:${userId}:${day}`]);
      const existingRes = await client.query(
        `SELECT * FROM shared_experiences
         WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND occurred_at >= $4::timestamptz - interval '2 days'
         ORDER BY occurred_at DESC LIMIT 100`,
        [tenantId, agentId, userId, new Date(c.occurredAt)],
      );
      const existing = existingRes.rows as Array<Record<string, unknown>>;
      const exact = existing.find((r) => String(r.dedupe_key) === dedupeKey);
      const candidateRefs = new Set(uniqueRefs(c.eventRefs).map(refKey));
      const newRefs = uniqueRefs(c.eventRefs);
      let match = exact ?? null;
      if (!match) {
        let best: { row: Record<string, unknown>; score: number } | null = null;
        for (const r of existing) {
          const rDay = ymdInTz(new Date(String(r.occurred_at)), tz);
          const sameDay = rDay === day;
          const refs = Array.isArray(r.event_refs) ? (r.event_refs as unknown[]) : [];
          const overlap = refs.some((x) => candidateRefs.has(refKey(x)));
          const sim = titleSimilarity(String(r.title ?? ''), c.title);
          if ((sameDay && (overlap || sim >= 0.65)) || sim >= 0.8) {
            const s = overlap ? 1 : sim;
            if (!best || s > best.score) best = { row: r, score: s };
          }
        }
        match = best?.row ?? null;
      }
      if (match) {
        const st = String(match.status);
        if (st !== 'active') return { created: null, merged: null, reason: `existing_${st}` };
        if (String(match.source_type) !== 'derived') return { created: null, merged: null, reason: 'existing_manual_overlap' };
        const oldEvents = Array.isArray(match.event_refs) ? (match.event_refs as unknown[]) : [];
        const oldEvidence = Array.isArray(match.evidence_refs) ? (match.evidence_refs as unknown[]) : [];
        const oldEventKeys = new Set(oldEvents.map(refKey));
        const oldEvidenceKeys = new Set(oldEvidence.map(refKey));
        const addedEvents = newRefs.filter((r) => !oldEventKeys.has(refKey(r)));
        const addedEvidence = uniqueRefs(c.evidenceRefs).filter((r) => !oldEvidenceKeys.has(refKey(r)));
        const changedText = refined.modelUsed && (String(match.title) !== c.title || String(match.summary ?? '') !== c.summary);
        if (addedEvents.length === 0 && addedEvidence.length === 0 && !changedText) return { created: null, merged: null, reason: 'existing_active_unchanged' };
        const history = Array.isArray(match.merged_from) ? (match.merged_from as unknown[]).slice(-20) : [];
        history.push({
          mergedAt: new Date().toISOString(),
          eventRefs: addedEvents,
          evidenceRefs: addedEvidence,
          title: c.title,
          summary: c.summary,
          modelUsed: refined.modelUsed,
        });
        const oldDerivation = asRecord(match.derivation);
        const merged = await client.query(
          `UPDATE shared_experiences
           SET title=$2, summary=$3, event_refs=$4::jsonb, evidence_refs=$5::jsonb, merged_from=$6::jsonb,
               derivation=$7::jsonb, source_ref=$8, updated_at=now()
           WHERE id=$1 RETURNING *`,
          [String(match.id), c.title, c.summary, JSON.stringify(uniqueRefs([...oldEvents, ...newRefs])),
            JSON.stringify(uniqueRefs([...oldEvidence, ...c.evidenceRefs])), JSON.stringify(history),
            JSON.stringify({ ...oldDerivation, modelUsed: oldDerivation.modelUsed === true || refined.modelUsed, lastRefinedAt: new Date().toISOString(), uncertainty: oldDerivation.uncertainty ?? (c.sourceKind === 'conversation' ? 'medium' : 'low'), semanticScore: score }),
            `semantic:${score.toFixed(2)}`],
        );
        await writeAudit(client, {
          tenantId, actorType: 'agent_runtime', actorId: 'shared_experience.derive', action: 'shared_experience.merge',
          targetType: 'shared_experience', targetId: String(match.id), outcome: 'success', correlationId: opts.correlationId ?? null,
          metadata: { title: c.title, addedEventRefs: addedEvents.length, addedEvidenceRefs: addedEvidence.length, modelUsed: refined.modelUsed },
        });
        return { created: null, merged: mapSharedRow(merged.rows[0]!), reason: null };
      }
      const id = newId();
      await client.query(
        `INSERT INTO shared_experiences(
           id, tenant_id, agent_id, user_id, title, summary, occurred_at, event_refs, evidence_refs,
           participants, source_type, source_ref, dedupe_key, status, visibility, merged_from, derivation
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,'derived',$11,$12,'active','private','[]'::jsonb,$13::jsonb)`,
        [id, tenantId, agentId, userId, c.title, c.summary, new Date(c.occurredAt),
          JSON.stringify(c.eventRefs), JSON.stringify(c.evidenceRefs),
          JSON.stringify([{ type: 'user', id: userId }, { type: 'agent', id: agentId }]), `semantic:${score.toFixed(2)}`, dedupeKey,
          JSON.stringify({ modelUsed: refined.modelUsed, modelDegradedReason: refined.degradedReason, semanticScore: score, uncertainty: c.sourceKind === 'conversation' ? 'medium' : 'low', sourceKind: c.sourceKind ?? null, visibilitySource: 'private', refinedAt: new Date().toISOString() })],
      );
      await writeAudit(client, {
        tenantId, actorType: 'agent_runtime', actorId: 'shared_experience.derive', action: 'shared_experience.derive',
        targetType: 'shared_experience', targetId: id, outcome: 'success', correlationId: opts.correlationId ?? null,
        metadata: { title: c.title, semanticScore: score, refCount: c.eventRefs.length, modelUsed: refined.modelUsed },
      });
      return { created: id, merged: null, reason: null };
    });
    if (res.created) created.push(res.created);
    else if (res.merged) mergedIds.push(String(res.merged.id));
    else if (res.reason) skipped.push({ title: c.title, reason: res.reason });
  }
  const touched = [...created, ...mergedIds];
  return {
    scanned: candidates.length, createdIds: created, createdCount: created.length,
    mergedIds, mergedCount: mergedIds.length,
    modelUsed: refined.modelUsed, modelDegradedReason: refined.degradedReason,
    skipped,
    items: touched.length ? (await listSharedExperiences(tenantId, agentId, userId, 100)).items.filter((i) => touched.includes(i.id)) : [],
  };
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
  opts: { sinceDays?: number; timeZone?: string; minScore?: number; useModel?: boolean; now?: Date; correlationId?: string | null } = {},
) {
  const since = new Date((opts.now ?? new Date()).getTime() - Math.max(1, Math.min(90, opts.sinceDays ?? 30)) * 24 * 3600 * 1000);
  const tz = opts.timeZone ?? 'Asia/Shanghai';
  const rawCandidates: DerivedMomentCandidate[] = [];
  const acts = await query(
    `SELECT id, title, completed_at, updated_at, evidence_refs, progress FROM growth_activities
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND state='completed'
       AND COALESCE(completed_at, updated_at) >= $4 ORDER BY updated_at DESC LIMIT 60`,
    [tenantId, agentId, userId, since],
  );
  for (const r of acts.rows) {
    const title = String(r.title ?? '').trim();
    if (!title || isExcludedLifeRecordText(title) || asFailuredProgress(r.progress)) continue;
    const ev = Array.isArray(r.evidence_refs) && r.evidence_refs.length > 0 ? (r.evidence_refs as unknown[]) : [{ type: 'growth_activity', id: String(r.id) }];
    rawCandidates.push({
      title: `完成「${title}」`, summary: `认真做完了一件有意义的事：${title}`,
      occurredAt: new Date(String(r.completed_at ?? r.updated_at)).toISOString(),
      eventRefs: [{ type: 'growth_activity', id: String(r.id) }], evidenceRefs: uniqueRefs(ev),
      sourceType: 'derived', sourceRef: `growth_activity:${r.id}`, sourceKind: 'activity',
    });
  }
  const goals = await query(
    `SELECT id, title, updated_at FROM goals WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
       AND deleted_at IS NULL AND state='completed' AND updated_at >= $4 ORDER BY updated_at DESC LIMIT 40`,
    [tenantId, agentId, userId, since],
  );
  for (const r of goals.rows) {
    const title = String(r.title ?? '').trim();
    if (!title || isExcludedLifeRecordText(title)) continue;
    rawCandidates.push({
      title: `目标达成：${title}`, summary: `把「${title}」这件惦记的事完成了。`,
      occurredAt: new Date(String(r.updated_at)).toISOString(),
      eventRefs: [{ type: 'goal', id: String(r.id) }], evidenceRefs: [{ type: 'goal', id: String(r.id) }],
      sourceType: 'derived', sourceRef: `goal:${r.id}`, sourceKind: 'goal',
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
    if (!text || isExcludedLifeRecordText(text)) continue;
    const ev = Array.isArray(r.evidence_refs) && r.evidence_refs.length > 0 ? (r.evidence_refs as unknown[]) : [{ type: 'knowledge', id: String(r.id) }];
    rawCandidates.push({
      title: `弄懂了一点新东西`, summary: text,
      occurredAt: new Date(String(r.created_at)).toISOString(),
      eventRefs: [{ type: 'knowledge', id: String(r.id) }], evidenceRefs: uniqueRefs(ev),
      sourceType: 'derived', sourceRef: `knowledge:${r.id}`, sourceKind: 'knowledge',
    });
  }
  const refined = opts.useModel === true
    ? await refineLifeCandidatesWithModel(tenantId, agentId, userId, 'growth', rawCandidates, tz, opts.correlationId)
    : { items: rawCandidates as DeriveCandidate[], modelUsed: false, degradedReason: null };
  const candidates = refined.items.map((c, i) => ({
    ...c,
    sourceType: 'derived' as const,
    sourceRef: (c as DerivedMomentCandidate).sourceRef ?? rawCandidates[i]?.sourceRef ?? `derived:${i}`,
    sourceKind: c.sourceKind ?? (c as DerivedMomentCandidate).sourceKind ?? 'derived',
  }));
  const minScore = opts.minScore ?? 0.6;
  const created: string[] = [];
  const mergedIds: string[] = [];
  const skipped: Array<{ title: string; reason: string }> = [];
  for (const c of candidates) {
    const score = semanticScoreFor(c);
    if (score < minScore) { skipped.push({ title: c.title, reason: 'below_semantic_threshold' }); continue; }
    if (isExcludedLifeRecordText(c.title) || isExcludedLifeRecordText(c.summary)) { skipped.push({ title: c.title, reason: 'excluded_content' }); continue; }
    const day = ymdInTz(new Date(c.occurredAt), tz);
    const dedupeKey = sha256(`${c.sourceRef}`);
    const res = await withTransaction(async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`moment:${tenantId}:${agentId}:${userId}:${day}`]);
      const existingRes = await client.query(
        `SELECT * FROM growth_moments
         WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND occurred_at >= $4::timestamptz - interval '2 days'
         ORDER BY occurred_at DESC LIMIT 100`,
        [tenantId, agentId, userId, new Date(c.occurredAt)],
      );
      const existing = existingRes.rows as Array<Record<string, unknown>>;
      const exact = existing.find((r) => String(r.dedupe_key) === dedupeKey);
      let match = exact ?? null;
      if (!match) {
        let best: { row: Record<string, unknown>; score: number } | null = null;
        for (const r of existing) {
          const rDay = ymdInTz(new Date(String(r.occurred_at)), tz);
          const sim = titleSimilarity(String(r.title ?? ''), c.title);
          const refs = Array.isArray(r.event_refs) ? (r.event_refs as unknown[]) : [];
          const candRefs = new Set(c.eventRefs.map(refKey));
          const overlap = refs.some((x) => candRefs.has(refKey(x)));
          if ((rDay === day && (overlap || sim >= 0.65)) || sim >= 0.8) {
            const sc = overlap ? 1 : sim;
            if (!best || sc > best.score) best = { row: r, score: sc };
          }
        }
        match = best?.row ?? null;
      }
      if (match) {
        const st = String(match.status);
        if (st !== 'active') return { id: null, merged: null, reason: `existing_${st}` };
        if (String(match.source_type) !== 'derived') return { id: null, merged: null, reason: 'existing_manual_overlap' };
        const oldEvents = Array.isArray(match.event_refs) ? (match.event_refs as unknown[]) : [];
        const oldEvidence = Array.isArray(match.evidence_refs) ? (match.evidence_refs as unknown[]) : [];
        const oldEvKeys = new Set(oldEvents.map(refKey));
        const oldEvidenceKeys = new Set(oldEvidence.map(refKey));
        const addedEvents = c.eventRefs.filter((r) => !oldEvKeys.has(refKey(r)));
        const addedEvidence = c.evidenceRefs.filter((r) => !oldEvidenceKeys.has(refKey(r)));
        const changedText = refined.modelUsed && (String(match.summary ?? '') !== c.summary);
        if (addedEvents.length === 0 && addedEvidence.length === 0 && !changedText) return { id: null, merged: null, reason: 'existing_active_unchanged' };
        const history = Array.isArray(match.merged_from) ? (match.merged_from as unknown[]).slice(-20) : [];
        history.push({ mergedAt: new Date().toISOString(), eventRefs: addedEvents, evidenceRefs: addedEvidence, summary: c.summary, modelUsed: refined.modelUsed });
        const oldDer = asRecord(match.derivation);
        const merged = await client.query(
          `UPDATE growth_moments
           SET summary=$2, event_refs=$3::jsonb, evidence_refs=$4::jsonb, merged_from=$5::jsonb,
               derivation=$6::jsonb, semantic_score=GREATEST(semantic_score, $7), updated_at=now()
           WHERE id=$1 RETURNING *`,
          [String(match.id), c.summary, JSON.stringify(uniqueRefs([...oldEvents, ...c.eventRefs])),
            JSON.stringify(uniqueRefs([...oldEvidence, ...c.evidenceRefs])), JSON.stringify(history),
            JSON.stringify({ ...oldDer, modelUsed: oldDer.modelUsed === true || refined.modelUsed, lastRefinedAt: new Date().toISOString(), uncertainty: oldDer.uncertainty ?? (c.sourceKind === 'knowledge' ? 'medium' : 'low') }),
            score],
        );
        await writeAudit(client, {
          tenantId, actorType: 'agent_runtime', actorId: 'growth_moment.derive', action: 'growth.moment.merge',
          targetType: 'growth_moment', targetId: String(match.id), outcome: 'success', correlationId: opts.correlationId ?? null,
          metadata: { sourceRef: c.sourceRef, addedEventRefs: addedEvents.length, modelUsed: refined.modelUsed },
        });
        return { id: null, merged: mapMomentRow(merged.rows[0]!), reason: null };
      }
      const id = newId();
      await client.query(
        `INSERT INTO growth_moments(id, tenant_id, agent_id, user_id, title, summary, occurred_at,
           event_refs, evidence_refs, source_type, source_ref, dedupe_key, semantic_score, status, visibility, merged_from, derivation)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,'derived',$10,$11,$12,'active','private','[]'::jsonb,$13::jsonb)`,
        [id, tenantId, agentId, userId, c.title, c.summary, new Date(c.occurredAt),
          JSON.stringify(c.eventRefs), JSON.stringify(c.evidenceRefs), c.sourceRef, dedupeKey, score.toFixed(4),
          JSON.stringify({ modelUsed: refined.modelUsed, modelDegradedReason: refined.degradedReason, uncertainty: c.sourceKind === 'knowledge' ? 'medium' : 'low', sourceKind: c.sourceKind ?? null, visibilitySource: 'private', refinedAt: new Date().toISOString() })],
      );
      await writeAudit(client, {
        tenantId, actorType: 'agent_runtime', actorId: 'growth_moment.derive', action: 'growth.moment.derive',
        targetType: 'growth_moment', targetId: id, outcome: 'success', correlationId: opts.correlationId ?? null,
        metadata: { sourceRef: c.sourceRef, semanticScore: score, modelUsed: refined.modelUsed },
      });
      return { id, merged: null, reason: null };
    });
    if (res.id) created.push(res.id);
    else if (res.merged) mergedIds.push(String(res.merged.id));
    else if (res.reason) skipped.push({ title: c.title, reason: res.reason });
  }
  return {
    scanned: candidates.length, createdIds: created, createdCount: created.length,
    mergedIds, mergedCount: mergedIds.length,
    modelUsed: refined.modelUsed, modelDegradedReason: refined.degradedReason, skipped,
  };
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
    mergedFrom: Array.isArray(r.merged_from) ? r.merged_from : [],
    derivation: r.derivation && typeof r.derivation === 'object' && !Array.isArray(r.derivation) ? r.derivation as Record<string, unknown> : {},
    uncertainty: r.derivation && typeof r.derivation === 'object' && !Array.isArray(r.derivation) && typeof (r.derivation as Record<string, unknown>).uncertainty === 'string'
      ? String((r.derivation as Record<string, unknown>).uncertainty) : 'observed',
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
/**
 * M15.5.2 FIX-029：错误感知证据污染记忆的排查与定点隔离。
 *
 * 原则：
 *  - 扫描是只读 dry-run，输出受影响 memoryId、原因分类与证据引用；
 *  - 隔离必须显式提供 memoryId 名单 + confirm=true，禁止“清空全部/按前缀批量”；
 *  - 隔离方式为 status='retracted'（保留原文与备份，不物理删除），删除向量缓存并写 finding 审计；
 *  - 不修改其他记忆、不清空历史、不重置关系/人格。
 */
import { createHash } from 'node:crypto';
import { query, withTransaction } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import { writeAudit } from '../lib/audit.js';
import { AppError } from '../lib/errors.js';

export type ContaminationKind = 'failed_voice_action' | 'technical_action' | 'state_transition' | 'other';

export interface ContaminationFinding {
  memoryId: string;
  agentId: string;
  userId: string;
  memoryType: string;
  status: string;
  contentPreview: string;
  kind: ContaminationKind;
  reasons: string[];
  severity: 'high' | 'medium';
  evidenceMessageIds: string[];
  toolEvidenceMessageIds: string[];
  recommendedAction: 'quarantine';
}

const ERROR_CODE_RE = /(?:POLICY_DENIED|CONSENT_REQUIRED|PROVIDER_TIMEOUT|PROVIDER_UNAVAILABLE|CAPABILITY_OUTPUT_INVALID|PLUGIN_[A-Z_]{3,}|TOOL_[A-Z_]{3,}|ACTION_[A-Z_]{3,}|MODEL_[A-Z_]{3,}|HTTP\s*[45]\d\d|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EPERM|ENOENT)/;
const TECHNICAL_PHRASE_RE = /(?:登录未完成|请求失败|调用失败|接口失败|网络失败|风控验证|错误码|执行失败|工具执行失败|无法连接|连接超时|服务不可用|权限不足|参数无效|状态机|迁移失败|构建失败|堆栈|异常退出)/;
const ACTION_MARKER_RE = /(?:```action-proposal|<action_proposal>|"toolName"\s*:|"tool_status"|subject\.tool\.invoke|action_requests?|plugin_call_logs?|unknown_external_outcome)/i;
const STATE_TRANSITION_RE = /(?:pending\s*→\s*inflight|inflight\s*→\s*sent|状态变更为|outbox|deadline_exceeded|heartbeat|healthz)/i;
const VOICE_RE = /(?:voice\.speak|communication\.voice|语音合成|TTS|朗读失败|语音回复失败|音色|sovits|edge-tts)/i;
const SYSTEM_LOG_RE = /(?:^\s*(?:Error|TypeError|ReferenceError|SyntaxError|Traceback|npm ERR!)\b|at\s+\S+\s+\(.+:\d+:\d+\)|ECONN|stack trace)/m;

/** 判断一段文本是否属于技术失败/工具执行/状态机等非个人经历内容（供提取器与隔离扫描共用）。 */
export function isTechnicalContaminationText(text: string): boolean {
  const s = String(text ?? '');
  if (!s.trim()) return false;
  return (
    ERROR_CODE_RE.test(s) ||
    TECHNICAL_PHRASE_RE.test(s) ||
    ACTION_MARKER_RE.test(s) ||
    SYSTEM_LOG_RE.test(s) ||
    (STATE_TRANSITION_RE.test(s) && !/[我你他她].{0,12}(?:喜欢|讨厌|觉得|开心|难过|约定|纪念)/.test(s))
  );
}

function classify(text: string): { kind: ContaminationKind; reasons: string[]; severity: 'high' | 'medium' } | null {
  const reasons: string[] = [];
  let kind: ContaminationKind = 'other';
  let high = false;
  if (ERROR_CODE_RE.test(text)) {
    reasons.push('contains_error_code');
    high = true;
    kind = 'technical_action';
  }
  if (ACTION_MARKER_RE.test(text)) {
    reasons.push('contains_tool_or_action_marker');
    high = true;
    kind = 'technical_action';
  }
  if (SYSTEM_LOG_RE.test(text)) {
    reasons.push('contains_system_log');
    high = true;
    kind = 'technical_action';
  }
  if (TECHNICAL_PHRASE_RE.test(text)) {
    reasons.push('contains_technical_failure_phrase');
    high = true;
    kind = kind === 'other' ? 'technical_action' : kind;
  }
  if (STATE_TRANSITION_RE.test(text) && !/[我你他她].{0,12}(?:喜欢|讨厌|觉得|开心|难过|约定|纪念)/.test(text)) {
    reasons.push('contains_state_machine_or_runtime_log');
    kind = kind === 'other' ? 'state_transition' : kind;
  }
  if (VOICE_RE.test(text) && (high || /(?:失败|错误|不可用|超时|异常|未完成)/.test(text))) {
    reasons.push('failed_voice_action_evidence');
    kind = 'failed_voice_action';
    high = true;
  }
  if (reasons.length === 0) return null;
  return { kind, reasons, severity: high ? 'high' : 'medium' };
}

function preview(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 120 ? `${flat.slice(0, 120)}…` : flat;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 只读 dry-run 扫描：不写任何数据库记录。仅返回候选清单，实际隔离必须调用 quarantineMemoryContamination 并点名 memoryId。
 */
export async function scanMemoryContamination(
  tenantId: string,
  opts: { agentId?: string; userId?: string; limit?: number } = {},
): Promise<{
  generatedAt: string;
  dryRun: true;
  scanned: number;
  affectedCount: number;
  affectedIds: string[];
  byKind: Record<string, number>;
  findings: ContaminationFinding[];
}> {
  const limit = Math.max(1, Math.min(1000, opts.limit ?? 500));
  const params: unknown[] = [tenantId];
  let where = `m.tenant_id=$1 AND m.deleted_at IS NULL AND m.user_id IS NOT NULL AND m.status NOT IN ('retracted','tombstoned')`;
  if (opts.agentId) {
    params.push(opts.agentId);
    where += ` AND m.agent_id=$${params.length}`;
  }
  if (opts.userId) {
    params.push(opts.userId);
    where += ` AND m.user_id=$${params.length}`;
  }
  params.push(limit);
  const rows = await query<{
    id: string;
    agent_id: string;
    user_id: string;
    memory_type: string;
    status: string;
    content: string;
    source_refs: unknown;
    evidence_refs: unknown;
  }>(
    `SELECT m.id, m.agent_id, m.user_id, m.memory_type, m.status, m.content, m.source_refs, m.evidence_refs
     FROM memory_records m
     WHERE ${where}
     ORDER BY m.created_at DESC
     LIMIT $${params.length}`,
    params,
  );
  const refsByMemory = new Map<string, string[]>();
  const allRefs = new Set<string>();
  for (const r of rows.rows) {
    const refs: string[] = [];
    for (const list of [r.source_refs, r.evidence_refs]) {
      if (Array.isArray(list)) {
        for (const item of list) {
          const id = typeof item === 'string' ? item : item && typeof item === 'object' && 'id' in item ? String((item as { id?: unknown }).id ?? '') : '';
          if (UUID_RE.test(id)) refs.push(id);
        }
      }
    }
    const uniq = Array.from(new Set(refs));
    refsByMemory.set(r.id, uniq);
    uniq.forEach((id) => allRefs.add(id));
  }
  const msgInfo = new Map<string, { role: string; technical: boolean }>();
  if (allRefs.size > 0) {
    const msgs = await query<{ id: string; role: string; meta: Record<string, unknown> | null }>(
      `SELECT id, role, meta FROM messages WHERE tenant_id=$1 AND id = ANY($2::uuid[])`,
      [tenantId, Array.from(allRefs)],
    );
    for (const m of msgs.rows) {
      const meta = (m.meta ?? {}) as Record<string, unknown>;
      const technical =
        m.role === 'tool' ||
        meta.technicalOnly === true ||
        meta.skipMemoryExtract === true ||
        meta.skipDiary === true ||
        meta.synthetic === true;
      msgInfo.set(m.id, { role: m.role, technical });
    }
  }
  const findings: ContaminationFinding[] = [];
  for (const r of rows.rows) {
    const refs = refsByMemory.get(r.id) ?? [];
    const techMsgIds = refs.filter((id) => msgInfo.get(id)?.technical);
    const textHit = classify(r.content);
    const reasons = [...(textHit?.reasons ?? [])];
    if (techMsgIds.length > 0) reasons.push('evidence_from_tool_or_technical_message');
    if (reasons.length === 0) continue;
    let kind: ContaminationKind = textHit?.kind ?? 'technical_action';
    if (techMsgIds.length > 0 && !textHit) kind = 'technical_action';
    if (String(r.memory_type) === 'episodic' && VOICE_RE.test(r.content) && /(?:失败|错误|超时|异常|不可用)/.test(r.content)) kind = 'failed_voice_action';
    findings.push({
      memoryId: r.id,
      agentId: r.agent_id,
      userId: r.user_id,
      memoryType: r.memory_type,
      status: r.status,
      contentPreview: preview(r.content),
      kind,
      reasons,
      severity: textHit?.severity === 'high' || techMsgIds.length > 0 ? 'high' : 'medium',
      evidenceMessageIds: refs,
      toolEvidenceMessageIds: techMsgIds,
      recommendedAction: 'quarantine',
    });
  }
  const byKind: Record<string, number> = {};
  for (const f of findings) byKind[f.kind] = (byKind[f.kind] ?? 0) + 1;
  return {
    generatedAt: new Date().toISOString(),
    dryRun: true,
    scanned: rows.rows.length,
    affectedCount: findings.length,
    affectedIds: findings.map((f) => f.memoryId),
    byKind,
    findings,
  };
}

/**
 * 定点隔离：必须 confirm=true 且提供非空 memoryIds（1-100 个），每个 ID 必须命中当前扫描结果；
 * 任何未知/未命中 ID 都会整体拒绝（不静默忽略、不扩大到全部）。
 */
export async function quarantineMemoryContamination(
  tenantId: string,
  actorUserId: string,
  input: { memoryIds: string[]; confirm: boolean; reason?: string; correlationId?: string | null },
): Promise<{
  quarantined: number;
  memoryIds: string[];
  findings: Array<{ memoryId: string; findingId: string; kind: ContaminationKind; previousStatus: string; backupSha256: string }>;
  note: string;
}> {
  if (input.confirm !== true) {
    throw new AppError('CONFIRMATION_REQUIRED', '隔离记忆需要显式 confirm=true 并点名 memoryIds');
  }
  const ids = Array.from(new Set((input.memoryIds ?? []).map((x) => String(x).trim()).filter(Boolean)));
  if (ids.length === 0) throw AppError.validation('memoryIds 不能为空：禁止批量清空，请显式提供需要隔离的记忆 ID');
  if (ids.length > 100) throw AppError.validation('单次最多定点隔离 100 条记忆，请分批并逐项确认');
  if (ids.some((id) => !UUID_RE.test(id))) throw AppError.validation('memoryIds 包含非法 ID');

  const scan = await scanMemoryContamination(tenantId, { limit: 1000 });
  const findingByMemory = new Map(scan.findings.map((f) => [f.memoryId, f]));
  const missing = ids.filter((id) => !findingByMemory.has(id));
  if (missing.length > 0) {
    throw new AppError('VALIDATION_ERROR', `以下记忆未命中污染扫描结果，已拒绝整个隔离请求：${missing.slice(0, 10).join(', ')}`, {
      details: { missingMemoryIds: missing },
    });
  }
  const reason = (input.reason ?? '').trim().slice(0, 500) || '错误感知/技术日志证据污染记忆（定点隔离）';
  const out: Array<{ memoryId: string; findingId: string; kind: ContaminationKind; previousStatus: string; backupSha256: string }> = [];
  await withTransaction(async (client) => {
    for (const memoryId of ids) {
      const f = findingByMemory.get(memoryId)!;
      const memRes = await client.query<{
        id: string; tenant_id: string; agent_id: string; user_id: string; memory_type: string; status: string;
        content: string; normalized_claims: unknown; provenance_type: string; source_refs: unknown; evidence_refs: unknown;
        confidence: string; importance: string; privacy_scope: string; version: number; updated_at: Date;
      }>(
        `SELECT id, tenant_id, agent_id, user_id, memory_type, status, content, normalized_claims, provenance_type,
                source_refs, evidence_refs, confidence, importance, privacy_scope, version, updated_at
         FROM memory_records WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL FOR UPDATE`,
        [memoryId, tenantId],
      );
      const mem = memRes.rows[0];
      if (!mem) throw AppError.notFound('记忆不存在或已删除');
      if (mem.status === 'retracted' || mem.status === 'tombstoned') continue;
      const backup = {
        memoryId: mem.id,
        beforeStatus: mem.status,
        backupAt: new Date().toISOString(),
        record: {
          id: mem.id, tenant_id: mem.tenant_id, agent_id: mem.agent_id, user_id: mem.user_id,
          memory_type: mem.memory_type, status: mem.status, content: mem.content,
          normalized_claims: mem.normalized_claims, provenance_type: mem.provenance_type,
          source_refs: mem.source_refs, evidence_refs: mem.evidence_refs,
          confidence: mem.confidence, importance: mem.importance, privacy_scope: mem.privacy_scope,
          version: mem.version, updated_at: mem.updated_at,
        },
      };
      const backupSha256 = sha256(JSON.stringify(backup.record));
      await client.query(
        `UPDATE memory_records SET status='retracted', version=version+1, updated_at=now() WHERE id=$1 AND tenant_id=$2`,
        [memoryId, tenantId],
      );
      const del = await client.query(`DELETE FROM memory_embeddings WHERE tenant_id=$1 AND memory_id=$2`, [tenantId, memoryId]);
      const findingId = newId();
      const evidenceRefs = {
        reasons: f.reasons,
        evidenceMessageIds: f.evidenceMessageIds,
        toolEvidenceMessageIds: f.toolEvidenceMessageIds,
        backupSha256,
        embeddingsDeleted: del.rowCount ?? 0,
      };
      const upsert = await client.query<{ id: string }>(
        `INSERT INTO memory_contamination_findings(
           id, tenant_id, agent_id, user_id, memory_id, kind, reason, evidence_refs, status, dry_run, backup, resolved_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,'quarantined',false,$9::jsonb,now())
         ON CONFLICT (tenant_id, agent_id, user_id, memory_id, kind) DO UPDATE SET
           reason=EXCLUDED.reason, evidence_refs=EXCLUDED.evidence_refs, status='quarantined',
           dry_run=false, backup=EXCLUDED.backup, resolved_at=now()
         RETURNING id`,
        [findingId, tenantId, f.agentId, f.userId, memoryId, f.kind, reason, JSON.stringify(evidenceRefs), JSON.stringify(backup)],
      );
      out.push({ memoryId, findingId: upsert.rows[0]?.id ?? findingId, kind: f.kind, previousStatus: mem.status, backupSha256 });
    }
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actorUserId,
      action: 'memory.contamination.quarantine',
      targetType: 'memory_batch',
      targetId: ids[0] ?? null,
      outcome: 'success',
      reasonCode: null,
      correlationId: input.correlationId ?? null,
      metadata: {
        count: out.length,
        memoryIds: ids,
        findings: out.map((o) => ({ memoryId: o.memoryId, kind: o.kind, previousStatus: o.previousStatus, backupSha256: o.backupSha256 })),
        note: 'retracted + embeddings deleted; original content kept in backup',
      },
    });
  });
  return {
    quarantined: out.length,
    memoryIds: out.map((o) => o.memoryId),
    findings: out,
    note: '已隔离的记忆状态为 retracted（不再参与检索/回忆），原内容与元数据保存在 finding.backup 中可追溯；未触碰其他记忆。',
  };
}

export async function listContaminationFindings(tenantId: string, limit = 100) {
  const { rows } = await query(
    `SELECT id, agent_id, user_id, memory_id, kind, reason, evidence_refs, status, dry_run, resolved_at, created_at
     FROM memory_contamination_findings
     WHERE tenant_id=$1
     ORDER BY created_at DESC LIMIT $2`,
    [tenantId, Math.max(1, Math.min(500, limit))],
  );
  return rows;
}
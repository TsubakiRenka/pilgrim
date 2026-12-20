import { sha256Hex } from '../knowledge/validation.js';

/** M12 纯规则层：无网络、数据库、模型调用。 */

export const RESEARCH_STATES = [
  'open',
  'researching',
  'answered',
  'conflicted',
  'insufficient',
  'stale',
  'expired',
  'cancelled',
] as const;
export type ResearchState = (typeof RESEARCH_STATES)[number];

export const RESEARCH_TERMINAL_STATES: ReadonlySet<ResearchState> = new Set(['expired', 'cancelled']);
export const RESEARCH_CITABLE_KNOWLEDGE_STATUSES: ReadonlySet<string> = new Set([
  'supported',
  'validated',
  'conflicted',
]);
export const RESEARCH_ACTIVE_STATES = [
  'open',
  'researching',
  'answered',
  'conflicted',
  'insufficient',
  'stale',
] as const;

export const RESEARCH_TRANSITIONS: Record<ResearchState, readonly ResearchState[]> = {
  open: ['researching', 'cancelled', 'expired', 'stale'],
  researching: ['answered', 'conflicted', 'insufficient', 'expired', 'stale', 'cancelled'],
  answered: ['open', 'cancelled', 'expired'],
  conflicted: ['open', 'cancelled', 'expired'],
  insufficient: ['open', 'cancelled', 'expired'],
  stale: ['open', 'cancelled', 'expired'],
  expired: [],
  cancelled: [],
};

export const RESEARCH_MAX_MESSAGE_CITATIONS = 10;
export const RESEARCH_MAX_QUESTION_CITATIONS = 20;
export const RESEARCH_MAX_MODEL_OUTPUT = 4000;
export const RESEARCH_MAX_REMAINING_QUESTIONS = 5;

/** NFKC + trim + 合并连续空白 + ASCII 小写；保留标点语义。 */
export function normalizeResearchQuestion(raw: string): string {
  return raw
    .normalize('NFKC')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[A-Z]/g, (c) => c.toLowerCase());
}

export function researchQuestionKey(raw: string): string {
  return sha256Hex(normalizeResearchQuestion(raw));
}

export function canTransitionResearch(from: ResearchState, to: ResearchState): boolean {
  if (from === to) return false;
  return RESEARCH_TRANSITIONS[from]?.includes(to) ?? false;
}

export function isResearchTerminal(state: ResearchState): boolean {
  return RESEARCH_TERMINAL_STATES.has(state);
}

export function isResearchActiveState(state: ResearchState): boolean {
  return (RESEARCH_ACTIVE_STATES as readonly string[]).includes(state);
}

export function researchRunId(questionId: string, roundsUsed: number): string {
  const h = sha256Hex(`research-run:${questionId}:r${roundsUsed}`);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function researchJobIdempotencyKey(questionId: string, roundsUsed: number): string {
  return `research.run:${questionId}:r${roundsUsed}`;
}

export function isValidResearchJobPayload(payload: unknown): payload is { questionId: string } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const obj = payload as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 1 || keys[0] !== 'questionId') return false;
  return typeof obj.questionId === 'string' && /^[0-9a-f-]{36}$/i.test(obj.questionId);
}

export interface ResearchBudgetInput {
  state?: ResearchState;
  roundsUsed: number;
  maxRounds: number;
  modelCallsUsed?: number;
  maxModelCalls?: number;
  deadlineAt: Date;
  now: Date;
}

export type ResearchBudgetDecision =
  | { ok: true }
  | { ok: false; reasonCode: 'deadline_exceeded' | 'round_budget_exhausted' | 'model_budget_exhausted' };

/** 领取新一轮前/重跑前检查：先期限，再轮次。 */
export function checkResearchBudget(input: ResearchBudgetInput): ResearchBudgetDecision {
  if (input.deadlineAt.getTime() <= input.now.getTime()) {
    return { ok: false, reasonCode: 'deadline_exceeded' };
  }
  if (input.roundsUsed >= input.maxRounds) {
    return { ok: false, reasonCode: 'round_budget_exhausted' };
  }
  return { ok: true };
}

/** 原子模型预算预留前检查。 */
export function checkResearchModelBudget(input: ResearchBudgetInput): ResearchBudgetDecision {
  if (input.deadlineAt.getTime() <= input.now.getTime()) {
    return { ok: false, reasonCode: 'deadline_exceeded' };
  }
  if ((input.modelCallsUsed ?? 0) >= (input.maxModelCalls ?? 0)) {
    return { ok: false, reasonCode: 'model_budget_exhausted' };
  }
  return { ok: true };
}

export function validateDeadlineAt(
  deadlineAt: string | Date | undefined,
  now: Date,
): { ok: true; deadline: Date } | { ok: false; message: string } {
  const deadline = deadlineAt instanceof Date ? new Date(deadlineAt.getTime()) : deadlineAt ? new Date(deadlineAt) : new Date(now.getTime() + 24 * 3600 * 1000);
  if (Number.isNaN(deadline.getTime())) return { ok: false, message: 'deadlineAt 不是有效时间' };
  if (deadline.getTime() <= now.getTime()) return { ok: false, message: 'deadlineAt 必须晚于当前时间' };
  if (deadline.getTime() > now.getTime() + 7 * 24 * 3600 * 1000) {
    return { ok: false, message: 'deadlineAt 不能晚于当前时间 7 天' };
  }
  return { ok: true, deadline };
}

/** 仅允许 http/https 作为可点击链接；其他协议或非法 URL 一律返回 null。 */
export function sanitizeSourceUrl(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.toString();
  } catch {
    return null;
  }
}

/** 模型输出安全校验：禁止 URL/伪造来源，空或超长判无效；不解析模型引用 ID。 */
export function sanitizeResearchConclusion(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || text.length > RESEARCH_MAX_MODEL_OUTPUT) return null;
  if (/https?:\/\/|www\./i.test(text)) return null;
  return text;
}

function escapeLike(raw: string): string {
  return raw.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

/** 已导入来源关键词检索词项：参数化 ILIKE 用，限制 ≤10 个并转义通配符。 */
export function buildSourceSearchTerms(question: string, maxTerms = 10): string[] {
  const normalized = question.normalize('NFKC');
  const parts = normalized
    .split(/[\s,.;:!?，。；：！？、"'“”‘’()（）\[\]{}<>《》/\\|+-]+/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length >= 2);
  const out: string[] = [];
  for (const p of parts) {
    if (!out.includes(p)) out.push(p);
    if (out.length >= maxTerms) break;
  }
  return out.map(escapeLike);
}

export type CitationRole = 'support' | 'refute';

export interface EvidenceRowLike {
  knowledgeId: string;
  knowledgeStatus: string;
  statement: string;
  evidenceId: string;
  sourceId: string;
  sourceTitle: string | null;
  sourceType: string;
  sourceUrlRaw: string | null;
  locator: string | null;
  evidenceRole: string;
  independenceGroup: string | null;
  /** 可选：来源可见性由调用方查询时已过滤。 */
}

export interface CitationBuildOptions {
  max: number;
  knowledgeOrder?: string[];
  /** 兼容输入：按知识传入的稳定顺序。 */
  contradicts?: string[];
}

export interface BuiltCitation {
  citationIndex: number;
  knowledgeId: string;
  evidenceId: string;
  sourceId: string;
  sourceTitle: string | null;
  sourceType: string;
  locator: string | null;
  role: CitationRole;
  knowledgeStatus: 'supported' | 'validated' | 'conflicted';
  statement: string;
  sourceUrl: string | null;
}

export function citationRoleOf(evidenceRole: string): CitationRole | null {
  if (evidenceRole === 'supports') return 'support';
  if (evidenceRole === 'refutes') return 'refute';
  return null;
}

export function independenceKey(row: { evidenceId: string; independenceGroup?: string | null }): string {
  const g = row.independenceGroup?.trim();
  return g && g.length > 0 ? g : row.evidenceId;
}

function roleRank(role: CitationRole): number {
  return role === 'support' ? 0 : 1;
}

/**
 * 独立组去重 + deterministic 排序 + 上限。
 * 同一知识/角色/独立组只保留 evidenceId 最小的一条；knowledge 顺序 → role → sourceId → evidenceId。
 */
export function buildCitations(rows: EvidenceRowLike[], opts: CitationBuildOptions): BuiltCitation[] {
  const order = new Map<string, number>();
  (opts.knowledgeOrder ?? []).forEach((id, i) => order.set(id, i));
  const rankOf = (id: string) => order.get(id) ?? Number.MAX_SAFE_INTEGER;

  type Norm = EvidenceRowLike & { role: CitationRole; idxInOrder: number };
  const normalized: Norm[] = [];
  for (const r of rows) {
    if (!RESEARCH_CITABLE_KNOWLEDGE_STATUSES.has(r.knowledgeStatus)) continue;
    const role = citationRoleOf(r.evidenceRole);
    if (!role) continue;
    normalized.push({ ...r, role, idxInOrder: rankOf(r.knowledgeId) });
  }

  // 先按 知识/角色/独立组 选 evidenceId 稳定最小代表（再以 sourceId/evidenceId 兜底）。
  const rep = new Map<string, Norm>();
  for (const r of normalized) {
    const key = `${r.knowledgeId}|${r.role}|${independenceKey(r)}`;
    const prev = rep.get(key);
    if (
      !prev ||
      r.evidenceId < prev.evidenceId ||
      (r.evidenceId === prev.evidenceId && r.sourceId < prev.sourceId)
    ) {
      rep.set(key, r);
    }
  }

  const chosen = [...rep.values()].sort((a, b) => {
    if (a.idxInOrder !== b.idxInOrder) return a.idxInOrder - b.idxInOrder;
    if (a.knowledgeId !== b.knowledgeId) return a.knowledgeId < b.knowledgeId ? -1 : 1;
    if (roleRank(a.role) !== roleRank(b.role)) return roleRank(a.role) - roleRank(b.role);
    if (a.sourceId !== b.sourceId) return a.sourceId < b.sourceId ? -1 : 1;
    return a.evidenceId < b.evidenceId ? -1 : a.evidenceId > b.evidenceId ? 1 : 0;
  });

  return chosen.slice(0, Math.max(0, opts.max)).map((r, i) => ({
    citationIndex: i + 1,
    knowledgeId: r.knowledgeId,
    evidenceId: r.evidenceId,
    sourceId: r.sourceId,
    sourceTitle: r.sourceTitle,
    sourceType: r.sourceType,
    locator: r.locator,
    role: r.role,
    knowledgeStatus: r.knowledgeStatus as 'supported' | 'validated' | 'conflicted',
    statement: r.statement,
    sourceUrl: sanitizeSourceUrl(r.sourceUrlRaw),
  }));
}

export interface EvidenceClassificationInput {
  knowledge: Array<{
    id: string;
    status: string;
    evidence: Array<{ id: string; role: string; independenceGroup?: string | null }>;
  }>;
  /** 与选中知识存在 contradicts 关系且可见的关联项所在知识 id。 */
  contradictionIds?: Iterable<string>;
}

export interface EvidenceClassification {
  outcome: 'sufficient' | 'conflict' | 'no_evidence';
  supportGroups: number;
  refuteGroups: number;
  conflictedKnowledgeIds: string[];
}

export function classifyResearchEvidence(input: EvidenceClassificationInput): EvidenceClassification {
  const contradictions = new Set(input.contradictionIds ?? []);
  const conflicted = new Set<string>();
  let supportGroups = 0;
  let refuteGroups = 0;

  for (const k of input.knowledge) {
    if (!RESEARCH_CITABLE_KNOWLEDGE_STATUSES.has(k.status)) continue;
    const support = new Set<string>();
    const refute = new Set<string>();
    for (const e of k.evidence) {
      const role = citationRoleOf(e.role);
      if (!role) continue;
      const key = independenceKey({ evidenceId: e.id, independenceGroup: e.independenceGroup });
      if (role === 'support') support.add(key);
      else refute.add(key);
    }
    supportGroups += support.size;
    refuteGroups += refute.size;
    if (
      k.status === 'conflicted' ||
      contradictions.has(k.id) ||
      (support.size > 0 && refute.size > 0) ||
      refute.size > 0
    ) {
      conflicted.add(k.id);
    }
  }

  const hasAny = supportGroups > 0 || refuteGroups > 0 || conflicted.size > 0;
  if (!hasAny) {
    return { outcome: 'no_evidence', supportGroups: 0, refuteGroups: 0, conflictedKnowledgeIds: [] };
  }
  if (conflicted.size > 0) {
    return {
      outcome: 'conflict',
      supportGroups,
      refuteGroups,
      conflictedKnowledgeIds: [...conflicted].sort(),
    };
  }
  if (supportGroups > 0) {
    return { outcome: 'sufficient', supportGroups, refuteGroups, conflictedKnowledgeIds: [] };
  }
  return { outcome: 'no_evidence', supportGroups: 0, refuteGroups, conflictedKnowledgeIds: [] };
}

export function defaultMissingEvidence(input: {
  reasonCode: string;
  candidateCount: number;
  matchedSources: number;
}): string {
  if (input.reasonCode === 'candidate_only') {
    return `目前只有 ${input.candidateCount} 条候选知识线索，尚未形成可引用的支持或反驳证据。`;
  }
  if (input.reasonCode === 'model_budget_exhausted') return '模型调用预算已用尽，无法生成带证据的结论。';
  if (input.reasonCode === 'model_unavailable') return '当前没有可用的模型能力或同意，无法生成带证据的结论。';
  if (input.reasonCode === 'llm_consent_required') return '尚未授权云模型处理，无法生成带证据的结论。';
  if (input.reasonCode === 'invalid_model_output') return '模型输出为空、超长或包含不可信 URL，已拒绝保存结论。';
  if (input.matchedSources > 0) {
    return `有已导入来源但尚未形成可验证知识（匹配 ${input.matchedSources} 个来源）。`;
  }
  return '当前知识库中没有与该问题匹配的可引用证据。';
}

export function normalizeRemainingQuestions(question: string): string[] {
  const q = question.trim().slice(0, 500);
  return q ? [q] : [];
}
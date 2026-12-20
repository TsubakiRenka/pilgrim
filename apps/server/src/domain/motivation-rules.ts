import { createHash } from 'node:crypto';

export const MOTIVATION_KINDS = [
  'user_request',
  'uncertainty_reduction',
  'interest_exploration',
  'commitment',
  'strategy_improvement',
] as const;
export type MotivationKind = (typeof MOTIVATION_KINDS)[number];

export const MOTIVATION_INITIATORS = ['user', 'agent', 'system'] as const;
export type MotivationInitiator = (typeof MOTIVATION_INITIATORS)[number];

export const MOTIVATION_STATES = ['candidate', 'linked', 'deferred', 'revoked', 'expired'] as const;
export type MotivationState = (typeof MOTIVATION_STATES)[number];

export const MOTIVATION_TERMINAL_COOLDOWN_DAYS = 7;
export const MOTIVATION_FAILURE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const MOTIVATION_COMMITMENT_HORIZON_MS = 24 * 60 * 60 * 1000;
export const MOTIVATION_REVIEW_WINDOW_MS = 24 * 60 * 60 * 1000;
export const MOTIVATION_UNRESOLVED_HORIZON_MS = 7 * 24 * 60 * 60 * 1000;
export const MOTIVATION_STRATEGY_FAILURE_LIMIT = 3;
export const MOTIVATION_QUESTION_MAX = 300;
export const MOTIVATION_STOP_MAX = 300;

export const MOTIVATION_TRANSITIONS: Record<MotivationState, MotivationState[]> = {
  candidate: ['linked', 'deferred', 'revoked', 'expired'],
  deferred: ['candidate', 'linked', 'revoked', 'expired'],
  linked: ['revoked', 'expired'],
  revoked: [],
  expired: [],
};

export function isTerminalMotivationState(state: string): boolean {
  return state === 'revoked' || state === 'expired';
}

export function isAllowedMotivationTransition(from: string, to: string): boolean {
  return (MOTIVATION_TRANSITIONS[from as MotivationState] ?? []).includes(to as MotivationState);
}

/** 规范化问题文本：NFKC、去首尾空白、合并空白、仅 ASCII 小写、去尾部标点；≤300 字符。 */
export function normalizeQuestionText(text: string): string {
  const normalized = String(text ?? '')
    .normalize('NFKC')
    .trim()
    .replace(/\s+/gu, ' ')
    .replace(/[A-Z]/g, (c) => c.toLowerCase())
    .replace(/[.,!?;:，。！？；：、]+$/u, '')
    .trim();
  return normalized.slice(0, MOTIVATION_QUESTION_MAX).trim();
}

export function buildQuestionKey(question: string): string {
  return sha256Hex(normalizeQuestionText(question));
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

export function normalizeStopCondition(text: string): string {
  return String(text ?? '').normalize('NFKC').trim().replace(/\s+/gu, ' ').slice(0, MOTIVATION_STOP_MAX).trim();
}

export function buildUserRequestQuestion(title: string): string {
  return normalizeQuestionText(title);
}

export function buildUncertaintyQuestion(subject: string | null | undefined, predicate: string | null | undefined): string {
  const s = normalizeQuestionText(subject ?? '');
  const p = normalizeQuestionText(predicate ?? '');
  if (s && p) return normalizeQuestionText(`核对“${s}”的“${p}”冲突证据`);
  if (s) return normalizeQuestionText(`核对“${s}”相关的冲突证据`);
  if (p) return normalizeQuestionText(`核对“${p}”相关的冲突证据`);
  return '核对冲突知识的证据';
}

export function buildCommitmentQuestion(textOrTitle: string): string {
  const body = normalizeQuestionText(textOrTitle);
  return normalizeQuestionText(body ? `约定到期跟进：${body}` : '约定到期跟进');
}

export function buildStrategyQuestion(
  toolName: string,
  failureCount: number,
  goalId?: string | null,
): string {
  const tool = normalizeQuestionText(toolName || 'unknown_tool').slice(0, 80) || 'unknown_tool';
  const goal = typeof goalId === 'string' && goalId.trim() ? `（目标 ${goalId.trim()}）` : '';
  const n = Math.max(2, Math.trunc(failureCount));
  return normalizeQuestionText(`工具 ${tool}${goal} 在 24 小时内失败 ${n} 次，是否需要改进策略？`);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_RE = /^(goal|knowledge|interest|action):[0-9a-f-]{36}$/i;
const REL_COMMITMENT_RE = /^relationship:[0-9a-f-]{36}#commitment:[A-Za-z0-9._:-]{1,100}$/i;

/** 只允许真实 UUID 或约定的引用 token；绝不把内部长正文写入证据引用。 */
export function isAllowedEvidenceRef(ref: unknown): ref is string {
  if (typeof ref !== 'string') return false;
  const v = ref.trim();
  return UUID_RE.test(v) || TOKEN_RE.test(v) || REL_COMMITMENT_RE.test(v);
}

export function normalizeEvidenceRefs(refs: readonly unknown[]): string[] {
  const out = new Set<string>();
  for (const ref of refs) {
    if (typeof ref !== 'string') continue;
    const v = ref.trim();
    if (isAllowedEvidenceRef(v)) out.add(v);
  }
  return [...out].sort();
}

export function computeEvidenceVersion(refs: readonly unknown[]): string {
  const clean = normalizeEvidenceRefs(refs);
  return sha256Hex(JSON.stringify(clean));
}

/** 证据版本 = 引用 token + 规范化元数据（如知识项版本、关系 ID、失败计数、约定 dueAt）。 */
export function computeEvidenceVersionWithMeta(
  refs: readonly unknown[],
  meta: readonly (string | number | null | undefined)[],
): string {
  const clean = normalizeEvidenceRefs(refs);
  const extra = meta
    .filter((v): v is string | number => v !== null && v !== undefined)
    .map((v) => String(v).normalize('NFKC').trim())
    .filter(Boolean)
    .sort();
  return sha256Hex(JSON.stringify({ refs: clean, meta: extra }));
}

export function commitmentEvidenceRef(relationshipId: string, commitmentId: string): string {
  return `relationship:${relationshipId}#commitment:${commitmentId}`;
}

export interface ParsedCommitment {
  id: string;
  text: string;
  dueAt: Date;
  status: 'active';
}

/** 只解析对象条目；字符串条目与畸形条目一律忽略，不破坏旧数据。 */
export function parseActiveCommitments(raw: unknown): ParsedCommitment[] {
  if (!Array.isArray(raw)) return [];
  const out: ParsedCommitment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const rawId = obj.id;
    const id = typeof rawId === 'string' ? rawId.trim() : typeof rawId === 'number' ? String(rawId) : '';
    const rawText = typeof obj.text === 'string' ? obj.text : typeof obj.title === 'string' ? obj.title : '';
    const text = rawText.trim().replace(/\s+/gu, ' ');
    const dueRaw = typeof obj.dueAt === 'string' ? obj.dueAt : '';
    const dueAt = dueRaw ? new Date(dueRaw) : null;
    if (!id || id.length > 100 || !text || !dueAt || Number.isNaN(dueAt.getTime())) continue;
    if (obj.status !== 'active') continue;
    out.push({ id, text, dueAt, status: 'active' });
  }
  return out;
}

export function isDueWithinCommitmentWindow(dueAt: Date, now: Date, windowMs = MOTIVATION_COMMITMENT_HORIZON_MS): boolean {
  const t = dueAt.getTime();
  const n = now.getTime();
  return Number.isFinite(t) && t > n && t <= n + windowMs;
}

export function isWithinTerminalCooldown(
  terminalUpdatedAt: Date,
  now: Date,
  days = MOTIVATION_TERMINAL_COOLDOWN_DAYS,
): boolean {
  const t = terminalUpdatedAt.getTime();
  if (!Number.isFinite(t)) return false;
  const cooldownMs = days * 24 * 60 * 60 * 1000;
  return t <= now.getTime() && now.getTime() - t < cooldownMs;
}

export interface MotivationGoalMapping {
  origin: 'curiosity' | 'identity' | 'user_request' | 'relationship' | 'maintenance';
  motivation: MotivationKind;
  initiatedBy: MotivationInitiator;
  interestRefs: string[];
}

export function goalMappingForMotivation(
  motivation: MotivationKind,
  source: { interestId?: string | null } = {},
): MotivationGoalMapping {
  switch (motivation) {
    case 'user_request':
      return { origin: 'user_request', motivation, initiatedBy: 'user', interestRefs: [] };
    case 'uncertainty_reduction':
      return { origin: 'curiosity', motivation, initiatedBy: 'agent', interestRefs: [] };
    case 'interest_exploration':
      return {
        origin: 'curiosity',
        motivation,
        initiatedBy: 'agent',
        interestRefs: source.interestId ? [source.interestId] : [],
      };
    case 'commitment':
      return { origin: 'relationship', motivation, initiatedBy: 'system', interestRefs: [] };
    case 'strategy_improvement':
      return { origin: 'maintenance', motivation, initiatedBy: 'agent', interestRefs: [] };
  }
}

/** 候选创建时的标准停止条件（短模板，≤300）。 */
export function defaultStopCondition(motivation: MotivationKind, detail?: string): string {
  const suffix = detail ? `（${detail}）` : '';
  switch (motivation) {
    case 'user_request':
      return normalizeStopCondition(`关联目标完成、取消、放弃或过期时停止追踪${suffix}`);
    case 'uncertainty_reduction':
      return normalizeStopCondition(`知识冲突消解、来源撤回或知识归档时停止${suffix}`);
    case 'interest_exploration':
      return normalizeStopCondition(`兴趣复审不再产出新目标或关联目标关闭时停止${suffix}`);
    case 'commitment':
      return normalizeStopCondition(`约定完成、取消、移除或关系暂停/结束时停止${suffix}`);
    case 'strategy_improvement':
      return normalizeStopCondition(`达到 ${MOTIVATION_STRATEGY_FAILURE_LIMIT} 次失败尝试上限后停止重复建候选，不自动重试原动作${suffix}`);
  }
}
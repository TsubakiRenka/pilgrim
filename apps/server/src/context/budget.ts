import { estimateTokens } from '../llm/gateway.js';
import type {
  CognitiveContextSnapshot,
  ContextCompareSummary,
  SelectedRefs,
} from './types.js';

/** 按 token 预算精确裁剪文本（使用与预算一致的 estimateTokens，兼容中英/Emoji/代码）；预算 <=0 时不返回内容。 */
export function clampToTokens(text: string, maxTokens: number): string {
  const limit = Math.floor(maxTokens);
  if (limit <= 0 || !text) return '';
  if (estimateTokens(text) <= limit) return text;
  if (limit === 1) return '…';
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = `${text.slice(0, mid)}…`;
    if (estimateTokens(candidate) <= limit) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? `${text.slice(0, lo)}…` : '…';
}

export interface MandatoryBudgetPlan {
  mandatoryTokens: number;
  optionalBudget: number;
  mandatoryOverflow: boolean;
}

/**
 * 强制部分（系统策略、完整身份核心、当前输入/任务触发指令，以及少量消息封装预留）永不裁剪；
 * 若强制部分本身超过总预算，则记录 mandatoryOverflow 并把可选分区预算降为 0。
 */
export function computeMandatoryBudget(
  totalBudget: number,
  mandatoryTexts: string[],
  reservedTokens = 0,
): MandatoryBudgetPlan {
  const budget = Math.max(0, Math.floor(totalBudget));
  const contentTokens = mandatoryTexts.reduce((sum, text) => sum + estimateTokens(text ?? ''), 0);
  const mandatoryTokens = contentTokens + Math.max(0, Math.floor(reservedTokens));
  const mandatoryOverflow = mandatoryTokens > budget;
  return {
    mandatoryTokens,
    optionalBudget: mandatoryOverflow ? 0 : Math.max(0, budget - mandatoryTokens),
    mandatoryOverflow,
  };
}

/**
 * 可选分区只从 optionalBudget（总预算扣除强制部分后的余额）分摊。
 * 权重按当前任务实际参与的可选分区归一化，各分区预算之和严格不超过 optionalBudget。
 */
export function allocateOptionalBudgets(
  optionalBudget: number,
  weights: Record<string, number>,
): Record<string, number> {
  const budget = Math.max(0, Math.floor(optionalBudget));
  const entries = Object.entries(weights).filter(([, weight]) => Number.isFinite(weight) && weight > 0);
  const result: Record<string, number> = {};
  for (const key of Object.keys(weights)) result[key] = 0;
  if (budget <= 0 || entries.length === 0) return result;
  const totalWeight = entries.reduce((sum, [, weight]) => sum + weight, 0);
  if (totalWeight <= 0) return result;
  let remaining = budget;
  for (const [key, weight] of entries) {
    const share = Math.min(remaining, Math.max(0, Math.floor((budget * weight) / totalWeight)));
    result[key] = share;
    remaining -= share;
  }
  // 分配余数（仅由向下取整产生，最多为 entries.length - 1）按权重顺序回填，保证不浪费且不超 optionalBudget。
  for (const [key] of entries) {
    if (remaining <= 0) break;
    result[key] = (result[key] ?? 0) + 1;
    remaining -= 1;
  }
  return result;
}

export interface FinalBudgetCheck {
  mandatoryOverflow: boolean;
  overBudgetWithoutMandatoryOverflow: boolean;
}

/**
 * 构建结束时的最后一道总预算校验：
 * - 若 totalTokenEstimate > totalBudget 且此前未标记 mandatoryOverflow，则保守升级为 mandatoryOverflow，
 *   确保审计结果不会出现「总量超预算但 mandatoryOverflow=false」的假安全状态；
 * - 正常情况下（可选分区严格从 optionalBudget 分摊并预留消息封装开销）不应触发该兜底。
 */
export function finalizeTotalBudgetCheck(input: {
  totalBudget: number;
  totalTokenEstimate: number;
  mandatoryOverflow: boolean;
}): FinalBudgetCheck {
  const budget = Math.max(0, Math.floor(input.totalBudget));
  const over = Math.max(0, Math.floor(input.totalTokenEstimate)) > budget;
  if (over && !input.mandatoryOverflow) {
    return { mandatoryOverflow: true, overBudgetWithoutMandatoryOverflow: true };
  }
  return { mandatoryOverflow: input.mandatoryOverflow, overBudgetWithoutMandatoryOverflow: false };
}

export interface BudgetLine {
  id?: string;
  text: string;
}

export interface TrimSectionResult {
  name: string;
  text: string;
  tokenEstimate: number;
  budget: number;
  trimmed: boolean;
  trimReason?: string;
  selectedIds: string[];
  duplicateCount: number;
  omittedCount: number;
}

/**
 * 可选分区统一裁剪：
 * 1) 先去重（按 id，否则按文本）；
 * 2) 再按 token 预算保留高优先级顺序项；
 * 3) 记录不含原文的 trimReason（duplicate:<name> / budget:<name>）。
 */
export function trimSectionLines(input: {
  name: string;
  budget: number;
  lines: BudgetLine[];
  header?: string;
}): TrimSectionResult {
  const budget = Math.max(0, Math.floor(input.budget));
  const reasons: string[] = [];
  const seen = new Set<string>();
  const deduped: BudgetLine[] = [];
  for (const line of input.lines) {
    if (!line || typeof line.text !== 'string' || !line.text.trim()) continue;
    const key = line.id ? `id:${line.id}` : `text:${line.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(line);
  }
  const duplicateCount = input.lines.filter((l) => l && typeof l.text === 'string' && l.text.trim()).length - deduped.length;
  if (duplicateCount > 0) reasons.push(`duplicate:${input.name}`);

  if (deduped.length === 0) {
    return {
      name: input.name,
      text: '',
      tokenEstimate: 0,
      budget,
      trimmed: duplicateCount > 0,
      ...(reasons.length ? { trimReason: reasons.join(',') } : {}),
      selectedIds: [],
      duplicateCount,
      omittedCount: 0,
    };
  }

  if (budget <= 0) {
    reasons.push(`budget:${input.name}`);
    return {
      name: input.name,
      text: '',
      tokenEstimate: 0,
      budget,
      trimmed: true,
      trimReason: reasons.join(','),
      selectedIds: [],
      duplicateCount,
      omittedCount: deduped.length,
    };
  }

  const header = input.header ?? '';
  const headerTokens = header ? estimateTokens(header) : 0;
  if (headerTokens >= budget) {
    reasons.push(`budget:${input.name}`);
    return {
      name: input.name,
      text: '',
      tokenEstimate: 0,
      budget,
      trimmed: true,
      trimReason: reasons.join(','),
      selectedIds: [],
      duplicateCount,
      omittedCount: deduped.length,
    };
  }

  const available = budget - headerTokens;
  let used = 0;
  const picked: string[] = [];
  const selectedIds: string[] = [];
  let omittedCount = 0;
  let budgetTrimmed = false;

  for (let i = 0; i < deduped.length; i++) {
    const line = deduped[i]!;
    const cost = estimateTokens(line.text);
    if (used + cost <= available) {
      picked.push(line.text);
      used += cost;
      if (line.id) selectedIds.push(line.id);
      continue;
    }
    budgetTrimmed = true;
    omittedCount += deduped.length - i;
    if (picked.length === 0 && available > 0) {
      const clipped = clampToTokens(line.text, available);
      if (clipped) {
        picked.push(clipped);
        used += estimateTokens(clipped);
        if (line.id) selectedIds.push(line.id);
        omittedCount -= 1;
      }
    }
    break;
  }

  if (budgetTrimmed) reasons.push(`budget:${input.name}`);
  const body = picked.join('');
  const text = picked.length > 0 ? `${header}${body}` : '';
  return {
    name: input.name,
    text,
    tokenEstimate: text ? estimateTokens(text) : 0,
    budget,
    trimmed: reasons.length > 0,
    ...(reasons.length ? { trimReason: reasons.join(',') } : {}),
    selectedIds,
    duplicateCount,
    omittedCount,
  };
}

export function dedupeIds(ids: Array<string | null | undefined>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** 对照摘要只包含选中 ID、版本、来源与裁剪原因；绝不包含消息/记忆/知识正文。 */
export function summarizeContextForCompare(snapshot: CognitiveContextSnapshot): ContextCompareSummary {
  const selectedRefs: SelectedRefs = {
    messages: [...snapshot.selectedRefs.messages],
    observations: [...snapshot.selectedRefs.observations],
    memory: [...snapshot.selectedRefs.memory],
    knowledge: [...snapshot.selectedRefs.knowledge],
    goals: [...snapshot.selectedRefs.goals],
    interests: [...snapshot.selectedRefs.interests],
    actions: [...snapshot.selectedRefs.actions],
    worldStates: [...snapshot.selectedRefs.worldStates],
    preferences: [...(snapshot.selectedRefs.preferences ?? [])],
  };
  return {
    taskType: snapshot.taskType,
    identitySnapshotRef: snapshot.identitySnapshotRef,
    identityVersion: snapshot.identityVersion,
    identitySourceRef: snapshot.identitySourceRef,
    relationshipRef: snapshot.relationshipRef,
    relationshipVersion: snapshot.relationshipVersion,
    relationshipStatus: snapshot.relationshipStatus,
    selectedRefs,
    provenanceRefs: [...snapshot.provenanceRefs],
    trimReasons: [...snapshot.trimReasons],
  };
}

function canonicalSummary(summary: ContextCompareSummary) {
  const sort = (arr: string[]) => [...arr].sort();
  return {
    taskType: summary.taskType,
    identitySnapshotRef: summary.identitySnapshotRef,
    identityVersion: summary.identityVersion,
    identitySourceRef: summary.identitySourceRef,
    relationshipRef: summary.relationshipRef,
    relationshipVersion: summary.relationshipVersion,
    relationshipStatus: summary.relationshipStatus,
    selectedRefs: {
      messages: sort(summary.selectedRefs.messages),
      observations: sort(summary.selectedRefs.observations),
      memory: sort(summary.selectedRefs.memory),
      knowledge: sort(summary.selectedRefs.knowledge),
      goals: sort(summary.selectedRefs.goals),
      interests: sort(summary.selectedRefs.interests),
      actions: sort(summary.selectedRefs.actions),
      worldStates: sort(summary.selectedRefs.worldStates),
    },
    provenanceRefs: sort(summary.provenanceRefs),
    trimReasons: sort(summary.trimReasons),
  };
}

export interface ContextSummaryDiff {
  field: string;
  oldValue: unknown;
  newValue: unknown;
}

export function compareContextSummaries(
  oldSummary: ContextCompareSummary,
  newSummary: ContextCompareSummary,
): { equal: boolean; differences: ContextSummaryDiff[] } {
  const a = canonicalSummary(oldSummary);
  const b = canonicalSummary(newSummary);
  const differences: ContextSummaryDiff[] = [];
  for (const key of Object.keys(a) as Array<keyof typeof a>) {
    const av = a[key];
    const bv = b[key];
    if (JSON.stringify(av) !== JSON.stringify(bv)) {
      differences.push({ field: key, oldValue: av, newValue: bv });
    }
  }
  return { equal: differences.length === 0, differences };
}
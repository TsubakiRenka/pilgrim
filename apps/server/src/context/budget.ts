import { estimateTokens } from '../llm/gateway.js';
import type {
  CognitiveContextSnapshot,
  ContextCompareSummary,
  SelectedRefs,
} from './types.js';

/** 按 token 预算裁剪文本；预算 <=0 时不返回内容（来源标签由调用方保留）。 */
export function clampToTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0) return '';
  const maxChars = maxTokens * 4;
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

export interface MandatoryBudgetPlan {
  mandatoryTokens: number;
  optionalBudget: number;
  mandatoryOverflow: boolean;
}

/**
 * 强制部分（系统策略、身份不变量、当前输入/任务触发指令）永不裁剪；
 * 若强制部分本身超过总预算，则记录 mandatoryOverflow 并把可选分区预算降为 0。
 */
export function computeMandatoryBudget(totalBudget: number, mandatoryTexts: string[]): MandatoryBudgetPlan {
  const budget = Math.max(0, Math.floor(totalBudget));
  const mandatoryTokens = mandatoryTexts.reduce((sum, text) => sum + estimateTokens(text ?? ''), 0);
  const mandatoryOverflow = mandatoryTokens > budget;
  return {
    mandatoryTokens,
    optionalBudget: mandatoryOverflow ? 0 : Math.max(0, budget - mandatoryTokens),
    mandatoryOverflow,
  };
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
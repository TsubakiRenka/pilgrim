import { createHash } from 'node:crypto';
import { AppError } from '../lib/errors.js';

export const KNOWLEDGE_RULE_VERSION = 'v03-d11-1';

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/** 规范化陈述文本：去首尾空白、压缩空白、统一小写 ASCII、去常见中英标点差异。 */
export function normalizeStatement(text: string): string {
  return text
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[\s]+/g, ' ')
    .replace(/[，,。.；;：:！!？?、"'“”‘’（）()【】\[\]《》<>]/g, '')
    .replace(/\s+/g, '');
}

/** 规范化 SPO；缺失时退回 statement，防冲突/重复误合并。 */
export function computeDedupeKey(input: {
  statement: string;
  subject?: string | null;
  predicate?: string | null;
  object?: unknown;
}): string {
  const s = input.subject ? normalizeStatement(input.subject) : '';
  const p = input.predicate ? normalizeStatement(input.predicate) : '';
  let o = '';
  if (input.object !== undefined && input.object !== null) {
    o = typeof input.object === 'string' ? normalizeStatement(input.object) : normalizeStatement(JSON.stringify(input.object));
  }
  const base = s && p ? `${s}|${p}|${o}` : normalizeStatement(input.statement);
  return `k:${sha256Hex(base).slice(0, 48)}`;
}

/** 规范化 URL：去 fragment、常见追踪参数、末尾斜杠、host 小写。 */
export function canonicalizeUrl(raw: string): string {
  try {
    const u = new URL(raw.trim());
    const drop = new Set([
      'utm_source',
      'utm_medium',
      'utm_campaign',
      'utm_term',
      'utm_content',
      'spm',
      'share_from',
      'share_token',
      'xsec_token',
      'xsec_source',
      'fbclid',
      'gclid',
    ]);
    const params = [...u.searchParams.entries()]
      .filter(([k]) => !drop.has(k.toLowerCase()))
      .sort(([a], [b]) => a.localeCompare(b));
    const search = params.length ? `?${new URLSearchParams(params).toString()}` : '';
    const path = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, '') : u.pathname;
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${path}${search}`;
  } catch {
    return raw.trim();
  }
}

/**
 * 独立性分组（D-11/K-05）：
 * - 同一规范化 URL 或 DOI 视为同组；
 * - 文件或无 URL 来源按内容 SHA-256 同组（同内容多副本不独立）；
 * - 无法判断时使用唯一来源组，明确不计为多个独立来源的只有同哈希/同 URL 情形。
 */
export function independenceGroupFor(source: {
  id: string;
  canonicalUrl?: string | null;
  platformSourceId?: string | null;
  contentHash?: string | null;
  rawObjectRef?: string | null;
}): string {
  // 内容哈希优先：不同域名的镜像转载（同正文）必须归入同一独立性组，不能误计独立证据（K-05）。
  if (source.contentHash) return `sha:${source.contentHash}`;
  const doi = source.canonicalUrl ? /doi\.org\/(10\.\S+)/i.exec(source.canonicalUrl)?.[1] : undefined;
  if (doi) return `doi:${doi.toLowerCase()}`;
  if (source.canonicalUrl) return `url:${sha256Hex(canonicalizeUrl(source.canonicalUrl)).slice(0, 32)}`;
  if (source.platformSourceId) return `platform:${source.platformSourceId}`;
  return `src:${source.id}`;
}

/** 证据 excerpt 哈希（截断到 1000 字符后哈希，空格归一）。 */
export function hashExcerpt(excerpt: string): string {
  return sha256Hex(excerpt.trim().replace(/\s+/g, ' ').slice(0, 1000));
}

export type KnowledgeStatus =
  | 'candidate'
  | 'supported'
  | 'validated'
  | 'conflicted'
  | 'superseded'
  | 'retracted'
  | 'archived';

export interface EvidenceLite {
  role: 'supports' | 'refutes' | 'qualifies' | 'context';
  independenceGroup?: string | null;
  /** D-11：来源 available（调用方先过滤）且 excerpt_hash 非空才可计入支持/反驳。 */
  excerptHash?: string | null;
}

function isCountableEvidence(e: EvidenceLite): boolean {
  return typeof e.excerptHash === 'string' && e.excerptHash.trim().length > 0;
}

export interface ValidationResult {
  status: KnowledgeStatus;
  independentSupportCount: number;
  independentRefuteCount: number;
  reason: string;
}

/**
 * D-11 确定性验证规则：
 * - 仅 candidate 可被验证为 supported / conflicted / archived；永不自动生成 validated（feature flag 关闭）。
 * - supported 要求至少 1 条 supports 证据，且没有 refutes 证据；
 * - supports 与 refutes 同时存在 → conflicted（双方证据保留）；
 * - 只有 refutes 证据、无 supports → conflicted（不能升 supported，也不自动撤回）；
 * - 无任何证据 → candidate。
 * 独立性：同一 independence_group 的支持证据只计 1 个独立来源。
 */
export function evaluateValidation(evidence: EvidenceLite[]): ValidationResult {
  const supportGroups = new Set<string>();
  const refuteGroups = new Set<string>();
  for (const e of evidence) {
    if (!isCountableEvidence(e)) continue;
    const g = e.independenceGroup || 'ungrouped';
    if (e.role === 'supports') supportGroups.add(g);
    if (e.role === 'refutes') refuteGroups.add(g);
  }
  const s = supportGroups.size;
  const r = refuteGroups.size;
  if (s === 0 && r === 0) {
    return {
      status: 'candidate',
      independentSupportCount: 0,
      independentRefuteCount: 0,
      reason: '尚无有效证据行',
    };
  }
  if (r > 0) {
    return {
      status: 'conflicted',
      independentSupportCount: s,
      independentRefuteCount: r,
      reason: '存在反驳证据，不能判定为 supported，保留冲突双方证据',
    };
  }
  return {
    status: 'supported',
    independentSupportCount: s,
    independentRefuteCount: 0,
    reason: '存在支持证据且没有反驳证据；仍需独立验证才可视为已验证事实',
  };
}

/** 来源删除后的知识项重算：无任何支持证据→retracted；仍有支持且存在反驳→conflicted；仅支持→supported。 */
export function recomputeAfterSourceDeletion(evidence: EvidenceLite[]): {
  status: KnowledgeStatus;
  independentSupportCount: number;
  independentRefuteCount: number;
} {
  const supportGroups = new Set<string>();
  const refuteGroups = new Set<string>();
  for (const e of evidence) {
    if (!isCountableEvidence(e)) continue;
    const g = e.independenceGroup || 'ungrouped';
    if (e.role === 'supports') supportGroups.add(g);
    if (e.role === 'refutes') refuteGroups.add(g);
  }
  if (supportGroups.size === 0) {
    return { status: 'retracted', independentSupportCount: 0, independentRefuteCount: refuteGroups.size };
  }
  if (refuteGroups.size > 0) {
    return { status: 'conflicted', independentSupportCount: supportGroups.size, independentRefuteCount: refuteGroups.size };
  }
  return { status: 'supported', independentSupportCount: supportGroups.size, independentRefuteCount: 0 };
}

/** 旧状态兼容 helper（测试避免 unused）。 */
export function countGroups(evidence: EvidenceLite[], role: EvidenceLite['role']): number {
  return new Set(evidence.filter((e) => e.role === role && isCountableEvidence(e)).map((e) => e.independenceGroup)).size;
}

const MANUAL_TRANSITIONS: Record<string, string[]> = {
  archive: ['candidate', 'supported', 'conflicted', 'superseded', 'validated'],
  retract: ['candidate', 'supported', 'conflicted', 'validated'],
  revalidate: ['candidate', 'supported', 'conflicted'],
  mark_conflict_resolved: ['conflicted'],
};

export type KnowledgeAction = keyof typeof MANUAL_TRANSITIONS;

export function assertAllowedManualAction(current: KnowledgeStatus, action: KnowledgeAction): void {
  if (action === 'revalidate' && current === 'validated') {
    throw new AppError('VALIDATION_ERROR', 'MVP 未开启 validated 自动验证，禁止通过重验升级为已验证事实');
  }
  const allowed = MANUAL_TRANSITIONS[action] ?? [];
  if (!allowed.includes(current)) {
    throw new AppError('KNOWLEDGE_INVALID_TRANSITION', `当前状态 ${current} 不允许执行动作 ${action}`);
  }
}

export function assertNeverValidatedTarget(target: string): void {
  if (target === 'validated') {
    throw new AppError('VALIDATION_ERROR', 'MVP 禁止将知识状态设置为 validated（未开启自动验证特性）');
  }
}

/** 解析并清洗抽取模型的 JSON（容忍 ```json 代码块包裹）。 */
export function parseJsonLoose(raw: string): unknown {
  const text = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = fenced ? fenced[1].trim() : text;
  try {
    return JSON.parse(candidate);
  } catch {
    const first = candidate.indexOf('{');
    const last = candidate.lastIndexOf('}');
    if (first >= 0 && last > first) {
      try {
        return JSON.parse(candidate.slice(first, last + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

/** 简易中英文关键词分词（用于无 embedding 时全文/关键词检索）。 */
export function tokenizeQuery(query: string): string[] {
  const q = query.normalize('NFKC').toLowerCase().trim();
  if (!q) return [];
  const tokens = new Set<string>();
  for (const part of q.split(/[\s,，。.;；:：!！?？/\\|()（）【】\[\]"'“”‘’]+/)) {
    if (!part) continue;
    tokens.add(part);
    // 中文连续片段补充 2-gram，改善无分词器时的召回；限制数量。
    if (/[\u4e00-\u9fff]/.test(part) && part.length > 2) {
      for (let i = 0; i < part.length - 1 && tokens.size < 24; i++) {
        tokens.add(part.slice(i, i + 2));
      }
    }
  }
  return [...tokens].slice(0, 16);
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}
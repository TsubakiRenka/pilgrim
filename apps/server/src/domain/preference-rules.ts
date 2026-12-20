import { sha256Hex } from '../lib/crypto.js';
import { isUuid } from '../lib/ids.js';
import { AppError } from '../lib/errors.js';

export const PREFERENCE_CATEGORIES = [
  'tone',
  'format',
  'timing',
  'topic',
  'boundary',
  'interaction',
  'other',
] as const;
export type PreferenceCategory = (typeof PREFERENCE_CATEGORIES)[number];

export const PREFERENCE_SCOPE_KINDS = ['global', 'conversation', 'occasion'] as const;
export type PreferenceScopeKind = (typeof PREFERENCE_SCOPE_KINDS)[number];

export const PREFERENCE_CONTEXT_MAX_ITEMS = 20;
export const PREFERENCE_CONTEXT_MAX_CHARS = 2000;

export interface PreferenceCandidate {
  id: string;
  profileId: string;
  profileKey?: string;
  versionNo: number;
  statement: string;
  normalizedClaims: string[];
  category: PreferenceCategory;
  scopeKind: PreferenceScopeKind;
  scopeKey: string | null;
  explicitRequest: boolean;
  sourceKind?: string;
  confidence?: number;
  createdAt: string;
  updatedAt: string;
  profileState: 'active' | 'retracted';
  versionStatus: 'active' | 'superseded' | 'retracted';
}

export interface PreferenceContextInput {
  conversationId?: string | null;
  conversationTitle?: string | null;
  latestUserText?: string | null;
}

export interface PreferencePreview {
  before: string | null;
  after: string;
}

/** NFKC + 小写 + 空白折叠；用于 profile key 与 occasion 匹配，不用于展示正文。 */
export function normalizePreferenceText(input: string): string {
  return input.normalize('NFKC').toLowerCase().replace(/[\s\u3000]+/g, ' ').trim();
}

export function normalizePreferenceStatement(raw: string): string {
  if (typeof raw !== 'string') throw AppError.validation('偏好表述必须是文本');
  const statement = raw.trim();
  if (statement.length < 1 || statement.length > 600) {
    throw AppError.validation('偏好表述长度必须在 1–600 字之间');
  }
  return statement;
}

export function normalizePreferenceCategory(raw: string): PreferenceCategory {
  if (!(PREFERENCE_CATEGORIES as readonly string[]).includes(raw)) {
    throw AppError.validation('不支持的偏好类别');
  }
  return raw as PreferenceCategory;
}

/**
 * 范围校验与规范化：
 * - global：scopeKey 必须省略/空，归一化为 null；
 * - conversation：scopeKey 必须是 UUID，小写化；
 * - occasion：scopeKey 是规范化场合词，1–100 字。
 */
export function normalizePreferenceScope(
  scopeKindRaw: string,
  scopeKeyRaw?: string | null,
): { scopeKind: PreferenceScopeKind; scopeKey: string | null } {
  if (!(PREFERENCE_SCOPE_KINDS as readonly string[]).includes(scopeKindRaw)) {
    throw AppError.validation('不支持的偏好范围类型');
  }
  const scopeKind = scopeKindRaw as PreferenceScopeKind;
  const raw = typeof scopeKeyRaw === 'string' ? scopeKeyRaw.trim() : '';
  if (scopeKind === 'global') {
    if (raw.length > 0) throw AppError.validation('global 范围不能指定 scopeKey');
    return { scopeKind, scopeKey: null };
  }
  if (!raw) throw AppError.validation('conversation/occasion 范围必须提供 scopeKey');
  if (scopeKind === 'conversation') {
    if (!isUuid(raw)) throw AppError.validation('conversation 范围的 scopeKey 必须是合法会话 ID');
    return { scopeKind, scopeKey: raw.toLowerCase() };
  }
  const normalized = normalizePreferenceText(raw);
  if (!normalized || normalized.length > 100) {
    throw AppError.validation('occasion 范围的场合词长度必须在 1–100 字之间');
  }
  return { scopeKind, scopeKey: normalized };
}

/** 稳定摘要 claims：按句/换行切分并规范化，去重保序。 */
export function normalizePreferenceClaims(statement: string): string[] {
  const raw = statement
    .split(/[。！？!?；;\n]+/)
    .map((s) => normalizePreferenceText(s))
    .filter(Boolean);
  const out: string[] = [];
  for (const part of raw.length > 0 ? raw : [normalizePreferenceText(statement)]) {
    if (part && !out.includes(part)) out.push(part);
    if (out.length >= 20) break;
  }
  return out;
}

/**
 * 偏好主题链 key：SHA-256(`pref-v1|<category>|<scope_kind>|<scope_key>|<规范化主题文本>`)。
 * 客户端不得直接提交 profile_key；服务端只使用本函数或已有 profile 的 key。
 */
export function computePreferenceProfileKey(input: {
  category: PreferenceCategory;
  scopeKind: PreferenceScopeKind;
  scopeKey: string | null;
  topicText: string;
}): string {
  const topic = normalizePreferenceText(input.topicText);
  if (!topic) throw AppError.validation('偏好主题文本不能为空');
  const canonical = [
    'pref-v1',
    input.category,
    input.scopeKind,
    input.scopeKey ?? '',
    topic,
  ].join('|');
  return sha256Hex(canonical);
}

/** 发生场合/会话匹配：NFKC/小写/空白折叠后包含完整词或全部 token。 */
export function occasionMatches(
  normalizedOccasion: string,
  conversationTitle?: string | null,
  latestUserText?: string | null,
): boolean {
  const word = normalizePreferenceText(normalizedOccasion);
  if (!word) return false;
  const haystack = normalizePreferenceText(`${conversationTitle ?? ''} ${latestUserText ?? ''}`);
  if (!haystack) return false;
  if (haystack.includes(word)) return true;
  const tokens = word.split(/[ ,，、/|]+/).filter(Boolean);
  return tokens.length > 1 && tokens.every((token) => haystack.includes(token));
}

export function preferenceScopeMatches(
  candidate: Pick<PreferenceCandidate, 'scopeKind' | 'scopeKey'>,
  ctx: PreferenceContextInput,
): boolean {
  if (candidate.scopeKind === 'global') return true;
  if (candidate.scopeKind === 'conversation') {
    return !!candidate.scopeKey && !!ctx.conversationId && candidate.scopeKey === ctx.conversationId;
  }
  return occasionMatches(candidate.scopeKey ?? '', ctx.conversationTitle, ctx.latestUserText);
}

function timeValue(value: string): number {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

/** 排序：明确请求优先，其次更新时间/创建时间新者优先，再按 profileId 稳定排序。 */
export function comparePreferenceCandidates(a: PreferenceCandidate, b: PreferenceCandidate): number {
  if (a.explicitRequest !== b.explicitRequest) return a.explicitRequest ? -1 : 1;
  const byUpdated = timeValue(b.updatedAt) - timeValue(a.updatedAt);
  if (byUpdated !== 0) return byUpdated;
  const byCreated = timeValue(b.createdAt) - timeValue(a.createdAt);
  if (byCreated !== 0) return byCreated;
  return a.profileId.localeCompare(b.profileId);
}

export function formatPreferenceLine(candidate: PreferenceCandidate): string {
  const scopeLabel =
    candidate.scopeKind === 'global'
      ? '全局'
      : candidate.scopeKind === 'conversation'
        ? `当前会话(${candidate.scopeKey ?? ''})`
        : `场合(${candidate.scopeKey ?? ''})`;
  const sourceLabel = candidate.explicitRequest ? '明确请求' : '反馈推断';
  return `- [${scopeLabel} | ${sourceLabel}] ${candidate.statement} [来源：preference:${candidate.id} | v${candidate.versionNo}]\n`;
}

/**
 * 纯函数：从候选中挑选可注入的当前偏好。
 * 只保留 profileState=active 且 versionStatus=active；按范围匹配、优先级排序，并执行 20 条/2000 字符上限。
 */
export function selectPreferencesForContext(
  candidates: PreferenceCandidate[],
  ctx: PreferenceContextInput,
  options: { maxItems?: number; maxChars?: number } = {},
): PreferenceCandidate[] {
  const maxItems = Math.max(1, Math.min(PREFERENCE_CONTEXT_MAX_ITEMS, options.maxItems ?? PREFERENCE_CONTEXT_MAX_ITEMS));
  const maxChars = Math.max(1, options.maxChars ?? PREFERENCE_CONTEXT_MAX_CHARS);
  const filtered = candidates
    .filter((c) => c.profileState === 'active' && c.versionStatus === 'active')
    .filter((c) => preferenceScopeMatches(c, ctx))
    .sort(comparePreferenceCandidates);
  const seenProfiles = new Set<string>();
  const out: PreferenceCandidate[] = [];
  let usedChars = 0;
  for (const c of filtered) {
    if (seenProfiles.has(c.profileId)) continue;
    const lineLen = formatPreferenceLine(c).length;
    if (out.length >= maxItems) break;
    if (usedChars + lineLen > maxChars) continue;
    seenProfiles.add(c.profileId);
    out.push(c);
    usedChars += lineLen;
  }
  return out;
}

export function renderPreferenceContextText(selected: PreferenceCandidate[]): string {
  return selected.map(formatPreferenceLine).join('');
}

export function preferencePreview(before: string | null | undefined, after: string): PreferencePreview {
  return { before: before ?? null, after };
}

export function nextPreferenceVersionNo(currentVersionNo: number): number {
  if (!Number.isInteger(currentVersionNo) || currentVersionNo < 0) {
    throw AppError.validation('偏好版本号非法');
  }
  return currentVersionNo + 1;
}

/** 明确请求保护：当前 active 是明确请求时，非明确请求不得覆盖。 */
export function canReplaceExplicitPreference(
  currentActiveExplicit: boolean | null | undefined,
  nextExplicit: boolean,
): boolean {
  return !(currentActiveExplicit === true && nextExplicit === false);
}

export function preferenceVersionStatusAfterApply(previous: string): 'superseded' | null {
  return previous === 'active' ? 'superseded' : null;
}

export function normalizePreferenceInput(input: {
  statement: string;
  category: string;
  scopeKind: string;
  scopeKey?: string | null;
}): {
  statement: string;
  category: PreferenceCategory;
  scopeKind: PreferenceScopeKind;
  scopeKey: string | null;
  normalizedClaims: string[];
} {
  const statement = normalizePreferenceStatement(input.statement);
  const category = normalizePreferenceCategory(input.category);
  const scope = normalizePreferenceScope(input.scopeKind, input.scopeKey);
  return {
    statement,
    category,
    scopeKind: scope.scopeKind,
    scopeKey: scope.scopeKey,
    normalizedClaims: normalizePreferenceClaims(statement),
  };
}
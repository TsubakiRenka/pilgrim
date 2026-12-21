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
  /** M15.1：场合/任务/附件等场景信息（不只靠标题词面）。 */
  sceneText?: string | null;
  hasImage?: boolean;
  scenario?: 'chat' | 'proactive_share' | 'photo_review' | 'repair' | 'other' | string;
}

const OCCASION_ALIAS_GROUPS: string[][] = [
  ['照片', '图片', '画面', '拍照', '摄影', '点评', '构图', '看图'],
  ['参数', '设置', '曝光', '光圈', '快门', 'iso', '焦距', '档位'],
  ['语音', '通话', '实时', '会话'],
];

const REPAIR_CONTEXT_RE = /(维修|修理|故障|检修|拆解|拆修|换零件|更换零件|不工作|不开机|返修)/;
const PHOTO_OCCASION_RE = /(照片|图片|画面|拍照|摄影|点评|构图|看图)/;

/** 根据本轮真实文本识别场景：只有文本明确出现摄影/看图/构图语义才进入 photo_review，有图本身不算。 */
export function detectPreferenceScenario(text?: string | null): 'repair' | 'photo_review' | 'chat' {
  const normalized = normalizePreferenceText(text ?? '');
  if (!normalized) return 'chat';
  if (REPAIR_CONTEXT_RE.test(normalized)) return 'repair';
  if (PHOTO_OCCASION_RE.test(normalized)) return 'photo_review';
  return 'chat';
}

/** 本轮临时覆盖：例如“这次只说参数”，仅影响本轮选择，不写入长期偏好。 */
export function detectTemporaryPreferenceOverride(latestUserText?: string | null): { active: boolean; kind: 'parameter_only' | null } {
  const text = normalizePreferenceText(latestUserText ?? '');
  if (!text) return { active: false, kind: null };
  if (/(这次|这轮|本次|这回).{0,8}(只|仅|先).{0,6}(说|讲|谈|聊|看|要).{0,6}(参数|设置|数值|曝光|光圈|快门)/.test(text)) {
    return { active: true, kind: 'parameter_only' };
  }
  return { active: false, kind: null };
}

function aliasGroupTokens(text: string): string[][] {
  const hay = normalizePreferenceText(text);
  return OCCASION_ALIAS_GROUPS.filter((group) => group.some((tok) => hay.includes(tok)));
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

/** 发生场合/会话匹配：NFKC/小写/空白折叠后包含完整词或全部 token，并支持场景/附件/同义组。 */
export function occasionMatches(
  normalizedOccasion: string,
  conversationTitle?: string | null,
  latestUserText?: string | null,
  sceneText?: string | null,
  opts?: { hasImage?: boolean; scenario?: string | null },
): boolean {
  const word = normalizePreferenceText(normalizedOccasion);
  if (!word) return false;
  const haystack = normalizePreferenceText(`${conversationTitle ?? ''} ${latestUserText ?? ''} ${sceneText ?? ''}`);
  if (!haystack) return false;
  const scenario = opts?.scenario ?? null;
  const wordGroups = aliasGroupTokens(word);
  const isPhotoWord = PHOTO_OCCASION_RE.test(word);
  const isPhotoGroup = wordGroups.some((g) => g[0] === '照片');
  // 器材维修/故障任务不套用照片点评类场合偏好，即使带图也不能误判为照片点评。
  if ((scenario === 'repair' || REPAIR_CONTEXT_RE.test(haystack)) && (isPhotoWord || isPhotoGroup)) return false;
  if (isPhotoWord) {
    // 照片/摄影类偏好只在明确照片点评场景或文本明确出现摄影语义时匹配；hasImage 只在 photo_review 场景下参与，
    // 不再因为“带图”或“分享”等泛词命中。
    const explicitPhotoContext = scenario === 'photo_review' || PHOTO_OCCASION_RE.test(haystack);
    if (!explicitPhotoContext) return false;
    if (haystack.includes(word)) return true;
    const hayGroups = aliasGroupTokens(haystack);
    if (hayGroups.some((g) => g[0] === '照片')) return true;
    // 只有明确 photo_review 场景（由本轮文本或主动场景识别得出）才让照片偏好命中；有图但普通聊天不会命中。
    return scenario === 'photo_review';
  }
  if (haystack.includes(word)) return true;
  const tokens = word.split(/[ ,，、/|]+/).filter(Boolean);
  if (tokens.length > 1 && tokens.every((token) => haystack.includes(token))) return true;
  // 同义组：场合词与场景落在同一语义组时适用（仅中文摄影/画面类，保持既有英文精确匹配）。
  if (wordGroups.length > 0) {
    const hayGroups = aliasGroupTokens(haystack);
    if (wordGroups.some((g) => hayGroups.includes(g))) return true;
  }
  return false;
}

export function preferenceScopeMatches(
  candidate: Pick<PreferenceCandidate, 'scopeKind' | 'scopeKey'>,
  ctx: PreferenceContextInput,
): boolean {
  if (candidate.scopeKind === 'global') return true;
  if (candidate.scopeKind === 'conversation') {
    return !!candidate.scopeKey && !!ctx.conversationId && candidate.scopeKey === ctx.conversationId;
  }
  return occasionMatches(candidate.scopeKey ?? '', ctx.conversationTitle, ctx.latestUserText, ctx.sceneText, {
    hasImage: ctx.hasImage,
    scenario: ctx.scenario,
  });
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
  const temporary = detectTemporaryPreferenceOverride(ctx.latestUserText);
  const filtered = candidates
    .filter((c) => c.profileState === 'active' && c.versionStatus === 'active')
    .filter((c) => preferenceScopeMatches(c, ctx))
    // “这次只说参数”：仅本轮压制“先谈氛围/少谈参数”类场合偏好，不改长期记录。
    .filter((c) => !(temporary.active && c.scopeKind === 'occasion' && /(氛围|感受|参数|先谈)/.test(c.statement)))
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
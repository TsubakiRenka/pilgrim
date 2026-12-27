/**
 * M15.5.2 FIX-050~055：记忆质量、语义类型、去重/合并辅助、主体视角表达与历史质量审计。
 * 本模块只做确定性纯函数与只读审计，不调用模型、不修改数据；所有合并/晋升仍走既有记忆服务与显式用户确认。
 */
import { query } from '../db/pool.js';

export const SEMANTIC_KINDS = [
  'objective_fact',
  'user_statement',
  'behavior_observation',
  'agent_inference',
  'user_preference',
  'agent_preference',
  'mutual_agreement',
  'shared_experience',
  'agent_experience',
  'user_experience',
  'third_party_report',
  'unknown',
] as const;
export type SemanticKind = (typeof SEMANTIC_KINDS)[number];

export type SubjectRole = 'owner' | 'agent' | 'third_party' | 'joint' | 'unknown';

export const SEMANTIC_KIND_LABELS: Record<SemanticKind, string> = {
  objective_fact: '客观事实',
  user_statement: '用户明确陈述',
  behavior_observation: '行为观察',
  agent_inference: '主体推断',
  user_preference: '用户偏好',
  agent_preference: '主体自身偏好',
  mutual_agreement: '双方明确约定',
  shared_experience: '实际发生的共同经历',
  agent_experience: '主体自身经历',
  user_experience: '用户个人经历',
  third_party_report: '第三方转述/听闻',
  unknown: '未分类（需人工确认）',
};

export type LongTermValue =
  | 'temporary_chitchat'
  | 'short_term_context'
  | 'important_experience'
  | 'stable_preference'
  | 'identity_fact'
  | 'relationship_agreement'
  | 'long_term_cognition';

export const LONG_TERM_VALUE_LABELS: Record<LongTermValue, string> = {
  temporary_chitchat: '临时闲聊/玩笑',
  short_term_context: '短期情境',
  important_experience: '重要经历',
  stable_preference: '稳定偏好',
  identity_fact: '身份事实',
  relationship_agreement: '关系约定',
  long_term_cognition: '长期认知',
};

const LONG_TERM_VALUES = Object.keys(LONG_TERM_VALUE_LABELS) as LongTermValue[];

export function isSemanticKind(value: unknown): value is SemanticKind {
  return typeof value === 'string' && (SEMANTIC_KINDS as readonly string[]).includes(value);
}

export function semanticKindLabel(kind: string | null | undefined): string {
  return SEMANTIC_KIND_LABELS[(isSemanticKind(kind) ? kind : 'unknown') as SemanticKind];
}

const HYPNOTIC_OR_JOKE_RE = /(开玩笑|开个玩笑|逗你|逗你的|玩笑|调侃|整活|玩梗|假装|要是你|假如你|假设|如果.*就|做梦|梦里|剧情|角色扮演|Cosplay|cosplay|随口说说|随便说说|气话|不是真的|别当真|测试一下)/;
const SERIOUS_MARKER_RE = /(说真的|认真地说|认真的|不是玩笑|正式约定|正式说|明确约定|说定了|约定好)/;
const TEMP_MOOD_RE = /(今天好累|今天好烦|今天心情|这一刻|刚才有点|现在有点|暂时|先这样|今晚|今天不想)/;
const LONG_TERM_MARKER_RE = /(我一直|我平时|我通常|我习惯|我经常|我总是|我从不|我讨厌|我喜欢|我爱吃|我不爱吃|我的生日|我住在|我在.*工作|我的职业|我是做|我决定|我打算长期|以后都|每天|每周|每年|约定|说好|以后一起|长期|性格|价值观)/;
const INFERENCE_MARKER_RE = /(说明(用户|他|她|对方)?|意味着|暗示|可见|显然|其实(用户|他|她)?|内心|心理动机|动机是|之所以|大概是因为|应该是因为|推测|猜测|想必)/;
const INFERENCE_LOVE_RE = /(喜欢我|爱上我|爱我|依赖我|在乎我|离不开我|信任我)/;
const EXPLICIT_SPEECH_RE = /(说|告诉|表示|明确|承认|表达|提到|问)/;
const AGREEMENT_RE = /(约定|说好|说定了|商量好|一致同意|双方同意|以后一起|每周一起|每周日一起|一起去|互相承诺|承诺彼此)/;
const SHARED_EXPERIENCE_RE = /(我们一起|我们俩|我和.*一起|我们去了|我们看过|我们吃过|共同经历|那天我们)/;
const IDENTITY_FACT_RE = /(住在|来自|生日是|出生|职业是|工作在|就职于|名字叫|全名|年龄是|养了.*(猫|狗)|家里有|我是.{0,8}(师|工程师|医生|老师|学生|程序员|设计师|作家|记者|律师|护士|厨师|司机|研究员|顾问|经理|导演|编辑|画家|演员|歌手))/;
const STABLE_PREFERENCE_RE = /(喜欢|不喜欢|讨厌|爱吃|不爱吃|偏爱|偏好|习惯|过敏|忌口|口味|喜欢听|喜欢看|喜欢玩)/;
const BEHAVIOR_RE = /(邀请|去了|来了|吃了|喝了|看了|买了|送了|见面|打电话|发消息|约我|约会|做了|参加了|报名了|准备了)/;
const OBJECTIVE_FACT_RE = /(住在|生日|职业|工作|地址|电话|型号|价格|日期|时间|公司|学校|专业|身高|体重|年龄)/;
const THIRD_PARTY_HEARSAY_RE = /(朋友|同事|家人|父母|老板|同学|室友|那个人|别人|有人|他|她).{0,6}(说|提到|告诉我|跟我说|听说|转述)|听说.{0,8}(他|她|朋友|同事|别人)/;
const GREETING_ONLY_RE = /^(在吗|你好|嗨|hi|hello|早安|早上好|午安|晚安|谢谢|感谢|好的|好吧|嗯嗯?|哦|ok|okay|收到|知道了|哈哈+|嘿嘿+)[！!。.？?~～\s]*$/i;

export function normalizeCompareText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。！？、；：,.!?;:"'“”‘’()（）\[\]【】]/g, '')
    .replace(/^(用户|主人|对方|ai助手|助手|伙伴|我记得)/, '')
    .replace(/(非常|特别|真的|比较|挺|蛮|很|一直|平时|通常|经常|总是|也|都|其实)/g, '')
    .replace(/(吧|呢|啊|呀|哦|嘛|啦)$/g, '')
    .trim();
}

function bigrams(text: string): Set<string> {
  const out = new Set<string>();
  if (text.length === 1) out.add(text);
  for (let i = 0; i < text.length - 1; i += 1) out.add(text.slice(i, i + 2));
  return out;
}

/** 文本相似度（0..1）：规范化后的字符 bigram Jaccard；不使用模型或外部 embedding。 */
export function memorySimilarity(a: string, b: string): number {
  const na = normalizeCompareText(a);
  const nb = normalizeCompareText(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const A = bigrams(na);
  const B = bigrams(nb);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter += 1;
  const bigramJaccard = inter / (A.size + B.size - inter);
  // 中文短句常插入“手冲/每周”等修饰词；加入单字包含度，避免因插入词导致 bigram 断裂而漏掉近似重复。
  const charsA = new Set(na.split(''));
  const charsB = new Set(nb.split(''));
  let charInter = 0;
  for (const ch of charsA) if (charsB.has(ch)) charInter += 1;
  const containment = charInter / Math.min(charsA.size, charsB.size);
  return Math.max(bigramJaccard, 0.5 * bigramJaccard + 0.5 * containment);
}

function numericTokens(text: string): string[] {
  return (String(text).match(/\d+(?:\.\d+)?/g) ?? []).sort();
}

const NEGATION_RE = /(不|没|别|讨厌|厌恶|不再|拒绝|停止|从不|忌口|过敏)/;
const NON_NEGATION_IDIOM_RE = /(好不好|行不行|能不能|是不是|对不对|要不要|可不可以|没问题|不错|不用谢|不客气|不好意思|差不多)/g;
const UNCERTAINTY_RE = /(可能|大概|似乎|好像|也许|或许|不确定|怀疑|猜测)/;
const UNILATERAL_WISH_RE = /(好不好|可以吗|行不行|能不能|行吗|好吗)[？?]?$|^(我想|我希望|要是能|如果能)/;

function hasSubstantiveNegation(text: string): boolean {
  return NEGATION_RE.test(String(text ?? '').replace(NON_NEGATION_IDIOM_RE, ''));
}

const VALID_SUBJECT_ROLES = new Set<SubjectRole>(['owner', 'agent', 'third_party', 'joint', 'unknown']);

function asSubjectRole(v: unknown): SubjectRole {
  return typeof v === 'string' && VALID_SUBJECT_ROLES.has(v as SubjectRole) ? (v as SubjectRole) : 'unknown';
}

/** B-10/B-11：将主体/说话人/行动者编码至现有 provenance_processing JSONB 字段（零迁移兼容旧数据）。 */
export function encodeAttributionTags(input: {
  subjectRole?: SubjectRole;
  speakerRole?: SubjectRole;
  actorRole?: SubjectRole;
  existing?: unknown;
}): string[] {
  const base = Array.isArray(input.existing)
    ? input.existing.filter((x): x is string => typeof x === 'string' && !/^(subject|speaker|actor):/.test(x))
    : [];
  const subj = asSubjectRole(input.subjectRole);
  const spk = asSubjectRole(input.speakerRole);
  const act = asSubjectRole(input.actorRole);
  return [...base, `subject:${subj}`, `speaker:${spk}`, `actor:${act}`];
}

/** B-10/B-11：从现有 provenance_processing JSONB 读取归属信息；旧记录无标签时默认 unknown（不默认归到 agent）。 */
export function extractAttributionFromProcessing(processing: unknown): {
  subjectRole: SubjectRole;
  speakerRole: SubjectRole;
  actorRole: SubjectRole;
} {
  let subjectRole: SubjectRole = 'unknown';
  let speakerRole: SubjectRole = 'unknown';
  let actorRole: SubjectRole = 'unknown';
  if (Array.isArray(processing)) {
    for (const item of processing) {
      if (typeof item !== 'string') continue;
      if (item.startsWith('subject:')) subjectRole = asSubjectRole(item.slice(8));
      else if (item.startsWith('speaker:')) speakerRole = asSubjectRole(item.slice(8));
      else if (item.startsWith('actor:')) actorRole = asSubjectRole(item.slice(6));
    }
  }
  return { subjectRole, speakerRole, actorRole };
}

/**
 * 第一人称消歧（B-10/B-11）：
 * 必须先依据消息 role 确定 speakerRole，再结合句意识别实际 actor；
 * 绝不能仅凭句子中的“我”盲目判定为主人或伙伴。
 */
export function detectSubjectRole(text: string, speakerRole?: SubjectRole): SubjectRole {
  const t = String(text ?? '').trim();
  if (THIRD_PARTY_HEARSAY_RE.test(t) || /^(他|她|朋友|同事|家人|父母|老板|同学|室友|那个人)/.test(t)) return 'third_party';
  if (/^(我们|我们俩|我和你|你和我|双方|彼此)/.test(t)) return 'joint';
  if (/^(助手|ai助手|伙伴|彼方|我方)/i.test(t)) return 'agent';
  if (/^(用户|主人)/.test(t)) return 'owner';
  if (/^我/.test(t)) {
    if (speakerRole === 'agent') return 'agent';
    if (speakerRole === 'owner') return 'owner';
    return 'unknown';
  }
  return 'unknown';
}

export type MemoryOverlap = 'duplicate' | 'near_duplicate' | 'conflict' | 'distinct';

/**
 * FIX-051 + F016 判定：
 * - 保留否定极性、不确定语气与主语角色差异，绝不把"可能喜欢"合并进"确定喜欢"，也不把"他喜欢"合并进"用户喜欢"；
 * - 规范化后完全一致（或相似度≥0.94）且极性/确定性/主语一致 → duplicate；
 * - 同语义类别且相似度≥0.70、极性/确定性/主语一致 → near_duplicate；
 * - 一方否定另一方肯定且同主语 → conflict；
 * - 其余 → distinct。
 */
export function classifyMemoryOverlap(
  a: string,
  b: string,
  opts: { sameSemanticKind?: boolean; sameScope?: boolean } = {},
): { overlap: MemoryOverlap; similarity: number } {
  const similarity = memorySimilarity(a, b);
  const na = normalizeCompareText(a);
  const nb = normalizeCompareText(b);
  if (!na || !nb) return { overlap: 'distinct', similarity };
  const subjA = detectSubjectRole(a);
  const subjB = detectSubjectRole(b);
  if (subjA !== 'unknown' && subjB !== 'unknown' && subjA !== subjB) {
    return { overlap: 'distinct', similarity };
  }
  const negDiff = hasSubstantiveNegation(a) !== hasSubstantiveNegation(b);
  const uncDiff = UNCERTAINTY_RE.test(a) !== UNCERTAINTY_RE.test(b);
  const numA = numericTokens(na);
  const numB = numericTokens(nb);
  const numericConflict = (numA.length > 0 || numB.length > 0) && numA.join(',') !== numB.join(',');
  if (na === nb && !negDiff && !uncDiff) return { overlap: 'duplicate', similarity };
  if (similarity >= 0.94 && !negDiff && !uncDiff && !numericConflict) return { overlap: 'duplicate', similarity };
  if (similarity >= 0.62 && negDiff) return { overlap: 'conflict', similarity };
  if (uncDiff || numericConflict) return { overlap: 'distinct', similarity };
  const scopeOk = opts.sameScope !== false;
  const kindOk = opts.sameSemanticKind !== false;
  if (scopeOk && kindOk && similarity >= 0.7 && !negDiff) return { overlap: 'near_duplicate', similarity };
  return { overlap: 'distinct', similarity };
}

/**
 * 把混合记录拆成客观/行为事实与主体推断。
 * 推断片段不会被保存为已确认事实；拆分只做分句，不增加原文没有的信息。
 */
export function splitFactAndInference(content: string): { facts: string[]; inferences: string[] } {
  const clauses: string[] = [];
  let buf = '';
  let quoteDepth = 0;
  for (const ch of content) {
    buf += ch;
    if (ch === '“' || ch === '「' || ch === '『') quoteDepth += 1;
    else if ((ch === '”' || ch === '」' || ch === '』') && quoteDepth > 0) quoteDepth -= 1;
    if (quoteDepth === 0 && /[，,。；;！!？?]/.test(ch)) {
      const t = buf.trim();
      if (t) clauses.push(t);
      buf = '';
    }
  }
  const tail = buf.trim();
  if (tail) clauses.push(tail);
  const facts: string[] = [];
  const inferences: string[] = [];
  for (const clause of clauses) {
    const clean = clause.trim();
    if (!clean.replace(/[，,。；;！!？?]/g, '')) continue;
    if (INFERENCE_MARKER_RE.test(clean) || (INFERENCE_LOVE_RE.test(clean) && !EXPLICIT_SPEECH_RE.test(clean))) {
      inferences.push(clean);
    } else {
      facts.push(clean);
    }
  }
  const tidy = (s: string) => s.replace(/[，,；;]+$/g, '').trim();
  if (facts.length > 0 && inferences.length === 0) return { facts: [tidy(content)], inferences: [] };
  if (facts.length === 0) return { facts: [], inferences: [tidy(content)] };
  return { facts: facts.map(tidy).filter(Boolean), inferences: inferences.map(tidy).filter(Boolean) };
}

export function inferSemanticKind(input: {
  content: string;
  memoryType?: string | null;
  provenanceType?: string | null;
  explicit?: unknown;
}): SemanticKind {
  if (isSemanticKind(input.explicit)) return input.explicit;
  const content = input.content ?? '';
  const memoryType = String(input.memoryType ?? '');
  const provenance = String(input.provenanceType ?? '');
  if (['agent_inference', 'inference', 'model_generated'].includes(provenance)) return 'agent_inference';
  if (INFERENCE_MARKER_RE.test(content) || (INFERENCE_LOVE_RE.test(content) && !EXPLICIT_SPEECH_RE.test(content) && memoryType === 'relationship')) {
    return 'agent_inference';
  }
  if (THIRD_PARTY_HEARSAY_RE.test(content)) return 'third_party_report';
  if (provenance === 'agent_experience') return memoryType === 'preference' ? 'agent_preference' : 'agent_experience';
  if (AGREEMENT_RE.test(content) && /(我们|一起|双方|彼此)/.test(content)) return 'mutual_agreement';
  if (SHARED_EXPERIENCE_RE.test(content)) return 'shared_experience';
  if (IDENTITY_FACT_RE.test(content) || OBJECTIVE_FACT_RE.test(content)) return 'objective_fact';
  if (STABLE_PREFERENCE_RE.test(content)) {
    if (/(助手|ai|伙伴).*(喜欢|偏好|讨厌)/i.test(content)) return 'agent_preference';
    return 'user_preference';
  }
  if (memoryType === 'relationship') return 'user_statement';
  if (memoryType === 'preference') {
    if (/(助手|ai|伙伴).*(喜欢|偏好|讨厌)/i.test(content)) return 'agent_preference';
    return 'user_preference';
  }
  if (BEHAVIOR_RE.test(content)) return 'behavior_observation';
  if (memoryType === 'diary' || memoryType === 'episodic') return 'user_experience';
  if (memoryType === 'semantic') return 'unknown';
  return 'user_statement';
}

/** B-06：只读旧数据重分类预览（不写库、不覆盖/删除历史记忆）。 */
export function previewMemoryReclassification(
  records: Array<{ id: string; content: string; memoryType?: string | null; semanticKind?: string | null; provenanceType?: string | null }>,
): Array<{ id: string; currentKind: string; suggestedKind: SemanticKind; subjectRole: SubjectRole; changed: boolean }> {
  return records.map((r) => {
    const currentKind = String(r.semanticKind ?? 'unknown');
    const suggestedKind = inferSemanticKind({
      content: r.content,
      memoryType: r.memoryType,
      provenanceType: r.provenanceType,
    });
    return {
      id: r.id,
      currentKind,
      suggestedKind,
      subjectRole: detectSubjectRole(r.content),
      changed: currentKind !== suggestedKind,
    };
  });
}

export function classifyLongTermValue(input: {
  content: string;
  memoryType?: string | null;
  semanticKind?: SemanticKind;
  explicit?: unknown;
}): LongTermValue {
  const content = input.content ?? '';
  if (input.semanticKind === 'mutual_agreement') return 'relationship_agreement';
  if (input.semanticKind === 'shared_experience' || input.semanticKind === 'agent_experience' || input.memoryType === 'episodic' || input.memoryType === 'diary') {
    return LONG_TERM_MARKER_RE.test(content) || /(重要|第一次|终于|纪念|生日|毕业|婚礼|旅行|一起)/.test(content)
      ? 'important_experience'
      : 'short_term_context';
  }
  if (HYPNOTIC_OR_JOKE_RE.test(content) && !SERIOUS_MARKER_RE.test(content)) return 'temporary_chitchat';
  if (TEMP_MOOD_RE.test(content) && !LONG_TERM_MARKER_RE.test(content)) return 'temporary_chitchat';
  if (IDENTITY_FACT_RE.test(content) || input.semanticKind === 'objective_fact') return 'identity_fact';
  if (input.semanticKind === 'user_preference' || input.semanticKind === 'agent_preference' || STABLE_PREFERENCE_RE.test(content)) return 'stable_preference';
  if (/(我认为|我觉得|相信|价值观|世界观|人生|长期|打算|规划|决定)/.test(content)) return 'long_term_cognition';
  if (input.semanticKind === 'agent_inference' || input.semanticKind === 'unknown') return 'short_term_context';
  if (typeof input.explicit === 'string' && (LONG_TERM_VALUES as string[]).includes(input.explicit)) {
    // 模型给出的分类只作参考；没有确定性长期线索时仍按短期处理。
    if (input.explicit === 'identity_fact' || input.explicit === 'stable_preference' || input.explicit === 'long_term_cognition') return input.explicit;
  }
  return LONG_TERM_MARKER_RE.test(content) ? 'long_term_cognition' : 'short_term_context';
}

function normalizeForQuote(text: string): string {
  return String(text ?? '').toLowerCase().replace(/[\s\u3000]+/g, '').replace(/[，。！？、；：,.!?;:"'“”‘’()（）\[\]【】…—\-]/g, '');
}

/** 校验模型给出的引文是否确实出现在本轮新增 transcript 中（防止凭空编造断言者）。 */
export function isEvidenceQuoteInTranscript(quote: string | null | undefined, transcript: string): boolean {
  const q = normalizeForQuote(quote ?? '');
  if (q.length < 4) return false;
  const t = normalizeForQuote(transcript);
  return t.includes(q);
}

export interface MemoryDraftAssessment {
  accept: boolean;
  reason: string;
  semanticKind: SemanticKind;
  longTermValue: LongTermValue;
  formal: boolean;
  subjectRole: SubjectRole;
  speakerRole: SubjectRole;
  actorRole: SubjectRole;
  provenanceType: 'user_assertion' | 'direct_observation' | 'agent_inference';
  provenanceSource: 'user_input' | 'system_generated';
  epistemicStatus: 'asserted' | 'observed' | 'extracted' | 'inferred';
  confidence: number;
}

/**
 * FIX-050：长期价值/玩笑/临时情绪/推断/单方面关系表达的质量闸门。
 * - 普通玩笑、临时情绪、问候不固化；
 * - 推断、第三方转述只以候选保存并显式标记不确定；
 * - 只有有本轮引文支持、非转写推断、明确长期价值的客观陈述/偏好/双方约定才可直接成为正式记忆；
 * - 不依赖模型自报置信度做晋升；模型 confidence 仅取保守上限。
 */
export function assessMemoryDraft(input: {
  content: string;
  memoryType: string;
  semanticKind?: unknown;
  longTermValue?: unknown;
  evidenceQuote?: string | null;
  sourceText?: string | null;
  speakerRole?: SubjectRole;
  provenanceType?: string | null;
  quoteVerified?: boolean;
  explicitAgreement?: boolean;
  fromTranscriptionOrInference?: boolean;
}): MemoryDraftAssessment {
  const content = String(input.content ?? '').trim();
  const memoryType = String(input.memoryType ?? 'semantic');
  let semanticKind = inferSemanticKind({ content, memoryType, provenanceType: input.provenanceType, explicit: input.semanticKind });
  const longTermValue = classifyLongTermValue({ content, memoryType, semanticKind, explicit: input.longTermValue });
  const speakerRole: SubjectRole = input.speakerRole ?? (input.provenanceType === 'agent_experience' ? 'agent' : input.provenanceType === 'user_assertion' ? 'owner' : 'unknown');
  const detectedSubject = detectSubjectRole(content, speakerRole);
  const subjectRole: SubjectRole = semanticKind === 'third_party_report'
    ? 'third_party'
    : semanticKind === 'shared_experience' || semanticKind === 'mutual_agreement'
      ? 'joint'
      : detectedSubject;
  const actorRole: SubjectRole = subjectRole;
  const base = {
    accept: false,
    reason: 'not_assessed',
    semanticKind,
    longTermValue,
    formal: false,
    subjectRole,
    speakerRole,
    actorRole,
    provenanceType: 'agent_inference' as const,
    provenanceSource: 'system_generated' as const,
    epistemicStatus: 'extracted' as const,
    confidence: 0.4,
  };
  if (!content || content.length < 3) return { ...base, reason: 'empty_or_too_short' };
  if (GREETING_ONLY_RE.test(content)) return { ...base, reason: 'greeting_or_acknowledgement' };
  const quoteText = String(input.evidenceQuote ?? input.sourceText ?? '').trim();
  const joke = (HYPNOTIC_OR_JOKE_RE.test(content) && !SERIOUS_MARKER_RE.test(content))
    || (quoteText.length > 0 && HYPNOTIC_OR_JOKE_RE.test(quoteText) && !SERIOUS_MARKER_RE.test(quoteText));
  if (joke) return { ...base, semanticKind, longTermValue: 'temporary_chitchat', reason: 'joke_or_hypothetical_not_long_term' };
  // B-07/B-10：第三方转述/听闻永不直接晋升正式事实，仅保留候选供参考。
  if (semanticKind === 'third_party_report') {
    return { ...base, accept: true, reason: 'third_party_hearsay_candidate_only', semanticKind, provenanceType: 'agent_inference', provenanceSource: 'system_generated', epistemicStatus: 'extracted', confidence: 0.35 };
  }
  // B-12：共同经历必须有双方参与依据（原文/引文含共同参与标记），否则禁止晋升为正式共同经历。
  if (semanticKind === 'shared_experience' && quoteText.length > 0 && !SHARED_EXPERIENCE_RE.test(quoteText) && !/(一起|双方|我们俩|和你|跟我)/.test(quoteText)) {
    return { ...base, accept: true, reason: 'shared_experience_requires_mutual_evidence', semanticKind: 'user_experience', subjectRole: 'owner', actorRole: 'owner', provenanceType: 'agent_inference', provenanceSource: 'system_generated', epistemicStatus: 'extracted', confidence: 0.35 };
  }
  // F013：引文与草稿的否定极性必须一致（如原话“我不喜欢咖啡”而草稿提取为“用户喜欢咖啡”时禁止晋升为正式记忆）。
  const quotePolarityConflict = quoteText.length > 0 && (hasSubstantiveNegation(content) !== hasSubstantiveNegation(quoteText));
  const quoteValidated = input.quoteVerified === true && !quotePolarityConflict;
  if (semanticKind === 'agent_inference') {
    return { ...base, accept: true, reason: 'inference_candidate_requires_confirmation', semanticKind, provenanceType: 'agent_inference', provenanceSource: 'system_generated', epistemicStatus: 'inferred', confidence: 0.3 };
  }
  const oneSidedRelationship =
    memoryType === 'relationship' && semanticKind !== 'mutual_agreement' && !(input.explicitAgreement === true && AGREEMENT_RE.test(content) && /(我们|一起|双方|彼此)/.test(content));
  if (oneSidedRelationship) {
    return { ...base, accept: true, reason: 'one_sided_relationship_statement_candidate_only', semanticKind, provenanceType: 'agent_inference', provenanceSource: 'system_generated', epistemicStatus: 'extracted', confidence: 0.35 };
  }
  if (longTermValue === 'temporary_chitchat' || longTermValue === 'short_term_context') {
    // 临时情境允许作为候选供当前话题参考，但不作为正式记忆，也不因模型声称重要而晋升。
    if (/(可能|似乎|好像|大概)/.test(content)) {
      return { ...base, accept: true, reason: 'provisional_short_term_or_inference', semanticKind: 'agent_inference', provenanceType: 'agent_inference', provenanceSource: 'system_generated', epistemicStatus: 'inferred', confidence: 0.35 };
    }
    return { ...base, accept: false, reason: `not_long_term:${longTermValue}` };
  }
  if (input.fromTranscriptionOrInference) {
    return { ...base, accept: true, reason: 'transcription_or_inferred_only_candidate', semanticKind: 'agent_inference', provenanceType: 'agent_inference', provenanceSource: 'system_generated', epistemicStatus: 'inferred', confidence: 0.3 };
  }
  const formalKinds: SemanticKind[] = ['objective_fact', 'user_statement', 'user_preference', 'mutual_agreement', 'shared_experience'];
  const canFormalByKind = formalKinds.includes(semanticKind) || (semanticKind === 'behavior_observation' && longTermValue === 'important_experience');
  if (canFormalByKind && quoteValidated) {
    // F014：明确约定必须是双方明确达成，单方试探问句或未确认愿望（即使模型误标 explicitAgreement=true）不得晋升正式约定。
    const unilateralQuote = quoteText.length > 0 && UNILATERAL_WISH_RE.test(quoteText) && !/(说好|说定了|约定好|同意|答应|没问题)/.test(quoteText);
    if (semanticKind === 'mutual_agreement' && (!(input.explicitAgreement === true && AGREEMENT_RE.test(content) && /(我们|一起|双方|彼此)/.test(content)) || unilateralQuote)) {
      return { ...base, accept: true, reason: 'agreement_needs_both_parties_candidate', semanticKind: 'user_statement', provenanceType: 'agent_inference', provenanceSource: 'system_generated', epistemicStatus: 'extracted', confidence: 0.35 };
    }
    const epistemic = semanticKind === 'behavior_observation' || semanticKind === 'shared_experience' ? 'observed' : 'asserted';
    return {
      accept: true,
      reason: 'explicit_long_term_value_with_quote',
      semanticKind,
      longTermValue: semanticKind === 'mutual_agreement' ? 'relationship_agreement' : longTermValue,
      formal: true,
      subjectRole,
      speakerRole,
      actorRole,
      provenanceType: semanticKind === 'behavior_observation' || semanticKind === 'shared_experience' ? 'direct_observation' : 'user_assertion',
      provenanceSource: 'user_input',
      epistemicStatus: epistemic,
      confidence: 0.86,
    };
  }
  return {
    ...base,
    accept: true,
    reason: quotePolarityConflict
      ? 'quote_polarity_mismatch_candidate'
      : input.quoteVerified === true ? 'no_formal_eligibility_candidate' : 'quote_missing_or_unverified_candidate',
    semanticKind,
    provenanceType: 'agent_inference',
    provenanceSource: 'system_generated',
    epistemicStatus: semanticKind === 'behavior_observation' ? 'observed' : 'extracted',
    confidence: 0.4,
  };
}

function replacePerspectiveSubjects(text: string): string {
  return text
    .replace(/用户|主人|对方/g, '你')
    .replace(/AI助手|ai助手|人工智能助手|助手/g, '我')
    .replace(/伙伴/g, '我');
}

function stripTrailingPunct(text: string): string {
  return text.replace(/[。.!！]+$/g, '').trim();
}

/**
 * FIX-055：为主体外显/前端提供自然第一人称表达。
 * 纯模板 + 主语替换，不调用模型，不引入原始记录之外经历/感受/判断。
 */
export function renderFirstPersonMemory(input: {
  content: string;
  semanticKind?: string | null;
  status?: string | null;
  provenanceType?: string | null;
}): string {
  const raw = String(input.content ?? '').trim();
  if (!raw) return '';
  const kind = isSemanticKind(input.semanticKind)
    ? input.semanticKind
    : inferSemanticKind({ content: raw, provenanceType: input.provenanceType });
  const body = stripTrailingPunct(replacePerspectiveSubjects(raw));
  let text: string;
  if (kind === 'agent_inference') {
    const cleaned = body.replace(/^(说明|意味着|暗示|可见|显然)[，,]?/, '');
    text = `我推测${cleaned}（尚未确认，仅是推测）`;
  } else if (kind === 'mutual_agreement') {
    const cleaned = body.replace(/^(我们|双方|彼此)?(已经)?(明确)?(约定|说好|说定了)[：:，,]?/, '');
    text = `我们约定：${cleaned || body}`;
  } else if (kind === 'shared_experience' || kind === 'agent_experience') {
    text = /^(我|我们)/.test(body) ? `我记得${body}` : `我记得，${body}`;
  } else if (kind === 'user_preference' || kind === 'user_statement' || kind === 'objective_fact' || kind === 'behavior_observation') {
    text = /^你/.test(body) ? `我记得${body}` : `我记得，${body}`;
  } else {
    text = `我记得：${body}`;
  }
  if (input.status === 'candidate') text += '（待确认，尚未成为正式记忆）';
  else if (input.status === 'conflicted') text += '（与其他记忆存在冲突，尚未确认）';
  else if (input.status === 'retracted') text += '（已撤回）';
  else if (input.status === 'superseded') text += '（已被后续记忆替代）';
  return text;
}

export function memoryUncertainty(status: string | null | undefined): 'confirmed' | 'unconfirmed' | 'conflicted' | 'historical' {
  const s = String(status ?? '');
  if (s === 'candidate') return 'unconfirmed';
  if (s === 'conflicted') return 'conflicted';
  if (s === 'retracted' || s === 'superseded' || s === 'tombstoned') return 'historical';
  return 'confirmed';
}

export function memoryStatusLabel(status: string | null | undefined): string {
  switch (String(status ?? '')) {
    case 'active': return '已确认';
    case 'validated': return '已确认';
    case 'candidate': return '待确认候选';
    case 'conflicted': return '冲突待确认';
    case 'retracted': return '已撤回';
    case 'superseded': return '已被替代';
    case 'tombstoned': return '已删除';
    default: return String(status ?? '未知');
  }
}

export interface MemoryQualityAuditRow {
  id: string;
  content: string;
  memory_type: string | null;
  status: string;
  provenance_type: string | null;
  semantic_kind: string | null;
  visibility_scope?: string | null;
  group_id?: string | null;
  owner_user_id?: string | null;
  created_at?: string | Date | null;
}

export interface MemoryQualityFinding {
  category:
    | 'technical_or_error_log'
    | 'joke_or_temporary_as_memory'
    | 'one_sided_or_inferred_relationship'
    | 'inference_mixed_with_fact'
    | 'possible_near_duplicate'
    | 'observer_perspective_only'
    | 'candidate_pending_confirmation';
  memoryId: string;
  relatedMemoryIds?: string[];
  reasons: string[];
  suggestedAction: 'review' | 'retract_candidate' | 'append_evidence' | 'merge_confirmed' | 'keep_independent';
  contentPreview: string;
}

export interface MemoryQualityAuditResult {
  ok: true;
  dryRun: true;
  mutations: 0;
  sampled: number;
  truncated: boolean;
  summary: Record<string, number>;
  findings: MemoryQualityFinding[];
  metrics: {
    total: number;
    confirmed: number;
    candidates: number;
    conflicted: number;
    semanticKindDistribution: Record<string, number>;
    duplicatePairs: number;
    suspectedJoke: number;
    suspectedInferenceMixed: number;
    suspectedObserverOnly: number;
  };
  governancePlan: string[];
}

/** 纯函数历史质量审计：只读、只给出候选治理建议，不删除/不修改任何记忆。 */
export function analyzeMemoryQuality(rows: MemoryQualityAuditRow[], opts: { truncated?: boolean } = {}): MemoryQualityAuditResult {
  const findings: MemoryQualityFinding[] = [];
  const preview = (s: string) => (s.length > 120 ? `${s.slice(0, 120)}…` : s);
  const categoryCount: Record<string, number> = {};
  const add = (f: MemoryQualityFinding) => {
    findings.push(f);
    categoryCount[f.category] = (categoryCount[f.category] ?? 0) + 1;
  };
  const kindDist: Record<string, number> = {};
  for (const r of rows) {
    const kind = isSemanticKind(r.semantic_kind) ? r.semantic_kind : 'unknown';
    kindDist[kind] = (kindDist[kind] ?? 0) + 1;
    const content = String(r.content ?? '');
    if (/POLICY_DENIED|tool_result|expression\.play|device\.status|status_machine|ECONNREFUSED|TypeError|Traceback|ActionProposal|失败原因|错误码/.test(content)) {
      add({ category: 'technical_or_error_log', memoryId: r.id, reasons: ['疑似技术错误/工具日志文本'], suggestedAction: 'review', contentPreview: preview(content) });
    }
    if (HYPNOTIC_OR_JOKE_RE.test(content) || TEMP_MOOD_RE.test(content)) {
      add({ category: 'joke_or_temporary_as_memory', memoryId: r.id, reasons: ['疑似玩笑/假设/临时情绪'], suggestedAction: 'review', contentPreview: preview(content) });
    }
    const relationshipOneSided = r.memory_type === 'relationship' && !AGREEMENT_RE.test(content) && (INFERENCE_MARKER_RE.test(content) || INFERENCE_LOVE_RE.test(content) || /(邀请|约会|喜欢|爱)/.test(content));
    if (relationshipOneSided) {
      add({ category: 'one_sided_or_inferred_relationship', memoryId: r.id, reasons: ['关系类记忆含单方面表达或推断，未形成双方约定'], suggestedAction: 'review', contentPreview: preview(content) });
    }
    if ((INFERENCE_MARKER_RE.test(content) || (INFERENCE_LOVE_RE.test(content) && !EXPLICIT_SPEECH_RE.test(content))) && kind !== 'agent_inference') {
      add({ category: 'inference_mixed_with_fact', memoryId: r.id, reasons: ['推断性表述与事实混合且 semantic_kind 不是主体推断'], suggestedAction: 'review', contentPreview: preview(content) });
    }
    if (/^(用户|主人|对方)/.test(content)) {
      add({ category: 'observer_perspective_only', memoryId: r.id, reasons: ['底层内容为第三方观察者视角；接口已提供主体第一人称表达，无需改写原文'], suggestedAction: 'review', contentPreview: preview(content) });
    }
    if (r.status === 'candidate') {
      add({ category: 'candidate_pending_confirmation', memoryId: r.id, reasons: ['候选记忆尚未确认，不会作为已确认事实注入主体上下文'], suggestedAction: 'review', contentPreview: preview(content) });
    }
  }
  // 近似重复（同可见域内）；只建议追加证据或经确认后合并，不自动执行。
  const seenPair = new Set<string>();
  let duplicatePairs = 0;
  for (let i = 0; i < rows.length; i += 1) {
    for (let j = i + 1; j < rows.length; j += 1) {
      const a = rows[i]!;
      const b = rows[j]!;
      if (String(a.visibility_scope ?? 'private') !== String(b.visibility_scope ?? 'private')) continue;
      if (String(a.group_id ?? '') !== String(b.group_id ?? '')) continue;
      if (String(a.owner_user_id ?? '') !== String(b.owner_user_id ?? '')) continue;
      const kindA = isSemanticKind(a.semantic_kind) ? a.semantic_kind : 'unknown';
      const kindB = isSemanticKind(b.semantic_kind) ? b.semantic_kind : 'unknown';
      const { overlap, similarity } = classifyMemoryOverlap(String(a.content ?? ''), String(b.content ?? ''), {
        sameSemanticKind: kindA === kindB || kindA === 'unknown' || kindB === 'unknown',
        sameScope: true,
      });
      if (overlap === 'duplicate' || overlap === 'near_duplicate') {
        const key = [a.id, b.id].sort().join(':');
        if (seenPair.has(key)) continue;
        seenPair.add(key);
        duplicatePairs += 1;
        add({
          category: 'possible_near_duplicate',
          memoryId: a.id,
          relatedMemoryIds: [b.id],
          reasons: [`相似度 ${similarity.toFixed(2)}，类型 ${kindA}/${kindB}`],
          suggestedAction: overlap === 'duplicate' ? 'append_evidence' : 'merge_confirmed',
          contentPreview: `${preview(String(a.content ?? ''))} || ${preview(String(b.content ?? ''))}`,
        });
      }
    }
  }
  const total = rows.length;
  const confirmed = rows.filter((r) => ['active', 'validated'].includes(String(r.status))).length;
  const candidates = rows.filter((r) => r.status === 'candidate').length;
  const conflicted = rows.filter((r) => r.status === 'conflicted').length;
  return {
    ok: true,
    dryRun: true,
    mutations: 0,
    sampled: total,
    truncated: opts.truncated === true,
    summary: {
      total,
      confirmed,
      candidates,
      conflicted,
      historical: rows.filter((r) => ['retracted', 'superseded'].includes(String(r.status))).length,
      findings: findings.length,
      ...categoryCount,
    },
    findings,
    metrics: {
      total,
      confirmed,
      candidates,
      conflicted,
      semanticKindDistribution: kindDist,
      duplicatePairs,
      suspectedJoke: categoryCount.joke_or_temporary_as_memory ?? 0,
      suspectedInferenceMixed: categoryCount.inference_mixed_with_fact ?? 0,
      suspectedObserverOnly: categoryCount.observer_perspective_only ?? 0,
    },
    governancePlan: [
      '本接口只读：不修改、不删除、不合并任何历史记忆，也不重写主体对关系的已有认知。',
      '对 technical_or_error_log 使用现有 memory-contamination 隔离流程，需 owner 显式 confirm 与点名 memoryId。',
      '对 one_sided_or_inferred_relationship / inference_mixed_with_fact：先人工复核，候选保持 candidate；如需保留推断，标注为主体推断且不得作为关系状态变更证据。',
      '对 possible_near_duplicate：由用户选择“追加证据”或调用合并接口（需 confirm=true），合并保留来源、可见域、版本与删除级联。',
      'observer_perspective_only 仅展示层差异：读取时动态生成 firstPersonText，保留原始结构化正文与证据，不做批量改写。',
      '任何历史治理操作均不得跨可见域/用户边界，且需保留审计与版本记录。',
    ],
  };
}

export async function auditMemoryQualityHistory(
  tenantId: string,
  agentId: string,
  userId: string,
  opts: { limit?: number } = {},
): Promise<MemoryQualityAuditResult> {
  const limit = Math.min(2000, Math.max(1, opts.limit ?? 1000));
  const res = await query<MemoryQualityAuditRow>(
    `SELECT id, content, memory_type, status, provenance_type, semantic_kind,
            visibility_scope, group_id, owner_user_id, created_at
     FROM memory_records
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
       AND deleted_at IS NULL AND status <> 'tombstoned'
     ORDER BY updated_at DESC, id
     LIMIT ${limit + 1}`,
    [tenantId, agentId, userId],
  );
  const truncated = res.rows.length > limit;
  return analyzeMemoryQuality(res.rows.slice(0, limit), { truncated });
}


/** 为 API 返回的记忆对象统一附加语义/主体视角/不确定性信息（确定性，不调用模型）。 */
export function decorateMemoryRecord<T extends Record<string, unknown>>(row: T): T & {
  semanticKind: string;
  semanticKindLabel: string;
  firstPersonText: string;
  uncertainty: 'confirmed' | 'unconfirmed' | 'conflicted' | 'historical';
  statusLabel: string;
  isCandidate: boolean;
  subjectRole: SubjectRole;
  speakerRole: SubjectRole;
  actorRole: SubjectRole;
} {
  const content = String(row.content ?? '');
  const status = String(row.status ?? '');
  const kind = isSemanticKind(row.semanticKind)
    ? row.semanticKind
    : isSemanticKind(row.semantic_kind)
      ? row.semantic_kind
      : inferSemanticKind({ content, memoryType: row.memoryType as string | undefined, provenanceType: row.provenanceType as string | undefined });
  const attribution = extractAttributionFromProcessing(row.provenanceProcessing ?? row.provenance_processing);
  return {
    ...row,
    semanticKind: kind,
    semanticKindLabel: semanticKindLabel(kind),
    firstPersonText: renderFirstPersonMemory({ content, semanticKind: kind, status, provenanceType: row.provenanceType as string | undefined }),
    uncertainty: memoryUncertainty(status),
    statusLabel: memoryStatusLabel(status),
    isCandidate: status === 'candidate',
    subjectRole: attribution.subjectRole,
    speakerRole: attribution.speakerRole,
    actorRole: attribution.actorRole,
  };
}

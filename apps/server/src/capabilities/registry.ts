import { z } from 'zod';
import {
  capabilityKeys,
  capabilityTaskTypes,
  connectionAdapters,
  adapterSupportsCapabilityContract,
  type CapabilityKey,
  type CapabilityTrustLevel,
} from '@pilgrim/contracts';
import type { consentScopes } from '@pilgrim/contracts';

const chatToolCallSchema = z.object({
  id: z.string().max(200),
  type: z.string().max(40),
  name: z.string().min(1).max(200),
  arguments: z.string(),
});
const chatMessageSchema = z.object({
  role: z.enum(['system', 'developer', 'user', 'assistant', 'tool']),
  content: z.string(),
  name: z.string().max(120).optional(),
  tool_call_id: z.string().max(200).optional(),
  tool_calls: z.array(z.object({
    id: z.string().max(200).optional(),
    type: z.string().max(40).optional(),
    function: z.object({ name: z.string().max(200), arguments: z.string() }),
  })).optional(),
});

export const llmChatInputSchema = z.object({
  messages: z.array(chatMessageSchema).min(1).max(200),
  taskType: z.enum(capabilityTaskTypes).optional(),
  stream: z.boolean().optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxOutputTokens: z.number().int().min(1).max(1_000_000).optional(),
  responseSchema: z.record(z.string(), z.unknown()).optional(),
  tools: z.array(z.record(z.string(), z.unknown())).optional(),
  toolChoice: z.union([z.string().max(40), z.record(z.string(), z.unknown())]).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type LlmChatInput = z.infer<typeof llmChatInputSchema>;

export const tokenUsageSchema = z.object({
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  totalTokens: z.number().int().min(0),
  estimated: z.boolean(),
  /** 供应商回传的缓存命中输入 Token（已包含在 inputTokens 内）。 */
  cacheInputTokens: z.number().int().min(0).optional(),
});
export type TokenUsage = z.infer<typeof tokenUsageSchema>;

export const llmChatResultSchema = z.object({
  text: z.string(),
  finishReason: z.string(),
  model: z.string(),
  usage: tokenUsageSchema,
  toolCalls: z.array(chatToolCallSchema).optional(),
});
export type LlmChatResult = z.infer<typeof llmChatResultSchema>;

const embeddingInputSchema = z.object({
  texts: z.array(z.string().max(32_000)).min(1).max(32),
  taskType: z.string().max(80).optional(),
});
export type EmbeddingInput = z.infer<typeof embeddingInputSchema>;

const embeddingResultSchema = z.object({
  vectors: z.array(z.array(z.number())),
  model: z.string(),
  dimensions: z.number().int().min(1),
  usage: tokenUsageSchema,
});

const imageInputSchema = z.object({
  image: z.object({
    mimeType: z.string().regex(/^image\//),
    dataBase64: z.string().min(1).max(30_000_000),
  }),
  prompt: z.string().min(1).max(8000),
  detail: z.enum(['low', 'high', 'auto']).optional(),
  maxOutputTokens: z.number().int().min(1).max(32_000).optional(),
});
const visionResultSchema = z.object({
  text: z.string(),
  model: z.string(),
  usage: tokenUsageSchema,
});

const audioInputSchema = z.object({
  audio: z.object({
    mimeType: z.string().min(1).max(80),
    dataBase64: z.string().min(1).max(60_000_000),
  }),
  language: z.string().max(20).optional(),
});
const audioTranscribeResultSchema = z.object({
  text: z.string(),
  model: z.string(),
  usage: tokenUsageSchema,
});

const audioSynthesizeInputSchema = z.object({
  text: z.string().min(1).max(5000),
  voice: z.string().max(80).optional(),
  format: z.enum(['mp3', 'wav', 'opus', 'aac']).optional(),
  speed: z.number().min(0.25).max(4).optional(),
});
const audioSynthesizeResultSchema = z.object({
  audioBase64: z.string(),
  mimeType: z.string(),
  model: z.string(),
  usage: tokenUsageSchema,
});

export interface CapabilityDescriptorInternal {
  capabilityKey: CapabilityKey;
  schemaVersion: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  inputZod: z.ZodTypeAny;
  outputZod: z.ZodTypeAny;
  streaming: boolean;
  consentScope: (typeof consentScopes)[number];
  dataCategories: string[];
  allowedAdapters: string[];
  timeoutMs: number;
  costUnit: string;
  trustLevel: CapabilityTrustLevel;
}

const messagesJsonSchema = {
  type: 'object',
  required: ['messages'],
  properties: {
    messages: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['role', 'content'],
        properties: {
          role: { enum: ['system', 'user', 'assistant', 'tool'] },
          content: { type: 'string' },
          name: { type: 'string' },
        },
      },
    },
    taskType: { enum: capabilityTaskTypes },
    stream: { type: 'boolean' },
    temperature: { type: 'number', minimum: 0, maximum: 2 },
    maxOutputTokens: { type: 'integer', minimum: 1 },
    responseSchema: { type: 'object' },
    tools: { type: 'array', items: { type: 'object' } },
    metadata: { type: 'object' },
  },
};

const usageJsonSchema = {
  type: 'object',
  properties: {
    inputTokens: { type: 'integer' },
    outputTokens: { type: 'integer' },
    totalTokens: { type: 'integer' },
    estimated: { type: 'boolean' },
  },
};

const DESCRIPTORS: Record<CapabilityKey, CapabilityDescriptorInternal> = {
  'llm.chat': {
    capabilityKey: 'llm.chat',
    schemaVersion: '1',
    title: '大语言模型对话',
    description: '文本对话、规划、反思、记忆抽取与主动消息等生成任务。',
    inputSchema: messagesJsonSchema,
    outputSchema: {
      type: 'object',
      required: ['text', 'model', 'usage'],
      properties: {
        text: { type: 'string' },
        finishReason: { type: 'string' },
        model: { type: 'string' },
        usage: usageJsonSchema,
      },
    },
    inputZod: llmChatInputSchema,
    outputZod: llmChatResultSchema,
    streaming: true,
    consentScope: 'cloud.llm',
    dataCategories: ['conversation'],
    allowedAdapters: ['openai_compatible', 'fake'],
    timeoutMs: 60_000,
    costUnit: 'token',
    trustLevel: 'core_trusted',
  },
  embedding: {
    capabilityKey: 'embedding',
    schemaVersion: '1',
    title: '文本向量嵌入',
    description: '把文本转换为向量，用于记忆语义检索。',
    inputSchema: {
      type: 'object',
      required: ['texts'],
      properties: {
        texts: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 32 },
        taskType: { type: 'string' },
      },
    },
    outputSchema: {
      type: 'object',
      required: ['vectors', 'model', 'dimensions', 'usage'],
      properties: {
        vectors: { type: 'array', items: { type: 'array', items: { type: 'number' } } },
        model: { type: 'string' },
        dimensions: { type: 'integer' },
        usage: usageJsonSchema,
      },
    },
    inputZod: embeddingInputSchema,
    outputZod: embeddingResultSchema,
    streaming: false,
    consentScope: 'cloud.llm',
    dataCategories: ['conversation'],
    allowedAdapters: ['openai_compatible', 'fake'],
    timeoutMs: 30_000,
    costUnit: 'token',
    trustLevel: 'core_trusted',
  },
  'vision.analyze': {
    capabilityKey: 'vision.analyze',
    schemaVersion: '1',
    title: '图像理解',
    description: '对图片内容进行分析、描述或结构化提取。',
    inputSchema: {
      type: 'object',
      required: ['image', 'prompt'],
      properties: {
        image: {
          type: 'object',
          required: ['mimeType', 'dataBase64'],
          properties: { mimeType: { type: 'string' }, dataBase64: { type: 'string' } },
        },
        prompt: { type: 'string' },
        detail: { enum: ['low', 'high', 'auto'] },
        maxOutputTokens: { type: 'integer' },
      },
    },
    outputSchema: {
      type: 'object',
      required: ['text', 'model', 'usage'],
      properties: { text: { type: 'string' }, model: { type: 'string' }, usage: usageJsonSchema },
    },
    inputZod: imageInputSchema,
    outputZod: visionResultSchema,
    streaming: false,
    consentScope: 'cloud.vision',
    dataCategories: ['image'],
    allowedAdapters: ['openai_compatible', 'fake'],
    timeoutMs: 60_000,
    costUnit: 'token',
    trustLevel: 'first_party',
  },
  'audio.transcribe': {
    capabilityKey: 'audio.transcribe',
    schemaVersion: '1',
    title: '语音转写',
    description: '把音频转写为文本。',
    inputSchema: {
      type: 'object',
      required: ['audio'],
      properties: {
        audio: {
          type: 'object',
          required: ['mimeType', 'dataBase64'],
          properties: { mimeType: { type: 'string' }, dataBase64: { type: 'string' } },
        },
        language: { type: 'string' },
      },
    },
    outputSchema: {
      type: 'object',
      required: ['text', 'model', 'usage'],
      properties: { text: { type: 'string' }, model: { type: 'string' }, usage: usageJsonSchema },
    },
    inputZod: audioInputSchema,
    outputZod: audioTranscribeResultSchema,
    streaming: false,
    consentScope: 'cloud.audio',
    dataCategories: ['audio'],
    allowedAdapters: ['openai_compatible', 'fake'],
    timeoutMs: 90_000,
    costUnit: 'audio_second',
    trustLevel: 'first_party',
  },
  'audio.synthesize': {
    capabilityKey: 'audio.synthesize',
    schemaVersion: '1',
    title: '语音合成',
    description: '把文本合成为音频。',
    inputSchema: {
      type: 'object',
      required: ['text'],
      properties: {
        text: { type: 'string' },
        voice: { type: 'string' },
        format: { enum: ['mp3', 'wav', 'opus', 'aac'] },
        speed: { type: 'number' },
      },
    },
    outputSchema: {
      type: 'object',
      required: ['audioBase64', 'mimeType', 'model', 'usage'],
      properties: {
        audioBase64: { type: 'string' },
        mimeType: { type: 'string' },
        model: { type: 'string' },
        usage: usageJsonSchema,
      },
    },
    inputZod: audioSynthesizeInputSchema,
    outputZod: audioSynthesizeResultSchema,
    streaming: false,
    consentScope: 'cloud.audio',
    dataCategories: ['audio'],
    allowedAdapters: ['openai_compatible', 'fake'],
    timeoutMs: 60_000,
    costUnit: 'character',
    trustLevel: 'first_party',
  },
};

export function getCapabilityDescriptor(key: string): CapabilityDescriptorInternal | null {
  if (!(capabilityKeys as readonly string[]).includes(key)) return null;
  const desc = DESCRIPTORS[key as CapabilityKey] ?? null;
  if (!desc) return null;
  // R-01：allowedAdapters 从契约adapterCapabilities 单一来源派生。
  return {
    ...desc,
    allowedAdapters: connectionAdapters.filter((a) => adapterSupportsCapabilityContract(a, desc.capabilityKey)),
  };
}

export function listCapabilityDescriptors(): CapabilityDescriptorInternal[] {
  return capabilityKeys.map((k) => getCapabilityDescriptor(k)!);
}

// F058：CJK/韩文/假名/Emoji/非拉丁脚本/密集代码标点保守加权估算，避免预算预留系统性低估。
function isCjkBmpCodePoint(code: number): boolean {
  return (
    (code >= 0x2e80 && code <= 0x303f) || // CJK 部首/标点
    (code >= 0x3040 && code <= 0x31ff) || // 日文平/片假名、注音、韩文兼容字母
    (code >= 0x3400 && code <= 0x4dbf) || // CJK 扩展 A
    (code >= 0x4e00 && code <= 0x9fff) || // CJK 统一表意文字
    (code >= 0xf900 && code <= 0xfaff) || // CJK 兼容表意文字
    (code >= 0xff00 && code <= 0xffef)    // 全角 ASCII/半角片假名
  );
}

function isCjkSupplementaryOrHangul(code: number): boolean {
  return (
    (code >= 0x20000 && code <= 0x2fa1f) || // CJK 扩展 B–I 与兼容扩展
    (code >= 0x1100 && code <= 0x11ff) ||   // Hangul Jamo
    (code >= 0xac00 && code <= 0xd7af)      // Hangul Syllables
  );
}

function isEmojiOrSymbolCodePoint(code: number): boolean {
  return (
    (code >= 0x1f000 && code <= 0x1faff) || // Emoji/象形/扩展符号
    (code >= 0x2600 && code <= 0x27bf) ||   // 杂项符号/装饰符号
    code === 0x200d ||                      // ZWJ
    (code >= 0xfe00 && code <= 0xfe0f)      // 变体选择符
  );
}

function isDenseCodePunctuation(code: number): boolean {
  // 仅对代码/JSON 结构符号加权（{}[]():;=<>/\+*&|^~"@#$%），普通英文标点（.,!?'-）保持常规英文权重。
  return (
    code === 0x22 || // "
    code === 0x23 || // #
    code === 0x24 || // $
    code === 0x25 || // %
    code === 0x26 || // &
    code === 0x28 || // (
    code === 0x29 || // )
    code === 0x2a || // *
    code === 0x2b || // +
    code === 0x2f || // /
    (code >= 0x3a && code <= 0x3e) || // : ; < = >
    code === 0x40 || // @
    (code >= 0x5b && code <= 0x60) || // [ \ ] ^ _ `
    (code >= 0x7b && code <= 0x7e)    // { | } ~
  );
}

export function estimateTokensFromText(text: string): number {
  if (!text) return 0;
  // F058：按字符类型加权估算（仅用于无 usage 预留/本地/假适配器，usage.estimated=true；真实结算以供应商 usage 为准）。
  // - Emoji/代理对符号：约 2 tokens/字符；
  // - CJK 扩展 B–I / 韩文音节：约 1.5 tokens/字符；
  // - CJK BMP/假名/全角/其他非 ASCII 脚本：约 1 token/字符；
  // - 密集代码/JSON 符号：约 0.4 token/字符（~2.5 字符/token）；
  // - 普通 ASCII 英文/数字/空白：约 0.25 token/字符（~4 字符/token）。
  let weighted = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (isEmojiOrSymbolCodePoint(code)) weighted += 2.0;
    else if (isCjkSupplementaryOrHangul(code)) weighted += 1.5;
    else if (isCjkBmpCodePoint(code) || code > 0x7f) weighted += 1.0;
    else if (isDenseCodePunctuation(code)) weighted += 0.4;
    else weighted += 0.25;
  }
  return Math.max(1, Math.ceil(weighted));
}

export function estimateTokensFromUnknown(value: unknown): number {
  try {
    const s = typeof value === 'string' ? value : JSON.stringify(value ?? '');
    return estimateTokensFromText(s);
  } catch {
    return 1;
  }
}

/** F058：估算 llm.chat 完整输入 Token（messages + 每条消息 4 token 框架开销 + tools + responseSchema + toolChoice）。 */
export function estimateLlmInputTokens(data: Record<string, unknown>): number {
  let total = 0;
  if (Array.isArray(data.messages)) {
    for (const raw of data.messages) {
      const m = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
      if (!m) {
        total += estimateTokensFromUnknown(raw) + 4;
        continue;
      }
      total += 4; // 角色与消息边界框架开销
      if (typeof m.content === 'string') total += estimateTokensFromText(m.content);
      else if (m.content !== undefined) total += estimateTokensFromUnknown(m.content);
      if (typeof m.name === 'string' && m.name) total += estimateTokensFromText(m.name) + 1;
      if (typeof m.tool_call_id === 'string' && m.tool_call_id) total += estimateTokensFromText(m.tool_call_id);
      if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
        total += estimateTokensFromUnknown(m.tool_calls);
      }
    }
  } else {
    total += estimateTokensFromUnknown(data);
  }
  if (Array.isArray(data.tools) && data.tools.length > 0) {
    total += estimateTokensFromUnknown(data.tools) + data.tools.length * 8;
  }
  if (data.responseSchema && typeof data.responseSchema === 'object') {
    total += estimateTokensFromUnknown(data.responseSchema) + 8;
  }
  if (data.toolChoice !== undefined && data.toolChoice !== null) {
    total += estimateTokensFromUnknown(data.toolChoice);
  }
  return Math.max(1, total);
}
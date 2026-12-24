import { z } from 'zod';

/** 记忆卡分区（与 memory_records.card_section 对应）。 */
export const memoryCardSections = ['about_user', 'about_us', 'commitments', 'recent', 'other'] as const;
export type MemoryCardSection = (typeof memoryCardSections)[number];

/** 记忆卡清晰度（与 memory_records.clarity 对应）。 */
export const memoryClarities = ['vivid', 'clear', 'fuzzy', 'trace', 'forgotten'] as const;
export type MemoryClarity = (typeof memoryClarities)[number];

export const personaSpeakingStyleSchema = z
  .object({
    tone: z.string().trim().max(200).optional(),
    pace: z.string().trim().max(100).optional(),
    humor: z.string().trim().max(200).optional(),
    initiative: z.string().trim().max(200).optional(),
    sentenceLength: z.string().trim().max(100).optional(),
    notes: z.string().trim().max(500).optional(),
  })
  .passthrough();

export const personaSceneTonesSchema = z.record(z.string().max(80), z.string().max(300));

const stringListSchema = (maxItems: number, maxLen: number) =>
  z
    .array(z.string().trim().min(1).max(maxLen))
    .max(maxItems)
    .transform((arr) => Array.from(new Set(arr)));

export const createAgentSchema = z.object({
  name: z.string().trim().min(1, '请输入伙伴名称').max(40, '名称最多 40 个字符'),
  avatarUrl: z.string().trim().max(2000).optional().nullable(),
  tagline: z.string().trim().max(120).optional(),
  background: z.string().trim().max(8000).optional(),
  coreValues: stringListSchema(30, 200).optional(),
  personalityTraits: stringListSchema(40, 120).optional(),
  selfConcept: stringListSchema(30, 200).optional(),
  speakingStyle: personaSpeakingStyleSchema.optional(),
  boundaries: stringListSchema(40, 300).optional(),
  sceneTones: personaSceneTonesSchema.optional(),
  initialMemories: z
    .array(
      z.object({
        section: z.enum(memoryCardSections).default('about_user'),
        content: z.string().trim().min(1).max(2000),
        pinned: z.boolean().optional(),
      }),
    )
    .max(10)
    .optional(),
});

export const updateAgentSchema = z.object({
  name: z.string().trim().min(1).max(40).optional(),
  avatarUrl: z.string().trim().max(2000).nullable().optional(),
  tagline: z.string().trim().max(120).nullable().optional(),
  expectedVersion: z.number().int().min(1).optional(),
});

export const updatePersonaCardSchema = z.object({
  expectedVersion: z.number().int().min(1, '缺少 expectedVersion'),
  name: z.string().trim().min(1).max(40).optional(),
  avatarUrl: z.string().trim().max(2000).nullable().optional(),
  tagline: z.string().trim().max(120).nullable().optional(),
  background: z.string().trim().max(8000).optional(),
  coreValues: stringListSchema(30, 200).optional(),
  personalityTraits: stringListSchema(40, 120).optional(),
  selfConcept: stringListSchema(30, 200).optional(),
  speakingStyle: personaSpeakingStyleSchema.optional(),
  boundaries: stringListSchema(40, 300).optional(),
  sceneTones: personaSceneTonesSchema.optional(),
});

export const rollbackPersonaCardSchema = z.object({
  toVersion: z.number().int().min(1),
  expectedVersion: z.number().int().min(1).optional(),
});

export const archivePersonaVersionSchema = z.object({
  archived: z.boolean(),
  expectedVersion: z.number().int().min(1).optional(),
});

export const deletePersonaVersionQuerySchema = z.object({
  expectedVersion: z.coerce.number().int().min(1).optional(),
});

export const createMemoryCardEntrySchema = z.object({
  section: z.enum(memoryCardSections),
  content: z.string().trim().min(1, '记忆内容不能为空').max(2000),
  pinned: z.boolean().optional(),
  memoryType: z
    .enum(['episodic', 'semantic', 'procedural', 'preference', 'relationship', 'diary'])
    .optional(),
  idempotencyKey: z.string().trim().min(1).max(120).optional(),
});

export const updateMemoryCardEntrySchema = z.object({
  content: z.string().trim().min(1).max(2000).optional(),
  pinned: z.boolean().optional(),
  clarity: z.enum(memoryClarities).optional(),
  reset: z.boolean().optional(),
  section: z.enum(memoryCardSections).optional(),
  expectedVersion: z.number().int().min(1).optional(),
});

export const listMemoryCardQuerySchema = z.object({
  section: z.enum(memoryCardSections).optional(),
  clarity: z.enum(memoryClarities).optional(),
  q: z.string().trim().max(200).optional(),
  includeForgotten: z.union([z.boolean(), z.string()]).optional(),
  includePending: z.union([z.boolean(), z.string()]).optional(),
});

export const deleteAgentQuerySchema = z.object({
  reassignTo: z.string().uuid().optional(),
});

export const deleteAgentBodySchema = z.object({
  confirmName: z.string().trim().min(1, '请输入伙伴名称以确认删除'),
});

export interface AgentSummaryDTO {
  id: string;
  name: string;
  avatarUrl: string | null;
  tagline: string | null;
  isActive: boolean;
  isArchived: boolean;
  personaVersion: number;
  memoryCount: number;
  updatedAt: string;
  createdAt: string;
}

export interface PersonaCardDTO {
  agentId: string;
  version: number;
  name: string;
  avatarUrl: string | null;
  tagline: string;
  background: string;
  coreValues: string[];
  personalityTraits: string[];
  selfConcept: string[];
  speakingStyle: Record<string, unknown>;
  boundaries: string[];
  sceneTones: Record<string, string>;
  invariants: string[];
  updatedAt: string;
  createdAt?: string;
  archivedAt?: string | null;
  isCurrent?: boolean;
  changeSummary?: string;
}

export interface AgentDetailDTO extends AgentSummaryDTO {
  persona: PersonaCardDTO;
  relationshipStatus: string | null;
  channelBindingCount: number;
  counts: { memories: number; conversations: number; goals: number; interests: number };
}

export interface MemoryCardItemDTO {
  id: string;
  section: MemoryCardSection;
  content: string;
  /** M15.5.2 FIX-055：确定性生成的主体第一人称表达；不引入原文没有的事实。 */
  firstPersonText: string;
  semanticKind: string;
  semanticKindLabel: string;
  statusLabel: string;
  uncertainty: 'confirmed' | 'unconfirmed' | 'conflicted' | 'historical';
  isCandidate: boolean;
  evidenceCount: number;
  visibilityScope: string;
  provenanceSource: string | null;
  epistemicStatus: string | null;
  memoryType: string;
  source: 'manual' | 'auto';
  provenanceType: string;
  provenanceLabel: string;
  pinned: boolean;
  clarity: MemoryClarity;
  clarityChangedAt: string | null;
  importance: number;
  confidence: number;
  lastSeenAt: string | null;
  recallCount: number;
  status: string;
  conflicts: string[];
  version: number;
  createdAt: string;
  updatedAt: string;
  canEdit: boolean;
}

export interface MemoryCardGroupsDTO {
  about_user: MemoryCardItemDTO[];
  about_us: MemoryCardItemDTO[];
  commitments: MemoryCardItemDTO[];
  recent: MemoryCardItemDTO[];
  other: MemoryCardItemDTO[];
}

export interface MemoryCardResponseDTO {
  agentId: string;
  /** 兼容旧前端：完整条目列表；新前端应使用 confirmedItems / pendingItems / historicalItems 分区展示。 */
  items: MemoryCardItemDTO[];
  confirmedItems: MemoryCardItemDTO[];
  pendingItems: MemoryCardItemDTO[];
  historicalItems: MemoryCardItemDTO[];
  groups: MemoryCardGroupsDTO;
  counts: { total: number; pinned: number; pending: number; forgotten: number };
  totalTokenEstimate: number;
  /** F-08：最近一次每日记忆衰减维护时间（ISO）；GET 只读，不产生衰减写副作用。 */
  lastDecayAt?: string | null;
}

export type CreateAgentRequest = z.infer<typeof createAgentSchema>;
export type UpdateAgentRequest = z.infer<typeof updateAgentSchema>;
export type UpdatePersonaCardRequest = z.infer<typeof updatePersonaCardSchema>;
export type CreateMemoryCardEntryRequest = z.infer<typeof createMemoryCardEntrySchema>;
export type UpdateMemoryCardEntryRequest = z.infer<typeof updateMemoryCardEntrySchema>;
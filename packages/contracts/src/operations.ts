import { z } from 'zod';
import { connectionDataPolicySchema } from './capabilities.js';

export const operationRiskLevels = ['R0', 'R1', 'R2', 'R3', 'R4'] as const;
export type OperationRiskLevel = (typeof operationRiskLevels)[number];

/** 操作能力只允许声明受限的风险等级；R2+ 需要 Action Gateway/策略确认，插件直调被拒绝。 */
export const pluginDirectOperationRiskLevels: readonly OperationRiskLevel[] = ['R0', 'R1'];

export const operationKeySchema = z
  .string()
  .trim()
  .regex(/^op\.[a-z0-9][a-z0-9_.-]{0,115}$/, '操作能力 key 必须以 op. 开头');

export const operationMethodSchema = z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

export const jsonSchemaObjectSchema = z.record(z.string(), z.unknown());

const operationCapabilityFields = z.object({
  capabilityKey: operationKeySchema,
  schemaVersion: z.number().int().min(1).max(1000).default(1),
  title: z.string().trim().min(1).max(160),
  description: z.string().max(2000).default(''),
  riskLevel: z.enum(operationRiskLevels),
  method: operationMethodSchema,
  pathTemplate: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .refine((p) => p.startsWith('/') && !p.includes('..') && !p.startsWith('//'), 'pathTemplate 必须是以 / 开头的相对路径且不得包含 ..'),
  queryTemplate: z.record(z.string(), z.string().max(200)).default({}),
  bodyTemplate: jsonSchemaObjectSchema.nullable().optional(),
  bodyMapping: z.record(z.string(), z.string().max(120)).default({}),
  responseMapping: z.record(z.string(), z.string().max(200)).nullable().optional(),
  inputSchema: jsonSchemaObjectSchema,
  outputSchema: jsonSchemaObjectSchema,
  consentScope: z.enum(['cloud.llm', 'cloud.vision', 'cloud.audio', 'media.image', 'media.audio', 'web.fetch', 'memory.processing', 'data.export']).nullable().optional(),
  dataCategories: z.array(z.string().max(80)).max(30).default([]),
  allowedHosts: z
    .array(z.string().trim().min(1).max(255).regex(/^[a-z0-9.-]+$/i, 'allowedHosts 只允许主机名'))
    .max(20)
    .default([]),
  enabled: z.boolean().default(true),
});

const operationCapabilityRefine = (value: { enabled?: boolean; allowedHosts?: string[] }, ctx: z.RefinementCtx) => {
  // 局部更新（PATCH）未同时提供 enabled 时，由服务端按“当前值 + 本次补丁”合并后校验，
  // 避免省略字段被误判为空 allowedHosts 而无法更新 title/description 等字段。
  if (value.enabled === false) return;
  if (value.allowedHosts !== undefined && value.allowedHosts.length === 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['allowedHosts'], message: '启用操作能力至少需要一个 allowedHosts 主机' });
  } else if (value.enabled === true && value.allowedHosts === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['allowedHosts'], message: '启用操作能力时必须同时提供 allowedHosts' });
  }
};

export const upsertOperationCapabilitySchema = operationCapabilityFields.superRefine(operationCapabilityRefine);

export const createOperationCapabilitySchema = upsertOperationCapabilitySchema;

const operationCapabilityPatchRefine = (value: { enabled?: boolean; allowedHosts?: string[] }, ctx: z.RefinementCtx) => {
  // PATCH 允许只传 enabled:true（或 title/description 等），是否合法由服务端合并现有记录后 assertDefinition 判定。
  if (value.enabled === false) return;
  if (value.allowedHosts !== undefined && value.allowedHosts.length === 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['allowedHosts'], message: '启用操作能力至少需要一个 allowedHosts 主机' });
  }
};

export const updateOperationCapabilitySchema = operationCapabilityFields
  .omit({ capabilityKey: true })
  .partial()
  .extend({ expectedVersion: z.number().int().min(1) })
  .superRefine(operationCapabilityPatchRefine);

export const operationCapabilitySchema = operationCapabilityFields.extend({
  id: z.string().uuid(),
  tenantId: z.string().uuid(),
  version: z.number().int().min(1),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type OperationCapabilityDTO = z.infer<typeof operationCapabilitySchema>;

export const invokeOperationCapabilitySchema = z.object({
  input: z.record(z.string(), z.unknown()).default({}),
  expectedVersion: z.number().int().min(1).optional(),
});

/** 渠道平台凭据连接（连接中心统一保存，仅宿主注入受信任渠道插件）。 */
export const platformCredentialConfigSchema = z.object({
  wsUrl: z.string().url().max(500).optional(),
  httpBaseUrl: z.string().url().max(500).optional(),
});

export const createPlatformCredentialConnectionSchema = z.object({
  connectionKey: z.string().trim().min(2).max(64),
  displayName: z.string().trim().min(1).max(120),
  baseUrl: z.string().url().max(500),
  wsUrl: z.string().url().max(500).optional(),
  secret: z.string().max(4000).optional(),
  enabled: z.boolean().default(true),
  dataPolicy: connectionDataPolicySchema.optional(),
});
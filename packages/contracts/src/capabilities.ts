import { z } from 'zod';
import { processingLocations, consentScopes } from './governance.js';

/** 首版受控能力白名单（设计文档 2.2）。 */
export const capabilityKeys = [
  'llm.chat',
  'embedding',
  'vision.analyze',
  'audio.transcribe',
  'audio.synthesize',
] as const;
export type CapabilityKey = (typeof capabilityKeys)[number];

export const capabilityTaskTypes = [
  'conversation',
  'planning',
  'reflection',
  'memory_extraction',
  'summarization',
  'proactive',
] as const;
export type CapabilityTaskType = (typeof capabilityTaskTypes)[number];

export const connectionKinds = ['model_api', 'tool_api', 'media_api', 'channel'] as const;
export type ConnectionKind = (typeof connectionKinds)[number];

export const connectionAdapters = ['fake', 'openai_compatible', 'http_operation'] as const;
export type ConnectionAdapter = (typeof connectionAdapters)[number];

export const connectionAuthTypes = ['none', 'bearer', 'api_key_header', 'api_key_query', 'basic'] as const;
export type ConnectionAuthType = (typeof connectionAuthTypes)[number];

export const capabilityTrustLevels = [
  'core_trusted',
  'first_party',
  'reviewed_third_party',
  'untrusted_quarantined',
] as const;
export type CapabilityTrustLevel = (typeof capabilityTrustLevels)[number];

export const connectionKeySchema = z
  .string()
  .trim()
  .min(2)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]*$/, '连接 key 只允许小写字母、数字、点、下划线和连字符');

export const connectionDataPolicySchema = z.object({
  processingLocation: z.enum(processingLocations).default('approved_cloud'),
  allowPrivateNetwork: z.boolean().default(false),
  retention: z.string().max(120).optional(),
  notes: z.string().max(500).optional(),
});

export const createConnectionSchema = z.object({
  connectionKey: connectionKeySchema,
  displayName: z.string().trim().min(1).max(120),
  kind: z.enum(connectionKinds).default('model_api'),
  adapter: z.string().trim().min(1).max(60),
  baseUrl: z.string().trim().max(500).optional(),
  authType: z.enum(connectionAuthTypes).default('none'),
  authConfig: z.record(z.string(), z.unknown()).default({}),
  secret: z.string().max(4000).optional(),
  declaredCapabilities: z.array(z.enum(capabilityKeys)).default([]),
  config: z.record(z.string(), z.unknown()).default({}),
  dataPolicy: connectionDataPolicySchema.optional(),
  enabled: z.boolean().default(true),
});

export const updateConnectionSchema = z.object({
  displayName: z.string().trim().min(1).max(120).optional(),
  kind: z.enum(connectionKinds).optional(),
  adapter: z.string().trim().min(1).max(60).optional(),
  baseUrl: z.string().trim().max(500).optional(),
  authType: z.enum(connectionAuthTypes).optional(),
  authConfig: z.record(z.string(), z.unknown()).optional(),
  secret: z.string().max(4000).optional(),
  clearSecret: z.boolean().optional(),
  declaredCapabilities: z.array(z.enum(capabilityKeys)).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  dataPolicy: connectionDataPolicySchema.partial().optional(),
  enabled: z.boolean().optional(),
  expectedVersion: z.number().int().min(1),
});

export const testConnectionSchema = z.object({
  capabilityKey: z.enum(capabilityKeys).optional(),
  model: z.string().trim().max(160).optional(),
});

export const routeFallbackSchema = z.object({
  connectionId: z.string().uuid(),
  model: z.string().trim().max(160).optional(),
  params: z.record(z.string(), z.unknown()).default({}),
});

export const capabilityRouteConstraintsSchema = z
  .object({
    timeoutMs: z.number().int().min(100).max(600_000).optional(),
    maxOutputTokens: z.number().int().min(1).max(1_000_000).optional(),
    temperature: z.number().min(0).max(2).optional(),
    allowedProcessingLocations: z.array(z.enum(processingLocations)).optional(),
  })
  .passthrough();

export const createCapabilityRouteSchema = z.object({
  routeName: z.string().trim().min(1).max(120),
  capabilityKey: z.enum(capabilityKeys),
  taskType: z.enum(capabilityTaskTypes).nullable().optional(),
  primaryConnectionId: z.string().uuid(),
  primaryModel: z.string().trim().max(160).optional(),
  primaryParams: z.record(z.string(), z.unknown()).default({}),
  fallbackChain: z.array(routeFallbackSchema).max(5).default([]),
  constraints: capabilityRouteConstraintsSchema.default({}),
  isDefault: z.boolean().default(false),
  enabled: z.boolean().default(true),
});

export const updateCapabilityRouteSchema = z.object({
  routeName: z.string().trim().min(1).max(120).optional(),
  taskType: z.enum(capabilityTaskTypes).nullable().optional(),
  primaryConnectionId: z.string().uuid().optional(),
  primaryModel: z.string().trim().max(160).nullable().optional(),
  primaryParams: z.record(z.string(), z.unknown()).optional(),
  fallbackChain: z.array(routeFallbackSchema).max(5).optional(),
  constraints: capabilityRouteConstraintsSchema.optional(),
  isDefault: z.boolean().optional(),
  enabled: z.boolean().optional(),
  expectedVersion: z.number().int().min(1),
});

/* ---------- 预留插件标准契约（阶段 C 实现宿主前先固化共享 Schema） ---------- */

export const pluginManifestSchema = z.object({
  apiVersion: z.literal('1'),
  pluginId: z
    .string()
    .min(2)
    .max(100)
    .regex(/^[a-z0-9][a-z0-9._-]*$/),
  name: z.string().trim().min(1).max(120),
  version: z.string().trim().min(1).max(40),
  trustLevel: z.enum(capabilityTrustLevels).default('untrusted_quarantined'),
  runtime: z.literal('declarative'),
  permissions: z.object({
    capabilities: z.array(z.enum(capabilityKeys)).default([]),
    networkHosts: z.array(z.string().max(200)).max(50).default([]),
    storageQuotaBytes: z.number().int().min(0).max(1024 * 1024 * 1024).default(0),
    maxExecutionMs: z.number().int().min(100).max(120_000).default(15_000),
  }),
  configSchema: z.record(z.string(), z.unknown()).default({}),
  inputSchema: z.record(z.string(), z.unknown()).default({}),
  outputSchema: z.record(z.string(), z.unknown()).default({}),
});
export type PluginManifest = z.infer<typeof pluginManifestSchema>;

export const inputEnvelopeSchema = z.object({
  envelopeId: z.string().uuid(),
  pluginInstanceId: z.string().uuid(),
  capabilityKey: z.enum(capabilityKeys),
  input: z.unknown(),
  context: z
    .object({
      tenantId: z.string().uuid(),
      agentId: z.string().uuid().nullable().optional(),
      userId: z.string().uuid().nullable().optional(),
      taskType: z.string().max(80).optional(),
      correlationId: z.string().uuid().nullable().optional(),
    })
    .strict(),
  deadlineAt: z.string().datetime().optional(),
});
export type InputEnvelope = z.infer<typeof inputEnvelopeSchema>;

export const observationCandidateSchema = z.object({
  schemaVersion: z.literal('1'),
  kind: z.enum(['text', 'structured', 'media', 'event']),
  content: z.unknown(),
  source: z
    .object({
      pluginInstanceId: z.string().uuid().nullable().optional(),
      connectionId: z.string().uuid().nullable().optional(),
      capabilityKey: z.string().max(120).optional(),
    })
    .strict(),
  confidence: z.number().min(0).max(1).optional(),
  provenance: z.string().max(120).optional(),
  evidenceRefs: z.array(z.string().uuid()).max(20).default([]),
});
export type ObservationCandidate = z.infer<typeof observationCandidateSchema>;

export const outputInvocationSchema = z.object({
  outputId: z.string().uuid(),
  capabilityKey: z.string().max(120),
  payload: z.unknown(),
  routeTrace: z
    .object({
      routeId: z.string().uuid().nullable(),
      connectionKey: z.string().max(80),
      model: z.string().max(160).nullable(),
      fallbackUsed: z.boolean().default(false),
    })
    .optional(),
  deliveredAt: z.string().datetime().optional(),
});
export type OutputInvocation = z.infer<typeof outputInvocationSchema>;

/* ---------- DTO ---------- */

export interface CapabilityRouteFallbackDTO {
  connectionId: string;
  connectionKey?: string;
  model?: string | null;
  params?: Record<string, unknown>;
}

export interface ConnectionDTO {
  id: string;
  connectionKey: string;
  displayName: string;
  kind: ConnectionKind;
  adapter: string;
  baseUrl: string | null;
  authType: ConnectionAuthType;
  authConfig: Record<string, unknown>;
  hasSecret: boolean;
  secretHint: string | null;
  declaredCapabilities: CapabilityKey[];
  config: Record<string, unknown>;
  dataPolicy: {
    processingLocation: string;
    allowPrivateNetwork: boolean;
    retention?: string;
    notes?: string;
  };
  enabled: boolean;
  version: number;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface CapabilityRouteDTO {
  id: string;
  routeName: string;
  capabilityKey: CapabilityKey;
  taskType: string | null;
  primaryConnectionId: string;
  primaryConnectionKey?: string;
  primaryModel: string | null;
  primaryParams: Record<string, unknown>;
  fallbackChain: CapabilityRouteFallbackDTO[];
  constraints: Record<string, unknown>;
  isDefault: boolean;
  enabled: boolean;
  version: number;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface CapabilityDefaultRouteSummaryDTO {
  id: string;
  routeName: string;
  taskType: string | null;
  connectionId: string;
  connectionKey: string;
  connectionDisplayName: string;
  adapter: string;
  model: string | null;
  enabled: boolean;
}

export interface CapabilityDescriptorDTO {
  capabilityKey: CapabilityKey;
  schemaVersion: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  streaming: boolean;
  consentScope: (typeof consentScopes)[number];
  dataCategories: string[];
  allowedAdapters: string[];
  timeoutMs: number;
  costUnit: string;
  trustLevel: CapabilityTrustLevel;
  configured: boolean;
  available: boolean;
  defaultRoute: CapabilityDefaultRouteSummaryDTO | null;
}

export interface ConnectionTestResultDTO {
  ok: boolean;
  latencyMs: number;
  errorCode?: string;
}

export type CreateConnectionRequest = z.infer<typeof createConnectionSchema>;
export type UpdateConnectionRequest = z.infer<typeof updateConnectionSchema>;
export type TestConnectionRequest = z.infer<typeof testConnectionSchema>;
export type CreateCapabilityRouteRequest = z.infer<typeof createCapabilityRouteSchema>;
export type UpdateCapabilityRouteRequest = z.infer<typeof updateCapabilityRouteSchema>;
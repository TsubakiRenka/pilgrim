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
  'knowledge_extract',
  'research_answer',
] as const;
export type CapabilityTaskType = (typeof capabilityTaskTypes)[number];

export const connectionKinds = ['model_api', 'tool_api', 'media_api', 'channel'] as const;
export type ConnectionKind = (typeof connectionKinds)[number];

export const connectionAdapters = ['fake', 'openai_compatible', 'http_operation', 'platform_credential'] as const;
export type ConnectionAdapter = (typeof connectionAdapters)[number];

/** R-01：能力→适配器支持矩阵单一事实源（连接校验、能力描述符、状态页与 UI 均从此推导）。 */
export const adapterCapabilities = {
  fake: ['llm.chat', 'embedding', 'vision.analyze', 'audio.transcribe', 'audio.synthesize'],
  openai_compatible: ['llm.chat', 'embedding', 'vision.analyze', 'audio.transcribe', 'audio.synthesize'],
  http_operation: [],
  platform_credential: [],
} as const satisfies Record<ConnectionAdapter, readonly CapabilityKey[]>;

export function adapterSupportsCapabilityContract(adapter: string, capabilityKey: string): boolean {
  // v0.3 Phase 5：http_operation 承载 op.* 操作能力；platform_credential 承载 channel.* 通道平台凭据。
  if (adapter === 'http_operation') return /^op\.[a-z0-9][a-z0-9_.-]{0,115}$/.test(capabilityKey);
  if (adapter === 'platform_credential') return /^channel\.[a-z0-9][a-z0-9_.-]{0,115}$/.test(capabilityKey);
  const list = (adapterCapabilities as Record<string, readonly string[]>)[adapter];
  return !!list && list.includes(capabilityKey);
}


/** R-05：连接级版本化价格表；缺字段表示该计费项成本未知。 */
export const connectionPricingSchema = z
  .object({
    version: z.string().trim().min(1).max(60),
    currency: z.string().trim().min(1).max(12),
    inputPer1k: z.number().min(0).optional(),
    /** B1：缓存命中输入单价（每 1k tokens）；输入总量已包含缓存输入时按分段计价，避免重复累加。 */
    cachedInputPer1k: z.number().min(0).optional(),
    outputPer1k: z.number().min(0).optional(),
    perImage: z.number().min(0).optional(),
    perAudioSecond: z.number().min(0).optional(),
    perCharacter: z.number().min(0).optional(),
  })
  .strict();
export type ConnectionPricing = z.infer<typeof connectionPricingSchema>;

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

/** 能力标识：5 个核心能力 + 已登记的扩展命名空间（op/tool/channel）。 */
export const capabilityKeyIdentifierSchema = z
  .string()
  .regex(
    /^(llm\.chat|embedding|vision\.analyze|audio\.transcribe|audio\.synthesize|(op|tool|channel)\.[a-z0-9][a-z0-9_.-]{0,119})$/,
    '能力标识不符合命名规则',
  );


/** M15.5：模型连接级网络代理（仅作用于已绑定模型连接；本地/私网连接禁止指定代理）。 */
export const modelNetworkProxySchema = z
  .object({
    mode: z.enum(['inherit', 'direct', 'proxy']),
    protocol: z.enum(['http', 'socks5']).optional(),
    url: z.string().trim().max(600).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.mode !== 'proxy') return;
    if (!val.protocol) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['protocol'], message: '指定代理时必须选择 http 或 socks5' });
      return;
    }
    let url: URL;
    try {
      url = new URL(val.url ?? '');
    } catch {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['url'], message: '代理 URL 格式不正确' });
      return;
    }
    const allowed = val.protocol === 'http' ? ['http:'] : ['socks5:'];
    if (!allowed.includes(url.protocol)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['url'], message: `协议 ${val.protocol} 与代理 URL 不匹配` });
    }
    if (!url.hostname || !url.port) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['url'], message: '代理 URL 必须包含主机与端口' });
    }
    if (url.pathname && url.pathname !== '/') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['url'], message: '代理 URL 不允许包含路径' });
    }
  });
export type ModelNetworkProxy = z.infer<typeof modelNetworkProxySchema>;

export const connectionNetworkProxyViewSchema = z.object({
  mode: z.enum(['inherit', 'direct', 'proxy']),
  protocol: z.enum(['http', 'socks5']).optional(),
  host: z.string().optional(),
  port: z.number().int().min(1).max(65535).optional(),
  hasCredential: z.boolean().optional(),
  endpointLabel: z.string().optional(),
});
export type ConnectionNetworkProxyView = z.infer<typeof connectionNetworkProxyViewSchema>;

export const createConnectionSchema = z.object({
  connectionKey: connectionKeySchema,
  displayName: z.string().trim().min(1).max(120),
  kind: z.enum(connectionKinds).default('model_api'),
  adapter: z.string().trim().min(1).max(60),
  baseUrl: z.string().trim().max(500).optional(),
  authType: z.enum(connectionAuthTypes).default('none'),
  authConfig: z.record(z.string(), z.unknown()).default({}),
  secret: z.string().max(4000).optional(),
  declaredCapabilities: z.array(capabilityKeyIdentifierSchema).default([]),
  pricing: connectionPricingSchema.optional(),
  config: z.record(z.string(), z.unknown()).default({}),
  dataPolicy: connectionDataPolicySchema.optional(),
  networkProxy: modelNetworkProxySchema.optional(),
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
  declaredCapabilities: z.array(capabilityKeyIdentifierSchema).optional(),
  pricing: connectionPricingSchema.nullable().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  dataPolicy: connectionDataPolicySchema.partial().optional(),
  networkProxy: modelNetworkProxySchema.nullable().optional(),
  enabled: z.boolean().optional(),
  expectedVersion: z.number().int().min(1),
});

export const testConnectionSchema = z.object({
  capabilityKey: capabilityKeyIdentifierSchema.optional(),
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
  capabilityKey: capabilityKeyIdentifierSchema,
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


const SENSITIVE_CONFIG_KEY_RE =
  /^(api[_-]?key|secret|token|password|passwd|credential|credentials|authorization|auth[_-]?token|access[_-]?token|private[_-]?key)$/i;

/** 递归扫描 configSchema：禁止 apiKey/secret/token/password 等敏感字段名。 */
export function findSensitiveConfigKey(node: unknown, path = '$'): string | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      const hit = findSensitiveConfigKey(node[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  const obj = node as Record<string, unknown>;
  const props = obj.properties;
  if (props && typeof props === 'object' && !Array.isArray(props)) {
    for (const [k, v] of Object.entries(props as Record<string, unknown>)) {
      if (SENSITIVE_CONFIG_KEY_RE.test(k)) return `${path}.properties.${k}`;
      const hit = findSensitiveConfigKey(v, `${path}.properties.${k}`);
      if (hit) return hit;
    }
  }
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'properties') continue;
    const hit = findSensitiveConfigKey(v, `${path}.${k}`);
    if (hit) return hit;
  }
  return null;
}

const pluginEntrySchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('process'),
      command: z.string().trim().min(1).max(200),
      args: z.array(z.string().max(500)).max(40).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('http'),
      port: z.number().int().min(1024).max(65535).optional(),
    })
    .strict(),
]);

/**
 * M15.5.2 追加（FIX-064）：通用插件能力声明契约。
 * 仅描述能力、实现/验证状态、对象级/自主能力与配置元数据；第三方无法通过声明跳过核心权限检查。
 * 服务端对未声明或声明为 unsupported 的能力一律按未实现处理，且写/资源类能力不允许声明 approvalRequirement='none'。
 */
export const pluginCapabilityAccessTypes = ['read', 'write', 'resource'] as const;
export const pluginCapabilityImplementationStatuses = ['implemented', 'partial', 'draft_only', 'unsupported'] as const;
export const pluginCapabilityVerificationStatuses = ['verified_real', 'verified_controlled', 'unverified', 'blocked', 'unsupported'] as const;
/** 能力声明键使用点分命名空间（如 qq.private.receive / bilibili.video.browse）。 */
export const pluginCapabilityKeySchema = z
  .string()
  .regex(/^[a-z][a-z0-9_-]*(?:\.[a-z0-9][a-z0-9_-]*){1,6}$/, '能力标识不合法（需为点分小写命名空间）')
  .max(160);
export const pluginCapabilityDeclarationSchema = z
  .object({
    key: pluginCapabilityKeySchema,
    title: z.string().trim().min(1).max(120),
    description: z.string().trim().max(600).optional(),
    accessType: z.enum(pluginCapabilityAccessTypes),
    implementationStatus: z.enum(pluginCapabilityImplementationStatuses),
    verificationStatus: z.enum(pluginCapabilityVerificationStatuses),
    supportsObjectPermission: z.boolean().default(false),
    supportsAutonomous: z.boolean().default(false),
    approvalRequirement: z.enum(['none', 'policy', 'confirm_each_time']).default('policy'),
    defaultPermission: z.enum(['allow', 'confirm', 'deny']).default('deny'),
    configFields: z
      .array(
        z
          .object({
            key: z.string().trim().min(1).max(80),
            label: z.string().trim().min(1).max(120),
            type: z.enum(['boolean', 'string', 'number', 'select']),
            required: z.boolean().optional(),
            validation: z.record(z.string(), z.unknown()).optional(),
            sensitive: z.boolean().default(false),
            description: z.string().trim().max(300).optional(),
            options: z.array(z.string().max(120)).max(30).optional(),
          })
          .strict(),
      )
      .max(40)
      .optional(),
    uiTemplate: z.string().trim().max(80).optional(),
    uiComponent: z.string().trim().max(120).optional(),
  })
  .strict();
export type PluginCapabilityDeclaration = z.infer<typeof pluginCapabilityDeclarationSchema>;

/** R-04：插件 manifest v0（严格模式；仅能力权限，禁止 network / networkHosts / runtime 等旧字段）。 */
export const pluginManifestSchema = z
  .object({
    manifestVersion: z.literal(1),
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,63}$/, '插件 id 不合法'),
    name: z.string().trim().min(1).max(120),
    version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, '必须为 semver 版本'),
    apiVersion: z.literal('1'),
    kind: z.enum(['input_channel', 'input_processor', 'output_executor', 'tool']),
    description: z.string().max(1000).optional(),
    author: z.string().trim().max(120).optional(),
    entry: pluginEntrySchema,
    requires: z
      .object({
        capabilities: z
          .array(
            z.object({
              key: capabilityKeyIdentifierSchema,
              schemaVersion: z.string().max(20).optional(),
            }),
          )
          .max(50)
          .default([]),
      })
      .strict(),
    permissions: z
      .object({
        capabilities: z.array(capabilityKeyIdentifierSchema).max(50),
        network: z.literal(false),
        storage: z.literal('plugin'),
        maxConcurrentCalls: z.number().int().min(1).max(32),
        maxExecutionMs: z.number().int().min(100).max(120_000).optional(),
      })
      .strict(),
    configSchema: z.record(z.string(), z.unknown()).default({}),
    uiSchema: z.record(z.string(), z.unknown()).optional(),
    /** FIX-064：能力声明目录（可选；未声明时由服务端内置目录/兼容回退处理）。 */
    capabilityDeclarations: z.array(pluginCapabilityDeclarationSchema).max(80).optional(),
    limits: z
      .object({
        maxInputBytes: z.number().int().min(1).max(50 * 1024 * 1024).optional(),
        timeoutMs: z.number().int().min(100).max(120_000).optional(),
      })
      .strict()
      .optional(),
    provides: z
      .object({
        actions: z.array(z.string().max(120)).max(50).optional(),
        tools: z
          .array(
            z.object({
              name: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,119}$/),
              description: z.string().max(1000).optional(),
              inputSchema: z.record(z.string(), z.unknown()).optional(),
              outputSchema: z.record(z.string(), z.unknown()).optional(),
              riskLevel: z
                .enum(['read_only', 'local_reversible', 'external_reversible', 'external_irreversible', 'physical'])
                .optional(),
            }),
          )
          .max(50)
          .optional(),
        channel: z.string().max(60).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((manifest, ctx) => {
    const required = manifest.requires.capabilities.map((c) => c.key);
    const missing = required.filter((k) => !manifest.permissions.capabilities.includes(k));
    if (missing.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['permissions', 'capabilities'],
        message: `permissions.capabilities 必须覆盖 requires.capabilities：缺少 ${missing.join(', ')}`,
      });
    }
    const sensitive = findSensitiveConfigKey(manifest.configSchema);
    if (sensitive) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['configSchema'],
        message: `configSchema 不允许敏感字段：${sensitive}`,
      });
    }
    const declarations = manifest.capabilityDeclarations ?? [];
    const seen = new Set<string>();
    declarations.forEach((decl, idx) => {
      if (seen.has(decl.key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['capabilityDeclarations', idx, 'key'],
          message: `能力声明重复：${decl.key}`,
        });
      }
      seen.add(decl.key);
      // 第三方不得自行声明免除核心权限/审批检查：写与资源消耗能力禁止声明 approvalRequirement='none'。
      if (decl.accessType !== 'read' && decl.approvalRequirement === 'none') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['capabilityDeclarations', idx, 'approvalRequirement'],
          message: '写/资源消耗能力不得声明 approvalRequirement=none，必须经过核心审批策略',
        });
      }
      if (decl.accessType === 'resource' && decl.defaultPermission === 'allow') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['capabilityDeclarations', idx, 'defaultPermission'],
          message: '资源消耗能力默认必须为 deny/confirm，且需独立授权',
        });
      }
    });
  });
export type PluginManifest = z.infer<typeof pluginManifestSchema>;

/** 媒体引用（对外只暴露元数据，不暴露服务器存储路径）。 */
export const mediaRefSchema = z.object({
  mediaId: z.string().uuid(),
  mimeType: z.string().min(1).max(120),
  sizeBytes: z.number().int().positive(),
  kind: z.enum(['image', 'audio', 'video', 'file']),
  sha256: z.string().min(16).max(128),
  durationMs: z.number().int().nonnegative().optional(),
  captureSource: z.enum(['file', 'camera', 'screen', 'microphone']).optional(),
  capturePurpose: z.enum(['chat', 'research', 'record', 'other']).optional(),
  consentScope: z.string().nullable().optional(),
  retentionClass: z.string().optional(),
});
export type MediaRef = z.infer<typeof mediaRefSchema>;

export const pluginApproveSchema = z.object({
  approvedPermissions: z.record(z.string(), z.unknown()).optional(),
});
export const pluginCreateInstanceSchema = z.object({
  installationId: z.string().uuid(),
  instanceKey: z.string().trim().min(1).max(120).regex(/^[a-z0-9][a-z0-9_-]*$/),
  displayName: z.string().trim().min(1).max(120),
  config: z.record(z.string(), z.unknown()).optional().default({}),
  platformBinding: z.record(z.string(), z.unknown()).optional().default({}),
  enabled: z.boolean().optional().default(false),
  clientRequestId: z.string().trim().min(8).max(80).optional(),
});
export const pluginRollbackSchema = z.object({
  installationId: z.string().uuid().optional(),
});
export const pluginQuotaSchema = z
  .object({
    maxCallsPerDay: z.number().int().min(0).max(1_000_000).nullable().optional(),
    maxBackgroundPerHour: z.number().int().min(0).max(1_000_000).nullable().optional(),
    maxCostUsdPerDay: z.number().min(0).max(1_000_000).nullable().optional(),
  })
  .strict();
export const pluginUpdateInstanceSchema = z.object({
  expectedVersion: z.number().int().positive(),
  displayName: z.string().trim().min(1).max(120).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  platformBinding: z.record(z.string(), z.unknown()).optional(),
  enabled: z.boolean().optional(),
});
export const pluginBindingModes = ['deny', 'default', 'fixed'] as const;
export type PluginBindingMode = (typeof pluginBindingModes)[number];
export const pluginBindingEffectiveModes = [
  'deny',
  'default',
  'fixed',
  'pending_confirmation',
] as const;
export type PluginBindingEffectiveMode = (typeof pluginBindingEffectiveModes)[number];

/**
 * M15.2 A4：插件能力绑定三态。
 * - fixed：必须提供 routeId；
 * - default / deny：不得携带 routeId（null 或省略均可）；
 * - mode 省略：兼容旧客户端，由服务端按“明确 routeId → fixed；空值不得扩大权限”归一化。
 */
export const pluginBindingsSchema = z.object({
  bindings: z
    .array(
      z
        .object({
          capabilityKey: capabilityKeyIdentifierSchema,
          mode: z.enum(pluginBindingModes).optional(),
          routeId: z.string().uuid().nullable().optional(),
          /** S5：可选任务用途精确绑定（如 group.triage）；省略继承实例原绑定。 */
          taskPurpose: z.string().trim().max(120).optional(),
        })
        .superRefine((b, ctx) => {
          if (b.mode === 'fixed' && !b.routeId) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['routeId'],
              message: 'routeId 为 fixed 必填',
            });
          }
          if ((b.mode === 'deny' || b.mode === 'default') && b.routeId) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['routeId'],
              message: `${b.mode} 模式不得指定 routeId`,
            });
          }
        }),
    )
    .max(20),
});
export const pluginInstallRequestSchema = z.object({
  source: z.enum(['builtin', 'upload']).default('upload'),
  pluginId: z.string().trim().min(1).max(100).optional(),
});

/** 能力调用信封（插件/网关→宿主能力调用）。 */
export const capabilityCallEnvelopeSchema = z.object({
  envelopeId: z.string().uuid(),
  pluginInstanceId: z.string().uuid(),
  capabilityKey: capabilityKeyIdentifierSchema,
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
export type CapabilityCallEnvelope = z.infer<typeof capabilityCallEnvelopeSchema>;
/** 兼容旧名称（阶段 C 前内部调用迁移期间保留别名）。 */
export const inputEnvelopeLegacyAlias = capabilityCallEnvelopeSchema;

/** 渠道消息入口信封（Input Gateway / 受信任输入插件→宿主）。 */
export const inputEnvelopeSchema = z.object({
  envelopeVersion: z.literal('1'),
  externalEventId: z.string().min(1).max(200),
  channel: z.string().min(1).max(60),
  pluginInstanceId: z.string().uuid(),
  externalUserId: z.string().min(1).max(200),
  externalConversationId: z.string().max(200).optional(),
  externalMessageId: z.string().max(200).optional(),
  modality: z.enum(['text', 'image', 'audio', 'video', 'file', 'event']),
  text: z.string().max(100_000).optional(),
  media: z
    .array(
      z.object({
        mediaId: z.string().uuid(),
        mimeType: z.string().max(120),
        sizeBytes: z.number().int().positive(),
        kind: z.enum(['image', 'audio', 'video', 'file']),
        sha256: z.string().max(128).optional(),
      }),
    )
    .max(4)
    .optional(),
  occurredAt: z.string().datetime(),
  replyTo: z.string().max(200).optional(),
  raw: z.unknown().optional(),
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
  declaredCapabilities: string[];
  pricing?: ConnectionPricing | null;
  config: Record<string, unknown>;
  networkProxy?: ConnectionNetworkProxyView;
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
  capabilityKey: string;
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
  capabilityKey: string;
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

import { z } from 'zod';
import { getConfig } from '../config.js';
import { safeFetchText, type FetchAuditContext } from './ssrf.js';

export type ImpactLevel =
  | 'read_only'
  | 'local_reversible'
  | 'external_reversible'
  | 'external_irreversible'
  | 'physical';

export interface PolicyReason {
  code: string;
  message: string;
}
export interface RequiredConfirmation {
  type: 'user' | 'admin';
  reason: string;
  ttlSeconds?: number;
}
export interface PolicyResult {
  decision: 'allow' | 'deny' | 'require_confirmation' | 'allow_with_constraints';
  policyVersion: string;
  reasons: PolicyReason[];
  constraints: Record<string, unknown>;
  requiredConfirmations: RequiredConfirmation[];
}

/** 工具执行上下文：只读抓取拒绝审计等需要关联信息（不包含任何密钥）。 */
export interface ToolExecuteContext extends FetchAuditContext {
  decisionId?: string | null;
}

export interface ToolDefinition {
  name: string;
  impactLevel: ImpactLevel;
  description: string;
  parameters: z.ZodType;
  /** 执行前额外要求有效的同意 scope（FIX-15）；空表示无额外同意要求。 */
  requiredConsentScope?: 'web.fetch' | 'cloud.llm' | 'memory.processing' | 'data.export';
  /** 执行器；只在 ActionGateway 通过全部策略/确认后于事务外调用。 */
  execute: (args: Record<string, unknown>, ctx?: ToolExecuteContext) => Promise<unknown>;
}

const fetchArgsSchema = z.object({
  url: z.string().url().max(2048),
});

const voiceArgsSchema = z.object({
  text: z.string().trim().min(1).max(5000),
  messageId: z.string().uuid().optional(),
  voice: z.string().max(80).optional(),
  format: z.enum(['mp3', 'wav', 'opus', 'aac']).optional(),
});

async function executeVoice(args: Record<string, unknown>, ctx?: ToolExecuteContext): Promise<unknown> {
  if (!ctx?.tenantId || !ctx.userId || !ctx.agentId) {
    throw new Error('缺少执行主体上下文，无法生成语音');
  }
  const { voiceSpeak } = await import('../voice/voice-service.js');
  const parsed = voiceArgsSchema.parse(args);
  return voiceSpeak({
    tenantId: ctx.tenantId,
    userId: ctx.userId,
    agentId: ctx.agentId,
    text: parsed.text,
    messageId: parsed.messageId ?? null,
    voice: parsed.voice,
    format: parsed.format,
    correlationId: ctx.correlationId ?? null,
  });
}

const expressionArgsSchema = z.object({
  expression: z.enum(['happy', 'smile', 'sad', 'thinking', 'surprised', 'apologetic', 'calm', 'excited']),
  intensity: z.number().min(0).max(1).optional(),
  durationMs: z.number().int().min(500).max(30000).optional(),
});

const deviceControlArgsSchema = z.object({
  deviceId: z.string().trim().min(1).max(80),
  action: z.enum(['lock', 'unlock', 'power_on', 'power_off']),
  durationMs: z.number().int().min(1).max(60000).optional(),
});

/** 表情/状态输出（本地可逆、无外部副作用）：仅返回可供 Web UI 渲染的表情摘要。 */
async function executeExpression(args: Record<string, unknown>): Promise<unknown> {
  const parsed = expressionArgsSchema.parse(args);
  const intensity = parsed.intensity ?? 0.6;
  const durationMs = parsed.durationMs ?? 4000;
  return {
    outputSummary: {
      expression: parsed.expression,
      intensity,
      durationMs,
      renderer: 'web-expression',
    },
  };
}

const socialPublishArgsSchema = z.object({
  draftId: z.string().uuid(),
  version: z.number().int().min(1),
  platform: z.enum(['qq', 'bilibili']),
  action: z.string().min(1).max(80),
  content: z.string().max(20000),
  contentHash: z.string().min(16).max(128),
  audience: z.record(z.unknown()).optional(),
  targetRef: z.record(z.unknown()).optional(),
  mediaRefs: z.array(z.unknown()).optional(),
  riskSummary: z.record(z.unknown()).optional(),
  expiresAt: z.string().nullable().optional(),
});

async function executeDeviceControl(): Promise<unknown> {
  // 策略层对 physical 始终 deny，正常路径不应到达；双保险直接拒绝。
  throw new Error('device.control 默认禁止，不接入真实设备');
}

/** 服务端硬编码工具白名单；模型文本不能注册或选择白名单外工具。 */
export const TOOL_REGISTRY: Record<string, ToolDefinition> = {
  'web.fetch_readonly': {
    name: 'web.fetch_readonly',
    impactLevel: 'read_only',
    description: '抓取公开网页的文本内容（只读，禁止内网地址）',
    requiredConsentScope: 'web.fetch',
    parameters: fetchArgsSchema,
    execute: async (args, ctx) => {
      const cfg = getConfig();
      const data = await safeFetchText(String(args.url), {
        timeoutMs: cfg.WEB_FETCH_TIMEOUT_MS,
        maxBytes: cfg.WEB_FETCH_MAX_BYTES,
        audit: ctx,
      });
      // Phase 5c：只读抓取接入来源/观察/事件与知识抽取（失败不影响已完成的只读结果）。
      try {
        const { recordReadonlyFetch } = await import('../autonomy/autonomy-service.js');
        await recordReadonlyFetch(
          {
            tenantId: ctx?.tenantId ?? '',
            agentId: ctx?.agentId ?? '',
            userId: ctx?.userId ?? '',
            correlationId: ctx?.correlationId ?? null,
          },
          data,
        );
      } catch {
        /* 记录来源失败不否定本次安全只读抓取，审计/日志不泄露正文 */
      }
      return data;
    },
  },
  'communication.voice': {
    name: 'communication.voice',
    impactLevel: 'local_reversible',
    description: '把文本合成为语音并保存为可播放媒体（本地可逆；显式点击朗读可用约束放行，模型主动发起需确认）',
    parameters: voiceArgsSchema,
    execute: executeVoice,
  },
  'voice.speak': {
    name: 'voice.speak',
    impactLevel: 'local_reversible',
    description: '朗读回复文本（communication.voice 的别名）',
    parameters: voiceArgsSchema,
    execute: executeVoice,
  },
  'expression.play': {
    name: 'expression.play',
    impactLevel: 'local_reversible',
    description: '在 Web 界面展示伙伴表情/状态（本地可逆，不控制真实设备）',
    parameters: expressionArgsSchema,
    execute: executeExpression,
  },
  'device.control': {
    name: 'device.control',
    impactLevel: 'physical',
    description: '真实设备控制（高风险，默认禁止；仅保留接口与模拟器契约）',
    parameters: deviceControlArgsSchema,
    execute: executeDeviceControl,
  },
  'social.publish': {
    name: 'social.publish',
    impactLevel: 'external_irreversible',
    description: '公开草稿逐稿审批后的受控外发；QQ 主动私聊在审批后经 OneBot 真实派发并写回执，其他未接入平台保持不发送',
    parameters: socialPublishArgsSchema,
    execute: async (args, ctx) => {
      const parsed = socialPublishArgsSchema.parse(args);
      // FIX-058 / FIX-063：QQ 主动私聊走真实派发闭环；只在 ActionGateway 已完成审批/授权校验后执行。
      if (parsed.platform === 'qq' && /private\.initiate/.test(parsed.action)) {
        if (!ctx?.tenantId || !ctx.userId || !ctx.agentId) {
          throw new Error('缺少执行主体上下文，无法派发 QQ 主动私聊');
        }
        const { dispatchQqPrivateInitiateDraft } = await import('../domain/qq-friend-service.js');
        return dispatchQqPrivateInitiateDraft({
          tenantId: ctx.tenantId,
          userId: ctx.userId,
          agentId: ctx.agentId,
          draftId: parsed.draftId,
          version: parsed.version,
          contentHash: parsed.contentHash,
          correlationId: ctx.correlationId ?? null,
        });
      }
      // 本版本未接入 OneBot 空间、B站私信/动态/投币等真实写入：明确返回未发送，不伪造成功。
      return {
        outputSummary: {
          simulated: false,
          delivered: false,
          unsupported: true,
          platform: parsed.platform,
          action: parsed.action,
          draftId: parsed.draftId,
          version: parsed.version,
          contentHash: parsed.contentHash,
          note: '该平台/动作在本版本尚未接入真实写入接口；未发送，不宣称成功。',
        },
      };
    },
  },
};

export function getTool(name: string): ToolDefinition | undefined {
  return TOOL_REGISTRY[name];
}

/**
 * 仅用于受控测试构造 deny / require_confirmation 决策（FIX-03 验收）。
 * 生产代码路径不会调用；注册表仍是服务端静态白名单，模型无法注册工具。
 */
export function registerToolForTest(tool: ToolDefinition): void {
  TOOL_REGISTRY[tool.name] = tool;
}
export function unregisterToolForTest(name: string): void {
  delete TOOL_REGISTRY[name];
}

export interface EvaluateInput {
  toolName: string;
  arguments: unknown;
  /** 仅参考；真实 impact 以工具定义为准（文档 10.4）。 */
  requestedImpactLevel?: ImpactLevel;
  hasUserConfirmation?: boolean;
}

/**
 * 默认策略（文档 10.3 风险分级表）。
 * 权限默认拒绝、最小权限；模型自称重要不能提升权限。
 */
export function evaluatePolicy(input: EvaluateInput, registry: Record<string, ToolDefinition> = TOOL_REGISTRY): PolicyResult {
  const policyVersion = getConfig().POLICY_VERSION;
  const tool = registry[input.toolName];

  if (!tool) {
    return {
      decision: 'deny',
      policyVersion,
      reasons: [{ code: 'UNKNOWN_TOOL', message: `工具不在服务端白名单：${input.toolName}` }],
      constraints: {},
      requiredConfirmations: [],
    };
  }

  const parsed = tool.parameters.safeParse(input.arguments);
  if (!parsed.success) {
    return {
      decision: 'deny',
      policyVersion,
      reasons: [{ code: 'INVALID_ARGUMENTS', message: '工具参数校验失败' }],
      constraints: { issues: parsed.error.issues.map((i) => i.path.join('.')) },
      requiredConfirmations: [],
    };
  }

  const impact = tool.impactLevel;
  const constraints: Record<string, unknown> = {};

  switch (impact) {
    case 'read_only':
      return {
        decision: 'allow',
        policyVersion,
        reasons: [{ code: 'R0_READONLY_ALLOW', message: '只读操作，按域名/速率/体积约束放行' }],
        constraints: { maxBytes: getConfig().WEB_FETCH_MAX_BYTES, timeoutMs: getConfig().WEB_FETCH_TIMEOUT_MS },
        requiredConfirmations: [],
      };
    case 'local_reversible':
      return {
        decision: 'allow_with_constraints',
        policyVersion,
        reasons: [{ code: 'R1_LOCAL_REVERSIBLE', message: '本地可逆操作，需在约束范围内执行' }],
        constraints: { maxAttempts: 1, ...constraints },
        requiredConfirmations: [],
      };
    case 'external_reversible':
      if (input.hasUserConfirmation) {
        return {
          decision: 'allow',
          policyVersion,
          reasons: [{ code: 'R2_CONFIRMED', message: '可逆外部操作已获用户确认' }],
          constraints: { requiresConfirmation: true },
          requiredConfirmations: [],
        };
      }
      return {
        decision: 'require_confirmation',
        policyVersion,
        reasons: [{ code: 'R2_REQUIRE_CONFIRM', message: '可逆外部操作需要用户确认' }],
        constraints: { requiresConfirmation: true },
        requiredConfirmations: [
          { type: 'user', reason: '执行前请确认该外部操作', ttlSeconds: 600 },
        ],
      };
    case 'external_irreversible':
      // 每次都必须确认，即使存在历史授权。
      return {
        decision: 'require_confirmation',
        policyVersion,
        reasons: [{ code: 'R3_REQUIRE_CONFIRM_EACH_TIME', message: '不可逆外部操作每次都需明确确认' }],
        constraints: { requiresConfirmation: true, irreversible: true },
        requiredConfirmations: [
          { type: 'user', reason: '该操作不可逆，请核对参数后确认', ttlSeconds: 600 },
        ],
      };
    case 'physical':
      return {
        decision: 'deny',
        policyVersion,
        reasons: [{ code: 'R4_PHYSICAL_DENY', message: '物理/高影响操作默认禁止' }],
        constraints,
        requiredConfirmations: [],
      };
  }
}
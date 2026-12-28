/**
 * M15.5.2 FIX-011：主体工具/插件调用生产链。
 *
 * 生产入口：
 *  - Web 聊天：确定性工具命令/自然意图（零模型）或模型 ActionProposal → 本服务执行 → tool 消息回注；
 *  - QQ 私聊：仅允许 web.fetch_readonly 与显式 /tool 命令，群聊/非私有可见域一律拒绝；
 *  - 所有调用记录审计与 plugin_call_logs；失败不伪装成功；工具消息标记 technicalOnly/skipMemoryExtract/skipDiary。
 */
import { CHARACTER_EXPRESSIONS } from '@pilgrim/contracts';
import { query, withTransaction, getPool } from '../db/pool.js';
import { discoverPrivate } from '../plugins/private-tools.js';
import type { Owner } from '../plugins/private-ledger.js';
import { newId } from '../lib/ids.js';
import { writeAudit } from '../lib/audit.js';
import {
  listToolCapableInstances,
  executeSubjectPluginAction,
  type ToolCapableInstance,
} from '../plugins/manager.js';
import { proposeAction, executeAction } from '../actions/gateway.js';

export type SubjectToolChannel = 'web' | 'qq';
export type SubjectToolVisibility = 'private' | 'group' | string;

export interface SubjectToolDescriptor {
  privateOnly?: boolean;
  name: string;
  label: string;
  description: string;
  impactLevel: 'read_only' | 'local_reversible';
  source: 'builtin' | 'plugin';
  plugin: boolean;
  pluginInstanceId: string | null;
  pluginRuntimeRunning: boolean;
  channelAllowed: boolean;
  available: boolean;
  unavailableReason: string | null;
  inputHint: string;
}

export interface SubjectToolMatch {
  toolName: string;
  args: Record<string, unknown>;
  explicit: boolean;
  matchedBy: string;
}

export interface SubjectToolExecutionResult {
  status: 'succeeded' | 'failed' | 'denied' | 'invalid_arguments' | 'pending_confirmation';
  toolName: string;
  channel: SubjectToolChannel;
  visibilityScope: SubjectToolVisibility;
  plugin: boolean;
  pluginInvocationId: string | null;
  actionRequestId: string | null;
  errorCode: string | null;
  outputSummary: Record<string, unknown> | null;
  userMessage: string;
}

const CHANNEL_ALLOWLIST: Record<SubjectToolChannel, string[]> = {
  web: ['web.fetch_readonly', 'communication.voice', 'expression.play', 'device.status'],
  qq: ['web.fetch_readonly'],
};

const LABELS: Record<string, { label: string; description: string; hint: string }> = {
  'web.fetch_readonly': {
    label: '读取公开网页',
    description: '只读抓取公开 HTTP(S) 网页文本，禁止内网地址与未授权网络。',
    hint: '{"url":"https://example.com"}',
  },
  'communication.voice': {
    label: '生成语音',
    description: '把文本合成为语音并保存为可播放媒体（Web 可播放）。',
    hint: '{"text":"要朗读的文本"}',
  },
  'expression.play': {
    label: '展示表情',
    description: '在 Web 界面展示伙伴表情/状态（本地可逆，不控制真实设备）。',
    hint: JSON.stringify({ expression: CHARACTER_EXPRESSIONS.join('|') }),
  },
  'device.status': {
    label: '设备状态（模拟插件）',
    description: '通过已启用的设备插件读取状态；当前内置夹具为模拟设备，不代表真实设备。',
    hint: '{}',
  },
};

const EXPRESSION_MAP: Record<string, string> = {
  开心: 'happy',
  微笑: 'smile',
  难过: 'sad',
  思考: 'thinking',
  惊讶: 'surprised',
  道歉: 'apologetic',
  平静: 'calm',
  兴奋: 'excited',
  害羞: 'shy',
  卖萌: 'cute',
  无语: 'annoyed',
  黑脸: 'angry',
  困倦: 'sleepy',
  好奇: 'curious',
  得意: 'smug',
  日常: 'calm',
  生气: 'angry',
};

function pluginActionMap(instances: ToolCapableInstance[]): Map<string, ToolCapableInstance> {
  const map = new Map<string, ToolCapableInstance>();
  for (const inst of instances) {
    const actions = inst.manifest.provides?.actions ?? [];
    for (const action of actions) {
      if (inst.trustLevel!=='first_party' && inst.manifest.kind==='tool') continue;
      if (!map.has(action)) map.set(action, inst);
    }
  }
  return map;
}

/** 主体工具发现：仅返回已启用、已批准、通道白名单内的工具；不可用项也显式列出原因。 */
export async function discoverSubjectTools(
  tenantId: string,
  channel: SubjectToolChannel,
  visibilityScope: SubjectToolVisibility = 'private',
  owner?: Owner,
): Promise<SubjectToolDescriptor[]> {
  const instances = await listToolCapableInstances(tenantId).catch(() => [] as ToolCapableInstance[]);
  const actions = pluginActionMap(instances);
  const names = ['web.fetch_readonly', 'communication.voice', 'expression.play', 'device.status'];
  const builtins:SubjectToolDescriptor[]=names.map((name) => {
    const meta = LABELS[name] ?? { label: name, description: name, hint: '{}' };
    const inst = actions.get(name) ?? null;
    const channelAllowed = CHANNEL_ALLOWLIST[channel].includes(name) && !(channel === 'qq' && visibilityScope !== 'private');
    const notAllowedReason = !CHANNEL_ALLOWLIST[channel].includes(name)
      ? `当前通道（${channel}）不允许调用该工具`
      : channel === 'qq' && visibilityScope !== 'private'
        ? '群聊或其他非私有可见域不允许调用工具'
        : null;
    let available = channelAllowed;
    let unavailableReason: string | null = notAllowedReason;
    if (!unavailableReason && name === 'device.status' && !inst) {
      available = false;
      unavailableReason = '未启用提供 device.status 动作的设备插件实例';
    }
    if (!unavailableReason && name === 'web.fetch_readonly') {
      // 内置只读抓取始终受策略与网络授权约束；具体执行时仍会再次校验授权与 SSRF。
      available = true;
    }
    const plugin = name !== 'web.fetch_readonly' && inst !== null;
    return {
      name,
      label: meta.label,
      description: meta.description,
      impactLevel: name === 'web.fetch_readonly' ? 'read_only' : 'local_reversible',
      source: plugin ? 'plugin' : 'builtin',
      plugin,
      pluginInstanceId: inst?.instanceId ?? null,
      pluginRuntimeRunning: inst?.runtimeRunning ?? false,
      channelAllowed,
      available,
      unavailableReason,
      inputHint: meta.hint,
    };
  });
  if (owner?.tenantId===tenantId && channel==='web' && visibilityScope==='private') {
    builtins.push(...await discoverPrivate(owner,instances));
  }
  return builtins;
}

/** 供主体模型上下文使用的精简工具目录；只列出当前通道真实可用工具。 */
export async function buildSubjectToolPrompt(
  tenantId: string,
  channel: SubjectToolChannel,
  visibilityScope: SubjectToolVisibility = 'private',
  owner?: Owner,
): Promise<string> {
  const tools = (await discoverSubjectTools(tenantId, channel, visibilityScope,owner)).filter((t) => t.available);
  if (tools.length === 0) return '';
  const lines = tools.map((t) => t.privateOnly ? `- ${t.name}：只允许建议主人亲自输入 /tool 命令，禁止自动执行。字段 ${Object.keys(JSON.parse(t.inputHint).properties??{}).filter(k=>k!=='confirm'&&/^[a-zA-Z0-9_]+$/.test(k)).join(',')}` : `- ${t.name}：${t.description} 参数示例 ${t.inputHint}`);
  return [
    '【可用工具】以下工具由宿主策略与用户授权共同约束，仅在用户明确要求时使用。',
    ...lines,
    '如需调用，只输出如下 ActionProposal 块（不要声称已执行，宿主会执行并把真实结果作为工具消息回注）：',
    '```action-proposal',
    '{"toolName":"工具名","arguments":{},"rationale":"原因","evidenceRefs":[]}',
    '```',
  ].join('\n');
}

function extractUrl(text: string): string | null {
  const m = text.match(/https?:\/\/[^\s<>"'）)】]+/i);
  return m ? m[0].replace(/[.,;:!?。，；：！？]+$/, '') : null;
}

/**
 * 确定性工具意图匹配：只匹配明确命令/强意图模板，不拦截普通闲聊。
 * 返回 null 时继续走模型路径（模型可见可用工具目录并按 ActionProposal 执行）。
 */
export function matchDeterministicSubjectToolIntent(
  rawText: string,
  channel: SubjectToolChannel,
  visibilityScope: SubjectToolVisibility = 'private',
): SubjectToolMatch | null {
  const text = rawText.trim();
  if (!text || text.length > (channel==='web' && text.startsWith('/tool ')?18000:4000)) return null;
  if (channel === 'qq' && visibilityScope !== 'private') return null;

  // 1) 显式命令：/tool <name> <json> 或 调用工具 <name> <json>（全部通道）
  const cmd = text.match(/^(?:\/tool|调用工具|执行工具|用工具)\s+([a-z][a-z0-9_.-]*)\s*([\s\S]*)$/i);
  if (cmd) {
    const toolName = cmd[1]!.toLowerCase();
    const rawArgs = (cmd[2] ?? '').trim();
    let args: Record<string, unknown> = {};
    if (rawArgs) {
      try {
        const parsed = JSON.parse(rawArgs);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return { toolName, args: {}, explicit: true, matchedBy: 'invalid_json' };
        }
        args = parsed as Record<string, unknown>;
      } catch {
        return { toolName, args: {}, explicit: true, matchedBy: 'invalid_json' };
      }
    }
    return { toolName, args, explicit: true, matchedBy: 'explicit_command' };
  }

  // 2) 网页读取（Web/QQ 私有）：强意图模板或带明确动词的 URL
  const url = extractUrl(text);
  if (url && (/^(?:读网页|打开网页|抓取网页|读取网页|看看网页)\s*/u.test(text) || /(?:帮我|请)?(?:读一下|看看|打开|抓取|读取|总结一下|讲讲)(?:这个)?(?:网页|链接|页面)/u.test(text))) {
    return { toolName: 'web.fetch_readonly', args: { url }, explicit: true, matchedBy: 'web_fetch_intent' };
  }

  if (channel !== 'web') return null;

  // 3) 语音朗读（仅 Web，读取/语音工具需要 Web 播放面）
  const voice = text.match(/^(?:朗读|读给我听|用语音(?:说|读)|语音朗读|语音说)[:：\s]+([\s\S]{1,500})$/u);
  if (voice) {
    const content = voice[1]!.trim().replace(/^["“]|["”]$/g, '');
    if (content) return { toolName: 'communication.voice', args: { text: content }, explicit: true, matchedBy: 'voice_intent' };
  }

  // 4) 表情（仅 Web）
  const expr = text.match(/^(?:播放表情|展示表情|做个表情|来一个?表情)[:：\s]*(开心|微笑|难过|思考|惊讶|道歉|平静|兴奋|日常|生气|害羞|卖萌|无语|黑脸|困倦|好奇|得意)?[。.!！]?$/u);
  if (expr) {
    const key = expr[1] ?? '微笑';
    return {
      toolName: 'expression.play',
      args: { expression: EXPRESSION_MAP[key] ?? 'smile' },
      explicit: true,
      matchedBy: 'expression_intent',
    };
  }

  // 5) 模拟设备状态（仅 Web；设备控制动作绝不由主体直接调用）
  if (/^(?:查看|检查|看看|查询)?(?:模拟)?设备(?:状态|列表)?[？?。.!！]?$/u.test(text)) {
    return { toolName: 'device.status', args: {}, explicit: true, matchedBy: 'device_status_intent' };
  }

  return null;
}

function sanitizeArgs(toolName: string, raw: Record<string, unknown>): { ok: true; args: Record<string, unknown> } | { ok: false; message: string } {
  if (toolName === 'web.fetch_readonly') {
    const url = typeof raw.url === 'string' ? raw.url.trim() : '';
    if (!/^https?:\/\//i.test(url) || url.length > 2000) return { ok: false, message: 'web.fetch_readonly 需要合法的 http(s) URL' };
    return { ok: true, args: { url } };
  }
  if (toolName === 'communication.voice') {
    const text = typeof raw.text === 'string' ? raw.text.trim() : '';
    if (!text || text.length > 1000) return { ok: false, message: 'communication.voice 需要 1-1000 字文本' };
    return { ok: true, args: { text } };
  }
  if (toolName === 'expression.play') {
    const allowed: readonly string[] = CHARACTER_EXPRESSIONS;
    const expression = typeof raw.expression === 'string' ? raw.expression : '';
    if (!allowed.includes(expression)) return { ok: false, message: `expression 必须是 ${allowed.join('/')} 之一` };
    return { ok: true, args: { expression } };
  }
  if (toolName === 'device.status') {
    return { ok: true, args: {} };
  }
  return { ok: false, message: `未纳入主体工具白名单的动作：${toolName}` };
}

function truncate(input: unknown, max: number): string {
  const text = typeof input === 'string' ? input : JSON.stringify(input ?? '');
  const s = text ?? '';
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function summarizeOutput(toolName: string, output: Record<string, unknown>): { summary: Record<string, unknown>; message: string } {
  if (toolName === 'web.fetch_readonly') {
    const title = typeof output.title === 'string' ? output.title : '';
    const url = typeof output.url === 'string' ? output.url : '';
    const text = typeof output.text === 'string' ? output.text : '';
    const summary = { url, title, textExcerpt: truncate(text, 600), textLength: text.length };
    const message = [`已读取网页${title ? `「${title}」` : ''}${url ? `（${url}）` : ''}：`, truncate(text, 600)].join('\n');
    return { summary, message };
  }
  if (toolName === 'communication.voice') {
    const summary = {
      mediaId: output.mediaId ?? null,
      durationMs: output.durationMs ?? null,
      format: output.format ?? null,
    };
    return { summary, message: output.mediaId ? `已生成语音（mediaId=${String(output.mediaId)}），可在 Web 播放。` : '语音已生成。' };
  }
  if (toolName === 'expression.play') {
    const summary = { expression: output.expression ?? null, intensity: output.intensity ?? null, durationMs: output.durationMs ?? null };
    return { summary, message: `已展示表情：${String(summary.expression ?? '')}。` };
  }
  if (toolName === 'device.status') {
    const summary = {
      simulated: output.simulated === true,
      devices: Array.isArray(output.devices) ? output.devices.slice(0, 10) : [],
      note: typeof output.note === 'string' ? truncate(output.note, 200) : null,
    };
    return { summary, message: `设备状态（模拟插件，不代表真实设备）：${truncate(summary.devices, 500)}` };
  }
  return { summary: { output: truncate(output, 600) }, message: `工具 ${toolName} 已完成：${truncate(output, 400)}` };
}

async function auditTool(
  tenantId: string,
  agentId: string,
  userId: string,
  toolName: string,
  channel: SubjectToolChannel,
  visibilityScope: SubjectToolVisibility,
  outcome: 'success' | 'denied' | 'failure',
  reasonCode: string | null,
  correlationId: string | null,
  metadata: Record<string, unknown>,
): Promise<void> {
  await writeAudit(getPool(), {
    tenantId,
    actorType: 'agent_runtime',
    actorId: agentId,
    action: 'subject.tool.invoke',
    targetType: 'subject_tool',
    targetId: toolName,
    outcome,
    reasonCode,
    correlationId,
    metadata: { toolName, channel, visibilityScope, actorUserId: userId, ...metadata },
  }).catch(() => undefined);
}

/**
 * 执行一个主体工具。调用方必须传入真实会话/用户/通道上下文；本函数不创建用户消息也不发送渠道消息，
 * 仅执行工具并写审计；结果由 recordSubjectToolMessage 回注为 role=tool 消息。
 */
export async function executeSubjectTool(input: {
  tenantId: string;
  agentId: string;
  userId: string;
  channel: SubjectToolChannel;
  visibilityScope?: SubjectToolVisibility;
  toolName: string;
  args: Record<string, unknown>;
  source: 'deterministic' | 'model_action_proposal' | 'api';
  /** F044：自主执行模式由可信调用链显式传递；缺省按主对话 interactive，自主后台任务必须显式传 autonomous/scheduled/event/retry。 */
  permissionMode?: 'interactive' | 'autonomous' | 'scheduled' | 'event' | 'retry';
  correlationId?: string | null;
  invocationId?: string;
}): Promise<SubjectToolExecutionResult> {
  const {
    tenantId, agentId, userId, toolName, args, source,
    channel, visibilityScope = 'private', correlationId = null,
  } = input;
  const invocationId = input.invocationId ?? newId();
  const base: SubjectToolExecutionResult = {
    status: 'denied',
    toolName,
    channel,
    visibilityScope,
    plugin: false,
    pluginInvocationId: null,
    actionRequestId: null,
    errorCode: null,
    outputSummary: null,
    userMessage: '',
  };
  const deny = async (code: string, message: string, extra: Record<string, unknown> = {}) => {
    await auditTool(tenantId, agentId, userId, toolName, channel, visibilityScope, 'denied', code, correlationId, {
      source, invocationId, ...extra,
    });
    return { ...base, status: 'denied' as const, errorCode: code, userMessage: `无法使用工具 ${toolName}：${message}` };
  };

  if (channel === 'qq' && visibilityScope !== 'private') {
    return deny('VISIBILITY_SCOPE_DENIED', '群聊或其他非私有可见域不允许调用工具。');
  }
  const validated = sanitizeArgs(toolName, args);
  if (!validated.ok) {
    await auditTool(tenantId, agentId, userId, toolName, channel, visibilityScope, 'denied', 'TOOL_INVALID_ARGUMENTS', correlationId, {
      source, invocationId,
    });
    return { ...base, status: 'invalid_arguments', errorCode: 'TOOL_INVALID_ARGUMENTS', userMessage: `工具 ${toolName} 参数无效：${validated.message}` };
  }
  const safeArgs = validated.args;

  const tools = await discoverSubjectTools(tenantId, channel, visibilityScope);
  const descriptor = tools.find((t) => t.name === toolName);
  if (!descriptor) {
    return deny('TOOL_NOT_ALLOWED', '工具不在当前通道的主体工具白名单中。');
  }
  if (!descriptor.available) {
    return deny('TOOL_NOT_AVAILABLE', descriptor.unavailableReason ?? '工具当前不可用。');
  }

  // 插件动作（expression.play / communication.voice / device.status）：真实调用已启用的插件实例。
  if (descriptor.plugin && descriptor.pluginInstanceId) {
    try {
      const res = await executeSubjectPluginAction(tenantId, descriptor.pluginInstanceId, {
        invocationId,
        actionKind: toolName,
        payload: { ...safeArgs, args: safeArgs, source, channel, invocationId },
        deadlineMs: toolName === 'communication.voice' ? 45_000 : 15_000,
        context: { tenantId, agentId, userId, invocationId, actionKind: toolName, source, channel, permissionMode: input.permissionMode ?? 'interactive' },
      });
      if (res.status === 'succeeded') {
        const { summary, message } = summarizeOutput(toolName, res.outputSummary);
        await auditTool(tenantId, agentId, userId, toolName, channel, visibilityScope, 'success', null, correlationId, {
          source, invocationId, plugin: true, pluginInstanceId: descriptor.pluginInstanceId,
        });
        return {
          ...base,
          status: 'succeeded',
          plugin: true,
          pluginInvocationId: invocationId,
          outputSummary: summary,
          userMessage: message,
        };
      }
      const code = res.errorCode ?? 'PLUGIN_EXECUTION_FAILED';
      await auditTool(tenantId, agentId, userId, toolName, channel, visibilityScope, 'failure', code, correlationId, {
        source, invocationId, plugin: true, pluginInstanceId: descriptor.pluginInstanceId, pluginStatus: res.status,
      });
      return {
        ...base,
        status: res.status === 'unknown_external_outcome' ? 'pending_confirmation' : 'failed',
        plugin: true,
        pluginInvocationId: invocationId,
        errorCode: code,
        userMessage: `工具 ${toolName} 执行失败（${code}）；未确认成功，请检查插件状态后重试。`,
      };
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : 'PLUGIN_EXECUTION_FAILED';
      const msg = err instanceof Error ? err.message : '插件调用失败';
      await auditTool(tenantId, agentId, userId, toolName, channel, visibilityScope, 'failure', code, correlationId, {
        source, invocationId, plugin: true, pluginInstanceId: descriptor.pluginInstanceId,
      });
      return {
        ...base,
        status: 'failed',
        plugin: true,
        pluginInvocationId: invocationId,
        errorCode: code,
        userMessage: `工具 ${toolName} 执行失败（${code}）：${truncate(msg, 160)}`,
      };
    }
  }

  // 内置工具：走统一 Action Gateway（策略/授权/幂等/结果记录）。
  try {
    const proposal = await proposeAction(
      tenantId,
      agentId,
      { userId, correlationId: correlationId ?? undefined },
      {
        toolName,
        arguments: safeArgs,
        rationale: `主体工具调用（${source}）`,
        evidenceRefs: [],
      },
    );
    const reqRow = proposal.request as Record<string, unknown>;
    const actionRequestId = String(reqRow.id);
    const decision = proposal.policy.decision;
    if (decision === 'deny') {
      await auditTool(tenantId, agentId, userId, toolName, channel, visibilityScope, 'denied', 'POLICY_DENIED', correlationId, {
        source, invocationId, actionRequestId,
      });
      return {
        ...base,
        status: 'denied',
        actionRequestId,
        errorCode: 'POLICY_DENIED',
        userMessage: `无法使用工具 ${toolName}：${proposal.policy.reasons.join('；') || '策略拒绝'}。`,
      };
    }
    if (decision === 'require_confirmation' || String(reqRow.state) !== 'authorized') {
      await auditTool(tenantId, agentId, userId, toolName, channel, visibilityScope, 'denied', 'CONFIRMATION_REQUIRED', correlationId, {
        source, invocationId, actionRequestId, decision,
      });
      return {
        ...base,
        status: 'pending_confirmation',
        actionRequestId,
        errorCode: 'CONFIRMATION_REQUIRED',
        userMessage: `工具 ${toolName} 需要你在动作面板确认后才能执行。`,
      };
    }
    const execResult = await executeAction(tenantId, agentId, { userId, correlationId: correlationId ?? undefined }, actionRequestId);
    const payload = (execResult as { payload?: Record<string, unknown> }).payload ?? {};
    const result = (payload.result ?? {}) as Record<string, unknown>;
    const status = String(result.status ?? 'failed');
    if (status === 'succeeded') {
      const output = (result.outputSummary ?? {}) as Record<string, unknown>;
      const { summary, message } = summarizeOutput(toolName, output);
      await auditTool(tenantId, agentId, userId, toolName, channel, visibilityScope, 'success', null, correlationId, {
        source, invocationId, actionRequestId,
      });
      return {
        ...base,
        status: 'succeeded',
        actionRequestId,
        outputSummary: summary,
        userMessage: message,
      };
    }
    const code = result.errorCode ? String(result.errorCode) : 'TOOL_EXECUTION_FAILED';
    await auditTool(tenantId, agentId, userId, toolName, channel, visibilityScope, 'failure', code, correlationId, {
      source, invocationId, actionRequestId, actionStatus: status,
    });
    return {
      ...base,
      status: status === 'unknown_external_outcome' ? 'pending_confirmation' : 'failed',
      actionRequestId,
      errorCode: code,
      userMessage: `工具 ${toolName} 执行未成功（${code}）；没有把未确认的结果当作成功。`,
    };
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : 'TOOL_EXECUTION_FAILED';
    const msg = err instanceof Error ? err.message : '工具执行失败';
    await auditTool(tenantId, agentId, userId, toolName, channel, visibilityScope, 'failure', code, correlationId, {
      source, invocationId,
    });
    return {
      ...base,
      status: 'failed',
      errorCode: code,
      userMessage: `工具 ${toolName} 执行失败（${code}）：${truncate(msg, 160)}`,
    };
  }
}

/**
 * 结果回注：写入 role=tool 的 technicalOnly 消息（不进记忆提取、不进日记、不成为个人经历），
 * 可见域继承触发消息；content 只存截断后的结果摘要，不存完整网页正文。
 */
export async function recordSubjectToolMessage(input: {
  tenantId: string;
  agentId: string;
  userId: string;
  conversationId: string;
  triggerMessageId: string;
  source: 'deterministic' | 'model_action_proposal' | 'api';
  result: SubjectToolExecutionResult;
}): Promise<{ id: string; meta: Record<string, unknown> }> {
  const { tenantId, agentId, userId, conversationId, triggerMessageId, result } = input;
  const id = newId();
  const meta: Record<string, unknown> = {
    technicalOnly: true,
    skipMemoryExtract: true,
    skipDiary: true,
    skipObservation: true,
    toolName: result.toolName,
    toolStatus: result.status,
    toolChannel: result.channel,
    plugin: result.plugin,
    invocationId: result.pluginInvocationId ?? newId(),
    source: 'subject_tool',
    trigger: input.source,
    ...(result.actionRequestId ? { actionRequestId: result.actionRequestId } : {}),
    ...(result.pluginInvocationId ? { pluginInvocationId: result.pluginInvocationId } : {}),
    ...(result.errorCode ? { errorCode: result.errorCode } : {}),
  };
  const content = JSON.stringify({
    toolName: result.toolName,
    status: result.status,
    errorCode: result.errorCode,
    message: result.userMessage,
    outputSummary: result.outputSummary,
  });
  await withTransaction(async (client) => {
    const origin = await client.query<{ visibility_scope: string; owner_user_id: string | null; group_id: string | null }>(
      `SELECT visibility_scope, owner_user_id, group_id FROM messages
       WHERE id=$1 AND tenant_id=$2 AND conversation_id=$3 AND deleted_at IS NULL`,
      [triggerMessageId, tenantId, conversationId],
    );
    const originRow = origin.rows[0];
    if (!originRow) return;
    const vis = originRow.visibility_scope === 'group' ? 'group' : 'private';
    await client.query(
      `INSERT INTO messages(id, tenant_id, conversation_id, role, content, meta, visibility_scope, owner_user_id, group_id)
       VALUES ($1,$2,$3,'tool',$4,$5,$6,$7,$8)`,
      [id, tenantId, conversationId, content, JSON.stringify(meta), vis, originRow.owner_user_id ?? userId, vis === 'group' ? originRow.group_id : null],
    );
    await client.query(`UPDATE conversations SET updated_at=now() WHERE id=$1 AND tenant_id=$2`, [conversationId, tenantId]);
    await writeAudit(client, {
      tenantId,
      actorType: 'agent_runtime',
      actorId: agentId,
      action: 'subject.tool.result_injected',
      targetType: 'message',
      targetId: id,
      outcome: result.status === 'succeeded' ? 'success' : result.status === 'denied' ? 'denied' : 'failure',
      reasonCode: result.errorCode,
      correlationId: null,
      metadata: {
        conversationId, triggerMessageId, toolName: result.toolName, status: result.status,
        channel: result.channel, visibilityScope: result.visibilityScope, userId,
      },
    });
  });
  return { id, meta };
}

/** 供 API 路由使用：执行 + 回注，返回统一结构。 */
export async function invokeSubjectToolForConversation(input: {
  tenantId: string;
  agentId: string;
  userId: string;
  conversationId: string;
  triggerMessageId: string;
  channel: SubjectToolChannel;
  visibilityScope?: SubjectToolVisibility;
  toolName: string;
  args: Record<string, unknown>;
  source: 'deterministic' | 'model_action_proposal' | 'api';
  /** F044：自主执行模式显式透传；主对话缺省 interactive。 */
  permissionMode?: 'interactive' | 'autonomous' | 'scheduled' | 'event' | 'retry';
  correlationId?: string | null;
}): Promise<{ result: SubjectToolExecutionResult; toolMessageId: string | null }> {
  const result = await executeSubjectTool(input);
  let toolMessageId: string | null = null;
  try {
    const rec = await recordSubjectToolMessage({
      tenantId: input.tenantId,
      agentId: input.agentId,
      userId: input.userId,
      conversationId: input.conversationId,
      triggerMessageId: input.triggerMessageId,
      source: input.source,
      result,
    });
    toolMessageId = rec.id;
  } catch {
    toolMessageId = null;
  }
  return { result, toolMessageId };
}
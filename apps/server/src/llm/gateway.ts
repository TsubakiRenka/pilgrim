import type { ResolvedProvider } from '../settings/provider-service.js';
import { AppError } from '../lib/errors.js';
import { safeFetch } from '../lib/safe-http.js';
import { localNetworkPolicyForUrl, modelEndpointUrl } from '../connections/model-network-policy.js';
import { estimateTokensFromText, estimateLlmInputTokens } from '../capabilities/registry.js';

export type ChatRole = 'system' | 'developer' | 'user' | 'assistant' | 'tool';
export interface ChatToolCall {
  id: string;
  type: string;
  name: string;
  arguments: string;
}
export interface ChatMessage {
  role: ChatRole;
  content: string;
  name?: string;
  tool_call_id?: string;
  tool_calls?: Array<{ id?: string; type?: string; function: { name: string; arguments: string } }>;
}
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimated: boolean;
  /** 供应商回传的缓存命中输入 Token（已包含在 inputTokens 内）。 */
  cacheInputTokens?: number;
}
export type StreamChunk =
  | { type: 'delta'; text: string }
  | { type: 'done'; usage: Usage; model: string; finishReason: string; toolCalls?: ChatToolCall[] }
  | { type: 'error'; code: string; message: string; retryable: boolean };

export interface ChatArgs {
  messages: ChatMessage[];
  signal?: AbortSignal;
  timeoutMs?: number;
  temperature?: number;
  maxOutputTokens?: number;
  taskType?: string;
  tools?: unknown[];
  toolChoice?: unknown;
  responseSchema?: Record<string, unknown>;
}

export interface CompleteResult {
  text: string;
  usage: Usage;
  model: string;
  finishReason: string;
  toolCalls?: ChatToolCall[];
}

export interface EmbedResult {
  embedding: number[];
  model: string;
}

export interface LlmPort {
  readonly kind: string;
  streamChat(args: ChatArgs): AsyncIterable<StreamChunk>;
  complete(args: ChatArgs): Promise<CompleteResult>;
  embed(input: string, signal?: AbortSignal): Promise<EmbedResult>;
}

/** 兼容既有上下文窗口估算口径（m82 契约）；LLM 费用/用量回退估算统一走 estimateUsageTokens / estimateLlmInputTokens（F058/NEW-06）。 */
export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export function estimateUsageTokens(text: string): number {
  if (!text) return 1;
  return Math.max(1, estimateTokensFromText(text));
}

function sumInput(args: ChatArgs): number {
  return estimateLlmInputTokens(args as unknown as Record<string, unknown>);
}

/** FIX-27：HTTP 状态分类（纯函数便于单测）：不回显上游原始响应体，避免泄露敏感信息。 */
export function classifyHttpError(status: number): AppError {
  if (status === 429) {
    return new AppError('PROVIDER_UNAVAILABLE', '模型服务限流（429），请稍后重试', { retryable: true });
  }
  if (status >= 500) {
    return new AppError('PROVIDER_UNAVAILABLE', `模型服务暂时不可用（${status}）`, { retryable: true });
  }
  if (status === 401 || status === 403) {
    return new AppError('PROVIDER_UNAVAILABLE', '模型服务鉴权失败，请检查 API Key 或权限');
  }
  if (status === 404) {
    return new AppError('PROVIDER_UNAVAILABLE', '模型接口路径不存在（404），请检查 Base URL 与模型名');
  }
  if (status === 400 || status === 422) {
    return new AppError('PROVIDER_UNAVAILABLE', `模型服务拒绝了请求参数（${status}）`);
  }
  return new AppError('PROVIDER_UNAVAILABLE', `模型调用失败（${status}）`);
}

/** FIX-27：网络层错误分类：区分用户取消、超时、连接失败。 */
export function classifyNetworkError(err: unknown, externalAborted: boolean): AppError {
  if (externalAborted) return new AppError('EXPIRED', '生成已取消', { retryable: false });
  if (err instanceof AppError) return err;
  const name = err instanceof Error ? err.name : '';
  const msg = err instanceof Error ? err.message : '';
  const code = (err as { code?: string } | null)?.code;
  const timedOut =
    name === 'TimeoutError' || name === 'AbortError' || /timeout|timed out|abort/i.test(msg);
  if (timedOut) return new AppError('PROVIDER_TIMEOUT', '模型响应超时', { retryable: true, cause: err });
  if (code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ECONNRESET' || code === 'ECONNREFUSED' || code === 'ENOTFOUND') {
    return new AppError('PROVIDER_UNAVAILABLE', '无法连接模型服务', { retryable: true, cause: err });
  }
  return new AppError('PROVIDER_UNAVAILABLE', '模型服务请求失败', { retryable: true, cause: err });
}

/** 流式错误码映射（对客户端可安全展示的固定文案）。 */
function chunkFromError(e: AppError): StreamChunk {
  return { type: 'error', code: e.code, message: e.message, retryable: e.retryable };
}

class FakeLlm implements LlmPort {
  readonly kind = 'fake';
  private model = 'fake-deterministic';

  private buildReply(messages: ChatMessage[], taskType?: string): string {
    const systemText = messages.find((m) => m.role === 'system')?.content ?? '';
    const lastUserContent = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    if (systemText.includes('日记素材提炼器')) {
      try {
        const parsed = JSON.parse(lastUserContent) as { candidates?: Array<{ text: string; occurredAt?: string; refs?: string[] }> };
        const facts = (parsed.candidates ?? [])
          .filter((c) => Array.isArray(c.refs) && c.refs.length > 0 && c.text)
          .slice(0, 4)
          .map((c) => ({ text: c.text, occurredAt: c.occurredAt, refs: c.refs }));
        return JSON.stringify({
          content: facts[0]?.text ?? '今天留下一段平静的记录。',
          facts,
          feelings: [],
          speculation: [],
        });
      } catch {
        return JSON.stringify({ content: '', facts: [], feelings: [], speculation: [] });
      }
    }
    if (systemText.includes('日记主体反思者')) {
      try {
        const parsed = JSON.parse(lastUserContent) as { l1Material?: { summary?: string; facts?: Array<{ text: string; occurredAt?: string; refs?: string[] }> } };
        const facts = parsed.l1Material?.facts ?? [];
        const lead = facts[0]?.text ?? parsed.l1Material?.summary ?? '';
        return JSON.stringify({
          content: lead ? `今天最想记住的是：${lead}。` : '',
          facts,
          feelings: [],
          speculation: [],
        });
      } catch {
        return JSON.stringify({ content: '', facts: [], feelings: [], speculation: [] });
      }
    }
    if (systemText.includes('成长瞬间提炼器') || systemText.includes('共同经历提炼器')) {
      try {
        const parsed = JSON.parse(lastUserContent) as { items?: Array<{ id: string; title: string; summary: string }> };
        return JSON.stringify({
          items: (parsed.items ?? []).map((x) => ({ id: x.id, title: x.title, summary: x.summary })),
          skipped: [],
        });
      } catch {
        return JSON.stringify({ items: [], skipped: [] });
      }
    }
    if (taskType === 'memory_extraction') {
      return FakeLlm.extractMemories(messages);
    }
    if (taskType === 'reflection') {
      return FakeLlm.reflect(messages);
    }
    if (taskType === 'planning') {
      return FakeLlm.plan(messages);
    }
    if (taskType === 'knowledge_extract') {
      return FakeLlm.extractKnowledge(messages);
    }
    if (taskType === 'proactive') {
      return FakeLlm.proactive(messages);
    }
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    const input = (lastUser?.content ?? '').trim();
    if (!input) return '我在。';
    // 演示：`!fetch <url>` 触发一条结构化 ActionProposal，走服务端白名单与策略引擎（FIX-21）。
    // 上下文构建器会给最后一条用户消息附加来源标签前缀，因此用多行匹配行尾的指令而非整串锚定。
    const fetchMatch = /[!！]fetch\s+(https?:\/\/\S+)\s*$/im.exec(input);
    if (fetchMatch) {
      const proposal = {
        toolName: 'web.fetch_readonly',
        arguments: { url: fetchMatch[1] },
        rationale: '用户请求抓取公开网页文本',
        evidenceRefs: [],
      };
      return [
        `我想请求抓取这个网页（只读）。`,
        '```action-proposal',
        JSON.stringify(proposal),
        '```',
        '该动作需由策略引擎评估并在授权页确认后才会执行。',
      ].join('\n');
    }
    // 确定性回复：不调用网络，便于 Golden/离线演示与测试。
    return `（演示模型）我收到了：「${input.slice(0, 120)}」。当前为内置 Fake Provider，配置真实 OpenAI 兼容接口后可获得完整对话能力。`;
  }

  /** 极简确定性“记忆候选”提取，仅用于 M3 闭环演示；真实提取由模型 + zod 校验。 */
  private static extractMemories(messages: ChatMessage[]): string {
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    const text = lastUser?.content ?? '';
    const candidates: { content: string; memoryType: string }[] = [];
    const patterns: { re: RegExp; type: string }[] = [
      { re: /我(?:最喜欢|喜欢|爱)([^。！？\n]{2,60})/g, type: 'preference' },
      { re: /我是([^。！？\n]{2,40})/g, type: 'semantic' },
      { re: /我叫([^。！？\n]{2,40})/g, type: 'semantic' },
    ];
    for (const { re, type } of patterns) {
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        candidates.push({ content: m[0], memoryType: type });
      }
    }
    return JSON.stringify({ memories: candidates.slice(0, 3) });
  }

  /** v0.3 Phase 4：确定性知识抽取（仅本地演示/集成测试用），逐字 excerpt 必须来自来源文本。 */
  private static extractKnowledge(messages: ChatMessage[]): string {
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    const text = lastUser?.content ?? '';
    if (text.includes('[SIMULATE_KNOWLEDGE_INVALID]')) {
      return '这不是合法的知识抽取 JSON 输出';
    }
    const m = /<<<SOURCE_TEXT_BEGIN>>>([\s\S]*?)<<<SOURCE_TEXT_END>>>/.exec(text);
    const source = (m?.[1] ?? '').trim();
    if (!source) return JSON.stringify({ items: [] });
    const sentences = source
      .split(/[。！？!?\n]+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 6)
      .slice(0, 3);
    if (sentences.length === 0) return JSON.stringify({ items: [] });
    if (text.includes('[SIMULATE_KNOWLEDGE_NO_EVIDENCE]')) {
      return JSON.stringify({
        items: [{ statement: sentences[0], knowledgeType: 'fact', confidence: 0.5, evidenceRole: 'supports' }],
      });
    }
    const items = sentences.map((s) => {
      const excerpt = s.slice(0, 100);
      return {
        statement: s.slice(0, 200),
        knowledgeType: 'fact',
        subject: '来源摘录',
        predicate: '陈述',
        object: excerpt,
        summary: s.slice(0, 120),
        conditions: [],
        limitations: [],
        domainTags: ['自动抽取'],
        confidence: 0.6,
        evidenceRole: 'supports',
        excerpt,
        locator: '正文',
      };
    });
    if (source.includes('[CONTRADICT]')) {
      const first = items[0]!;
      items.push({
        ...first,
        evidenceRole: 'refutes',
        excerpt: first.excerpt,
        statement: first.statement,
        summary: first.summary,
      });
    }
    return JSON.stringify({ items });
  }

  /** M5.6：确定性反思提案，仅引用提示中 EVIDENCE_IDS 的第一条证据，便于集成测试。 */
  private static reflect(messages: ChatMessage[]): string {
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    const text = lastUser?.content ?? '';
    // 集成测试：会话含指定标记时模拟模型返回非法反思输出（用于验证不落提案并进死信/审计）。
    if (text.includes('[SIMULATE_REFLECTION_INVALID]')) {
      return '这不是合法的 JSON 反思输出';
    }
    const line = /^EVIDENCE_IDS:\s*(.*)$/m.exec(text)?.[1] ?? '';
    const ids = line
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter((s) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s));
    if (ids.length === 0) return JSON.stringify({ proposals: [] });
    return JSON.stringify({
      proposals: [
        {
          targetType: 'memory',
          operation: 'add',
          proposedPatch: {
            content: '反思提案（演示）：最近一次行动与对话留下了可复用的操作经验。',
            memoryType: 'procedural',
          },
          evidenceRefs: [ids[0]],
          confidence: 0.35,
          rationale: 'Fake Provider 基于最近行动结果与引用证据生成的待审批反思提案。',
        },
      ],
    });
  }

  /** M6：确定性规划输出（兴趣复审 / 目标规划），引用提示中 EVIDENCE_IDS 的第一条证据。 */
  private static plan(messages: ChatMessage[]): string {
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    const text = lastUser?.content ?? '';
    if (text.includes('[SIMULATE_PLANNING_INVALID]')) {
      return '这不是合法的 JSON 规划输出';
    }
    const line = /^EVIDENCE_IDS:\s*(.*)$/m.exec(text)?.[1] ?? '';
    const ids = line
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter((s) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s));
    if (text.includes('TASK: interest.review')) {
      if (ids.length === 0 || text.includes('[SIMULATE_INTEREST_NO_GOAL]')) {
        return JSON.stringify({ goals: [] });
      }
      return JSON.stringify({
        goals: [
          {
            title: '探索兴趣提案（演示）',
            description: '由兴趣复审生成的待审批目标提案，需用户确认后才会推进。',
            successCriteria: ['完成一次受控探索并留下可复用记录'],
            constraints: ['遵守预算与授权范围', '不执行外部副作用动作'],
            priority: 30,
            resourceBudget: { maxModelCalls: 2, maxTokens: 2000, maxCost: 0.1, maxDurationSeconds: 60 },
            evidenceRefs: [ids[0]],
            rationale: 'Fake Provider 基于兴趣与引用证据生成的待审批目标提案。',
          },
        ],
      });
    }
    if (ids.length === 0 || text.includes('[SIMULATE_PLANNING_NO_ACTION]')) {
      return JSON.stringify({ action: null });
    }
    return JSON.stringify({
      toolName: 'web.fetch_readonly',
      arguments: { url: 'https://example.com' },
      rationale: 'Fake Provider 目标规划：读取公开网页以推进目标（需策略评估）',
      evidenceRefs: [ids[0]],
    });
  }

  /** M6：确定性主动消息输出（合法 JSON）。 */
  private static proactive(messages: ChatMessage[]): string {
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    const text = lastUser?.content ?? '';
    if (text.includes('[SIMULATE_PROACTIVE_INVALID]')) {
      return '这不是合法的 JSON 主动消息输出';
    }
    return JSON.stringify({
      message: '（主动关心）最近还好吗？想起之前聊到的目标，想听听你的进展。',
    });
  }

  async *streamChat(args: ChatArgs): AsyncIterable<StreamChunk> {
    const reply = this.buildReply(args.messages, args.taskType);
    const inputTokens = sumInput(args);
    const step = 8;
    for (let i = 0; i < reply.length; i += step) {
      if (args.signal?.aborted) {
        // 被调用方取消（用户停止/断开/同意撤销）不是错误，产出 cancelled 语义的 error 分片由路由区分。
        yield { type: 'error', code: 'EXPIRED', message: '已取消', retryable: false };
        return;
      }
      yield { type: 'delta', text: reply.slice(i, i + step) };
    }
    const outputTokens = estimateUsageTokens(reply);
    yield {
      type: 'done',
      usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, estimated: true },
      model: this.model,
      finishReason: 'stop',
    };
  }

  async complete(args: ChatArgs): Promise<CompleteResult> {
    const text = this.buildReply(args.messages, args.taskType);
    const inputTokens = sumInput(args);
    const outputTokens = estimateUsageTokens(text);
    return {
      text,
      usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, estimated: true },
      model: this.model,
      finishReason: 'stop',
    };
  }

  async embed(input: string): Promise<EmbedResult> {
    // Fake 无真实向量模型：确定性 1536 维散列向量，仅用于本地链路演示/测试。
    const out = new Array<number>(1536).fill(0);
    for (let i = 0; i < input.length; i++) {
      out[(input.charCodeAt(i) + i * 31) % 1536]! += 0.01;
    }
    return { embedding: out, model: 'fake-embedding' };
  }
}

function mapToolCalls(raw: unknown): ChatToolCall[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ChatToolCall[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const fn = r.function && typeof r.function === 'object' ? r.function as Record<string, unknown> : {};
    const name = typeof fn.name === 'string' ? fn.name : '';
    if (!name) continue;
    const argsRaw = fn.arguments;
    const args = typeof argsRaw === 'string' ? argsRaw : JSON.stringify(argsRaw ?? {});
    out.push({
      id: typeof r.id === 'string' && r.id ? r.id : `call_${i}`,
      type: typeof r.type === 'string' ? r.type : 'function',
      name,
      arguments: args,
    });
  }
  return out.length > 0 ? out : undefined;
}

function serializeChatMessage(m: ChatMessage): Record<string, unknown> {
  const out: Record<string, unknown> = { role: m.role, content: m.content };
  if (m.name) out.name = m.name;
  if (m.role === 'tool' && m.tool_call_id) out.tool_call_id = m.tool_call_id;
  if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) out.tool_calls = m.tool_calls;
  return out;
}

class OpenAiCompatibleLlm implements LlmPort {
  readonly kind = 'openai_compatible';
  constructor(private readonly provider: ResolvedProvider) {}

  private endpoint(suffix: string): string {
    try {
      return modelEndpointUrl(this.provider.baseUrl ?? '', suffix);
    } catch (err) {
      if (err instanceof AppError) throw new AppError('PROVIDER_UNAVAILABLE', '未配置 Base URL', { cause: err });
      throw err;
    }
  }

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      ...(this.provider.apiKey ? { Authorization: `Bearer ${this.provider.apiKey}` } : {}),
    };
  }

  /**
   * 仅当连接显式声明 local_only + allowPrivateNetwork 时，为“本次实际端点 URL”构造
   * 绑定协议/主机/端口/精确路径的本地网络策略；不再返回可扩散的布尔放行开关。
   */
  private localNetworkOptions(suffix: string): {
    localNetworkPolicy?: NonNullable<ReturnType<typeof localNetworkPolicyForUrl>>;
    maxRedirects?: number;
    proxy?: import('../connections/network-proxy.js').OutboundProxy | null;
  } {
    const url = this.endpoint(suffix);
    const policy = localNetworkPolicyForUrl(url, this.provider.dataPolicy);
    if (policy) {
      if (this.provider.proxy) {
        throw new AppError('POLICY_DENIED', '本地/私网模型连接禁止经代理出站');
      }
      return { localNetworkPolicy: policy, maxRedirects: 0 };
    }
    return { proxy: this.provider.proxy ?? null };
  }

  /** 官方 OpenAI Chat Completions 推荐 max_completion_tokens；兼容端点保持 max_tokens，可用连接 config.maxTokensParameter 显式覆盖。 */
  private maxTokensField(): 'max_completion_tokens' | 'max_tokens' {
    const override = this.provider.config?.maxTokensParameter;
    if (override === 'max_completion_tokens' || override === 'max_tokens') return override;
    try {
      const host = new URL(this.provider.baseUrl ?? '').hostname.toLowerCase();
      if (host === 'api.openai.com') return 'max_completion_tokens';
    } catch { /* fallthrough */ }
    return 'max_tokens';
  }

  private buildChatBody(args: ChatArgs, stream: boolean, includeStreamOptions = true): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: this.provider.chatModel ?? 'default',
      messages: args.messages.map(serializeChatMessage),
      stream,
    };
    const cfgIncludeUsage = this.provider.config?.streamIncludeUsage !== false;
    if (stream && includeStreamOptions && cfgIncludeUsage) {
      body.stream_options = { include_usage: true };
    }
    if (args.temperature !== undefined) body.temperature = args.temperature;
    if (args.maxOutputTokens !== undefined) body[this.maxTokensField()] = args.maxOutputTokens;
    if (Array.isArray(args.tools) && args.tools.length > 0) body.tools = args.tools;
    if (args.toolChoice !== undefined) body.tool_choice = args.toolChoice;
    if (args.responseSchema) {
      const rs = args.responseSchema;
      const nested = typeof rs.name === 'string' && rs.schema && typeof rs.schema === 'object'
        ? { name: rs.name, strict: rs.strict !== false, schema: rs.schema }
        : { name: 'pilgrim_response', strict: true, schema: rs };
      body.response_format = { type: 'json_schema', json_schema: nested };
    }
    return body;
  }

  /** 返回 signal 与清理函数；调用结束必须 cancel 以清除定时器。 */
  private timeoutSignal(timeoutMs: number, external?: AbortSignal): { signal: AbortSignal; cancel: () => void } {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
    timer.unref?.();
    const onAbort = () => controller.abort(external?.reason ?? new Error('aborted'));
    if (external) {
      if (external.aborted) onAbort();
      else external.addEventListener('abort', onAbort, { once: true });
    }
    return {
      signal: controller.signal,
      cancel: () => {
        clearTimeout(timer);
        external?.removeEventListener('abort', onAbort);
      },
    };
  }

  async *streamChat(args: ChatArgs): AsyncIterable<StreamChunk> {
    const timeoutMs = args.timeoutMs ?? 60_000;
    const { signal, cancel } = this.timeoutSignal(timeoutMs, args.signal);
    let res: Response;
    const sentStreamOptions = this.provider.config?.streamIncludeUsage !== false;
    try {
      res = await safeFetch(this.endpoint('/chat/completions'), {
        method: 'POST',
        headers: this.headers(),
        signal,
        timeoutMs,
        maxBytes: 50 * 1024 * 1024,
        allowAuthorization: true,
        ...this.localNetworkOptions('/chat/completions'),
        body: JSON.stringify(this.buildChatBody(args, true, sentStreamOptions)),
      });
      // NEW-10：部分 OpenAI 兼容网关/旧版 Ollama 不支持 stream_options，返回 400/422 时降级去掉该字段重试一次。
      if ((res.status === 400 || res.status === 422) && sentStreamOptions && !args.signal?.aborted) {
        await res.body?.cancel().catch(() => undefined);
        res = await safeFetch(this.endpoint('/chat/completions'), {
          method: 'POST',
          headers: this.headers(),
          signal,
          timeoutMs,
          maxBytes: 50 * 1024 * 1024,
          allowAuthorization: true,
          ...this.localNetworkOptions('/chat/completions'),
          body: JSON.stringify(this.buildChatBody(args, true, false)),
        });
      }
    } catch (err) {
      cancel();
      yield chunkFromError(classifyNetworkError(err, args.signal?.aborted === true));
      return;
    }

    if (!res.ok || !res.body) {
      const e = classifyHttpError(res.status);
      cancel();
      yield chunkFromError(e);
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let outputText = '';
    let usage: Usage | null = null;
    let finishReason = 'stop';
    const toolAccum = new Map<number, { id: string; type: string; name: string; args: string }>();

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const data = trimmed.slice(5).trim();
          if (data === '[DONE]') continue;
          try {
            const json = JSON.parse(data);
            const choice = json.choices?.[0];
            const delta = choice?.delta?.content;
            if (typeof delta === 'string' && delta) {
              outputText += delta;
              yield { type: 'delta', text: delta };
            }
            const deltaToolCalls = choice?.delta?.tool_calls;
            if (Array.isArray(deltaToolCalls)) {
              for (let ti = 0; ti < deltaToolCalls.length; ti++) {
                const tc = deltaToolCalls[ti] as Record<string, unknown>;
                if (!tc || typeof tc !== 'object') continue;
                const idx = typeof tc.index === 'number' ? tc.index : ti;
                const cur = toolAccum.get(idx) ?? { id: '', type: 'function', name: '', args: '' };
                if (typeof tc.id === 'string' && tc.id) cur.id = tc.id;
                if (typeof tc.type === 'string' && tc.type) cur.type = tc.type;
                const fn = tc.function && typeof tc.function === 'object' ? tc.function as Record<string, unknown> : {};
                if (typeof fn.name === 'string' && fn.name) cur.name += fn.name;
                if (typeof fn.arguments === 'string') cur.args += fn.arguments;
                toolAccum.set(idx, cur);
              }
            }
            if (choice?.finish_reason) finishReason = choice.finish_reason;
            if (json.usage) {
              const cached = Number(json.usage.prompt_tokens_details?.cached_tokens ?? 0);
              usage = {
                inputTokens: json.usage.prompt_tokens ?? 0,
                outputTokens: json.usage.completion_tokens ?? 0,
                totalTokens: json.usage.total_tokens ?? 0,
                estimated: false,
                ...(Number.isFinite(cached) && cached > 0 ? { cacheInputTokens: Math.min(cached, json.usage.prompt_tokens ?? cached) } : {}),
              };
            }
          } catch {
            // 忽略心跳/非 JSON 分片。
          }
        }
      }
    } catch (err) {
      // 流中断/取消/超时：明确产出错误分片，不假装正常完成。
      yield chunkFromError(classifyNetworkError(err, args.signal?.aborted === true));
      return;
    } finally {
      reader.releaseLock();
      cancel();
    }

    if (!usage) {
      const outputTokens = estimateUsageTokens(outputText);
      const inputTokens = sumInput(args);
      usage = { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, estimated: true };
    }
    const streamToolCalls: ChatToolCall[] = [...toolAccum.entries()]
      .sort((a, b) => a[0] - b[0])
      .filter(([, v]) => v.name)
      .map(([idx, v]) => ({ id: v.id || `call_${idx}`, type: v.type || 'function', name: v.name, arguments: v.args || '{}' }));
    yield {
      type: 'done',
      usage,
      model: this.provider.chatModel ?? 'default',
      finishReason,
      ...(streamToolCalls.length > 0 ? { toolCalls: streamToolCalls } : {}),
    };
  }

  async complete(args: ChatArgs): Promise<CompleteResult> {
    const timeoutMs = args.timeoutMs ?? 60_000;
    const { signal, cancel } = this.timeoutSignal(timeoutMs, args.signal);
    let res: Response;
    try {
      res = await safeFetch(this.endpoint('/chat/completions'), {
        method: 'POST',
        headers: this.headers(),
        signal,
        timeoutMs,
        allowAuthorization: true,
        ...this.localNetworkOptions('/chat/completions'),
        body: JSON.stringify(this.buildChatBody(args, false)),
      });
    } catch (err) {
      cancel();
      throw classifyNetworkError(err, args.signal?.aborted === true);
    }
    try {
      if (!res.ok) {
        throw classifyHttpError(res.status);
      }
      const json = (await res.json()) as {
        choices?: { message?: { content?: string | null; tool_calls?: unknown[] }; finish_reason?: string }[];
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
          prompt_tokens_details?: { cached_tokens?: number };
        };
      };
      const contentRaw = json.choices?.[0]?.message?.content;
      const text = typeof contentRaw === 'string' ? contentRaw : '';
      const toolCalls = mapToolCalls(json.choices?.[0]?.message?.tool_calls);
      const cachedTokens = Number(json.usage?.prompt_tokens_details?.cached_tokens ?? 0);
      const usage: Usage = json.usage
        ? {
            inputTokens: json.usage.prompt_tokens ?? 0,
            outputTokens: json.usage.completion_tokens ?? 0,
            totalTokens: json.usage.total_tokens ?? 0,
            estimated: false,
            ...(Number.isFinite(cachedTokens) && cachedTokens > 0
              ? { cacheInputTokens: Math.min(cachedTokens, json.usage.prompt_tokens ?? cachedTokens) }
              : {}),
          }
        : (() => {
            const outputTokens = estimateUsageTokens(text);
            const inputTokens = sumInput(args);
            return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, estimated: true };
          })();
      return {
        text,
        usage,
        model: this.provider.chatModel ?? 'default',
        finishReason: json.choices?.[0]?.finish_reason ?? 'stop',
        ...(toolCalls ? { toolCalls } : {}),
      };
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError('PROVIDER_UNAVAILABLE', '模型响应格式异常', { retryable: true, cause: err });
    } finally {
      cancel();
    }
  }

  async embed(input: string, external?: AbortSignal): Promise<EmbedResult> {
    const model = this.provider.embeddingModel;
    if (!model) throw new AppError('PROVIDER_UNAVAILABLE', '当前 Provider 未配置嵌入模型');
    const { signal, cancel } = this.timeoutSignal(30_000, external);
    try {
      let res: Response;
      try {
        res = await safeFetch(this.endpoint('/embeddings'), {
          method: 'POST',
          headers: this.headers(),
          signal,
          timeoutMs: 30_000,
          allowAuthorization: true,
          ...this.localNetworkOptions('/embeddings'),
          body: JSON.stringify({ model, input }),
        });
      } catch (err) {
        throw classifyNetworkError(err, external?.aborted === true);
      }
      if (!res.ok) throw classifyHttpError(res.status);
      const json = (await res.json()) as { data?: { embedding?: unknown }[] };
      const emb = json.data?.[0]?.embedding;
      if (!Array.isArray(emb) || !emb.every((n) => typeof n === 'number')) {
        throw new AppError('PROVIDER_UNAVAILABLE', '嵌入服务返回格式异常');
      }
      return { embedding: emb as number[], model };
    } finally {
      cancel();
    }
  }
}

export function getLlm(provider: ResolvedProvider): LlmPort {
  return provider.kind === 'fake' ? new FakeLlm() : new OpenAiCompatibleLlm(provider);
}
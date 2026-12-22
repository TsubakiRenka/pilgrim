import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import {
  adapterSupportsCapabilityContract,
  channelInputEnvelopeSchema,
  createMessageFeedbackSchema,
  createConnectionSchema,
  createOperationCapabilitySchema,
  pluginManifestSchema,
} from '@pilgrim/contracts';
import { attentionJobPayloadFromEvent } from '../../src/autonomy/autonomy-service.js';
import {
  assertRelationshipTransition,
  canInitiateProactiveContact,
  proactiveContactPriority,
} from '../../src/autonomy/relationship-guards.js';
import { validateJsonSchemaValue } from '../../src/lib/json-schema.js';
import { buildOperationRequest, mapOperationOutput } from '../../src/operations/operation-service.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const serverSrc = (rel: string) => readFileSync(join(root, 'apps/server/src', rel), 'utf8');
const webSrc = (rel: string) => readFileSync(join(root, 'apps/web/src', rel), 'utf8');
const migrations = (name: string) => readFileSync(join(root, 'apps/server/migrations', name), 'utf8');
const require = createRequire(import.meta.url);

describe('M7.5 Phase 5 Operations / Channels / Autonomy', () => {
  it('0024 操作能力迁移包含受限 DDL、唯一键与风险等级约束', () => {
    const sql = migrations('0024_operation_capabilities.sql');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS operation_capabilities');
    expect(sql).toContain("CHECK (capability_key ~ '^op\\.[a-z0-9][a-z0-9_.-]{0,115}$')");
    expect(sql).toContain("CHECK (risk_level IN ('R0','R1','R2','R3','R4'))");
    expect(sql).toContain("CHECK (method IN ('GET','POST','PUT','PATCH','DELETE'))");
    expect(sql).toContain("path_template NOT LIKE '%..%'");
    expect(sql).toContain('UNIQUE (tenant_id, capability_key)');
    expect(sql).toContain('ALTER TABLE connections ADD COLUMN IF NOT EXISTS ws_url');
  });

  it('操作能力契约拒绝绝对 URL/路径穿越，连接契约允许 op.* 与 platform_credential', () => {
    const base = {
      capabilityKey: 'op.demo.read',
      title: '演示读取',
      description: '',
      riskLevel: 'R0' as const,
      method: 'GET' as const,
      pathTemplate: '/v1/items/{id}',
      queryTemplate: {},
      bodyMapping: {},
      inputSchema: { type: 'object' },
      outputSchema: { type: 'object' },
      dataCategories: [],
      allowedHosts: ['api.example.com'],
      enabled: true,
    };
    expect(createOperationCapabilitySchema.safeParse(base).success).toBe(true);
    expect(createOperationCapabilitySchema.safeParse({ ...base, pathTemplate: 'https://evil.com/x' }).success).toBe(false);
    expect(createOperationCapabilitySchema.safeParse({ ...base, pathTemplate: '//evil.com/x' }).success).toBe(false);
    expect(createOperationCapabilitySchema.safeParse({ ...base, pathTemplate: '/a/../b' }).success).toBe(false);
    expect(createOperationCapabilitySchema.safeParse({ ...base, capabilityKey: 'tool.evil' }).success).toBe(false);
    expect(createOperationCapabilitySchema.safeParse({ ...base, enabled: true, allowedHosts: [] }).success).toBe(false);

    const conn = createConnectionSchema.parse({
      connectionKey: 'op-conn',
      displayName: '操作连接',
      adapter: 'http_operation',
      declaredCapabilities: ['op.demo.read'],
    });
    expect(conn.declaredCapabilities).toEqual(['op.demo.read']);
    expect(adapterSupportsCapabilityContract('http_operation', 'op.demo.read')).toBe(true);
    expect(adapterSupportsCapabilityContract('http_operation', 'llm.chat')).toBe(false);
    expect(adapterSupportsCapabilityContract('platform_credential', 'channel.qq')).toBe(true);
    expect(adapterSupportsCapabilityContract('platform_credential', 'op.demo.read')).toBe(false);
    expect(adapterSupportsCapabilityContract('openai_compatible', 'op.demo.read')).toBe(false);
  });

  it('http_operation 请求构造：主机白名单、路径编码防注入、仅映射字段入 body、输出映射', () => {
    const baseConn = {
      base_url: 'https://api.example.com/base',
      connection_key: 'op-conn',
      data_policy: { processingLocation: 'local_only' },
    };
    const op = {
      method: 'POST',
      pathTemplate: '/v1/items/{id}',
      queryTemplate: { q: '{keyword}' },
      bodyTemplate: null,
      bodyMapping: { name: 'name' },
      allowedHosts: ['api.example.com'],
    };
    // 路径变量中的 ../ 与查询串被 encodeURIComponent 编码，不会逃逸主机/路径。
    const built = buildOperationRequest(op, baseConn, { id: '../evil?x=1', keyword: 'a b', name: 'ok', extra: 'ignored' });
    expect(built.url.hostname).toBe('api.example.com');
    expect(built.url.pathname).toContain('/base/v1/items/..%2Fevil%3Fx%3D1');
    expect(built.url.searchParams.get('q')).toBe('a b');
    expect(JSON.parse(built.body ?? '{}')).toEqual({ name: 'ok' });
    expect(built.headers.Authorization).toBeUndefined();

    expect(() =>
      buildOperationRequest(op, { ...baseConn, base_url: 'https://evil.example.org' }, { id: '1', keyword: 'x' }),
    ).toThrow(/allowedHosts|白名单|逃逸/);

    expect(mapOperationOutput({ data: { list: [{ id: 'x' }] } }, { firstId: 'data.list.0.id' })).toEqual({ firstId: 'x' });
    expect(validateJsonSchemaValue({ type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false }, { id: 1 })).not.toHaveLength(0);
  });

  it('操作能力服务：R2+ 与插件越权直调被拒绝，凭据仅来自连接中心，记录用量与审计', () => {
    const svc = serverSrc('operations/operation-service.ts');
    expect(svc).toContain("if (op.riskLevel !== 'R0' && op.riskLevel !== 'R1')");
    expect(svc).toContain('需经 Action Gateway 与策略确认');
    expect(svc).toContain("ctx.source === 'plugin'");
    expect(svc).toContain('decryptConnectionSecret');
    expect(svc).toContain('buildConnectionAuthRequest');
    expect(svc).toContain('allowAuthorization: true');
    expect(svc).toContain('MAX_RESPONSE_BYTES = 1024 * 1024');
    expect(svc).toContain('assertOperationConsent');
    expect(svc).toContain('operation_capability.invoke');
    expect(svc).toContain('recordOperationUsage');
    expect(svc).toContain('assertJsonSchemaInput(op.outputSchema');
    expect(svc).toContain('http_operation');
  });

  it('操作能力路由与能力网关：owner/CSRF、op.* 动态描述符、插件声明与 R0/R1 限制', () => {
    const route = serverSrc('http/routes-operations.ts');
    expect(route).toContain("app.addHook('preHandler', requireAuth)");
    expect(route).toContain("app.addHook('preHandler', requireCsrf)");
    expect(route).toContain('requireOwner(req)');
    expect(route).toContain('updateOperationCapabilitySchema');
    expect(serverSrc('operations/operation-service.ts')).toContain('expectedVersion');
    expect(route).toContain("callCapability(");
    const gateway = serverSrc('capabilities/gateway.ts');
    expect(gateway).toContain("capabilityKey.startsWith('op.')");
    expect(gateway).toContain('callOperationCapability');
    const capRoute = serverSrc('http/routes-capabilities.ts');
    expect(capRoute).toContain('const isOp =');
    expect(serverSrc('capabilities/status-service.ts')).toContain('listOperationDescriptors');
    const manifest = pluginManifestSchema.parse({
      manifestVersion: 1,
      id: 'op-tester',
      name: 'op tester',
      version: '1.0.0',
      apiVersion: '1',
      kind: 'tool',
      entry: { type: 'process', command: 'node', args: ['dist/index.js'] },
      requires: { capabilities: [{ key: 'op.demo.read' }] },
      permissions: { capabilities: ['op.demo.read'], network: false, storage: 'plugin', maxConcurrentCalls: 1 },
    });
    expect(manifest.requires.capabilities[0]?.key).toBe('op.demo.read');
  });

  it('0025 渠道迁移：canonical 映射表、唯一索引与消息外部字段（不建每渠道独立主对话）', () => {
    const sql = migrations('0025_channels.sql');
    for (const table of ['external_conversation_refs', 'channel_identity_bindings', 'channel_delivery_receipts']) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
    }
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS plugin_instance_id uuid REFERENCES plugin_instances(id)');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS source_plugin_instance_id');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS external_message_id');
    expect(sql).toContain('messages_channel_external_uq');
    expect(sql).toContain('UNIQUE (tenant_id, plugin_instance_id, external_conversation_id)');
    expect(sql).toContain('UNIQUE (tenant_id, plugin_instance_id, external_user_id)');
    expect(sql).toContain("CHECK (status IN ('pending','sent','failed','unknown'))");
    expect(sql).toContain('UNIQUE (tenant_id, plugin_instance_id, message_id)');
    expect(sql).toContain('channel_delivery_receipts_idem_uq');
  });

  it('渠道入站：仅受信任插件 ingest、未绑定用户拒绝、canonical 会话、消息可见域与 untrusted 观察', () => {
    const svc = serverSrc('channels/channel-service.ts');
    expect(svc).toContain('ensureCanonicalConversationInTx');
    expect(svc).toContain("throw new AppError('CHANNEL_USER_UNBOUND'");
    expect(svc).toContain('pg_advisory_xact_lock');
    expect(svc).toContain('messages_channel_external_uq'.length ? 'external_message_id' : '');
    expect(svc).toContain("const visibilityScope = isGroup ? 'group' : 'private'");
    expect(svc).toContain('channel.message_ingested');
    expect(svc).toContain("untrusted: true");
    expect(svc).toContain("provenance_source, provenance_processing");
    expect(svc).toContain("'user_input'");
    expect(svc).toContain('channel.reply');
    expect(svc).toContain('external_conversation_refs');
    expect(svc).toContain('channel_delivery_receipts');
    const manager = serverSrc('plugins/manager.ts');
    expect(manager).toContain("trustLevel !== 'first_party' || manifest.kind !== 'input_channel'");
    expect(manager).toContain('channel.credential.injected');
    expect(manager).toContain('deliverViaPluginInstance');
    expect(manager).not.toContain('accessToken: secret,\n      });');
  });

  it('群聊上下文隔离：群回复只读取该群/public scope，不泄露私聊消息', () => {
    const chat = serverSrc('domain/chat-service.ts');
    expect(chat).toContain("m.visibility_scope='public' OR (m.visibility_scope='group' AND m.group_id=$6)");
    const builder = serverSrc('context/builder.ts');
    expect(builder).toContain('visibility?: { scope: \'group\'; groupId: string } | null');
    expect(builder).toContain('params.visibility ?? null');
    const svc = serverSrc('channels/channel-service.ts');
    expect(svc).toContain("inbound.rows[0].visibility_scope === 'group'");
    expect(svc).toContain('visibilityScope === \'group\' ? externalConversationId : null');
    expect(svc).toContain('noCrossChannelLeak: true');
  });

  it('渠道回复与投递：策略 allow_with_constraints/deny、发送幂等、未知结果不盲重试', () => {
    const svc = serverSrc('channels/channel-service.ts');
    expect(svc).toContain("decision: 'allow_with_constraints' | 'deny'");
    expect(svc).toContain("if (pol.decision === 'deny')");
    expect(svc).toContain('channel-delivery-job:${assistantMessageId}');
    expect(svc).toContain('channel-deliver:${messageId}');
    expect(svc).toContain("if (row.status === 'sent') return { skip: true");
    expect(svc).toContain("status='unknown', error_code='unknown_external_outcome'");
    expect(svc).toContain("throw new AppError('UNKNOWN_EXTERNAL_OUTCOME'");
    const handlers = serverSrc('jobs/handlers.ts');
    expect(handlers).toContain("registerJobHandler('channel.reply'");
    expect(handlers).toContain("registerJobHandler('channel.deliver'");
    expect(handlers).toContain('if (err instanceof AppError && !err.retryable) throw new NonRetryableError(err.message)');
    const routes = serverSrc('http/routes-channels.ts');
    expect(routes).toContain('requireOwner(req)');
    expect(routes).toContain('evaluateChannelDeliveryPolicy');
    expect(routes).toContain('deliverViaPluginInstance');
  });

  it('QQ OneBot v11 插件：first_party/input_channel 清单、无敏感 config、OneBot 解析与消息段归一化', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'plugins/first-party/qq-onebot/plugin.json'), 'utf8'));
    const parsed = pluginManifestSchema.parse(manifest);
    expect(parsed.kind).toBe('input_channel');
    expect(parsed.provides?.channel).toBe('qq');
    expect(JSON.stringify(parsed.configSchema)).not.toMatch(/token|secret|password/i);
    const lib = require(join(root, 'plugins/first-party/qq-onebot/lib.js')) as {
      parseOneBotMessage: (e: unknown) => { text: string; media: Array<{ kind: string; url: string }> };
      normalizeConversation: (e: unknown) => { type: string; id: string; groupId: string | null };
      decodeClientFrames: (b: Buffer) => { frames: string[]; rest: Buffer };
    };
    const msg = lib.parseOneBotMessage({
      message: [
        { type: 'text', data: { text: '你好 ' } },
        { type: 'at', data: { qq: '2' } },
        { type: 'image', data: { url: 'https://img.example/a.png' } },
      ],
    });
    expect(msg.text).toContain('你好');
    expect(msg.media[0]).toEqual({ kind: 'image', url: 'https://img.example/a.png' });
    expect(lib.normalizeConversation({ message_type: 'private', user_id: 10001 }).id).toBe('private:10001');
    expect(lib.normalizeConversation({ message_type: 'group', group_id: 555, user_id: 10001 }).id).toBe('group:555');
    // 构造一个掩码文本帧验证帧解码。
    const payload = Buffer.from('{"post_type":"message"}');
    const mask = Buffer.from([1, 2, 3, 4]);
    const head = Buffer.from([0x81, 0x80 | payload.length]);
    const masked = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]!));
    const decoded = lib.decodeClientFrames(Buffer.concat([head, mask, masked]));
    expect(decoded.frames).toEqual(['{"post_type":"message"}']);
    const plugin = readFileSync(join(root, 'plugins/first-party/qq-onebot/dist/index.js'), 'utf8');
    expect(plugin).toContain('plugin.ingest(envelope)');
    expect(plugin).toContain('unknown_external_outcome');
    expect(plugin).toContain('/send_private_msg');
    expect(plugin).toContain('/send_group_msg');
    expect(plugin).toContain('safeTokenEqual(headerToken, token)');
    expect(plugin).toContain('safeTokenEqual(queryToken, token)');
    expect(plugin).toContain("listenHost || '127.0.0.1'");
    expect(plugin).toContain('ACCESS_TOKEN_REQUIRED');
    expect(plugin).toContain('plugin.mediaPut');
  });

  it('注意力评估：event_depth 上限、dedupe、冷却、小时上限、用量预算与关系暂停门禁', () => {
    const svc = serverSrc('autonomy/autonomy-service.ts');
    expect(svc).toContain('MAX_EVENT_DEPTH = 4');
    expect(svc).toContain("if (eventDepth > MAX_EVENT_DEPTH) return skip('event_depth_exceeded')");
    expect(svc).toContain('cooldown_active');
    expect(svc).toContain('hourly_cap_reached');
    expect(svc).toContain('usage_budget_exceeded');
    expect(svc).toContain("'paused_by_user', 'ended_by_user', 'ended_by_system', 'archived'");
    expect(svc).toContain('targetType: \'interest\'');
    expect(svc).toContain('待用户审批，不自动修改身份/目标');
    expect(svc).not.toContain('UPDATE identity_snapshots');
    expect(svc).not.toContain('UPDATE goals');
    // 事件载荷翻译：仅白名单事件、depth 逐级 +1、保留 causation/null correlation。
    const baseEvent = {
      id: '11111111-1111-4111-8111-111111111111',
      tenant_id: '22222222-2222-4222-8222-222222222222',
      agent_id: '33333333-3333-4333-8333-333333333333',
      user_id: '44444444-4444-4444-8444-444444444444',
      event_type: 'external_source.collected',
      aggregate_type: 'external_source',
      aggregate_id: '55555555-5555-4555-8555-555555555555',
      aggregate_version: 1,
      payload: { eventDepth: 1, title: '来源' },
      correlation_id: '66666666-6666-4666-8666-666666666666',
    };
    const payload = attentionJobPayloadFromEvent(baseEvent);
    expect(payload?.eventDepth).toBe(2);
    expect(payload?.dedupeKey).toBe(`${baseEvent.id}:${baseEvent.event_type}`);
    expect(payload?.causationId).toBe(baseEvent.id);
    expect(attentionJobPayloadFromEvent({ ...baseEvent, event_type: 'chat.user_message' })).toBeNull();
    expect(attentionJobPayloadFromEvent({ ...baseEvent, agent_id: null })).toBeNull();
  });

  it('关系不变量：普通分歧/未回复不得结束关系、ended_by_system 仅系统可置、暂停/结束停止主动联系', () => {
    expect(assertRelationshipTransition('active', 'ended_by_system', 'user')).toContain('仅系统可置');
    expect(assertRelationshipTransition('active', 'ended_by_system', 'agent')).toContain('仅系统可置');
    expect(assertRelationshipTransition('active', 'ended_by_system', 'system')).toBeNull();
    expect(assertRelationshipTransition('active', 'ended_by_user', 'user', 'disagreement')).toContain('不得结束关系');
    expect(assertRelationshipTransition('active', 'ended_by_system', 'system', 'no_reply')).toContain('不得结束关系');
    expect(assertRelationshipTransition('paused_by_user', 'active', 'agent')).toBeTruthy();
    expect(assertRelationshipTransition('ended_by_user', 'active', 'agent')).toBeTruthy();
    expect(canInitiateProactiveContact('paused_by_user')).toBe(false);
    expect(canInitiateProactiveContact('ended_by_user')).toBe(false);
    expect(canInitiateProactiveContact('ended_by_system')).toBe(false);
    expect(canInitiateProactiveContact('active', { userProactiveSwitch: false })).toBe(false);
    expect(canInitiateProactiveContact('active', { consentOk: false })).toBe(false);
    expect(canInitiateProactiveContact('active')).toBe(true);
    expect(proactiveContactPriority('repair_pending')).toBe('repair_first');
    expect(proactiveContactPriority('ended_by_user')).toBe('blocked');
  });

  it('world.extract 与只读探索闭环：候选条目不自动改身份/目标，web.fetch_readonly 记录来源/观察/事件', () => {
    const svc = serverSrc('autonomy/autonomy-service.ts');
    expect(svc).toContain('CREATE TABLE IF NOT EXISTS world_entries'.length ? 'world_entries' : '');
    expect(svc).toContain("'candidate'");
    expect(svc).toContain('ON CONFLICT (tenant_id, agent_id, dedupe_key) DO NOTHING');
    expect(svc).toContain('recordReadonlyFetch');
    expect(svc).toContain("INSERT INTO external_sources");
    expect(svc).toContain("INSERT INTO observations");
    expect(svc).toContain("eventType: 'external_source.collected'");
    expect(svc).toContain("jobType: 'knowledge.extract'");
    expect(svc).toContain("untrusted: true");
    expect(svc).not.toContain('UPDATE identity_snapshots');
    const engine = serverSrc('policy/engine.ts');
    expect(engine).toContain('recordReadonlyFetch');
    expect(engine).toContain('safeFetchText');
    const migration = migrations('0026_attention_feedback.sql');
    for (const t of ['attention_evaluations', 'message_feedback', 'world_entries']) {
      expect(migration).toContain(`CREATE TABLE IF NOT EXISTS ${t}`);
    }
    expect(migration).toContain("CHECK (signal IN ('positive','negative','correction','preference'))");
    expect(migration).toContain('confidence numeric(4,3) NOT NULL DEFAULT 0.35');
    expect(migration).toContain('UNIQUE (tenant_id, agent_id, dedupe_key)');
  });

  it('消息级反馈：API/任务分支保留 correlation、confidence=0.35、脱敏、最小化审计且不写知识表', () => {
    expect(createMessageFeedbackSchema.safeParse({ signal: 'positive' }).success).toBe(true);
    expect(createMessageFeedbackSchema.safeParse({ signal: 'hack' }).success).toBe(false);
    const route = serverSrc('http/routes-feedback.ts');
    expect(route).toContain("app.post('/messages/:id/feedback'");
    expect(route).toContain("app.get('/messages/:id/feedback'");
    expect(route).toContain('requireAuth');
    expect(route).toContain('requireCsrf');
    const svc = serverSrc('domain/message-feedback-service.ts');
    expect(svc).toContain('sanitizeFeedbackText');
    expect(svc).toContain('confidence: 0.35');
    expect(svc).toContain("provenanceType: 'user_assertion'");
    expect(svc).toContain('sourceRefs: [`message_feedback:${feedbackId}`]');
    expect(svc).toContain('hasNote: !!note');
    expect(svc).toContain('不记录反馈原文');
    expect(svc).not.toContain('knowledge_items');
    expect(svc).not.toContain('knowledge_evidence');
    expect(svc).toContain('idempotencyKey: `message-feedback-applied:${feedbackId}`');
    const handlers = serverSrc('jobs/handlers.ts');
    expect(handlers).toContain("if (p.feedbackId)");
    expect(handlers).toContain('applyMessageFeedback(job.tenant_id, p.feedbackId, p.agentId, p.userId, correlationId)');
    expect(handlers).toContain('isUuid(p.correlationId) ? p.correlationId : null');
    expect(handlers).toContain("registerEventConsumer(\n  'autonomy-attention'");
  });

  it('Phase 5 UI：操作能力区块、渠道与消息页、聊天消息反馈按钮均已接入', () => {
    const model = webSrc('pages/ModelCapabilities.tsx');
    expect(model).toContain('<OperationCapabilitiesPanel />');
    const op = webSrc('pages/OperationCapabilities.tsx');
    expect(op).toContain('/operation-capabilities');
    expect(op).toContain('allowedHosts');
    expect(op).toContain('inputSchema');
    expect(op).toContain('R2+ 操作禁止经能力网关直调');
    expect(op).toContain('调用测试');
    const channels = webSrc('pages/Channels.tsx');
    expect(channels).toContain('ChannelConnectionPanel');
    const panel = webSrc('components/ChannelConnectionPanel.tsx');
    expect(panel).toContain('/channels/overview');
    expect(panel).toContain('/channels/bindings');
    expect(panel).toContain('/channels/identities');
    expect(panel).toContain('/channels/test-send');
    expect(panel).toContain('OneBot 连接');
    expect(panel).toContain('保存并绑定连接');
    expect(panel).toContain('绑定伙伴与账号');
    expect(panel).toContain('type="password"');
    expect(panel).toContain('external_conversation_id');
    expect(panel).toContain('服务地址已改变，请重新填写访问令牌或明确清除旧令牌');
    expect(panel).toContain('结果未知，请人工核实');
    const app = webSrc('App.tsx');
    expect(app).toContain("path=\"/channels\"");
    const layout = webSrc('components/Layout.tsx');
    // 主干收尾：QQ/渠道入口隐藏，仅保留兼容直达并标注实验性。
    expect(layout).not.toContain("to: '/channels'");
    const channelsPage = webSrc('pages/Channels.tsx');
    expect(channelsPage).toContain('实验性');
    expect(channelsPage).not.toContain('请先在「插件管理」安装 qq-onebot');
    const chat = webSrc('pages/ChatMessage.tsx');
    expect(chat).toContain('/messages/${id}/feedback');
    expect(chat).toContain("sendFeedback('positive')");
    expect(chat).toContain("sendFeedback('correction')");
  });
});

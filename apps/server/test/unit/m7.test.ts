import { describe, it, expect } from 'vitest';
import {
  capabilityKeys,
  capabilityTaskTypes,
  createConnectionSchema,
  updateConnectionSchema,
  createCapabilityRouteSchema,
  adapterCapabilities,
  adapterSupportsCapabilityContract,
  capabilityCallEnvelopeSchema,
  pluginManifestSchema,
  inputEnvelopeSchema,
  observationCandidateSchema,
  outputInvocationSchema,
} from '@pilgrim/contracts';
import {
  ADAPTER_CAPABILITIES,
  adapterSupportsCapability,
  maskSecretHint,
  toConnectionView,
  validateConnectionBaseUrl,
  buildConnectionAuthRequest,
  type ConnectionRecord,
} from '../../src/connections/connection-service.js';
import {
  getCapabilityDescriptor,
  listCapabilityDescriptors,
  estimateTokensFromText,
  estimateTokensFromUnknown,
} from '../../src/capabilities/registry.js';

describe('M7-1 能力中心契约', () => {
  it('首版能力白名单与任务类型固定', () => {
    expect([...capabilityKeys]).toEqual([
      'llm.chat',
      'embedding',
      'vision.analyze',
      'audio.transcribe',
      'audio.synthesize',
    ]);
    expect([...capabilityTaskTypes]).toContain('conversation');
    expect([...capabilityTaskTypes]).toContain('reflection');
    expect([...capabilityTaskTypes]).toContain('knowledge_extract');
  });

  it('连接创建 Schema 校验 key 格式、补齐默认值并限制能力枚举', () => {
    const parsed = createConnectionSchema.parse({
      connectionKey: 'my-openai_1',
      displayName: 'My OpenAI',
      adapter: 'openai_compatible',
    });
    expect(parsed.kind).toBe('model_api');
    expect(parsed.authType).toBe('none');
    expect(parsed.declaredCapabilities).toEqual([]);
    expect(parsed.enabled).toBe(true);

    expect(
      createConnectionSchema.safeParse({ connectionKey: 'Bad Key', displayName: 'x', adapter: 'fake' }).success,
    ).toBe(false);
    expect(
      createConnectionSchema.safeParse({
        connectionKey: 'ok-key',
        displayName: 'x',
        adapter: 'fake',
        declaredCapabilities: ['unknown.capability'],
      }).success,
    ).toBe(false);
  });

  it('更新连接/路由 Schema 要求版本并支持有限回退链', () => {
    expect(updateConnectionSchema.safeParse({ displayName: 'x' }).success).toBe(false);
    expect(updateConnectionSchema.safeParse({ displayName: 'x', expectedVersion: 1 }).success).toBe(true);

    const rid = '11111111-1111-4111-8111-111111111111';
    const route = createCapabilityRouteSchema.parse({
      routeName: '默认对话路由',
      capabilityKey: 'llm.chat',
      primaryConnectionId: rid,
      fallbackChain: [{ connectionId: rid }],
    });
    expect(route.isDefault).toBe(false);
    expect(route.fallbackChain[0].params).toEqual({});
    expect(
      createCapabilityRouteSchema.safeParse({
        routeName: 'too many',
        capabilityKey: 'embedding',
        primaryConnectionId: rid,
        fallbackChain: Array.from({ length: 6 }, () => ({ connectionId: rid })),
      }).success,
    ).toBe(false);
  });

  it('插件 manifest v0 与两个信封契约可解析且拒绝旧 declarative 字段', () => {
    const manifest = pluginManifestSchema.parse({
      manifestVersion: 1,
      id: 'demo-plugin',
      name: 'Demo',
      version: '1.0.0',
      apiVersion: '1',
      kind: 'tool',
      entry: { type: 'process', command: 'node', args: ['index.js'] },
      requires: { capabilities: [{ key: 'op.demo.ping' }] },
      permissions: { capabilities: ['op.demo.ping'], network: false, storage: 'plugin', maxConcurrentCalls: 2 },
      configSchema: {},
    });
    expect(manifest.permissions.network).toBe(false);
    expect(manifest.permissions.storage).toBe('plugin');
    expect(pluginManifestSchema.safeParse({ ...manifest, runtime: 'declarative' }).success).toBe(false);
    expect(
      pluginManifestSchema.safeParse({
        ...manifest,
        permissions: { ...manifest.permissions, capabilities: ['op.demo.ping'], networkHosts: ['x'] },
      }).success,
    ).toBe(false);
    expect(
      pluginManifestSchema.safeParse({
        ...manifest,
        configSchema: { type: 'object', properties: { apiKey: { type: 'string' } } },
      }).success,
    ).toBe(false);

    const call = capabilityCallEnvelopeSchema.safeParse({
      envelopeId: '11111111-1111-4111-8111-111111111111',
      pluginInstanceId: '22222222-2222-4222-8222-222222222222',
      capabilityKey: 'llm.chat',
      input: { messages: [] },
      context: { tenantId: '33333333-3333-4333-8333-333333333333' },
    });
    expect(call.success).toBe(true);
    const input = inputEnvelopeSchema.parse({
      envelopeVersion: '1',
      externalEventId: 'evt-1',
      channel: 'qq',
      pluginInstanceId: '22222222-2222-4222-8222-222222222222',
      externalUserId: '10001',
      modality: 'text',
      text: 'hi',
      occurredAt: '2026-12-19T00:00:00.000Z',
    });
    expect(input.text).toBe('hi');
    expect(inputEnvelopeSchema.safeParse({ ...input, envelopeVersion: '2' }).success).toBe(false);
    expect(observationCandidateSchema.parse({ schemaVersion: '1', kind: 'text', content: 'hi', source: {} }).evidenceRefs).toEqual([]);
    expect(
      outputInvocationSchema.safeParse({
        outputId: '44444444-4444-4444-8444-444444444444',
        capabilityKey: 'llm.chat',
        payload: {},
      }).success,
    ).toBe(true);
  });
});

describe('M7-2 能力注册表与输入校验', () => {
  it('列出 5 个能力描述符且适配器白名单与连接能力表一致', () => {
    const all = listCapabilityDescriptors();
    expect(all).toHaveLength(5);
    for (const key of capabilityKeys) {
      const d = getCapabilityDescriptor(key);
      expect(d).not.toBeNull();
      expect(d!.inputSchema).toHaveProperty('type', 'object');
      expect(d!.outputSchema).toHaveProperty('type', 'object');
      expect(d!.consentScope).toMatch(/^cloud\./);
    }
    expect(getCapabilityDescriptor('nope')).toBeNull();
  });

  it('输入 Schema 拒绝非法载荷并接受合法载荷', () => {
    const llm = getCapabilityDescriptor('llm.chat')!;
    expect(llm.inputZod.safeParse({ messages: [] }).success).toBe(false);
    expect(llm.inputZod.safeParse({ messages: [{ role: 'user', content: 'hi' }] }).success).toBe(true);
    expect(llm.outputZod.safeParse({ text: 'ok', finishReason: 'stop', model: 'm', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, estimated: true } }).success).toBe(true);

    const emb = getCapabilityDescriptor('embedding')!;
    expect(emb.inputZod.safeParse({ texts: [] }).success).toBe(false);
    expect(emb.inputZod.safeParse({ texts: ['a'] }).success).toBe(true);

    const vision = getCapabilityDescriptor('vision.analyze')!;
    expect(vision.inputZod.safeParse({ image: { mimeType: 'text/plain', dataBase64: 'x' }, prompt: 'p' }).success).toBe(false);
    expect(vision.inputZod.safeParse({ image: { mimeType: 'image/png', dataBase64: 'x' }, prompt: 'p' }).success).toBe(true);

    const transcribe = getCapabilityDescriptor('audio.transcribe')!;
    expect(transcribe.inputZod.safeParse({ audio: { mimeType: 'audio/wav', dataBase64: '' } }).success).toBe(false);
    expect(transcribe.inputZod.safeParse({ audio: { mimeType: 'audio/wav', dataBase64: 'x' } }).success).toBe(true);

    const synth = getCapabilityDescriptor('audio.synthesize')!;
    expect(synth.inputZod.safeParse({ text: '' }).success).toBe(false);
    expect(synth.inputZod.safeParse({ text: 'hello', format: 'wav' }).success).toBe(true);
    expect(synth.inputZod.safeParse({ text: 'hello', format: 'ogg' }).success).toBe(false);
  });

  it('Token 估算确定性且空文本为 0', () => {
    expect(estimateTokensFromText('')).toBe(0);
    expect(estimateTokensFromText('abcd')).toBe(1);
    expect(estimateTokensFromText('测试文本内容超过四个字')).toBeGreaterThan(1);
    expect(estimateTokensFromUnknown('')).toBe(0);
    expect(estimateTokensFromUnknown(undefined)).toBe(1);
    expect(estimateTokensFromUnknown('abcde')).toBe(2);
  });
});

describe('M7-3 适配器能力表与 URL 策略', () => {
  it('R-01：适配器能力表与契约单一来源一致，openai_compatible 支持全部 5 项，http_operation 暂为空', () => {
    expect(ADAPTER_CAPABILITIES.fake).toEqual([...capabilityKeys]);
    expect(ADAPTER_CAPABILITIES.openai_compatible).toEqual([...capabilityKeys]);
    expect(ADAPTER_CAPABILITIES.http_operation).toEqual([]);
    expect(adapterSupportsCapability('fake', 'audio.synthesize')).toBe(true);
    expect(adapterSupportsCapability('openai_compatible', 'vision.analyze')).toBe(true);
    expect(adapterSupportsCapability('unknown', 'llm.chat')).toBe(false);
    for (const key of capabilityKeys) {
      expect(adapterCapabilities.fake).toContain(key);
      expect(adapterSupportsCapabilityContract('openai_compatible', key)).toBe(true);
    }
  });

  it('默认只允许 https 公网地址', () => {
    expect(validateConnectionBaseUrl('https://api.openai.com/v1/', {})).toBe('https://api.openai.com/v1');
    expect(() => validateConnectionBaseUrl('http://api.openai.com/v1', {})).toThrow();
    expect(() => validateConnectionBaseUrl('https://192.168.1.10/v1', {})).toThrow();
    expect(() => validateConnectionBaseUrl('http://127.0.0.1:8000/v1', {})).toThrow();
  });

  it('仅当 local_only 且显式允许私有网络时放行局域网 HTTP，并禁止 URL 内凭据', () => {
    const policy = { allowPrivateNetwork: true, processingLocation: 'local_only' };
    expect(validateConnectionBaseUrl('http://192.168.51.189:11434/v1/', policy)).toBe(
      'http://192.168.51.189:11434/v1',
    );
    expect(validateConnectionBaseUrl('http://127.0.0.1:8000/v1', policy)).toBe('http://127.0.0.1:8000/v1');
    expect(validateConnectionBaseUrl('https://localhost:8443', policy)).toBe('https://localhost:8443');
    expect(() => validateConnectionBaseUrl('http://user:pass@127.0.0.1:8000', policy)).toThrow();
    expect(() => validateConnectionBaseUrl('ftp://127.0.0.1/file', policy)).toThrow();
    expect(() => validateConnectionBaseUrl('http://192.168.1.2/v1', { allowPrivateNetwork: true, processingLocation: 'approved_cloud' })).toThrow();
    expect(() => validateConnectionBaseUrl('http://192.168.1.2/v1', { allowPrivateNetwork: true })).toThrow();
  });

  it('认证请求构建覆盖 bearer/header/query/basic/none', () => {
    const mk = (authType: string, authConfig: Record<string, unknown> = {}) =>
      buildConnectionAuthRequest({ auth_type: authType, auth_config: authConfig } as Pick<
        ConnectionRecord,
        'auth_type' | 'auth_config'
      >, 'sk-test', 'https://api.example.com/v1/models');

    expect(mk('bearer').headers.Authorization).toBe('Bearer sk-test');
    expect(mk('api_key_header').headers['X-API-Key']).toBe('sk-test');
    expect(mk('api_key_header', { headerName: 'x-token' }).headers['x-token']).toBe('sk-test');
    expect(new URL(mk('api_key_query', { queryParam: 'key' }).url).searchParams.get('key')).toBe('sk-test');
    expect(mk('basic').headers.Authorization).toBe(`Basic ${Buffer.from('sk-test').toString('base64')}`);
    const none = mk('none');
    expect(none.headers.Authorization).toBeUndefined();
    expect(none.url).toBe('https://api.example.com/v1/models');
  });

  it('连接视图只返回密钥掩码，不返回密文', () => {
    expect(maskSecretHint('sk-proj-secret-abcd')).toBe('sk…abcd');
    expect(maskSecretHint('123456')).toBe('key…3456');
    const row = {
      id: 'id',
      tenant_id: 't',
      connection_key: 'my-key',
      display_name: 'My',
      kind: 'model_api',
      adapter: 'openai_compatible',
      base_url: 'https://api.example.com/v1',
      auth_type: 'bearer',
      auth_config: {},
      secret_encrypted: 'v1:encrypted-blob',
      secret_hint: 'sk-…abcd',
      declared_capabilities: ['llm.chat', 'unknown', 'llm.chat'],
      config: { chatModel: 'm' },
      data_policy: { processingLocation: 'approved_cloud', allowPrivateNetwork: false },
      enabled: true,
      version: 2,
      created_at: new Date('2026-01-01T00:00:00Z'),
      updated_at: new Date('2026-01-02T00:00:00Z'),
      deleted_at: null,
    } as unknown as ConnectionRecord;
    const view = toConnectionView(row);
    expect(view.hasSecret).toBe(true);
    expect(view.secretHint).toBe('sk-…abcd');
    expect(view.declaredCapabilities).toEqual(['llm.chat']);
    expect(JSON.stringify(view)).not.toContain('encrypted-blob');
  });
});
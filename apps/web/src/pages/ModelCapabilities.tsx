import { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  capabilityKeys,
  capabilityTaskTypes,
  adapterCapabilities,
  type CapabilityDescriptorDTO,
  type CapabilityKey,
  type CapabilityRouteDTO,
  type ConnectionDTO,
  type ConnectionTestResultDTO,
} from '@pilgrim/contracts';
import { api } from '../api/client';
import { Button, Card, Field, Input, Select, Badge, Spinner, ErrorText } from '../components/ui';
import OperationCapabilitiesPanel from './OperationCapabilities';

const CAPABILITY_LABELS: Record<CapabilityKey, string> = {
  'llm.chat': '大语言模型对话',
  embedding: '文本向量嵌入',
  'vision.analyze': '图像理解',
  'audio.transcribe': '语音转写',
  'audio.synthesize': '语音合成',
};

const SAMPLE_INPUTS: Record<CapabilityKey, string> = {
  'llm.chat': JSON.stringify({ messages: [{ role: 'user', content: '你好，请回复 OK' }] }, null, 2),
  embedding: JSON.stringify({ texts: ['能力中心测试'] }, null, 2),
  'vision.analyze': JSON.stringify(
    {
      image: { mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=' },
      prompt: '描述图片内容',
    },
    null,
    2,
  ),
  'audio.transcribe': JSON.stringify(
    { audio: { mimeType: 'audio/wav', dataBase64: 'UklGRg==' } },
    null,
    2,
  ),
  'audio.synthesize': JSON.stringify({ text: '你好，这是能力中心测试' }, null, 2),
};

const PROCESSING_LOCATIONS = ['approved_cloud', 'local_only', 'either'] as const;

function allowedCapabilitiesForAdapter(adapter: string): string[] {
  return [...(((adapterCapabilities as Record<string, readonly string[]>)[adapter]) ?? [])];
}

function jsonPreview(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

interface ConnectionFormState {
  connectionKey: string;
  displayName: string;
  kind: string;
  adapter: string;
  baseUrl: string;
  authType: string;
  secret: string;
  clearSecret: boolean;
  declaredCapabilities: string[];
  chatModel: string;
  embeddingModel: string;
  processingLocation: string;
  allowPrivateNetwork: boolean;
  enabled: boolean;
}

const EMPTY_CONNECTION: ConnectionFormState = {
  connectionKey: '',
  displayName: '',
  kind: 'model_api',
  adapter: 'openai_compatible',
  baseUrl: '',
  authType: 'bearer',
  secret: '',
  clearSecret: false,
  declaredCapabilities: ['llm.chat'],
  chatModel: '',
  embeddingModel: '',
  processingLocation: 'approved_cloud',
  allowPrivateNetwork: false,
  enabled: true,
};

function connectionToForm(c: ConnectionDTO): ConnectionFormState {
  const cfg = c.config ?? {};
  return {
    connectionKey: c.connectionKey,
    displayName: c.displayName,
    kind: c.kind,
    adapter: c.adapter,
    baseUrl: c.baseUrl ?? '',
    authType: c.authType,
    secret: '',
    clearSecret: false,
    declaredCapabilities: [...(c.declaredCapabilities ?? [])],
    chatModel: typeof cfg.chatModel === 'string' ? cfg.chatModel : '',
    embeddingModel: typeof cfg.embeddingModel === 'string' ? cfg.embeddingModel : '',
    processingLocation: c.dataPolicy?.processingLocation ?? 'approved_cloud',
    allowPrivateNetwork: !!c.dataPolicy?.allowPrivateNetwork,
    enabled: c.enabled,
  };
}

export function ModelCapabilitiesPanel() {
  const qc = useQueryClient();
  const [notice, setNotice] = useState<unknown>(null);
  const [connBusy, setConnBusy] = useState(false);
  const [editingConn, setEditingConn] = useState<ConnectionDTO | null>(null);
  const [connForm, setConnForm] = useState<ConnectionFormState>(EMPTY_CONNECTION);
  const [testResults, setTestResults] = useState<Record<string, ConnectionTestResultDTO>>({});

  const [routeBusy, setRouteBusy] = useState(false);
  const [routeName, setRouteName] = useState('');
  const [routeCapability, setRouteCapability] = useState<string>('llm.chat');
  const [routeTaskType, setRouteTaskType] = useState('');
  const [routePrimary, setRoutePrimary] = useState('');
  const [routeModel, setRouteModel] = useState('');
  const [routeIsDefault, setRouteIsDefault] = useState(false);
  const [routeEnabled, setRouteEnabled] = useState(true);
  const [routeFallback1, setRouteFallback1] = useState('');
  const [routeFallback2, setRouteFallback2] = useState('');
  const [routeTimeoutMs, setRouteTimeoutMs] = useState('');
  const [routeMaxOutputTokens, setRouteMaxOutputTokens] = useState('');
  const [routeTemperature, setRouteTemperature] = useState('');
  const [editingRoute, setEditingRoute] = useState<CapabilityRouteDTO | null>(null);

  const [invokeInputs, setInvokeInputs] = useState<Record<string, string>>({ ...SAMPLE_INPUTS });
  const [invokeBusy, setInvokeBusy] = useState<string | null>(null);
  const [invokeResults, setInvokeResults] = useState<Record<string, { ok: boolean; text: string }>>({});

  const capabilities = useQuery({
    queryKey: ['capabilities'],
    queryFn: () => api.get<{ items: CapabilityDescriptorDTO[] }>('/capabilities'),
  });
  const connections = useQuery({
    queryKey: ['connections'],
    queryFn: () => api.get<{ items: ConnectionDTO[] }>('/connections'),
  });
  const routes = useQuery({
    queryKey: ['capability-routes'],
    queryFn: () => api.get<{ items: CapabilityRouteDTO[] }>('/capability-routes'),
  });

  const connItems = connections.data?.items ?? [];
  const routeItems = routes.data?.items ?? [];

  useEffect(() => {
    if (!routePrimary && connItems.length > 0) setRoutePrimary(connItems[0].id);
  }, [connItems, routePrimary]);

  const refreshAll = () => {
    qc.invalidateQueries({ queryKey: ['capabilities'] });
    qc.invalidateQueries({ queryKey: ['connections'] });
    qc.invalidateQueries({ queryKey: ['capability-routes'] });
  };

  const resetConnForm = () => {
    setEditingConn(null);
    setConnForm(EMPTY_CONNECTION);
  };

  const submitConnection = async () => {
    setNotice(null);
    setConnBusy(true);
    try {
      const cfg: Record<string, unknown> = {};
      if (connForm.chatModel.trim()) cfg.chatModel = connForm.chatModel.trim();
      if (connForm.embeddingModel.trim()) cfg.embeddingModel = connForm.embeddingModel.trim();
      const common = {
        displayName: connForm.displayName.trim(),
        kind: connForm.kind,
        adapter: connForm.adapter,
        baseUrl: connForm.adapter === 'fake' ? undefined : connForm.baseUrl.trim() || undefined,
        authType: connForm.adapter === 'fake' ? 'none' : connForm.authType,
        declaredCapabilities: connForm.declaredCapabilities,
        config: cfg,
        dataPolicy: {
          processingLocation: connForm.processingLocation,
          allowPrivateNetwork: connForm.allowPrivateNetwork,
        },
        enabled: connForm.enabled,
      };
      if (editingConn) {
        const body: Record<string, unknown> = { ...common, expectedVersion: editingConn.version };
        if (connForm.secret.trim()) body.secret = connForm.secret.trim();
        if (connForm.clearSecret) body.clearSecret = true;
        await api.put(`/connections/${editingConn.id}`, body);
        setNotice('连接已更新');
      } else {
        await api.post('/connections', {
          ...common,
          connectionKey: connForm.connectionKey.trim(),
          secret: connForm.secret.trim() || undefined,
        });
        setNotice('连接已创建');
      }
      resetConnForm();
      refreshAll();
    } catch (e) {
      setNotice(e);
    } finally {
      setConnBusy(false);
    }
  };

  const removeConnection = async (c: ConnectionDTO) => {
    if (!window.confirm(`确认归档连接「${c.displayName}」？`)) return;
    setNotice(null);
    try {
      await api.del(`/connections/${c.id}`);
      if (editingConn?.id === c.id) resetConnForm();
      setNotice('连接已归档');
      refreshAll();
    } catch (e) {
      setNotice(e);
    }
  };

  const testConnection = async (c: ConnectionDTO) => {
    setNotice(null);
    try {
      const cfg = c.config ?? {};
      const capKey = c.declaredCapabilities[0];
      const model =
        capKey === 'embedding'
          ? (typeof cfg.embeddingModel === 'string' ? cfg.embeddingModel : undefined)
          : (typeof cfg.chatModel === 'string' ? cfg.chatModel : undefined);
      const res = await api.post<ConnectionTestResultDTO>(`/connections/${c.id}/test`, {
        ...(capKey ? { capabilityKey: capKey } : {}),
        ...(model ? { model } : {}),
      });
      setTestResults((prev) => ({ ...prev, [c.id]: res }));
    } catch (e) {
      setNotice(e);
    }
  };

  const submitRoute = async () => {
    setNotice(null);
    setRouteBusy(true);
    try {
      const constraints: Record<string, unknown> = {};
      if (routeTimeoutMs.trim()) constraints.timeoutMs = Number(routeTimeoutMs);
      if (routeMaxOutputTokens.trim()) constraints.maxOutputTokens = Number(routeMaxOutputTokens);
      if (routeTemperature.trim()) constraints.temperature = Number(routeTemperature);
      const fallbackChain = [routeFallback1, routeFallback2]
        .filter(Boolean)
        .map((connectionId) => ({ connectionId }));
      if (editingRoute) {
        await api.put(`/capability-routes/${editingRoute.id}`, {
          routeName: routeName.trim(),
          taskType: routeCapability === 'llm.chat' ? routeTaskType || null : null,
          primaryConnectionId: routePrimary,
          primaryModel: routeModel.trim() || null,
          fallbackChain,
          constraints,
          isDefault: routeIsDefault,
          enabled: routeEnabled,
          expectedVersion: editingRoute.version,
        });
        setNotice('能力路由已更新');
      } else {
        await api.post('/capability-routes', {
          routeName: routeName.trim(),
          capabilityKey: routeCapability,
          taskType: routeCapability === 'llm.chat' ? routeTaskType || null : null,
          primaryConnectionId: routePrimary,
          primaryModel: routeModel.trim() || undefined,
          fallbackChain,
          constraints,
          isDefault: routeIsDefault,
          enabled: routeEnabled,
        });
        setNotice('能力路由已创建');
      }
      setEditingRoute(null);
      setRouteName('');
      setRouteModel('');
      setRouteIsDefault(false);
      setRouteEnabled(true);
      setRouteFallback1('');
      setRouteFallback2('');
      setRouteTimeoutMs('');
      setRouteMaxOutputTokens('');
      setRouteTemperature('');
      refreshAll();
    } catch (e) {
      setNotice(e);
    } finally {
      setRouteBusy(false);
    }
  };

  const setDefaultRoute = async (r: CapabilityRouteDTO) => {
    setNotice(null);
    try {
      await api.post(`/capability-routes/${r.id}/set-default`, { expectedVersion: r.version });
      setNotice(`已将「${r.routeName}」设为默认路由`);
      refreshAll();
    } catch (e) {
      setNotice(e);
    }
  };

  const removeRoute = async (r: CapabilityRouteDTO) => {
    if (!window.confirm(`确认删除路由「${r.routeName}」？`)) return;
    setNotice(null);
    try {
      await api.del(`/capability-routes/${r.id}`);
      setNotice('路由此删除');
      refreshAll();
    } catch (e) {
      setNotice(e);
    }
  };

  const invokeCapability = async (key: string) => {
    setInvokeBusy(key);
    let input: unknown;
    try {
      input = JSON.parse(invokeInputs[key] ?? '{}');
    } catch {
      setInvokeBusy(null);
      setInvokeResults((prev) => ({ ...prev, [key]: { ok: false, text: '输入不是合法 JSON' } }));
      return;
    }
    try {
      const res = await api.post<{ output: unknown; meta: unknown }>(`/capabilities/${key}/invoke`, {
        input,
      });
      setInvokeResults((prev) => ({
        ...prev,
        [key]: { ok: true, text: jsonPreview(res) },
      }));
      refreshAll();
    } catch (e) {
      setInvokeResults((prev) => ({
        ...prev,
        [key]: { ok: false, text: e instanceof Error ? e.message : String(e) },
      }));
    } finally {
      setInvokeBusy(null);
    }
  };

  const connById = useMemo(() => new Map(connItems.map((c) => [c.id, c])), [connItems]);

  return (
    <div className="flex flex-col gap-5">
      <div className="order-0 space-y-3">
        <ErrorText error={notice} />
        {typeof notice === 'string' && (
          <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
            {notice}
          </div>
        )}
      </div>

      {/* 能力状态 */}
      <Card id="model-capabilities" className="order-3 space-y-4">
        <div>
          <div className="text-base font-semibold text-slate-800">能力中心</div>
          <p className="mt-1 text-xs text-slate-600">
            首版内置 5 项能力。每项能力通过默认能力路由选择主连接与回退连接；云端能力调用需在「授权同意」中授予对应 scope。
          </p>
        </div>
        {capabilities.isLoading ? (
          <Spinner text="加载能力状态…" />
        ) : (
          <div className="grid gap-3 lg:grid-cols-2">
            {(capabilities.data?.items ?? []).map((cap) => {
              const result = invokeResults[cap.capabilityKey];
              return (
                <div key={cap.capabilityKey} className="space-y-2 rounded-xl border border-slate-200 p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold text-slate-800">{cap.title}</span>
                    <span className="font-mono text-xs text-slate-600">{cap.capabilityKey}</span>
                    <Badge tone={cap.available ? 'green' : cap.configured ? 'amber' : 'gray'}>
                      {cap.available ? '可用' : cap.configured ? '已配置不可用' : '未配置'}
                    </Badge>
                    <Badge>scope: {cap.consentScope}</Badge>
                  </div>
                  <p className="text-xs text-slate-600">{cap.description}</p>
                  <div className="text-xs text-slate-600">
                    {cap.defaultRoute ? (
                      <>
                        默认路由：{cap.defaultRoute.routeName} →{' '}
                        {cap.defaultRoute.connectionDisplayName}（{cap.defaultRoute.connectionKey}
                        {cap.defaultRoute.model ? ` / ${cap.defaultRoute.model}` : ''}）
                        <span className="ml-1.5">
                          <Badge tone={cap.defaultRoute.adapter === 'fake' ? 'amber' : 'blue'}>
                            {cap.defaultRoute.adapter === 'fake' ? 'fake/本地测试' : `适配器 ${cap.defaultRoute.adapter}`}
                          </Badge>
                        </span>
                      </>
                    ) : (
                      '尚未配置默认路由'
                    )}
                  </div>
                  <div className="text-xs text-slate-600">
                    允许适配器：{cap.allowedAdapters.join('、')} · 计费单位：{cap.costUnit}
                  </div>
                  <details className="text-xs">
                    <summary className="cursor-pointer text-slate-600">测试调用（同步）</summary>
                    <div className="mt-2 space-y-2">
                      <textarea
                        aria-label={`${cap.capabilityKey} 测试调用输入 JSON`}
                        className="h-28 w-full rounded-lg border border-slate-200 p-2 font-mono text-xs"
                        value={invokeInputs[cap.capabilityKey] ?? ''}
                        onChange={(e) =>
                          setInvokeInputs((prev) => ({ ...prev, [cap.capabilityKey]: e.target.value }))
                        }
                      />
                      <Button
                        variant="secondary"
                        loading={invokeBusy === cap.capabilityKey}
                        onClick={() => invokeCapability(cap.capabilityKey)}
                      >
                        调用 {cap.capabilityKey}
                      </Button>
                      {result && (
                        <pre
                          className={`max-h-48 overflow-auto whitespace-pre-wrap rounded-lg border p-2 text-xs ${
                            result.ok
                              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                              : 'border-rose-200 bg-rose-50 text-rose-700'
                          }`}
                        >
                          {result.text}
                        </pre>
                      )}
                    </div>
                  </details>
                </div>
              );
            })}
          </div>
        )}
      </Card>

      {/* 连接管理 */}
      <Card id="model-connections" className="order-1 space-y-4">
        <div>
          <div className="text-base font-semibold text-slate-800">服务连接</div>
          <p className="mt-1 text-xs text-slate-600">
            先配置服务地址、适配器、数据策略与密钥（AES-256-GCM 加密，仅显示掩码，只写不回显）。fake/local 连接仅用于离线测试，不代表真实模型效果已验证。
          </p>
        </div>

        <div className="space-y-3 rounded-xl border border-slate-200 p-3">
          <div className="text-sm font-medium text-slate-700">
            {editingConn ? `编辑连接：${editingConn.connectionKey}` : '新建连接'}
          </div>
          <div className="grid gap-3 md:grid-cols-3">
            <Field label="连接 Key" hint="小写字母、数字、点、下划线、连字符">
              <Input
                value={connForm.connectionKey}
                disabled={!!editingConn}
                onChange={(e) => setConnForm((s) => ({ ...s, connectionKey: e.target.value }))}
                placeholder="my-openai"
              />
            </Field>
            <Field label="显示名称">
              <Input
                value={connForm.displayName}
                onChange={(e) => setConnForm((s) => ({ ...s, displayName: e.target.value }))}
                placeholder="OpenAI 兼容服务"
              />
            </Field>
            <Field label="Kind">
              <Select
                value={connForm.kind}
                onChange={(e) => setConnForm((s) => ({ ...s, kind: e.target.value }))}
              >
                <option value="model_api">model_api</option>
                <option value="tool_api">tool_api</option>
                <option value="media_api">media_api</option>
                <option value="channel">channel</option>
              </Select>
            </Field>
            <Field label="适配器">
              <Select
                value={connForm.adapter}
                onChange={(e) => {
                  const adapter = e.target.value;
                  const allowed = allowedCapabilitiesForAdapter(adapter);
                  setConnForm((s) => ({
                    ...s,
                    adapter,
                    declaredCapabilities: s.declaredCapabilities.filter((k) => allowed.includes(k)),
                    authType: adapter === 'fake' ? 'none' : s.authType === 'none' ? 'bearer' : s.authType,
                    processingLocation: adapter === 'fake' ? 'local_only' : s.processingLocation,
                  }));
                }}
              >
                <option value="openai_compatible">openai_compatible</option>
                <option value="fake">fake（离线测试）</option>
              </Select>
            </Field>
            <Field label="Base URL" hint="默认仅 https 公网；本地/局域网需数据策略勾选允许私有网络">
              <Input
                value={connForm.baseUrl}
                disabled={connForm.adapter === 'fake'}
                onChange={(e) => setConnForm((s) => ({ ...s, baseUrl: e.target.value }))}
                placeholder="https://api.openai.com/v1"
              />
            </Field>
            <Field label="认证方式">
              <Select
                value={connForm.authType}
                disabled={connForm.adapter === 'fake'}
                onChange={(e) => setConnForm((s) => ({ ...s, authType: e.target.value }))}
              >
                <option value="bearer">bearer</option>
                <option value="none">none</option>
                <option value="api_key_header">api_key_header</option>
                <option value="api_key_query">api_key_query</option>
                <option value="basic">basic</option>
              </Select>
            </Field>
            <Field label="API Key / Secret" hint={editingConn ? '留空表示不修改已保存密钥' : '将使用 AES-256-GCM 加密存储'}>
              <Input
                type="password"
                value={connForm.secret}
                disabled={connForm.adapter === 'fake'}
                onChange={(e) => setConnForm((s) => ({ ...s, secret: e.target.value }))}
                autoComplete="new-password"
              />
            </Field>
            <Field label="对话模型名（config.chatModel）">
              <Input
                value={connForm.chatModel}
                disabled={connForm.adapter === 'fake'}
                onChange={(e) => setConnForm((s) => ({ ...s, chatModel: e.target.value }))}
                placeholder="gpt-4o-mini"
              />
            </Field>
            <Field label="嵌入模型名（config.embeddingModel）">
              <Input
                value={connForm.embeddingModel}
                disabled={connForm.adapter === 'fake'}
                onChange={(e) => setConnForm((s) => ({ ...s, embeddingModel: e.target.value }))}
                placeholder="text-embedding-3-small"
              />
            </Field>
            <Field label="处理位置策略">
              <Select
                value={connForm.processingLocation}
                onChange={(e) => setConnForm((s) => ({ ...s, processingLocation: e.target.value }))}
              >
                {PROCESSING_LOCATIONS.map((loc) => (
                  <option key={loc} value={loc}>
                    {loc}
                  </option>
                ))}
              </Select>
            </Field>
          </div>

          <div className="space-y-1">
            <div className="text-xs font-medium text-slate-600">声明能力</div>
            <div className="flex flex-wrap gap-3">
              {capabilityKeys
                .filter((key) => allowedCapabilitiesForAdapter(connForm.adapter).includes(key))
                .map((key) => (
                <label key={key} className="flex items-center gap-1.5 text-sm text-slate-600">
                  <input
                    type="checkbox"
                    checked={connForm.declaredCapabilities.includes(key)}
                    onChange={(e) =>
                      setConnForm((s) => ({
                        ...s,
                        declaredCapabilities: e.target.checked
                          ? [...s.declaredCapabilities.filter((k) => k !== key), key]
                          : s.declaredCapabilities.filter((k) => k !== key),
                      }))
                    }
                  />
                  {CAPABILITY_LABELS[key]}
                  <span className="font-mono text-xs text-slate-600">{key}</span>
                </label>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap gap-5 text-sm text-slate-600">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={connForm.allowPrivateNetwork}
                onChange={(e) => setConnForm((s) => ({ ...s, allowPrivateNetwork: e.target.checked }))}
              />
              允许私有网络地址（需 local_only）
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={connForm.enabled}
                onChange={(e) => setConnForm((s) => ({ ...s, enabled: e.target.checked }))}
              />
              启用
            </label>
            {editingConn && (
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={connForm.clearSecret}
                  onChange={(e) => setConnForm((s) => ({ ...s, clearSecret: e.target.checked }))}
                />
                清除已保存密钥
              </label>
            )}
          </div>

          <div className="flex gap-2">
            <Button onClick={submitConnection} loading={connBusy}>
              {editingConn ? '保存连接' : '创建连接'}
            </Button>
            {editingConn && (
              <Button variant="secondary" onClick={resetConnForm}>
                取消编辑
              </Button>
            )}
          </div>
        </div>

        {connections.isLoading ? (
          <Spinner text="加载连接…" />
        ) : connItems.length === 0 ? (
          <div className="text-xs text-slate-600">尚未创建连接</div>
        ) : (
          <div className="space-y-2">
            {connItems.map((c) => {
              const tr = testResults[c.id];
              return (
                <div
                  key={c.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-100 px-3 py-2 text-sm"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-slate-800">{c.displayName}</span>
                      <span className="font-mono text-xs text-slate-600">{c.connectionKey}</span>
                      <Badge>{c.kind}</Badge>
                      <Badge>{c.adapter}</Badge>
                      <Badge tone={c.adapter === 'fake' ? 'amber' : 'blue'}>
                        {c.adapter === 'fake' ? 'fake 测试提供方' : c.dataPolicy.processingLocation === 'local_only' ? '本地处理' : '云端处理'}
                      </Badge>
                      <Badge tone={c.enabled ? 'green' : 'gray'}>{c.enabled ? '启用' : '停用'}</Badge>
                      {c.hasSecret ? <Badge tone="green">密钥 {c.secretHint ?? '已保存'}</Badge> : <Badge>无密钥</Badge>}
                    </div>
                    <div className="text-xs text-slate-600">
                      {c.baseUrl ?? '本地离线/无外部地址'} · 数据策略 {c.dataPolicy.processingLocation}
                      {c.dataPolicy.allowPrivateNetwork ? ' · 允许私有网络' : ''} · 能力{' '}
                      {c.declaredCapabilities.length ? c.declaredCapabilities.join('、') : '无'}
                    </div>
                    <div className="text-xs text-slate-600">
                      {c.pricing
                        ? `价格版本 ${c.pricing.version}（${c.pricing.currency}）`
                        : '价格未配置：成本未知（CNY/USD 预算将 fail-closed）'}
                    </div>
                    {tr && (
                      <div className={`text-xs ${tr.ok ? 'text-emerald-600' : 'text-rose-600'}`}>
                        测试结果：{tr.ok ? '连接正常' : `失败（${tr.errorCode ?? 'UNKNOWN'}）`} · {tr.latencyMs}ms
                      </div>
                    )}
                  </div>
                  <div className="flex gap-2">
                    <Button variant="secondary" onClick={() => testConnection(c)}>
                      测试
                    </Button>
                    <Button
                      variant="secondary"
                      onClick={() => {
                        setEditingConn(c);
                        setConnForm(connectionToForm(c));
                      }}
                    >
                      编辑
                    </Button>
                    <Button variant="danger" onClick={() => removeConnection(c)}>
                      归档
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Card>

      {/* 路由管理 */}
      <Card id="model-routes" className="order-2 space-y-4">
        <div>
          <div className="text-base font-semibold text-slate-800">模型与默认路由</div>
          <p className="mt-1 text-xs text-slate-600">
            路由把能力绑定到主连接与回退链，并可设置该能力的默认路由。只有 llm.chat 支持按任务类型细分路由（如 conversation / reflection / planning）；无合规默认路由时停止，不会任取第一条启用路由。
          </p>
        </div>

        <div className="grid gap-3 rounded-xl border border-slate-200 p-3 md:grid-cols-3">
          <Field label="路由名称">
            <Input value={routeName} onChange={(e) => setRouteName(e.target.value)} placeholder="默认对话路由" />
          </Field>
          <Field label="能力">
            <Select
              value={routeCapability}
              onChange={(e) => {
                setRouteCapability(e.target.value as CapabilityKey);
                setRoutePrimary('');
              }}
            >
              {capabilityKeys.map((k) => (
                <option key={k} value={k}>
                  {CAPABILITY_LABELS[k]}（{k}）
                </option>
              ))}
            </Select>
          </Field>
          <Field label="任务类型（可选，仅 llm.chat）">
            <Select
              value={routeTaskType}
              disabled={routeCapability !== 'llm.chat'}
              onChange={(e) => setRouteTaskType(e.target.value)}
            >
              <option value="">通用（不限定任务类型）</option>
              {capabilityTaskTypes.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="主连接">
            <Select value={routePrimary} onChange={(e) => setRoutePrimary(e.target.value)}>
              <option value="">请选择连接</option>
              {connItems
                .filter((c) => c.declaredCapabilities.includes(routeCapability))
                .map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.displayName}（{c.connectionKey} / {c.adapter}）
                  </option>
                ))}
            </Select>
          </Field>
          <Field label="主模型名（可选）">
            <Input value={routeModel} onChange={(e) => setRouteModel(e.target.value)} placeholder="覆盖连接默认模型" />
          </Field>
          <Field label="回退连接 1（可选）">
            <Select value={routeFallback1} onChange={(e) => setRouteFallback1(e.target.value)}>
              <option value="">无</option>
              {connItems
                .filter((c) => c.id !== routePrimary && c.declaredCapabilities.includes(routeCapability))
                .map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.displayName}（{c.connectionKey}）
                  </option>
                ))}
            </Select>
          </Field>
          <Field label="回退连接 2（可选）">
            <Select value={routeFallback2} onChange={(e) => setRouteFallback2(e.target.value)}>
              <option value="">无</option>
              {connItems
                .filter(
                  (c) =>
                    c.id !== routePrimary &&
                    c.id !== routeFallback1 &&
                    c.declaredCapabilities.includes(routeCapability),
                )
                .map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.displayName}（{c.connectionKey}）
                  </option>
                ))}
            </Select>
          </Field>
          <Field label="超时 ms（可选）">
            <Input value={routeTimeoutMs} onChange={(e) => setRouteTimeoutMs(e.target.value)} placeholder="30000" />
          </Field>
          <Field label="最大输出 tokens（可选）">
            <Input value={routeMaxOutputTokens} onChange={(e) => setRouteMaxOutputTokens(e.target.value)} placeholder="2048" />
          </Field>
          <Field label="温度（可选，0-2）">
            <Input value={routeTemperature} onChange={(e) => setRouteTemperature(e.target.value)} placeholder="0.7" />
          </Field>
          <div className="flex flex-wrap items-center gap-5 md:col-span-3">
            <label className="flex items-center gap-2 text-sm text-slate-600">
              <input
                type="checkbox"
                checked={routeIsDefault}
                onChange={(e) => setRouteIsDefault(e.target.checked)}
              />
              设为该能力默认路由
            </label>
            <label className="flex items-center gap-2 text-sm text-slate-600">
              <input
                type="checkbox"
                checked={routeEnabled}
                onChange={(e) => setRouteEnabled(e.target.checked)}
              />
              启用
            </label>
          </div>
          <div className="flex gap-2 md:col-span-3">
            <Button onClick={submitRoute} loading={routeBusy} disabled={!routeName.trim() || !routePrimary}>
              {editingRoute ? '保存路由' : '创建路由'}
            </Button>
            {editingRoute && (
              <Button
                variant="secondary"
                onClick={() => {
                  setEditingRoute(null);
                  setRouteName('');
                  setRouteModel('');
                  setRouteFallback1('');
                  setRouteFallback2('');
                  setRouteTimeoutMs('');
                  setRouteMaxOutputTokens('');
                  setRouteTemperature('');
                }}
              >
                取消编辑
              </Button>
            )}
          </div>
        </div>

        {routes.isLoading ? (
          <Spinner text="加载能力路由…" />
        ) : routeItems.length === 0 ? (
          <div className="text-xs text-slate-600">尚未配置能力路由</div>
        ) : (
          <div className="space-y-2">
            {routeItems.map((r) => {
              const primary = connById.get(r.primaryConnectionId);
              return (
                <div
                  key={r.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-100 px-3 py-2 text-sm"
                >
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-slate-800">{r.routeName}</span>
                      <Badge>{r.capabilityKey}</Badge>
                      {r.taskType ? <Badge tone="amber">{r.taskType}</Badge> : <Badge>通用</Badge>}
                      {r.isDefault && <Badge tone="green">默认</Badge>}
                      <Badge tone={r.enabled ? 'green' : 'gray'}>{r.enabled ? '启用' : '停用'}</Badge>
                    </div>
                    <div className="text-xs text-slate-600">
                      主连接：{primary ? `${primary.displayName}（${primary.connectionKey}）` : r.primaryConnectionKey ?? r.primaryConnectionId}
                      {r.primaryModel ? ` / ${r.primaryModel}` : ''}
                      {primary?.adapter === 'fake' && <Badge tone="amber">测试提供方</Badge>} · 回退 {r.fallbackChain.length} 个
                      {r.fallbackChain.length > 0 &&
                        `（${r.fallbackChain
                          .map((f) => connById.get(f.connectionId)?.connectionKey ?? f.connectionKey ?? f.connectionId)
                          .join(' → ')}）`}
                    </div>
                    {r.constraints && Object.keys(r.constraints).length > 0 && (
                      <div className="text-xs text-slate-600">
                        约束：{Object.entries(r.constraints)
                          .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join('/') : String(v)}`)
                          .join(' · ')}
                      </div>
                    )}
                  </div>
                  <div className="flex gap-2">
                    {!r.isDefault && (
                      <Button variant="secondary" onClick={() => setDefaultRoute(r)}>
                        设为默认
                      </Button>
                    )}
                    <Button
                      variant="secondary"
                      onClick={() => {
                        setEditingRoute(r);
                        setRouteName(r.routeName);
                        setRouteCapability(r.capabilityKey);
                        setRouteTaskType(r.taskType ?? '');
                        setRoutePrimary(r.primaryConnectionId);
                        setRouteModel(r.primaryModel ?? '');
                        setRouteIsDefault(r.isDefault);
                        setRouteEnabled(r.enabled);
                        setRouteFallback1(r.fallbackChain[0]?.connectionId ?? '');
                        setRouteFallback2(r.fallbackChain[1]?.connectionId ?? '');
                        const cons = (r.constraints ?? {}) as Record<string, unknown>;
                        setRouteTimeoutMs(typeof cons.timeoutMs === 'number' ? String(cons.timeoutMs) : '');
                        setRouteMaxOutputTokens(
                          typeof cons.maxOutputTokens === 'number' ? String(cons.maxOutputTokens) : '',
                        );
                        setRouteTemperature(typeof cons.temperature === 'number' ? String(cons.temperature) : '');
                      }}
                    >
                      编辑
                    </Button>
                    <Button variant="danger" onClick={() => removeRoute(r)}>
                      删除
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Card>
      <div id="model-operations" className="order-4">
        <OperationCapabilitiesPanel />
      </div>
    </div>
  );
}
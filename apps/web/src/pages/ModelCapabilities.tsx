import { SettingsTabs } from '../components/SettingsTabs';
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
import { Button, Card, Field, Input, Select, Badge, Spinner, ErrorText, InfoBanner } from '../components/ui';
import OperationCapabilitiesPanel from './OperationCapabilities';

const CAPABILITY_LABELS: Record<CapabilityKey, string> = {
  'llm.chat': '主对话模型',
  embedding: '记忆向量检索',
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
const TASK_TYPE_LABELS: Record<string, string> = {
  conversation: '日常陪伴 / 主体对话（默认由主体模型承担）',
  summarization: 'L1 专业任务：摘要、整理、提取（专业模型）',
  planning: 'L3 深度认知：规划与复杂推理（深度模型）',
  research_answer: 'L3 深度认知：研究回答（深度模型）',
  reflection: '反思与复盘',
  memory_extraction: '记忆提取',
  knowledge_extract: '知识整理',
  proactive: '主动表达',
};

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
  proxyMode: 'inherit' | 'direct' | 'proxy';
  proxyProtocol: 'http' | 'socks5';
  proxyUrl: string;
  pricingKind: 'unset' | 'free' | 'custom';
  pricingVersion: string;
  pricingCurrency: string;
  pricingInputPer1k: string;
  pricingOutputPer1k: string;
  localMaxConcurrent: string;
  localMaxDurationMs: string;
  localMaxDailyCalls: string;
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
  proxyMode: 'inherit',
  proxyProtocol: 'http',
  proxyUrl: '',
  pricingKind: 'unset',
  pricingVersion: 'v1',
  pricingCurrency: 'USD',
  pricingInputPer1k: '',
  pricingOutputPer1k: '',
  localMaxConcurrent: '',
  localMaxDurationMs: '',
  localMaxDailyCalls: '',
};

function connectionToForm(c: ConnectionDTO): ConnectionFormState {
  const cfg = c.config ?? {};
  const limits = cfg.localLimits && typeof cfg.localLimits === 'object' ? (cfg.localLimits as Record<string, unknown>) : {};
  const p = c.pricing;
  const zeroPriced = Boolean(p && (p.inputPer1k ?? 0) === 0 && (p.outputPer1k ?? 0) === 0);
  const proxy = c.networkProxy ?? { mode: 'inherit' as const };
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
    proxyMode: proxy.mode,
    proxyProtocol: proxy.protocol ?? 'http',
    proxyUrl: '',
    pricingKind: p ? (zeroPriced ? 'free' : 'custom') : 'unset',
    pricingVersion: p?.version ?? 'v1',
    pricingCurrency: p?.currency ?? 'USD',
    pricingInputPer1k: p?.inputPer1k !== undefined ? String(p.inputPer1k) : '',
    pricingOutputPer1k: p?.outputPer1k !== undefined ? String(p.outputPer1k) : '',
    localMaxConcurrent: limits.maxConcurrent !== undefined ? String(limits.maxConcurrent) : '',
    localMaxDurationMs: limits.maxDurationMs !== undefined ? String(limits.maxDurationMs) : '',
    localMaxDailyCalls: limits.maxDailyCalls !== undefined && limits.maxDailyCalls !== null ? String(limits.maxDailyCalls) : '',
  };
}

export function ModelCapabilitiesPanel() {
  const qc = useQueryClient();
  const [notice, setNotice] = useState<unknown>(null);
  const [connBusy, setConnBusy] = useState(false);
  const [advanced, setAdvanced] = useState(() =>
    ['#model-routes', '#model-operations', '#model-capabilities'].includes(window.location.hash));
  const [showConnectionForm, setShowConnectionForm] = useState(false);
  const [showRouteForm, setShowRouteForm] = useState(() => window.location.hash === '#model-routes');
  const [showDiagnostics, setShowDiagnostics] = useState(() => window.location.hash === '#model-capabilities');
  const [quickCapability, setQuickCapability] = useState<CapabilityKey>('llm.chat');
  const [quickConnection, setQuickConnection] = useState('');
  const [quickBusy, setQuickBusy] = useState(false);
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

  const connItems = (connections.data?.items ?? []).filter(c => c.kind !== 'channel');
  const defaultRoutes = (routes.data?.items ?? []).filter(r => r.isDefault && !r.taskType);
  const routeItems = routes.data?.items ?? [];

  useEffect(() => {
    if (!routePrimary) { const first = connItems.find(c => c.enabled && c.declaredCapabilities.includes(routeCapability)); if (first) setRoutePrimary(first.id); }
  }, [connItems, routePrimary, routeCapability]);

  const refreshAll = () => {
    qc.invalidateQueries({ queryKey: ['capabilities'] });
    qc.invalidateQueries({ queryKey: ['connections'] });
    qc.invalidateQueries({ queryKey: ['capability-routes'] });
  };

  const resetConnForm = () => {
    setEditingConn(null);
    setConnForm(EMPTY_CONNECTION);
    setShowConnectionForm(false);
  };

  const submitConnection = async () => {
    setNotice(null);
    setConnBusy(true);
    try {
      if (!connForm.displayName.trim()) throw new Error('请填写服务商名称');
      if (connForm.adapter !== 'fake' && !connForm.baseUrl.trim()) throw new Error('请填写 API 地址');
      if (connForm.secret.trim() && connForm.clearSecret) throw new Error('不能同时填写和清除密钥');
      if (editingConn?.hasSecret && (editingConn.baseUrl !== connForm.baseUrl.trim() || editingConn.adapter !== connForm.adapter) && !connForm.secret.trim() && !connForm.clearSecret) throw new Error('服务地址或协议已更改，请重新填写密钥或明确清除旧密钥');
      const isFake = connForm.adapter === 'fake';
      const cfg: Record<string, unknown> = { ...editingConn?.config };
      delete cfg.chatModel; delete cfg.embeddingModel;
      if (connForm.chatModel.trim()) cfg.chatModel = connForm.chatModel.trim();
      if (connForm.embeddingModel.trim()) cfg.embeddingModel = connForm.embeddingModel.trim();
      // 代理：本地处理禁用；编辑既有代理且未填写新 URL 时保持既有密文，不误清除。
      let networkProxy: Record<string, unknown> | undefined;
      if (!isFake) {
        if (connForm.processingLocation === 'local_only' && connForm.proxyMode === 'proxy') {
          throw new Error('仅本地处理的连接不能配置网络代理，请选择继承或直连');
        }
        if (connForm.proxyMode !== 'proxy') {
          networkProxy = { mode: connForm.proxyMode };
        } else if (connForm.proxyUrl.trim()) {
          networkProxy = { mode: 'proxy', protocol: connForm.proxyProtocol, url: connForm.proxyUrl.trim() };
        } else if (editingConn?.networkProxy?.mode === 'proxy' && editingConn.networkProxy.protocol === connForm.proxyProtocol) {
          networkProxy = undefined; // 保持既有代理与凭据
        } else {
          throw new Error('指定代理时请填写包含主机与端口的代理地址（可含凭据）');
        }
      }
      // 本地模型独立资源限制（并发/单次时长/每日调用次数），与云端货币预算分离。
      delete cfg.localLimits;
      if (!isFake && connForm.processingLocation === 'local_only') {
        const limits: Record<string, number> = {};
        const parseLimit = (raw: string, label: string): number | undefined => {
          if (!raw.trim()) return undefined;
          const n = Number(raw);
          if (!Number.isInteger(n) || n <= 0) throw new Error(`${label}必须为正整数`);
          return n;
        };
        const concurrency = parseLimit(connForm.localMaxConcurrent, '本地最大并发');
        const duration = parseLimit(connForm.localMaxDurationMs, '本地单次最长时间');
        const daily = parseLimit(connForm.localMaxDailyCalls, '本地每日调用上限');
        if (concurrency !== undefined) limits.maxConcurrent = concurrency;
        if (duration !== undefined) limits.maxDurationMs = duration;
        if (daily !== undefined) limits.maxDailyCalls = daily;
        if (Object.keys(limits).length) cfg.localLimits = limits;
      }
      // 定价：未知不伪造为零；本地免费写显式 0 价；自定义按每 1K Token 填写。
      let pricing: Record<string, unknown> | null | undefined;
      if (!isFake) {
        if (connForm.pricingKind === 'unset') {
          pricing = editingConn ? null : undefined;
        } else if (connForm.pricingKind === 'free') {
          pricing = { version: 'local-free', currency: 'USD', inputPer1k: 0, outputPer1k: 0 };
        } else {
          const inputPrice = Number(connForm.pricingInputPer1k);
          const outputPrice = Number(connForm.pricingOutputPer1k);
          if (!Number.isFinite(inputPrice) || inputPrice < 0 || !Number.isFinite(outputPrice) || outputPrice < 0) {
            throw new Error('自定义定价的输入/输出单价必须为不小于 0 的数字');
          }
          pricing = {
            version: connForm.pricingVersion.trim() || 'v1',
            currency: connForm.pricingCurrency.trim().toUpperCase() || 'USD',
            inputPer1k: inputPrice,
            outputPer1k: outputPrice,
          };
        }
      }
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
        ...(networkProxy !== undefined ? { networkProxy } : {}),
        ...(pricing !== undefined ? { pricing } : {}),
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
          connectionKey: connForm.connectionKey.trim() || `model-${Array.from(crypto.getRandomValues(new Uint8Array(8)), n => n.toString(16).padStart(2, '0')).join('')}`,
          secret: connForm.secret.trim() || undefined,
        });
        setNotice('服务商已添加。请在「模型用途」中选择它作为默认服务。');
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

  const saveQuickRoute = async () => {
    setNotice(null); setQuickBusy(true);
    try {
      const conn = connItems.find(c => c.id === quickConnection && c.enabled && c.declaredCapabilities.includes(quickCapability));
      if (!conn) throw new Error('请选择已启用且支持此用途的服务商');
      // Existing route constraints and fallback remain untouched. A provider change uses the connection's own configured model.
      const current = defaultRoutes.find(r => r.capabilityKey === quickCapability);
      if (current) {
        if (current.primaryConnectionId === conn.id) {
          if (!current.enabled) {
            if (!window.confirm('确认启用当前默认路由？')) return;
            await api.put(`/capability-routes/${current.id}`, { expectedVersion: current.version, enabled: true });
            setNotice('默认路由已启用'); refreshAll(); return;
          }
          setNotice('该服务已是默认服务'); return;
        }
        if (!current.enabled || current.fallbackChain.length || Object.keys(current.primaryParams ?? {}).length || current.primaryModel) throw new Error('该默认路由包含自定义模型、回退链或参数，请使用高级路由编辑，避免覆盖现有设置');
        if (!window.confirm('确认更换此用途的默认服务？既有约束将保留，主模型将使用新连接的默认模型。')) return;
        await api.put(`/capability-routes/${current.id}`, { expectedVersion: current.version, primaryConnectionId: conn.id, primaryModel: null, primaryParams: {} });
      } else {
        if (routeItems.some(r => r.capabilityKey === quickCapability && !r.taskType && r.isDefault)) throw new Error('已存在默认路由，请刷新后重试');
        await api.post('/capability-routes', { routeName: CAPABILITY_LABELS[quickCapability], capabilityKey: quickCapability, primaryConnectionId: conn.id, isDefault: true, enabled: true });
      }
      setQuickConnection(''); setNotice('默认模型用途已保存'); refreshAll();
    } catch (e) { setNotice(e); } finally { setQuickBusy(false); }
  };

  const submitRoute = async () => {
    setNotice(null);
    setRouteBusy(true);
    try {
      const constraints: Record<string, unknown> = { ...editingRoute?.constraints };
      delete constraints.timeoutMs; delete constraints.maxOutputTokens; delete constraints.temperature;
      if (routeTimeoutMs.trim()) constraints.timeoutMs = Number(routeTimeoutMs);
      if (routeMaxOutputTokens.trim()) constraints.maxOutputTokens = Number(routeMaxOutputTokens);
      if (routeTemperature.trim()) constraints.temperature = Number(routeTemperature);
      const fallbackChain = [routeFallback1, routeFallback2]
        .filter(Boolean)
        .map((connectionId) => editingRoute?.fallbackChain.find(f => f.connectionId === connectionId) ?? { connectionId });
      if (editingRoute && editingRoute.fallbackChain.length > 2) fallbackChain.push(...editingRoute.fallbackChain.slice(2));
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
      setShowRouteForm(false);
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
    <div className="stack">
      <div className="stack-sm">
        <ErrorText error={typeof notice === 'string' ? null : notice} />
        <ErrorText error={connections.error ?? routes.error ?? capabilities.error} />
        {typeof notice === 'string' && (
          <div role="status" className="notice green">
            {notice}
          </div>
        )}
      </div>

      <SettingsTabs label="模型设置" advanced={advanced} onChange={setAdvanced} />
      {advanced && !showConnectionForm && (
        <Card className="stack-sm">
          <div className="subtitle">连接参数</div>
          <p className="muted-xs">选择服务商以调整代理、计费、认证和本地资源限制。</p>
          <div className="inline-actions">
            {connItems.map(c => (
              <Button key={c.id} variant="secondary" onClick={() => {
                setEditingConn(c);
                setConnForm(connectionToForm(c));
                setShowConnectionForm(true);
              }}>{c.displayName}</Button>
            ))}
            {!connItems.length && <Button variant="secondary" onClick={() => setAdvanced(false)}>去添加服务商</Button>}
          </div>
        </Card>
      )}
      {(!advanced || showConnectionForm) && (
        <Card id="model-connections" className="stack">
          {!advanced && (
            <div>
              <div className="panel-head"><div className="section-title">模型服务商</div><Button onClick={() => { setEditingConn(null); setConnForm(EMPTY_CONNECTION); setShowConnectionForm(true); }}>添加服务商</Button></div>
              <p className="muted-xs">
                每个服务商只配置一次 API 地址、密钥和模型名称。密钥会加密保存，不会在页面中明文显示；连接测试只检查服务是否能用，不代表回答质量。
              </p>
            </div>
          )}

          {showConnectionForm && <div className="item-card stack-sm">
            <div className="subtitle">
              {editingConn ? `编辑连接：${editingConn.displayName}` : '新建连接'}
            </div>
            <div className="form-grid">
              {!advanced && <>
                <Field label="显示名称">
                  <Input
                    value={connForm.displayName}
                    onChange={(e) => setConnForm((s) => ({ ...s, displayName: e.target.value }))}
                    placeholder="OpenAI 兼容服务"
                  />
                </Field>
                <Field label="Base URL" hint="默认仅 https 公网；本地/局域网需数据策略勾选允许私有网络">
                  <Input
                    value={connForm.baseUrl}
                    disabled={connForm.adapter === 'fake'}
                    onChange={(e) => setConnForm((s) => ({ ...s, baseUrl: e.target.value }))}
                    placeholder="https://api.openai.com/v1"
                  />
                </Field>
                <Field label="API Key / Secret" hint={editingConn ? '留空表示不修改已保存密钥' : '密钥会加密保存，页面不会回显'}>
                  <Input
                    type="password"
                    value={connForm.secret}
                    disabled={connForm.adapter === 'fake'}
                    onChange={(e) => setConnForm((s) => ({ ...s, secret: e.target.value }))}
                    autoComplete="new-password"
                  />
                </Field>
                <Field label="对话模型名">
                  <Input
                    value={connForm.chatModel}
                    disabled={connForm.adapter === 'fake'}
                    onChange={(e) => setConnForm((s) => ({ ...s, chatModel: e.target.value }))}
                    placeholder="gpt-4o-mini"
                  />
                </Field>
              </>}
              <Field label="处理位置策略">
                <Select
                  value={connForm.processingLocation}
                  onChange={(e) => {
                    const location = e.target.value;
                    setConnForm((s) => ({ ...s, processingLocation: location, ...(location === 'local_only' ? { proxyMode: 'inherit' as const } : {}) }));
                  }}
                >
                  {PROCESSING_LOCATIONS.map((loc) => (
                    <option key={loc} value={loc}>
                      {loc === 'local_only' ? '仅本地' : loc === 'approved_cloud' ? '已授权云端' : '本地或已授权云端'}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
            <div className="settings-pane stack-sm" hidden={advanced}>
              <div className="space-y-1">
                <div className="subtitle">这个服务支持哪些用途？</div>
                <div className="inline-actions">
                  {capabilityKeys
                    .filter((key) => allowedCapabilitiesForAdapter(connForm.adapter).includes(key))
                    .map((key) => (
                    <label key={key} className="check-row small">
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

                    </label>
                  ))}
                </div>
              </div>

              {connForm.declaredCapabilities.includes('embedding') &&             <Field label="嵌入模型名">
                  <Input
                    value={connForm.embeddingModel}
                    disabled={connForm.adapter === 'fake'}
                    onChange={(e) => setConnForm((s) => ({ ...s, embeddingModel: e.target.value }))}
                    placeholder="text-embedding-3-small"
                  />
                </Field>}
              <div className="inline-actions check-group">
                <label className="check-row">
                  <input
                    type="checkbox"
                    checked={connForm.allowPrivateNetwork}
                    onChange={(e) => setConnForm((s) => ({ ...s, allowPrivateNetwork: e.target.checked }))}
                  />
                  允许私有网络地址（需选择仅本地）
                </label>
                <label className="check-row">
                  <input
                    type="checkbox"
                    checked={connForm.enabled}
                    onChange={(e) => setConnForm((s) => ({ ...s, enabled: e.target.checked }))}
                  />
                  启用
                </label>
                {editingConn && (
                  <label className="check-row">
                    <input
                      type="checkbox"
                      checked={connForm.clearSecret}
                      onChange={(e) => setConnForm((s) => ({ ...s, clearSecret: e.target.checked }))}
                    />
                    清除已保存密钥
                  </label>
                )}
              </div>

              <div><Button variant="ghost" onClick={() => setAdvanced(true)}>代理、计费与资源限制</Button></div>
            </div>
            {advanced && <>
              <div className="subtitle">高级连接设置</div>
              <div className="form-grid">
                <Field label="网络代理" hint={connForm.processingLocation === 'local_only' ? '仅本地处理连接不使用远程代理' : '继承全局代理、直连或仅对此模型连接指定代理'}>
                  <Select
                    value={connForm.processingLocation === 'local_only' ? 'inherit' : connForm.proxyMode}
                    disabled={connForm.adapter === 'fake' || connForm.processingLocation === 'local_only'}
                    onChange={(e) => setConnForm((s) => ({ ...s, proxyMode: e.target.value as ConnectionFormState['proxyMode'] }))}
                  >
                    <option value="inherit">继承全局代理</option>
                    <option value="direct">直连（不走代理）</option>
                    <option value="proxy">指定代理</option>
                  </Select>
                </Field>
                {connForm.proxyMode === 'proxy' && connForm.processingLocation !== 'local_only' && (
                  <>
                    <Field label="代理协议">
                      <Select
                        value={connForm.proxyProtocol}
                        onChange={(e) => setConnForm((s) => ({ ...s, proxyProtocol: e.target.value as 'http' | 'socks5' }))}
                      >
                        <option value="http">HTTP</option>
                        <option value="socks5">SOCKS5</option>
                      </Select>
                    </Field>
                    <Field
                      label="代理地址"
                      hint={editingConn?.networkProxy?.mode === 'proxy'
                        ? `当前：${editingConn.networkProxy.endpointLabel ?? `${editingConn.networkProxy.host ?? ''}:${editingConn.networkProxy.port ?? ''}`}${editingConn.networkProxy.hasCredential ? '（已有凭据）' : ''}；留空保持既有代理`
                        : '格式：http://用户:密码@主机:端口（凭据加密保存，不回显）'}
                    >
                      <Input
                        type="password"
                        autoComplete="new-password"
                        value={connForm.proxyUrl}
                        onChange={(e) => setConnForm((s) => ({ ...s, proxyUrl: e.target.value }))}
                        placeholder="http://127.0.0.1:7890"
                      />
                    </Field>
                  </>
                )}
                <Field label="本地模型定价" hint="未知价格不会被当作免费；本地免费需显式选择免费或填 0">
                  <Select
                    value={connForm.adapter === 'fake' ? 'free' : connForm.pricingKind}
                    disabled={connForm.adapter === 'fake'}
                    onChange={(e) => setConnForm((s) => ({ ...s, pricingKind: e.target.value as ConnectionFormState['pricingKind'] }))}
                  >
                    <option value="unset">未知价格（停止换算预算）</option>
                    <option value="free">本地免费（0 费用）</option>
                    <option value="custom">自定义定价（每 1K Token）</option>
                  </Select>
                </Field>
                {connForm.pricingKind === 'custom' && connForm.adapter !== 'fake' && (
                  <>
                    <Field label="价格版本">
                      <Input value={connForm.pricingVersion} onChange={(e) => setConnForm((s) => ({ ...s, pricingVersion: e.target.value }))} placeholder="v1" />
                    </Field>
                    <Field label="币种">
                      <Input value={connForm.pricingCurrency} onChange={(e) => setConnForm((s) => ({ ...s, pricingCurrency: e.target.value }))} placeholder="USD" />
                    </Field>
                    <Field label="输入单价 / 1K Token">
                      <Input type="number" min="0" step="0.0001" value={connForm.pricingInputPer1k} onChange={(e) => setConnForm((s) => ({ ...s, pricingInputPer1k: e.target.value }))} placeholder="0.0015" />
                    </Field>
                    <Field label="输出单价 / 1K Token">
                      <Input type="number" min="0" step="0.0001" value={connForm.pricingOutputPer1k} onChange={(e) => setConnForm((s) => ({ ...s, pricingOutputPer1k: e.target.value }))} placeholder="0.006" />
                    </Field>
                  </>
                )}
                {connForm.processingLocation === 'local_only' && connForm.adapter !== 'fake' && (
                  <>
                    <Field label="本地最大并发" hint="默认 2；与云端货币预算独立">
                      <Input type="number" min="1" max="32" value={connForm.localMaxConcurrent} onChange={(e) => setConnForm((s) => ({ ...s, localMaxConcurrent: e.target.value }))} placeholder="2" />
                    </Field>
                    <Field label="本地单次最长时间（毫秒）" hint="默认 60000；超时中止释放槽位">
                      <Input type="number" min="1000" max="600000" value={connForm.localMaxDurationMs} onChange={(e) => setConnForm((s) => ({ ...s, localMaxDurationMs: e.target.value }))} placeholder="60000" />
                    </Field>
                    <Field label="本地每日调用上限（可选）" hint="留空表示不限制每日次数">
                      <Input type="number" min="1" value={connForm.localMaxDailyCalls} onChange={(e) => setConnForm((s) => ({ ...s, localMaxDailyCalls: e.target.value }))} placeholder="不限制" />
                    </Field>
                  </>
                )}
                <Field label="连接标识（自动生成）" hint="小写字母、数字、点、下划线、连字符">
                  <Input
                    value={connForm.connectionKey}
                    disabled={!!editingConn}
                    onChange={(e) => setConnForm((s) => ({ ...s, connectionKey: e.target.value }))}
                    placeholder="my-openai"
                  />
                </Field>
                <Field label="连接用途（高级）">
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
                    <option value="openai_compatible">OpenAI 兼容接口</option>
                    <option value="fake">离线测试（不连接真实服务）</option>
                  </Select>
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
              </div>
              <div className="panel-head">
                <p className="muted-xs">保存会同时提交常规设置中的地址、凭据和用途修改。</p>
                <Button variant="secondary" onClick={() => setAdvanced(false)}>核对常规设置</Button>
              </div>
            </>}
            <div className="inline-actions">
              <Button onClick={submitConnection} loading={connBusy}>
                {editingConn ? '保存连接' : '创建连接'}
              </Button>
              <Button variant="secondary" onClick={resetConnForm}>取消</Button>
            </div>
          </div>}

          {!advanced && <>
            {connections.isLoading ? (
              <Spinner text="加载连接…" />
            ) : connItems.length === 0 ? (
              <div className="muted-xs">尚未创建连接</div>
            ) : (
              <div className="stack-sm">
                {connItems.map((c) => {
                  const tr = testResults[c.id];
                  return (
                    <div
                      key={c.id}
                      className="sub-card panel-head"
                    >
                      <div className="row-main stack-xs">
                        <div className="badge-row">
                          <span className="strong">{c.displayName}</span>

                          <Badge tone={c.adapter === 'fake' ? 'amber' : 'blue'}>
                            {c.adapter === 'fake' ? '离线测试提供方' : c.dataPolicy.processingLocation === 'local_only' ? '本地处理' : '云端处理'}
                          </Badge>
                          <Badge tone={c.enabled ? 'green' : 'gray'}>{c.enabled ? '启用' : '停用'}</Badge>
                          {c.hasSecret ? <Badge tone="green">密钥已保存</Badge> : <Badge>无密钥</Badge>}
                        </div>
                        <div className="muted-xs">
                          {c.declaredCapabilities.length ? c.declaredCapabilities.map(k => CAPABILITY_LABELS[k as CapabilityKey] ?? '其他用途').join('、') : '尚未声明用途'}
                          {typeof c.config.chatModel === 'string' && c.config.chatModel ? ` · ${c.config.chatModel}` : ''}
                        </div>
                        {tr && (
                          <div className={`muted-xs ${tr.ok ? 'verify-ok' : 'error-inline'}`}>
                            测试结果：{tr.ok ? (c.adapter === 'fake' ? '离线测试通过（未连接真实服务）' : '连接正常') : '连接失败，请检查服务地址与密钥'}
                            {!tr.ok && tr.errorCode ? `（${tr.errorCode}）` : ''} · {tr.latencyMs}ms
                          </div>
                        )}
                        <details className="muted-xs">
                          <summary className="details-summary">连接详情</summary>
                          <div className="sub-card stack-xs mt-1">
                            <div>接口地址：{c.baseUrl ?? '本地离线/无外部地址'}</div>
                            <div>
                              {c.pricing
                                ? `价格版本 ${c.pricing.version}（${c.pricing.currency}${(c.pricing.inputPer1k ?? 0) === 0 && (c.pricing.outputPer1k ?? 0) === 0 ? ' · 免费/零价' : ''}）`
                                : '尚未配置价格：预算无法换算时会停止调用，避免超支'}
                            </div>
                            <div>
                              网络代理：{c.networkProxy?.mode === 'proxy'
                                ? `${c.networkProxy.protocol === 'socks5' ? 'SOCKS5' : 'HTTP'} · ${c.networkProxy.endpointLabel ?? `${c.networkProxy.host ?? ''}:${c.networkProxy.port ?? ''}`}${c.networkProxy.hasCredential ? '（凭据已保存）' : ''}`
                                : c.networkProxy?.mode === 'direct' ? '直连' : '继承全局代理'}
                            </div>
                          </div>
                        </details>
                      </div>
                      <div className="inline-actions">
                        <Button variant="secondary" onClick={() => testConnection(c)}>
                          测试
                        </Button>
                        <Button
                          variant="secondary"
                          onClick={() => {
                            setEditingConn(c);
                            setConnForm(connectionToForm(c));
                            setShowConnectionForm(true);
                            document.getElementById('model-connections')?.scrollIntoView({ block: 'start' });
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
          </>}
        </Card>

      )}
      {!advanced && (
        <Card className="stack">
          <div><h2 className="section-title">模型用途</h2><p className="muted-xs">选择日常对话、记忆、图片与语音所使用的默认服务。单独的任务路由和插件权限仍按原规则生效。</p></div>
          <div className="rows">
            {capabilityKeys.map(key => {
              const route = defaultRoutes.find(r => r.capabilityKey === key);
              const provider = route && connById.get(route.primaryConnectionId);
              const cap = capabilities.data?.items.find(c => c.capabilityKey === key);
              return <div key={key} className="row-item panel-head">
                <div className="row-main"><div className="strong">{CAPABILITY_LABELS[key]}</div><div className="muted-xs">{route ? `${provider?.displayName ?? '连接不可用'}${route.primaryModel ? ' / ' + route.primaryModel : ''}` : '尚未配置默认服务'}</div></div>
                <div className="inline-actions"><Badge tone={cap?.available ? 'green' : route ? 'amber' : 'gray'}>{capabilities.isError ? '状态未知' : cap?.available ? '可用' : route ? '待检查' : '未配置'}</Badge><Button variant="secondary" onClick={() => { setQuickCapability(key); setQuickConnection(route?.primaryConnectionId ?? ''); document.getElementById('quick-model-use')?.scrollIntoView({block: 'nearest'}); }}>设置</Button></div>
              </div>;
            })}
          </div>
          <div id="quick-model-use" className="sub-card form-grid">
            <Field label="设置用途"><Select value={quickCapability} onChange={e => { setQuickCapability(e.target.value as CapabilityKey); setQuickConnection(''); }}>{capabilityKeys.map(k => <option key={k} value={k}>{CAPABILITY_LABELS[k]}</option>)}</Select></Field>
            <Field label="选择服务商"><Select value={quickConnection} onChange={e => setQuickConnection(e.target.value)}><option value="">请选择</option>{connItems.filter(c => c.enabled && c.declaredCapabilities.includes(quickCapability)).map(c => <option key={c.id} value={c.id}>{c.displayName}{c.adapter === 'fake' ? '（离线测试）' : ''}</option>)}</Select></Field>
            <div><Button loading={quickBusy} disabled={!quickConnection || routes.isError || routes.isLoading} onClick={() => void saveQuickRoute()}>保存默认服务</Button></div>
          </div>
          <InfoBanner tone="gray">不是所有能力都共用同一个模型：语音、图片与检索需要各自可用的服务；未配置的能力会显示为未配置。</InfoBanner>
        </Card>

      )}
      <div className="settings-pane stack" hidden={!advanced}>
        {/* 路由管理 */}
        <Card id="model-routes" className="stack">
          <details open={showRouteForm} onToggle={e => setShowRouteForm(e.currentTarget.open)}><summary className="details-summary section-title">高级路由 · 任务覆盖、回退与参数</summary>
          <div>
            <div className="section-title">模型与默认路由</div>
            <p className="muted-xs">
              路由把能力绑定到主连接与回退链，并可设置该能力的默认路由。llm.chat 支持按任务类型细分：日常陪伴（conversation）由主模型承担，L1 专业任务（summarization）与 L3 深度认知（planning / research_answer）可单独选择模型；未单独配置时继承通用默认路由，不会任取第一条启用路由。
            </p>
          </div>

          <div className="sub-card form-grid">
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
                    {CAPABILITY_LABELS[k]}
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
                    {TASK_TYPE_LABELS[t] ?? t}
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
            <div className="inline-actions check-group">
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={routeIsDefault}
                  onChange={(e) => setRouteIsDefault(e.target.checked)}
                />
                设为该能力默认路由
              </label>
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={routeEnabled}
                  onChange={(e) => setRouteEnabled(e.target.checked)}
                />
                启用
              </label>
            </div>
            <div className="inline-actions">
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
            <div className="muted-xs">尚未配置能力路由</div>
          ) : (
            <div className="stack-sm">
              {routeItems.map((r) => {
                const primary = connById.get(r.primaryConnectionId);
                return (
                  <div
                    key={r.id}
                    data-testid="model-route-row"
                    data-route-id={r.id}
                    className="sub-card panel-head"
                  >
                    <div className="row-main stack-xs">
                      <div className="badge-row">
                        <span className="strong">{r.routeName}</span>
                        <Badge>{r.capabilityKey}</Badge>
                        {r.taskType ? <Badge tone="amber">{TASK_TYPE_LABELS[r.taskType] ?? r.taskType}</Badge> : <Badge>通用</Badge>}
                        {r.isDefault && <Badge tone="green">默认</Badge>}
                        <Badge tone={r.enabled ? 'green' : 'gray'}>{r.enabled ? '启用' : '停用'}</Badge>
                      </div>
                      <div className="muted-xs">
                        主连接：{primary ? `${primary.displayName}（${primary.connectionKey}）` : r.primaryConnectionKey ?? r.primaryConnectionId}
                        {r.primaryModel ? ` / ${r.primaryModel}` : ''}
                        {primary?.adapter === 'fake' && <Badge tone="amber">测试提供方</Badge>} · 回退 {r.fallbackChain.length} 个
                        {r.fallbackChain.length > 0 &&
                          `（${r.fallbackChain
                            .map((f) => connById.get(f.connectionId)?.connectionKey ?? f.connectionKey ?? f.connectionId)
                            .join(' → ')}）`}
                      </div>
                      {r.constraints && Object.keys(r.constraints).length > 0 && (
                        <div className="muted-xs">
                          约束：{Object.entries(r.constraints)
                            .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join('/') : String(v)}`)
                            .join(' · ')}
                        </div>
                      )}
                    </div>
                    <div className="inline-actions">
                      {!r.isDefault && (
                        <Button variant="secondary" onClick={() => setDefaultRoute(r)}>
                          设为默认
                        </Button>
                      )}
                      <Button
                        variant="secondary"
                        onClick={() => {
                          setEditingRoute(r);
                          setShowRouteForm(true);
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
          </details>
        </Card>
        {/* 能力状态 */}
        <Card id="model-capabilities" className="stack">
          <details open={showDiagnostics} onToggle={(e) => setShowDiagnostics(e.currentTarget.open)}><summary className="details-summary section-title">高级能力诊断</summary>
          <div>
            <div className="section-title">能力中心</div>
            <p className="muted-xs">
              首版内置 5 项能力。每项能力通过默认能力路由选择主连接与回退连接；云端能力调用需在「授权同意」中授予对应 scope。
            </p>
          </div>
          {capabilities.isLoading ? (
            <Spinner text="加载能力状态…" />
          ) : (
            <div className="cols-2">
              {(capabilities.data?.items ?? []).map((cap) => {
                const result = invokeResults[cap.capabilityKey];
                return (
                  <div key={cap.capabilityKey} className="item-card stack-sm">
                    <div className="badge-row">
                      <span className="strong">{cap.title}</span>
                      <span className="muted-xs mono">{cap.capabilityKey}</span>
                      <Badge tone={cap.available ? 'green' : cap.configured ? 'amber' : 'gray'}>
                        {cap.available ? '可用' : cap.configured ? '已配置不可用' : '未配置'}
                      </Badge>
                      <Badge>scope: {cap.consentScope}</Badge>
                    </div>
                    <p className="muted-xs">{cap.description}</p>
                    <div className="muted-xs">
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
                    <div className="muted-xs">
                      允许适配器：{cap.allowedAdapters.join('、')} · 计费单位：{cap.costUnit}
                    </div>
                    <details className="muted-xs">
                      <summary className="details-summary">测试调用（同步）</summary>
                      <div className="stack-sm mt-2">
                        <textarea
                          aria-label={`${cap.capabilityKey} 测试调用输入 JSON`}
                          className="code-area test-json"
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
                            className={`code max-h-48 ${result.ok ? 'result-ok' : 'result-error'}`}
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
          </details>
        </Card>

        <details id="model-operations" open={window.location.hash === '#model-operations' || undefined} className="item-card"><summary className="details-summary section-title">高级操作能力</summary><OperationCapabilitiesPanel /></details>
      </div>
    </div>
  );
}

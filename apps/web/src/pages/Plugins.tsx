import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { api, uploadFormData } from '../api/client';
import {
  Badge,
  Button,
  Card,
  Empty,
  ErrorText,
  Field,
  InfoBanner,
  Input,
  Modal,
  PageHeader,
  SectionHeader,
  Select,
  Spinner,
  Tabs,
  Textarea,
} from '../components/ui';
import { Icon } from '../components/icons';
import {
  PluginSchemaForm,
  initialConfigFromSchema,
  presentationSchema,
  schemaProperties,
  validateConfigAgainstSchema,
} from '../components/PluginSchemaForm';
import { ChannelConnectionPanel } from '../components/ChannelConnectionPanel';
import { BilibiliPanel, QqGroupPanel } from '../components/PluginSpecialPanels';
import { PluginPermissionPanel } from '../components/PluginPermissionPanel';
import { useDeveloperMode } from '../lib/developer-mode';

interface PluginManifestShape {
  id: string;
  name: string;
  kind: string;
  version: string;
  author?: string;
  description?: string;
  requires?: { capabilities?: Array<{ key: string }> };
  permissions?: {
    capabilities?: string[];
    network?: boolean;
    storage?: string;
    maxConcurrentCalls?: number;
    maxExecutionMs?: number;
    [key: string]: unknown;
  };
  provides?: { actions?: string[]; tools?: Array<{ name: string }>; channel?: string };
  configSchema?: unknown;
  uiSchema?: Record<string, unknown>;
  limits?: Record<string, unknown>;
}

interface PluginInstallation {
  id: string;
  pluginId: string;
  version: string;
  author?: string | null;
  approved?: boolean;
  state?: string;
  manifest: PluginManifestShape;
  source: string;
  trustLevel: string;
  approvedPermissions: Record<string, unknown>;
  createdAt?: string;
}

interface PluginInstance {
  id: string;
  installationId: string;
  instanceKey: string;
  displayName: string;
  enabled: boolean;
  health: { status?: string; error?: string | null; checkedAt?: string; details?: unknown };
  version: number;
  running: boolean;
  replayed?: boolean;
  config?: Record<string, unknown>;
  platformBinding?: Record<string, unknown>;
  quota?: {
    maxCallsPerDay: number | null;
    maxBackgroundPerHour: number | null;
    maxCostUsdPerDay: number | null;
  };
  usage?: {
    callsToday: number;
    backgroundLastHour: number;
    failedCalls: number;
    lastFailureAt: string | null;
    lastErrorCode: string | null;
    costTodayUsd: number;
    unknownCostCallsToday: number;
  };
}

interface PluginBindingRow {
  id: string | null;
  pluginInstanceId: string;
  capabilityKey: string;
  mode: 'deny' | 'default' | 'fixed' | 'pending_confirmation';
  routeId: string | null;
  available: boolean;
  reason: string | null;
  resolvedRoute: {
    routeId: string;
    routeName: string;
    connectionKey: string;
    connectionName: string | null;
    model: string | null;
    processingLocation: string;
    pricingState: 'free' | 'priced' | 'unknown';
    priceVersion: string | null;
  } | null;
}

interface CatalogItem {
  pluginId: string;
  name: string;
  description: string;
  version: string;
  kind: string;
  author: string;
  source: string;
  uiSchema: Record<string, unknown>;
  provides: Record<string, unknown>;
  permissions: Record<string, unknown>;
  requiredCapabilities: string[];
  configSchema: unknown;
  installed: boolean;
  installationId: string | null;
  installedVersion: string | null;
  approved: boolean;
}

interface PluginListPayload {
  installations: PluginInstallation[];
  instances: PluginInstance[];
  bindings: PluginBindingRow[];
  sandbox: { thirdPartyRunnable: boolean; mode: string; reason: string | null };
  catalog?: CatalogItem[];
}
interface RouteRow {
  id: string;
  routeName: string;
  capabilityKey: string;
  enabled: boolean;
  isDefault: boolean;
}
interface ZipPreviewPayload {
  manifest: {
    id: string;
    name: string;
    version: string;
    kind: string;
    author?: string;
    description?: string;
    requires?: { capabilities?: Array<{ key: string }> };
    permissions?: { capabilities?: string[]; maxConcurrentCalls?: number };
  };
  packageName: string;
  version: string;
  author: string | null;
  source: string;
  trustLevel: string;
  checksum: string;
  sizeBytes: number;
  entryCount: number;
  validation: { ok: boolean; issues: string[] };
  requiredCapabilities: string[];
  requestedPermissions: Record<string, unknown>;
  duplicate: { id: string; pluginId: string; version: string } | null;
  sandbox: { thirdPartyRunnable: boolean; mode: string; reason: string | null };
  warnings: string[];
}
interface PreflightPayload {
  canEnable: boolean;
  approved: boolean;
  missingCapabilities: string[];
  reasons: Array<{ code: string; message: string; suggestion: string }>;
  warnings: Array<{ code: string; message: string }>;
  note: string;
}
interface TrialPayload {
  ok: boolean;
  sample: { method: string; sideEffects: string };
  health: { status: string; checkedAt?: string };
  result: Record<string, unknown>;
  lastError: string | null;
  quota: Record<string, unknown>;
  usage: Record<string, unknown>;
  note: string;
}
interface DeletionPreviewPayload {
  dependencies: Record<string, number | boolean>;
  dataOptions: Array<{ key: string; label: string; detail: string }>;
  note: string;
}

interface ProductView {
  pluginId: string;
  name: string;
  description: string;
  version: string;
  kind: string;
  author: string;
  source: string;
  uiSchema: Record<string, unknown>;
  provides: { actions?: string[]; tools?: Array<{ name: string }>; channel?: string };
  permissions: Record<string, unknown>;
  requiredCapabilities: string[];
  configSchema: unknown;
  installations: PluginInstallation[];
  instances: PluginInstance[];
}

const BINDING_REASON_LABEL: Record<string, string> = {
  denied_by_owner: '已被所有者设为禁止使用',
  pending_confirmation: '旧空绑定待所有者确认',
  no_default_route: '没有可用的系统默认路由（需 is_default=true 且启用）',
  fixed_route_missing: '尚未选择指定路由',
  fixed_route_unavailable: '指定路由或连接已停用/不可用',
};
const PRICING_LABEL: Record<string, string> = {
  free: '免费/零价',
  priced: '已定价',
  unknown: '价格未知',
};
const CATEGORY_LABEL: Record<string, string> = {
  communication: '沟通渠道',
  model: '模型能力',
  experience: '体验与输出',
  testing: '开发与测试',
};
const CATEGORY_TONE: Record<string, 'blue' | 'violet' | 'green' | 'amber' | 'gray'> = {
  communication: 'blue',
  model: 'violet',
  experience: 'green',
  testing: 'amber',
};
const KIND_LABEL: Record<string, string> = {
  input_channel: '输入渠道',
  tool: '工具',
  model: '模型能力',
  output: '输出能力',
};

function isApprovedInstallation(ins: PluginInstallation): boolean {
  if (ins.trustLevel === 'first_party' || ins.approved) return true;
  const approvedCaps = Array.isArray(ins.approvedPermissions?.capabilities)
    ? (ins.approvedPermissions.capabilities as string[])
    : [];
  const requiredCaps = (ins.manifest.requires?.capabilities ?? []).map((c) => c.key);
  return requiredCaps.every((c) => approvedCaps.includes(c));
}

function productStatus(p: ProductView): { label: string; tone: 'gray' | 'amber' | 'green' | 'red' } {
  if (p.installations.length === 0) return { label: '未安装', tone: 'gray' };
  if (!p.installations.some(isApprovedInstallation)) return { label: '待批准权限', tone: 'amber' };
  if (p.instances.length === 0) return { label: '未配置', tone: 'gray' };
  const enabled = p.instances.filter((i) => i.enabled);
  if (enabled.length === 0) return { label: '已停用', tone: 'gray' };
  if (enabled.some((i) => i.health?.status === 'error' || i.health?.status === 'degraded')) {
    return { label: '需检查', tone: 'amber' };
  }
  if (enabled.some((i) => i.running)) return { label: '运行中', tone: 'green' };
  return { label: '已启用', tone: 'green' };
}

function statusError(inst: PluginInstance): string {
  if (inst.health?.status === 'error' || inst.health?.status === 'degraded') return inst.health.error || '运行状态需检查';
  return '';
}

function sourceLabel(p: ProductView): string {
  if (p.installations.some((i) => i.source === 'upload')) return '本地 ZIP / 第三方';
  if (p.installations.some((i) => i.trustLevel === 'first_party') || p.source === 'builtin') return '第一方内置';
  return '外部安装';
}

function buildProducts(data: PluginListPayload): ProductView[] {
  const map = new Map<string, ProductView>();
  for (const item of data.catalog ?? []) {
    map.set(item.pluginId, {
      pluginId: item.pluginId,
      name: item.name,
      description: item.description ?? '',
      version: item.version,
      kind: item.kind,
      author: item.author ?? 'Pilgrim 第一方',
      source: item.source ?? 'builtin',
      uiSchema: item.uiSchema ?? {},
      provides: (item.provides ?? {}) as ProductView['provides'],
      permissions: (item.permissions ?? {}) as Record<string, unknown>,
      requiredCapabilities: item.requiredCapabilities ?? [],
      configSchema: item.configSchema ?? null,
      installations: [],
      instances: [],
    });
  }
  // 兼容后端未返回 catalog 或存在第三方上传安装的情况：从安装记录聚合同一 pluginId。
  for (const ins of data.installations) {
    if (!map.has(ins.pluginId)) {
      const ui = ins.manifest.uiSchema ?? {};
      map.set(ins.pluginId, {
        pluginId: ins.pluginId,
        name: ins.manifest.name,
        description: ins.manifest.description ?? '',
        version: ins.version,
        kind: ins.manifest.kind,
        author: ins.author ?? ins.manifest.author ?? '未提供',
        source: ins.source,
        uiSchema: ui,
        provides: ins.manifest.provides ?? {},
        permissions: (ins.manifest.permissions ?? {}) as Record<string, unknown>,
        requiredCapabilities: (ins.manifest.requires?.capabilities ?? []).map((c) => c.key),
        configSchema: ins.manifest.configSchema ?? null,
        installations: [],
        instances: [],
      });
    }
    const product = map.get(ins.pluginId)!;
    if (!product.installations.some((i) => i.id === ins.id)) product.installations.push(ins);
    if (!product.requiredCapabilities.length) {
      product.requiredCapabilities = (ins.manifest.requires?.capabilities ?? []).map((c) => c.key);
    }
    if (!product.configSchema && ins.manifest.configSchema) product.configSchema = ins.manifest.configSchema;
    if (!product.provides?.channel && ins.manifest.provides) product.provides = ins.manifest.provides;
  }
  for (const product of map.values()) {
    const installIds = new Set(product.installations.map((i) => i.id));
    product.instances = data.instances.filter((inst) => installIds.has(inst.installationId));
    const latest = product.installations[0];
    if (latest) {
      product.name = latest.manifest.name;
      product.description = latest.manifest.description ?? product.description;
      product.version = latest.version;
      product.kind = latest.manifest.kind;
      product.author = latest.author ?? latest.manifest.author ?? product.author;
      product.uiSchema = { ...(latest.manifest.uiSchema ?? {}), ...product.uiSchema };
      product.provides = latest.manifest.provides ?? product.provides;
      product.permissions = (latest.manifest.permissions ?? product.permissions) as Record<string, unknown>;
      product.configSchema = latest.manifest.configSchema ?? product.configSchema;
      if (product.uiSchema && Object.keys(product.uiSchema).length === 0) {
        product.uiSchema = latest.manifest.uiSchema ?? {};
      }
    }
  }
  return [...map.values()].sort((a, b) => {
    const ao = Number(a.uiSchema.order ?? 100);
    const bo = Number(b.uiSchema.order ?? 100);
    if (ao !== bo) return ao - bo;
    return a.name.localeCompare(b.name, 'zh-CN');
  });
}

function categoryOf(p: ProductView): string {
  return String(p.uiSchema.category ?? 'other');
}

function isTestingCategory(p: ProductView): boolean {
  return categoryOf(p) === 'testing' || p.uiSchema.displayGroup === 'developer';
}

function InstanceConfigEditor({ instance, schema, onSaved }: { instance: PluginInstance; schema: unknown; onSaved: () => Promise<unknown> }) {
  const hasFields = Object.keys(schemaProperties(schema)).length > 0;
  const [config, setConfig] = useState(() => ({ ...initialConfigFromSchema(schema), ...instance.config }));
  const [raw, setRaw] = useState(() => JSON.stringify(instance.config ?? {}, null, 2));
  const [version, setVersion] = useState(instance.version);
  const [savedConfig, setSavedConfig] = useState(JSON.stringify(instance.config ?? {}));
  useEffect(() => { if (JSON.stringify(instance.config ?? {}) === savedConfig) setVersion(instance.version); }, [instance.version, instance.config, savedConfig]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const save = async () => {
    setError(null); setNotice(''); setBusy(true);
    try {
      const value = hasFields ? config : JSON.parse(raw);
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('配置必须是 JSON 对象');
      const issues = validateConfigAgainstSchema(schema, value);
      if (issues.length) throw new Error(issues.join('；'));
      const saved = await api.put<PluginInstance>(`/plugins/instances/${instance.id}`, { expectedVersion: version, config: value });
      setVersion(saved.version);
      setSavedConfig(JSON.stringify(saved.config ?? value));
      setNotice(instance.enabled ? '配置已保存。运行中的插件需重启后应用新配置。' : '配置已保存，下次启用时生效。');
      await onSaved();
    } catch (e) { setError(e instanceof Error ? e.message : '保存失败'); }
    finally { setBusy(false); }
  };
  return <div className="space-y-3" data-testid="plugin-instance-config">
    {hasFields ? <PluginSchemaForm schema={schema} value={config} onChange={setConfig} disabled={busy} /> : <details><summary className="cursor-pointer py-3 text-sm">高级 JSON 配置（禁止写入密钥）</summary><Textarea aria-label="实例配置 JSON" value={raw} onChange={(e) => setRaw(e.target.value)} disabled={busy} className="font-mono" /></details>}
    <ErrorText error={error ? new Error(error) : null} />
    {version !== instance.version && <div className="text-sm text-amber-700">配置已被其他操作修改。<Button variant="secondary" onClick={() => { setConfig({ ...initialConfigFromSchema(schema), ...instance.config }); setRaw(JSON.stringify(instance.config ?? {}, null, 2)); setVersion(instance.version); setSavedConfig(JSON.stringify(instance.config ?? {})); setError(null); }}>重新加载已保存配置</Button></div>}
    {notice && <p role="status" className="text-sm text-emerald-700">{notice}</p>}
    <div className="flex flex-wrap items-center gap-2">
      <Button loading={busy} onClick={() => void save()}>保存配置</Button>
      {instance.enabled && <Button variant="secondary" loading={busy} onClick={async () => {
        if (!window.confirm('确认重启该插件以加载已保存配置？连接将短暂中断。')) return;
        setBusy(true); setError(null); setNotice('');
        try { await api.post(`/plugins/instances/${instance.id}/restart`, {}); setNotice('重启请求已完成，请检查连接状态。'); await onSaved(); }
        catch (e) { setError(e instanceof Error ? e.message : '重启失败'); } finally { setBusy(false); }
      }}>重启插件</Button>}
    </div>
  </div>;
}

/** 安装向导：选择→确认权限→填写配置/默认实例键→预检→确认启用；失败保留步骤与输入可重试。 */
function PluginInstallWizard({
  product,
  allInstanceKeys,
  onClose,
  onDone,
}: {
  product: ProductView;
  allInstanceKeys: string[];
  onClose: () => void;
  onDone: (message: string) => Promise<void> | void;
}) {
  const existingInstance = product.instances[0] ?? null;
  const initialInstallation =
    product.installations.find((i) => i.id === existingInstance?.installationId) ??
    product.installations.find(isApprovedInstallation) ??
    product.installations[0] ??
    null;
  const [installationId, setInstallationId] = useState(initialInstallation?.id ?? '');
  const [approvedLocal, setApprovedLocal] = useState<Record<string, boolean>>({});
  const [step, setStep] = useState(1);
  const [displayName, setDisplayName] = useState(existingInstance?.displayName ?? product.name);
  const defaultKey = useMemo(() => {
    if (existingInstance) return existingInstance.instanceKey;
    const base = `${product.pluginId.replace(/[^a-z0-9_-]/g, '-').toLowerCase()}-main`;
    let candidate = base;
    let index = 2;
    while (allInstanceKeys.includes(candidate)) {
      candidate = `${base}-${index}`;
      index += 1;
    }
    return candidate;
  }, [existingInstance, product.pluginId, allInstanceKeys]);
  const [instanceKey, setInstanceKey] = useState(defaultKey);
  const selectedIns = product.installations.find((i) => i.id === installationId) ?? null;
  const selectedSchema = presentationSchema(selectedIns?.manifest.configSchema ?? product.configSchema, product.pluginId);
  const hasSchemaFields = Object.keys(schemaProperties(selectedSchema)).length > 0;
  const [config, setConfig] = useState<Record<string, unknown>>(() =>
    existingInstance?.config
      ? { ...initialConfigFromSchema(selectedSchema), ...existingInstance.config }
      : initialConfigFromSchema(selectedSchema),
  );
  const [configText, setConfigText] = useState(() =>
    JSON.stringify(existingInstance?.config ?? initialConfigFromSchema(selectedSchema), null, 2),
  );
  const [requestId] = useState(() => `wizard-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
  const [instanceId, setInstanceId] = useState(existingInstance?.id ?? '');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preflight, setPreflight] = useState<PreflightPayload | null>(null);
  const [preflightError, setPreflightError] = useState<string | null>(null);
  const [enableError, setEnableError] = useState<string | null>(null);
  const [freshInstance, setFreshInstance] = useState<PluginInstance | null>(existingInstance);
  const [doneMessage, setDoneMessage] = useState<string | null>(null);

  const approved = selectedIns ? isApprovedInstallation(selectedIns) || !!approvedLocal[selectedIns.id] : false;

  useEffect(() => {
    if (step !== 4 || !instanceId) return;
    let cancelled = false;
    setPreflight(null);
    setPreflightError(null);
    void (async () => {
      setBusy('preflight');
      try {
        const res = await api.get<PreflightPayload>(`/plugins/instances/${instanceId}/preflight`);
        if (!cancelled) setPreflight(res);
      } catch (e) {
        if (!cancelled) setPreflightError(e instanceof Error ? e.message : '启用预检失败');
      } finally {
        if (!cancelled) setBusy(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [step, instanceId]);

  const approve = async () => {
    if (!selectedIns) return;
    setBusy('approve');
    setError(null);
    try {
      await api.post(`/plugins/installations/${selectedIns.id}/approve`, {});
      setApprovedLocal((cur) => ({ ...cur, [selectedIns.id]: true }));
    } catch (e) {
      setError(e instanceof Error ? e.message : '批准权限失败');
    } finally {
      setBusy(null);
    }
  };

  const buildConfig = (): Record<string, unknown> | null => {
    if (hasSchemaFields) {
      const errs = validateConfigAgainstSchema(selectedSchema, config);
      if (errs.length) {
        setError(errs.join('；'));
        return null;
      }
      return config;
    }
    try {
      const parsed = JSON.parse(configText || '{}') as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('配置必须为 JSON 对象');
      return parsed;
    } catch (e) {
      setError(e instanceof Error ? e.message : '配置 JSON 不合法');
      return null;
    }
  };

  const saveOrCreateInstance = async () => {
    if (!selectedIns) return;
    setError(null);
    const parsedConfig = buildConfig();
    if (!parsedConfig) return;
    if (!displayName.trim()) {
      setError('请填写实例显示名称');
      return;
    }
    if (!existingInstance && !/^[a-z0-9][a-z0-9_-]*$/.test(instanceKey.trim())) {
      setError('实例唯一键需以小写字母或数字开头，只能包含小写字母、数字、下划线或连字符');
      return;
    }
    setBusy('instance');
    try {
      if (existingInstance) {
        const updated = await api.put<PluginInstance>(`/plugins/instances/${existingInstance.id}`, {
          expectedVersion: freshInstance?.version ?? existingInstance.version,
          displayName: displayName.trim(),
          config: parsedConfig,
        });
        setFreshInstance(updated);
        setInstanceId(existingInstance.id);
      } else {
        const created = await api.post<{ id: string; replayed?: boolean }>('/plugins/instances', {
          installationId: selectedIns.id,
          instanceKey: instanceKey.trim(),
          displayName: displayName.trim(),
          config: parsedConfig,
          clientRequestId: requestId,
        });
        setInstanceId(created.id);
      }
      setStep(4);
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存实例失败');
    } finally {
      setBusy(null);
    }
  };

  const loadFresh = async (): Promise<PluginInstance | null> => {
    if (!instanceId) return null;
    const list = await api.get<PluginListPayload>('/plugins');
    return list.instances.find((i) => i.id === instanceId) ?? null;
  };

  const confirmEnable = async () => {
    setError(null);
    setEnableError(null);
    setBusy('enable');
    try {
      const current = await loadFresh();
      if (!current) throw new Error('未能读取新建实例，请返回实例列表检查');
      setFreshInstance(current);
      if (current.enabled) {
        await onDone('实例已启用。');
        setDoneMessage('实例已启用。');
        return;
      }
      const pre = await api.get<PreflightPayload>(`/plugins/instances/${current.id}/preflight`);
      setPreflight(pre);
      if (!pre.canEnable) {
        const msg = `启用预检未通过：${pre.reasons.map((r) => `${r.message}（建议：${r.suggestion}）`).join('；')}`;
        setEnableError(msg);
        return;
      }
      await api.put(`/plugins/instances/${current.id}`, {
        expectedVersion: current.version,
        enabled: true,
      });
      await onDone('实例已启用。');
      setDoneMessage('实例已启用。');
    } catch (e) {
      setEnableError(e instanceof Error ? e.message : '启用实例失败');
    } finally {
      setBusy(null);
    }
  };

  const stepLabels = ['选择版本', '确认权限', '配置与实例', '启用预检', '确认启用'];

  return (
    <Modal open size="xl" title={`安装向导 · ${product.name}`} onClose={onClose}>
      <ol className="flex flex-wrap items-center gap-2 text-xs text-slate-600" aria-label="插件安装向导步骤">
        {stepLabels.map((label, idx) => {
          const n = idx + 1;
          return (
            <li key={label} className="flex items-center gap-1.5">
              <span
                className={`flex h-5 w-5 items-center justify-center rounded-full text-[11px] font-semibold ${
                  step === n ? 'bg-brand-600 text-white' : step > n ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-100 text-slate-600'
                }`}
              >
                {n}
              </span>
              <span className={step === n ? 'font-semibold text-slate-900' : undefined}>{label}</span>
              {idx < stepLabels.length - 1 && <span aria-hidden className="text-slate-300">→</span>}
            </li>
          );
        })}
      </ol>
      <ErrorText error={error || preflightError || enableError} />

      {doneMessage ? (
        <div className="space-y-4 py-2">
          <InfoBanner tone="green">{doneMessage}</InfoBanner>
          <div className="flex justify-end">
            <Button onClick={onClose}>完成</Button>
          </div>
        </div>
      ) : (
        <>
          {step === 1 && (
            <div className="space-y-3">
              <p className="text-sm leading-6 text-slate-600">
                先选择要使用的已安装版本。若该插件已有实例，向导会复用现有实例，不会重复创建；多版本升级/回退仍在下方高级维护区操作。
              </p>
              <Field label="安装版本">
                <Select
                  value={installationId}
                  disabled={!!existingInstance}
                  onChange={(e) => {
                    setInstallationId(e.target.value);
                    const ins = product.installations.find((i) => i.id === e.target.value);
                    const schema = ins?.manifest.configSchema ?? product.configSchema;
                    setConfig(initialConfigFromSchema(schema));
                    setConfigText(JSON.stringify(initialConfigFromSchema(schema), null, 2));
                  }}
                >
                  <option value="">选择安装版本</option>
                  {product.installations.map((ins) => (
                    <option key={ins.id} value={ins.id}>
                      v{ins.version} · {ins.source} · {isApprovedInstallation(ins) ? '权限已批准' : '待批准权限'}
                    </option>
                  ))}
                </Select>
              </Field>
              {existingInstance && (
                <InfoBanner tone="blue">
                  已存在实例「{existingInstance.displayName}」（键 <span className="font-mono">{existingInstance.instanceKey}</span>
                  ），本次向导将复用它进行配置、预检与启用，不创建重复实例。
                </InfoBanner>
              )}
              <div className="flex justify-end gap-2">
                <Button variant="secondary" onClick={onClose}>取消</Button>
                <Button disabled={!installationId} onClick={() => setStep(2)}>下一步：确认权限</Button>
              </div>
            </div>
          )}

          {step === 2 && selectedIns && (
            <div className="space-y-3">
              <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-slate-900">{selectedIns.manifest.name}</span>
                  <span className="font-mono text-xs text-slate-600">{selectedIns.pluginId}@{selectedIns.version}</span>
                  {approved ? <Badge tone="green">权限已批准</Badge> : <Badge tone="amber">待批准权限</Badge>}
                </div>
                <div className="mt-2 text-xs leading-6 text-slate-600">
                  所需能力：{product.requiredCapabilities.length ? product.requiredCapabilities.join('、') : '无'} · 网络：禁止 ·
                  存储：{String(selectedIns.manifest.permissions?.storage ?? 'plugin')} · 最大并发：
                  {String(selectedIns.manifest.permissions?.maxConcurrentCalls ?? '—')}
                </div>
                {selectedIns.manifest.description && (
                  <p className="mt-1 text-xs leading-5 text-slate-600">{selectedIns.manifest.description}</p>
                )}
              </div>
              <InfoBanner tone="amber">
                批准权限不会自动启用实例，也不会绕过预检；拒绝或未批准时无法进入下一步。
              </InfoBanner>
              <div className="flex flex-wrap justify-between gap-2">
                <Button variant="secondary" onClick={() => setStep(1)}>上一步</Button>
                <div className="flex flex-wrap gap-2">
                  {!approved && (
                    <Button loading={busy === 'approve'} onClick={() => void approve()}>
                      批准 manifest 声明的权限
                    </Button>
                  )}
                  <Button disabled={!approved} onClick={() => setStep(3)}>下一步：填写配置</Button>
                </div>
              </div>
            </div>
          )}

          {step === 3 && selectedIns && (
            <div className="space-y-3">
              <details className="rounded-lg border border-slate-200 px-3"><summary className="cursor-pointer py-3 text-sm">高级：实例名称与标识</summary><div className="grid gap-3 pb-3 md:grid-cols-2">
                <Field label="实例显示名称" required>
                  <Input value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
                </Field>
                <Field label="实例唯一键" hint={existingInstance ? '已有实例复用唯一键，不重复创建。' : '默认键幂等生成，按需可修改'}>
                  <Input
                    aria-label="向导实例唯一键"
                    value={instanceKey}
                    disabled={!!existingInstance}
                    onChange={(e) => setInstanceKey(e.target.value)}
                  />
                </Field>
              </div></details>
              {hasSchemaFields ? (
                <PluginSchemaForm schema={selectedSchema} value={config} onChange={setConfig} />
              ) : (
                <Field label="实例配置 JSON（禁止密钥/令牌）">
                  <Textarea
                    aria-label="向导实例配置 JSON"
                    className="font-mono text-xs"
                    value={configText}
                    onChange={(e) => setConfigText(e.target.value)}
                  />
                </Field>
              )}
              <InfoBanner tone="gray">
                提交后实例保持停用；下一步自动运行启用预检，预检通过后仍需你在最后一步确认启用。
              </InfoBanner>
              <div className="flex justify-between gap-2">
                <Button variant="secondary" onClick={() => setStep(2)}>上一步</Button>
                <Button loading={busy === 'instance'} onClick={() => void saveOrCreateInstance()}>
                  {existingInstance ? '保存配置并预检' : '创建实例并预检'}
                </Button>
              </div>
            </div>
          )}

          {step === 4 && (
            <div className="space-y-3">
              {busy === 'preflight' && !preflight ? (
                <Spinner text="正在运行启用预检…" />
              ) : preflight ? (
                <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-sm" data-testid="wizard-preflight">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-slate-900">启用预检：</span>
                    <Badge tone={preflight.canEnable ? 'green' : 'amber'}>{preflight.canEnable ? '可启用' : '禁止启动'}</Badge>
                    <span className="text-slate-600">{preflight.note}</span>
                  </div>
                  {preflight.reasons.length > 0 && (
                    <ul className="mt-2 list-disc pl-5 text-xs leading-5 text-rose-700">
                      {preflight.reasons.map((r) => (
                        <li key={r.code}>{r.message} — 建议：{r.suggestion}</li>
                      ))}
                    </ul>
                  )}
                  {preflight.missingCapabilities.length > 0 && (
                    <div className="mt-1 text-xs text-rose-700">缺少审批的能力：{preflight.missingCapabilities.join('、')}</div>
                  )}
                  {preflight.warnings.length > 0 && (
                    <ul className="mt-2 list-disc pl-5 text-xs text-amber-700">
                      {preflight.warnings.map((w) => (
                        <li key={w.code}>{w.message}</li>
                      ))}
                    </ul>
                  )}
                </div>
              ) : (
                <InfoBanner tone="amber">尚未取得预检结果，可重试预检。</InfoBanner>
              )}
              <div className="flex flex-wrap justify-between gap-2">
                <Button variant="secondary" onClick={() => setStep(3)}>返回配置</Button>
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="secondary"
                    loading={busy === 'preflight'}
                    onClick={async () => {
                      if (!instanceId) return;
                      setBusy('preflight');
                      setPreflightError(null);
                      try {
                        const res = await api.get<PreflightPayload>(`/plugins/instances/${instanceId}/preflight`);
                        setPreflight(res);
                      } catch (e) {
                        setPreflightError(e instanceof Error ? e.message : '启用预检失败');
                      } finally {
                        setBusy(null);
                      }
                    }}
                  >
                    重新预检
                  </Button>
                  <Button disabled={!preflight?.canEnable} onClick={() => setStep(5)}>
                    下一步：确认启用
                  </Button>
                </div>
              </div>
            </div>
          )}

          {step === 5 && (
            <div className="space-y-3">
              <InfoBanner tone="amber">
                当前实例仍保持停用。确认启用后才会真正启动；预检失败或启动失败会保留在此步骤，可重试或返回。
              </InfoBanner>
              {freshInstance?.enabled && (
                <div className="text-sm text-slate-600">实例当前状态：已启用</div>
              )}
              <div className="flex flex-wrap justify-between gap-2">
                <Button variant="secondary" onClick={() => setStep(4)}>返回预检</Button>
                <div className="flex flex-wrap gap-2">
                  <Button variant="secondary" onClick={onClose}>暂不启用</Button>
                  <Button loading={busy === 'enable'} onClick={() => void confirmEnable()}>
                    确认启用
                  </Button>
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </Modal>
  );
}

export default function Plugins() {
  const qc = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [bindingDraft, setBindingDraft] = useState<
    Record<string, Record<string, { mode: string; routeId: string }>>
  >({});
  const [pendingZip, setPendingZip] = useState<File | null>(null);
  const [zipPreview, setZipPreview] = useState<ZipPreviewPayload | null>(null);
  const [highlightInstallationId, setHighlightInstallationId] = useState<string | null>(null);
  const [createForm, setCreateForm] = useState({
    installationId: '',
    displayName: '',
    instanceKey: '',
    configText: '{}',
  });
  const [createRequestId, setCreateRequestId] = useState(() => `ui-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
  const [preflightById, setPreflightById] = useState<Record<string, PreflightPayload>>({});
  const [enableErrorById, setEnableErrorById] = useState<Record<string, string>>({});
  const [trialById, setTrialById] = useState<Record<string, TrialPayload>>({});
  const [quotaDraft, setQuotaDraft] = useState<
    Record<string, { maxCallsPerDay: string; maxBackgroundPerHour: string; maxCostUsdPerDay: string }>
  >({});
  const [deletionById, setDeletionById] = useState<Record<string, DeletionPreviewPayload>>({});
  const [deleteDataOnRemove, setDeleteDataOnRemove] = useState<Record<string, boolean>>({});

  const [search, setSearch] = useState('');
  const [scopeFilter, setScopeFilter] = useState<'all' | 'installed' | 'available'>('installed');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [searchParams, setSearchParams] = useSearchParams();
  const listScrollRef = useRef(0);
  const wasDetailOpenRef = useRef(false);
  const detail = useMemo(() => {
    const pluginId = searchParams.get('plugin');
    if (!pluginId) return null;
    return { pluginId, tab: searchParams.get('tab') || 'overview' };
  }, [searchParams]);
  const setDetail = (next: { pluginId: string; tab: string } | null) => {
    setSearchParams((prev) => {
      const params = new URLSearchParams(prev);
      if (next) {
        if (!params.get('plugin')) listScrollRef.current = window.scrollY;
        params.set('plugin', next.pluginId);
        params.set('tab', next.tab);
      } else {
        params.delete('plugin');
        params.delete('tab');
      }
      return params;
    }, { replace: false });
  };
  useEffect(() => {
    const open = Boolean(detail);
    if (!open && wasDetailOpenRef.current) {
      requestAnimationFrame(() => window.scrollTo(0, listScrollRef.current));
    }
    wasDetailOpenRef.current = open;
  }, [detail]);
  const [developerMode] = useDeveloperMode();
  const [selectedInstanceByPlugin, setSelectedInstanceByPlugin] = useState<Record<string, string>>({});
  const [wizardProduct, setWizardProduct] = useState<ProductView | null>(null);
  const [maintenanceOpen, setMaintenanceOpen] = useState(false);

  const plugins = useQuery({
    queryKey: ['plugins'],
    queryFn: () => api.get<PluginListPayload>('/plugins'),
  });
  const routes = useQuery({
    queryKey: ['capability-routes'],
    queryFn: () => api.get<{ items: RouteRow[] }>('/capability-routes'),
  });

  useEffect(() => {
    if (!plugins.data) return;
    const next: Record<string, Record<string, { mode: string; routeId: string }>> = {};
    for (const inst of plugins.data.instances) {
      next[inst.id] = {};
      for (const b of plugins.data.bindings.filter((x) => x.pluginInstanceId === inst.id)) {
        next[inst.id]![b.capabilityKey] = { mode: b.mode, routeId: b.routeId ?? '' };
      }
    }
    setBindingDraft((cur) => ({ ...next, ...cur }));
  }, [plugins.data]);

  const refresh = () => Promise.all([qc.invalidateQueries({ queryKey: ['plugins'] }), qc.invalidateQueries({ queryKey: ['channel-overview'] })]);

  const run = async (key: string, fn: () => Promise<unknown>, okMessage?: string) => {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      await fn();
      if (okMessage) setNotice(okMessage);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败');
    } finally {
      setBusy(null);
    }
  };

  const uploadZip = async (file: File | null) => {
    if (!file) return;
    setPendingZip(file);
    setZipPreview(null);
    setBusy('preview');
    setError(null);
    setNotice(null);
    try {
      const form = new FormData();
      form.append('file', file, file.name);
      const preview = await uploadFormData<ZipPreviewPayload>('/plugins/preview', form);
      setZipPreview(preview);
      setNotice('预览完成：尚未安装。请确认包信息与所需能力后再安装。');
    } catch (err) {
      setError(err instanceof Error ? err.message : '插件预览失败');
    } finally {
      setBusy(null);
    }
  };

  const installPreviewedZip = async () => {
    if (!pendingZip) return;
    const form = new FormData();
    form.append('file', pendingZip, pendingZip.name);
    await run(
      'upload',
      async () => {
        const res = await uploadFormData<{ installation?: { id?: string } }>('/plugins/install', form);
        const installationId = res?.installation?.id;
        if (installationId) {
          setHighlightInstallationId(installationId);
          setMaintenanceOpen(true);
          setTimeout(() => document.getElementById(`installation-${installationId}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 80);
        }
        setZipPreview(null);
        setPendingZip(null);
      },
      '插件已安装，请在下方批准权限后再创建/启用实例。',
    );
  };

  const locateDuplicate = (installationId: string) => {
    setMaintenanceOpen(true);
    setHighlightInstallationId(installationId);
    setTimeout(() => document.getElementById(`installation-${installationId}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 60);
  };

  const submitCreateInstance = async () => {
    let config: Record<string, unknown>;
    try {
      config = JSON.parse(createForm.configText || '{}') as Record<string, unknown>;
      if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('配置必须为 JSON 对象');
    } catch (err) {
      setError(err instanceof Error ? err.message : '配置 JSON 不合法');
      return;
    }
    await run(
      'create-instance',
      async () => {
        const created = await api.post<{ id: string; replayed?: boolean }>('/plugins/instances', {
          installationId: createForm.installationId,
          instanceKey: createForm.instanceKey.trim(),
          displayName: createForm.displayName.trim(),
          config,
          clientRequestId: createRequestId,
        });
        setCreateForm({ installationId: '', displayName: '', instanceKey: '', configText: '{}' });
        setCreateRequestId(`ui-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
        setNotice(created.replayed ? '已定位到此前创建的同一实例（幂等，不重复创建）。' : '实例已创建并保持停用；请预检后启用。');
        setTimeout(() => document.getElementById(`instance-${created.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 50);
      },
    );
  };

  const checkPreflight = async (instanceId: string) => {
    await run(`preflight-${instanceId}`, async () => {
      const res = await api.get<PreflightPayload>(`/plugins/instances/${instanceId}/preflight`);
      setPreflightById((cur) => ({ ...cur, [instanceId]: res }));
    });
  };

  const toggleInstance = async (instanceId: string, enabled: boolean, version: number) => {
    if (enabled) {
      await run(`toggle-${instanceId}`, () => api.put(`/plugins/instances/${instanceId}`, { expectedVersion: version, enabled: false }));
      return;
    }
    setBusy(`toggle-${instanceId}`);
    setError(null);
    setNotice(null);
    setEnableErrorById((cur) => {
      const next = { ...cur };
      delete next[instanceId];
      return next;
    });
    try {
      const pre = await api.get<PreflightPayload>(`/plugins/instances/${instanceId}/preflight`);
      setPreflightById((cur) => ({ ...cur, [instanceId]: pre }));
      if (!pre.canEnable) {
        const message = `启用预检未通过：${pre.reasons.map((r) => `${r.message}（建议：${r.suggestion}）`).join('；')}`;
        setError(message);
        setEnableErrorById((cur) => ({ ...cur, [instanceId]: message }));
        await refresh();
        return;
      }
      await api.put(`/plugins/instances/${instanceId}`, { expectedVersion: version, enabled: true });
      setNotice('实例已启用。');
      await refresh();
    } catch (err) {
      const message = err instanceof Error ? err.message : '操作失败';
      setError(message);
      setEnableErrorById((cur) => ({ ...cur, [instanceId]: message }));
    } finally {
      setBusy(null);
    }
  };

  const saveQuota = async (instanceId: string) => {
    const cur = quotaDraft[instanceId] ?? { maxCallsPerDay: '', maxBackgroundPerHour: '', maxCostUsdPerDay: '' };
    const parseLimit = (raw: string): number | null => {
      const t = raw.trim();
      if (t === '') return null;
      const n = Number(t);
      if (!Number.isFinite(n) || n < 0) throw new Error('额度必须为非负数字或留空表示未设置');
      return n;
    };
    await run(`quota-${instanceId}`, () => {
      const payload = {
        maxCallsPerDay: parseLimit(cur.maxCallsPerDay),
        maxBackgroundPerHour: parseLimit(cur.maxBackgroundPerHour),
        maxCostUsdPerDay: parseLimit(cur.maxCostUsdPerDay),
      };
      return api.put(`/plugins/instances/${instanceId}/quotas`, payload);
    }, '实例额度已保存（0 表示额度为零，留空表示未设置）。');
  };

  const products = useMemo(() => (plugins.data ? buildProducts(plugins.data) : []), [plugins.data]);

  if (plugins.isLoading) return <Spinner text="加载插件…" />;
  if (plugins.isError) return <Empty text="插件加载失败，请刷新重试" />;
  const data = plugins.data!;
  const routeItems = routes.data?.items ?? [];
  const approvedInstallations = data.installations.filter(isApprovedInstallation);
  const query = search.trim().toLowerCase();
  const filteredProducts = products.filter((p) => {
    const isDev = isTestingCategory(p);
    if (categoryFilter === 'all') {
      if (isDev && !query) return false;
    } else if (categoryFilter !== categoryOf(p)) {
      return false;
    }
    if (scopeFilter === 'installed' && p.installations.length === 0) return false;
    if (scopeFilter === 'available' && p.installations.length > 0) return false;
    if (query) {
      const haystack = `${p.name} ${p.pluginId} ${p.description} ${p.author}`.toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });

  const detailProduct = detail ? products.find((p) => p.pluginId === detail.pluginId) ?? null : null;
  const detailTabsFor = (p: ProductView) => {
    const base: Array<{ key: string; label: string }> = [{ key: 'overview', label: '常规与连接' }];
    base.push({ key: 'behavior', label: '功能与行为' });
    if (p.requiredCapabilities.length > 0 || data.bindings.some((b) => p.instances.some((i) => i.id === b.pluginInstanceId))) {
      base.push({ key: 'model', label: '模型与能力' });
    }
    base.push({ key: 'permissions', label: '权限与隐私' });
    if (developerMode && (p.installations.length > 0 || p.instances.length > 0)) {
      base.push({ key: 'advanced', label: '开发者维护' });
    }
    return base;
  };

  const scrollToInstance = (instanceId: string) => {
    setDetail(null);
    setMaintenanceOpen(true);
    setTimeout(() => document.getElementById(`instance-${instanceId}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 50);
  };

  const installBuiltin = (pluginId: string) =>
    run(
      `seed-${pluginId}`,
      async () => {
        const res = await api.post<{ instance?: { id?: string } }>('/plugins/install', { source: 'builtin', pluginId });
        if (res?.instance?.id) setSelectedInstanceByPlugin((cur) => ({ ...cur, [pluginId]: res.instance!.id! }));
      },
      '已安装并准备默认实例（禁用中）',
    );

  const ensureDefaultFor = async (product: ProductView) => {
    const installation = product.installations.find(isApprovedInstallation) ?? product.installations[0];
    if (!installation) return;
    setBusy(`ensure-${product.pluginId}`); setError(null); setNotice(null);
    try {
      const res = await api.post<{ instance?: { id?: string }; created?: boolean }>(`/plugins/installations/${installation.id}/ensure-default`, {});
      if (res?.instance?.id) {
        setSelectedInstanceByPlugin((cur) => ({ ...cur, [product.pluginId]: res.instance!.id! }));
      }
      setNotice(res?.created === false ? '已复用当前唯一的默认实例。' : '已按需自动准备默认实例（禁用中）；多账号时会要求明确选择，不会串用其他账号。');
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '自动准备默认实例失败');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="设置 · 插件中心"
        title="插件中心"
        description="安装插件、连接账号并管理她可以使用的能力。"
        action={
          <>
            <label className="inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-lg bg-brand-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-brand-700">
              <Icon name="plus" className="h-4 w-4" />
              {busy === 'upload' ? '上传中…' : '导入本地 ZIP'}
              <input
                type="file"
                accept=".zip,application/zip"
                className="hidden"
                aria-label="上传第三方 ZIP 插件"
                onChange={(e) => void uploadZip(e.target.files?.[0] ?? null)}
              />
            </label>
            <Button variant="secondary" onClick={() => setWizardProduct(products.find((p) => p.installations.length > 0) ?? null)} disabled={!products.some((p) => p.installations.length > 0)}>
              安装向导
            </Button>
          </>
        }
      />

      {error && <ErrorText error={error} />}
      {notice && (
        <div role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-sm text-emerald-800">
          {notice}
        </div>
      )}

      <details className="rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-xs text-slate-600">
        <summary className="flex cursor-pointer flex-wrap items-center gap-2 text-sm text-slate-700">
          <span className="flex items-center gap-1.5 font-medium">
            <Icon name="shield" className="h-4 w-4 text-slate-500" /> 运行环境
          </span>
          {data.sandbox.thirdPartyRunnable ? (
            <Badge tone="green">第三方插件沙箱已配置</Badge>
          ) : (
            <Badge tone="amber">第三方插件运行环境未配置</Badge>
          )}
        </summary>
        <p className="mt-2 text-xs leading-5">
          {data.sandbox.thirdPartyRunnable
            ? '第三方插件会在隔离环境中运行；尚未验证的写入能力只会生成草稿或模拟回执。'
            : '当前环境尚未提供真实容器沙箱，第三方插件可以安装和审阅权限，但暂时不能启用运行。'}
          {data.sandbox.reason ? ` ${data.sandbox.reason}` : ''}
        </p>
      </details>
      {zipPreview && (
        <Card className="space-y-3">
          <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700" data-testid="plugin-zip-preview">
            <div className="font-medium text-slate-900">安装前预览（尚未安装）</div>
            <div className="mt-2 grid gap-1 md:grid-cols-2">
              <div>包名：{zipPreview.packageName}（{zipPreview.manifest.id}）</div>
              <div>版本：{zipPreview.version}</div>
              <div>作者：{zipPreview.author ?? '未提供'}</div>
              <div>来源：{zipPreview.source === 'uploaded' ? '本地上传 ZIP' : '本地来源'} · {zipPreview.trustLevel === 'third_party' ? '第三方插件' : '第一方插件'}</div>
              <details className="md:col-span-2">
                <summary className="cursor-pointer">校验：{zipPreview.validation.ok ? '通过' : '未通过'} · 查看校验摘要</summary>
                <div className="mt-1 break-words">校验摘要 {zipPreview.checksum}</div>
              </details>
              <div className="md:col-span-2">所需能力：{zipPreview.requiredCapabilities.length ? zipPreview.requiredCapabilities.join('、') : '无'}</div>
              <div className="md:col-span-2">
                沙箱：{zipPreview.sandbox.thirdPartyRunnable ? `已配置（${zipPreview.sandbox.mode}）` : '未配置（可安装审阅，禁止启动）'}
              </div>
            </div>
            {zipPreview.warnings.length > 0 && (
              <ul className="mt-2 list-disc pl-5 text-amber-800">
                {zipPreview.warnings.map((w) => <li key={w}>{w}</li>)}
              </ul>
            )}
            <div className="mt-2 flex flex-wrap items-center gap-2">
              {zipPreview.duplicate ? (
                <>
                  <Badge tone="amber">重复版本：已有安装 {zipPreview.duplicate.id}</Badge>
                  <Button variant="secondary" onClick={() => locateDuplicate(zipPreview.duplicate!.id)}>定位已有安装</Button>
                </>
              ) : (
                <Button loading={busy === 'upload'} onClick={() => void installPreviewedZip()}>确认安装此 ZIP</Button>
              )}
              <Button variant="secondary" onClick={() => { setZipPreview(null); setPendingZip(null); }}>取消预览</Button>
            </div>
          </div>
        </Card>
      )}

      {/* 插件产品目录 */}
      <section className="space-y-3" aria-label="插件目录">
        <SectionHeader
          icon="grid"
          title="插件目录"
          description="安装、连接账号并管理她可以使用的能力；测试设备单独标注，不混入普通推荐。"
        />
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[200px] flex-1">
            <Icon name="search" className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <Input
              aria-label="搜索插件"
              className="pl-9"
              placeholder="搜索插件…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <Select aria-label="按分类筛选插件" className="w-auto min-w-[140px]" value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)}>
            <option value="all">全部分类</option>
            <option value="communication">沟通渠道</option>
            <option value="model">模型能力</option>
            <option value="experience">体验与输出</option>
            <option value="testing">开发与测试</option>
          </Select>
          <Tabs
            ariaLabel="插件安装范围筛选"
            value={scopeFilter}
            onChange={(v) => setScopeFilter(v as typeof scopeFilter)}
            tabs={[
              { key: 'installed', label: '已安装' },
              { key: 'available', label: '插件库' },
            ]}
          />
        </div>

        {filteredProducts.length === 0 ? (
          <Card>
            <Empty text="没有匹配的插件；可切换分类或清空搜索。" />
          </Card>
        ) : (
          <div className="feature-grid">
            {filteredProducts.map((p) => {
              const status = productStatus(p);
              const cat = categoryOf(p);
              const primaryAction = () => {
                if (p.installations.length === 0) {
                  return (
                    <Button loading={busy === `seed-${p.pluginId}`} onClick={() => void installBuiltin(p.pluginId)}>
                      安装
                    </Button>
                  );
                }
                const approved = p.installations.some(isApprovedInstallation);
                return (
                  <Button
                    variant={approved ? 'primary' : 'secondary'}
                    onClick={() => setDetail({ pluginId: p.pluginId, tab: approved ? 'overview' : 'permissions' })}
                  >
                    {approved ? '打开' : '审阅并批准'}
                  </Button>
                );
              };
              return (
                <div key={p.pluginId} className="feature-card">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <h3 className="feature-card-title">{p.name}</h3>
                        <Badge tone={CATEGORY_TONE[cat] ?? 'gray'}>{CATEGORY_LABEL[cat] ?? '其他'}</Badge>
                        {isTestingCategory(p) && <Badge tone="amber">测试/模拟</Badge>}
                      </div>
                      {developerMode && <div className="mt-1 break-words text-[11px] text-slate-500">v{p.version} · {p.pluginId} · {sourceLabel(p)} · {p.author}</div>}
                    </div>
                    <Badge tone={status.tone}>{status.label}</Badge>
                  </div>
                  <p className="feature-card-desc flex-1">{p.description || '暂无描述'}</p>
                  <div className="mt-1 flex flex-wrap items-center gap-2">
                    {primaryAction()}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {developerMode ? (
      <details open={maintenanceOpen} onToggle={(e) => setMaintenanceOpen(e.currentTarget.open)} className="space-y-4"><summary className="cursor-pointer rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm font-semibold text-slate-700">开发者模式 · 诊断与维护</summary>
      {/* 安装与权限审批 */}
      <section className="space-y-3">
        <SectionHeader
          icon="shield"
          title="安装与权限审批"
          description="第三方插件必须先批准 manifest 声明的权限；审批不会自动创建或启用实例。"
        />
        {data.installations.length === 0 ? (
          <Card>
            <Empty text="还没有安装任何插件" />
          </Card>
        ) : (
          data.installations.map((ins) => {
            const approvedCaps = Array.isArray(ins.approvedPermissions?.capabilities)
              ? (ins.approvedPermissions.capabilities as string[])
              : [];
            const requiredCaps = (ins.manifest.requires?.capabilities ?? []).map((c) => c.key);
            const isApproved = isApprovedInstallation(ins);
            return (
              <div
                key={ins.id}
                id={`installation-${ins.id}`}
                data-installation-id={ins.id}
                className={`rounded-xl border bg-white p-4 ${highlightInstallationId === ins.id ? 'border-brand-400 ring-2 ring-brand-100' : 'border-slate-200'}`}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-slate-900">{ins.manifest.name}</span>
                  <span className="font-mono text-xs text-slate-600">{ins.pluginId}@{ins.version}</span>
                  <Badge tone={ins.trustLevel === 'first_party' ? 'blue' : 'amber'}>
                    {ins.trustLevel === 'first_party' ? '第一方' : '第三方'}
                  </Badge>
                  <Badge tone={ins.source === 'builtin' ? 'gray' : 'violet'}>{ins.source}</Badge>
                  {isApproved ? <Badge tone="green">权限已批准</Badge> : <Badge tone="amber">待批准权限</Badge>}
                </div>
                <div className="mt-2 text-xs text-slate-600">
                  类型：{ins.manifest.kind} · 作者：{ins.author ?? ins.manifest.author ?? '未提供'} · 所需能力：
                  {requiredCaps.length ? requiredCaps.join('、') : '无'}
                  {ins.manifest.provides?.actions?.length ? ` · 提供动作：${ins.manifest.provides.actions.join('、')}` : ''}
                </div>
                <div className="mt-2 text-xs text-slate-600">
                  权限范围：{Array.isArray(ins.manifest.permissions?.capabilities) && ins.manifest.permissions!.capabilities.length ? ins.manifest.permissions!.capabilities.join('、') : '无模型能力权限'} ·
                  网络：{ins.manifest.permissions?.network ? '声明允许（仍受沙箱限制）' : '禁止'} · 存储：插件私有目录 · 费用影响：由实例绑定路由与额度决定（未配置价格按未知处理，不计为免费）
                </div>
                {ins.manifest.description && <div className="mt-1 text-xs text-slate-500">{ins.manifest.description}</div>}
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  {!isApproved && (
                    <Button
                      loading={busy === `approve-${ins.id}`}
                      onClick={() =>
                        run(
                          `approve-${ins.id}`,
                          () => api.post(`/plugins/installations/${ins.id}/approve`, {}),
                          '权限已批准，实例仍保持停用；请创建实例并预检后再启用。',
                        )
                      }
                    >
                      批准 manifest 声明的权限
                    </Button>
                  )}
                  <Button
                    variant="secondary"
                    loading={busy === `uninstall-${ins.id}`}
                    onClick={() =>
                      run(`uninstall-${ins.id}`, () => api.del(`/plugins/installations/${ins.id}`), '安装版本已卸载。')
                    }
                  >
                    卸载此版本
                  </Button>
                </div>
              </div>
            );
          })
        )}
      </section>

      {/* 高级手动创建（保留兼容与 A3 E2E） */}
      <section className="rounded-2xl border border-slate-200 bg-white p-4" data-testid="plugin-create-instance">
        <SectionHeader
          icon="plus"
          title="高级：手动创建实例"
          description="通常请使用插件卡片上的安装向导；此处保留手动填写入口与幂等请求键。"
        />
        <p className="mt-1 text-xs text-slate-600">实例是某个已安装版本的一份独立运行配置。创建后默认停用，首次启用前必须通过预检；重复提交同一请求只创建一个实例。</p>
        {approvedInstallations.length === 0 ? (
          <div className="mt-3 text-xs text-amber-700">请先安装并批准至少一个插件版本，再创建实例。</div>
        ) : (
          <div className="mt-3 grid gap-3 md:grid-cols-4">
            <label className="text-xs text-slate-600">
              已批准安装版本
              <select
                aria-label="创建实例的安装版本"
                className="mt-1 w-full min-h-[36px] rounded border border-slate-300 bg-white px-2 py-1 text-sm"
                value={createForm.installationId}
                onChange={(e) => setCreateForm((f) => ({ ...f, installationId: e.target.value }))}
              >
                <option value="">选择安装版本</option>
                {approvedInstallations.map((ins) => (
                  <option key={ins.id} value={ins.id}>
                    {ins.manifest.name} · {ins.pluginId}@{ins.version}（{ins.trustLevel === 'first_party' ? '第一方' : '第三方'}）
                  </option>
                ))}
              </select>
            </label>
            <label className="text-xs text-slate-600">
              显示名称
              <input
                aria-label="实例显示名称"
                className="mt-1 w-full min-h-[36px] rounded border border-slate-300 px-2 py-1 text-sm"
                value={createForm.displayName}
                onChange={(e) => setCreateForm((f) => ({ ...f, displayName: e.target.value }))}
                placeholder="例如 摄影整理助手"
              />
            </label>
            <label className="text-xs text-slate-600">
              唯一键
              <input
                aria-label="实例唯一键"
                className="mt-1 w-full min-h-[36px] rounded border border-slate-300 px-2 py-1 text-sm"
                value={createForm.instanceKey}
                onChange={(e) => setCreateForm((f) => ({ ...f, instanceKey: e.target.value }))}
                placeholder="例如 photo-helper"
              />
            </label>
            <label className="text-xs text-slate-600">
              配置（JSON 对象，禁止密钥/令牌）
              <input
                aria-label="实例配置 JSON"
                className="mt-1 w-full min-h-[36px] rounded border border-slate-300 px-2 py-1 font-mono text-xs"
                value={createForm.configText}
                onChange={(e) => setCreateForm((f) => ({ ...f, configText: e.target.value }))}
              />
            </label>
            <div className="md:col-span-4">
              <Button
                loading={busy === 'create-instance'}
                disabled={!createForm.installationId || !createForm.displayName.trim() || !createForm.instanceKey.trim()}
                onClick={() => void submitCreateInstance()}
              >
                创建实例
              </Button>
              <span className="ml-2 text-xs text-slate-500">校验：唯一键必填、配置必须为 JSON 对象；密钥字段会被服务端拒绝。</span>
            </div>
          </div>
        )}
      </section>

      {/* 插件实例与维护 */}
      <section className="space-y-3">
        <SectionHeader
          icon="sliders"
          title="实例与维护"
          description="功能行为、能力路由三态绑定、额度用量与版本维护统一在此操作；每张卡片保留完整预检与删除依赖检查。"
        />
        {data.instances.length === 0 ? (
          <Card>
            <Empty text="还没有插件实例，请先安装或通过安装向导创建" />
          </Card>
        ) : (
          data.instances.map((inst) => {
            const ins = data.installations.find((i) => i.id === inst.installationId);
            const caps = (ins?.manifest.requires?.capabilities ?? []).map((c) => c.key);
            const health = inst.health?.status ?? 'unknown';
            const draft = bindingDraft[inst.id] ?? {};
            const preflight = preflightById[inst.id];
            const trial = trialById[inst.id];
            const deletion = deletionById[inst.id];
            const quotaCur = quotaDraft[inst.id] ?? {
              maxCallsPerDay: inst.quota?.maxCallsPerDay === null || inst.quota?.maxCallsPerDay === undefined ? '' : String(inst.quota.maxCallsPerDay),
              maxBackgroundPerHour:
                inst.quota?.maxBackgroundPerHour === null || inst.quota?.maxBackgroundPerHour === undefined
                  ? ''
                  : String(inst.quota.maxBackgroundPerHour),
              maxCostUsdPerDay:
                inst.quota?.maxCostUsdPerDay === null || inst.quota?.maxCostUsdPerDay === undefined
                  ? ''
                  : String(inst.quota.maxCostUsdPerDay),
            };
            const updateQuotaDraft = (patch: Partial<{ maxCallsPerDay: string; maxBackgroundPerHour: string; maxCostUsdPerDay: string }>) =>
              setQuotaDraft((cur) => ({ ...cur, [inst.id]: { ...quotaCur, ...patch } }));
            return (
              <div key={inst.id} id={`instance-${inst.id}`} data-instance-key={inst.instanceKey} className="rounded-xl border border-slate-200 bg-white p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-slate-900">{inst.displayName}</span>
                  <span className="font-mono text-xs text-slate-600">{inst.instanceKey} · v{inst.version}</span>
                  <Badge tone={inst.enabled ? 'green' : 'gray'}>{inst.enabled ? '已启用' : '已停用'}</Badge>
                  <Badge tone={health === 'ok' ? 'green' : health === 'error' ? 'red' : health === 'degraded' ? 'amber' : 'gray'}>
                    健康：{health}
                  </Badge>
                  {inst.running && <Badge tone="blue">进程运行中</Badge>}
                </div>
                {inst.health?.error && <div className="mt-2 text-xs text-rose-700">{inst.health.error}</div>}
                <div className="mt-1 text-xs text-slate-600">
                  当前安装：{ins ? `${ins.manifest.name} · ${ins.pluginId}@${ins.version}` : inst.installationId} · 作者：{ins?.author ?? ins?.manifest.author ?? '未提供'}
                </div>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <Button
                    variant={inst.enabled ? 'secondary' : 'primary'}
                    loading={busy === `toggle-${inst.id}`}
                    onClick={() => void toggleInstance(inst.id, inst.enabled, inst.version)}
                  >
                    {inst.enabled ? '停用' : '启用'}
                  </Button>
                  <Button
                    variant="secondary"
                    loading={busy === `preflight-${inst.id}`}
                    onClick={() => void checkPreflight(inst.id)}
                  >
                    启用预检
                  </Button>
                  <Button
                    variant="secondary"
                    loading={busy === `health-${inst.id}`}
                    onClick={() => run(`health-${inst.id}`, () => api.post(`/plugins/instances/${inst.id}/health`, {}), '健康检查完成')}
                  >
                    检查健康
                  </Button>
                  <Button
                    variant="secondary"
                    loading={busy === `restart-${inst.id}`}
                    onClick={() => run(`restart-${inst.id}`, () => api.post(`/plugins/instances/${inst.id}/restart`, {}), '重启完成')}
                  >
                    重启
                  </Button>
                  <Button
                    variant="secondary"
                    loading={busy === `trial-${inst.id}`}
                    onClick={() =>
                      run(`trial-${inst.id}`, async () => {
                        const res = await api.post<TrialPayload>(`/plugins/instances/${inst.id}/trial-run`, {});
                        setTrialById((cur) => ({ ...cur, [inst.id]: res }));
                      }, '样例运行完成（仅健康握手，不等同业务能力验证）')
                    }
                  >
                    样例运行
                  </Button>
                  <label className="inline-flex cursor-pointer items-center rounded-lg border border-slate-300 px-3 py-1.5 text-sm hover:bg-slate-50">
                    <input
                      type="file"
                      accept=".zip,application/zip"
                      className="hidden"
                      aria-label={`更新实例 ${inst.instanceKey} 的 ZIP`}
                      onChange={(e) => {
                        const f = e.target.files?.[0] ?? null;
                        if (!f) return;
                        const form = new FormData();
                        form.append('file', f, f.name);
                        void run(`upgrade-${inst.id}`, () => uploadFormData(`/plugins/instances/${inst.id}/upgrade`, form), '已切换版本并保持停用；请重新预检后启用。');
                      }}
                    />
                    {busy === `upgrade-${inst.id}` ? '更新中…' : '更新版本（ZIP）'}
                  </label>
                  <Button
                    variant="secondary"
                    loading={busy === `rollback-${inst.id}`}
                    onClick={() =>
                      run(`rollback-${inst.id}`, () => api.post(`/plugins/instances/${inst.id}/rollback`, {}), '已回退到上一个版本并保持停用。')
                    }
                  >
                    回退版本
                  </Button>
                  <Button
                    variant="secondary"
                    onClick={() =>
                      void (async () => {
                        try {
                          const res = await api.get<DeletionPreviewPayload>(`/plugins/instances/${inst.id}/deletion-preview`);
                          setDeletionById((cur) => ({ ...cur, [inst.id]: res }));
                        } catch (err) {
                          setError(err instanceof Error ? err.message : '读取删除依赖失败');
                        }
                      })()
                    }
                  >
                    删除实例…
                  </Button>
                </div>

                {preflight && (
                  <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs" data-testid={`preflight-${inst.instanceKey}`}>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-slate-700">启用预检：</span>
                      <Badge tone={preflight.canEnable ? 'green' : 'amber'}>{preflight.canEnable ? '可启用' : '禁止启动'}</Badge>
                      <span className="text-slate-600">{preflight.note}</span>
                    </div>
                    {preflight.reasons.length > 0 && (
                      <ul className="mt-2 list-disc pl-5 text-rose-700">
                        {preflight.reasons.map((r) => (
                          <li key={r.code}>{r.message} — 建议：{r.suggestion}</li>
                        ))}
                      </ul>
                    )}
                    {preflight.missingCapabilities.length > 0 && (
                      <div className="mt-1 text-rose-700">缺少审批的能力：{preflight.missingCapabilities.join('、')}</div>
                    )}
                    {preflight.warnings.length > 0 && (
                      <ul className="mt-2 list-disc pl-5 text-amber-700">
                        {preflight.warnings.map((w) => (
                          <li key={w.code}>{w.message}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

                {enableErrorById[inst.id] && (
                  <div className="mt-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700" data-testid={`enable-error-${inst.instanceKey}`}>
                    {enableErrorById[inst.id]}
                  </div>
                )}

                {trial && (
                  <div className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-800" data-testid={`trial-${inst.instanceKey}`}>
                    <div className="font-medium">样例运行结果（无真实副作用）</div>
                    <div className="mt-1">状态：{trial.health.status} · 结果：{JSON.stringify(trial.result)}</div>
                    <div>最近错误：{trial.lastError ?? '无'} · 今日调用：{String(trial.usage?.callsToday ?? 0)} · 今日费用：{String(trial.usage?.costTodayUsd ?? 0)} USD</div>
                    <div className="mt-1 text-emerald-700">{trial.note}</div>
                  </div>
                )}

                <div className="mt-3 rounded-lg bg-slate-50 p-3 text-xs text-slate-700">
                  <div className="font-medium">实例额度与用量（高级维护）</div>
                  <div className="mt-1">
                    今日调用：{inst.usage?.callsToday ?? 0} · 近一小时后台调用：{inst.usage?.backgroundLastHour ?? 0} · 今日费用：{inst.usage?.costTodayUsd ?? 0} USD
                    {(inst.usage?.unknownCostCallsToday ?? 0) > 0 ? `（未知费用调用 ${inst.usage!.unknownCostCallsToday} 次，不计为免费）` : ''}
                    {' '}· 最近错误：{inst.usage?.lastErrorCode ?? '无'}
                  </div>
                  <div className="mt-2 grid gap-2 md:grid-cols-4">
                    <label className="text-slate-600">
                      每日最大调用次数（0=零额度，空=未设置）
                      <input
                        aria-label={`${inst.instanceKey} 每日最大调用次数`}
                        type="number"
                        min={0}
                        className="mt-1 w-full min-h-[36px] rounded border border-slate-300 bg-white px-2 py-1"
                        placeholder="未设置"
                        value={quotaCur.maxCallsPerDay}
                        onChange={(e) => updateQuotaDraft({ maxCallsPerDay: e.target.value })}
                      />
                    </label>
                    <label className="text-slate-600">
                      每小时最大后台调用（空=未设置）
                      <input
                        aria-label={`${inst.instanceKey} 每小时最大后台调用`}
                        type="number"
                        min={0}
                        className="mt-1 w-full min-h-[36px] rounded border border-slate-300 bg-white px-2 py-1"
                        placeholder="未设置"
                        value={quotaCur.maxBackgroundPerHour}
                        onChange={(e) => updateQuotaDraft({ maxBackgroundPerHour: e.target.value })}
                      />
                    </label>
                    <label className="text-slate-600">
                      每日最大费用 USD（空=未设置）
                      <input
                        aria-label={`${inst.instanceKey} 每日最大费用 USD`}
                        type="number"
                        min={0}
                        step="0.000001"
                        className="mt-1 w-full min-h-[36px] rounded border border-slate-300 bg-white px-2 py-1"
                        placeholder="未设置"
                        value={quotaCur.maxCostUsdPerDay}
                        onChange={(e) => updateQuotaDraft({ maxCostUsdPerDay: e.target.value })}
                      />
                    </label>
                    <div className="flex items-end">
                      <Button variant="secondary" loading={busy === `quota-${inst.id}`} onClick={() => void saveQuota(inst.id)}>
                        保存额度
                      </Button>
                    </div>
                  </div>
                </div>

                {deletion && (
                  <div className="mt-3 rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800" data-testid={`deletion-${inst.instanceKey}`}>
                    <div className="font-medium">删除依赖检查</div>
                    <div className="mt-1">
                      路由绑定 {String(deletion.dependencies.bindings ?? 0)} · 调用流水 {String(deletion.dependencies.callLogs ?? 0)} ·
                      用量记录 {String(deletion.dependencies.usageRecords ?? 0)} · 活跃进程：{deletion.dependencies.activeProcess ? '是' : '否'}
                    </div>
                    <ul className="mt-2 list-disc pl-5">
                      {deletion.dataOptions.map((o) => (
                        <li key={o.key}>{o.label}：{o.detail}</li>
                      ))}
                    </ul>
                    <label className="mt-2 inline-flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={!!deleteDataOnRemove[inst.id]}
                        onChange={(e) => setDeleteDataOnRemove((cur) => ({ ...cur, [inst.id]: e.target.checked }))}
                      />
                      同时删除实例私有数据目录
                    </label>
                    <div className="mt-2 flex flex-wrap gap-2">
                      <Button
                        variant="secondary"
                        loading={busy === `delete-${inst.id}`}
                        onClick={() =>
                          run(
                            `delete-${inst.id}`,
                            async () => {
                              await api.del(`/plugins/instances/${inst.id}?deleteData=${deleteDataOnRemove[inst.id] ? 'true' : 'false'}`);
                              setDeletionById((cur) => {
                                const next = { ...cur };
                                delete next[inst.id];
                                return next;
                              });
                            },
                            '实例已删除；审计与已结算用量保留。',
                          )
                        }
                      >
                        确认删除实例
                      </Button>
                      <Button
                        variant="secondary"
                        onClick={() =>
                          setDeletionById((cur) => {
                            const next = { ...cur };
                            delete next[inst.id];
                            return next;
                          })
                        }
                      >
                        取消
                      </Button>
                    </div>
                  </div>
                )}
                {caps.length > 0 && (
                  <div className="mt-3 space-y-3 rounded-lg bg-slate-50 p-3">
                    <div className="text-xs font-medium text-slate-600">
                      能力路由绑定（三态：禁止使用 / 使用系统默认 / 指定路由；禁止使用在失败、重启或旧客户端重试时都不会回退默认）
                    </div>
                    {caps.map((cap) => {
                      const opts = routeItems.filter((r) => r.capabilityKey === cap && r.enabled);
                      const current = draft[cap] ?? { mode: 'pending_confirmation', routeId: '' };
                      const saved = data.bindings.find(
                        (b) => b.pluginInstanceId === inst.id && b.capabilityKey === cap,
                      );
                      const savedMatchesDraft =
                        saved &&
                        saved.mode === current.mode &&
                        (current.mode !== 'fixed' || saved.routeId === current.routeId);
                      const updateDraft = (patch: Partial<{ mode: string; routeId: string }>) =>
                        setBindingDraft((cur) => ({
                          ...cur,
                          [inst.id]: { ...(cur[inst.id] ?? {}), [cap]: { ...current, ...patch } },
                        }));
                      return (
                        <div key={cap} className="space-y-1 rounded-lg border border-slate-200 bg-white p-2 text-xs">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="w-40 font-mono text-slate-600">{cap}</span>
                            <select
                              aria-label={`${cap} 绑定模式`}
                              className="min-h-[36px] rounded border border-slate-300 bg-white px-2 py-1"
                              value={current.mode}
                              onChange={(e) => {
                                const mode = e.target.value;
                                updateDraft({
                                  mode,
                                  routeId: mode === 'fixed' ? current.routeId : '',
                                });
                              }}
                            >
                              {current.mode === 'pending_confirmation' && (
                                <option value="pending_confirmation" disabled>
                                  待确认（旧空绑定，请选择）
                                </option>
                              )}
                              <option value="deny">禁止使用</option>
                              <option value="default">使用系统默认</option>
                              <option value="fixed">指定路由</option>
                            </select>
                            {current.mode === 'fixed' && (
                              <select
                                aria-label={`${cap} 指定路由`}
                                className="min-h-[36px] rounded border border-slate-300 bg-white px-2 py-1"
                                value={current.routeId}
                                onChange={(e) => updateDraft({ routeId: e.target.value })}
                              >
                                <option value="">选择路由</option>
                                {opts.map((r) => (
                                  <option key={r.id} value={r.id}>
                                    {r.routeName}
                                    {r.isDefault ? '（默认）' : ''}
                                  </option>
                                ))}
                              </select>
                            )}
                          </div>
                          {current.mode === 'deny' && (
                            <div className="text-slate-600">禁止使用：直接拒绝，不查备用模型、不发请求、不产生费用。</div>
                          )}
                          {current.mode === 'default' && (
                            <div className="text-slate-600">
                              使用系统默认：仅解析 is_default=true 且启用的通用默认路由；无合规默认时停止，不会任取第一条启用路由。
                            </div>
                          )}
                          {current.mode === 'fixed' && (
                            <div className="text-slate-600">指定路由：只使用选中路由；路由停用、撤权或越预算时直接停止，不另选系统默认。</div>
                          )}
                          {savedMatchesDraft && saved?.available && saved.resolvedRoute ? (
                            <div className="text-emerald-700">
                              当前解析：{saved.resolvedRoute.routeName} · {saved.resolvedRoute.connectionKey} ·
                              模型 {saved.resolvedRoute.model ?? '未指定'} · 处理地点 {saved.resolvedRoute.processingLocation} ·
                              价格 {PRICING_LABEL[saved.resolvedRoute.pricingState] ?? saved.resolvedRoute.pricingState}
                              {saved.resolvedRoute.priceVersion ? `（${saved.resolvedRoute.priceVersion}）` : ''}
                            </div>
                          ) : savedMatchesDraft && saved?.reason ? (
                            <div className="text-amber-700">
                              当前不可用：{BINDING_REASON_LABEL[saved.reason] ?? saved.reason}
                            </div>
                          ) : current.mode !== 'pending_confirmation' ? (
                            <div className="text-slate-500">保存后生效，并显示实际解析的服务、模型、处理地点与价格状态。</div>
                          ) : (
                            <div className="text-amber-700">旧空绑定暂不允许调用；请明确选择禁止、默认或指定路由后保存。</div>
                          )}
                        </div>
                      );
                    })}
                    <Button
                      variant="secondary"
                      loading={busy === `bind-${inst.id}`}
                      onClick={() =>
                        run(
                          `bind-${inst.id}`,
                          () => {
                            const payload = caps.map((capabilityKey) => {
                              const cur = draft[capabilityKey] ?? { mode: 'pending_confirmation', routeId: '' };
                              if (!cur.mode || cur.mode === 'pending_confirmation') {
                                throw new Error(`请为 ${capabilityKey} 选择绑定模式`);
                              }
                              if (cur.mode === 'fixed' && !cur.routeId) {
                                throw new Error(`请为 ${capabilityKey} 选择指定路由`);
                              }
                              return {
                                capabilityKey,
                                mode: cur.mode,
                                routeId: cur.mode === 'fixed' ? cur.routeId : null,
                              };
                            });
                            return api.put(`/plugins/instances/${inst.id}/bindings`, { bindings: payload });
                          },
                          '能力路由绑定已保存',
                        )
                      }
                    >
                      保存绑定
                    </Button>
                    {routeItems.filter((r) => caps.includes(r.capabilityKey)).length === 0 && (
                      <div className="text-xs text-amber-700">对应能力尚未配置路由，请先到「模型与能力」创建路由。</div>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </section>

      </details>
      ) : (
        <InfoBanner tone="gray" className="mt-2">
          高级维护与诊断信息已隐藏。普通页面只保留账号连接、群聊授权与权限审阅；需要维护诊断时，请到 <a className="font-medium underline" href="/audit">高级系统管理</a> 开启“开发者模式”（仅影响界面显示，不改变权限）。
        </InfoBanner>
      )}
      {detail && detailProduct && (() => {
        const p = detailProduct;
        const tabs = detailTabsFor(p);
        const activeTab = tabs.some((t) => t.key === detail.tab) ? detail.tab : 'overview';
        const latestIns = p.installations[0] ?? null;
        const perms = (latestIns?.manifest.permissions ?? p.permissions ?? {}) as Record<string, unknown>;
        const category = categoryOf(p);
        const special = p.pluginId === 'qq-onebot' || p.pluginId === 'bilibili';
        const approvedIns = p.installations.find(isApprovedInstallation) ?? null;
        const selectedInstanceId = selectedInstanceByPlugin[p.pluginId] ?? '';
        const selectedInstance = p.instances.find((i) => i.id === selectedInstanceId) ?? (p.instances.length === 1 ? p.instances[0]! : null);
        return (
          <Modal
            open
            size="xl"
            title={`${p.name} · 设置`}
            onClose={() => setDetail(null)}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button type="button" onClick={() => setDetail(null)} className="text-xs font-medium text-brand-700 underline underline-offset-2">← 返回插件列表</button>
              <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
              <span>v{p.version}</span>
              <Badge tone={CATEGORY_TONE[category] ?? 'gray'}>{CATEGORY_LABEL[category] ?? '其他'}</Badge>
              <Badge tone={productStatus(p).tone}>{productStatus(p).label}</Badge>
              {p.uiSchema.recommended === false && <Badge tone="amber">非默认推荐</Badge>}
              {isTestingCategory(p) && <Badge tone="amber">测试/模拟，不代表真实设备</Badge>}
              </div>
            </div>
            {error && <ErrorText error={error} />}
            {notice && <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">{notice}</div>}
            <Tabs
              ariaLabel="插件详情分组"
              tabs={tabs}
              value={activeTab}
              onChange={(key) => setDetail({ pluginId: p.pluginId, tab: key })}
            />
            {activeTab === 'overview' && (
              <div className="space-y-4">
                <p className="text-sm leading-6 text-slate-600">{p.description || '暂无描述'}</p>
                {developerMode && (
                  <details className="text-xs text-slate-600"><summary className="cursor-pointer">开发者信息 · manifest 与安装记录</summary><div className="grid gap-2 p-3 md:grid-cols-2">
                    <div>类型：{KIND_LABEL[p.kind] ?? p.kind}（{p.kind}）</div>
                    <div>插件标识：{p.pluginId}</div>
                    <div>来源：{sourceLabel(p)}</div>
                    <div>作者：{p.author}</div>
                    <div>安装版本：{p.installations.length ? p.installations.map((i) => `v${i.version}`).join(' / ') : '未安装'}</div>
                    {p.provides.channel && <div>提供渠道：{p.provides.channel}</div>}
                    {p.provides.actions?.length ? <div>提供动作：{p.provides.actions.join('、')}</div> : null}
                  </div></details>
                )}

                {special ? (
                  <div className="space-y-3">
                    {!approvedIns ? (
                      <InfoBanner tone="amber">该插件尚未批准所需权限。请先到「权限与隐私」审阅并批准，再连接账号；批准不会自动启用。</InfoBanner>
                    ) : p.instances.length === 0 ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <Button loading={busy === `ensure-${p.pluginId}`} onClick={() => void ensureDefaultFor(p)}>自动准备默认配置</Button>
                        <span className="text-xs text-slate-500">按需创建一个默认实例，不会自动启用，也不会重复创建。</span>
                      </div>
                    ) : (
                      <>
                        {p.instances.length > 1 && (
                          <Field label="选择要管理的账号实例" hint="存在多个账号时必须明确选择，不会默认串用第一个账号。">
                            <Select
                              aria-label="选择账号实例"
                              value={selectedInstanceId}
                              onChange={(e) => setSelectedInstanceByPlugin((cur) => ({ ...cur, [p.pluginId]: e.target.value }))}
                            >
                              <option value="">请选择账号实例…</option>
                              {p.instances.map((inst) => (
                                <option key={inst.id} value={inst.id}>{inst.displayName} · {inst.instanceKey}{inst.enabled ? '（已启用）' : '（已停用）'}</option>
                              ))}
                            </Select>
                          </Field>
                        )}
                        {selectedInstance ? (
                          <div className="space-y-3">
                            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">
                              <div className="text-xs text-slate-700">
                                <span className="font-medium">{selectedInstance.displayName}</span>
                                {' · '}
                                {selectedInstance.enabled ? '已启用' : '已停用'}
                                {statusError(selectedInstance) ? ` · ${statusError(selectedInstance)}` : ''}
                              </div>
                              <Button
                                variant={selectedInstance.enabled ? 'secondary' : 'primary'}
                                loading={busy === `toggle-${selectedInstance.id}`}
                                onClick={() => void toggleInstance(selectedInstance.id, selectedInstance.enabled, selectedInstance.version)}
                              >
                                {selectedInstance.enabled ? '停用' : '启用插件'}
                              </Button>
                            </div>
                            {p.pluginId === 'qq-onebot' || p.pluginId === 'bilibili' ? (
                              <PluginPermissionPanel instanceId={selectedInstance.id} pluginId={p.pluginId} />
                            ) : null}
                            {p.pluginId === 'qq-onebot' ? (
                              <QqGroupPanel instance={selectedInstance} onSaved={refresh} />
                            ) : (
                              <BilibiliPanel instance={selectedInstance} onSaved={refresh} />
                            )}
                          </div>
                        ) : (
                          <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">请选择一个账号实例后继续；系统不会替你猜测要使用哪个账号。</div>
                        )}
                      </>
                    )}
                  </div>
                ) : (
                  <>
                    {p.provides.channel && (
                      <div className="space-y-2">
                        <SectionHeader icon="link" title="连接与身份绑定" description="填写连接信息并绑定你的账号与伙伴。" />
                        <ChannelConnectionPanel pluginId={p.pluginId} />
                      </div>
                    )}
                    {p.installations.length > 0 && p.instances.length === 0 && (
                      approvedIns ? (
                        <Button onClick={() => { setDetail(null); setWizardProduct(p); }}>开始配置并启用</Button>
                      ) : (
                        <InfoBanner tone="amber">请先到「权限与隐私」批准插件声明的权限。</InfoBanner>
                      )
                    )}
                    {p.instances.length > 0 && (
                      <details className="space-y-2" open>
                        <summary className="cursor-pointer font-medium">插件配置</summary>
                        {p.instances.map((inst) => {
                          const schema = presentationSchema(p.installations.find((i) => i.id === inst.installationId)?.manifest.configSchema ?? p.configSchema, p.pluginId);
                          return <div key={inst.id} className="rounded-xl border border-slate-200 p-3 space-y-3">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="font-medium text-slate-900">{inst.displayName}</span>
                              <Badge tone={inst.enabled ? 'green' : 'gray'}>{inst.enabled ? '已启用' : '已停用'}</Badge>
                            </div>
                            <InstanceConfigEditor key={inst.id} instance={inst} schema={schema} onSaved={refresh} />
                            <div className="flex flex-wrap gap-2">
                              {!inst.enabled && <Button variant="secondary" onClick={() => { setDetail(null); setWizardProduct(p); }}>启用向导</Button>}
                              {developerMode && <Button variant="secondary" onClick={() => scrollToInstance(inst.id)}>高级维护</Button>}
                            </div>
                          </div>;
                        })}
                      </details>
                    )}
                  </>
                )}
                {p.installations.length === 0 && (
                  <div className="flex flex-wrap items-center gap-2">
                    <Button loading={busy === `seed-${p.pluginId}`} onClick={() => void installBuiltin(p.pluginId)}>安装</Button>
                  </div>
                )}
              </div>
            )}

            {activeTab === 'behavior' && (
              <div className="space-y-3 text-sm leading-6 text-slate-600">
                <p>类型：{KIND_LABEL[p.kind] ?? p.kind}（{p.kind}）。{p.description}</p>
                <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3 text-xs">
                  <div className="font-semibold text-slate-800">提供能力</div>
                  <ul className="mt-1 list-disc pl-5">
                    {p.kind === 'input_channel' && <li>输入渠道（{String(p.provides.channel ?? '未声明')}）</li>}
                    {p.provides.actions?.length ? <li>动作：{p.provides.actions.join('、')}</li> : null}
                    {p.provides.tools?.length ? <li>工具：{p.provides.tools.map((t) => t.name).join('、')}</li> : null}
                    {!p.provides.actions?.length && !p.provides.tools?.length && p.kind !== 'input_channel' && <li>无声明动作/工具</li>}
                  </ul>
                  {(p.pluginId === 'qq-onebot' || p.pluginId === 'bilibili') && <p className="mt-2 text-sm text-amber-700">真实 QQ OneBot 网关、B站账号读写、真实模型/TTS 与 24h 长时观察尚未在当前环境验证；本页可配置群授权、账号与独立开关，未验证能力不会显示为已通过，平台写入默认关闭并受逐稿审批限制。</p>}
                  <Button variant="secondary" onClick={() => setDetail({ pluginId: p.pluginId, tab: 'overview' })}>编辑插件配置</Button>
                </div>
                {isTestingCategory(p) && (
                  <InfoBanner tone="amber">此为开发/测试或模拟插件，不代表真实设备、真实模型或真实平台能力已验证。</InfoBanner>
                )}
              </div>
            )}

            {activeTab === 'model' && (
              <div className="space-y-3">
                {p.requiredCapabilities.length === 0 && p.instances.length === 0 ? (
                  <InfoBanner tone="gray">该插件未声明模型能力需求。</InfoBanner>
                ) : (
                  <>
                    <p className="text-sm leading-6 text-slate-600">
                      插件默认继承系统默认路由，也可在实例维护中覆盖为禁止、默认或指定路由；禁止使用不会回退默认。
                    </p>
                    {p.requiredCapabilities.map((cap) => (
                      <div key={cap} className="rounded-xl border border-slate-200 p-3 text-xs">
                        <div className="font-mono font-medium text-slate-800">{cap}</div>
                        {p.instances.length === 0 ? (
                          <div className="mt-1 text-slate-600">尚无实例，创建实例后可配置绑定。</div>
                        ) : (
                          p.instances.map((inst) => {
                            const b = data.bindings.find((x) => x.pluginInstanceId === inst.id && x.capabilityKey === cap);
                            const status = !b || b.mode === 'pending_confirmation'
                              ? '待确认（未选择模式）'
                              : b.mode === 'deny'
                                ? '禁止使用（不回退默认）'
                                : b.mode === 'default'
                                  ? '使用系统默认'
                                  : '指定路由';
                            return (
                              <div key={inst.id} className="mt-2 rounded-lg bg-slate-50 p-2">
                                <div className="font-medium text-slate-800">{inst.displayName} · {status}</div>
                                {b?.available && b.resolvedRoute ? (
                                  <div className="mt-0.5 text-emerald-700">
                                    当前解析：{b.resolvedRoute.routeName} · {b.resolvedRoute.connectionKey} · 模型 {b.resolvedRoute.model ?? '未指定'} · 处理地点{' '}
                                    {b.resolvedRoute.processingLocation} · 价格 {PRICING_LABEL[b.resolvedRoute.pricingState] ?? b.resolvedRoute.pricingState}
                                  </div>
                                ) : b?.reason ? (
                                  <div className="mt-0.5 text-amber-700">当前不可用：{BINDING_REASON_LABEL[b.reason] ?? b.reason}</div>
                                ) : null}
                              </div>
                            );
                          })
                        )}
                      </div>
                    ))}
                    {p.instances.length > 0 && developerMode && (
                      <div className="flex flex-wrap gap-2">
                        {p.instances.map((inst) => (
                          <Button key={inst.id} variant="secondary" onClick={() => scrollToInstance(inst.id)}>
                            前往 {inst.displayName} 维护
                          </Button>
                        ))}
                      </div>
                    )}
                    {p.instances.length > 0 && !developerMode && (
                      <div className="text-xs text-slate-500">模型绑定按实例独立配置；如需查看实例标识或维护诊断，请在高级系统管理开启开发者模式。</div>
                    )}
                  </>
                )}
              </div>
            )}

            {activeTab === 'permissions' && (
              <div className="space-y-3 text-sm leading-6 text-slate-600">
                <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3 text-xs">
                  <div>所需模型能力：{p.requiredCapabilities.length ? p.requiredCapabilities.join('、') : '无'}</div>
                  <div>模型能力权限：{Array.isArray(perms.capabilities) && perms.capabilities.length ? (perms.capabilities as string[]).join('、') : '无'}</div>
                  <div>网络：{perms.network ? '声明允许（仍受沙箱限制）' : '禁止'} · 存储：{String(perms.storage ?? 'plugin')}</div>
                  <div>最大并发：{String(perms.maxConcurrentCalls ?? '—')} · 最大执行时间：{String(perms.maxExecutionMs ?? '—')} ms</div>
                  <div>费用：由实例绑定路由、价格与额度决定；未知价格不计为免费。</div>
                </div>
                <div className="space-y-2">
                  {p.installations.map((ins) => (
                    <div key={ins.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 p-3 text-xs">
                      <span>
                        v{ins.version} · {isApprovedInstallation(ins) ? '权限已批准' : '待批准权限'}
                        {developerMode ? ` · ${ins.source}` : ''}
                      </span>
                      <div className="flex flex-wrap items-center gap-2">
                        {!isApprovedInstallation(ins) && (
                          <Button
                            loading={busy === `approve-${ins.id}`}
                            onClick={() => void run(`approve-${ins.id}`, () => api.post(`/plugins/installations/${ins.id}/approve`, {}), '权限已批准；不会自动创建或启用实例。')}
                          >
                            批准权限
                          </Button>
                        )}
                        {developerMode && (
                          <Button
                            variant="secondary"
                            onClick={() => {
                              setDetail(null);
                              setHighlightInstallationId(ins.id);
                              setMaintenanceOpen(true);
                              setTimeout(() => document.getElementById(`installation-${ins.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 50);
                            }}
                          >
                            前往安装记录
                          </Button>
                        )}
                      </div>
                    </div>
                  ))}
                  {p.installations.length === 0 && <div className="text-xs text-slate-600">尚未安装此插件。</div>}
                </div>
                <InfoBanner tone="amber">
                  第三方插件仅在真实容器沙箱可用时允许启动；未配置沙箱时仍可审阅权限与安装，但不能启用。拒绝/撤销授权不会回退到其他模型。
                </InfoBanner>
              </div>
            )}

            {activeTab === 'advanced' && (
              <div className="space-y-3">
                <InfoBanner tone="gray">
                  多版本升级/回退、额度用量、删除依赖检查在下方「实例与维护」卡片中统一操作；此向导不重复创建实例。平台真实容器与真实模型能力仍需单独验证。
                </InfoBanner>
                <div className="space-y-2">
                  {p.installations.map((ins) => (
                    <div key={ins.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 p-3 text-xs">
                      <span className="font-mono">{ins.pluginId}@{ins.version} · {ins.source} · {ins.trustLevel}</span>
                      <Button
                        variant="secondary"
                        onClick={() => {
                          setDetail(null);
                          setHighlightInstallationId(ins.id);
                          setMaintenanceOpen(true);
                          setTimeout(() => document.getElementById(`installation-${ins.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 50);
                        }}
                      >
                        定位安装记录
                      </Button>
                    </div>
                  ))}
                </div>
                {p.instances.map((inst) => (
                  <div key={inst.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 p-3 text-xs">
                    <span>{inst.displayName}（{inst.instanceKey}） · v{inst.version} · {inst.enabled ? '已启用' : '已停用'}</span>
                    <Button variant="secondary" onClick={() => scrollToInstance(inst.id)}>前往实例维护</Button>
                  </div>
                ))}
              </div>
            )}
          </Modal>
        );
      })()}

      {wizardProduct && (
        <PluginInstallWizard
          product={wizardProduct}
          allInstanceKeys={data.instances.map((i) => i.instanceKey)}
          onClose={() => setWizardProduct(null)}
          onDone={async (message) => {
            setWizardProduct(null);
            setNotice(message);
            await refresh();
          }}
        />
      )}
    </div>
  );
}

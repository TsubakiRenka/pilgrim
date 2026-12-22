import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, uploadFormData } from '../api/client';
import { Badge, Button, Empty, Spinner } from '../components/ui';

interface PluginListPayload {
  installations: Array<{
    id: string;
    pluginId: string;
    version: string;
    author?: string | null;
    approved?: boolean;
    state?: string;
    manifest: {
      id: string;
      name: string;
      kind: string;
      version: string;
      author?: string;
      description?: string;
      requires?: { capabilities?: Array<{ key: string }> };
      permissions?: { capabilities?: string[] };
      provides?: { actions?: string[]; tools?: Array<{ name: string }> };
    };
    source: string;
    trustLevel: string;
    approvedPermissions: Record<string, unknown>;
  }>;
  instances: Array<{
    id: string;
    installationId: string;
    instanceKey: string;
    displayName: string;
    enabled: boolean;
    health: { status?: string; error?: string | null; checkedAt?: string; details?: unknown };
    version: number;
    running: boolean;
    replayed?: boolean;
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
  }>;
  bindings: Array<{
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
  }>;
  sandbox: { thirdPartyRunnable: boolean; mode: string; reason: string | null };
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

  const refresh = () => qc.invalidateQueries({ queryKey: ['plugins'] });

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
        if (res?.installation?.id) setHighlightInstallationId(res.installation.id);
        setZipPreview(null);
        setPendingZip(null);
      },
      '插件已安装，请在下方批准权限后再创建/启用实例。',
    );
  };

  const locateDuplicate = (installationId: string) => {
    setHighlightInstallationId(installationId);
    document.getElementById(`installation-${installationId}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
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

  if (plugins.isLoading) return <Spinner text="加载插件…" />;
  if (plugins.isError) return <Empty text="插件加载失败，请刷新重试" />;
  const data = plugins.data!;
  const routeItems = routes.data?.items ?? [];
  const builtinIds = ['vision-analyze', 'audio-transcribe', 'voice-output', 'web-expression', 'fake-device'];
  const installedIds = new Set(data.installations.map((i) => i.pluginId));
  const approvedInstallations = data.installations.filter((ins) => {
    if (ins.trustLevel === 'first_party' || ins.approved) return true;
    const approvedCaps = Array.isArray(ins.approvedPermissions?.capabilities)
      ? (ins.approvedPermissions.capabilities as string[])
      : [];
    const requiredCaps = (ins.manifest.requires?.capabilities ?? []).map((c) => c.key);
    return requiredCaps.every((c) => approvedCaps.includes(c));
  });

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-semibold text-slate-800">插件管理</h1>
        <p className="mt-1 text-sm text-slate-600">
          第一方插件在 API 进程内以受控子进程运行；第三方插件仅允许容器沙箱（无网络、只读根、drop ALL），且必须由所有者批准权限后才能启用。QQ插件 / B站插件默认未启用；真实发送与模拟预览分开标注，平台写入未验证的能力只生成草稿或模拟回执。
        </p>
      </div>

      {error && <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">{error}</div>}
      {notice && <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{notice}</div>}

      <section className="rounded-xl border border-slate-200 bg-white p-4">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="font-medium text-slate-700">第三方沙箱：</span>
          {data.sandbox.thirdPartyRunnable ? (
            <Badge tone="green">已配置（{data.sandbox.mode}）</Badge>
          ) : (
            <Badge tone="amber">未配置</Badge>
          )}
          {data.sandbox.reason && <span className="text-xs text-slate-600">{data.sandbox.reason}</span>}
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <label className="inline-flex cursor-pointer items-center rounded-lg border border-slate-300 px-3 py-1.5 text-sm hover:bg-slate-50">
            <input
              type="file"
              accept=".zip,application/zip"
              className="hidden"
              onChange={(e) => void uploadZip(e.target.files?.[0] ?? null)}
            />
            {busy === 'upload' ? '上传中…' : '上传第三方 zip 插件（≤20MB）'}
          </label>
          <span className="text-xs text-slate-600">未配置容器沙箱时仍可安装与审阅权限，但不能启用。</span>
        </div>
        {zipPreview && (
          <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700" data-testid="plugin-zip-preview">
            <div className="font-medium text-slate-800">安装前预览（尚未安装）</div>
            <div className="mt-2 grid gap-1 md:grid-cols-2">
              <div>包名：{zipPreview.packageName}（{zipPreview.manifest.id}）</div>
              <div>版本：{zipPreview.version}</div>
              <div>作者：{zipPreview.author ?? '未提供'}</div>
              <div>来源：{zipPreview.source} · {zipPreview.trustLevel}</div>
              <div className="md:col-span-2 break-all">校验：{zipPreview.validation.ok ? '通过' : '未通过'} · sha256 {zipPreview.checksum}</div>
              <div className="md:col-span-2">所需能力：{zipPreview.requiredCapabilities.length ? zipPreview.requiredCapabilities.join('、') : '无'}</div>
              <div className="md:col-span-2">
                沙箱：{zipPreview.sandbox.thirdPartyRunnable ? `已配置（${zipPreview.sandbox.mode}）` : '未配置（可安装审阅，禁止启动）'}
              </div>
            </div>
            {zipPreview.warnings.length > 0 && (
              <ul className="mt-2 list-disc pl-5 text-amber-700">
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
        )}
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-4">
        <h2 className="text-sm font-semibold text-slate-700">内置第一方插件</h2>
        <div className="mt-3 grid gap-3 md:grid-cols-3">
          {builtinIds.map((pid) => {
            const inst = data.installations.find((i) => i.pluginId === pid);
            return (
              <div key={pid} className="rounded-lg border border-slate-200 p-3">
                <div className="font-mono text-sm text-slate-700">{pid}</div>
                <div className="mt-2 text-xs text-slate-600">
                  {inst ? `已安装 v${inst.version}` : '尚未安装'}
                </div>
                {!inst ? (
                  <Button
                    className="mt-3"
                    loading={busy === `seed-${pid}`}
                    onClick={() =>
                      run(`seed-${pid}`, () => api.post('/plugins/install', { source: 'builtin', pluginId: pid }), '已安装并创建默认实例（禁用中）')
                    }
                  >
                    一键安装
                  </Button>
                ) : (
                  <Badge tone="green">已安装</Badge>
                )}
              </div>
            );
          })}
        </div>
      </section>

      <section className="space-y-3">
        <h2 className="text-sm font-semibold text-slate-700">插件安装与审批</h2>
        {data.installations.length === 0 ? (
          <Empty text="还没有安装任何插件" />
        ) : (
          data.installations.map((ins) => {
            const approvedCaps = Array.isArray(ins.approvedPermissions?.capabilities)
              ? (ins.approvedPermissions.capabilities as string[])
              : [];
            const requiredCaps = (ins.manifest.requires?.capabilities ?? []).map((c) => c.key);
            const isApproved = ins.trustLevel === 'first_party' || requiredCaps.every((c) => approvedCaps.includes(c));
            return (
              <div
                key={ins.id}
                id={`installation-${ins.id}`}
                data-installation-id={ins.id}
                className={`rounded-xl border bg-white p-4 ${highlightInstallationId === ins.id ? 'border-violet-400 ring-2 ring-violet-200' : 'border-slate-200'}`}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-slate-800">{ins.manifest.name}</span>
                  <span className="font-mono text-xs text-slate-600">{ins.pluginId}@{ins.version}</span>
                  <Badge tone={ins.trustLevel === 'first_party' ? 'blue' : 'amber'}>
                    {ins.trustLevel === 'first_party' ? '第一方' : '第三方'}
                  </Badge>
                  <Badge tone={ins.source === 'builtin' ? 'slate' : 'violet'}>{ins.source}</Badge>
                  {isApproved ? <Badge tone="green">权限已批准</Badge> : <Badge tone="amber">待批准权限</Badge>}
                </div>
                <div className="mt-2 text-xs text-slate-600">
                  类型：{ins.manifest.kind} · 作者：{ins.author ?? ins.manifest.author ?? '未提供'} · 所需能力：{requiredCaps.length ? requiredCaps.join('、') : '无'}
                  {ins.manifest.provides?.actions?.length ? ` · 提供动作：${ins.manifest.provides.actions.join('、')}` : ''}
                </div>
                <div className="mt-2 text-xs text-slate-600">
                  权限范围：{Array.isArray(ins.manifest.permissions?.capabilities) && ins.manifest.permissions!.capabilities.length ? ins.manifest.permissions!.capabilities.join('、') : '无模型能力权限'} ·
                  网络：禁止 · 存储：插件私有目录 · 费用影响：由实例绑定路由与额度决定（未配置价格按未知处理，不计为免费）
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

      <section className="rounded-xl border border-slate-200 bg-white p-4" data-testid="plugin-create-instance">
        <h2 className="text-sm font-semibold text-slate-700">创建插件实例</h2>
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

      <section className="space-y-3">
        <h2 className="text-sm font-semibold text-slate-700">插件实例</h2>
        {data.instances.length === 0 ? (
          <Empty text="还没有插件实例，请先安装内置插件" />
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
                  <span className="font-medium text-slate-800">{inst.displayName}</span>
                  <span className="font-mono text-xs text-slate-600">{inst.instanceKey} · v{inst.version}</span>
                  <Badge tone={inst.enabled ? 'green' : 'slate'}>{inst.enabled ? '已启用' : '已停用'}</Badge>
                  <Badge tone={health === 'ok' ? 'green' : health === 'error' ? 'red' : health === 'degraded' ? 'amber' : 'slate'}>
                    健康：{health}
                  </Badge>
                  {inst.running && <Badge tone="blue">进程运行中</Badge>}
                </div>
                {inst.health?.error && <div className="mt-2 text-xs text-rose-600">{inst.health.error}</div>}
                <div className="mt-1 text-xs text-slate-600">
                  当前版本：{ins ? `${ins.pluginId}@${ins.version}` : inst.installationId} · 作者：{ins?.author ?? ins?.manifest.author ?? '未提供'}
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
                  <div className="font-medium">实例额度与用量</div>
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
    </div>
  );
}

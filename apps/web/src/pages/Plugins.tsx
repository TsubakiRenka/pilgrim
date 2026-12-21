import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, uploadFormData } from '../api/client';
import { Badge, Button, Empty, Spinner } from '../components/ui';

interface PluginListPayload {
  installations: Array<{
    id: string;
    pluginId: string;
    version: string;
    manifest: {
      id: string;
      name: string;
      kind: string;
      version: string;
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
    health: { status?: string; error?: string | null; checkedAt?: string };
    version: number;
    running: boolean;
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
    const form = new FormData();
    form.append('file', file, file.name);
    await run('upload', () => uploadFormData('/plugins/install', form), '插件已安装，请在下方批准权限后再启用。');
  };

  if (plugins.isLoading) return <Spinner text="加载插件…" />;
  if (plugins.isError) return <Empty text="插件加载失败，请刷新重试" />;
  const data = plugins.data!;
  const routeItems = routes.data?.items ?? [];
  const builtinIds = ['vision-analyze', 'audio-transcribe', 'voice-output'];
  const installedIds = new Set(data.installations.map((i) => i.pluginId));

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-semibold text-slate-800">插件管理</h1>
        <p className="mt-1 text-sm text-slate-600">
          第一方插件在 API 进程内以受控子进程运行；第三方插件仅允许容器沙箱（无网络、只读根、drop ALL），且必须由所有者批准权限后才能启用。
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
              <div key={ins.id} className="rounded-xl border border-slate-200 bg-white p-4">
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
                  类型：{ins.manifest.kind} · 所需能力：{requiredCaps.length ? requiredCaps.join('、') : '无'}
                  {ins.manifest.provides?.actions?.length ? ` · 提供动作：${ins.manifest.provides.actions.join('、')}` : ''}
                </div>
                {!isApproved && (
                  <Button
                    className="mt-3"
                    loading={busy === `approve-${ins.id}`}
                    onClick={() =>
                      run(
                        `approve-${ins.id}`,
                        () => api.post(`/plugins/installations/${ins.id}/approve`, {}),
                        '权限已批准，现在可以启用实例。',
                      )
                    }
                  >
                    批准 manifest 声明的权限
                  </Button>
                )}
              </div>
            );
          })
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
            return (
              <div key={inst.id} className="rounded-xl border border-slate-200 bg-white p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-slate-800">{inst.displayName}</span>
                  <span className="font-mono text-xs text-slate-600">{inst.instanceKey}</span>
                  <Badge tone={inst.enabled ? 'green' : 'slate'}>{inst.enabled ? '已启用' : '已停用'}</Badge>
                  <Badge tone={health === 'ok' ? 'green' : health === 'error' ? 'red' : health === 'degraded' ? 'amber' : 'slate'}>
                    健康：{health}
                  </Badge>
                  {inst.running && <Badge tone="blue">进程运行中</Badge>}
                </div>
                {inst.health?.error && <div className="mt-2 text-xs text-rose-600">{inst.health.error}</div>}
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <Button
                    variant={inst.enabled ? 'secondary' : 'primary'}
                    loading={busy === `toggle-${inst.id}`}
                    onClick={() =>
                      run(`toggle-${inst.id}`, () =>
                        api.put(`/plugins/instances/${inst.id}`, {
                          expectedVersion: inst.version,
                          enabled: !inst.enabled,
                        }),
                      )
                    }
                  >
                    {inst.enabled ? '停用' : '启用'}
                  </Button>
                  <Button
                    variant="secondary"
                    loading={busy === `health-${inst.id}`}
                    onClick={() => run(`health-${inst.id}`, () => api.post(`/plugins/instances/${inst.id}/health`, {}), '健康检查完成')}
                  >
                    检查健康
                  </Button>
                </div>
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

import { SettingsTabs } from '../components/SettingsTabs';
import { useEffect, useState } from 'react';
import { api, ApiError } from '../api/client';
import { Button, Field, Panel, State, Status } from '../design/components';
import { Facts } from '../design/kit';

interface ProxyView {
  id: string; name: string; protocol: 'http' | 'socks5'; host: string; port: number; hasCredential: boolean;
  endpointLabel: string; status: string; lastTestAt: string | null; lastTestOk: boolean | null; latencyMs: number | null;
  lastErrorCode: string | null; lastErrorMessage: string | null; source: string; sourceSubscriptionId: string | null;
}
interface AssignmentView {
  id: string; targetType: 'connection' | 'model_route'; targetId: string; mode: 'direct' | 'proxy';
  proxyId: string | null; proxyName: string | null; endpointLabel: string | null; updatedAt: string;
}
interface SubscriptionView {
  id: string; name: string; urlHint: string; format: string; status: string; activeRevision: number | null;
  nodeCount: number; supportedNodeCount: number; unsupportedNodeCount: number; directImportableNodeCount: number; mihomoManagedNodeCount: number;
  refreshIntervalMinutes: number; nextRefreshAt: string | null; consecutiveFailures: number; lastAttemptAt: string | null;
  lastSuccessAt: string | null; lastErrorCode: string | null; lastErrorMessage: string | null;
}
interface MihomoConfig {
  enabled: boolean; controllerUrl: string; hasSecret: boolean; allowedGroups: string[]; autoFailover: boolean;
  failoverIntervalSec: number; lastStatus: string; lastErrorCode: string | null; lastErrorMessage: string | null;
  lastCheckedAt: string | null; updatedAt: string | null; container: { optional: true; managed: false; reason: string };
}
interface MihomoNodeHealth { node?: string; name?: string; healthy?: boolean; latencyMs?: number | null; lastError?: string | null; status?: string }
interface MihomoGroup { name: string; type: string | null; now: string | null; options: string[]; health: MihomoNodeHealth[] }
interface MihomoProxiesPayload { enabled: boolean; groups: MihomoGroup[]; nodeHealth: MihomoNodeHealth[]; note: string }
interface ConnectionItem { id: string; displayName: string; connectionKey: string }
interface RouteItem { id: string; routeName: string; capabilityKey: string; primaryConnectionId?: string | null }
interface MigrationPreview {
  items: Array<{ connectionId: string; displayName: string; connectionKey: string; legacyMode: string; legacyEndpointLabel: string | null; alreadyMigrated: boolean; migrationStatus: string | null; migratable: boolean; skipReason: string | null }>;
  summary: { total: number; migratable: number; alreadyMigrated: number; skipped: number };
}

function errorText(e: unknown): string {
  if (e instanceof ApiError) return `${e.message}（${e.code}）`;
  return e instanceof Error ? e.message : '操作失败';
}
function fmtDate(v: string | null | undefined): string {
  return v ? new Date(v).toLocaleString() : '—';
}

export default function NetworkSettings() {
  const [advanced, setAdvanced] = useState(false);
  const [proxies, setProxies] = useState<ProxyView[]>([]);
  const [assignments, setAssignments] = useState<AssignmentView[]>([]);
  const [subscriptions, setSubscriptions] = useState<SubscriptionView[]>([]);
  const [mihomo, setMihomo] = useState<MihomoConfig | null>(null);
  const [mihomoProxies, setMihomoProxies] = useState<MihomoProxiesPayload | null>(null);
  const [connections, setConnections] = useState<ConnectionItem[]>([]);
  const [routes, setRoutes] = useState<RouteItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState('');

  const [proxyForm, setProxyForm] = useState({ name: '', protocol: 'http' as 'http' | 'socks5', url: '' });
  const [assignForm, setAssignForm] = useState({ targetType: 'connection' as 'connection' | 'model_route', targetId: '', mode: 'direct' as 'direct' | 'proxy', proxyId: '' });
  const [subForm, setSubForm] = useState({ name: '', url: '', format: 'auto', refreshIntervalMinutes: '360' });
  const [mForm, setMForm] = useState({ enabled: false, controllerUrl: '', secret: '', allowedGroups: '', autoFailover: false, failoverIntervalSec: '60', clearSecret: false });
  const [nodePick, setNodePick] = useState<Record<string, string>>({});
  const [latency, setLatency] = useState<Record<string, { node?: string; latencyMs?: number | null; ok?: boolean; error?: string }>>({});
  const [migration, setMigration] = useState<MigrationPreview | null>(null);
  const [migrationConfirm, setMigrationConfirm] = useState(false);
  const [appliedMigrations, setAppliedMigrations] = useState<Array<{ connectionId: string; migrationId: string; endpointLabel: string }>>([]);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const [p, a, s, m] = await Promise.all([
        api.get<{ items: ProxyView[] }>('/network/proxies'),
        api.get<{ items: AssignmentView[] }>('/network/assignments'),
        api.get<{ items: SubscriptionView[] }>('/network/subscriptions'),
        api.get<MihomoConfig>('/network/mihomo'),
      ]);
      setProxies(p.items ?? []);
      setAssignments(a.items ?? []);
      setSubscriptions(s.items ?? []);
      setMihomo(m);
      setMForm((cur) => ({
        ...cur,
        enabled: m.enabled,
        controllerUrl: m.controllerUrl ?? '',
        allowedGroups: (m.allowedGroups ?? []).join(', '),
        autoFailover: m.autoFailover,
        failoverIntervalSec: String(m.failoverIntervalSec ?? 60),
        secret: '',
        clearSecret: false,
      }));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
  };

  const loadTargets = async () => {
    try {
      const [c, r] = await Promise.all([
        api.get<{ items: ConnectionItem[] }>('/connections'),
        api.get<{ items: RouteItem[] }>('/capability-routes'),
      ]);
      setConnections(c.items ?? []);
      setRoutes(r.items ?? []);
    } catch {
      /* 目标列表读取失败不影响网络核心配置；保存时会明确报错 */
    }
  };

  useEffect(() => {
    void load();
    void loadTargets();
  }, []);

  const run = async (key: string, fn: () => Promise<unknown>, okMsg?: string) => {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      await fn();
      if (okMsg) setNotice(okMsg);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy('');
      await load().catch(() => undefined);
    }
  };

  const createProxy = () => run('proxy-create', async () => {
    if (!proxyForm.name.trim() || !proxyForm.url.trim()) throw new Error('请填写代理名称和地址（含协议/主机/端口，凭据可选）');
    await api.post('/network/proxies', { name: proxyForm.name.trim(), protocol: proxyForm.protocol, url: proxyForm.url.trim() });
    setProxyForm({ name: '', protocol: 'http', url: '' });
  }, '代理已保存；地址与凭据只写入不显示，请通过“测试连通”确认真实结果。');

  const testProxy = (p: ProxyView) => run(`proxy-test-${p.id}`, async () => {
    const res = await api.post<{ ok: boolean; latencyMs: number | null; message: string; errorCode: string | null }>(`/network/proxies/${p.id}/test`, {});
    if (!res.ok) throw new Error(`代理连通性测试失败：${res.message}${res.errorCode ? `（${res.errorCode}）` : ''}`);
  }, '代理连通性测试通过');

  const toggleProxy = (p: ProxyView) => run(`proxy-toggle-${p.id}`, async () => {
    await api.patch(`/network/proxies/${p.id}`, { disabled: p.status !== 'disabled' });
  }, p.status === 'disabled' ? '代理已启用；请重新测试连通性' : '代理已停用');

  const deleteProxy = (p: ProxyView) => run(`proxy-del-${p.id}`, async () => {
    await api.del(`/network/proxies/${p.id}`);
  }, '代理已删除；既有分配保持显式配置或回到继承');

  const saveAssignment = () => run('assign', async () => {
    if (!assignForm.targetId) throw new Error('请选择要分配的目标');
    await api.put('/network/assignments', {
      targetType: assignForm.targetType,
      targetId: assignForm.targetId,
      mode: assignForm.mode,
      proxyId: assignForm.mode === 'proxy' ? assignForm.proxyId : null,
    });
  }, '分配已保存；模型连接会优先使用显式分配，代理不可用时保持阻断');

  const removeAssignment = (a: AssignmentView) => run(`assign-del-${a.id}`, async () => {
    await api.del('/network/assignments', { targetType: a.targetType, targetId: a.targetId });
  }, '已移除显式分配，恢复继承设置');

  const createSubscription = () => run('sub-create', async () => {
    if (!subForm.name.trim() || !subForm.url.trim()) throw new Error('请填写订阅名称和订阅地址');
    const interval = Number(subForm.refreshIntervalMinutes);
    if (!Number.isInteger(interval) || interval < 5 || interval > 10080) throw new Error('刷新间隔需为 5–10080 分钟的整数');
    await api.post('/network/subscriptions', {
      name: subForm.name.trim(), url: subForm.url.trim(), format: subForm.format, refreshIntervalMinutes: interval,
    });
    setSubForm({ name: '', url: '', format: 'auto', refreshIntervalMinutes: '360' });
  }, '订阅已创建；订阅地址只写入不回显');

  const refreshSubscription = (s: SubscriptionView) => run(`sub-refresh-${s.id}`, async () => {
    await api.post(`/network/subscriptions/${s.id}/refresh`, {});
  }, '已刷新订阅');

  const deleteSubscription = (s: SubscriptionView) => run(`sub-del-${s.id}`, async () => {
    await api.del(`/network/subscriptions/${s.id}`);
  }, '订阅已删除');

  const saveMihomo = () => run('mihomo-save', async () => {
    const interval = Number(mForm.failoverIntervalSec);
    if (!Number.isInteger(interval) || interval < 5 || interval > 3600) throw new Error('故障转移间隔需为 5–3600 秒的整数');
    const body: Record<string, unknown> = {
      enabled: mForm.enabled,
      controllerUrl: mForm.controllerUrl.trim(),
      allowedGroups: mForm.allowedGroups.split(/[,，\n]/).map((x) => x.trim()).filter(Boolean),
      autoFailover: mForm.autoFailover,
      failoverIntervalSec: interval,
    };
    if (mForm.clearSecret) body.clearSecret = true;
    else if (mForm.secret.trim()) body.secret = mForm.secret.trim();
    await api.put('/network/mihomo', body);
    setMForm((cur) => ({ ...cur, secret: '', clearSecret: false }));
  }, 'Mihomo 配置已保存；控制密钥只写入不显示，未自动启动任何容器');

  const testMihomo = () => run('mihomo-test', async () => {
    await api.post('/network/mihomo/test', {});
  }, 'Mihomo 控制器可达性测试已完成');

  const loadMihomoProxies = () => run('mihomo-proxies', async () => {
    const res = await api.get<MihomoProxiesPayload>('/network/mihomo/proxies');
    setMihomoProxies(res);
  }, '已读取白名单分组与节点健康状态');

  const selectNode = (group: string) => run(`mihomo-select-${group}`, async () => {
    const node = nodePick[group];
    if (!node) throw new Error('请选择节点');
    await api.post('/network/mihomo/select', { group, node });
    await loadMihomoProxies();
  }, '已切换节点');

  const testLatency = (group: string) => run(`mihomo-latency-${group}`, async () => {
    const res = await api.post<{ ok?: boolean; results?: Array<{ node?: string; latencyMs?: number | null; ok?: boolean; error?: string }> }>('/network/mihomo/latency', {
      group, ...(nodePick[group] ? { node: nodePick[group] } : {}),
    });
    const results = res.results ?? [];
    setLatency((cur) => ({ ...cur, [group]: results[0] ?? { ok: res.ok } }));
    if (res.ok === false) throw new Error('节点延迟测试未通过');
  }, '节点延迟测试已完成');

  const failover = () => run('mihomo-failover', async () => {
    const res = await api.post<{ skipped?: boolean; reason?: string; switchedCount?: number; degraded?: boolean }>('/network/mihomo/failover', {});
    if (res.skipped) throw new Error(`未执行故障转移：${res.reason ?? '条件不满足'}`);
    if (res.degraded) throw new Error('故障转移完成但控制器降级，请检查分组与节点健康');
    setNotice(`故障转移完成，切换 ${res.switchedCount ?? 0} 个分组`);
  });

  const previewMigration = () => run('migration-preview', async () => {
    const res = await api.get<MigrationPreview>('/network/legacy-migration/preview');
    setMigration(res);
    setMigrationConfirm(false);
  });

  const applyMigration = () => run('migration-apply', async () => {
    if (!migrationConfirm) throw new Error('请先勾选确认独立迁移');
    const res = await api.post<{ applied: Array<{ connectionId: string; migrationId: string; endpointLabel: string }>; skipped: Array<{ connectionId: string; reason: string }> }>('/network/legacy-migration/apply', { confirm: true });
    setAppliedMigrations((cur) => [...res.applied, ...cur]);
    setMigrationConfirm(false);
    setNotice(`旧代理迁移完成：成功 ${res.applied.length}，跳过 ${res.skipped.length}；可逐项回滚`);
  });

  const rollbackMigration = (migrationId: string) => run(`migration-rollback-${migrationId}`, async () => {
    await api.post(`/network/legacy-migration/${migrationId}/rollback`, {});
  }, '迁移已回滚，连接恢复旧代理配置');

  if (loading && !mihomo) return <div><Panel><State kind="loading" text="正在读取网络与代理配置…" /></Panel></div>;
  const targetOptions = assignForm.targetType === 'connection'
    ? connections.map((c) => ({ value: c.id, label: `${c.displayName} · ${c.connectionKey}` }))
    : routes.map((r) => ({ value: r.id, label: `${r.routeName} · ${r.capabilityKey}` }));

  return (
    <div className="stack">
      <Panel className="stack">
        <div>
          <h1>网络与代理</h1>
          <p className="muted">代理地址、订阅地址与控制密钥只写入，不在界面回显；模型连接按显式分配 → 继承设置的优先级生效，代理故障保持阻断，不回退直连。网络请求未获真实环境验证时明确报错。</p>
        </div>
        {notice && <div role="status" className="notice green">{notice}</div>}
        {error && <State kind="error" text={error} retry={() => void load()} />}
      </Panel>

      <SettingsTabs label="网络设置" advanced={advanced} onChange={setAdvanced} />
      {!advanced && <>
        <Panel className="stack">
          <h2>代理节点（{proxies.length}）</h2>
          <div className="form-grid">
            <Field label="名称"><input value={proxyForm.name} maxLength={80} onChange={(e) => setProxyForm((f) => ({ ...f, name: e.target.value }))} /></Field>
            <Field label="协议"><select value={proxyForm.protocol} onChange={(e) => setProxyForm((f) => ({ ...f, protocol: e.target.value as 'http' | 'socks5' }))}><option value="http">HTTP</option><option value="socks5">SOCKS5</option></select></Field>
            <div><Field label="代理地址（只写）" hint="例如 http://host:port 或 socks5://user:pass@host:port；保存后不再显示"><input type="password" autoComplete="off" value={proxyForm.url} onChange={(e) => setProxyForm((f) => ({ ...f, url: e.target.value }))} /></Field></div>
          </div>
          <div className="inline-actions justify-end"><Button variant="primary" busy={busy === 'proxy-create'} onClick={() => void createProxy()}>添加代理</Button></div>
          {proxies.length === 0 ? <State kind="empty" text="尚未添加代理。不会影响不使用代理的连接。" /> : proxies.map((p) => (
            <div key={p.id} className="item-card">
              <div className="toolbar-row">
                <div className="grow">
                  <b>{p.name}</b> <span className="muted">{p.protocol.toUpperCase()} · {p.endpointLabel} · 凭据{p.hasCredential ? '已保存' : '未设置'}</span>
                </div>
                <Status label={p.status === 'healthy' ? '连通正常' : p.status === 'disabled' ? '已停用' : p.status === 'unhealthy' ? '不可用' : p.status} tone={p.status === 'healthy' ? 'ok' : p.status === 'unhealthy' ? 'error' : 'neutral'} />
              </div>
              <div className="muted mt-1">
                上次测试：{fmtDate(p.lastTestAt)} · {p.lastTestOk === null ? '未测试' : p.lastTestOk ? `成功 ${p.latencyMs ?? '—'} ms` : `失败：${p.lastErrorMessage ?? p.lastErrorCode ?? '未知'}`}
                {p.sourceSubscriptionId ? ' · 来自订阅' : ''}
              </div>
              <div className="inline-actions mt-2">
                <Button disabled={p.status === 'disabled'} busy={busy === `proxy-test-${p.id}`} onClick={() => void testProxy(p)}>测试连通</Button>
                <Button busy={busy === `proxy-toggle-${p.id}`} onClick={() => void toggleProxy(p)}>{p.status === 'disabled' ? '启用' : '停用'}</Button>
                <Button variant="danger" busy={busy === `proxy-del-${p.id}`} onClick={() => void deleteProxy(p)}>删除</Button>
              </div>
            </div>
          ))}
        </Panel>

        <div className="panel-head">
          <p className="muted-sm">已分配 {assignments.length} 条连接或模型路线，已添加 {subscriptions.length} 个订阅。</p>
          <Button onClick={() => setAdvanced(true)}>管理分配与订阅</Button>
        </div>
      </>}
      {advanced && <>
        <Panel className="stack">
          <h2>连接与模型路线分配</h2>
          <div className="form-grid">
            <Field label="目标类型"><select value={assignForm.targetType} onChange={(e) => setAssignForm((f) => ({ ...f, targetType: e.target.value as 'connection' | 'model_route', targetId: '' }))}><option value="connection">模型连接</option><option value="model_route">能力路线</option></select></Field>
            <Field label="目标"><select value={assignForm.targetId} onChange={(e) => setAssignForm((f) => ({ ...f, targetId: e.target.value }))}><option value="">请选择…</option>{targetOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select></Field>
            <Field label="网络模式"><select value={assignForm.mode} onChange={(e) => setAssignForm((f) => ({ ...f, mode: e.target.value as 'direct' | 'proxy' }))}><option value="direct">直连</option><option value="proxy">指定代理</option></select></Field>
            <Field label="代理"><select value={assignForm.proxyId} disabled={assignForm.mode !== 'proxy'} onChange={(e) => setAssignForm((f) => ({ ...f, proxyId: e.target.value }))}><option value="">请选择代理…</option>{proxies.map((p) => <option key={p.id} value={p.id}>{p.name} · {p.endpointLabel}</option>)}</select></Field>
          </div>
          <div className="inline-actions justify-end"><Button variant="primary" busy={busy === 'assign'} onClick={() => void saveAssignment()}>保存分配</Button></div>
          {assignments.length === 0 ? <State kind="empty" text="没有显式分配；目标使用其继承设置。" /> : assignments.map((a) => (
            <div key={a.id} className="sub-card panel-head">
              <div className="grow text-sm">
                {a.targetType === 'connection' ? '连接' : '能力路线'} · <span className="mono">{a.targetId}</span> → {a.mode === 'direct' ? '直连' : `代理 ${a.proxyName ?? a.proxyId}（${a.endpointLabel ?? '—'}）`}
              </div>
              <Button busy={busy === `assign-del-${a.id}`} onClick={() => void removeAssignment(a)}>移除分配</Button>
            </div>
          ))}
        </Panel>

        <Panel className="stack">
          <h2>订阅（{subscriptions.length}）</h2>
          <div className="form-grid">
            <Field label="订阅名称"><input value={subForm.name} onChange={(e) => setSubForm((f) => ({ ...f, name: e.target.value }))} /></Field>
            <div><Field label="订阅地址（只写）" hint="保存后仅显示 URL 提示，不回显完整地址"><input type="password" autoComplete="off" value={subForm.url} onChange={(e) => setSubForm((f) => ({ ...f, url: e.target.value }))} /></Field></div>
            <Field label="格式"><select value={subForm.format} onChange={(e) => setSubForm((f) => ({ ...f, format: e.target.value }))}><option value="auto">自动识别</option><option value="clash_yaml">Clash YAML</option><option value="vmess_base64">Vmess Base64</option><option value="nodes_json">节点 JSON</option></select></Field>
            <Field label="刷新周期（分钟）" hint="5–10080"><input type="number" min={5} max={10080} value={subForm.refreshIntervalMinutes} onChange={(e) => setSubForm((f) => ({ ...f, refreshIntervalMinutes: e.target.value }))} /></Field>
          </div>
          <div className="inline-actions justify-end"><Button variant="primary" busy={busy === 'sub-create'} onClick={() => void createSubscription()}>创建订阅</Button></div>
          {subscriptions.length === 0 ? <State kind="empty" text="尚未创建订阅。" /> : subscriptions.map((s) => (
            <div key={s.id} className="item-card">
              <div className="toolbar-row">
                <div className="grow"><b>{s.name}</b> <span className="muted">{s.urlHint} · 刷新周期 {s.refreshIntervalMinutes} 分钟</span></div>
                <Status label={s.status} tone={s.status === 'active' || s.status === 'ok' ? 'ok' : s.consecutiveFailures > 0 ? 'error' : 'neutral'} />
              </div>
              <Facts rows={[
                ['当前版本', s.activeRevision === null ? '—' : `v${s.activeRevision}`],
                ['节点统计', `总计 ${s.nodeCount} · 支持 ${s.supportedNodeCount} · 可直接导入 ${s.directImportableNodeCount} · Mihomo 托管 ${s.mihomoManagedNodeCount} · 不支持 ${s.unsupportedNodeCount}`],
                ['最近尝试/成功', `${fmtDate(s.lastAttemptAt)} / ${fmtDate(s.lastSuccessAt)}`],
                ['连续失败', `${s.consecutiveFailures}${s.lastErrorMessage ? ` · ${s.lastErrorCode ?? ''} ${s.lastErrorMessage}` : ''}`],
              ]} />
              <div className="inline-actions mt-2">
                <Button busy={busy === `sub-refresh-${s.id}`} onClick={() => void refreshSubscription(s)}>立即刷新</Button>
                <Button variant="danger" busy={busy === `sub-del-${s.id}`} onClick={() => void deleteSubscription(s)}>删除</Button>
              </div>
            </div>
          ))}
        </Panel>

      </>}
      {(advanced || mihomo?.enabled) && (
        <Panel className="stack">
          <h2>Mihomo 可选控制器（默认关闭）</h2>
          {advanced && <>
            <p className="muted">只控制外部 Mihomo 控制器，不代启动容器；只允许 allowedGroups 白名单内的分组。配置：{mihomo?.container?.reason ?? '—'}</p>
            <div className="form-grid">
              <Field label="启用控制器"><select value={mForm.enabled ? '1' : '0'} onChange={(e) => setMForm((f) => ({ ...f, enabled: e.target.value === '1' }))}><option value="0">关闭</option><option value="1">启用</option></select></Field>
              <Field label="控制器地址"><input value={mForm.controllerUrl} placeholder="http://127.0.0.1:9090" onChange={(e) => setMForm((f) => ({ ...f, controllerUrl: e.target.value }))} /></Field>
              <Field label="控制密钥（只写）" hint={mihomo?.hasSecret ? '已保存密钥；留空保持不变' : '尚未设置密钥'}>
                <input type="password" autoComplete="off" value={mForm.secret} disabled={mForm.clearSecret} onChange={(e) => setMForm((f) => ({ ...f, secret: e.target.value }))} />
              </Field>
              <div><Field label="允许分组白名单（逗号分隔）"><input value={mForm.allowedGroups} onChange={(e) => setMForm((f) => ({ ...f, allowedGroups: e.target.value }))} /></Field></div>
              <Field label="自动故障转移"><select value={mForm.autoFailover ? '1' : '0'} onChange={(e) => setMForm((f) => ({ ...f, autoFailover: e.target.value === '1' }))}><option value="0">关闭</option><option value="1">开启</option></select></Field>
              <Field label="检查/转移间隔（秒）" hint="5–3600"><input type="number" min={5} max={3600} value={mForm.failoverIntervalSec} onChange={(e) => setMForm((f) => ({ ...f, failoverIntervalSec: e.target.value }))} /></Field>
              {mihomo?.hasSecret && (
                <label className="check-row"><input type="checkbox" checked={mForm.clearSecret} onChange={(e) => setMForm((f) => ({ ...f, clearSecret: e.target.checked }))} />清除已保存密钥</label>
              )}
            </div>
          </>}
          <div className="toolbar-row">
            {advanced && <Button variant="primary" busy={busy === 'mihomo-save'} onClick={() => void saveMihomo()}>保存配置</Button>}
            <Button busy={busy === 'mihomo-test'} onClick={() => void testMihomo()}>测试控制器</Button>
            <Button busy={busy === 'mihomo-proxies'} disabled={!mihomo?.enabled} onClick={() => void loadMihomoProxies()}>读取分组与健康状态</Button>
            {advanced && <Button busy={busy === 'mihomo-failover'} disabled={!mihomo?.enabled} onClick={() => void failover()}>手动执行故障转移</Button>}
          </div>
          {mihomo && (
            <Facts rows={[
              ['控制器状态', `${mihomo.lastStatus}${mihomo.lastErrorMessage ? ` · ${mihomo.lastErrorCode ?? ''} ${mihomo.lastErrorMessage}` : ''}`],
              ['上次检查', fmtDate(mihomo.lastCheckedAt)],
              ['白名单分组', mihomo.allowedGroups.length ? mihomo.allowedGroups.join('、') : '空（不允许任何分组操作）'],
            ]} />
          )}
          {mihomoProxies && (
            mihomoProxies.groups.length === 0 ? <State kind="empty" text={mihomoProxies.note || '没有可操作分组'} /> : mihomoProxies.groups.map((g) => (
              <div key={g.name} className="item-card">
                <div className="toolbar-row">
                  <div className="grow"><b>{g.name}</b> <span className="muted">当前：{g.now ?? '—'} · {g.options.length} 个候选节点</span></div>
                  <select className="control node-select" value={nodePick[g.name] ?? ''} onChange={(e) => setNodePick((cur) => ({ ...cur, [g.name]: e.target.value }))}>
                    <option value="">选择节点…</option>
                    {g.options.map((o) => <option key={o} value={o}>{o}</option>)}
                  </select>
                  <Button busy={busy === `mihomo-select-${g.name}`} disabled={!nodePick[g.name]} onClick={() => void selectNode(g.name)}>切换</Button>
                  <Button busy={busy === `mihomo-latency-${g.name}`} onClick={() => void testLatency(g.name)}>测试延迟</Button>
                </div>
                {latency[g.name] && <div className="muted mt-1">延迟结果：{latency[g.name].node ?? nodePick[g.name] ?? '候选'} · {latency[g.name].ok === false ? `失败 ${latency[g.name].error ?? ''}` : `${latency[g.name].latencyMs ?? '—'} ms`}</div>}
              </div>
            ))
          )}
        </Panel>
      )}
      {advanced && (
        <Panel className="stack">
          <h2>旧连接代理迁移与回滚（独立确认）</h2>
          <p className="muted">先预览可迁移项，再显式确认应用；本地隐私连接禁止走代理。已应用项可按 migrationId 单独回滚。</p>
          <div className="toolbar-row">
            <Button busy={busy === 'migration-preview'} onClick={() => void previewMigration()}>预览旧代理迁移</Button>
          </div>
          {migration && (
            <div className="stack">
              <Facts rows={[
                ['汇总', `共 ${migration.summary.total} · 可迁移 ${migration.summary.migratable} · 已迁移 ${migration.summary.alreadyMigrated} · 跳过 ${migration.summary.skipped}`],
              ]} />
              {migration.items.map((it) => (
                <div key={it.connectionId} className="sub-card">
                  <b>{it.displayName}</b> <span className="muted">{it.connectionKey} · 旧模式 {it.legacyMode} · {it.legacyEndpointLabel ?? '无地址'}</span>
                  <Status label={it.alreadyMigrated ? `已迁移(${it.migrationStatus})` : it.migratable ? '可迁移' : `跳过：${it.skipReason}`} tone={it.migratable ? 'ok' : 'neutral'} />
                </div>
              ))}
              <label className="check-row"><input type="checkbox" checked={migrationConfirm} onChange={(e) => setMigrationConfirm(e.target.checked)} />我已核对上述影响，确认将可迁移的旧连接代理切换到新代理分配</label>
              <div className="inline-actions justify-end"><Button variant="primary" busy={busy === 'migration-apply'} disabled={!migrationConfirm || migration.summary.migratable === 0} onClick={() => void applyMigration()}>应用迁移</Button></div>
            </div>
          )}
          {appliedMigrations.map((m) => (
            <div key={m.migrationId} className="notice green panel-head">
              <div className="grow">已迁移：{m.endpointLabel}（migration {m.migrationId.slice(0, 8)}）</div>
              <Button busy={busy === `migration-rollback-${m.migrationId}`} onClick={() => void rollbackMigration(m.migrationId)}>回滚此迁移</Button>
            </div>
          ))}
      </Panel>
      )}
    </div>
  );
}
import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ConnectionDTO } from '@pilgrim/contracts';
import { api } from '../api/client';
import { Badge, Button, Card, ErrorText, Field, Input, Select, InfoBanner, Spinner } from './ui';

interface ChannelInstance {
  id: string; instance_key: string; display_name: string; enabled: boolean;
  trust_level: string; manifest: Record<string, unknown>;
  platform_binding?: Record<string, unknown>; health: Record<string, unknown>;
}
interface VersionedInstance { id: string; version: number; config?: Record<string, unknown>; platformBinding?: Record<string, unknown> }
interface ChannelBinding { id: string; channel_key: string; agent_id: string; plugin_instance_id: string | null; enabled: boolean }
interface ChannelIdentity { id: string; plugin_instance_id: string; external_user_id: string; user_name?: string | null; user_id: string }
interface ChannelRef { id: string; plugin_instance_id: string; external_conversation_id: string; conversation_id: string; last_seen_at: string | null }
interface ChannelReceipt { id: string; plugin_instance_id: string; external_conversation_id: string; external_message_id: string | null; status: string; error_code: string | null; attempts: number; updated_at: string }
interface Overview { instances: ChannelInstance[]; bindings: ChannelBinding[]; identities: ChannelIdentity[]; references: ChannelRef[]; receipts: ChannelReceipt[] }
interface Agent { id: string; name?: string; display_name?: string; displayName?: string; isArchived?: boolean }

function ChannelEditor({ inst, data, versioned, agents, connections, hideCredentials, reload }: {
  inst: ChannelInstance; data: Overview; versioned: VersionedInstance; agents: Agent[]; connections: ConnectionDTO[];
  hideCredentials: boolean; reload: () => Promise<unknown>;
}) {
  const channel = String((inst.manifest.provides as Record<string, unknown> | undefined)?.channel ?? '');
  const isQQ = channel === 'qq';
  const currentBinding = data.bindings.find((b) => b.plugin_instance_id === inst.id && b.enabled);
  const existingId = String(inst.platform_binding?.connectionId ?? '');
  const available = connections.filter((c) => c.kind === 'channel' && c.adapter === 'platform_credential' && c.declaredCapabilities.includes(`channel.${channel}`));
  const existing = available.find((c) => c.id === existingId);
  const [connectionId, setConnectionId] = useState(existing?.id ?? '');
  const [http, setHttp] = useState(existing?.baseUrl ?? '');
  const [ws, setWs] = useState(typeof existing?.config.wsUrl === 'string' ? existing.config.wsUrl : '');
  const [token, setToken] = useState('');
  const [clearToken, setClearToken] = useState(false);
  const [agentId, setAgentId] = useState(currentBinding?.agent_id ?? (agents.length === 1 ? agents[0].id : ''));
  // QQ runtime accountKey, not the UI instance key, determines the ingest channel.
  const defaultChannelKey = isQQ ? `qq:${String(versioned.config?.accountKey || 'main')}` : `${channel}:${inst.instance_key}`;
  const [channelKey, setChannelKey] = useState(currentBinding?.channel_key ?? defaultChannelKey);
  const [externalUser, setExternalUser] = useState('');
  const [testTarget, setTestTarget] = useState('');
  const [testType, setTestType] = useState('private');
  const [testText, setTestText] = useState('渠道测试消息');
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const selected = available.find((c) => c.id === connectionId);
  const select = (id: string) => {
    setConnectionId(id);
    const c = available.find((item) => item.id === id);
    setHttp(c?.baseUrl ?? ''); setWs(typeof c?.config.wsUrl === 'string' ? c.config.wsUrl : '');
    setToken(''); setClearToken(false);
  };
  const reversePath = String(versioned.config?.wsPath || '/onebot/v11/ws');
  const listenPort = Number(versioned.config?.listenPort || 8090);
  const listenHost = String(versioned.config?.listenHost || '127.0.0.1');
  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key); setErr(null); setNotice('');
    try { await fn(); await reload(); }
    catch (e) { setErr(e instanceof Error ? e.message : '操作失败'); await reload().catch(() => undefined); }
    finally { setBusy(''); }
  };
  const saveCredential = () => run('credential', async () => {
    if (!isQQ) throw new Error('当前平台未提供真实账号连接表单');
    if (!http.trim()) throw new Error('请填写 OneBot HTTP 地址');
    if (!/^https?:\/\//i.test(http.trim())) throw new Error('HTTP 地址须以 http:// 或 https:// 开头');
    if (ws.trim() && !/^wss?:\/\//i.test(ws.trim())) throw new Error('反向地址须以 ws:// 或 wss:// 开头');
    if (selected?.hasSecret && (http.trim() !== selected.baseUrl || ws.trim() !== String(selected.config.wsUrl ?? '')) && !token.trim() && !clearToken) {
      throw new Error('服务地址已改变，请重新填写访问令牌或明确清除旧令牌');
    }
    if (token.trim() && clearToken) throw new Error('不能同时填写和清除令牌');
    if (listenHost !== '127.0.0.1' && listenHost !== 'localhost' && listenHost !== '::1' && !(token.trim() || (selected?.hasSecret && !clearToken))) {
      throw new Error('非本机监听必须配置访问令牌');
    }
    let id = selected?.id;
    if (selected) {
      // Do not silently modify a credential shared with other channels.
      const other = data.instances.some((i) => i.id !== inst.id && i.platform_binding?.connectionId === selected.id);
      const changed = http.trim() !== selected.baseUrl || ws.trim() !== String(selected.config.wsUrl ?? '') || !!token.trim() || clearToken;
      if (other && changed) throw new Error('该凭据被其他渠道使用，请创建独立连接');
      if (changed) {
        await api.put(`/connections/${selected.id}`, {
          expectedVersion: selected.version, baseUrl: http.trim(),
          config: { ...selected.config, wsUrl: ws.trim() },
          ...(token.trim() ? { secret: token.trim(), authType: 'bearer' } : {}),
          ...(clearToken ? { clearSecret: true, authType: 'none' } : {}),
        });
      }
    } else {
      // Unique, non-secret identifier; user never has to copy a UUID.
      const key = `qq-${inst.id.slice(0, 24)}-${Date.now().toString(36)}`;
      const conn = await api.post<ConnectionDTO>('/connections', {
        connectionKey: key, displayName: `${inst.display_name} OneBot`, kind: 'channel', adapter: 'platform_credential',
        baseUrl: http.trim(), authType: token.trim() ? 'bearer' : 'none', secret: token.trim() || undefined,
        declaredCapabilities: ['channel.qq'], config: { wsUrl: ws.trim() },
        dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: true }, enabled: true,
      });
      id = conn.id;
      setConnectionId(id); // if attaching fails, allow reusing this saved credential instead of creating another.
    }
    setToken(''); setClearToken(false);
    if (existingId !== id) {
      await api.put(`/plugins/instances/${inst.id}`, {
        expectedVersion: versioned.version,
        platformBinding: { ...versioned.platformBinding, connectionId: id },
      });
    }
    setNotice(inst.enabled ? '连接已保存并绑定。请重启插件应用新的凭据，然后实际测试。' : '连接已保存并绑定。启用前仍需通过预检。');
  });
  const identities = data.identities.filter((i) => i.plugin_instance_id === inst.id);
  return <div className="space-y-4">
    <ErrorText error={err ? new Error(err) : null} />
    {notice && <p role="status" className="rounded-lg bg-emerald-50 p-3 text-sm text-emerald-800">{notice}</p>}
    {isQQ && !hideCredentials && <Card className="space-y-3">
      <div className="flex items-center justify-between gap-2"><h3 className="font-semibold">OneBot 连接</h3><Badge tone={existing ? 'green' : 'amber'}>{existing ? '凭据已绑定' : '待连接'}</Badge></div>
      {available.length > 0 && <Field label="连接凭据"><Select value={connectionId} onChange={(e) => select(e.target.value)} disabled={!!busy}>
        <option value="">新建连接</option>{available.map(c => <option key={c.id} value={c.id}>{c.displayName}</option>)}
      </Select></Field>}
      <Field label="OneBot HTTP 地址" hint="用于发送消息。填写 OneBot 服务在 pilgrim 宿主网络中实际可达的地址。"><Input value={http} onChange={(e) => setHttp(e.target.value)} placeholder="http://127.0.0.1:3000" disabled={!!busy} /></Field>
      <Field label="Access Token" hint={selected?.hasSecret ? '已保存，留空保持不变' : '如 OneBot 配置了令牌，请填写相同的值'}><Input type="password" autoComplete="new-password" value={token} onChange={(e) => setToken(e.target.value)} disabled={!!busy} /></Field>
      {selected?.hasSecret && <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={clearToken} onChange={(e) => setClearToken(e.target.checked)} disabled={!!busy}/>清除已保存令牌</label>}
      <div className="rounded-xl bg-slate-50 p-3 text-xs leading-6 text-slate-700">
        <div className="font-medium">在 OneBot 中配置反向 WebSocket</div>
        <div>连接 pilgrim 的实际可达主机，端口 <strong>{listenPort}</strong>，路径 <code>{reversePath}</code>。</div>
        <div>当前监听地址：{listenHost}。如跨容器或跨设备，请在下方插件高级配置及部署网络中正确映射端口。</div>
        <details><summary className="cursor-pointer">反向地址参考（可选）</summary><Input aria-label="反向 WebSocket 地址参考" value={ws} onChange={(e) => setWs(e.target.value)} placeholder={`ws://pilgrim-host:${listenPort}${reversePath}`} disabled={!!busy}/><p>此字段是连接参考；实际监听由插件端口和路径决定。</p></details>
      </div>
      <Button loading={busy === 'credential'} disabled={!!busy || !http.trim()} onClick={() => void saveCredential()}>保存并绑定连接</Button>
    </Card>}
    {channel === 'bilibili' && <InfoBanner tone="amber">B站扫码登录已迁移到插件中心「B站」插件详情；此处保留的是旧渠道连接兼容入口，不代表真实平台写入能力。</InfoBanner>}
    <Card className="space-y-3">
      <h3 className="font-semibold">绑定伙伴与账号</h3>
      {currentBinding && <div className="text-xs text-emerald-700">当前已绑定伙伴：{agents.find((a) => a.id === currentBinding.agent_id)?.name ?? agents.find((a) => a.id === currentBinding.agent_id)?.displayName ?? '已绑定'}</div>}
      <Field label="选择伙伴"><Select value={agentId} onChange={(e) => setAgentId(e.target.value)} disabled={!!busy}><option value="">请选择</option>{agents.map(a => <option key={a.id} value={a.id}>{a.displayName ?? a.display_name ?? a.name ?? a.id}</option>)}</Select></Field>
      <details><summary className="cursor-pointer text-sm text-slate-600">高级：渠道标识</summary><Field label="渠道标识"><Input value={channelKey} onChange={(e) => setChannelKey(e.target.value)} disabled={!!busy}/></Field></details>
      <Button loading={busy === 'binding'} disabled={!!busy || !agentId || !channelKey.trim()} onClick={() => {
        if (data.bindings.some(b => b.channel_key === channelKey.trim() && b.plugin_instance_id !== inst.id) && !window.confirm('此渠道标识已被其他实例使用，确认重新绑定？')) return;
        void run('binding', async () => { await api.put('/channels/bindings', { pluginInstanceId: inst.id, agentId, channelKey: channelKey.trim(), enabled: true }); setNotice('伙伴绑定已保存'); });
      }}>保存伙伴绑定</Button>
      <div className="border-t border-slate-100 pt-3">
        <Field label={isQQ ? '你的 QQ 号' : '你的平台用户 ID'} hint="绑定到当前登录用户，并沿用同一条长期主对话。"><Input value={externalUser} onChange={(e) => setExternalUser(e.target.value)} inputMode={isQQ ? 'numeric' : 'text'} placeholder={isQQ ? '请输入自己的 QQ 号' : '请输入用户 ID'} disabled={!!busy}/></Field>
        <div className="mt-2"><Button loading={busy === 'identity'} disabled={!!busy || !externalUser.trim() || (isQQ && !/^\d+$/.test(externalUser.trim()))} onClick={() => void run('identity', async () => {
          await api.post('/channels/identities', { pluginInstanceId: inst.id, externalUserId: externalUser.trim() });
          setExternalUser(''); setNotice('账号已绑定');
        })}>绑定我的账号</Button></div>
      </div>
      {identities.map(i => <div key={i.id} className="flex items-center justify-between gap-2 rounded-lg bg-slate-50 p-2 text-sm"><span className="break-all">{i.external_user_id} · {i.user_name ?? '已绑定用户'}</span><Button variant="secondary" disabled={!!busy} onClick={() => {
        if (window.confirm('确认解除该账号绑定？')) void run('unbind', async () => { await api.del(`/channels/identities/${i.id}`); setNotice('已解除绑定'); });
      }}>解除</Button></div>)}
    </Card>
    <details className="rounded-xl border border-slate-200 bg-white p-3 space-y-3">
      <summary className="cursor-pointer font-medium text-slate-700">连接诊断与测试</summary>
      <p className="text-xs text-slate-600">配置保存不等于平台已连接。真实测试发送可能触发外部消息，仍由服务端权限检查。</p>
      {isQQ && <div className="space-y-2">
        <Field label="会话类型"><Select value={testType} onChange={e => setTestType(e.target.value)}><option value="private">私聊</option><option value="group">群聊</option></Select></Field>
        <Field label="目标 QQ 号或群号"><Input value={testTarget} onChange={e => setTestTarget(e.target.value)} placeholder="请输入目标号码"/></Field>
        <Field label="测试消息"><Input value={testText} onChange={e => setTestText(e.target.value)}/></Field>
        <Button loading={busy === 'test'} disabled={!!busy || !/^\d+$/.test(testTarget.trim()) || !testText.trim()} onClick={() => {
          if (!window.confirm(`确认向 ${testType === 'private' ? 'QQ' : '群'} ${testTarget.trim()} 发送测试消息？`)) return;
          void run('test', async () => {
            const r = await api.post<{ok: boolean; errorCode?: string; externalMessageId?: string} >('/channels/test-send', { pluginInstanceId: inst.id, externalConversationId: `${testType}:${testTarget.trim()}`, conversationType: testType, text: testText.trim() });
            if (!r.ok) throw new Error(`测试发送失败：${r.errorCode ?? '未知错误'}`);
            setNotice('服务端报告测试发送成功；请在 QQ 检查实际接收。');
          });
        }}>测试发送</Button>
      </div>}
      <h4 className="text-sm font-medium">外部线程引用</h4>
      {data.references.filter(r => r.plugin_instance_id === inst.id).map(r => <div key={r.id} className="break-all text-xs">{r.external_conversation_id} · {r.last_seen_at ?? '—'}</div>)}
      <h4 className="text-sm font-medium">投递回执</h4>
      {data.receipts.filter(r => r.plugin_instance_id === inst.id).map(r => <div key={r.id} className="break-all text-xs"><Badge tone={r.status === 'sent' ? 'green' : r.status === 'failed' || r.status === 'unknown' ? 'red' : 'gray'}>{r.status}</Badge> {r.external_conversation_id} · {r.error_code ?? r.updated_at}{r.status === 'unknown' && ' · 结果未知，请人工核实'}</div>)}
    </details>
  </div>;
}

/** One shared channel configuration component for plugin details and the legacy /channels route. */
export function ChannelConnectionPanel({ pluginId, hideCredentials = false }: { pluginId?: string; hideCredentials?: boolean }) {
  const qc = useQueryClient();
  const overview = useQuery({ queryKey: ['channel-overview'], queryFn: () => api.get<Overview>('/channels/overview') });
  const agents = useQuery({ queryKey: ['agents'], queryFn: () => api.get<{items: Agent[]}>('/agents?includeArchived=true') });
  const plugins = useQuery({ queryKey: ['plugins'], queryFn: () => api.get<{instances: VersionedInstance[]}>('/plugins') });
  const connections = useQuery({ queryKey: ['connections'], queryFn: () => api.get<{items: ConnectionDTO[]}>('/connections') });
  const list = (overview.data?.instances ?? []).filter(i => i.trust_level === 'first_party' && (!pluginId || i.manifest.id === pluginId));
  const [id, setId] = useState('');
  useEffect(() => { if (!list.some(i => i.id === id)) setId(list[0]?.id ?? ''); }, [id, list]);
  const reload = () => Promise.all([qc.invalidateQueries({queryKey: ['channel-overview']}), qc.invalidateQueries({queryKey: ['plugins']}), qc.invalidateQueries({queryKey: ['connections']})]);
  if (overview.isError || agents.isError || plugins.isError || connections.isError) return <ErrorText error={overview.error ?? agents.error ?? plugins.error ?? connections.error}/>;
  if (overview.isLoading || agents.isLoading || plugins.isLoading || connections.isLoading) return <Spinner text="加载连接配置…"/>;
  if (!list.length) return <InfoBanner tone="gray">请先安装插件并创建实例。</InfoBanner>;
  const inst = list.find(i => i.id === id);
  const versioned = plugins.data?.instances.find(i => i.id === id);
  return <div className="space-y-3">
    {list.length > 1 && <Field label="选择插件实例"><Select value={id} onChange={e => setId(e.target.value)}>{list.map(i => <option key={i.id} value={i.id}>{i.display_name}</option>)}</Select></Field>}
    {inst && versioned && overview.data && <ChannelEditor key={id} inst={inst} versioned={versioned} data={overview.data} agents={(agents.data?.items ?? []).filter(a => !a.isArchived)} connections={connections.data?.items ?? []} hideCredentials={hideCredentials} reload={reload}/>}
  </div>;
}

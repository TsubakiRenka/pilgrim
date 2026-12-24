import type { ConnectionDTO } from '@pilgrim/contracts';
import { LoginQr } from './LoginQr';
import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { Badge, Button, Field, InfoBanner, Input, Select } from './ui';

interface PluginInstanceLike {
  id: string;
  version: number;
  displayName?: string;
  config?: Record<string, unknown>;
  platformBinding?: Record<string, unknown>;
  enabled?: boolean;
}

const MODE_OPTIONS: Array<{ value: string; label: string; hint: string }> = [
  { value: 'close', label: '关闭', hint: '不接收也不回复群消息' },
  { value: 'mention', label: '仅被提及时回复', hint: '只处理真实 @ 或引用她的消息，仍受权限约束' },
  { value: 'natural', label: '自然参与', hint: '平时旁听，遇到感兴趣的话题可以插话' },
  { value: 'active', label: '积极参与', hint: '更主动地参与群聊' },
  { value: 'listen', label: '仅旁听', hint: '允许观察，不主动发言' },
];

interface ChannelOverviewShape {
  instances: Array<{ id: string; platform_binding?: Record<string, unknown> }>;
  bindings: Array<{ id: string; channel_key: string; agent_id: string; plugin_instance_id: string | null; enabled: boolean }>;
  identities: Array<{ id: string; plugin_instance_id: string; external_user_id: string; user_name?: string | null; user_id: string }>;
}
interface AgentItem { id: string; name?: string; displayName?: string; display_name?: string; isArchived?: boolean }
interface OneBotFriend { userId: string; nickname: string; remark: string }
interface OneBotGroup { groupId: string; groupName: string; memberCount: number | null; maxMemberCount: number | null }
interface OneBotListResponse<T> { ok: boolean; status: string; items: T[]; errorCode?: string; message?: string }
interface QqConnectionGuideShape {
  listenHost: string; listenPort: number; wsPath: string;
  candidates: Array<{ label: string; url: string; scope: string }>;
  publicUrl: string | null;
  tls: { direct: string; reverseProxyWss: boolean; note: string };
  tokenRequired: boolean; tokenConfigured: boolean; note: string;
}

function errText(e: unknown) { return e instanceof Error ? e.message : '操作失败'; }

export function QqGroupPanel({ instance, onSaved }: { instance: PluginInstanceLike; onSaved?: () => Promise<unknown> }) {
  const instanceId = instance.id;
  const [status, setStatus] = useState<Record<string, unknown> | null>(null);
  const [groups, setGroups] = useState<Array<Record<string, unknown>>>([]);
  const [blocks, setBlocks] = useState<Array<Record<string, unknown>>>([]);
  const [connections, setConnections] = useState<ConnectionDTO[] | null>(null);
  const [overview, setOverview] = useState<ChannelOverviewShape | null>(null);
  const [agents, setAgents] = useState<AgentItem[]>([]);

  const [wsHost, setWsHost] = useState(String(instance.config?.listenHost ?? '127.0.0.1'));
  const [wsPort, setWsPort] = useState(String(instance.config?.listenPort ?? 8090));
  const [wsPath, setWsPath] = useState(String(instance.config?.wsPath ?? '/onebot/v11/ws'));
  const [selfId, setSelfId] = useState(String(instance.config?.selfId ?? ''));

  const [selectedConnId, setSelectedConnId] = useState('');
  const [connectionInitialized, setConnectionInitialized] = useState(false);
  const [httpUrl, setHttpUrl] = useState('');
  const [wsUrl, setWsUrl] = useState('');
  const [token, setToken] = useState('');
  const [testResult, setTestResult] = useState<Record<string, unknown> | null>(null);

  const [companionId, setCompanionId] = useState('');
  const [ownerQq, setOwnerQq] = useState('');
  const [friends, setFriends] = useState<OneBotFriend[] | null>(null);
  const [friendsError, setFriendsError] = useState<string | null>(null);

  const [availableGroups, setAvailableGroups] = useState<OneBotGroup[] | null>(null);
  const [groupsFetchError, setGroupsFetchError] = useState<string | null>(null);

  const [groupId, setGroupId] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [mode, setMode] = useState('natural');
  const [allowContinuation, setAllowContinuation] = useState(true);
  const [allowProactive, setAllowProactive] = useState(false);
  const [blockUser, setBlockUser] = useState('');
  const [blockReason, setBlockReason] = useState('');
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState('');

  const boundConnectionId = typeof instance.platformBinding?.connectionId === 'string' ? instance.platformBinding.connectionId : '';

  const loadStatus = async () => {
    const [s, g, b] = await Promise.all([
      api.get<Record<string, unknown>>(`/plugins/instances/${instanceId}/qq/status`),
      api.get<{ items: Array<Record<string, unknown>> }>(`/plugins/instances/${instanceId}/qq/groups`),
      api.get<{ items: Array<Record<string, unknown>> }>(`/plugins/instances/${instanceId}/qq/blocks`),
    ]);
    setStatus(s); setGroups(g.items ?? []); setBlocks(b.items ?? []);
  };
  const loadChannelData = async () => {
    const [connectionsRes, overviewRes, agentsRes] = await Promise.all([
      api.get<{ items: ConnectionDTO[] }>('/connections'),
      api.get<ChannelOverviewShape>('/channels/overview'),
      api.get<{ items: AgentItem[] }>('/agents?includeArchived=true'),
    ]);
    setConnections(connectionsRes.items ?? []);
    setOverview(overviewRes);
    setAgents((agentsRes.items ?? []).filter((a) => !a.isArchived));
  };

  useEffect(() => {
    void loadStatus().catch((e) => setErr(errText(e)));
    void loadChannelData().catch((e) => setErr(errText(e)));
    /* eslint-disable-next-line react-hooks/exhaustive-deps */
  }, [instanceId]);

  useEffect(() => {
    if (connections === null || connectionInitialized) return;
    const bound = connections.find((c) => c.id === boundConnectionId) ?? null;
    if (bound) {
      setSelectedConnId(bound.id);
      setHttpUrl(bound.baseUrl ?? '');
      setWsUrl(typeof bound.config.wsUrl === 'string' ? bound.config.wsUrl : '');
    }
    setConnectionInitialized(true);
  }, [connections, boundConnectionId, connectionInitialized]);

  useEffect(() => {
    if (!overview) return;
    const binding = overview.bindings.find((b) => b.plugin_instance_id === instanceId && b.enabled);
    const nextAgent = binding?.agent_id ?? (agents.length === 1 ? agents[0]!.id : '');
    setCompanionId((prev) => prev || nextAgent);
    const boundOwner = overview.identities.find((i) => i.plugin_instance_id === instanceId);
    setOwnerQq((prev) => prev || boundOwner?.external_user_id || '');
  }, [overview, agents, instanceId]);

  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key); setErr(null); setNotice('');
    try { await fn(); await loadStatus(); }
    catch (e) { setErr(errText(e)); }
    finally { setBusy(''); }
  };

  const latestInstance = async () => {
    const latest = await api.get<{ instances: Array<{ id: string; version: number; config?: Record<string, unknown>; platformBinding?: Record<string, unknown> }> }>('/plugins');
    return latest.instances.find((i) => i.id === instanceId) ?? null;
  };

  const saveListenConfig = () => run('ws-config', async () => {
    const port = Number(wsPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('反向监听端口须为 1–65535 的整数');
    if (!wsPath.trim().startsWith('/')) throw new Error('反向连接路径须以 / 开头');
    if (selfId.trim() && !/^\d{5,15}$/.test(selfId.trim())) throw new Error('机器人 QQ 号须为 5–15 位数字');
    const fresh = await latestInstance();
    if (!fresh) throw new Error('未能读取插件实例，请刷新重试');
    await api.put(`/plugins/instances/${instanceId}`, {
      expectedVersion: fresh.version,
      config: {
        ...(fresh.config ?? {}),
        listenHost: wsHost.trim() || '127.0.0.1',
        listenPort: port,
        wsPath: wsPath.trim(),
        selfId: selfId.trim(),
      },
    });
    setNotice('监听地址与机器人 QQ 号已保存；运行中的插件会应用新监听配置。');
    await onSaved?.();
  });

  const selectConnection = (id: string) => {
    setSelectedConnId(id);
    const c = connections?.find((item) => item.id === id);
    if (c) {
      setHttpUrl(c.baseUrl ?? '');
      setWsUrl(typeof c.config.wsUrl === 'string' ? c.config.wsUrl : '');
    } else {
      setHttpUrl(''); setWsUrl('');
    }
    setToken('');
  };

  const doTestConnection = async (): Promise<Record<string, unknown>> => {
    const res = await api.post<Record<string, unknown>>(`/plugins/instances/${instanceId}/qq/onebot/test`);
    setTestResult(res);
    return res;
  };

  const saveCredentialAndTest = () => run('credential', async () => {
    const http = httpUrl.trim();
    if (!http) throw new Error('请填写 OneBot HTTP 地址');
    if (!/^https?:\/\//i.test(http)) throw new Error('OneBot HTTP 地址须以 http:// 或 https:// 开头');
    if (wsUrl.trim() && !/^wss?:\/\//i.test(wsUrl.trim())) throw new Error('反向地址须以 ws:// 或 wss:// 开头');
    const existing = connections?.find((c) => c.id === selectedConnId && c.id) ?? null;
    let targetConnectionId = existing?.id ?? '';
    if (!token.trim() && !(existing?.hasSecret)) throw new Error('OneBot 反向 WebSocket 必须配置访问令牌；请填写 Access Token');
    if (existing?.hasSecret) {
      const other = overview?.instances.some((i) => i.id !== instanceId && i.platform_binding?.connectionId === existing.id);
      const changed = http !== existing.baseUrl || wsUrl.trim() !== String(existing.config.wsUrl ?? '') || Boolean(token.trim());
      if (other && changed) throw new Error('该连接被其他渠道使用，请创建独立连接');
      if (changed) {
        await api.put(`/connections/${existing.id}`, {
          expectedVersion: existing.version,
          baseUrl: http,
          config: { ...existing.config, wsUrl: wsUrl.trim() },
          ...(token.trim() ? { secret: token.trim(), authType: 'bearer' } : {}),
        });
      }
    } else {
      const conn = await api.post<ConnectionDTO>('/connections', {
        connectionKey: `qq-${instanceId.slice(0, 24)}-${Date.now().toString(36)}`,
        displayName: `${instance.displayName ?? 'QQ插件'} OneBot`,
        kind: 'channel',
        adapter: 'platform_credential',
        baseUrl: http,
        authType: 'bearer',
        secret: token.trim(),
        declaredCapabilities: ['channel.qq'],
        config: { wsUrl: wsUrl.trim() },
        dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: true },
        enabled: true,
      });
      targetConnectionId = conn.id;
      setSelectedConnId(conn.id);
    }
    if (!targetConnectionId) throw new Error('连接凭据未创建成功，请重试');
    const fresh = await latestInstance();
    if (!fresh) throw new Error('未能读取插件实例，请刷新重试');
    const freshConnList = await api.get<{ items: ConnectionDTO[] }>('/connections');
    const latestConn = freshConnList.items.find((c) => c.id === targetConnectionId);
    if (!latestConn) throw new Error('连接凭据保存后未能读取，请刷新重试');
    await api.put(`/plugins/instances/${instanceId}`, {
      expectedVersion: fresh.version,
      platformBinding: { ...(fresh.platformBinding ?? {}), connectionId: latestConn.id },
    });
    setToken('');
    await loadChannelData();
    await onSaved?.();
    const res = await doTestConnection();
    if (res.ok) {
      const bot = (res.bot ?? {}) as Record<string, unknown>;
      const mismatch = res.selfIdMatches === false;
      setNotice(
        mismatch
          ? '连接已保存且 OneBot 返回了机器人账号，但与配置的机器人 QQ 不一致，请核对后再启用。'
          : `连接已保存并验证到 OneBot 机器人账号 ${String(bot.nickname ?? '')}（${String(bot.userId ?? '')}）。`,
      );
    } else {
      setNotice('连接配置已保存；OneBot 真实连接测试尚未通过，请根据下方结果检查地址、令牌或 OneBot 服务。');
    }
  });

  const applyBotSelfId = () => run('self-id', async () => {
    const bot = (testResult?.bot ?? {}) as Record<string, unknown>;
    const userId = String(bot.userId ?? '');
    if (!userId) throw new Error('请先成功测试连接读取机器人 QQ 号');
    const fresh = await latestInstance();
    if (!fresh) throw new Error('未能读取插件实例，请刷新重试');
    await api.put(`/plugins/instances/${instanceId}`, {
      expectedVersion: fresh.version,
      config: { ...(fresh.config ?? {}), selfId: userId },
    });
    setSelfId(userId);
    setTestResult((prev) => ({ ...(prev ?? {}), selfIdMatches: true, configuredSelfId: userId }));
    setNotice(`已将机器人 QQ 号设为 ${userId}。`);
    await onSaved?.();
  });

  const testConnection = () => run('test', async () => {
    const res = await doTestConnection();
    if (res.ok) {
      const bot = (res.bot ?? {}) as Record<string, unknown>;
      setNotice(`OneBot 连接成功：机器人 ${String(bot.nickname ?? '')}（${String(bot.userId ?? '')}）。`);
    }
  });

  const fetchFriends = () => run('friends', async () => {
    setFriends(null); setFriendsError(null);
    const res = await api.get<OneBotListResponse<OneBotFriend>>(`/plugins/instances/${instanceId}/qq/onebot/friends`);
    if (!res.ok) {
      setFriendsError(`${res.message ?? '读取好友列表失败'}${res.errorCode ? `（${res.errorCode}）` : ''}`);
      setFriends([]);
      return;
    }
    setFriends(res.items);
    setNotice(res.items.length ? `已从 OneBot 读取 ${res.items.length} 位好友，可选择主人 QQ。` : 'OneBot 返回的好友列表为空，可手动填写主人 QQ。');
  });

  const saveCompanionBinding = () => run('binding', async () => {
    if (!companionId) throw new Error('请选择要绑定的伙伴');
    const channelKey = `qq:${String(instance.config?.accountKey || 'main')}`;
    await api.put('/channels/bindings', { pluginInstanceId: instanceId, agentId: companionId, channelKey, enabled: true });
    setNotice('伙伴绑定已保存。');
    await loadChannelData();
    await onSaved?.();
  });

  const bindOwner = () => run('identity', async () => {
    const qq = ownerQq.trim();
    if (!/^\d{5,15}$/.test(qq)) throw new Error('主人 QQ 号须为 5–15 位数字');
    await api.post('/channels/identities', { pluginInstanceId: instanceId, externalUserId: qq });
    setNotice('主人 QQ 已绑定；未绑定账号默认不会进入你的长期主对话。');
    await loadChannelData();
    await onSaved?.();
  });

  const unbindIdentity = (identityId: string) => run(`unbind-${identityId}`, async () => {
    if (!window.confirm('确认解除该 QQ 账号与你的绑定？')) return;
    await api.del(`/channels/identities/${identityId}`);
    setOwnerQq('');
    setNotice('已解除主人 QQ 绑定。');
    await loadChannelData();
    await onSaved?.();
  });

  const fetchAvailableGroups = () => run('fetch-groups', async () => {
    setAvailableGroups(null); setGroupsFetchError(null);
    const res = await api.get<OneBotListResponse<OneBotGroup>>(`/plugins/instances/${instanceId}/qq/onebot/groups`);
    if (!res.ok) {
      setGroupsFetchError(`${res.message ?? '读取群列表失败'}${res.errorCode ? `（${res.errorCode}）` : ''}`);
      setAvailableGroups([]);
      return;
    }
    setAvailableGroups(res.items);
    setNotice(res.items.length ? `已从 OneBot 读取 ${res.items.length} 个群，可选择后授权。` : 'OneBot 返回的群列表为空；可在下方手动填写群号。');
  });

  const pickAvailableGroup = (gid: string) => {
    const group = availableGroups?.find((g) => g.groupId === gid);
    if (!group) return;
    setGroupId(group.groupId);
    setDisplayName(group.groupName);
  };

  const saveGroup = (targetGroupId: string, payload: Record<string, unknown>, key: string) => run(key, async () => {
    if (!/^\d{5,15}$/.test(targetGroupId.trim())) throw new Error('请填写 5–15 位 QQ 群号');
    await api.put(`/plugins/instances/${instanceId}/qq/groups/${encodeURIComponent(targetGroupId.trim())}`, payload);
    setNotice('群设置已保存。未授权群不会产生落库、媒体下载或模型调用。');
    setGroupId(''); setDisplayName('');
  });
  const addNewGroup = () => saveGroup(groupId, {
    displayName: displayName.trim() || null, enabled: true, mode,
    allowNaturalContinuation: allowContinuation, allowProactiveTopic: allowProactive, allowVoice: false,
  }, 'add-group');

  const connection = (status?.account as Record<string, unknown> | undefined) ?? {};
  const health = (status?.health as Record<string, unknown> | undefined) ?? {};
  const conn = (status?.connection as Record<string, unknown> | undefined) ?? {};
  const guide = (status?.connectionGuide as QqConnectionGuideShape | undefined) ?? null;
  const candidates = guide?.candidates?.length
    ? guide.candidates
    : (Array.isArray(conn.candidates) ? conn.candidates as QqConnectionGuideShape['candidates'] : []);
  const connected = health.connectionState === 'onebot_connected';
  const boundOwner = overview?.identities.find((i) => i.plugin_instance_id === instanceId) ?? null;
  const boundCompanion = overview?.bindings.find((b) => b.plugin_instance_id === instanceId && b.enabled) ?? null;
  const selectedConnection = connections?.find((c) => c.id === selectedConnId) ?? null;
  const connectionChoices = (connections ?? []).filter((c) => c.kind === 'channel' && c.adapter === 'platform_credential' && c.declaredCapabilities.includes('channel.qq'));

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard?.writeText(text);
      setNotice(`已复制${label}。`);
    } catch {
      setNotice('当前浏览器不允许自动复制，请手动选择地址文本复制。');
    }
  };

  return (
    <div className="space-y-4" data-testid="qq-group-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-sm font-semibold text-slate-900">QQ 连接与群聊</div>
          <div className="text-xs text-slate-500">先连接 OneBot、绑定主人与伙伴，再选择她可以参与的群聊。群聊与私聊相互隔离。</div>
        </div>
        <Badge tone={connected ? 'green' : status?.enabled ? 'amber' : 'gray'}>
          {connected ? '已连接 OneBot' : status?.enabled ? '等待 OneBot 连接' : '插件未启用'}
        </Badge>
      </div>

      <div className="grid gap-2 text-xs text-slate-600 md:grid-cols-2">
        <div>账号：{connection.configuredSelfId ? `机器人 QQ ${String(connection.configuredSelfId)}` : '未填写机器人 QQ 号'} · 真实账号未端到端验证（以 OneBot 实际回执为准）</div>
        <div>真实文字/引用收发：依赖真实 OneBot 网关与回执，当前环境未验证</div>
        <div>QQ 空间/语音：仅草稿或未开放，不显示为已实现能力</div>
        <div>主人绑定：{boundOwner ? `${boundOwner.external_user_id}（${boundOwner.user_name ?? '已绑定'}）` : '未绑定'} · 伙伴：{boundCompanion ? (agents.find((a) => a.id === boundCompanion.agent_id)?.name ?? boundCompanion.agent_id.slice(0, 8)) : '未绑定'}</div>
      </div>
      <InfoBanner tone="amber">未授权群不接收、不落库、不下载媒体、不调用模型；真实平台端到端未验证前不能把本地测试当真实成功。</InfoBanner>
      {err && <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">{err}</div>}
      {notice && <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">{notice}</div>}

      <details open={!connected || !boundOwner || !boundCompanion} className="rounded-lg border border-slate-200 p-3" data-testid="qq-connection-wizard">
        <summary className="cursor-pointer text-sm font-semibold text-slate-800">首次连接向导（OneBot 地址、认证、机器人、主人与伙伴）</summary>
        <div className="mt-3 space-y-4">

          <section className="space-y-2" aria-label="第一步 OneBot 反向连接地址">
            <div className="text-xs font-semibold text-slate-800">1. 在 OneBot 端配置反向 WebSocket</div>
            <div className="rounded-lg bg-slate-50 p-2.5 text-xs leading-6 text-slate-700">
              <div>
                {status
                  ? `连接方向：由 OneBot 主动连接到 pilgrim 的反向 WebSocket。监听：${String(conn.listenHost ?? '127.0.0.1')}:${String(conn.listenPort ?? 8090)} · 路径 ${String(conn.wsPath ?? '/onebot/v11/ws')}`
                  : '正在读取当前监听配置与真实连接状态…'}
              </div>
              <div className="mt-1 font-medium text-slate-800">可复制的实际地址（按当前监听配置生成）</div>
              {!status ? (
                <div className="text-slate-600">正在加载连接地址…</div>
              ) : candidates.length === 0 ? (
                <div className="text-amber-800">尚无可复制地址，请先在下方保存监听地址与端口。</div>
              ) : (
                <ul className="mt-1 space-y-1.5">
                  {candidates.map((c) => (
                    <li key={c.url} className="flex flex-wrap items-center gap-2">
                      <span className="shrink-0 text-slate-500">{c.label}：</span>
                      <code className="min-w-0 break-all rounded bg-white px-1.5 py-0.5 text-[11px] text-slate-800">{c.url}</code>
                      <button type="button" className="shrink-0 text-brand-700 underline" onClick={() => void copyText(c.url, '反向 WebSocket 地址')}>复制</button>
                    </li>
                  ))}
                </ul>
              )}
              <div className="mt-1">令牌认证：{conn.tokenConfigured ? '已保存访问令牌（OneBot 端需填相同值）' : '尚未保存访问令牌；插件拒绝无令牌启动反向 WS'}</div>
              <div className="mt-1 text-amber-800">{guide?.note ?? '当前仅监听本机回环地址时，外部 OneBot 无法直接连接；跨容器/跨设备需使用可达监听地址并发布端口。'}</div>
              <div className="mt-1">{guide?.tls?.note ?? '直接连接为 ws://；公网 wss:// 需由反向代理/隧道终止 TLS 并转发到本端口。'}</div>
            </div>
            <details className="rounded-lg border border-slate-200 p-2.5 text-xs">
              <summary className="cursor-pointer font-medium text-slate-700">调整监听地址与机器人 QQ 号</summary>
              <div className="mt-2 grid gap-2 md:grid-cols-2">
                <Field label="监听地址"><Input aria-label="OneBot 反向监听地址" value={wsHost} onChange={(e) => setWsHost(e.target.value)} placeholder="127.0.0.1 或 0.0.0.0" /></Field>
                <Field label="监听端口"><Input aria-label="反向监听端口" inputMode="numeric" value={wsPort} onChange={(e) => setWsPort(e.target.value)} /></Field>
                <Field label="路径"><Input aria-label="反向连接路径" value={wsPath} onChange={(e) => setWsPath(e.target.value)} /></Field>
                <Field label="机器人 QQ 号" hint="用于识别并忽略机器人自己的消息；可先留空，测试连接后填入。"><Input aria-label="机器人 QQ 号" value={selfId} onChange={(e) => setSelfId(e.target.value)} inputMode="numeric" placeholder="例如 123456789" /></Field>
              </div>
              <Button className="mt-2" variant="secondary" loading={busy === 'ws-config'} onClick={() => void saveListenConfig()}>保存监听设置</Button>
            </details>
          </section>

          <section className="space-y-2" aria-label="第二步 OneBot 访问连接与验证">
            <div className="text-xs font-semibold text-slate-800">2. 保存 OneBot 访问连接并验证机器人账号</div>
            <div className="grid gap-2 md:grid-cols-2">
              {connectionChoices.length > 0 && (
                <Field label="复用已有连接">
                  <Select aria-label="复用已有 OneBot 连接" value={selectedConnId} onChange={(e) => selectConnection(e.target.value)} disabled={!!busy}>
                    <option value="">新建连接</option>
                    {connectionChoices.map((c) => <option key={c.id} value={c.id}>{c.displayName}</option>)}
                  </Select>
                </Field>
              )}
              <Field label="OneBot HTTP 地址" hint="用于只读获取机器人账号、好友与群列表。填写 OneBot 在 pilgrim 网络中实际可达的地址。">
                <Input aria-label="OneBot HTTP 地址" value={httpUrl} onChange={(e) => setHttpUrl(e.target.value)} placeholder="http://127.0.0.1:3000" disabled={!!busy} />
              </Field>
              <Field label="Access Token" hint={selectedConnection?.hasSecret ? '已保存，留空保持不变；反向 WS 连接必须使用相同令牌。' : '必填；用于 OneBot HTTP 与反向 WebSocket 鉴权。'}>
                <Input aria-label="Access Token" type="password" autoComplete="new-password" value={token} onChange={(e) => setToken(e.target.value)} disabled={!!busy} />
              </Field>
              <Field label="反向地址参考（可选）" hint="仅用于记录实际映射的公网/隧道地址；真正监听由上方监听地址与端口决定。">
                <Input aria-label="反向地址参考" value={wsUrl} onChange={(e) => setWsUrl(e.target.value)} placeholder="wss://your-domain/onebot/v11/ws" disabled={!!busy} />
              </Field>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button loading={busy === 'credential'} disabled={!!busy} onClick={() => void saveCredentialAndTest()}>保存并测试连接</Button>
              <Button variant="secondary" loading={busy === 'test'} disabled={!!busy || !conn.credentialBound} onClick={() => void testConnection()}>测试已保存连接</Button>
            </div>
            {testResult && (
              <div role="status" data-testid="qq-connection-test-result" className={`rounded-lg border px-3 py-2 text-xs ${testResult.ok ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-rose-200 bg-rose-50 text-rose-800'}`}>
                {testResult.ok ? (
                  <>
                    <div>OneBot 已响应：机器人 {String(((testResult.bot as Record<string, unknown> | undefined)?.nickname) ?? '')}（{String(((testResult.bot as Record<string, unknown> | undefined)?.userId) ?? '')}）</div>
                    {testResult.selfIdMatches === false && (
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-amber-800">
                        <span>与已配置的机器人 QQ {String(testResult.configuredSelfId ?? '')} 不一致。</span>
                        <Button variant="secondary" loading={busy === 'self-id'} onClick={() => void applyBotSelfId()}>使用实际机器人 QQ</Button>
                      </div>
                    )}
                    {testResult.selfIdMatches === null && (
                      <div className="mt-1 flex flex-wrap items-center gap-2">
                        <span>尚未填写机器人 QQ 号。</span>
                        <Button variant="secondary" loading={busy === 'self-id'} onClick={() => void applyBotSelfId()}>设为机器人 QQ</Button>
                      </div>
                    )}
                  </>
                ) : (
                  <div>{String(testResult.message ?? 'OneBot 连接测试失败')}（{String(testResult.errorCode ?? testResult.status ?? '失败')}）</div>
                )}
              </div>
            )}
          </section>

          <section className="space-y-2" aria-label="第三步 绑定伙伴与主人 QQ">
            <div className="text-xs font-semibold text-slate-800">3. 绑定伙伴与主人 QQ</div>
            <div className="grid gap-2 md:grid-cols-2">
              <Field label="伙伴" hint="私聊与群聊只绑定给所选伙伴；群聊内容不会自动进入主人私聊。">
                <Select aria-label="绑定伙伴" value={companionId} onChange={(e) => setCompanionId(e.target.value)} disabled={!!busy}>
                  <option value="">请选择伙伴</option>
                  {agents.map((a) => <option key={a.id} value={a.id}>{a.displayName ?? a.display_name ?? a.name ?? a.id}</option>)}
                </Select>
              </Field>
              <div className="flex flex-wrap items-end gap-2">
                <div className="min-w-[180px] flex-1"><Field label="主人 QQ 号" hint="只绑定你自己的 QQ 号；未绑定账号默认拒绝进入长期主对话。"><Input aria-label="主人 QQ 号" value={ownerQq} onChange={(e) => setOwnerQq(e.target.value)} inputMode="numeric" placeholder="例如 123456789" disabled={!!busy} /></Field></div>
                <Button variant="secondary" loading={busy === 'friends'} disabled={!!busy || !conn.credentialBound} onClick={() => void fetchFriends()}>从 OneBot 读取好友</Button>
              </div>
            </div>
            {friendsError && <div role="alert" className="text-xs text-amber-800">{friendsError}；仍可在上方手动填写主人 QQ。</div>}
            {friends !== null && friends.length > 0 && (
              <div className="rounded-lg border border-slate-200 p-2.5 text-xs">
                <div className="mb-1 font-medium text-slate-800">OneBot 返回的真实好友列表（选择后填入主人 QQ）</div>
                <Select aria-label="从 OneBot 好友选择主人 QQ" value="" onChange={(e) => { const f = friends.find((x) => x.userId === e.target.value); if (f) setOwnerQq(f.userId); }}>
                  <option value="">选择好友…</option>
                  {friends.map((f) => <option key={f.userId} value={f.userId}>{f.remark ? `${f.remark}（${f.nickname}）` : f.nickname} · {f.userId}</option>)}
                </Select>
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="secondary" loading={busy === 'binding'} disabled={!!busy || !companionId} onClick={() => void saveCompanionBinding()}>保存伙伴绑定</Button>
              <Button variant="secondary" loading={busy === 'identity'} disabled={!!busy || !ownerQq.trim()} onClick={() => void bindOwner()}>绑定主人 QQ</Button>
            </div>
            {(overview?.identities ?? []).filter((i) => i.plugin_instance_id === instanceId).map((i) => (
              <div key={i.id} className="flex items-center justify-between gap-2 rounded-lg bg-slate-50 p-2 text-xs">
                <span className="break-all">已绑定主人：{i.external_user_id} · {i.user_name ?? '当前账户'}</span>
                <Button variant="secondary" loading={busy === `unbind-${i.id}`} onClick={() => void unbindIdentity(i.id)}>解除</Button>
              </div>
            ))}
          </section>
        </div>
      </details>

      <section className="rounded-lg border border-slate-200 p-2.5" aria-label="授权 QQ 群">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-xs font-semibold text-slate-800">4. 授权新的 QQ 群（默认自然参与，可随时关闭）</div>
          <Button variant="secondary" loading={busy === 'fetch-groups'} disabled={!!busy || !conn.credentialBound} onClick={() => void fetchAvailableGroups()}>从 OneBot 获取群列表</Button>
        </div>
        {groupsFetchError && <div role="alert" className="mt-2 text-xs text-amber-800">{groupsFetchError}；可在下方手动填写群号与备注。</div>}
        {availableGroups !== null && (
          availableGroups.length > 0 ? (
            <div className="mt-2 rounded-lg border border-slate-200 bg-slate-50 p-2.5 text-xs">
              <div className="mb-1 font-medium text-slate-800">OneBot 返回的真实群列表</div>
              <Select aria-label="从 OneBot 群列表选择群" value="" onChange={(e) => pickAvailableGroup(e.target.value)}>
                <option value="">选择群并填入下方…</option>
                {availableGroups.map((g) => (
                  <option key={g.groupId} value={g.groupId}>
                    {g.groupName || '未命名群'}（{g.groupId}{g.memberCount !== null ? ` · ${g.memberCount} 人` : ''}）
                  </option>
                ))}
              </Select>
            </div>
          ) : (
            <div className="mt-2 text-xs text-slate-500">OneBot 没有返回可用群列表，请手动填写群号。</div>
          )
        )}
        <div className="mt-2 grid gap-2 md:grid-cols-2">
          <Field label="QQ 群号"><Input aria-label="新授权 QQ 群号" value={groupId} onChange={(e) => setGroupId(e.target.value)} placeholder="例如 123456789" /></Field>
          <Field label="群备注（可选）"><Input aria-label="QQ 群备注" value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="例如 摄影交流群" /></Field>
          <Field label="群模式"><Select aria-label="新授权群模式" value={mode} onChange={(e) => setMode(e.target.value)}>{MODE_OPTIONS.filter((m) => m.value !== 'close').map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}</Select></Field>
          <div className="flex flex-wrap items-end gap-3 text-xs text-slate-700">
            <label className="inline-flex items-center gap-1"><input type="checkbox" checked={allowContinuation} onChange={(e) => setAllowContinuation(e.target.checked)} /> 允许自然接续</label>
            <label className="inline-flex items-center gap-1"><input type="checkbox" checked={allowProactive} onChange={(e) => setAllowProactive(e.target.checked)} /> 主动开新话题（默认关）</label>
            <label className="inline-flex items-center gap-1 text-slate-500"><input type="checkbox" disabled checked={false} /> 群语音（暂未开放）</label>
          </div>
        </div>
        <Button className="mt-2" loading={busy === 'add-group'} onClick={() => void addNewGroup()}>授权并保存群设置</Button>
      </section>

      {groups.length === 0 ? (
        <div className="text-xs text-slate-500">尚未授权任何群。未授权群默认全部关闭。</div>
      ) : (
        <div className="space-y-2">
          {groups.map((g) => {
            const gid = String(g.groupId ?? '');
            const current = String(g.mode ?? 'natural');
            return (
              <div key={gid} className="rounded-lg border border-slate-200 p-2.5" data-testid={`qq-group-${gid}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs font-medium text-slate-900">{String(g.displayName ?? '')} {gid}</div>
                  <Badge tone={g.enabled && current !== 'close' ? 'green' : 'gray'}>{g.enabled && current !== 'close' ? '已授权' : '已关闭'}</Badge>
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <Select aria-label={`群 ${gid} 模式`} className="w-auto" defaultValue={current} id={`qq-mode-${gid}`}>
                    {MODE_OPTIONS.map((m) => <option key={m.value} value={m.value}>{m.label} · {m.hint}</option>)}
                  </Select>
                  <Button variant="secondary" loading={busy === `save-${gid}`} onClick={() => {
                    const el = document.getElementById(`qq-mode-${gid}`) as HTMLSelectElement | null;
                    const nextMode = el?.value ?? current;
                    void saveGroup(gid, { displayName: g.displayName ?? null, enabled: nextMode !== 'close', mode: nextMode, expectedVersion: Number(g.version ?? 1), allowVoice: false }, `save-${gid}`);
                  }}>保存</Button>
                  <Button variant="secondary" loading={busy === `del-${gid}`} onClick={() => void run(`del-${gid}`, async () => {
                    await api.del(`/plugins/instances/${instanceId}/qq/groups/${encodeURIComponent(gid)}`);
                    setNotice('已关闭该群授权；后续消息不会落库或触发模型。');
                  })}>关闭授权</Button>
                </div>
              </div>
            );
          })}
        </div>
      )}
      <details className="rounded-lg border border-slate-200 p-2.5 text-xs">
        <summary className="cursor-pointer font-medium text-slate-700">拉黑用户（冷处理，不落库）</summary>
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <Field label="QQ 号"><Input aria-label="拉黑 QQ 号" value={blockUser} onChange={(e) => setBlockUser(e.target.value)} placeholder="例如 10001" /></Field>
          <Field label="原因（可选）"><Input aria-label="拉黑原因" value={blockReason} onChange={(e) => setBlockReason(e.target.value)} /></Field>
          <Button variant="secondary" onClick={() => void run('add-block', async () => {
            await api.post(`/plugins/instances/${instanceId}/qq/blocks`, { externalUserId: blockUser.trim(), reason: blockReason.trim() || null });
            setBlockUser(''); setBlockReason(''); setNotice('已加入拉黑名单。');
          })}>加入拉黑</Button>
        </div>
        {blocks.map((b) => (
          <div key={String(b.external_user_id ?? b.id)} className="mt-1 flex items-center justify-between gap-2">
            <span>{String(b.external_user_id ?? '')} {String(b.reason ?? '')}</span>
            <button type="button" className="text-rose-600 underline" onClick={() => void run(`rm-block-${String(b.external_user_id)}`, async () => {
              await api.del(`/plugins/instances/${instanceId}/qq/blocks/${encodeURIComponent(String(b.external_user_id ?? ''))}`);
            })}>移除</button>
          </div>
        ))}
      </details>
    </div>
  );
}

function isAbortError(e: unknown): boolean {
  return e instanceof Error && e.name === 'AbortError';
}

export function BilibiliPanel({ instance, onSaved }: { instance: PluginInstanceLike; onSaved?: () => Promise<unknown> }) {
  const [status, setStatus] = useState<Record<string, unknown> | null>(null);
  const [qr, setQr] = useState<Record<string, unknown> | null>(null);
  const [cookie, setCookie] = useState('');
  const [testRef, setTestRef] = useState('');
  const [result, setResult] = useState<Record<string, unknown> | null>(null);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [form, setForm] = useState<Record<string, unknown>>(() => ({ ...(instance.config ?? {}) }));
  const [formDirty, setFormDirty] = useState(false);
  const [pollingQr, setPollingQr] = useState(false);
  const pollTimer = useRef<number | null>(null);
  const flowGenRef = useRef(0);
  const activeInstanceRef = useRef(instance.id);
  const flowAbortRef = useRef<AbortController | null>(null);
  const pollingFlowRef = useRef<number | null>(null);
  const statusSeqRef = useRef(0);
  const actionSeqRef = useRef(0);
  const formDirtyRef = useRef(false);
  const mountedRef = useRef(true);

  const stopPolling = () => {
    if (pollTimer.current) { window.clearInterval(pollTimer.current); pollTimer.current = null; }
  };

  const isFlowCurrent = (instanceIdAtCall: string, flowGen: number) =>
    mountedRef.current && activeInstanceRef.current === instanceIdAtCall && flowGenRef.current === flowGen;

  /** 使旧请求世代失效：中止在途请求、清空轮询，返回新的世代令牌。 */
  const beginNewFlow = () => {
    const old = flowAbortRef.current;
    const controller = new AbortController();
    flowAbortRef.current = controller;
    flowGenRef.current += 1;
    if (old && !old.signal.aborted) old.abort();
    stopPolling();
    pollingFlowRef.current = null;
    setPollingQr(false);
    return { gen: flowGenRef.current, signal: controller.signal };
  };

  useEffect(() => () => {
    mountedRef.current = false;
    flowGenRef.current += 1;
    flowAbortRef.current?.abort();
    stopPolling();
  }, []);

  const applyFormPatch = (patch: Record<string, unknown>) => {
    setForm((prev) => ({ ...prev, ...patch }));
    setFormDirty(true);
    formDirtyRef.current = true;
  };

  const loadStatus = async (opts: { flowGen?: number; signal?: AbortSignal } = {}) => {
    const instanceIdAtCall = instance.id;
    const gen = opts.flowGen ?? flowGenRef.current;
    const seq = ++statusSeqRef.current;
    const signal = opts.signal ?? flowAbortRef.current?.signal;
    const s = await api.get<Record<string, unknown>>(`/plugins/instances/${instance.id}/bilibili/status`, { signal });
    if (!isFlowCurrent(instanceIdAtCall, gen) || seq !== statusSeqRef.current) return;
    setStatus(s);
    const settings = (s.settings as Record<string, unknown> | undefined) ?? {};
    setForm((prev) => {
      if (formDirtyRef.current) return prev;
      return { ...prev, ...settings };
    });
    if (s.loginState === 'qr_pending' && typeof s.pendingQrUrl === 'string' && s.pendingQrUrl) {
      setQr((prev) => {
        if (prev && prev.qrUrl) return { ...prev, generation: prev.generation ?? s.generation ?? 1 };
        return { status: 'qr_pending', qrUrl: s.pendingQrUrl, expiresAt: s.pendingQrExpiresAt ?? null, generation: s.generation ?? 1 };
      });
      beginPolling(gen);
    }
  };

  const pollQr = async (explicitGen?: number) => {
    const instanceIdAtCall = instance.id;
    const gen = explicitGen ?? flowGenRef.current;
    if (!isFlowCurrent(instanceIdAtCall, gen) || pollingFlowRef.current === gen) return;
    pollingFlowRef.current = gen;
    setPollingQr(true);
    try {
      const res = await api.post<Record<string, unknown>>(
        `/plugins/instances/${instance.id}/bilibili/login/qr/poll`,
        {},
        undefined,
        { signal: flowAbortRef.current?.signal },
      );
      // 取消/退出/重新生成/切换实例都会推进 flowGen 并 abort；迟到响应一律丢弃，不能重新显示二维码或写入状态。
      if (!isFlowCurrent(instanceIdAtCall, gen)) return;
      setQr((prev) => (prev ? { ...prev, ...res, generation: res.generation ?? prev.generation ?? 1 } : prev));
      if (res.status === 'qr_scanned') {
        setNotice('已扫码，请在手机上的哔哩哔哩 App 确认登录。');
      } else if (res.status === 'qr_pending') {
        setNotice('等待扫码确认…');
      } else if (res.status === 'valid' || res.status === 'already_logged_in') {
        stopPolling();
        setQr(null);
        setNotice(res.status === 'valid' ? 'B站账号登录并校验成功；凭据已加密保存，不在页面显示。' : 'B站账号已处于登录状态。');
        await loadStatus({ flowGen: gen, signal: flowAbortRef.current?.signal });
        if (isFlowCurrent(instanceIdAtCall, gen)) await onSaved?.();
      } else if (res.status === 'expired') {
        stopPolling();
        setQr(null);
        setErr('登录二维码已过期，请重新生成二维码。');
        await loadStatus({ flowGen: gen, signal: flowAbortRef.current?.signal });
      } else if (res.status === 'superseded') {
        stopPolling();
        setQr(null);
        setNotice('本次登录流程已取消或被新的登录请求替代，请重新生成二维码。');
      } else if (res.status === 'failed' || res.status === 'verification_required') {
        stopPolling();
        setQr(null);
        setErr(`登录未完成：${String(res.errorCode ?? res.status ?? '未知错误')}。网络失败或风控验证不会自动绕过。`);
        await loadStatus({ flowGen: gen, signal: flowAbortRef.current?.signal });
      }
    } catch (e) {
      if (isAbortError(e) || !isFlowCurrent(instanceIdAtCall, gen)) return;
      stopPolling();
      setErr(errText(e));
    } finally {
      if (pollingFlowRef.current === gen) {
        pollingFlowRef.current = null;
        if (mountedRef.current) setPollingQr(false);
      }
    }
  };

  const beginPolling = (gen: number) => {
    if (!isFlowCurrent(instance.id, gen)) return;
    if (pollTimer.current) return;
    pollTimer.current = window.setInterval(() => {
      if (!isFlowCurrent(instance.id, gen)) { stopPolling(); return; }
      void pollQr(gen);
    }, 3000);
  };

  useEffect(() => {
    activeInstanceRef.current = instance.id;
    mountedRef.current = true;
    formDirtyRef.current = false;
    setFormDirty(false);
    setStatus(null);
    setQr(null);
    setErr(null);
    setNotice('');
    const { gen, signal } = beginNewFlow();
    void loadStatus({ flowGen: gen, signal }).catch((e) => {
      if (!isAbortError(e) && isFlowCurrent(instance.id, gen)) setErr(errText(e));
    });
    return () => {
      if (activeInstanceRef.current === instance.id) {
        flowGenRef.current += 1;
        flowAbortRef.current?.abort();
        stopPolling();
        pollingFlowRef.current = null;
      }
    };
    /* eslint-disable-next-line react-hooks/exhaustive-deps */
  }, [instance.id]);

  const run = async (key: string, fn: () => Promise<void>) => {
    const seq = ++actionSeqRef.current;
    setBusy(key); setErr(null); setNotice('');
    try { await fn(); }
    catch (e) {
      if (isAbortError(e)) return;
      if (mountedRef.current && activeInstanceRef.current === instance.id) setErr(errText(e));
    } finally {
      if (actionSeqRef.current === seq && mountedRef.current) setBusy('');
    }
  };

  const startQr = () => run('qr', async () => {
    const { gen, signal } = beginNewFlow();
    setQr(null);
    const res = await api.post<Record<string, unknown>>(
      `/plugins/instances/${instance.id}/bilibili/login/qr`,
      {},
      undefined,
      { signal },
    );
    if (!isFlowCurrent(instance.id, gen)) return;
    if (res.status !== 'qr_pending' || typeof res.qrUrl !== 'string' || !res.qrUrl) {
      setErr(`无法生成登录二维码：${String(res.errorCode ?? res.status ?? '未知错误')}`);
      return;
    }
    setQr({ ...res, generation: res.generation ?? 1 });
    setNotice('二维码已由本地生成；请使用手机上的哔哩哔哩 App 扫码并确认。');
    beginPolling(gen);
    await loadStatus({ flowGen: gen, signal });
  });

  const cancelQr = () => run('cancel', async () => {
    const expectedGeneration = typeof qr?.generation === 'number'
      ? qr.generation
      : typeof status?.generation === 'number' ? status.generation : undefined;
    const { gen, signal } = beginNewFlow();
    setQr(null);
    const res = await api.post<Record<string, unknown>>(
      `/plugins/instances/${instance.id}/bilibili/login/qr/cancel`,
      expectedGeneration !== undefined ? { expectedGeneration } : {},
      undefined,
      { signal },
    );
    if (!isFlowCurrent(instance.id, gen)) return;
    if (res?.status === 'superseded') {
      setNotice('登录状态已更新，本次取消未覆盖新的登录流程。');
      await loadStatus({ flowGen: gen, signal });
      return;
    }
    await loadStatus({ flowGen: gen, signal });
    if (!isFlowCurrent(instance.id, gen)) return;
    setNotice('已取消本次扫码登录。');
  });

  const logout = () => run('logout', async () => {
    const expectedGeneration = typeof status?.generation === 'number' ? status.generation : undefined;
    const { gen, signal } = beginNewFlow();
    setQr(null);
    const res = await api.post<Record<string, unknown>>(
      `/plugins/instances/${instance.id}/bilibili/logout`,
      expectedGeneration !== undefined ? { expectedGeneration } : {},
      undefined,
      { signal },
    );
    if (!isFlowCurrent(instance.id, gen)) return;
    if (res?.status === 'superseded') {
      setNotice('登录状态已更新，本次退出未覆盖新的登录流程。');
      await loadStatus({ flowGen: gen, signal });
      return;
    }
    setCookie('');
    setNotice('已退出 B站账号，本地加密凭据已清除。');
    await loadStatus({ flowGen: gen, signal });
    if (isFlowCurrent(instance.id, gen)) await onSaved?.();
  });

  const saveSettings = () => run('settings', async () => {
    // 写能力一律以显式布尔值落库，避免首次打开时尚未完成的 status 加载导致默认关闭项缺失。
    const next = {
      ...(instance.config ?? {}),
      allowSubtitles: (instance.config?.allowSubtitles as boolean | undefined) ?? true,
      allowVision: (instance.config?.allowVision as boolean | undefined) ?? false,
      allowAudio: (instance.config?.allowAudio as boolean | undefined) ?? false,
      allowDanmaku: (instance.config?.allowDanmaku as boolean | undefined) ?? false,
      allowComment: (instance.config?.allowComment as boolean | undefined) ?? false,
      allowDm: (instance.config?.allowDm as boolean | undefined) ?? false,
      allowLike: (instance.config?.allowLike as boolean | undefined) ?? false,
      allowFavorite: (instance.config?.allowFavorite as boolean | undefined) ?? false,
      allowFollow: (instance.config?.allowFollow as boolean | undefined) ?? false,
      allowDynamic: (instance.config?.allowDynamic as boolean | undefined) ?? false,
      allowHistorySync: (instance.config?.allowHistorySync as boolean | undefined) ?? false,
      allowQqShare: (instance.config?.allowQqShare as boolean | undefined) ?? false,
      ...form,
      interestTerms: Array.isArray(form.interestTerms)
        ? form.interestTerms
        : String(form.interestTerms ?? '').split(/[,，\n]/).map((s) => s.trim()).filter(Boolean),
      maxMediaBytes: Math.min(64 * 1024 * 1024, Math.max(1024, Number(form.maxMediaBytes) || 64 * 1024 * 1024)),
      wakeIntervalMinutes: Math.min(1440, Math.max(5, Math.floor(Number(form.wakeIntervalMinutes) || 30))),
      discoveryModes: Array.isArray(form.discoveryModes)
        ? (form.discoveryModes as unknown[]).map(String).filter((m) => ['popular', 'search', 'following', 'recommend'].includes(m))
        : ['popular'],
    };
    await api.put(`/plugins/instances/${instance.id}`, { expectedVersion: instance.version, config: next });
    setFormDirty(false);
    formDirtyRef.current = false;
    setNotice('B站设置已保存。所有写能力默认关闭，开启后仍需逐稿审批。');
    await loadStatus();
    await onSaved?.();
  });

  const toggle = (key: string, label: string, hint?: string) => (
    <label key={key} className="flex items-start gap-2 rounded-lg border border-slate-200 px-2.5 py-2 text-xs text-slate-700">
      <input type="checkbox" aria-label={label} checked={form[key] === true} onChange={(e) => applyFormPatch({ [key]: e.target.checked })} />
      <span><span className="font-medium">{label}</span>{hint && <span className="block text-[11px] text-slate-500">{hint}</span>}</span>
    </label>
  );
  const unsupportedToggle = (key: string, label: string, hint: string) => (
    <label key={key} className="flex items-start gap-2 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-2 text-xs text-slate-500">
      <input type="checkbox" aria-label={label} disabled checked={form[key] === true} />
      <span>
        <span className="font-medium">{label}（暂未开放）</span>
        <span className="block text-[11px]">{hint}</span>
      </span>
    </label>
  );

  const loginState = String(status?.loginState ?? 'anonymous');
  const loginLabel: Record<string, string> = {
    anonymous: '未登录（仅公开读取）', qr_pending: '等待扫码', valid: '已登录（凭据已保存）',
    expired: '登录已过期', verification_required: '需要人工验证（不自动绕过）', revoked: '已退出登录',
  };
  const caps = (status?.capabilityStatus as Record<string, unknown> | undefined) ?? {};
  const qrActive = Boolean(qr && (qr.status === 'qr_pending' || qr.status === 'qr_scanned'));
  const discoveryModes = Array.isArray(form.discoveryModes)
    ? (form.discoveryModes as unknown[]).map(String)
    : ['popular'];
  const toggleDiscoveryMode = (mode: string) => {
    const next = discoveryModes.includes(mode) ? discoveryModes.filter((m) => m !== mode) : [...discoveryModes, mode];
    applyFormPatch({ discoveryModes: next.length ? next : ['popular'] });
  };

  return (
    <div className="space-y-4" data-testid="bilibili-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-sm font-semibold text-slate-900">账号与活动</div>
          <div className="text-xs text-slate-500">连接账号，选择她可以进行的活动；对外发布必须经过确认，默认全部关闭。</div>
        </div>
        <Badge tone={loginState === 'valid' ? 'green' : loginState === 'verification_required' ? 'amber' : 'gray'}>{loginLabel[loginState] ?? loginState}</Badge>
      </div>
      <div className="grid gap-2 text-xs text-slate-600 md:grid-cols-2">
        <div>账号：{status?.uid ? `${String(status.uname ?? '')}（UID ${String(status.uid)}）` : '未登录'} · 凭据{status?.credentialBound ? '已加密绑定' : '未绑定'}</div>
        <div>真实平台状态：公开读取/登录/写入尚未在真实账号 E2E 验收；本页如实显示未验证</div>
        <div>评论写入：{String(caps.commentWrite ?? '未验证')}</div>
        <div>私信/历史同步：{String(caps.dmWrite ?? '仅草稿/不支持')} / {String(caps.historySync ?? '不支持')}</div>
        <div>字幕读取：{String(caps.subtitleRead ?? '服务端验证票据消费；预览只读不写证据')}</div>
        <div>视觉/音频：{String(caps.vision ?? '默认关闭')} / {String(caps.audio ?? 'ASR 未启用')}</div>
        <div>发现模式：{String(caps.discovery ?? '默认热门；关注需登录；推荐降级不绕过')}</div>
        <div>外部写入：{String(caps.externalWrite ?? '默认关闭，需显式开关与逐稿审批')}</div>
      </div>
      <InfoBanner tone="amber">真实 QQ/B站平台端到端与真实模型/TTS 未在当前环境验证；页面上的登录态与错误均来自服务端真实请求，网络失败不会伪装成功。</InfoBanner>
      {err && <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">{err}</div>}
      {notice && <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">{notice}</div>}

      <div className="rounded-lg border border-slate-200 p-2.5">
        <div className="text-xs font-semibold text-slate-800">账号连接</div>
        <div className="mt-2 flex flex-wrap gap-2">
          <Button loading={busy === 'qr'} disabled={busy === 'logout'} onClick={() => void startQr()}>扫码登录</Button>
          {qrActive && <Button variant="secondary" loading={pollingQr} onClick={() => void pollQr()}>检查扫码结果</Button>}
          {qrActive && <Button variant="secondary" loading={busy === 'cancel'} onClick={() => void cancelQr()}>取消登录</Button>}
          <Button variant="secondary" loading={busy === 'logout'} disabled={busy === 'logout'} onClick={() => void logout()}>退出登录</Button>
        </div>
        {qrActive && qr?.qrUrl ? (
          <div className="space-y-3 py-4 text-center" data-testid="bilibili-login-qr">
            <LoginQr value={String(qr.qrUrl)} />
            <p className="text-sm font-medium">请使用手机上的哔哩哔哩 App 扫码并确认登录</p>
            <p role="status" className="text-xs text-slate-500">
              {qr.status === 'qr_scanned' ? '已扫码，请在手机上确认登录。' : '等待扫码确认，无需下载应用。'}
              {qr.expiresAt ? ` 二维码有效期至 ${new Date(String(qr.expiresAt)).toLocaleTimeString('zh-CN', { hour12: false })}。` : ''}
            </p>
            <p className="text-[11px] text-slate-500">二维码仅在本页本地编码显示，不通过第三方二维码服务，也不会打开外部链接。</p>
          </div>
        ) : null}
        <details className="mt-2 text-xs">
          <summary className="cursor-pointer text-slate-600">手工导入登录凭据（可选，仅在需要时使用）</summary>
          <Input aria-label="B站 Cookie 凭据" type="password" className="mt-2" value={cookie} onChange={(e) => setCookie(e.target.value)} placeholder="仅保存在服务端加密连接中，页面不回显" />
          <Button className="mt-2" variant="secondary" loading={busy === 'cookie'} onClick={() => void run('cookie', async () => {
            const res = await api.post<Record<string, unknown>>(`/plugins/instances/${instance.id}/bilibili/login/cookie`, { cookie });
            setCookie('');
            if (res.status === 'valid') { setNotice('凭据校验成功并已加密保存。'); await loadStatus(); await onSaved?.(); }
            else setErr(`凭据未通过校验：${String(res.errorCode ?? res.status ?? '')}`);
          })}>校验并导入凭据</Button>
        </details>
      </div>

      <div className="rounded-lg border border-slate-200 p-2.5 space-y-2">
        <div className="text-xs font-semibold text-slate-800">活动模式与内容理解</div>
        <div className="grid gap-2 md:grid-cols-2">
          <Field label="活动模式">
            <Select aria-label="B站活动模式" value={String(form.activityMode ?? 'manual')} onChange={(e) => applyFormPatch({ activityMode: e.target.value })}>
              <option value="manual">手动</option>
              <option value="autonomous">自主（不强制每日任务）</option>
              <option value="paused">暂停</option>
            </Select>
          </Field>
          <Field label="自主唤醒间隔（分钟，5–1440）">
            <Input aria-label="B站自主唤醒间隔分钟" type="number" min={5} max={1440} value={Number(form.wakeIntervalMinutes ?? 30)} onChange={(e) => applyFormPatch({ wakeIntervalMinutes: Number(e.target.value) })} />
          </Field>
          <div className="text-xs text-slate-600 md:col-span-2">
            <span className="font-medium">发现模式轮换</span>（默认仅热门；推荐失败会明确降级，不绕过风控；搜索失败进入冷却）
            <div className="mt-1 flex flex-wrap gap-3">
              {[['popular', '热门'], ['search', '关键词搜索'], ['following', '关注动态'], ['recommend', '个性化推荐']].map(([mode, label]) => (
                <label key={mode} className="flex items-center gap-1.5">
                  <input type="checkbox" aria-label={`发现模式-${label}`} checked={discoveryModes.includes(mode)} onChange={() => toggleDiscoveryMode(mode)} />
                  {label}
                </label>
              ))}
            </div>
          </div>
          <details><summary className="cursor-pointer text-sm">高级 · 补充兴趣词</summary><Field label="兴趣词（可选）">
            <Input aria-label="B站兴趣词" value={Array.isArray(form.interestTerms) ? (form.interestTerms as string[]).join(', ') : String(form.interestTerms ?? '')} onChange={(e) => applyFormPatch({ interestTerms: e.target.value })} placeholder="摄影, 胶片, 天文" />
          </Field></details>
        </div>
        <details><summary className="cursor-pointer text-sm">高级 · 内容理解</summary><div className="grid gap-2 md:grid-cols-2">
          {toggle('allowSubtitles', '读取字幕', '无字幕与接口失败会明确区分')}
          {toggle('allowVision', '视觉抽帧分析', '复用核心视觉路由，不新建模型配置')}
          {toggle('allowAudio', '音频转写', '默认关闭；关闭时不启动 ASR')}
          {toggle('allowDanmaku', '弹幕热区线索', '只作抽帧辅助，不影响人格')}
        </div></details>
      </div>

      <div className="rounded-lg border border-slate-200 p-2.5 space-y-2">
        <div className="text-xs font-semibold text-slate-800">社交权限（默认全部关闭，开启也需逐稿审批）</div>
        <div className="grid gap-2 md:grid-cols-2">
          {toggle('allowComment', '允许评论/回复', '仅已批准草稿可写入并只读回查可见性')}
          {toggle('allowQqShare', '允许分享到已授权 QQ 群', '只创建审批草稿，不直接发送')}
          {toggle('allowLike', '允许点赞', '真实平台写入尚未完成账号验收；默认关闭')}
          {toggle('allowFavorite', '允许收藏', '真实平台写入尚未完成账号验收；默认关闭')}
          {toggle('allowFollow', '允许关注', '真实平台写入尚未完成账号验收；默认关闭')}
          {unsupportedToggle('allowDynamic', '允许动态发布', '真实接口与审批流程未实现，不提供写入开关')}
          {unsupportedToggle('allowDm', '允许私信', '真实平台私信接口未验收，当前不支持')}
          {unsupportedToggle('allowHistorySync', '同步官方观看历史', '平台接口未验收，当前不支持')}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button loading={busy === 'settings'} onClick={() => void saveSettings()}>保存 B站设置</Button>
          <Button variant="secondary" loading={busy === 'reload-settings'} onClick={() => void run('reload-settings', async () => {
            setFormDirty(false);
            formDirtyRef.current = false;
            await loadStatus();
            setNotice('已重新读取服务端保存的设置；未保存的本地修改已丢弃。');
          })}>重新读取设置</Button>
          {String(form.activityMode ?? 'manual') === 'autonomous' && (
            <Button variant="secondary" loading={busy === 'activity'} onClick={() => void run('activity', async () => {
              const res = await api.post<Record<string, unknown>>(`/plugins/instances/${instance.id}/bilibili/activity/run`, { mode: 'popular' });
              setResult(res);
              if (['planned', 'completed', 'paused', 'unsupported'].includes(String(res.status))) setNotice(`自主活动结果：${String(res.lifecycleLabel ?? res.lifecycle ?? res.status)}；仅真实验证的字幕/抽帧才可作为感知证据。`);
              else if (res.status === 'skipped') setNotice(`主体选择暂不观看：${String(res.reason ?? res.errorCode ?? '暂无合适内容')}`);
              else setErr(`自主活动未执行：${String(res.errorCode ?? res.reason ?? res.status ?? '')}`);
            })}>试运行一次自主活动（会写入活动与经历）</Button>
          )}
        </div>
      </div>

      <details className="rounded-lg border border-slate-200 p-2.5">
        <summary className="cursor-pointer text-sm font-medium">高级 · 连接与功能测试</summary>
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <Button variant="secondary" loading={busy === 'discover'} onClick={() => void run('discover', async () => {
            const res = await api.get<Record<string, unknown>>(`/plugins/instances/${instance.id}/bilibili/discover?mode=popular`);
            setResult(res);
            if (res.status !== 'success') setErr(`读取未成功：${String(res.errorCode ?? res.status ?? '')}`);
          })}>测试热门读取</Button>
          <Field label="视频 BV 号或链接"><Input aria-label="B站测试视频引用" value={testRef} onChange={(e) => setTestRef(e.target.value)} placeholder="BV1xx..." /></Field>
          <Button variant="secondary" loading={busy === 'video'} onClick={() => void run('video', async () => {
            const res = await api.get<Record<string, unknown>>(`/plugins/instances/${instance.id}/bilibili/video?ref=${encodeURIComponent(testRef)}`);
            setResult(res);
            if (res.status !== 'success') setErr(`读取未成功：${String(res.errorCode ?? res.status ?? '')}`);
          })}>读取视频信息</Button>
          <Button variant="secondary" loading={busy === 'sub'} onClick={() => void run('sub', async () => {
            const res = await api.get<Record<string, unknown>>(`/plugins/instances/${instance.id}/bilibili/subtitles?ref=${encodeURIComponent(testRef)}`);
            setResult(res);
            if (res.status !== 'success') setErr(`字幕读取结果：${String(res.errorCode ?? res.status ?? '')}`);
          })}>预览字幕读取（只读，不写证据）</Button>
        </div>
        {result && (
          <details className="mt-2 rounded-md border border-slate-200 p-2 text-xs text-slate-600">
            <summary className="cursor-pointer font-medium text-slate-700">查看本次读取诊断结果（技术信息）</summary>
            <pre className="mt-2 max-h-48 overflow-auto break-words whitespace-pre-wrap rounded-md bg-slate-50 p-2 text-[11px] text-slate-700">{JSON.stringify(result, null, 2)}</pre>
          </details>
        )}
      </details>
    </div>
  );
}
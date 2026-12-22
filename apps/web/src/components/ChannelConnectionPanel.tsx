import { useEffect, useMemo, useState } from 'react';
import { api } from '../api/client';
import { Badge, Button, Card, ErrorText, Field, Input, Select } from './ui';

interface ChannelInstance {
  id: string;
  instance_key: string;
  display_name: string;
  enabled: boolean;
  trust_level: string;
  manifest: Record<string, unknown>;
  platform_binding?: Record<string, unknown>;
  health: Record<string, unknown>;
}
interface ChannelBinding {
  id: string;
  channel_key: string;
  agent_id: string;
  plugin_instance_id: string | null;
  enabled: boolean;
  agent_name?: string | null;
}
interface ChannelIdentity {
  id: string;
  plugin_instance_id: string;
  external_user_id: string;
  user_id: string;
  user_name?: string | null;
  created_at: string;
}
interface ChannelRef {
  id: string;
  plugin_instance_id: string;
  external_conversation_id: string;
  conversation_id: string;
  last_seen_at: string | null;
}
interface ChannelReceipt {
  id: string;
  plugin_instance_id: string;
  message_id: string;
  external_conversation_id: string;
  external_message_id: string | null;
  status: string;
  error_code: string | null;
  attempts: number;
  updated_at: string;
}
interface Overview {
  instances: ChannelInstance[];
  bindings: ChannelBinding[];
  identities: ChannelIdentity[];
  references: ChannelRef[];
  receipts: ChannelReceipt[];
}

/**
 * 渠道连接、身份绑定与测试发送的唯一写入组件。
 * 插件中心详情与旧 /channels 兼容页共用此组件，避免出现第二套写入逻辑。
 */
export function ChannelConnectionPanel({
  pluginId,
  hideCredentials = false,
}: {
  /** 只展示指定插件（如 qq-onebot / bilibili）的实例；不传则展示全部受信任渠道实例。 */
  pluginId?: string;
  hideCredentials?: boolean;
}) {
  const [data, setData] = useState<Overview | null>(null);
  const [agents, setAgents] = useState<{ id: string; name?: string; display_name?: string; displayName?: string }[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pluginInstanceId, setPluginInstanceId] = useState('');
  const [agentId, setAgentId] = useState('');
  const [channelKey, setChannelKey] = useState('');
  const [externalUserId, setExternalUserId] = useState('');
  const [testConversationId, setTestConversationId] = useState('private:10001');
  const [testType, setTestType] = useState('private');
  const [testText, setTestText] = useState('渠道测试消息');
  const [credKey, setCredKey] = useState('');
  const [credKeyTouched, setCredKeyTouched] = useState(false);
  const [credHttp, setCredHttp] = useState('http://127.0.0.1:3000');
  const [credWs, setCredWs] = useState('ws://127.0.0.1:8090/onebot/v11/ws');
  const [credToken, setCredToken] = useState('');

  const scopedInstances = useMemo(() => {
    const all = data?.instances ?? [];
    if (!pluginId) return all;
    return all.filter((i) => String(i.manifest?.id ?? '') === pluginId);
  }, [data, pluginId]);

  const load = async () => {
    try {
      const [overview, ag] = await Promise.all([
        api.get<Overview>('/channels/overview'),
        api.get<{ items: { id: string; name?: string; displayName?: string }[] }>('/agents?includeArchived=true'),
      ]);
      setData(overview);
      setAgents(ag.items ?? []);
      if (!agentId && ag.items?.[0]) setAgentId(ag.items[0].id);
    } catch (e) {
      setErr(e instanceof Error ? e.message : '加载渠道信息失败');
    }
  };
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pluginId]);

  useEffect(() => {
    const list = scopedInstances;
    if (list.length === 0) {
      if (pluginInstanceId) setPluginInstanceId('');
      return;
    }
    if (!list.some((i) => i.id === pluginInstanceId)) {
      setPluginInstanceId(list[0]!.id);
    }
  }, [scopedInstances, pluginInstanceId]);

  const channelOf = useMemo(() => {
    const inst = scopedInstances.find((i) => i.id === pluginInstanceId);
    const provides = (inst?.manifest?.provides ?? {}) as Record<string, unknown>;
    if (typeof provides.channel === 'string') return provides.channel;
    if (pluginId === 'bilibili') return 'bilibili';
    return 'qq';
  }, [scopedInstances, pluginInstanceId, pluginId]);

  useEffect(() => {
    if (!credKeyTouched) setCredKey(`${channelOf}-main`);
  }, [channelOf, credKeyTouched]);

  const createCredential = async () => {
    setErr(null);
    setNotice(null);
    try {
      const conn = await api.post<{ id: string }>('/connections', {
        connectionKey: credKey.trim(),
        displayName: `渠道平台凭据 ${credKey.trim()}`,
        kind: 'channel',
        adapter: 'platform_credential',
        baseUrl: credHttp.trim(),
        authType: credToken.trim() ? 'bearer' : 'none',
        secret: credToken.trim() || undefined,
        declaredCapabilities: [`channel.${channelOf}`],
        config: { wsUrl: credWs.trim() },
        dataPolicy: { processingLocation: 'local_only', allowPrivateNetwork: true },
        enabled: true,
      });
      setNotice(`平台凭据连接已创建（ID：${conn.id}）。请到插件实例编辑 platformBinding 填入 {"connectionId":"${conn.id}"}，再启用实例。`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : '创建平台凭据连接失败');
    }
  };

  const saveBinding = async () => {
    setErr(null);
    setNotice(null);
    try {
      await api.put('/channels/bindings', {
        pluginInstanceId,
        agentId,
        ...(channelKey.trim() ? { channelKey: channelKey.trim() } : {}),
        enabled: true,
      });
      setNotice('渠道→伙伴绑定已保存（channel_key 默认 ' + channelOf + ':实例标识）');
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : '保存绑定失败');
    }
  };

  const saveIdentity = async () => {
    setErr(null);
    setNotice(null);
    try {
      await api.post('/channels/identities', { pluginInstanceId, externalUserId: externalUserId.trim() });
      setNotice('外部用户已绑定到当前用户（owner）');
      setExternalUserId('');
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : '绑定身份失败');
    }
  };

  const removeIdentity = async (id: string) => {
    if (!window.confirm('确认解除该外部用户绑定？解除后该用户消息会被拒绝。')) return;
    try {
      await api.del(`/channels/identities/${id}`);
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : '解除失败');
    }
  };

  const testSend = async () => {
    setErr(null);
    setNotice(null);
    try {
      const res = await api.post<{ ok: boolean; externalMessageId?: string; errorCode?: string }>('/channels/test-send', {
        pluginInstanceId,
        externalConversationId: testConversationId.trim(),
        conversationType: testType,
        text: testText.trim(),
      });
      setNotice(res.ok ? `测试发送成功${res.externalMessageId ? '，外部消息 ID：' + res.externalMessageId : ''}` : `测试发送失败：${res.errorCode ?? '未知错误'}`);
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : '测试发送失败');
    }
  };

  return (
    <div className="space-y-4">
      <ErrorText error={err} />
      {notice && <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 p-2.5 text-sm text-emerald-800">{notice}</div>}
      <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs leading-5 text-amber-900">
        渠道接入为第一方可选能力，默认未启用；QQ 私聊/授权群收发依赖账号连接与平台实测，B站插件第一版仅离线导入/草稿/模拟。
        不建立每渠道独立主对话：外部线程只保存投递映射，最终落到 canonical（租户/伙伴/用户）会话。仅受信任第一方 input_channel 插件可收发；群聊默认只接受已绑定用户；平台地址与令牌保存在连接中心并由宿主注入，不在此页面显示。
      </div>
      <Card className="space-y-3">
        <div className="text-sm font-semibold text-slate-900">渠道实例与连接状态</div>
        {!data && <div className="text-sm text-slate-600">加载中…</div>}
        {data && scopedInstances.length === 0 && (
          <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
            尚未安装/启用该渠道插件。真实发送与模拟预览分开标注，平台写入未验证的能力只生成草稿/模拟回执。
          </div>
        )}
        <div className="space-y-2">
          {scopedInstances.map((inst) => {
            const provides = (inst.manifest?.provides ?? {}) as Record<string, unknown>;
            const binding = inst.platform_binding as Record<string, unknown> | undefined;
            return (
              <div key={inst.id} className="rounded-xl border border-slate-200 p-3 text-sm">
                <span className="font-medium text-slate-900">{inst.display_name}</span>{' '}
                <Badge>{String(provides.channel ?? 'channel')}</Badge>{' '}
                <span className="font-mono text-xs text-slate-600">{inst.instance_key}</span>{' '}
                {inst.enabled ? <Badge tone="green">启用</Badge> : <Badge>停用</Badge>}{' '}
                <span className="text-xs text-slate-600">
                  信任级别 {inst.trust_level} · 平台凭据连接：{String(binding?.connectionId ?? '未绑定')}
                </span>
              </div>
            );
          })}
        </div>
      </Card>

      <div className="grid gap-3 md:grid-cols-2">
        <Card>
          <div className="mb-2 text-sm font-semibold text-slate-900">1. 渠道实例 → 伙伴</div>
          <Field label="第一方 input_channel 实例">
            <Select value={pluginInstanceId} onChange={(e) => setPluginInstanceId(e.target.value)}>
              {scopedInstances.map((i) => (
                <option key={i.id} value={i.id}>{i.display_name}（{i.instance_key}）</option>
              ))}
            </Select>
          </Field>
          <Field label="伙伴">
            <Select value={agentId} onChange={(e) => setAgentId(e.target.value)}>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>{a.displayName ?? a.display_name ?? a.name ?? a.id}</option>
              ))}
            </Select>
          </Field>
          <Field label="channel_key（留空 = 渠道:实例key）">
            <Input value={channelKey} onChange={(e) => setChannelKey(e.target.value)} placeholder={`${channelOf}:main`} />
          </Field>
          <Button onClick={saveBinding} disabled={!pluginInstanceId || !agentId}>保存渠道绑定</Button>
        </Card>
        <Card>
          <div className="mb-2 text-sm font-semibold text-slate-900">2. 外部用户 → 本地用户</div>
          <Field label="外部用户 ID（QQ 号或平台用户 ID）">
            <Input value={externalUserId} onChange={(e) => setExternalUserId(e.target.value)} placeholder="10001" />
          </Field>
          <Button onClick={saveIdentity} disabled={!pluginInstanceId || !externalUserId.trim()}>绑定到当前用户</Button>
          <div className="mt-3 space-y-1 text-xs">
            {(data?.identities ?? []).map((idn) => (
              <div key={idn.id} className="flex items-center justify-between gap-2 rounded-lg bg-slate-50 p-2">
                <span>外部 {idn.external_user_id} → {idn.user_name ?? idn.user_id}</span>
                <Button variant="danger" onClick={() => removeIdentity(idn.id)}>解除</Button>
              </div>
            ))}
            {(data?.identities ?? []).length === 0 && <div className="text-slate-600">暂无外部用户绑定</div>}
          </div>
        </Card>
      </div>

      {!hideCredentials && (
        <Card>
          <div className="mb-2 text-sm font-semibold text-slate-900">平台凭据连接（保存到连接中心，密钥加密；页面不回显）</div>
          <div className="grid gap-3 md:grid-cols-4">
            <Field label="连接 key">
              <Input
                value={credKey}
                onChange={(e) => {
                  setCredKeyTouched(true);
                  setCredKey(e.target.value);
                }}
              />
            </Field>
            <Field label="OneBot HTTP 地址（发送消息）">
              <Input value={credHttp} onChange={(e) => setCredHttp(e.target.value)} />
            </Field>
            <Field label="反向 WebSocket 地址（展示/端口参考）">
              <Input value={credWs} onChange={(e) => setCredWs(e.target.value)} />
            </Field>
            <Field label="Access Token（只写，不回显）">
              <Input type="password" value={credToken} onChange={(e) => setCredToken(e.target.value)} autoComplete="new-password" />
            </Field>
          </div>
          <Button onClick={createCredential} disabled={!credKey.trim() || !credHttp.trim()}>创建平台凭据连接</Button>
        </Card>
      )}

      <Card>
        <div className="mb-2 text-sm font-semibold text-slate-900">测试发送（走渠道策略校验与受信任插件 deliver）</div>
        <div className="grid gap-3 md:grid-cols-4">
          <Field label="外部会话 ID">
            <Input value={testConversationId} onChange={(e) => setTestConversationId(e.target.value)} placeholder="private:10001 或 group:123456" />
          </Field>
          <Field label="会话类型">
            <Select value={testType} onChange={(e) => setTestType(e.target.value)}>
              <option value="private">私聊</option>
              <option value="group">群聊</option>
            </Select>
          </Field>
          <Field label="消息文本">
            <Input value={testText} onChange={(e) => setTestText(e.target.value)} />
          </Field>
          <div className="flex items-end">
            <Button onClick={testSend} disabled={!pluginInstanceId || !testText.trim()}>测试发送</Button>
          </div>
        </div>
      </Card>

      <div className="grid gap-4 md:grid-cols-2">
        <Card>
          <div className="mb-2 text-sm font-semibold text-slate-900">外部线程引用（只读）</div>
          <div className="space-y-1 text-xs">
            {(data?.references ?? []).map((r) => (
              <div key={r.id} className="rounded-lg border border-slate-200 p-2">
                <span className="font-mono">{r.external_conversation_id}</span> → 会话 <span className="font-mono">{r.conversation_id}</span>
                <div className="text-slate-600">最近消息：{r.last_seen_at ?? '—'}</div>
              </div>
            ))}
            {(data?.references ?? []).length === 0 && <div className="text-slate-600">暂无外部线程映射</div>}
          </div>
        </Card>
        <Card>
          <div className="mb-2 text-sm font-semibold text-slate-900">投递回执</div>
          <div className="space-y-1 text-xs">
            {(data?.receipts ?? []).map((r) => (
              <div key={r.id} className="rounded-lg border border-slate-200 p-2">
                <Badge tone={r.status === 'sent' ? 'green' : r.status === 'unknown' || r.status === 'failed' ? 'red' : 'gray'}>{r.status}</Badge>{' '}
                <span className="font-mono">{r.external_conversation_id}</span>{' '}
                {r.status === 'unknown' && <span className="text-rose-700">未知外部结果，需人工对账，不自动重试</span>}
                {r.error_code && <span className="text-rose-700">（{r.error_code}）</span>}
                <div className="text-slate-600">尝试 {r.attempts} 次 · 外部消息 ID {r.external_message_id ?? '—'} · {r.updated_at}</div>
              </div>
            ))}
            {(data?.receipts ?? []).length === 0 && <div className="text-slate-600">暂无投递回执</div>}
          </div>
        </Card>
      </div>
    </div>
  );
}
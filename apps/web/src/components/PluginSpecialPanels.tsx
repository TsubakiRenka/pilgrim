import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { Badge, Button, Field, InfoBanner, Input, Select } from './ui';

interface PluginInstanceLike { id: string; version: number; config?: Record<string, unknown>; enabled?: boolean; onSaved?: () => Promise<unknown> }

const MODE_OPTIONS: Array<{ value: string; label: string; hint: string }> = [
  { value: 'close', label: '关闭', hint: '不接收也不回复群消息' },
  { value: 'mention', label: '仅被提及时回复', hint: '只处理真实 @ 或引用她的消息，仍受权限约束' },
  { value: 'natural', label: '自然参与', hint: '按兴趣、话题与上下文选择性参与，批量窗口决策' },
  { value: 'active', label: '积极参与', hint: '限额内更主动参与，仍不逐条自动回复' },
  { value: 'listen', label: '仅旁听', hint: '允许观察，不主动发言' },
];

function errText(e: unknown) { return e instanceof Error ? e.message : '操作失败'; }

export function QqGroupPanel({ instanceId }: { instanceId: string }) {
  const [groups, setGroups] = useState<Array<Record<string, unknown>>>([]);
  const [blocks, setBlocks] = useState<Array<Record<string, unknown>>>([]);
  const [status, setStatus] = useState<Record<string, unknown> | null>(null);
  const [groupId, setGroupId] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [mode, setMode] = useState('natural');
  const [allowContinuation, setAllowContinuation] = useState(true);
  const [allowProactive, setAllowProactive] = useState(false);
  const [allowVoice, setAllowVoice] = useState(false);
  const [blockUser, setBlockUser] = useState('');
  const [blockReason, setBlockReason] = useState('');
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const load = async () => {
    const [s, g, b] = await Promise.all([
      api.get<Record<string, unknown>>(`/plugins/instances/${instanceId}/qq/status`),
      api.get<{ items: Array<Record<string, unknown>> }>(`/plugins/instances/${instanceId}/qq/groups`),
      api.get<{ items: Array<Record<string, unknown>> }>(`/plugins/instances/${instanceId}/qq/blocks`),
    ]);
    setStatus(s); setGroups(g.items ?? []); setBlocks(b.items ?? []);
  };
  useEffect(() => { void load().catch((e) => setErr(errText(e))); /* eslint-disable-next-line */ }, [instanceId]);
  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key); setErr(null); setNotice('');
    try { await fn(); await load(); } catch (e) { setErr(errText(e)); } finally { setBusy(''); }
  };
  const saveGroup = (targetGroupId: string, payload: Record<string, unknown>, key: string) => run(key, async () => {
    if (!/^\d{5,15}$/.test(targetGroupId.trim())) throw new Error('请填写 5–15 位 QQ 群号');
    await api.put(`/plugins/instances/${instanceId}/qq/groups/${encodeURIComponent(targetGroupId.trim())}`, payload);
    setNotice('群设置已保存。未授权群不会产生落库、媒体下载或模型调用。');
    setGroupId(''); setDisplayName('');
  });
  const addNewGroup = () => saveGroup(groupId, {
    displayName: displayName.trim() || null, enabled: true, mode,
    allowNaturalContinuation: allowContinuation, allowProactiveTopic: allowProactive, allowVoice,
  }, 'add-group');
  const connection = (status?.account as Record<string, unknown> | undefined) ?? {};
  const health = (status?.health as Record<string, unknown> | undefined) ?? {};
  const conn = (status?.connection as Record<string, unknown> | undefined) ?? {};
  const reverseUrl = conn.listenPort
    ? `${typeof window !== 'undefined' && window.location.protocol === 'https:' ? 'wss' : 'ws'}://${typeof window !== 'undefined' ? window.location.hostname : '127.0.0.1'}:${String(conn.listenPort)}${String(conn.wsPath ?? '/onebot/v11/ws')}`
    : '';
  return (
    <div className="space-y-4 rounded-xl border border-slate-200 p-3" data-testid="qq-group-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-sm font-semibold text-slate-900">QQ 群聊与连接状态</div>
          <div className="text-xs text-slate-500">普通群消息先经授权、去重和真实点名判断，不会直接进入你的主对话或长期记忆。</div>
        </div>
        <Badge tone={health.connectionState === 'onebot_connected' ? 'green' : 'gray'}>
          {health.connectionState === 'onebot_connected' ? '已连接 OneBot' : status?.enabled ? '等待 OneBot 连接' : '插件未启用'}
        </Badge>
      </div>
      <div className="grid gap-2 text-xs text-slate-600 md:grid-cols-2">
        <div>监听：{health.listening ? '已监听本机反向 WS' : '未监听'}</div>
        <div className="break-all">
          反向 WebSocket 地址：{reverseUrl || '请先在实例配置填写监听端口与路径'}
          {reverseUrl && (
            <button type="button" className="ml-2 text-brand-700 underline" onClick={() => { void navigator.clipboard?.writeText(reverseUrl); setNotice('已复制反向 WebSocket 地址。'); }}>复制地址</button>
          )}
        </div>
        <div>账号：{connection.configuredSelfId ? `配置 QQ ${String(connection.configuredSelfId)}` : '未填写机器人 QQ 号'} · {connection.state === 'unverified_until_self_id_observed' ? '真实账号未验证' : '按回执确认'}</div>
        <div>真实文字/引用收发：依赖真实 OneBot 网关与回执，当前环境未验证</div>
        <div>QQ 空间/语音：仅草稿或未验证，不显示为已实现能力</div>
      </div>
      <InfoBanner tone="amber">未授权群不接收、不落库、不下载媒体、不调用模型；真实平台端到端未验证前不能把本地测试当真实成功。</InfoBanner>
      {err && <div role="alert" className="text-xs text-rose-700">{err}</div>}
      {notice && <div role="status" className="text-xs text-emerald-700">{notice}</div>}
      <div className="rounded-lg border border-slate-200 p-2.5">
        <div className="text-xs font-semibold text-slate-800">授权新的 QQ 群（默认自然参与，可随时关闭）</div>
        <div className="mt-2 grid gap-2 md:grid-cols-2">
          <Field label="QQ 群号"><Input aria-label="新授权 QQ 群号" value={groupId} onChange={(e) => setGroupId(e.target.value)} placeholder="例如 123456789" /></Field>
          <Field label="群备注（可选）"><Input aria-label="QQ 群备注" value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="例如 摄影交流群" /></Field>
          <Field label="群模式"><Select aria-label="新授权群模式" value={mode} onChange={(e) => setMode(e.target.value)}>{MODE_OPTIONS.filter((m) => m.value !== 'close').map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}</Select></Field>
          <div className="flex flex-wrap items-end gap-3 text-xs text-slate-700">
            <label className="inline-flex items-center gap-1"><input type="checkbox" checked={allowContinuation} onChange={(e) => setAllowContinuation(e.target.checked)} /> 允许自然接续</label>
            <label className="inline-flex items-center gap-1"><input type="checkbox" checked={allowProactive} onChange={(e) => setAllowProactive(e.target.checked)} /> 主动开新话题（默认关）</label>
            <label className="inline-flex items-center gap-1"><input type="checkbox" checked={allowVoice} onChange={(e) => setAllowVoice(e.target.checked)} /> 群语音（默认关，真实播放未验证）</label>
          </div>
        </div>
        <Button className="mt-2" loading={busy === 'add-group'} onClick={() => void addNewGroup()}>授权并保存群设置</Button>
      </div>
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
                    void saveGroup(gid, { displayName: g.displayName ?? null, enabled: nextMode !== 'close', mode: nextMode, expectedVersion: Number(g.version ?? 1) }, `save-${gid}`);
                  }}>保存</Button>
                  <Button variant="secondary" loading={busy === `del-${gid}`} onClick={() => run(`del-${gid}`, async () => {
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
  const pollTimer = useRef<number | null>(null);
  const loadStatus = async () => {
    const s = await api.get<Record<string, unknown>>(`/plugins/instances/${instance.id}/bilibili/status`);
    setStatus(s);
    const settings = (s.settings as Record<string, unknown> | undefined) ?? {};
    setForm((prev) => ({ ...prev, ...settings }));
  };
  useEffect(() => { void loadStatus().catch((e) => setErr(errText(e))); /* eslint-disable-next-line */ }, [instance.id]);
  useEffect(() => () => { if (pollTimer.current) window.clearInterval(pollTimer.current); }, []);
  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key); setErr(null); setNotice('');
    try { await fn(); } catch (e) { setErr(errText(e)); } finally { setBusy(''); }
  };
  const pollQr = async () => {
    const res = await api.post<Record<string, unknown>>(`/plugins/instances/${instance.id}/bilibili/login/qr/poll`);
    setQr((prev) => ({ ...(prev ?? {}), ...res }));
    if (res.status === 'valid') {
      if (pollTimer.current) { window.clearInterval(pollTimer.current); pollTimer.current = null; }
      setNotice('B站账号登录并校验成功；凭据已加密保存，不在页面显示。');
      setQr(null);
      await loadStatus();
      await onSaved?.();
    } else if (res.status === 'expired' || res.status === 'failed' || res.status === 'verification_required') {
      if (pollTimer.current) { window.clearInterval(pollTimer.current); pollTimer.current = null; }
      if (res.errorCode) setErr(`登录状态：${String(res.errorCode)}`);
    }
  };
  const startQr = () => run('qr', async () => {
    const res = await api.post<Record<string, unknown>>(`/plugins/instances/${instance.id}/bilibili/login/qr`);
    setQr(res);
    if (res.status !== 'qr_pending' || !res.qrUrl) { setErr(`无法生成登录二维码：${String(res.errorCode ?? res.status ?? '未知错误')}`); return; }
    if (pollTimer.current) window.clearInterval(pollTimer.current);
    pollTimer.current = window.setInterval(() => { void pollQr().catch((e) => setErr(errText(e))); }, 3000);
  });
  const saveSettings = () => run('settings', async () => {
    const next = {
      ...(instance.config ?? {}),
      ...form,
      interestTerms: Array.isArray(form.interestTerms)
        ? form.interestTerms
        : String(form.interestTerms ?? '').split(/[,，\n]/).map((s) => s.trim()).filter(Boolean),
      maxMediaBytes: Math.min(64 * 1024 * 1024, Math.max(1024, Number(form.maxMediaBytes) || 64 * 1024 * 1024)),
    };
    await api.put(`/plugins/instances/${instance.id}`, { expectedVersion: instance.version, config: next });
    setNotice('B站设置已保存。所有写能力默认关闭，开启后仍需逐稿审批。');
    await loadStatus(); await onSaved?.();
  });
  const toggle = (key: string, label: string, hint?: string) => (
    <label key={key} className="flex items-start gap-2 rounded-lg border border-slate-200 px-2.5 py-2 text-xs text-slate-700">
      <input type="checkbox" aria-label={label} checked={form[key] === true} onChange={(e) => setForm((prev) => ({ ...prev, [key]: e.target.checked }))} />
      <span><span className="font-medium">{label}</span>{hint && <span className="block text-[11px] text-slate-500">{hint}</span>}</span>
    </label>
  );
  const loginState = String(status?.loginState ?? 'anonymous');
  const loginLabel: Record<string, string> = {
    anonymous: '未登录（仅公开读取）', qr_pending: '等待扫码', valid: '已登录（凭据已保存）',
    expired: '登录已过期', verification_required: '需要人工验证（不自动绕过）', revoked: '已退出登录',
  };
  const caps = (status?.capabilityStatus as Record<string, unknown> | undefined) ?? {};
  return (
    <div className="space-y-4 rounded-xl border border-slate-200 p-3" data-testid="bilibili-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-sm font-semibold text-slate-900">B站账号与自主观看</div>
          <div className="text-xs text-slate-500">观看证据、评论与分享都受独立开关和逐稿审批约束；默认关闭真实写入。</div>
        </div>
        <Badge tone={loginState === 'valid' ? 'green' : loginState === 'verification_required' ? 'amber' : 'gray'}>{loginLabel[loginState] ?? loginState}</Badge>
      </div>
      <div className="grid gap-2 text-xs text-slate-600 md:grid-cols-2">
        <div>账号：{status?.uid ? `${String(status.uname ?? '')}（UID ${String(status.uid)}）` : '未登录'} · 凭据{status?.credentialBound ? '已加密绑定' : '未绑定'}</div>
        <div>真实平台状态：公开读取/登录/写入尚未在真实账号 E2E 验收；本页如实显示未验证</div>
        <div>评论写入：{String(caps.commentWrite ?? '未验证')}</div>
        <div>私信/历史同步：{String(caps.dmWrite ?? '仅草稿/不支持')} / {String(caps.historySync ?? '不支持')}</div>
      </div>
      <InfoBanner tone="amber">真实 QQ/B站平台端到端与真实模型/TTS 未在当前环境验证；下面的结果为服务端真实请求返回，网络失败不会伪装成功。</InfoBanner>
      {err && <div role="alert" className="text-xs text-rose-700">{err}</div>}
      {notice && <div role="status" className="text-xs text-emerald-700">{notice}</div>}
      <div className="rounded-lg border border-slate-200 p-2.5">
        <div className="text-xs font-semibold text-slate-800">账号连接</div>
        <div className="mt-2 flex flex-wrap gap-2">
          <Button loading={busy === 'qr'} onClick={() => void startQr()}>生成扫码登录</Button>
          {loginState === 'qr_pending' && <Button variant="secondary" loading={busy === 'poll'} onClick={() => void run('poll', pollQr)}>检查扫码结果</Button>}
          <Button variant="secondary" loading={busy === 'cancel'} onClick={() => void run('cancel', async () => {
            await api.post(`/plugins/instances/${instance.id}/bilibili/login/qr/cancel`);
            setQr(null); if (pollTimer.current) { window.clearInterval(pollTimer.current); pollTimer.current = null; }
          })}>取消登录</Button>
          <Button variant="secondary" loading={busy === 'logout'} onClick={() => void run('logout', async () => {
            await api.post(`/plugins/instances/${instance.id}/bilibili/logout`);
            setCookie(''); await loadStatus(); await onSaved?.();
          })}>退出登录</Button>
        </div>
        {qr?.qrUrl ? <div className="mt-2 rounded-md bg-slate-50 p-2 text-xs break-all">扫码地址（用 B站 App 扫码打开）：<a className="text-brand-700 underline" href={String(qr.qrUrl)} target="_blank" rel="noreferrer">{String(qr.qrUrl)}</a><div className="mt-1 text-slate-500">二维码登录页面展示与过期/取消已接入；当前以可复制链接与自动轮询状态显示。</div></div> : null}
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
            <Select aria-label="B站活动模式" value={String(form.activityMode ?? 'manual')} onChange={(e) => setForm((p) => ({ ...p, activityMode: e.target.value }))}>
              <option value="manual">手动</option>
              <option value="autonomous">自主（不强制每日任务）</option>
              <option value="paused">暂停</option>
            </Select>
          </Field>
          <Field label="兴趣词（逗号分隔，仅规则粗排）">
            <Input aria-label="B站兴趣词" value={Array.isArray(form.interestTerms) ? (form.interestTerms as string[]).join(', ') : String(form.interestTerms ?? '')} onChange={(e) => setForm((p) => ({ ...p, interestTerms: e.target.value }))} placeholder="摄影, 胶片, 天文" />
          </Field>
        </div>
        <div className="grid gap-2 md:grid-cols-2">
          {toggle('allowSubtitles', '读取字幕', '无字幕与接口失败会明确区分')}
          {toggle('allowVision', '视觉抽帧分析', '复用核心视觉路由，不新建模型配置')}
          {toggle('allowAudio', '音频转写', '默认关闭；关闭时不启动 ASR')}
          {toggle('allowDanmaku', '弹幕热区线索', '只作抽帧辅助，不影响人格')}
        </div>
      </div>
      <div className="rounded-lg border border-slate-200 p-2.5 space-y-2">
        <div className="text-xs font-semibold text-slate-800">社交权限（默认全部关闭，开启也需逐稿审批）</div>
        <div className="grid gap-2 md:grid-cols-2">
          {toggle('allowComment', '允许评论/回复', '仅已批准草稿可写入并只读回查可见性')}
          {toggle('allowQqShare', '允许分享到已授权 QQ 群', '只创建审批草稿，不直接发送')}
          {toggle('allowLike', '允许点赞', '未真实平台验收前不启用真实写入')}
          {toggle('allowFavorite', '允许收藏', '未真实平台验收前不启用真实写入')}
          {toggle('allowFollow', '允许关注', '未真实平台验收前不启用真实写入')}
          {toggle('allowDynamic', '允许动态发布', '需逐稿审批且当前不支持')}
          {toggle('allowDm', '允许私信', '仅主人通道；真实接口未验收')}
          {toggle('allowHistorySync', '同步官方观看历史', '默认关；平台接口未验收')}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button loading={busy === 'settings'} onClick={() => void saveSettings()}>保存 B站设置</Button>
          {String(form.activityMode ?? 'manual') === 'autonomous' && (
            <Button variant="secondary" loading={busy === 'activity'} onClick={() => void run('activity', async () => {
              const res = await api.post<Record<string, unknown>>(`/plugins/instances/${instance.id}/bilibili/activity/run`, { mode: 'popular' });
              setResult(res);
              if (res.status === 'planned') setNotice('已由主体从候选中选择一条内容并写入今日活动计划；真实观看证据仍需后续步骤补齐。');
              else if (res.status === 'skipped') setNotice(`主体选择暂不观看：${String(res.reason ?? res.errorCode ?? '暂无合适内容')}`);
              else setErr(`自主活动未执行：${String(res.errorCode ?? res.reason ?? res.status ?? '')}`);
            })}>试运行一次自主选择</Button>
          )}
        </div>
      </div>
      <div className="rounded-lg border border-slate-200 p-2.5">
        <div className="text-xs font-semibold text-slate-800">功能测试（只读，不调用模型）</div>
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
          })}>测试字幕读取</Button>
        </div>
        {result && (
          <details className="mt-2 rounded-md border border-slate-200 p-2 text-xs text-slate-600">
            <summary className="cursor-pointer font-medium text-slate-700">查看本次读取诊断结果（技术信息）</summary>
            <pre className="mt-2 max-h-48 overflow-auto break-words whitespace-pre-wrap rounded-md bg-slate-50 p-2 text-[11px] text-slate-700">{JSON.stringify(result, null, 2)}</pre>
          </details>
        )}
      </div>
    </div>
  );
}

import { useEffect, useMemo, useState } from 'react';
import { api, ApiError } from '../api/client';
import { Button, Field, Panel, State, Status } from '../design/components';
import { Facts } from '../design/kit';

/**
 * M15.5.2 第三阶段：插件能力与权限管理（真实 API 联调）。
 * 设计约束：
 * - 能力“是否实现 / 用户是否授权 / 当前是否有效 / 是否真实平台验证”四维独立展示；
 * - 未实现（unsupported）能力只展示不可用，不提供可开启的假开关；
 * - 逐好友、逐群写入后一律重新读取服务端，不做乐观权限扩大；
 * - 全局自主策略来自原设置控制器，不伪装成插件独立配置。
 */

type AccessType = 'read' | 'write' | 'resource';

interface CapabilityView {
  key: string;
  title: string;
  description: string;
  accessType: AccessType;
  implementationStatus: string;
  verificationStatus: string;
  verificationNote: string;
  supportsObjectPermission: boolean;
  supportsAutonomous: boolean;
  approvalRequirement: string;
  defaultPermission: string;
  platformSupported: boolean;
  userConfigured: boolean;
  effectiveAllowed: boolean;
  requiresApproval: boolean;
  effectiveSource: string;
  reasonCode: string | null;
  reason: string | null;
  checks: Array<{ code: string; ok: boolean; detail?: string }>;
  configSwitch: string | null;
  configuredValue: boolean | null;
  effectiveConfigValue: boolean | null;
  configFields: Array<Record<string, unknown>>;
  uiTemplate: string | null;
  uiComponent: string | null;
  hasPolicy: boolean;
  policyMode: string | null;
  policyConfig: Record<string, unknown>;
  policyVersion: number;
}

interface RuntimeInfo {
  pluginEnabled: boolean;
  approved: boolean;
  accountStatus: string;
  actionPolicyMode: 'read_only' | 'confirm_each_write' | 'low_risk_auto' | string;
  lowRiskCapabilities: string[];
  sleepMode: boolean;
  quietHoursEnabled: boolean;
  quietHoursStart: string | null;
  quietHoursEnd: string | null;
  quietHoursTimeZone: string | null;
}

interface CapabilitiesPayload {
  instanceId: string;
  pluginId: string;
  trustLevel: string;
  enabled: boolean;
  installApproved: boolean;
  accountStatus: string;
  subject: { type: string; ref: string | null };
  capabilities: CapabilityView[];
  effectivePermissions?: CapabilityView[];
  denialReasons: Array<{ capabilityKey: string; reasonCode: string; reason: string }>;
  runtime?: RuntimeInfo;
}

interface FriendObject {
  externalUserId: string;
  displayName: string | null;
  relationship: 'owner' | 'third_party';
  isFriend: boolean;
  version: number;
  syncedAt: string | null;
  permissions: {
    receivePrivate: boolean | null;
    replyPrivate: boolean | null;
    initiatePrivate: boolean | null;
    readQzone: boolean | null;
    commentQzone: boolean | null;
    replyQzoneComment: boolean | null;
  };
  effective: Array<{ key: string; allowed: boolean; requiresApproval: boolean; reasonCode: string | null; source: string; implementationStatus: string; verificationStatus: string }>;
}

interface GroupObject {
  id: string;
  groupId: string;
  displayName: string | null;
  enabled: boolean;
  mode: 'close' | 'mention' | 'listen' | 'natural' | 'active';
  allowNaturalContinuation: boolean;
  allowProactiveTopic: boolean;
  allowVoice: boolean;
  allowText: boolean;
  allowImage: boolean;
  allowAudio: boolean;
  proactiveMaxPerHour: number;
  proactiveMaxPerDay: number;
  proactiveCooldownSeconds: number;
  dailyTokenBudget: number | null;
  version: number;
  effective: Array<{ key: string; allowed: boolean; requiresApproval: boolean; reasonCode: string | null; source: string; implementationStatus: string; verificationStatus: string }>;
}

interface ObjectsPayload {
  type: string;
  pluginId: string;
  friends?: FriendObject[];
  groups?: GroupObject[];
}

type Tri = 'inherit' | 'allow' | 'deny';
type FriendFlagKey = 'receivePrivate' | 'replyPrivate' | 'initiatePrivate' | 'readQzone' | 'commentQzone' | 'replyQzoneComment';
const FRIEND_FLAGS: Array<{ key: FriendFlagKey; label: string; capability: string; unsupported?: boolean }> = [
  { key: 'receivePrivate', label: '接收并理解私聊', capability: 'qq.private.receive' },
  { key: 'replyPrivate', label: '回复私聊', capability: 'qq.private.reply' },
  { key: 'initiatePrivate', label: '主动发起私聊', capability: 'qq.private.initiate' },
  { key: 'readQzone', label: '阅读 QQ 空间动态', capability: 'qq.qzone.read', unsupported: true },
  { key: 'commentQzone', label: '评论 QQ 空间动态', capability: 'qq.qzone.comment', unsupported: true },
  { key: 'replyQzoneComment', label: '回复 QQ 空间评论', capability: 'qq.qzone.reply', unsupported: true },
];

const IMPL_LABEL: Record<string, string> = {
  implemented: '已实现',
  partial: '部分实现',
  unsupported: '平台不支持',
  planned: '尚未实现',
};
const VERIFY_LABEL: Record<string, string> = {
  verified: '真实环境已验证',
  unverified: '仅受控环境验证',
  unsupported: '平台不支持',
  blocked: '真实环境阻塞',
};
const MODE_LABEL: Record<string, string> = {
  deny: '拒绝',
  draft: '仅草稿',
  confirm: '逐次确认',
  allow_simulated: '仅模拟',
  allow: '允许',
};
const GROUP_MODE_LABEL: Record<GroupObject['mode'], string> = {
  close: '关闭（不将内容送入模型）',
  mention: '仅回应提及',
  listen: '仅观察（潜水）',
  natural: '自然参与',
  active: '主动参与',
};

function triToFlag(v: Tri): boolean | null {
  if (v === 'inherit') return null;
  return v === 'allow';
}
function flagToTri(v: boolean | null): Tri {
  if (v === null) return 'inherit';
  return v ? 'allow' : 'deny';
}
function errorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'VERSION_CONFLICT') return '版本冲突：该配置已被其他操作更新，已重新读取服务端，请确认后重试。';
    if (err.code === 'CAPABILITY_UNSUPPORTED' || err.code === 'POLICY_DENIED') return `${err.message}${err.details ? `（${JSON.stringify(err.details).slice(0, 180)}）` : ''}`;
    return `${err.message}（${err.code}）`;
  }
  return err instanceof Error ? err.message : '操作失败';
}

function AccessBadge({ accessType }: { accessType: AccessType }) {
  const label = accessType === 'read' ? '只读' : accessType === 'write' ? '外部写入' : '资源消耗';
  return <Status label={label} tone={accessType === 'resource' ? 'error' : 'neutral'} />;
}

function FriendEditor({
  instanceId,
  friend,
  onSaved,
}: {
  instanceId: string;
  friend: FriendObject;
  onSaved: () => Promise<void>;
}) {
  const [draft, setDraft] = useState<Record<FriendFlagKey, Tri>>(() => ({
    receivePrivate: flagToTri(friend.permissions.receivePrivate),
    replyPrivate: flagToTri(friend.permissions.replyPrivate),
    initiatePrivate: flagToTri(friend.permissions.initiatePrivate),
    readQzone: flagToTri(friend.permissions.readQzone),
    commentQzone: flagToTri(friend.permissions.commentQzone),
    replyQzoneComment: flagToTri(friend.permissions.replyQzoneComment),
  }));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [proactiveOpen, setProactiveOpen] = useState(false);
  const [proactiveText, setProactiveText] = useState('');

  useEffect(() => {
    setDraft({
      receivePrivate: flagToTri(friend.permissions.receivePrivate),
      replyPrivate: flagToTri(friend.permissions.replyPrivate),
      initiatePrivate: flagToTri(friend.permissions.initiatePrivate),
      readQzone: flagToTri(friend.permissions.readQzone),
      commentQzone: flagToTri(friend.permissions.commentQzone),
      replyQzoneComment: flagToTri(friend.permissions.replyQzoneComment),
    });
    setErr(null);
    setNotice(null);
  }, [friend.version, friend.permissions.receivePrivate, friend.permissions.replyPrivate, friend.permissions.initiatePrivate, friend.permissions.readQzone, friend.permissions.commentQzone, friend.permissions.replyQzoneComment]);

  const save = async () => {
    setBusy(true);
    setErr(null);
    setNotice(null);
    try {
      await api.put(`/plugins/instances/${instanceId}/qq/friends/${encodeURIComponent(friend.externalUserId)}`, {
        expectedVersion: friend.version,
        receivePrivate: triToFlag(draft.receivePrivate),
        replyPrivate: triToFlag(draft.replyPrivate),
        initiatePrivate: triToFlag(draft.initiatePrivate),
        readQzone: triToFlag(draft.readQzone),
        commentQzone: triToFlag(draft.commentQzone),
        replyQzoneComment: triToFlag(draft.replyQzoneComment),
      });
      await onSaved();
      setNotice('已保存并重新读取服务端；有效权限以刷新后的服务端判定为准。');
    } catch (e) {
      setErr(errorMessage(e));
      await onSaved().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };

  const createDraft = async () => {
    if (!proactiveText.trim()) return;
    setBusy(true);
    setErr(null);
    setNotice(null);
    try {
      const res = await api.post<{ status: string; delivered: false; requiresApproval: true; draft?: { id?: string }; message?: string }>(
        `/plugins/instances/${instanceId}/qq/friends/${encodeURIComponent(friend.externalUserId)}/initiate`,
        { content: proactiveText.trim(), reason: '插件权限页发起' },
      );
      setProactiveText('');
      setProactiveOpen(false);
      setNotice(`${res.message ?? '已生成待审批草稿'}（状态：${res.status}，尚未发送）`);
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel className="stack">
      <div className="row">
        <div className="grow">
          <h2>{friend.displayName ? `${friend.displayName}（${friend.externalUserId}）` : friend.externalUserId}</h2>
          <p className="muted">
            {friend.relationship === 'owner' ? '主人 / 所有者' : '第三方联系人'} · 配置版本 v{friend.version}
            {friend.syncedAt ? ` · 同步于 ${new Date(friend.syncedAt).toLocaleString()}` : ''}
          </p>
        </div>
        <Status label={friend.relationship === 'owner' ? '主人' : '第三方'} tone={friend.relationship === 'owner' ? 'ok' : 'neutral'} />
        <Button variant="primary" busy={busy} onClick={() => void save()}>保存并重读</Button>
      </div>
      <div className="form-grid">
        {FRIEND_FLAGS.map((f) => {
          const eff = friend.effective.find((e) => e.key === f.capability);
          const unsupported = f.unsupported || eff?.implementationStatus === 'unsupported';
          return (
            <div key={f.key} className="sub-card stack-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="strong">{f.label}</span>
                {unsupported ? <Status label="平台不支持 · 不可开启" tone="error" /> : eff ? (
                  <Status
                    label={eff.allowed ? (eff.requiresApproval ? '有效（需审批）' : '当前有效') : `不可用：${eff.reasonCode ?? '未授权'}`}
                    tone={eff.allowed ? 'ok' : 'error'}
                  />
                ) : null}
              </div>
              <select
                aria-label={`${friend.externalUserId} ${f.label}`}
                className="control"
                value={unsupported ? 'inherit' : draft[f.key]}
                disabled={unsupported || busy}
                onChange={(e) => setDraft((cur) => ({ ...cur, [f.key]: e.target.value as Tri }))}
              >
                <option value="inherit">继承（跟随全局/默认策略）</option>
                <option value="allow">显式允许</option>
                <option value="deny">显式拒绝</option>
              </select>
              {eff?.reasonCode && !eff.allowed ? <div className="muted mt-1">拒绝原因：{eff.reasonCode}</div> : null}
            </div>
          );
        })}
      </div>
      <div className="toolbar-row">
        <Button onClick={() => setProactiveOpen((v) => !v)} disabled={busy}>
          {proactiveOpen ? '收起主动私聊草稿' : '发起受控主动私聊草稿'}
        </Button>
        <span className="muted-xs">仅生成待审批草稿；审批通过后经 OneBot 真实派发，失败或未确认前不会显示已发送。</span>
      </div>
      {proactiveOpen && (
        <div className="stack">
          <Field label="主动私聊内容" hint="1–2000 字；提交后进入待确认中心，审批绑定草稿版本与内容摘要。">
            <textarea rows={3} value={proactiveText} maxLength={2000} onChange={(e) => setProactiveText(e.target.value)} />
          </Field>
          <div className="inline-actions justify-end">
            <Button busy={busy} variant="primary" disabled={!proactiveText.trim()} onClick={() => void createDraft()}>提交草稿审批</Button>
          </div>
        </div>
      )}
      {notice && <div role="status" className="success-inline">{notice}</div>}
      {err && <State kind="error" text={err} />}
    </Panel>
  );
}

function GroupRow({ instanceId, group, onSaved }: { instanceId: string; group: GroupObject; onSaved: () => Promise<void> }) {
  const [mode, setMode] = useState<GroupObject['mode']>(group.mode);
  const [allowText, setAllowText] = useState(group.allowText);
  const [allowImage, setAllowImage] = useState(group.allowImage);
  const [allowAudio, setAllowAudio] = useState(group.allowAudio);
  const [maxHour, setMaxHour] = useState(String(group.proactiveMaxPerHour));
  const [maxDay, setMaxDay] = useState(String(group.proactiveMaxPerDay));
  const [cooldown, setCooldown] = useState(String(group.proactiveCooldownSeconds));
  const [budget, setBudget] = useState(group.dailyTokenBudget === null ? '' : String(group.dailyTokenBudget));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    setMode(group.mode);
    setAllowText(group.allowText);
    setAllowImage(group.allowImage);
    setAllowAudio(group.allowAudio);
    setMaxHour(String(group.proactiveMaxPerHour));
    setMaxDay(String(group.proactiveMaxPerDay));
    setCooldown(String(group.proactiveCooldownSeconds));
    setBudget(group.dailyTokenBudget === null ? '' : String(group.dailyTokenBudget));
    setErr(null);
    setNotice(null);
  }, [group.version]);

  const save = async () => {
    setBusy(true);
    setErr(null);
    setNotice(null);
    try {
      const toInt = (v: string, label: string) => {
        const n = Number(v);
        if (!Number.isInteger(n) || n < 0) throw new Error(`${label}必须为非负整数`);
        return n;
      };
      const body: Record<string, unknown> = {
        displayName: group.displayName,
        enabled: mode !== 'close',
        mode,
        allowText,
        allowImage,
        allowAudio,
        allowNaturalContinuation: mode === 'natural' || mode === 'active',
        allowProactiveTopic: mode === 'active' || group.allowProactiveTopic,
        allowVoice: group.allowVoice,
        proactiveMaxPerHour: toInt(maxHour, '每小时主动发言上限'),
        proactiveMaxPerDay: toInt(maxDay, '每日主动发言上限'),
        proactiveCooldownSeconds: toInt(cooldown, '主动发言冷却秒数'),
        dailyTokenBudget: budget.trim() === '' ? null : toInt(budget, '群每日 Token 预算'),
        expectedVersion: group.version,
      };
      await api.put(`/plugins/instances/${instanceId}/qq/groups/${encodeURIComponent(group.groupId)}`, body);
      await onSaved();
      setNotice('已保存并重新读取服务端；有效权限已按最新配置重新计算。');
    } catch (e) {
      setErr(errorMessage(e));
      await onSaved().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };

  const effectiveSummary = group.effective.map((e) => `${e.key}: ${e.allowed ? (e.requiresApproval ? '有效·需审批' : '有效') : (e.reasonCode ?? '不可用')}`).join('；');
  return (
    <Panel className="stack">
      <div className="row">
        <div className="grow">
          <h2>{group.displayName ? `${group.displayName}（${group.groupId}）` : group.groupId}</h2>
          <p className="muted">
            配置版本 v{group.version} · 本群独立 Token 预算统计
            {group.effective.length ? ` · ${effectiveSummary}` : ''}
          </p>
        </div>
        <Status label={group.enabled ? '已启用' : '已关闭'} tone={group.enabled ? 'ok' : 'neutral'} />
      </div>
      <div className="form-grid">
        <Field label="参与模式">
          <select value={mode} disabled={busy} onChange={(e) => setMode(e.target.value as GroupObject['mode'])}>
            {Object.entries(GROUP_MODE_LABEL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </Field>
        <Field label="文字感知">
          <select value={allowText ? '1' : '0'} disabled={busy} onChange={(e) => setAllowText(e.target.value === '1')}>
            <option value="1">允许</option><option value="0">禁止</option>
          </select>
        </Field>
        <Field label="图片感知">
          <select value={allowImage ? '1' : '0'} disabled={busy} onChange={(e) => setAllowImage(e.target.value === '1')}>
            <option value="0">禁止</option><option value="1">允许</option>
          </select>
        </Field>
        <Field label="语音感知">
          <select value={allowAudio ? '1' : '0'} disabled={busy} onChange={(e) => setAllowAudio(e.target.value === '1')}>
            <option value="0">禁止</option><option value="1">允许</option>
          </select>
        </Field>
        <Field label="每小时主动发言上限">
          <input type="number" min={0} max={120} value={maxHour} disabled={busy} onChange={(e) => setMaxHour(e.target.value)} />
        </Field>
        <Field label="每日主动发言上限">
          <input type="number" min={0} max={1000} value={maxDay} disabled={busy} onChange={(e) => setMaxDay(e.target.value)} />
        </Field>
        <Field label="主动发言冷却（秒）">
          <input type="number" min={0} max={86400} value={cooldown} disabled={busy} onChange={(e) => setCooldown(e.target.value)} />
        </Field>
        <Field label="每日 Token 预算" hint="留空=不限制；按本群独立累计">
          <input type="number" min={0} value={budget} disabled={busy} onChange={(e) => setBudget(e.target.value)} />
        </Field>
      </div>
      <div className="inline-actions justify-end">
        <Button variant="primary" busy={busy} onClick={() => void save()}>保存并重读</Button>
      </div>
      {notice && <div role="status" className="success-inline">{notice}</div>}
      {err && <State kind="error" text={err} />}
    </Panel>
  );
}

export function PluginPermissionPanel({ instanceId, pluginId }: { instanceId: string; pluginId: string }) {
  const [data, setData] = useState<CapabilitiesPayload | null>(null);
  const [objects, setObjects] = useState<ObjectsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [policyDraft, setPolicyDraft] = useState<{ mode: string; maxPerHour: string; maxPerDay: string; cooldownSeconds: string }>({ mode: 'confirm', maxPerHour: '', maxPerDay: '', cooldownSeconds: '' });
  const [newGroupId, setNewGroupId] = useState('');

  const load = async () => {
    setLoading(true);
    setErr(null);
    try {
      const caps = await api.get<CapabilitiesPayload>(`/plugins/instances/${instanceId}/capabilities`);
      setData(caps);
      if (pluginId === 'qq-onebot') {
        const obj = await api.get<ObjectsPayload>(`/plugins/instances/${instanceId}/permission-objects?type=all`);
        setObjects(obj);
      } else {
        setObjects(null);
      }
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    /* eslint-disable-next-line react-hooks/exhaustive-deps */
  }, [instanceId, pluginId]);

  const capabilities = data?.capabilities ?? [];
  const friendObjects = objects?.friends ?? [];
  const groupObjects = objects?.groups ?? [];
  const runtime = data?.runtime;
  const isQq = pluginId === 'qq-onebot';
  const isBili = pluginId === 'bilibili';

  const startEdit = (c: CapabilityView) => {
    setEditing(c.key);
    const cfg = c.policyConfig ?? {};
    setPolicyDraft({
      mode: c.policyMode ?? 'confirm',
      maxPerHour: cfg.maxPerHour === undefined || cfg.maxPerHour === null ? '' : String(cfg.maxPerHour),
      maxPerDay: cfg.maxPerDay === undefined || cfg.maxPerDay === null ? '' : String(cfg.maxPerDay),
      cooldownSeconds: cfg.cooldownSeconds === undefined || cfg.cooldownSeconds === null ? '' : String(cfg.cooldownSeconds),
    });
    setNotice(null);
    setErr(null);
  };

  const savePolicy = async (c: CapabilityView) => {
    if (c.implementationStatus === 'unsupported' && policyDraft.mode !== 'deny') {
      setErr('平台不支持或尚未实现的能力不可开启，只能保持拒绝。');
      return;
    }
    setBusy(`policy-${c.key}`);
    setErr(null);
    setNotice(null);
    try {
      const config: Record<string, unknown> = {};
      const putNum = (key: string, raw: string, label: string) => {
        if (raw.trim() === '') return;
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 0) throw new Error(`${label}必须为非负整数`);
        config[key] = n;
      };
      putNum('maxPerHour', policyDraft.maxPerHour, '每小时上限');
      putNum('maxPerDay', policyDraft.maxPerDay, '每日上限');
      putNum('cooldownSeconds', policyDraft.cooldownSeconds, '冷却秒数');
      await api.put(`/plugins/instances/${instanceId}/permissions`, {
        capabilityKey: c.key,
        subjectType: 'global',
        subjectRef: '*',
        mode: policyDraft.mode,
        config,
        expectedVersion: c.policyVersion,
      });
      setEditing(null);
      await load();
      setNotice('默认策略已保存并重新读取服务端；实际有效权限以最新查询为准。');
    } catch (e) {
      setErr(errorMessage(e));
      await load().catch(() => undefined);
    } finally {
      setBusy('');
    }
  };

  const syncFriends = async () => {
    setBusy('sync-friends');
    setErr(null);
    setNotice(null);
    try {
      const res = await api.post<{ synced?: number; items?: unknown[] }>(`/plugins/instances/${instanceId}/qq/friends/sync`, {});
      await load();
      setNotice(`好友目录已同步（${res.synced ?? res.items?.length ?? 0} 条）；未配置项保持继承，不会自动允许。`);
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy('');
    }
  };

  const addOrEditGroup = async () => {
    const gid = groupObjects.find((g) => g.groupId === newGroupId.trim())?.groupId ?? newGroupId.trim();
    if (!gid) return;
    setBusy('new-group');
    setErr(null);
    setNotice(null);
    try {
      await api.put(`/plugins/instances/${instanceId}/qq/groups/${encodeURIComponent(gid)}`, {
        enabled: true,
        mode: 'listen',
        expectedVersion: groupObjects.some((g) => g.groupId === gid) ? groupObjects.find((g) => g.groupId === gid)!.version : 0,
      });
      setNewGroupId('');
      await load();
      setNotice('已创建/更新群配置并重新读取服务端；默认为仅观察，不对外发言。');
    } catch (e) {
      setErr(errorMessage(e));
      await load().catch(() => undefined);
    } finally {
      setBusy('');
    }
  };

  const grouped = useMemo(() => ({
    qq: capabilities.filter((c) => c.key.startsWith('qq.')),
    bili: capabilities.filter((c) => c.key.startsWith('bilibili.')),
    other: capabilities.filter((c) => !c.key.startsWith('qq.') && !c.key.startsWith('bilibili.')),
  }), [capabilities]);

  if (loading && !data) {
    return <Panel><State kind="loading" text="正在读取真实插件能力与权限…" /></Panel>;
  }
  if (err && !data) {
    return <Panel><State kind="error" text={err} retry={() => void load()} /></Panel>;
  }
  if (!data) return null;

  const friendlyReason = (c: CapabilityView): string => {
    switch (c.reasonCode) {
      case 'TARGET_REQUIRED': return '请先在下方选择具体好友查看该项权限';
      case 'GROUP_REQUIRED': return '请先在下方选择具体 QQ 群查看该项权限';
      case 'CAPABILITY_UNSUPPORTED': return '平台暂不支持此能力';
      case 'CAPABILITY_DISABLED': return '功能开关尚未开启';
      case 'LOGIN_REQUIRED': return '请先登录对应平台账号';
      case 'PLUGIN_DISABLED': return '插件当前未启用';
      case 'GLOBAL_POLICY_DENIED': return '已被全局安全策略禁止';
      case 'APPROVAL_REQUIRED': return '执行前需要你逐次确认';
      case 'QUIET_HOURS_ACTIVE': return '当前处于安静时段，已暂停后台主动行为';
      case 'SLEEP_MODE': return '当前处于休眠模式';
      case 'ACTION_POLICY_READ_ONLY': return '当前自主策略为只读模式';
      default: return c.reason || '默认未授权';
    }
  };

  const renderCapability = (c: CapabilityView) => {
    const unsupported = c.implementationStatus === 'unsupported';
    const needsTarget = c.reasonCode === 'TARGET_REQUIRED' || c.reasonCode === 'GROUP_REQUIRED';
    const effectiveText = c.effectiveAllowed
      ? (c.requiresApproval ? '已开启（需逐次确认）' : '已开启')
      : needsTarget
        ? '按对象单独配置'
        : unsupported
          ? '平台暂不支持'
          : (c.requiresApproval ? '需逐次确认' : '未开启');
    return (
      <div key={c.key} className="item-card stack-xs">
        <div className="flex flex-wrap items-start gap-2">
          <div className="grow">
            <div className="flex flex-wrap items-center gap-2">
              <span className="strong">{c.title}</span>
              <AccessBadge accessType={c.accessType} />
              <span className={c.effectiveAllowed ? 'success-inline text-xs' : needsTarget ? 'muted-xs' : 'error-inline text-xs'}>
                有效权限：{effectiveText}
              </span>
            </div>
            <p className="muted mt-1">{c.description}</p>
            {!c.effectiveAllowed && !unsupported && (
              <div className={needsTarget ? 'muted-xs mt-1' : 'error-inline mt-1 text-xs'}>
                说明：{friendlyReason(c)}
              </div>
            )}
          </div>
          <Button
            disabled={unsupported}
            variant="secondary"
            onClick={() => (editing === c.key ? setEditing(null) : startEdit(c))}
          >
            {unsupported ? '暂未开放' : editing === c.key ? '收起策略' : `调整策略${c.hasPolicy ? ` · ${MODE_LABEL[c.policyMode ?? 'deny'] ?? c.policyMode}` : ''}`}
          </Button>
        </div>
        <details className="muted-xs mt-1">
          <summary className="cursor-pointer">高级诊断 · 技术标识与校验明细</summary>
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs">
            <span>能力键：<span className="mono">{c.key}</span></span>
            <span>实现：<b>{IMPL_LABEL[c.implementationStatus] ?? c.implementationStatus}</b></span>
            <span>平台支持：<b>{c.platformSupported ? '是' : '否'}</b></span>
            <span>用户配置：<b>{c.userConfigured ? '已有配置' : '默认/未配置'}</b>{c.policyVersion ? `（策略 v${c.policyVersion}）` : '（无显式策略）'}</span>
            <span>真实环境：<b>{VERIFY_LABEL[c.verificationStatus] ?? c.verificationStatus}</b></span>
            {c.configSwitch && (
              <span>
                配置开关 {c.configSwitch}：显式值 {c.configuredValue === null ? '未配置（继承默认）' : c.configuredValue ? '允许' : '拒绝'}，生效值 {c.effectiveConfigValue ? '允许' : '拒绝'}
              </span>
            )}
          </div>
          <div className="muted-xs mt-1">验证说明：{c.verificationNote}</div>
          {!c.effectiveAllowed && c.reasonCode && <div className="muted-xs mt-1">原因码：{c.reasonCode}</div>}
          {c.supportsObjectPermission && (
            <div className="muted-xs mt-1">支持对象级权限：{isQq || isBili ? '是（逐好友/逐群/对象策略）' : '是'}{c.supportsAutonomous ? ' · 支持自主发起' : ' · 不支持自主发起'}</div>
          )}
        </details>
        {editing === c.key && !unsupported && (
          <div className="sub-card mt-2">
            <div className="form-grid">
              <Field label="默认授权方式" hint="默认拒绝；可设为逐次确认或允许（仅对已实现能力）">
                <select value={policyDraft.mode} onChange={(e) => setPolicyDraft((d) => ({ ...d, mode: e.target.value }))}>
                  {Object.entries(MODE_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </select>
              </Field>
              <Field label="每小时上限" hint="留空=不限">
                <input type="number" min={0} max={1000} value={policyDraft.maxPerHour} onChange={(e) => setPolicyDraft((d) => ({ ...d, maxPerHour: e.target.value }))} />
              </Field>
              <Field label="每日上限" hint="留空=不限">
                <input type="number" min={0} max={10000} value={policyDraft.maxPerDay} onChange={(e) => setPolicyDraft((d) => ({ ...d, maxPerDay: e.target.value }))} />
              </Field>
              <Field label="冷却（秒）" hint="留空=无冷却">
                <input type="number" min={0} max={86400} value={policyDraft.cooldownSeconds} onChange={(e) => setPolicyDraft((d) => ({ ...d, cooldownSeconds: e.target.value }))} />
              </Field>
            </div>
            <div className="inline-actions mt-2">
              <Button variant="primary" busy={busy === `policy-${c.key}`} onClick={() => void savePolicy(c)}>保存策略</Button>
              <span className="muted">保存时自动校验服务端版本，防止多端覆盖；资源消耗类能力仍需独立确认。</span>
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="stack">
      <Panel className="stack">
        <div className="row">
          <div className="grow">
            <h2>能力与权限</h2>
            <p className="muted">控制伙伴在这个插件里能看什么、能做什么；未实现或平台不支持的能力会自动保持关闭。</p>
          </div>
          <Button busy={busy === 'refresh'} onClick={() => void load()}>刷新状态</Button>
        </div>
        <Facts rows={[
          ['插件状态', data.enabled ? '已启用' : '已停用'],
          ['账号状态', runtime?.accountStatus ?? data.accountStatus ?? '未知'],
          ['自主行动模式', runtime?.actionPolicyMode === 'read_only' ? '仅查看（只读）' : runtime?.actionPolicyMode === 'low_risk_auto' ? '低风险可自主执行' : '对外操作逐次确认'],
          ['安静与休眠', `${runtime?.sleepMode ? '休眠中' : '正常'} · ${runtime?.quietHoursEnabled ? `安静时段 ${runtime.quietHoursStart}–${runtime.quietHoursEnd}` : '未设安静时段'}`],
        ]} />
        <details className="muted-xs">
          <summary className="cursor-pointer">高级状态信息（实例标识、审批与来源）</summary>
          <div className="mt-2">
            <Facts rows={[
              ['插件与实例', `${data.pluginId} · ${instanceId.slice(0, 8)}`],
              ['安装审批', data.runtime?.approved ?? data.installApproved ? '已批准' : '未批准'],
              ['信任级别', data.trustLevel === 'first_party' ? '第一方插件' : '第三方插件'],
              ['低风险自主清单', runtime?.lowRiskCapabilities?.length ? runtime.lowRiskCapabilities.join('、') : '空'],
            ]} />
          </div>
        </details>
        { (notice || err) && (notice ? <div role="status" className="success-inline">{notice}</div> : <State kind="error" text={err ?? ''} retry={() => void load()} />)}
      </Panel>

      <Panel className="stack">
        <h2>能力权限列表（{capabilities.length} 项）</h2>
        {capabilities.length === 0 ? <State kind="empty" text="该实例尚未声明能力" /> : capabilities.map(renderCapability)}
      </Panel>

      {isQq && (
        <>
          <Panel className="stack">
            <div className="row">
              <div className="grow">
                <h2>QQ 逐好友权限（{friendObjects.length} 位）</h2>
                <p className="muted">主人与第三方明确区分；三态：继承/显式允许/显式拒绝。局部允许不能突破全局禁止与隐私限制。</p>
              </div>
              <Button busy={busy === 'sync-friends'} onClick={() => void syncFriends()}>同步好友列表</Button>
            </div>
            {friendObjects.length === 0 ? <State kind="empty" text="尚未同步好友。请先配置并连接 OneBot，再点击同步好友列表。" /> : friendObjects.map((f) => (
              <FriendEditor key={`${f.externalUserId}-${f.version}`} instanceId={instanceId} friend={f} onSaved={load} />
            ))}
          </Panel>

          <Panel className="stack">
            <div>
              <h2>QQ 逐群参与策略（{groupObjects.length} 个群）</h2>
              <p className="muted">每个群独立配置模式、文字/图片/语音感知、主动发言频率与每日 Token 预算；关闭群聊不将内容送入模型，仅观察不对外发言，仅回应提及不自主插话。</p>
            </div>
            <div className="row">
              <div className="grow">
                <Field label="添加或重新配置群号" hint="新群默认仅观察（listen），不会自动对外发言">
                  <input value={newGroupId} placeholder="输入 QQ 群号" onChange={(e) => setNewGroupId(e.target.value)} />
                </Field>
              </div>
              <Button busy={busy === 'new-group'} disabled={!newGroupId.trim()} onClick={() => void addOrEditGroup()}>添加/校准群配置</Button>
            </div>
            {groupObjects.length === 0 ? <State kind="empty" text="尚未配置任何 QQ 群。关闭的群不会进入模型；添加后默认为仅观察模式。" /> : groupObjects.map((g) => (
              <GroupRow key={`${g.groupId}-${g.version}`} instanceId={instanceId} group={g} onSaved={load} />
            ))}
          </Panel>
        </>
      )}

      {isBili && (
        <Panel className="stack">
          <h2>B站能力状态</h2>
          <p className="muted">只读探索（浏览/搜索/推荐/热门/关注/动态/评论阅读）与外部写入（评论/回复/点赞/收藏/关注/投币/动态发布/私信）及资源消耗能力分开判定；未实现的私信、动态发布、投币等保持禁用。</p>
          <div className="muted">
            只读能力：{grouped.bili.filter((c) => c.accessType === 'read').length} 项 ·
            外部写入：{grouped.bili.filter((c) => c.accessType === 'write').length} 项 ·
            资源消耗：{grouped.bili.filter((c) => c.accessType === 'resource').length} 项 ·
            当前有效：{grouped.bili.filter((c) => c.effectiveAllowed).length} 项
          </div>
        </Panel>
      )}

      {!isQq && !isBili && grouped.other.length > 0 && (
        <Panel className="stack">
          <h2>通用能力声明</h2>
          <p className="muted">第三方插件按 Manifest 声明的能力类型、实现/验证状态与默认权限展示；插件不能自行声明免除核心权限检查。</p>
        </Panel>
      )}
    </div>
  );
}
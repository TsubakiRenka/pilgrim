import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import { useAuth } from '../auth/auth';
import { Badge, Button, Card, Empty, PageHeader, Spinner, formatDate } from '../components/ui';
import { ProactiveSettingsCard } from './System';
import { MediaManager } from '../components/MediaManager';

const LINKS = [
  { to: '/memories', title: '记忆卡', desc: '查看/编辑/置顶/遗忘记忆条目，理解来源与可见域。' },
  { to: '/goals', title: '目标', desc: '目标进度、预算、动机与兴趣关联；可发起只读探索。' },
  { to: '/interests', title: '兴趣', desc: '兴趣画像、证据与状态转换。' },
  { to: '/proposals', title: '提案审批', desc: '反思、世界状态、兴趣、反馈带来的偏好/记忆纠正提案，都需要你确认后才生效。' },
  { to: '/relationship', title: '关系', desc: '关系状态与边界；暂停/结束后停止非必要主动联系。' },
];

interface WorldEntry {
  id: string;
  statement?: string;
  confidence?: number;
  status?: string;
  created_at?: string;
  createdAt?: string;
}

interface TimelineItem {
  id: string;
  kind: string;
  phase: string;
  resultCode?: string;
  title: string;
  summary?: string;
  occurredAt: string;
  refs: { type: string; id: string }[];
}

interface PreferenceVersion {
  id: string;
  versionNo: number;
  statement: string;
  normalizedClaims: string[];
  category: string;
  scopeKind: string;
  scopeKey: string | null;
  explicitRequest: boolean;
  sourceKind: string;
  confidence: number;
  status: string;
  createdAt: string;
  supersededAt: string | null;
}

interface PreferenceProfile {
  id: string;
  profileKey: string;
  category: string;
  state: string;
  currentVersionNo: number;
  createdAt: string;
  updatedAt: string;
  currentVersion: PreferenceVersion | null;
  versions: PreferenceVersion[];
}

const KIND_LABEL: Record<string, string> = {
  feedback: '反馈',
  preference: '偏好',
  memory: '记忆',
  knowledge: '知识',
  research: '研究',
  behavior: '行为',
  action: '行动',
  proactive: '主动表达',
  relationship: '关系',
  motivation: '动机',
  contact_control: '联系控制',
};

const PHASE_LABEL: Record<string, string> = {
  planned: '已计划',
  queued: '已入队',
  attempted: '已尝试',
  failed: '失败',
  skipped: '已跳过',
  completed: '已完成',
};

const CATEGORY_LABEL: Record<string, string> = {
  tone: '语气',
  format: '格式',
  timing: '时机',
  topic: '话题',
  boundary: '边界',
  interaction: '互动',
  other: '其他',
};

const SCOPE_LABEL: Record<string, string> = {
  global: '全局',
  conversation: '当前会话',
  occasion: '特定场合',
};

function TimelinePanel() {
  const [kind, setKind] = useState('');
  const [items, setItems] = useState<TimelineItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = async (nextCursor: string | null, append: boolean, kindFilter = kind) => {
    setLoading(true);
    setError(null);
    try {
      const p = new URLSearchParams();
      p.set('limit', '30');
      if (kindFilter) p.set('types', kindFilter);
      if (nextCursor) p.set('cursor', nextCursor);
      const res = await api.get<{ items: TimelineItem[]; nextCursor?: string | null }>(`/growth/timeline?${p.toString()}`);
      setItems((prev) => (append ? [...prev, ...(res.items ?? [])] : res.items ?? []));
      setCursor(res.nextCursor ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : '时间线加载失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load(null, false, kind);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind]);

  return (
    <Card className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-base font-semibold text-slate-800">成长时间线</div>
          <p className="mt-1 text-xs text-slate-600">
            聚合反馈、偏好版本、记忆纠正、知识/研究、行为与主动表达等真实事件，仅展示摘录，不复制原始笔记或敏感内容。
          </p>
        </div>
        <select
          aria-label="按类型筛选时间线"
          className="rounded-lg border border-slate-300 px-2 py-1.5 text-sm"
          value={kind}
          onChange={(e) => setKind(e.target.value)}
        >
          <option value="">全部类型</option>
          {Object.entries(KIND_LABEL).map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
      </div>
      {error && <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">{error}</div>}
      {loading && items.length === 0 ? (
        <Spinner />
      ) : items.length > 0 ? (
        <ol className="divide-y divide-slate-100">
          {items.map((it) => (
            <li key={it.id} className="flex items-start gap-3 py-3 text-sm">
              <div className="mt-0.5 flex shrink-0 flex-wrap items-center gap-1">
                <Badge tone="blue">{KIND_LABEL[it.kind] ?? it.kind}</Badge>
                <Badge tone={it.phase === 'failed' ? 'red' : it.phase === 'skipped' ? 'gray' : 'green'}>
                  {PHASE_LABEL[it.phase] ?? it.phase}
                </Badge>
              </div>
              <div className="min-w-0 flex-1">
                <div className="font-medium text-slate-800">{it.title}</div>
                {it.summary && <div className="mt-0.5 break-words text-xs leading-relaxed text-slate-600">{it.summary}</div>}
                <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-500">
                  <span>{formatDate(it.occurredAt)}</span>
                  {it.resultCode && <span>结果：{it.resultCode}</span>}
                  {it.refs?.length > 0 && (
                    <span>
                      引用：
                      {it.refs
                        .slice(0, 3)
                        .map((r) => `${r.type}:${r.id.slice(0, 8)}`)
                        .join('、')}
                    </span>
                  )}
                </div>
              </div>
            </li>
          ))}
        </ol>
      ) : (
        <Empty text="暂无时间线记录" />
      )}
      {cursor && (
        <div>
          <Button variant="secondary" loading={loading} onClick={() => void load(cursor, true)}>
            加载更多
          </Button>
        </div>
      )}
    </Card>
  );
}

function PreferencesPanel() {
  const qc = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const query = useQuery({
    queryKey: ['preferences', 'all'],
    queryFn: () => api.get<{ items: PreferenceProfile[]; nextCursor?: string | null }>('/preferences?state=all&limit=50'),
  });

  const rollback = async (profile: PreferenceProfile, versionNo: number) => {
    setBusy(`${profile.id}:${versionNo}`);
    setError(null);
    try {
      await api.post(`/preferences/profiles/${profile.id}/rollback`, {
        versionNo,
        clientRequestId: `ui-rollback-${profile.id}-${versionNo}-${Date.now()}`,
      });
      await qc.invalidateQueries({ queryKey: ['preferences'] });
      await qc.invalidateQueries({ queryKey: ['growth-timeline'] });
    } catch (err) {
      setError(err instanceof Error ? err.message : '回滚失败');
    } finally {
      setBusy(null);
    }
  };

  const retract = async (profile: PreferenceProfile) => {
    setBusy(`${profile.id}:retract`);
    setError(null);
    try {
      await api.post(`/preferences/profiles/${profile.id}/retract`, {
        clientRequestId: `ui-retract-${profile.id}-${Date.now()}`,
      });
      await qc.invalidateQueries({ queryKey: ['preferences'] });
      await qc.invalidateQueries({ queryKey: ['growth-timeline'] });
    } catch (err) {
      setError(err instanceof Error ? err.message : '撤回失败');
    } finally {
      setBusy(null);
    }
  };

  return (
    <Card className="space-y-3">
      <div>
        <div className="text-base font-semibold text-slate-800">偏好与修正</div>
        <p className="mt-1 text-xs text-slate-600">
          偏好版本不可变；回滚会生成新版本，撤回后不再注入对话上下文。明确要求优先于推断偏好，待确认提案不会直接生效。
        </p>
      </div>
      {error && <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">{error}</div>}
      {query.isLoading ? (
        <Spinner />
      ) : query.data?.items?.length ? (
        <div className="space-y-3">
          {query.data.items.map((p) => {
            const current = p.currentVersion;
            return (
              <div key={p.id} className="rounded-xl border border-slate-200 bg-white p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge tone={p.state === 'active' ? 'green' : 'gray'}>{p.state === 'active' ? '生效中' : '已撤回'}</Badge>
                    <Badge tone="blue">{CATEGORY_LABEL[p.category] ?? p.category}</Badge>
                    <Badge>
                      {SCOPE_LABEL[current?.scopeKind ?? 'global'] ?? current?.scopeKind}
                      {current?.scopeKey ? `：${current.scopeKey.slice(0, 8)}` : ''}
                    </Badge>
                    {current?.explicitRequest && <Badge tone="amber">明确要求</Badge>}
                    <span className="text-xs text-slate-500">当前版本 v{p.currentVersionNo}</span>
                  </div>
                  {p.state === 'active' && (
                    <Button
                      variant="danger"
                      loading={busy === `${p.id}:retract`}
                      onClick={() => void retract(p)}
                    >
                      撤回偏好
                    </Button>
                  )}
                </div>
                {current ? (
                  <div className="mt-2 rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-800">{current.statement}</div>
                ) : (
                  <div className="mt-2 text-sm text-slate-500">暂无生效版本</div>
                )}
                {current && current.normalizedClaims.length > 0 && (
                  <div className="mt-1.5 text-xs text-slate-500">要点：{current.normalizedClaims.join('；')}</div>
                )}
                <div className="mt-2 space-y-1.5">
                  {p.versions.map((v) => (
                    <div key={v.id} className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-slate-100 px-2.5 py-2 text-xs">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium text-slate-700">v{v.versionNo}</span>
                          <Badge tone={v.status === 'active' ? 'green' : v.status === 'retracted' ? 'red' : 'gray'}>{v.status}</Badge>
                          <span className="text-slate-500">{v.sourceKind}</span>
                          {v.explicitRequest && <Badge tone="amber">明确要求</Badge>}
                          <span className="text-slate-500">{formatDate(v.createdAt)}</span>
                        </div>
                        <div className="mt-1 break-words text-slate-700">{v.statement}</div>
                      </div>
                      {p.state === 'active' && v.status !== 'active' && (
                        <Button
                          variant="secondary"
                          loading={busy === `${p.id}:${v.versionNo}`}
                          onClick={() => void rollback(p, v.versionNo)}
                        >
                          回滚到此版本
                        </Button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <Empty text="还没有偏好记录；可在对话回复的反馈栏提交偏好或纠正" />
      )}
    </Card>
  );
}

interface ContactControl {
  id: string;
  kind: 'pause_all' | 'reduce_topic';
  topicKey: string | null;
  topicLabel: string | null;
  state: 'active' | 'resumed';
  sourceMessageId: string | null;
  createdAt: string;
  updatedAt: string;
  resumedAt: string | null;
}

function ContactControlsCard() {
  const qc = useQueryClient();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const query = useQuery({
    queryKey: ['contact-controls', 'active'],
    queryFn: () => api.get<{ items: ContactControl[]; nextCursor?: string | null }>('/contact-controls?state=active&limit=50'),
  });

  const resume = async (control: ContactControl) => {
    if (busyId) return;
    setBusyId(control.id);
    setError(null);
    setNotice(null);
    try {
      await api.post(`/contact-controls/${control.id}/resume`, {
        clientRequestId: `ui-contact-resume-${control.id}-${Date.now()}`,
      });
      setNotice('已恢复，之后可按正常节奏接收主动消息；不会补发暂停期间的内容。');
      await qc.invalidateQueries({ queryKey: ['contact-controls'] });
      await qc.invalidateQueries({ queryKey: ['growth-timeline'] });
    } catch (err) {
      setError(err instanceof Error ? err.message : '恢复失败');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Card className="space-y-3">
      <div>
        <div className="text-base font-semibold text-slate-800">主动表达与联系节奏</div>
        <p className="mt-1 text-xs text-slate-600">
          暂停只影响主动消息，普通聊天正常。恢复后不会补发暂停期间的内容，也不会创建新的主动消息。
        </p>
      </div>
      {notice && <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{notice}</div>}
      {error && <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">{error}</div>}
      {query.isLoading ? (
        <Spinner />
      ) : query.data?.items?.length ? (
        <ul className="divide-y divide-slate-100 text-sm">
          {query.data.items.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
              <div className="min-w-0">
                <div className="font-medium text-slate-800">
                  {c.kind === 'pause_all' ? '暂停全部主动提醒' : `减少类别：${c.topicLabel ?? c.topicKey ?? '未知类别'}`}
                </div>
                <div className="mt-0.5 text-xs text-slate-500">设置时间：{formatDate(c.createdAt)}</div>
              </div>
              <Button variant="secondary" loading={busyId === c.id} disabled={busyId !== null} onClick={() => void resume(c)}>
                恢复
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <Empty text="当前没有生效中的联系控制；可在那条主动消息下方选择暂停或减少这类提醒" />
      )}
    </Card>
  );
}

export default function Growth() {
  const { me } = useAuth();
  const isOwner = me?.user.role === 'owner';
  const [tab, setTab] = useState<'overview' | 'timeline' | 'preferences' | 'media'>('overview');
  const world = useQuery({
    queryKey: ['autonomy-world-entries'],
    queryFn: () => api.get<{ items: WorldEntry[] }>('/autonomy/world-entries'),
  });
  const attention = useQuery({
    queryKey: ['autonomy-attention'],
    queryFn: () =>
      api.get<{ items: { id: string; modality?: string; attention_score?: number; attention_reason?: string; attention_evaluated_at?: string }[] }>(
        '/autonomy/attention',
      ),
  });
  return (
    <div className="space-y-5">
      <PageHeader
        title="记忆与成长"
        description="把伙伴的记忆、目标、兴趣、反馈偏好、时间线和主动行为集中在一个入口；所有成长变更仍走提案审批与权限边界。"
      />
      {isOwner && (
        <div className="flex flex-wrap gap-2">
          {(
            [
              ['overview', '成长概览'],
              ['timeline', '成长时间线'],
              ['preferences', '偏好与修正'],
              ['media', '媒体与设备'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={`rounded-lg border px-3 py-1.5 text-sm ${
                tab === id
                  ? 'border-indigo-300 bg-indigo-50 font-medium text-indigo-700'
                  : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      )}

      {tab === 'timeline' && isOwner ? (
        <TimelinePanel />
      ) : tab === 'preferences' && isOwner ? (
        <PreferencesPanel />
      ) : tab === 'media' && isOwner ? (
        <MediaManager />
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {LINKS.map((l) => (
              <Link key={l.to} to={l.to} className="block rounded-xl border border-slate-200 bg-white p-4 hover:border-indigo-200 hover:bg-indigo-50/30">
                <div className="text-sm font-semibold text-slate-800">{l.title}</div>
                <p className="mt-1 text-xs leading-relaxed text-slate-600">{l.desc}</p>
              </Link>
            ))}
          </div>

          {isOwner && <ProactiveSettingsCard />}
          {isOwner && <ContactControlsCard />}

          <Card className="space-y-3">
            <div>
              <div className="text-base font-semibold text-slate-800">世界模型候选（只读展示）</div>
              <p className="mt-1 text-xs text-slate-600">从对话中抽取的候选事实先进入提案审批，不会自动覆盖身份或核心事实。</p>
            </div>
            {world.isLoading ? (
              <Spinner />
            ) : world.data?.items?.length ? (
              <ul className="divide-y divide-slate-100 text-sm">
                {world.data.items.slice(0, 12).map((e) => (
                  <li key={e.id} className="flex items-start justify-between gap-3 py-2">
                    <div className="min-w-0">
                      <div className="text-slate-700">{e.statement}</div>
                      <div className="text-xs text-slate-600">{formatDate(e.createdAt ?? e.created_at)}</div>
                    </div>
                    <Badge tone="amber">{e.status ?? 'candidate'}</Badge>
                  </li>
                ))}
              </ul>
            ) : (
              <Empty text="暂无候选世界条目" />
            )}
          </Card>

          <Card className="space-y-3">
            <div>
              <div className="text-base font-semibold text-slate-800">感知注意力最近评估</div>
              <p className="mt-1 text-xs text-slate-600">规则分仅用于调度与排序，不当作事实；低分仅留档。</p>
            </div>
            {attention.isLoading ? (
              <Spinner />
            ) : attention.data?.items?.length ? (
              <ul className="divide-y divide-slate-100 text-sm">
                {attention.data.items.slice(0, 10).map((o) => (
                  <li key={o.id} className="flex items-center justify-between gap-3 py-2">
                    <span className="truncate text-slate-700">
                      {o.modality ?? 'text'} · {o.attention_reason ?? 'baseline'}
                    </span>
                    <Badge tone={(o.attention_score ?? 0) >= 0.75 ? 'green' : 'gray'}>
                      显著度 {(o.attention_score ?? 0).toFixed(2)}
                    </Badge>
                  </li>
                ))}
              </ul>
            ) : (
              <Empty text="暂无注意力评估记录" />
            )}
          </Card>
        </>
      )}
    </div>
  );
}
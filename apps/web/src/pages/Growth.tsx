import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import { useAuth } from '../auth/auth';
import { Badge, Button, Card, Empty, PageHeader, Spinner, formatDate } from '../components/ui';
import { MediaManager } from '../components/MediaManager';

const LINK_LABEL: Record<string, string> = {
  pending: '等待确认',
  proposed: '待确认',
  candidate: '待确认',
  validated: '已确认',
  active: '生效中',
  accepted: '已接受',
  rejected: '已拒绝',
  retracted: '已撤回',
};
const MODALITY_LABEL: Record<string, string> = {
  text: '文字对话',
  image: '图片',
  audio: '语音',
  video: '视频',
  file: '文件',
};
const ATTENTION_LABEL: Record<string, string> = {
  baseline: '日常关注',
  mention: '对话中提到',
  scheduled: '主动想起',
  reminder: '待办提醒',
  relation: '关系维护',
  followup: '后续跟进',
};

const LINKS = [
  { to: '/memories', title: '回忆时间线', desc: '按日期、关键词、类型与状态筛选长期记忆，反查原对话与照片。' },
  { to: '/goals', title: '目标与计划', desc: '目标来源、规划时机、成功条件、进度与资源预算。' },
  { to: '/interests', title: '兴趣档案', desc: '兴趣画像、证据来源与状态转换。' },
  { to: '/proposals', title: '待确认中心', desc: '成长提案、操作请求与社交草稿，都需要你确认后才生效。' },
  { to: '/relationship', title: '关系与约定', desc: '关系约定与生效范围；暂停/结束后停止非必要主动联系。' },
  { to: '/knowledge', title: '知识与探索', desc: '资料来源、知识条目、探索主题、证据反例与失效保留期。' },
];

function WorldSummary() {
  const timeline = useQuery({
    queryKey: ['world-summary-timeline'],
    queryFn: () => api.get<{ items: TimelineItem[] }>('/growth/timeline?limit=5'),
  });
  const goals = useQuery({
    queryKey: ['world-summary-goals'],
    queryFn: () => api.get<{ items: Record<string, any>[] }>('/goals'),
  });
  const interests = useQuery({
    queryKey: ['world-summary-interests'],
    queryFn: () => api.get<{ items: Record<string, any>[] }>('/interests'),
  });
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
  const proposals = useQuery({
    queryKey: ['world-summary-proposals'],
    queryFn: () => api.get<{ items: Record<string, any>[] }>('/proposals?state=proposed'),
  });
  const activeGoals = (goals.data?.items ?? []).filter((g) => ['active', 'paused', 'blocked'].includes(String(g.state)));
  const pendingProposals = proposals.data?.items ?? [];
  const cards: { key: string; title: string; to: string; empty: string; rows: { id: string; text: string; meta: string }[] }[] = [
    {
      key: 'recent',
      title: '近期经历',
      to: '/growth',
      empty: '还没有近期经历记录',
      rows: (timeline.data?.items ?? []).slice(0, 3).map((t) => ({ id: t.id, text: t.title, meta: `${formatDate(t.occurredAt)} · ${t.phase}` })),
    },
    {
      key: 'focus',
      title: '当前关注',
      to: '/growth',
      empty: '暂无最近关注的事',
      rows: (attention.data?.items ?? []).slice(0, 3).map((a) => ({ id: a.id, text: ATTENTION_LABEL[a.attention_reason ?? 'baseline'] ?? '近期互动', meta: formatDate(a.attention_evaluated_at) })),
    },
    {
      key: 'goals',
      title: '未完成目标',
      to: '/goals',
      empty: '暂无进行中的目标',
      rows: activeGoals.slice(0, 3).map((g) => ({ id: String(g.id), text: String(g.title ?? '目标'), meta: `状态 ${String(g.state ?? '')} · 预算 ${g.resourceBudget ? JSON.stringify(g.resourceBudget).slice(0, 40) : '默认'}` })),
    },
    {
      key: 'interests',
      title: '近期兴趣',
      to: '/interests',
      empty: '暂无兴趣记录',
      rows: (interests.data?.items ?? []).slice(0, 3).map((it) => ({
        id: String(it.id),
        text: String(it.displayName ?? it.topicKey ?? '未命名兴趣'),
        meta: `状态 ${LINK_LABEL[String(it.state ?? 'discovered')] ?? String(it.state ?? 'discovered')} · 探索 ${Number(it.explorationCount ?? 0)} 次`,
      })),
    },
    {
      key: 'change',
      title: '变化',
      to: '/proposals',
      empty: '暂无新变化',
      rows: (world.data?.items ?? []).slice(0, 3).map((w) => ({ id: w.id, text: w.statement ?? '新认识', meta: formatDate(w.createdAt ?? w.created_at) })),
    },
    {
      key: 'pending',
      title: '待确认',
      to: '/proposals',
      empty: '没有等待你确认的事项',
      rows: pendingProposals.slice(0, 3).map((p) => ({ id: String(p.id), text: String(p.summary ?? p.title ?? p.kind ?? '待确认变更'), meta: `状态 ${String(p.state ?? 'pending')}` })),
    },
  ];
  return (
    <div data-testid="world-summary" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {cards.map((c) => (
        <Card key={c.key} className="flex flex-col">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-sm font-semibold text-slate-800">{c.title}</span>
            <Link to={c.to} className="text-xs text-sky-700 hover:underline">查看详情</Link>
          </div>
          {c.rows.length ? (
            <ul className="space-y-2 text-xs">
              {c.rows.map((r) => (
                <li key={r.id} className="rounded-lg bg-slate-50/80 px-2.5 py-2">
                  <div className="line-clamp-2 break-words text-slate-700">{r.text}</div>
                  <div className="mt-0.5 text-[11px] text-slate-600">{r.meta}</div>
                </li>
              ))}
            </ul>
          ) : (
            <div className="py-3 text-xs text-slate-600">{c.empty}</div>
          )}
        </Card>
      ))}
    </div>
  );
}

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

export function ContactControlsCard() {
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

function TodayCard() {
  const [open, setOpen] = useState(false);
  const [approvingId, setApprovingId] = useState<string | null>(null);
  const [approvalNote, setApprovalNote] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const q = useQuery({
    queryKey: ['growth-day'],
    enabled: open,
    queryFn: () =>
      api.get<{
        date: string;
        timeZone: string;
        today: Array<{ id: string; title: string; occurredAt: string }>;
        leftForTomorrow: Array<{ id: string; title: string; state: string; pauseReason?: string | null }>;
        pendingDecisions: Array<{
          id: string;
          draftId?: string;
          toolName: string;
          state: string;
          platform?: string;
          action?: string;
          content?: string;
          audience?: Record<string, unknown>;
          contentHash?: string;
          draftVersion?: number;
          actionState?: string | null;
          argsHash?: string | null;
          actionVersion?: number | null;
          expiresAt?: string | null;
        }>;
        diary: { content: string; facts: unknown[] } | null;
        diaryStatus: string;
      }>('/growth/day'),
  });
  const approveDraft = async (d: {
    id: string;
    actionState?: string | null;
    argsHash?: string | null;
    actionVersion?: number | null;
  }) => {
    if (!d.argsHash || d.actionVersion === null || d.actionVersion === undefined) {
      setApprovalNote('该审批对象缺少参数摘要或版本，无法确认，请刷新后重试。');
      return;
    }
    setApprovingId(d.id);
    setApprovalNote(null);
    try {
      if (d.actionState === 'proposed') {
        await api.post(`/actions/${d.id}/confirm`, { argsHash: d.argsHash, expectedVersion: d.actionVersion });
      } else if (d.actionState !== 'authorized') {
        throw new Error(`当前审批状态 ${d.actionState ?? '未知'} 不可确认`);
      }
      const res = await api.post<{ result?: { status?: string; outputSummary?: { summary?: { delivered?: boolean; simulated?: boolean } } } }>(
        `/actions/${d.id}/execute`,
        {},
        { 'Idempotency-Key': `social-draft-web:${d.id}` },
      );
      const delivered = res.result?.outputSummary?.summary?.delivered === true;
      setApprovalNote(
        delivered
          ? '已执行并收到真实外发回执。'
          : '已确认执行：当前版本仅返回模拟回执（未真实外发），草稿不会标记为已发送。',
      );
      await queryClient.invalidateQueries({ queryKey: ['growth-day'] });
    } catch (err) {
      setApprovalNote(`确认失败：${err instanceof Error ? err.message : '未知错误'}`);
    } finally {
      setApprovingId(null);
    }
  };

  return (
    <Card className="space-y-3" data-testid="growth-today">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-base font-semibold text-slate-800">今天 · 她的今天</div>
          <p className="mt-1 text-xs text-slate-600">按本地日期聚合客观时间线、留到明天、待你决定与可回看日记；不调用模型，不拿首页前三条冒充整天。</p>
        </div>
        <Button variant="secondary" onClick={() => setOpen((v) => !v)}>{open ? '收起' : '展开今天'}</Button>
      </div>
      {open && (q.isLoading ? (
        <Spinner />
      ) : q.isError ? (
        <div className="text-sm text-rose-700">读取“今天”失败：{q.error instanceof Error ? q.error.message : '未知错误'}</div>
      ) : q.data ? (
        <div className="space-y-3 text-sm">
          <div className="text-xs text-slate-500">本地日期 {q.data.date}（{q.data.timeZone}）</div>
          <div>
            <div className="font-medium text-slate-700">今天做了什么（{q.data.today.length}）</div>
            {q.data.today.length ? (
              <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs text-slate-600">
                {q.data.today.slice(0, 12).map((t) => <li key={t.id}>{t.title}</li>)}
              </ul>
            ) : <p className="mt-1 text-xs text-slate-500">今天还没有可展示的事实；允许空白。</p>}
          </div>
          <div>
            <div className="font-medium text-slate-700">留到明天（{q.data.leftForTomorrow.length}）</div>
            {q.data.leftForTomorrow.map((a) => (
              <div key={a.id} className="mt-1 text-xs text-slate-600">{a.title}（{a.state}{a.pauseReason ? `：${a.pauseReason}` : ''}）</div>
            ))}
          </div>
          <div>
            <div className="font-medium text-slate-700">等你想决定（{q.data.pendingDecisions.length}）</div>
            {q.data.pendingDecisions.map((d) => (
              <div key={d.id} className="mt-2 rounded-lg border border-amber-200 bg-amber-50/60 p-2 text-xs text-slate-700" data-testid={`draft-approval-${d.draftId ?? d.id}`}>
                <div className="font-medium">
                  {d.platform === 'qq' ? 'QQ空间' : d.platform === 'bilibili' ? 'B站' : '公开平台'} · {d.action ?? d.toolName} · {d.state}
                </div>
                {d.content && <div className="mt-1 whitespace-pre-wrap rounded bg-white/70 p-2">{d.content}</div>}
                <div className="mt-1 text-[11px] text-slate-500">
                  可见范围：{JSON.stringify(d.audience ?? {})} · 内容摘要：{(d.contentHash ?? '').slice(0, 12)} · 草稿版本 v{d.draftVersion ?? 1}
                </div>
                {d.state === 'pending_confirmation' && d.actionState === 'proposed' && (
                  <Button
                    className="mt-2"
                    variant="secondary"
                    loading={approvingId === d.id}
                    disabled={approvingId !== null}
                    onClick={() => void approveDraft(d)}
                  >
                    确认最终文案并执行
                  </Button>
                )}
                {d.state === 'approved' && (
                  <div className="mt-1 text-[11px] text-emerald-700">已确认；当前未接入真实平台写入，仅模拟回执，不会真实发布。</div>
                )}
              </div>
            ))}
            {approvalNote && <div className="mt-1 text-xs text-slate-600" data-testid="draft-approval-note">{approvalNote}</div>}
          </div>
          <div>
            <div className="font-medium text-slate-700">她想和你说（日记）</div>
            {q.data.diary?.content ? (
              <p className="mt-1 whitespace-pre-wrap text-xs text-slate-600">{q.data.diary.content}</p>
            ) : (
              <p className="mt-1 text-xs text-slate-500">尚未生成日记（{q.data.diaryStatus}）；可按需生成，无素材保持空白。</p>
            )}
          </div>
        </div>
      ) : null)}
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
        eyebrow="她的世界"
        title="她的今天"
        description="只展示真实来源的摘要（近期经历、当前关注、未完成目标、近期兴趣、变化、待确认），每条都可追溯；没有数据时明确显示空状态，不虚构内容。"
      />
      <WorldSummary />
      {isOwner && <TodayCard />}
      {isOwner && (
        <div className="flex flex-wrap gap-2">
          {(
            [
              ['overview', '今天概览'],
              ['timeline', '日记与成长'],
              ['preferences', '约定与偏好'],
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

          {isOwner && (
            <div className="text-xs text-slate-600">
              主动消息与联系频率设置已归入「伙伴与人格 → 行为与主动消息」；暂停联系可在「关系与约定」中调整。
            </div>
          )}

          <Card className="space-y-3">
            <div>
              <div className="text-base font-semibold text-slate-800">她对世界的新认识 · 待确认</div>
              <p className="mt-1 text-xs text-slate-600">从对话中抽取的新认识先进入等待确认，不会自动覆盖身份或核心事实。</p>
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
                    <Badge tone="amber">{LINK_LABEL[e.status ?? 'candidate'] ?? '待确认'}</Badge>
                  </li>
                ))}
              </ul>
            ) : (
              <Empty text="暂无新认识待确认" />
            )}
          </Card>

          <Card className="space-y-3">
            <div>
              <div className="text-base font-semibold text-slate-800">最近关注的事</div>
              <p className="mt-1 text-xs text-slate-600">这些只是调度与排序依据，不作为事实；低分仅留档。</p>
            </div>
            {attention.isLoading ? (
              <Spinner />
            ) : attention.data?.items?.length ? (
              <ul className="divide-y divide-slate-100 text-sm">
                {attention.data.items.slice(0, 10).map((o) => (
                  <li key={o.id} className="flex items-center justify-between gap-3 py-2">
                    <span className="truncate text-slate-700">
                      {MODALITY_LABEL[o.modality ?? 'text'] ?? '文字对话'} · {ATTENTION_LABEL[o.attention_reason ?? 'baseline'] ?? '日常关注'}
                    </span>
                    <Badge tone={(o.attention_score ?? 0) >= 0.75 ? 'green' : 'gray'}>
                      关注度 {(o.attention_score ?? 0).toFixed(2)}
                    </Badge>
                  </li>
                ))}
              </ul>
            ) : (
              <Empty text="暂无最近关注的事" />
            )}
          </Card>
        </>
      )}
    </div>
  );
}
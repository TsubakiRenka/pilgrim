import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import { useAuth } from '../auth/auth';
import { Badge, Button, Card, Empty, PageHeader, Spinner, formatDate } from '../components/ui';
import { stripMessageProvenance } from '../lib/message-presentation';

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
            按时间回看她的学习、兴趣、相处偏好和重要变化。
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
                <div className="font-medium text-slate-800">{stripMessageProvenance(it.title ?? '')}</div>
                {it.summary && <div className="mt-0.5 break-words text-xs leading-relaxed text-slate-600">{it.summary}</div>}
                <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-500">
                  <span>{formatDate(it.occurredAt)}</span>
                  {it.refs?.length > 0 && (
                    <details className="text-xs">
                      <summary className="cursor-pointer">查看记录详情</summary>
                      <div className="mt-1 break-words rounded bg-slate-50 px-2 py-1 text-slate-600">
                        {it.refs.slice(0, 3).map((r) => `${r.type} · ${r.id.slice(0, 8)}…`).join('、')}
                        {it.resultCode ? ` · 结果 ${it.resultCode}` : ''}
                      </div>
                    </details>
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
          这里记录她理解的你的相处偏好；可以回看旧版本、恢复或撤回。撤回后不再用于后续对话。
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
                          <Badge tone={v.status === 'active' ? 'green' : v.status === 'retracted' ? 'red' : 'gray'}>
                            {v.status === 'active' ? '生效中' : v.status === 'retracted' ? '已撤回' : v.status === 'superseded' ? '已替代' : '记录'}
                          </Badge>
                          <span className="text-slate-500">{v.sourceKind === 'explicit_request' ? '你明确提出' : v.sourceKind === 'feedback' ? '对话中调整' : '相处记录'}</span>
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

function localDateString(date: Date, tz: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
  } catch {
    return new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
  }
}

function shiftDate(date: string, days: number): string {
  const [y, m, d] = date.split('-').map((x) => Number(x));
  if (!y || !m || !d) return date;
  const next = new Date(Date.UTC(y, m - 1, d + days));
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())}`;
}

function friendlyDate(date: string): string {
  const [y, m, d] = date.split('-').map((x) => Number(x));
  if (!y || !m || !d) return date;
  return `${y}年${m}月${d}日`;
}

function formatClock(value: string): string {
  try {
    return new Date(value).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

interface RecentBilibiliActivity {
  id: string;
  pluginInstanceId: string | null;
  title: string;
  bvid: string | null;
  lifecycle: string;
  lifecycleLabel: string;
  state: string;
  pauseReason: string | null;
  resumeAfter: string | null;
  canPause: boolean;
  canResume: boolean;
  canCancel: boolean;
  canRetry: boolean;
  perceptionSummary: {
    subtitleCoverageMs: number;
    subtitleCoverageRatio: number;
    subtitleLines: number;
    frameCount: number;
    audioStatus: string;
    fullWatch: boolean;
    experienceFormed: boolean;
  };
  outcome: { kind: string | null; experienceFormed: boolean; reasonCode: string | null };
  usage: { modelCalls?: number; totalTokens?: number; knownCostUsd?: number; unknownCostAttempts?: number; downloadBytes?: number };
}

interface GrowthDayData {
  date: string;
  timeZone: string;
  today: Array<{ id: string; title: string; occurredAt: string; source?: string }>;
  leftForTomorrow: Array<{
    id: string;
    title: string;
    state: string;
    pauseReason?: string | null;
    resumeAfter?: string | null;
  }>;
  pendingDecisions: Array<{ id: string; draftId?: string; state: string; platform?: string; action?: string; content?: string }>;
  diary: {
    state?: string;
    version?: number;
    content: string;
    facts?: unknown[];
    feelings?: unknown[];
    speculation?: unknown[];
  } | null;
  diaryStatus: string;
  modelCalls?: number;
}

function TodayView({ isOwner }: { isOwner: boolean }) {
  const qc = useQueryClient();
  const tz = useMemo(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
    } catch {
      return 'Asia/Shanghai';
    }
  }, []);
  const todayStr = localDateString(new Date(), tz);
  const [date, setDate] = useState(todayStr);
  const [visibleCount, setVisibleCount] = useState(24);
  const [diaryBusy, setDiaryBusy] = useState(false);
  const [diaryError, setDiaryError] = useState<string | null>(null);
  const [activityBusy, setActivityBusy] = useState<string | null>(null);
  const [activityError, setActivityError] = useState<string | null>(null);

  const q = useQuery({
    queryKey: ['growth-day', date, tz],
    queryFn: () =>
      api.get<GrowthDayData>(`/growth/day?date=${encodeURIComponent(date)}&tz=${encodeURIComponent(tz)}`),
  });
  const recentActivities = useQuery({
    queryKey: ['growth-bilibili-activities'],
    queryFn: () => api.get<{ items: RecentBilibiliActivity[] }>('/growth/bilibili/activities?limit=10'),
  });
  const autonomy = useQuery({
    queryKey: ['growth-autonomy'],
    queryFn: () => api.get<{
      dependency: { concentrated: boolean; dominantTopic: string | null; suggestion: 'none' | 'explore_alternate'; alternate: { topicKey: string; displayName?: string } | null };
      nextStep: { action: string; topicKey: string | null; reasonCode: string };
    }>('/growth/autonomy'),
  });

  useEffect(() => {
    setVisibleCount(24);
    setDiaryError(null);
  }, [date]);

  const todayItems = useMemo(() => {
    const items = [...(q.data?.today ?? [])];
    items.sort((a, b) => String(a.occurredAt).localeCompare(String(b.occurredAt)));
    return items;
  }, [q.data]);
  const shownToday = todayItems.slice(0, visibleCount);

  const generateDiary = async () => {
    if (!isOwner || diaryBusy) return;
    setDiaryBusy(true);
    setDiaryError(null);
    try {
      await api.post('/growth/day/diary', { date, timeZone: tz });
      await qc.invalidateQueries({ queryKey: ['growth-day', date, tz] });
      await qc.invalidateQueries({ queryKey: ['growth-timeline'] });
    } catch (err) {
      setDiaryError(err instanceof Error ? err.message : '日记生成失败，请稍后再试');
    } finally {
      setDiaryBusy(false);
    }
  };

  const activityAction = async (id: string, action: 'pause' | 'resume' | 'cancel') => {
    if (!isOwner || activityBusy) return;
    if (action === 'cancel' && !window.confirm('确认取消这件事？取消后会保留已有记录，但不会继续当前活动。')) return;
    setActivityBusy(`${id}:${action}`);
    setActivityError(null);
    try {
      await api.post(`/growth/activities/${id}/${action}`, {});
      await qc.invalidateQueries({ queryKey: ['growth-day', date, tz] });
      await qc.invalidateQueries({ queryKey: ['growth-autonomy'] });
      await qc.invalidateQueries({ queryKey: ['growth-bilibili-activities'] });
    } catch (err) {
      setActivityError(err instanceof Error ? err.message : '操作失败，请稍后再试');
    } finally {
      setActivityBusy(null);
    }
  };

  const retryBilibiliActivity = async (item: RecentBilibiliActivity) => {
    if (!isOwner || activityBusy || !item.pluginInstanceId) return;
    setActivityBusy(`${item.id}:retry`);
    setActivityError(null);
    try {
      await api.post(`/plugins/instances/${item.pluginInstanceId}/bilibili/activities/${item.id}/retry`, {});
      await qc.invalidateQueries({ queryKey: ['growth-bilibili-activities'] });
      await qc.invalidateQueries({ queryKey: ['growth-day', date, tz] });
    } catch (err) {
      setActivityError(err instanceof Error ? err.message : '重试失败，请稍后再试');
    } finally {
      setActivityBusy(null);
    }
  };

  const pendingCount = q.data?.pendingDecisions?.length ?? 0;

  return (
    <div className="space-y-4">
      <PageHeader
        eyebrow="她的世界"
        title="今天"
        description="看看她今天真实经历的事、正在做的事，以及想对你说的话。"
      />
      <section data-testid="growth-today" className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-3.5 py-3">
          <div className="min-w-0">
            <div className="text-base font-semibold text-slate-900">{friendlyDate(date)}</div>
            <div className="mt-0.5 text-xs text-slate-500">
              {date === todayStr ? '今天' : '回看这一天'} · 按本地时间排列
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" onClick={() => setDate((d) => shiftDate(d, -1))} aria-label="前一天">
              前一天
            </Button>
            <input
              type="date"
              aria-label="选择日期"
              value={date}
              max={todayStr}
              onChange={(e) => e.target.value && setDate(e.target.value)}
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-800"
            />
            <Button variant="secondary" onClick={() => setDate((d) => shiftDate(d, 1))} disabled={date >= todayStr} aria-label="后一天">
              后一天
            </Button>
            {date !== todayStr && (
              <Button variant="ghost" onClick={() => setDate(todayStr)}>
                回到今天
              </Button>
            )}
          </div>
        </div>

        {q.isLoading ? (
          <Spinner text="正在看这一天…" />
        ) : q.isError ? (
          <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-sm text-rose-800">
            读取这一天失败：{q.error instanceof Error ? q.error.message : '请稍后再试'}
          </div>
        ) : q.data ? (
          <div className="space-y-4">
            <Card className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-base font-semibold text-slate-900">这一天发生的事</h2>
                <span className="text-xs text-slate-500">共 {todayItems.length} 条</span>
              </div>
              {todayItems.length === 0 ? (
                <Empty text="今天还没有可展示的活动记录" />
              ) : (
                <>
                  <ol className="divide-y divide-slate-100">
                    {shownToday.map((item) => (
                      <li key={item.id} className="flex min-w-0 items-start gap-3 py-2.5 text-sm">
                        <time className="w-12 shrink-0 pt-0.5 text-xs tabular-nums text-slate-500" dateTime={item.occurredAt}>
                          {formatClock(item.occurredAt)}
                        </time>
                        <span className="min-w-0 flex-1 break-words leading-6 text-slate-700">{stripMessageProvenance(item.title ?? '')}</span>
                      </li>
                    ))}
                  </ol>
                  {visibleCount < todayItems.length && (
                    <Button variant="secondary" onClick={() => setVisibleCount((n) => n + 24)}>
                      显示更多（剩余 {todayItems.length - visibleCount} 条）
                    </Button>
                  )}
                </>
              )}
            </Card>

            <Card className="space-y-2.5">
              <h2 className="text-base font-semibold text-slate-900">正在进行与留到明天的事</h2>
              {activityError && <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">{activityError}</div>}
              {q.data.leftForTomorrow.length === 0 ? (
                <p className="text-sm text-slate-500">暂时没有正在进行的目标或事项。</p>
              ) : (
                <ul className="divide-y divide-slate-100 text-sm">
                  {q.data.leftForTomorrow.map((item) => (
                    <li key={item.id} className="flex min-w-0 flex-wrap items-center justify-between gap-2 py-2.5">
                      <span className="min-w-0 flex-1 break-words text-slate-700">{stripMessageProvenance(item.title ?? '')}</span>
                      <span className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                        {item.pauseReason && <span>{item.pauseReason === 'owner_interaction' ? '主人对话期间暂存进度' : item.pauseReason === 'user_paused' ? '你已让她先停一停' : item.pauseReason === 'interaction_interrupted' ? '上次对话中断，等待恢复' : item.pauseReason}</span>}
                        {item.resumeAfter && <span>计划 {formatDate(item.resumeAfter)} 继续</span>}
                        <Badge tone={item.state === 'paused' ? 'amber' : 'blue'}>
                          {item.state === 'paused' ? '已暂停' : item.state === 'active' ? '进行中' : '待继续'}
                        </Badge>
                        {isOwner && item.state === 'active' && (
                          <Button variant="secondary" className="min-h-[36px] px-2.5 py-1.5 text-xs" loading={activityBusy === `${item.id}:pause`} onClick={() => void activityAction(item.id, 'pause')}>
                            暂停
                          </Button>
                        )}
                        {isOwner && item.state === 'paused' && (
                          <Button variant="secondary" className="min-h-[36px] px-2.5 py-1.5 text-xs" loading={activityBusy === `${item.id}:resume`} onClick={() => void activityAction(item.id, 'resume')}>
                            恢复
                          </Button>
                        )}
                        {isOwner && ['active', 'paused'].includes(item.state) && (
                          <Button variant="danger" className="min-h-[36px] px-2.5 py-1.5 text-xs" loading={activityBusy === `${item.id}:cancel`} onClick={() => void activityAction(item.id, 'cancel')}>
                            取消
                          </Button>
                        )}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </Card>

            <Card data-testid="growth-bilibili-activities" className="space-y-2.5">
              <div>
                <h2 className="text-base font-semibold text-slate-900">自主探索活动</h2>
                <p className="text-xs text-slate-500">只展示真实活动状态与感知范围；获取元数据或有限抽帧不等于完整观看。</p>
              </div>
              {recentActivities.isLoading ? (
                <p className="text-sm text-slate-500">正在读取活动…</p>
              ) : recentActivities.isError ? (
                <p className="text-sm text-rose-700">读取自主活动失败。</p>
              ) : (recentActivities.data?.items?.length ?? 0) === 0 ? (
                <p className="text-sm text-slate-500">最近还没有B站自主探索活动。</p>
              ) : (
                <ul className="divide-y divide-slate-100 text-sm">
                  {(recentActivities.data?.items ?? []).slice(0, 6).map((item) => (
                    <li key={item.id} className="space-y-2 py-3">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="break-words font-medium text-slate-800">{stripMessageProvenance(item.title || item.bvid || 'B站视频')}</div>
                          <div className="mt-1 text-xs text-slate-500">
                            感知范围：字幕覆盖 {Math.round((item.perceptionSummary.subtitleCoverageRatio || 0) * 100)}%（{item.perceptionSummary.subtitleLines} 行）
                            {item.perceptionSummary.frameCount > 0 ? ` · 抽看 ${item.perceptionSummary.frameCount} 帧` : ' · 未抽看画面'}
                            {' '}· 音频{item.perceptionSummary.audioStatus === 'disabled' ? '未启用' : item.perceptionSummary.audioStatus}
                            {' '}· 完整观看：否
                          </div>
                          <div className="mt-1 text-xs text-slate-500">
                            调用 {Number(item.usage?.modelCalls ?? 0)} 次 / {Number(item.usage?.totalTokens ?? 0)} tokens
                            {Number(item.usage?.unknownCostAttempts ?? 0) > 0 ? ` · ${Number(item.usage?.unknownCostAttempts)} 次费用未知` : item.usage?.knownCostUsd !== undefined ? ` · 已知费用 $${Number(item.usage.knownCostUsd).toFixed(4)}` : ''}
                            {item.outcome?.experienceFormed ? ' · 已形成经历' : ''}
                            {item.outcome?.reasonCode ? ` · ${item.outcome.reasonCode}` : ''}
                          </div>
                        </div>
                        <Badge tone={item.lifecycle === 'completed' ? 'green' : item.lifecycle === 'failed' || item.lifecycle === 'unsupported' ? 'amber' : item.lifecycle === 'cancelled' || item.lifecycle === 'superseded' ? 'gray' : 'blue'}>
                          {item.lifecycleLabel}
                        </Badge>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {isOwner && item.canPause && (
                          <Button variant="secondary" className="min-h-[36px] px-2.5 py-1.5 text-xs" loading={activityBusy === `${item.id}:pause`} onClick={() => void activityAction(item.id, 'pause')}>
                            暂停
                          </Button>
                        )}
                        {isOwner && item.canResume && (
                          <Button variant="secondary" className="min-h-[36px] px-2.5 py-1.5 text-xs" loading={activityBusy === `${item.id}:resume`} onClick={() => void activityAction(item.id, 'resume')}>
                            恢复
                          </Button>
                        )}
                        {isOwner && item.canCancel && (
                          <Button variant="danger" className="min-h-[36px] px-2.5 py-1.5 text-xs" loading={activityBusy === `${item.id}:cancel`} onClick={() => void activityAction(item.id, 'cancel')}>
                            取消
                          </Button>
                        )}
                        {isOwner && item.canRetry && item.pluginInstanceId && (
                          <Button variant="secondary" className="min-h-[36px] px-2.5 py-1.5 text-xs" loading={activityBusy === `${item.id}:retry`} onClick={() => void retryBilibiliActivity(item)}>
                            重试此活动
                          </Button>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </Card>

            {autonomy.data && (autonomy.data.dependency.concentrated || autonomy.data.nextStep.action === 'respect_pause' || autonomy.data.nextStep.action === 'explore_alternate') && (
              <Card data-testid="growth-autonomy" className="space-y-1.5">
                <h2 className="text-sm font-semibold text-slate-800">她接下来的小方向</h2>
                {autonomy.data.nextStep.action === 'respect_pause' ? (
                  <p className="text-sm text-slate-600">这件事先按之前说好的停一停，等合适的时候再继续，不会催你。</p>
                ) : autonomy.data.nextStep.action === 'explore_alternate' && autonomy.data.dependency.alternate ? (
                  <p className="text-sm text-slate-600">
                    最近在「{autonomy.data.dependency.dominantTopic ?? '同一个方向'}」上比较集中，下次会试着看看「{autonomy.data.dependency.alternate.displayName ?? autonomy.data.dependency.alternate.topicKey}」；只是她自己的小探索，不会自动对外发布。
                  </p>
                ) : (
                  <p className="text-sm text-slate-600">最近她比较常停留在「{autonomy.data.dependency.dominantTopic ?? '同一个方向'}」，之后会试着自己换换口味。</p>
                )}
              </Card>
            )}

            {pendingCount > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50/70 px-3.5 py-3 text-sm text-amber-900">
                <span>有 {pendingCount} 件事想先听听你的意见，确认前不会对外执行。</span>
                <Link to="/proposals" className="font-medium text-brand-700 underline underline-offset-2">
                  前往待确认中心查看
                </Link>
              </div>
            )}

            <Card className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-base font-semibold text-slate-900">她想和你说 · 当天日记</h2>
                  <p className="mt-0.5 text-xs text-slate-500">
                    {q.data.diaryStatus === 'paused'
                      ? '这一天暂停写日记'
                      : q.data.diaryStatus === 'available'
                        ? '根据她今天真实经历的事整理'
                        : '还没有为这一天写日记'}
                  </p>
                </div>
                {isOwner && (
                  <Button variant="secondary" loading={diaryBusy} onClick={() => void generateDiary()}>
                    {q.data.diary?.content ? '重新整理日记' : '生成今天的日记'}
                  </Button>
                )}
              </div>
              {diaryError && <div role="alert" className="text-sm text-rose-700">{diaryError}</div>}
              {q.data.diary?.content ? (
                <div className="space-y-2">
                  <div className="chat-body text-sm text-slate-700">
                    {q.data.diary.content.split(/\n{2,}/).filter(Boolean).map((para, i) => <p key={i}>{para}</p>)}
                  </div>
                  {Array.isArray(q.data.diary.facts) && q.data.diary.facts.length > 0 && (
                    <details className="text-xs text-slate-500">
                      <summary className="cursor-pointer">查看今天的事实依据</summary>
                      <ul className="mt-1 list-disc space-y-0.5 pl-5">
                        {q.data.diary.facts.slice(0, 20).map((f, i) => (
                          <li key={i}>{typeof f === 'string' ? f : String((f as { text?: string })?.text ?? '')}</li>
                        ))}
                      </ul>
                    </details>
                  )}
                </div>
              ) : (
                <p className="text-sm text-slate-500">
                  {q.data.today.length === 0 ? '今天还没有可写的经历，暂时留白。' : '还没有写这一天的日记。'}
                </p>
              )}
              <div className="text-xs">
                <Link to="/growth/diary" className="font-medium text-brand-700 underline underline-offset-2">
                  查看日记与成长记录
                </Link>
              </div>
            </Card>
          </div>
        ) : null}
      </section>
    </div>
  );
}


interface DiaryJournalItem {
  id: string;
  localDate: string;
  version: number;
  state: string;
  content: string;
  visibility: string;
  publishedAt: string | null;
  publishApprovalId: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * M15.5.2：真实日记列表、原子版本校验的可见范围修改与公开发布申请。
 * 修改可见范围必须携带 expectedJournalVersion，由服务端原子校验；冲突时显示明确错误并重新读取，不做前端刷新掩盖。
 */
function DiaryJournalPanel() {
  const qc = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reasonById, setReasonById] = useState<Record<string, string>>({});
  const q = useQuery({
    queryKey: ['diary-journals', 'all'],
    queryFn: () => api.get<{ items: DiaryJournalItem[] }>('/life/diary?limit=30&view=all'),
  });

  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: ['diary-journals'] });
    await qc.invalidateQueries({ queryKey: ['pending-center'] });
  };

  const setVisibility = async (j: DiaryJournalItem, visibility: 'private' | 'shared') => {
    setBusy(`${j.id}-${visibility}`);
    setErr(null);
    setNotice(null);
    try {
      await api.patch(`/life/diary/${j.id}/visibility`, { visibility, expectedJournalVersion: j.version });
      setNotice(visibility === 'shared' ? '已设为共享可见；公开发布仍需单独创建并批准公开申请。' : '已设为仅自己可见；原公开状态已撤销。');
    } catch (e) {
      const code = (e as { code?: string })?.code;
      setErr(code === 'JOURNAL_VERSION_CHANGED'
        ? '日记版本已在其他页面或任务中变化，本次可见范围修改被服务端原子拒绝。已重新读取最新版本，请确认后重试。'
        : e instanceof Error ? e.message : '修改失败');
    } finally {
      setBusy(null);
      await refresh().catch(() => undefined);
    }
  };

  const requestPublish = async (j: DiaryJournalItem) => {
    setBusy(`${j.id}-publish`);
    setErr(null);
    setNotice(null);
    try {
      await api.post(`/life/diary/${j.id}/publish-request`, {
        expectedJournalVersion: j.version,
        reason: reasonById[j.id]?.trim() || '所有者从日记页面申请公开',
      });
      setNotice('已创建公开申请并进入待确认中心；审批绑定当前版本与内容摘要，请到待确认中心确认。');
      setReasonById((cur) => ({ ...cur, [j.id]: '' }));
      await refresh();
    } catch (e) {
      const code = (e as { code?: string })?.code;
      setErr(code === 'JOURNAL_VERSION_CHANGED' || code === 'JOURNAL_CONTENT_CHANGED'
        ? '日记版本或内容已变化，公开申请被服务端拒绝。已重新读取最新版本，请确认后重试。'
        : e instanceof Error ? e.message : '申请失败');
      await refresh().catch(() => undefined);
    } finally {
      setBusy(null);
    }
  };

  const items = q.data?.items ?? [];
  return (
    <Card className="space-y-3" data-testid="diary-journal-panel">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="text-sm font-semibold text-slate-900">日记原文与可见范围</div>
          <div className="mt-0.5 text-xs text-slate-500">版本由服务端原子校验；公开（public）只能通过待确认中心的发布审批生效。不存在日记时显示为空，不生成占位内容。</div>
        </div>
        <Button variant="secondary" loading={q.isFetching} onClick={() => void refresh()}>刷新</Button>
      </div>
      {notice && <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">{notice}</div>}
      {err && <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">{err}</div>}
      {q.isLoading ? <Spinner text="正在读取日记…" /> : q.isError ? (
        <div role="alert" className="text-xs text-rose-700">读取日记失败：{q.error instanceof Error ? q.error.message : '请稍后再试'}</div>
      ) : items.length === 0 ? (
        <Empty text="还没有写下的日记；空白是正常的，不做占位或自动补写。" />
      ) : items.map((j) => (
        <div key={`${j.id}-${j.version}`} className="rounded-xl border border-slate-200 p-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-slate-900">{j.localDate}</span>
            <Badge tone="blue">v{j.version}</Badge>
            <Badge tone={j.visibility === 'public' ? 'green' : j.visibility === 'shared' ? 'amber' : 'slate'}>
              {j.visibility === 'public' ? '已公开（审批生效）' : j.visibility === 'shared' ? '共同共享' : '仅自己可见'}
            </Badge>
            <span className="text-xs text-slate-500">{j.publishedAt ? `公开于 ${formatDate(j.publishedAt)}` : `更新于 ${formatDate(j.updatedAt)}`}</span>
          </div>
          <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap rounded-lg bg-slate-50 p-3 text-xs text-slate-700">{j.content}</pre>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Button variant={j.visibility === 'shared' ? 'primary' : 'secondary'} loading={busy === `${j.id}-shared`} disabled={j.visibility === 'public' || j.visibility === 'shared'} onClick={() => void setVisibility(j, 'shared')}>设为共享</Button>
            <Button variant={j.visibility === 'private' ? 'primary' : 'secondary'} loading={busy === `${j.id}-private`} disabled={j.visibility === 'private'} onClick={() => void setVisibility(j, 'private')}>设为仅自己可见</Button>
            {j.visibility !== 'public' && (
              <>
                <input
                  aria-label={`公开申请原因 ${j.localDate}`}
                  className="min-w-[180px] flex-1 rounded-lg border border-slate-300 px-2 py-1 text-xs"
                  placeholder="公开申请原因（可选）"
                  value={reasonById[j.id] ?? ''}
                  onChange={(e) => setReasonById((cur) => ({ ...cur, [j.id]: e.target.value }))}
                />
                <Button loading={busy === `${j.id}-publish`} onClick={() => void requestPublish(j)}>申请公开发布</Button>
              </>
            )}
          </div>
          {j.visibility === 'shared' && (
            <div className="mt-1 text-xs text-slate-500">共享可见不会进入公开平台；如对方平台尚未接入发布，不会发生外部发送。</div>
          )}
        </div>
      ))}
    </Card>
  );
}

function DiaryGrowth({ isOwner }: { isOwner: boolean }) {
  return (
    <div className="space-y-4">
      <PageHeader
        eyebrow="她的世界"
        title="日记与成长"
        description="按时间回看她写下的日记、学到的东西、相处偏好与重要变化。"
      />
      {isOwner ? (
        <>
          <DiaryJournalPanel />
          <TimelinePanel />
          <PreferencesPanel />
        </>
      ) : (
        <Card>
          <Empty text="日记与成长记录仅所有者可查看" />
        </Card>
      )}
    </div>
  );
}

export default function Growth({ initialView = 'today' }: { initialView?: 'today' | 'diary' }) {
  const { me } = useAuth();
  const isOwner = me?.user.role === 'owner';
  if (initialView === 'diary') return <DiaryGrowth isOwner={isOwner} />;
  return <TodayView isOwner={isOwner} />;
}

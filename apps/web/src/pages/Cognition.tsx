import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import {
  PageHeader,
  Card,
  Button,
  Field,
  Input,
  Textarea,
  Select,
  Badge,
  StatusBadge,
  Empty,
  Spinner,
  ErrorText,
  Modal,
  formatDate,
} from '../components/ui';
import { useAuth } from '../auth/auth';
import { ContactControlsCard } from './Growth';

function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  } catch {
    return 'Asia/Shanghai';
  }
}

function useList<T>(key: string, path: string) {
  return useQuery({
    queryKey: [key],
    queryFn: () => api.get<{ items: T[] }>(path),
  });
}

function useAction() {
  const qc = useQueryClient();
  const [error, setError] = useState<unknown>(null);
  const mutation = useMutation({
    mutationFn: async (fn: () => Promise<unknown>) => fn(),
    onSuccess: () => {
      setError(null);
    },
    onError: setError,
  });
  const run = async (fn: () => Promise<unknown>, invalidate?: string[]) => {
    await mutation.mutateAsync(fn);
    if (invalidate) {
      for (const k of invalidate) qc.invalidateQueries({ queryKey: [k] });
    }
  };
  return { error, busy: mutation.isPending, run };
}

function VersionLine({ version, updatedAt }: { version?: number; updatedAt?: string }) {
  return (
    <span className="text-xs text-slate-600">
      v{version ?? 0} · {formatDate(updatedAt)}
    </span>
  );
}

function renderValue(v: unknown): string {
  if (v == null) return '';
  return typeof v === 'string' ? v : JSON.stringify(v, null, 2);
}

/* ---------------- 伙伴身份 ---------------- */

export function Companion() {
  const identity = useQuery({
    queryKey: ['identity'],
    queryFn: () => api.get<Record<string, any>>('/identity'),
  });
  const versions = useList<Record<string, any>>('identity-versions', '/identity/versions');

  const cur = identity.data;
  const field = (label: string, key: string) =>
    cur?.[key] != null && renderValue(cur[key]) !== '' ? (
      <div>
        <div className="mb-1 text-xs font-medium text-slate-600">{label}</div>
        <div className="whitespace-pre-wrap rounded-lg bg-slate-50 p-3 text-sm text-slate-700">
          {renderValue(cur[key])}
        </div>
      </div>
    ) : null;

  return (
    <div>
      <PageHeader
        eyebrow="她的世界"
        title="人物资料"
        description="只读查看身份核心与人设信息；身份核心由所有者设定并版本化，模型提案不能直接修改核心不变量。资料编辑与版本差异回滚在伙伴与人格设置中完成。"
      />
      <div className="mb-3 text-sm">
        <Link to="/partners" className="font-medium text-brand-700 underline">前往伙伴与人格查看/编辑资料与版本差异</Link>
      </div>
      {identity.isLoading ? (
        <Spinner />
      ) : (
        <div className="grid gap-4 md:grid-cols-3">
          <Card className="space-y-4 md:col-span-2">
            <div className="flex items-center justify-between">
              <div className="text-base font-semibold text-slate-800">
                {cur?.displayName ?? '未命名伙伴'}
              </div>
              <VersionLine version={cur?.version} updatedAt={cur?.updatedAt} />
            </div>
            {field('背景设定', 'background')}
            {field('性格特质', 'personalityTraits')}
            {field('自我概念', 'selfConcept')}
            {field('核心价值观', 'coreValues')}
            {field('不可违背的不变量', 'invariants')}
            {!cur && <Empty text="身份尚未初始化" />}
          </Card>
          <Card>
            <div className="mb-3 text-sm font-semibold text-slate-700">历史版本</div>
            {versions.isLoading ? (
              <Spinner />
            ) : versions.data?.items?.length ? (
              <div className="space-y-2">
                {versions.data.items.map((v) => (
                  <div
                    key={v.id}
                    className="flex items-center justify-between rounded-lg border border-slate-100 px-3 py-2 text-sm"
                  >
                    <span>
                      版本 {v.version}
                      {v.displayName ? ` · ${v.displayName}` : ''}
                    </span>
                    <span className="text-xs text-slate-600">{formatDate(v.createdAt)}</span>
                  </div>
                ))}
              </div>
            ) : (
              <Empty text="暂无历史版本" />
            )}
          </Card>
        </div>
      )}
    </div>
  );
}

/* ---------------- 记忆 ---------------- */

const MEMORY_TYPES = [
  ['episodic', '经历'],
  ['semantic', '事实'],
  ['procedural', '习惯/流程'],
  ['preference', '偏好'],
  ['relationship', '关系'],
  ['diary', '日记'],
];

export function Memories() {
  const [status, setStatus] = useState('');
  const [type, setType] = useState('');
  const [keyword, setKeyword] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Record<string, any> | null>(null);
  const [retractTarget, setRetractTarget] = useState<Record<string, any> | null>(null);
  const [deleteReceipt, setDeleteReceipt] = useState<string | null>(null);
  const [content, setContent] = useState('');
  const [memoryType, setMemoryType] = useState('semantic');
  const { error, busy, run } = useAction();
  const qc = useQueryClient();

  const timeZone = browserTimeZone();
  const query = useInfiniteQuery({
    queryKey: ['memories', status, type, keyword, dateFrom, dateTo, timeZone],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => {
      const p = new URLSearchParams();
      if (status) p.set('status', status);
      if (type) p.set('type', type);
      if (keyword.trim()) p.set('query', keyword.trim());
      if (dateFrom) p.set('from', dateFrom);
      if (dateTo) p.set('to', dateTo);
      // 日期筛选由服务端按用户本地时区计算，避免 UTC 偏移导致跨日误判。
      p.set('tz', timeZone);
      p.set('limit', '50');
      if (pageParam) p.set('cursor', pageParam);
      return api.get<{ items: Record<string, any>[]; nextCursor?: string | null }>(`/memories?${p.toString()}`);
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  });
  const visibleMemories = query.data?.pages.flatMap((page) => page.items ?? []) ?? [];
  const hasFilters = !!status || !!type || !!keyword.trim() || !!dateFrom || !!dateTo;

  const clearFilters = () => {
    setStatus('');
    setType('');
    setKeyword('');
    setDateFrom('');
    setDateTo('');
    setFiltersOpen(false);
  };

  const grouped = (() => {
    const map = new Map<string, Record<string, any>[]>();
    for (const m of visibleMemories) {
      const raw = String(m.createdAt ?? m.updatedAt ?? '');
      const d = new Date(raw);
      const key = Number.isNaN(d.getTime())
        ? raw.slice(0, 10) || 'unknown'
        : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      map.set(key, [...(map.get(key) ?? []), m]);
    }
    return [...map.entries()];
  })();

  const dayLabel = (key: string) => {
    if (key === 'unknown') return '日期未知';
    const now = new Date();
    const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    const yKey = `${yest.getFullYear()}-${String(yest.getMonth() + 1).padStart(2, '0')}-${String(yest.getDate()).padStart(2, '0')}`;
    if (key === todayKey) return '今天';
    if (key === yKey) return '昨天';
    const [y, m, d] = key.split('-').map((x) => Number(x));
    return y && m && d ? `${y}年${m}月${d}日` : key;
  };

  const requestMemoryDeletion = async () => {
    if (!deleteTarget) return;
    try {
      const res = await api.post<{ id?: string; deletionId?: string; state?: string }>('/privacy/deletions', {
        types: ['memory'],
        ids: [deleteTarget.id],
      });
      const jobId = res?.id ?? res?.deletionId ?? '';
      setDeleteReceipt(
        jobId
          ? `已提交删除请求（回执 ${jobId.slice(0, 8)}）。正在后台异步清除记忆与相关引用，完成后会自动消失。`
          : '已提交删除请求。正在后台异步清除记忆与相关引用。',
      );
      setDeleteTarget(null);
      await qc.invalidateQueries({ queryKey: ['memories'] });
      await qc.invalidateQueries({ queryKey: ['deletions'] });
    } catch (err) {
      setDeleteReceipt(err instanceof Error ? err.message : '删除请求提交失败');
    }
  };

  const create = async () => {
    if (!content.trim()) return;
    await run(
      () => api.post('/memories', { content: content.trim(), memoryType, confidence: 0.9, importance: 0.5 }),
      ['memories'],
    );
    setContent('');
    setCreateOpen(false);
  };

  const transition = (m: Record<string, any>, action: string) =>
    run(
      () => api.post(`/memories/${m.id}/${action}`, { expectedVersion: m.version, version: m.version }),
      ['memories'],
    );

  return (
    <div className="space-y-4">
      <PageHeader
        eyebrow="共同回忆"
        title="她的记忆"
        description="这里是她记住的关于你们的事。可以按日期、类型或关键词查找，也可以手动补充一条。"
        action={<Button onClick={() => setCreateOpen(true)}>添加记忆</Button>}
      />

      <ErrorText error={error} />
      {deleteReceipt && (
        <div role="status" data-testid="delete-receipt" className="rounded-xl border border-sky-200 bg-sky-50 px-3 py-2 text-sm text-sky-800">
          {deleteReceipt}
        </div>
      )}

      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <Input
            aria-label="按关键词筛选记忆"
            placeholder="搜索她记住的事…"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            className="min-w-[180px] flex-1"
          />
          <div role="group" aria-label="记忆类型快捷筛选" className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              aria-pressed={type === ''}
              onClick={() => setType('')}
              className={`rounded-full border px-3 py-1.5 text-sm transition-colors ${
                type === '' ? 'border-brand-200 bg-brand-50 font-medium text-brand-700' : 'border-slate-200 bg-white text-slate-600'
              }`}
            >
              全部
            </button>
            {MEMORY_TYPES.map(([v, l]) => (
              <button
                key={v}
                type="button"
                aria-pressed={type === v}
                onClick={() => setType(type === v ? '' : v)}
                className={`rounded-full border px-3 py-1.5 text-sm transition-colors ${
                  type === v ? 'border-brand-200 bg-brand-50 font-medium text-brand-700' : 'border-slate-200 bg-white text-slate-600'
                }`}
              >
                {l}
              </button>
            ))}
          </div>
          <Button variant="secondary" onClick={() => setFiltersOpen((v) => !v)} aria-expanded={filtersOpen}>
            筛选{hasFilters ? ' · 已启用' : ''}
          </Button>
          {hasFilters && (
            <Button variant="ghost" onClick={clearFilters}>
              清除筛选
            </Button>
          )}
        </div>

        {filtersOpen && (
          <div className="flex flex-wrap items-end gap-3 rounded-xl border border-slate-200 bg-white p-3">
            <Field label="起始日期">
              <Input aria-label="记忆起始日期" type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} className="w-40" />
            </Field>
            <Field label="结束日期">
              <Input aria-label="记忆结束日期" type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} className="w-40" />
            </Field>
            <Field label="状态">
              <Select aria-label="按状态筛选记忆" value={status} onChange={(e) => setStatus(e.target.value)} className="w-40">
                <option value="">全部状态</option>
                <option value="candidate">候选</option>
                <option value="validated">已校验</option>
                <option value="active">生效中</option>
                <option value="conflicted">存在冲突</option>
                <option value="superseded">已替代</option>
                <option value="retracted">已撤回</option>
              </Select>
            </Field>
            <Field label="类型">
              <Select aria-label="按类型筛选记忆" value={type} onChange={(e) => setType(e.target.value)} className="w-40">
                <option value="">全部类型</option>
                {MEMORY_TYPES.map(([v, l]) => (
                  <option key={v} value={v}>
                    {l}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
        )}
      </div>

      <Modal open={createOpen} title="添加一条记忆" onClose={() => setCreateOpen(false)}>
        <ErrorText error={error} />
        <Field label="记忆内容">
          <Textarea
            aria-label="记忆内容"
            placeholder="例如：用户不喜欢被催促。"
            value={content}
            onChange={(e) => setContent(e.target.value)}
          />
        </Field>
        <Field label="类型">
          <Select aria-label="记忆类型" value={memoryType} onChange={(e) => setMemoryType(e.target.value)}>
            {MEMORY_TYPES.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </Select>
        </Field>
        <div className="flex justify-end gap-2 pt-1">
          <Button variant="secondary" onClick={() => setCreateOpen(false)}>取消</Button>
          <Button onClick={() => void create()} loading={busy} disabled={!content.trim()}>保存记忆</Button>
        </div>
      </Modal>

      <Modal open={!!retractTarget} title="撤回这条记忆？" onClose={() => setRetractTarget(null)}>
        <div className="space-y-3 text-sm text-slate-700">
          <p>撤回后，这条记忆不再作为正常回忆使用，但仍保留记录；如需永久移除请使用「删除」。</p>
          <div className="rounded-xl bg-slate-50 p-3 text-xs text-slate-600">{retractTarget?.content?.slice(0, 200)}</div>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setRetractTarget(null)}>取消</Button>
            <Button
              variant="secondary"
              loading={busy}
              onClick={() => {
                const target = retractTarget;
                setRetractTarget(null);
                if (target) void transition(target, 'retract');
              }}
            >
              确认撤回
            </Button>
          </div>
        </div>
      </Modal>

      <Modal open={!!deleteTarget} title="确认删除这条记忆？" onClose={() => setDeleteTarget(null)}>
        <div className="space-y-3 text-sm text-slate-700">
          <p>删除后将移除记忆、其向量与可访问引用，相关聊天中的来源定位会显示为“内容已不可见”。删除在后台异步执行，完成后会保留最小处理回执。</p>
          <div className="rounded-xl bg-slate-50 p-3 text-xs text-slate-600">{deleteTarget?.content?.slice(0, 200)}</div>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setDeleteTarget(null)}>取消</Button>
            <Button variant="danger" data-testid="confirm-delete-memory" loading={busy} onClick={() => void requestMemoryDeletion()}>确认删除</Button>
          </div>
        </div>
      </Modal>

      {query.isLoading ? (
        <Spinner text="正在整理记忆…" />
      ) : query.isError ? (
        <ErrorText error={query.error} />
      ) : visibleMemories.length ? (
        <div className="space-y-5">
          {grouped.map(([dayKey, rows]) => (
            <section key={dayKey} className="space-y-1">
              <h2 className="sticky top-0 z-10 bg-[#f3f5f9]/95 py-1 text-xs font-semibold text-slate-600 backdrop-blur">
                {dayLabel(dayKey)}
              </h2>
              <div className="divide-y divide-slate-200/80 border-y border-slate-200/80 bg-white">
                {rows.map((m) => {
                  const expanded = expandedId === String(m.id);
                  const sourceMsg = m.sourceMessageId ?? m.source_message_id;
                  const sourceConv = m.sourceConversationId ?? m.source_conversation_id;
                  const abnormal = ['retracted', 'superseded', 'conflicted'].includes(String(m.status));
                  return (
                    <div key={m.id} className="min-w-0 px-3 py-3 sm:px-4">
                      <div className="flex min-w-0 items-start justify-between gap-3">
                        <div className="min-w-0 flex-1">
                          <p className="whitespace-pre-wrap break-words text-[15px] leading-6 text-slate-800">{m.content}</p>
                          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-slate-500">
                            <Badge>{MEMORY_TYPES.find(([v]) => v === m.memoryType)?.[1] ?? '记忆'}</Badge>
                            {abnormal && <StatusBadge status={m.status} />}
                            <time dateTime={String(m.createdAt ?? m.updatedAt ?? '')}>{formatDate(m.createdAt ?? m.updatedAt)}</time>
                          </div>
                        </div>
                        <details className="relative shrink-0">
                          <summary
                            aria-label={`更多：记忆操作 ${String(m.content ?? '').slice(0, 12)}`}
                            className="flex cursor-pointer list-none items-center rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50"
                          >
                            更多
                          </summary>
                          <div
                            className="absolute right-0 z-30 mt-1 grid w-48 max-w-[calc(100vw-2rem)] gap-0.5 rounded-xl border border-slate-200 bg-white p-1.5 text-sm shadow-lg"
                            onClick={(e) => {
                              const target = e.target as HTMLElement;
                              if (target.closest('button, a')) {
                                const details = (e.currentTarget as HTMLElement).closest('details');
                                if (details) details.open = false;
                              }
                            }}
                          >
                            <button
                              type="button"
                              className="rounded-lg px-3 py-1.5 text-left text-slate-700 hover:bg-slate-50"
                              onClick={() => setExpandedId(expanded ? null : String(m.id))}
                            >
                              {expanded ? '收起详情' : '查看详情'}
                            </button>
                            {(sourceMsg || sourceConv) && (
                              <a
                                href={`/chat${sourceMsg ? `?messageId=${encodeURIComponent(String(sourceMsg))}` : ''}`}
                                className="rounded-lg px-3 py-1.5 text-left text-slate-700 hover:bg-slate-50"
                              >
                                查看原对话
                              </a>
                            )}
                            {m.status === 'candidate' && (
                              <button
                                type="button"
                                className="rounded-lg px-3 py-1.5 text-left text-slate-700 hover:bg-slate-50"
                                onClick={() => void transition(m, 'validate')}
                              >
                                校验
                              </button>
                            )}
                            {['validated', 'conflicted'].includes(m.status) && (
                              <button
                                type="button"
                                className="rounded-lg px-3 py-1.5 text-left text-slate-700 hover:bg-slate-50"
                                onClick={() => void transition(m, 'activate')}
                              >
                                启用
                              </button>
                            )}
                            {['candidate', 'validated', 'active', 'conflicted'].includes(m.status) && (
                              <button
                                type="button"
                                className="rounded-lg px-3 py-1.5 text-left text-amber-800 hover:bg-amber-50"
                                onClick={() => setRetractTarget(m)}
                              >
                                撤回记忆
                              </button>
                            )}
                            <button
                              type="button"
                              data-testid="delete-memory"
                              className="rounded-lg px-3 py-1.5 text-left text-rose-700 hover:bg-rose-50"
                              onClick={() => {
                                setDeleteReceipt(null);
                                setDeleteTarget(m);
                              }}
                            >
                              删除记忆
                            </button>
                          </div>
                        </details>
                      </div>
                      {expanded && (
                        <dl className="mt-2 grid gap-x-4 gap-y-1 rounded-lg bg-slate-50 p-2.5 text-xs text-slate-600 sm:grid-cols-2">
                          <div><dt className="inline text-slate-500">版本：</dt><dd className="inline">v{m.version ?? 0}</dd></div>
                          <div><dt className="inline text-slate-500">状态：</dt><dd className="inline">{<StatusBadge status={m.status} />}</dd></div>
                          {typeof m.confidence === 'number' && (
                            <div><dt className="inline text-slate-500">置信度：</dt><dd className="inline">{Math.round(m.confidence * 100)}%</dd></div>
                          )}
                          {m.visibilityScope && (
                            <div><dt className="inline text-slate-500">可见范围：</dt><dd className="inline">{m.visibilityScope === 'user' ? '仅你可见' : m.visibilityScope === 'agent' ? '她可用' : String(m.visibilityScope)}</dd></div>
                          )}
                          {m.provenance?.source && (
                            <div><dt className="inline text-slate-500">来源：</dt><dd className="inline break-words">{String(m.provenance.source)}</dd></div>
                          )}
                          <div><dt className="inline text-slate-500">更新时间：</dt><dd className="inline">{formatDate(m.updatedAt)}</dd></div>
                          <div className="sm:col-span-2"><dt className="inline text-slate-500">记录标识：</dt><dd className="inline break-words">{String(m.id)}</dd></div>
                          {sourceMsg && <div className="sm:col-span-2"><dt className="inline text-slate-500">来源消息：</dt><dd className="inline break-words">{String(sourceMsg)}</dd></div>}
                          {sourceConv && <div className="sm:col-span-2"><dt className="inline text-slate-500">原对话：</dt><dd className="inline break-words">{String(sourceConv)}</dd></div>}
                        </dl>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          ))}
          {query.hasNextPage && (
            <div className="flex justify-center">
              <Button
                variant="secondary"
                data-testid="memories-load-more"
                loading={query.isFetchingNextPage}
                onClick={() => void query.fetchNextPage()}
              >
                加载更多回忆
              </Button>
            </div>
          )}
        </div>
      ) : (
        <Card>
          <Empty text={hasFilters ? '没有符合筛选条件的记忆' : '还没有记住任何事'} />
          {hasFilters && (
            <div className="flex justify-center">
              <Button variant="secondary" onClick={clearFilters}>清除筛选</Button>
            </div>
          )}
        </Card>
      )}
    </div>
  );
}

/* ---------------- 目标 ---------------- */

const GOAL_STATES = [
  'proposed',
  'evaluating',
  'active',
  'paused',
  'blocked',
  'completed',
  'abandoned',
  'expired',
  'cancelled',
  'rejected',
];

const PLANNING_MODE_LABEL: Record<string, string> = {
  legacy: '旧版默认（截止时间触发）',
  record: '只记录',
  now_once: '现在规划一次',
  scheduled_once: '指定时间规划一次',
};

function localInputToIso(value: string): string | undefined {
  if (!value.trim()) return undefined;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new Error('时间无效');
  return d.toISOString();
}

const GOAL_STATE_LABEL: Record<string, string> = {
  proposed: '提出待确认',
  evaluating: '规划中',
  active: '进行中',
  paused: '已暂停',
  blocked: '受阻',
  completed: '已完成',
  abandoned: '已放弃',
  expired: '已过期',
  cancelled: '已取消',
  rejected: '未通过',
};

const PLAN_STATUS_LABEL: Record<string, string> = {
  succeeded: '已完成规划',
  success: '已完成规划',
  failed: '规划失败',
  blocked: '规划受阻',
  timed_out: '规划超时',
  budget_exceeded: '超出预算',
  cancelled: '已取消',
  skipped: '已跳过',
  planned: '已安排',
  pending: '等待规划',
};

export function Goals() {
  const timezone = browserTimeZone();
  const [createOpen, setCreateOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [priority, setPriority] = useState(50);
  // M15.2 A2：规划时机（默认只记录，不会自行执行）+ 可选截止时间；按本地时区输入、UTC 存储。
  const [planningMode, setPlanningMode] = useState<'record' | 'now' | 'scheduled'>('record');
  const [firstPlanAt, setFirstPlanAt] = useState('');
  const [dueAt, setDueAt] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [scheduleEdits, setScheduleEdits] = useState<Record<string, { mode: 'record' | 'now' | 'scheduled'; firstPlanAt: string }>>({});
  // M6：可选资源预算（留空则套用设置里的默认预算）。
  const [maxCalls, setMaxCalls] = useState('');
  const [maxTokens, setMaxTokens] = useState('');
  const [maxCost, setMaxCost] = useState('');
  const [maxDuration, setMaxDuration] = useState('');
  const [target, setTarget] = useState<Record<string, string>>({});
  const { error, busy, run } = useAction();
  const list = useList<Record<string, any>>('goals', '/goals');

  const create = () => {
    setFormError(null);
    const resourceBudget: Record<string, number> = {};
    if (maxCalls !== '' && Number.isFinite(Number(maxCalls))) resourceBudget.maxModelCalls = Number(maxCalls);
    if (maxTokens !== '' && Number.isFinite(Number(maxTokens))) resourceBudget.maxTokens = Number(maxTokens);
    if (maxCost !== '' && Number.isFinite(Number(maxCost))) resourceBudget.maxCost = Number(maxCost);
    if (maxDuration !== '' && Number.isFinite(Number(maxDuration))) {
      resourceBudget.maxDurationSeconds = Number(maxDuration);
    }
    let firstIso: string | undefined;
    let dueIso: string | undefined;
    try {
      firstIso = localInputToIso(firstPlanAt);
      dueIso = localInputToIso(dueAt);
    } catch (e) {
      setFormError(e instanceof Error ? e.message : '时间无效');
      return Promise.resolve();
    }
    const nowMs = Date.now();
    if (planningMode === 'scheduled') {
      if (!firstIso) {
        setFormError('“指定时间规划”需要填写规划时间（当前时区：' + timezone + '）');
        return Promise.resolve();
      }
      if (new Date(firstIso).getTime() <= nowMs) {
        setFormError('规划时间必须晚于当前时间；如需立即执行请选择“现在规划一次”。');
        return Promise.resolve();
      }
    }
    if (dueIso && new Date(dueIso).getTime() <= nowMs) {
      setFormError('截止时间必须晚于当前时间。');
      return Promise.resolve();
    }
    if (firstIso && dueIso && new Date(firstIso).getTime() > new Date(dueIso).getTime()) {
      setFormError('规划时间不能晚于截止时间。');
      return Promise.resolve();
    }
    return run(
      () =>
        api.post('/goals', {
          title,
          description,
          priority: Number(priority),
          planningMode,
          timezone,
          ...(planningMode === 'scheduled' && firstIso ? { firstPlanAt: firstIso } : {}),
          ...(dueIso ? { dueAt: dueIso } : {}),
          ...(Object.keys(resourceBudget).length ? { resourceBudget } : {}),
        }),
      ['goals'],
    ).then(() => {
      setTitle('');
      setDescription('');
      setMaxCalls('');
      setMaxTokens('');
      setMaxCost('');
      setMaxDuration('');
      setFirstPlanAt('');
      setDueAt('');
      setPlanningMode('record');
      setCreateOpen(false);
    });
  };

  const saveSchedule = (g: Record<string, any>) => {
    const edit = scheduleEdits[g.id];
    if (!edit) return Promise.resolve();
    let firstIso: string | undefined;
    try {
      firstIso = localInputToIso(edit.firstPlanAt);
    } catch (e) {
      setFormError(e instanceof Error ? e.message : '时间无效');
      return Promise.resolve();
    }
    if (edit.mode === 'scheduled' && !firstIso) {
      setFormError('指定时间规划需要填写规划时间');
      return Promise.resolve();
    }
    return run(
      () =>
        api.post(`/goals/${g.id}/schedule`, {
          planningMode: edit.mode,
          ...(edit.mode === 'scheduled' && firstIso ? { firstPlanAt: firstIso } : {}),
          expectedVersion: g.version,
        }),
      ['goals'],
    );
  };

  const retryPlan = (g: Record<string, any>) =>
    run(() => api.post(`/goals/${g.id}/retry`), ['goals']);

  const move = (g: Record<string, any>) => {
    const toState = target[g.id];
    if (!toState) return Promise.resolve();
    return run(
      () =>
        api.post(`/goals/${g.id}/transitions`, {
          toState,
          expectedVersion: g.version,
        }),
      ['goals'],
    );
  };

  return (
    <div className="space-y-4">
      <PageHeader
        eyebrow="她的世界"
        title="目标与计划"
        description="记下她想完成的事，并决定什么时候开始规划。只记录的目标会安静地放在这里，不会自行规划或执行。"
        action={<Button onClick={() => setCreateOpen(true)}>新建目标</Button>}
      />

      <ErrorText error={error ?? (formError && !createOpen ? new Error(formError) : null)} />

      <Modal open={createOpen} title="新建目标" onClose={() => setCreateOpen(false)}>
        <div className="space-y-3">
          <ErrorText error={error ?? (formError ? new Error(formError) : null)} />
          <Field label="目标标题">
            <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="例如：完成本周胶片整理" />
          </Field>
          <Field label="描述（可选）">
            <Textarea value={description} onChange={(e) => setDescription(e.target.value)} placeholder="写下她为什么想做这件事…" />
          </Field>
          <Field label="规划时机">
            <Select
              aria-label="规划时机"
              data-testid="goal-planning-mode"
              value={planningMode}
              onChange={(e) => setPlanningMode(e.target.value as 'record' | 'now' | 'scheduled')}
            >
              <option value="record">只记录（不会自行规划执行）</option>
              <option value="now">现在规划一次</option>
              <option value="scheduled">指定时间规划一次</option>
            </Select>
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="首次规划时间（本地时区）">
              <Input
                type="datetime-local"
                data-testid="goal-first-plan-at"
                aria-label="首次规划时间"
                disabled={planningMode !== 'scheduled'}
                value={firstPlanAt}
                onChange={(e) => setFirstPlanAt(e.target.value)}
              />
            </Field>
            <Field label="截止时间（可选）">
              <Input
                type="datetime-local"
                data-testid="goal-due-at"
                aria-label="截止时间"
                value={dueAt}
                onChange={(e) => setDueAt(e.target.value)}
              />
            </Field>
          </div>
          <div data-testid="goal-planning-hint" className="rounded-lg border border-slate-100 bg-slate-50/70 px-3 py-2 text-xs leading-5 text-slate-600">
            {planningMode === 'record'
              ? '“只记录”不会自行执行或进入定时规划；即使填写截止时间也不会触发模型调用。'
              : planningMode === 'now'
                ? `保存后立即规划一次；首次完成后不再自动规划，失败可在目标列表手动重试。`
                : `将在 ${firstPlanAt ? formatDate(new Date(firstPlanAt).toISOString()) : '指定时间'} 首次规划一次；首次完成后不再自动规划，改期会使旧任务失效。`}
            {' '}当前时区：{timezone}。
          </div>
          <Field label={`优先级：${priority}`}>
            <input
              type="range"
              min={0}
              max={100}
              value={priority}
              onChange={(e) => setPriority(Number(e.target.value))}
              className="w-full"
            />
          </Field>
          <details className="rounded-lg border border-slate-100 bg-slate-50/60 p-3">
            <summary className="cursor-pointer text-xs font-medium text-slate-600">资源预算（可选，高级）</summary>
            <div className="mt-2 grid gap-3 sm:grid-cols-2">
              <Field label="最大模型调用">
                <Input type="number" min={0} value={maxCalls} onChange={(e) => setMaxCalls(e.target.value)} placeholder="默认 20" />
              </Field>
              <Field label="最大 Token">
                <Input type="number" min={0} value={maxTokens} onChange={(e) => setMaxTokens(e.target.value)} placeholder="默认 20000" />
              </Field>
              <Field label="最大成本">
                <Input type="number" min={0} step="0.01" value={maxCost} onChange={(e) => setMaxCost(e.target.value)} placeholder="默认 1.0" />
              </Field>
              <Field label="最大时长（秒）">
                <Input type="number" min={0} value={maxDuration} onChange={(e) => setMaxDuration(e.target.value)} placeholder="默认 300" />
              </Field>
            </div>
          </details>
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="secondary" onClick={() => setCreateOpen(false)}>取消</Button>
            <Button onClick={() => void create()} loading={busy} disabled={!title.trim()}>创建目标</Button>
          </div>
        </div>
      </Modal>

      {list.isLoading ? (
        <Spinner text="正在整理目标…" />
      ) : list.isError ? (
        <ErrorText error={list.error} />
      ) : list.data?.items?.length ? (
        <div className="space-y-3">
          {list.data.items.map((g) => (
            <div key={g.id} className="rounded-xl border border-slate-200 bg-white p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-slate-900">{g.title}</span>
                    <StatusBadge status={g.state ?? g.status} />
                    <Badge>优先级 {g.priority ?? '—'}</Badge>
                    {g.budgetExceeded && <Badge tone="red">预算超限</Badge>}
                  </div>
                  {g.description && <p className="mt-1 break-words text-sm leading-6 text-slate-600">{g.description}</p>}
                  {g.nextPlanAt ? (
                    <div data-testid="goal-next-plan" className="mt-1.5 text-xs text-slate-600">
                      预计下次规划：{formatDate(g.nextPlanAt)}（{timezone}）
                    </div>
                  ) : (
                    <div data-testid="goal-next-plan" className="mt-1.5 text-xs text-slate-600">
                      下一步：{g.planningMode === 'record' ? '仅记录，不会自行规划或执行' : g.planningMode === 'now_once' || g.planningMode === 'scheduled_once' ? '单次规划已结束或尚未入队，不再自动重复；可在下方手动重试或改期' : '暂无下一触发时间'}
                    </div>
                  )}
                  <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-slate-500">
                    <span>规划时机：{PLANNING_MODE_LABEL[String(g.planningMode ?? 'legacy')] ?? '只记录'}</span>
                    <span>计划版本：v{g.planVersion ?? 1}</span>
                    {g.firstPlanAt && <span>首次计划：{formatDate(g.firstPlanAt)}</span>}
                    {g.dueAt && <span>截止：{formatDate(g.dueAt)}</span>}
                  </div>
                  {(g.lastPlanStatus || g.lastPlanAt) && (
                    <div data-testid="goal-last-plan" className="mt-1.5 rounded-lg border border-slate-100 bg-slate-50/60 px-2.5 py-1.5 text-xs text-slate-600">
                      最近结果：{PLAN_STATUS_LABEL[String(g.lastPlanStatus)] ?? (g.lastPlanStatus ? '已有结果' : '尚未规划')}
                      {g.lastPlanReason ? ` · 受阻/原因：${g.lastPlanReason}` : ''}
                      {g.lastPlanSummary ? ` · ${g.lastPlanSummary}` : ''}
                      {g.lastPlanAt ? ` · ${formatDate(g.lastPlanAt)}` : ''}
                    </div>
                  )}
                  {g.state === 'active' && (
                    <div className="mt-2.5 flex flex-wrap items-center gap-2 text-xs">
                      <Select
                        aria-label={`改期模式 ${g.title ?? g.id}`}
                        className="w-36"
                        value={scheduleEdits[g.id]?.mode ?? String(g.planningMode === 'now_once' ? 'now' : g.planningMode === 'scheduled_once' ? 'scheduled' : 'record')}
                        onChange={(e) => setScheduleEdits((cur) => ({
                          ...cur,
                          [g.id]: { mode: e.target.value as 'record' | 'now' | 'scheduled', firstPlanAt: cur[g.id]?.firstPlanAt ?? '' },
                        }))}
                      >
                        <option value="record">只记录</option>
                        <option value="now">现在规划一次</option>
                        <option value="scheduled">指定时间规划一次</option>
                      </Select>
                      {(scheduleEdits[g.id]?.mode ?? (g.planningMode === 'scheduled_once' ? 'scheduled' : '')) === 'scheduled' && (
                        <Input
                          type="datetime-local"
                          aria-label={`改期时间 ${g.title ?? g.id}`}
                          className="w-52"
                          value={scheduleEdits[g.id]?.firstPlanAt ?? ''}
                          onChange={(e) => setScheduleEdits((cur) => ({
                            ...cur,
                            [g.id]: { mode: 'scheduled', firstPlanAt: e.target.value },
                          }))}
                        />
                      )}
                      <Button variant="secondary" loading={busy} onClick={() => saveSchedule(g)}>保存改期</Button>
                      <Button variant="secondary" loading={busy} onClick={() => retryPlan(g)}>手动重试规划</Button>
                    </div>
                  )}
                  <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
                    <VersionLine version={g.version} updatedAt={g.updatedAt} />
                    <details className="text-xs text-slate-500">
                      <summary className="cursor-pointer">更多信息</summary>
                      <div className="mt-1 space-y-1 rounded-lg bg-slate-50 px-2.5 py-2">
                        {g.source && <div>来源：{String(g.source)}</div>}
                        {g.budget && g.usage && (
                          <>
                            <div>模型调用：已用 {g.usage.modelCalls} / 上限 {g.budget.maxModelCalls}</div>
                            <div>Token：已用 {g.usage.totalTokens} / 上限 {g.budget.maxTokens}</div>
                            <div>成本：已用 {Number(g.usage.cost ?? 0).toFixed(2)} / 上限 {g.budget.maxCost}</div>
                            <div>时长：已用 {Math.round(Number(g.usage.durationMs ?? 0) / 1000)}s / 上限 {g.budget.maxDurationSeconds}s</div>
                          </>
                        )}
                        <div>记录标识：{String(g.id)}</div>
                      </div>
                    </details>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <Select
                    aria-label={`迁移目标状态 ${g.title ?? g.id}`}
                    className="w-36"
                    value={target[g.id] ?? ''}
                    onChange={(e) => setTarget((t) => ({ ...t, [g.id]: e.target.value }))}
                  >
                    <option value="" disabled>
                      迁移到…
                    </option>
                    {GOAL_STATES.filter((s) => s !== (g.state ?? g.status)).map((s) => (
                      <option key={s} value={s}>
                        {GOAL_STATE_LABEL[s] ?? '其他状态'}
                      </option>
                    ))}
                  </Select>
                  <Button variant="secondary" loading={busy} onClick={() => move(g)}>
                    应用
                  </Button>
                </div>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <Card>
          <Empty text="暂无目标" />
        </Card>
      )}
    </div>
  );
}

/* ---------------- 兴趣 ---------------- */

const INTEREST_STATES = ['discovered', 'exploring', 'established', 'dormant', 'archived'];

const INTEREST_STATE_LABEL: Record<string, string> = {
  discovered: '刚发现',
  exploring: '探索中',
  established: '持续喜欢',
  dormant: '暂时搁置',
  archived: '已归档',
};

export function Interests() {
  const { error, busy, run } = useAction();
  const list = useList<Record<string, any>>('interests', '/interests');
  const [target, setTarget] = useState<Record<string, string>>({});
  const [createOpen, setCreateOpen] = useState(false);
  const [topicKey, setTopicKey] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [createError, setCreateError] = useState<unknown>(null);

  const create = async () => {
    setCreateError(null);
    if (!displayName.trim()) {
      setCreateError(new Error('请填写兴趣名称'));
      return;
    }
    const internalKey = topicKey.trim() || `interest-${Date.now().toString(36)}`;
    await run(
      () =>
        api.post('/interests', {
          topicKey: internalKey,
          displayName: displayName.trim(),
          evidenceRefs: [],
        }),
      ['interests'],
    );
    setTopicKey('');
    setDisplayName('');
    setCreateOpen(false);
  };

  const move = (it: Record<string, any>) => {
    const toState = target[it.id];
    if (!toState) return Promise.resolve();
    return run(
      () =>
        api.post(`/interests/${it.id}/transitions`, {
          toState,
          expectedVersion: it.version,
        }),
      ['interests'],
    );
  };

  return (
    <div className="space-y-4">
      <PageHeader
        eyebrow="她的世界"
        title="兴趣"
        description="她最近喜欢和正在了解的事。你只需写下一个名字，其余细节可以慢慢补充。"
        action={<Button onClick={() => setCreateOpen(true)}>添加兴趣</Button>}
      />
      <ErrorText error={error ?? (createOpen ? null : createError)} />

      <Modal open={createOpen} title="添加一项兴趣" onClose={() => setCreateOpen(false)}>
        <div className="space-y-3">
          <ErrorText error={createError ?? error} />
          <Field label="兴趣名称">
            <Input value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="例如：胶片摄影" />
          </Field>
          <details className="rounded-lg border border-slate-200 bg-slate-50/60 px-3 py-2 text-xs text-slate-600">
            <summary className="cursor-pointer select-none py-1 font-medium text-slate-700">高级：主题标识（留空自动生成）</summary>
            <Field label="主题标识" hint="仅用于稳定关联，平时无需填写">
              <Input value={topicKey} onChange={(e) => setTopicKey(e.target.value)} placeholder="留空将自动生成" />
            </Field>
          </details>
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="secondary" onClick={() => setCreateOpen(false)}>取消</Button>
            <Button onClick={() => void create()} loading={busy} disabled={!displayName.trim()}>保存兴趣</Button>
          </div>
        </div>
      </Modal>

      {list.isLoading ? (
        <Spinner text="正在整理兴趣…" />
      ) : list.isError ? (
        <ErrorText error={list.error} />
      ) : list.data?.items?.length ? (
        <div className="feature-grid">
          {list.data.items.map((it) => (
            <article key={it.id} className="feature-card">
              <div className="flex items-start justify-between gap-2">
                <h2 className="feature-card-title">{it.displayName ?? it.topicKey ?? '未命名兴趣'}</h2>
                <StatusBadge status={it.state ?? it.status} />
              </div>
              <p className="feature-card-desc">
                {it.explorationCount
                  ? `已经探索过 ${it.explorationCount} 次`
                  : '还没有开始探索'}
                {it.lastExploredAt ? ` · 上次探索 ${formatDate(it.lastExploredAt)}` : ''}
              </p>
              {it.nextReviewAt && (
                <p className="text-xs text-slate-500">下次一起看看：{formatDate(it.nextReviewAt)}</p>
              )}
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <Select
                  aria-label={`迁移兴趣状态 ${it.displayName ?? it.topicKey ?? it.id}`}
                  className="w-32 flex-1"
                  value={target[it.id] ?? ''}
                  onChange={(e) => setTarget((t) => ({ ...t, [it.id]: e.target.value }))}
                >
                  <option value="" disabled>
                    调整进度…
                  </option>
                  {INTEREST_STATES.filter((s) => s !== (it.state ?? it.status)).map((s) => (
                    <option key={s} value={s}>
                      {INTEREST_STATE_LABEL[s] ?? '其他状态'}
                    </option>
                  ))}
                </Select>
                <Button variant="secondary" loading={busy} onClick={() => move(it)}>
                  应用
                </Button>
              </div>
              <details className="mt-1 text-xs text-slate-500">
                <summary className="cursor-pointer">更多信息</summary>
                <div className="mt-1 space-y-1 break-words rounded-lg bg-slate-50 px-2.5 py-2">
                  {it.topicKey && <div>主题标识：{String(it.topicKey)}</div>}
                  {it.source && <div>来源：{String(it.source)}</div>}
                  {Array.isArray(it.evidenceRefs) && <div>相关证据：{it.evidenceRefs.length} 条</div>}
                  <div><VersionLine version={it.version} /></div>
                </div>
              </details>
            </article>
          ))}
        </div>
      ) : (
        <Card>
          <Empty text="还没有记录下她的兴趣" />
        </Card>
      )}
    </div>
  );
}

/* ---------------- 关系 ---------------- */

const REL_STATES = ['active', 'repair_pending', 'paused_by_user', 'ended_by_user', 'archived'];

const REL_STATE_TEXT: Record<string, { label: string; impact: string }> = {
  active: {
    label: '关系正常',
    impact: '日常对话与会话内回应正常；非必要主动联系按伙伴行为设置与安静时段执行。',
  },
  repair_pending: {
    label: '修复待确认',
    impact: '主动联系会降低频率，等待双方确认后再恢复到正常状态。',
  },
  paused_by_user: {
    label: '你已暂停关系',
    impact: '停止非必要主动联系与主动规划；你仍可主动发起对话，恢复前不会自动继续。',
  },
  ended_by_user: {
    label: '你已结束关系',
    impact: '停止主动联系、主动规划与关系相关提案；历史与共同回忆保留，仅可由你明确恢复。',
  },
  archived: {
    label: '关系已归档',
    impact: '保留历史与审计记录，不再发起主动联系；如需继续需要重新恢复关系。',
  },
};

const HIGH_IMPACT_REL_STATES = new Set(['paused_by_user', 'ended_by_user', 'archived']);

export function Relationship() {
  const { me } = useAuth();
  const isOwner = me?.user.role === 'owner';
  const { error, busy, run } = useAction();
  const qc = useQueryClient();
  const rel = useQuery({
    queryKey: ['relationship'],
    queryFn: () => api.get<Record<string, any>>('/relationship'),
  });
  const [toState, setToState] = useState('active');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const history = useQuery({
    queryKey: ['relationship-history'],
    enabled: isOwner,
    queryFn: () =>
      api.get<{ items: Array<{ id: string; title: string; summary?: string; occurredAt: string }> }>(
        '/growth/timeline?types=relationship&limit=30',
      ),
  });

  const doMove = () =>
    run(
      () =>
        api.post('/relationship/transitions', {
          toState,
          expectedVersion: rel.data?.version ?? 0,
        }),
      ['relationship'],
    ).then(() => {
      setConfirmOpen(false);
      return qc.invalidateQueries({ queryKey: ['relationship'] });
    });

  const move = () => {
    if (HIGH_IMPACT_REL_STATES.has(toState)) {
      setConfirmOpen(true);
      return;
    }
    void doMove();
  };

  const r = rel.data;
  const curState = r?.state ?? r?.status ?? 'active';
  const curText = REL_STATE_TEXT[curState] ?? { label: curState, impact: '' };
  const nextText = REL_STATE_TEXT[toState];
  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="共同回忆"
        title="关系与约定"
        description="查看你们现在的关系和相处约定。暂停、结束或归档前会先说明影响，并由你确认。"
      />
      {rel.isLoading ? (
        <Spinner />
      ) : (
        <Card className="max-w-2xl space-y-4">
          <ErrorText error={error} />
          <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4">
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-sm font-medium text-slate-700">当前状态</span>
              <StatusBadge status={curState} />
              <span className="text-sm font-semibold text-slate-900">{curText.label}</span>
              <VersionLine version={r?.version} updatedAt={r?.updatedAt} />
            </div>
            <p className="mt-2 text-sm leading-6 text-slate-600">{curText.impact}</p>
          </div>
          <Field label="调整关系状态" hint={nextText ? `影响：${nextText.impact}` : undefined}>
            <Select value={toState} onChange={(e) => setToState(e.target.value)}>
              {REL_STATES.map((s) => (
                <option key={s} value={s}>
                  {REL_STATE_TEXT[s]?.label ?? '其他状态'}
                </option>
              ))}
            </Select>
          </Field>
          <Button onClick={move} loading={busy}>
            应用状态变更
          </Button>
        </Card>
      )}

      {isOwner && <ContactControlsCard />}

      {isOwner && (
        <Card className="max-w-2xl space-y-2.5">
          <h2 className="text-base font-semibold text-slate-900">关系变化历史</h2>
          {history.isLoading ? (
            <Spinner text="正在读取关系历史…" />
          ) : history.isError ? (
            <ErrorText error={history.error} />
          ) : history.data?.items?.length ? (
            <ol className="divide-y divide-slate-100 text-sm">
              {history.data.items.map((item) => (
                <li key={item.id} className="flex min-w-0 flex-wrap items-start justify-between gap-2 py-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="break-words text-slate-700">{item.title}</div>
                    {item.summary && <p className="mt-0.5 break-words text-xs text-slate-500">{item.summary}</p>}
                  </div>
                  <time className="shrink-0 text-xs text-slate-500" dateTime={item.occurredAt}>
                    {formatDate(item.occurredAt)}
                  </time>
                </li>
              ))}
            </ol>
          ) : (
            <p className="text-sm text-slate-500">还没有关系变化记录。</p>
          )}
        </Card>
      )}

      <Modal
        open={confirmOpen}
        title="确认变更关系状态？"
        onClose={() => setConfirmOpen(false)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setConfirmOpen(false)}>
              取消
            </Button>
            <Button variant="danger" loading={busy} onClick={() => void doMove()}>
              确认变更
            </Button>
          </>
        }
      >
        <p className="text-sm leading-6 text-slate-700">
          即将把关系调整为「{nextText?.label ?? toState}」。
        </p>
        <p className="text-sm leading-6 text-slate-600">{nextText?.impact}</p>
        <p className="text-xs text-slate-500">你可以之后由自己明确变更回其他状态；历史记录会保留在审计中。</p>
      </Modal>
    </div>
  );
}
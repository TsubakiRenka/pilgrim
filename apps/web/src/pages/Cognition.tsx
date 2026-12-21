import { useState } from 'react';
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
        title="个人资料"
        description="身份核心由所有者设定并版本化，模型提案不能直接修改核心不变量。人设卡查看、编辑与版本差异回滚在伙伴管理中完成。"
      />
      <div className="mb-3 text-xs">
        <a href="/partners" className="text-sky-700 underline">前往伙伴管理查看人设卡与版本差异</a>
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
  const [deleteTarget, setDeleteTarget] = useState<Record<string, any> | null>(null);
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
  const requestMemoryDeletion = async () => {
    if (!deleteTarget) return;
    try {
      const res = await api.post<{ id?: string; deletionId?: string; state?: string }>('/privacy/deletions', {
        types: ['memory'],
        ids: [deleteTarget.id],
      });
      const jobId = res?.id ?? res?.deletionId ?? '';
      setDeleteReceipt(jobId ? `已提交删除任务（回执 ${jobId.slice(0, 8)}），正在异步清除记忆与向量引用。` : '已提交删除任务，正在异步清除。');
      setDeleteTarget(null);
      await qc.invalidateQueries({ queryKey: ['memories'] });
      await qc.invalidateQueries({ queryKey: ['deletions'] });
    } catch (err) {
      setDeleteReceipt(err instanceof Error ? err.message : '删除任务提交失败');
    }
  };

  const create = async () => {
    if (!content.trim()) return;
    await run(
      () => api.post('/memories', { content, memoryType, confidence: 0.9, importance: 0.5 }),
      ['memories'],
    );
    setContent('');
  };

  const transition = (m: Record<string, any>, action: string) =>
    run(
      () => api.post(`/memories/${m.id}/${action}`, { expectedVersion: m.version, version: m.version }),
      ['memories'],
    );

  return (
    <div>
      <PageHeader title="共同回忆" description="长期记忆按日期、关键词、类型与状态筛选；失效/删除后的素材不会展示旧摘要或可访问链接。" />
      <Card className="mb-4 space-y-3">
        <ErrorText error={error} />
        <Textarea
          placeholder="手动添加一条记忆，例如：用户不喜欢被催促。"
          value={content}
          onChange={(e) => setContent(e.target.value)}
        />
        <div className="flex flex-wrap items-center gap-2">
          <Select aria-label="记忆类型" value={memoryType} onChange={(e) => setMemoryType(e.target.value)} className="w-36">
            {MEMORY_TYPES.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </Select>
          <Button onClick={create} loading={busy} disabled={!content.trim()}>
            添加记忆
          </Button>
        </div>
      </Card>

      <div className="mb-3 flex flex-wrap gap-2">
        <Input aria-label="按关键词筛选记忆" placeholder="关键词…" value={keyword} onChange={(e) => setKeyword(e.target.value)} className="w-44" />
        <Input aria-label="记忆起始日期" type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} className="w-40" />
        <Input aria-label="记忆结束日期" type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} className="w-40" />
        <Select aria-label="按状态筛选记忆" value={status} onChange={(e) => setStatus(e.target.value)} className="w-40">
          <option value="">全部状态</option>
          <option value="candidate">候选</option>
          <option value="validated">已校验</option>
          <option value="active">生效中</option>
          <option value="conflicted">存在冲突</option>
          <option value="superseded">已替代</option>
          <option value="retracted">已撤回</option>
        </Select>
        <Select aria-label="按类型筛选记忆" value={type} onChange={(e) => setType(e.target.value)} className="w-40">
          <option value="">全部类型</option>
          {MEMORY_TYPES.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </Select>
      </div>

      {deleteReceipt && (
        <div role="status" data-testid="delete-receipt" className="mb-3 rounded-xl border border-sky-200 bg-sky-50 px-3 py-2 text-sm text-sky-800">
          {deleteReceipt}
        </div>
      )}
      <Modal open={!!deleteTarget} title="确认删除这条记忆？" onClose={() => setDeleteTarget(null)}>
        <div className="space-y-3 text-sm text-slate-700">
          <p>删除后将移除记忆、其向量与可访问引用，相关聊天中的来源定位会显示为“内容已不可见”。该操作异步执行并保留最小审计回执。</p>
          <div className="rounded-xl bg-slate-50 p-3 text-xs text-slate-600">{deleteTarget?.content?.slice(0, 200)}</div>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setDeleteTarget(null)}>取消</Button>
            <Button variant="danger" data-testid="confirm-delete-memory" loading={busy} onClick={() => void requestMemoryDeletion()}>确认删除</Button>
          </div>
        </div>
      </Modal>

      {query.isLoading ? (
        <Spinner />
      ) : visibleMemories.length ? (
        <div className="space-y-3">
          {visibleMemories.map((m) => (
            <Card key={m.id}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <p className="whitespace-pre-wrap text-sm text-slate-800">{m.content}</p>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <Badge>{MEMORY_TYPES.find(([v]) => v === m.memoryType)?.[1] ?? m.memoryType}</Badge>
                    <StatusBadge status={m.status} />
                    <VersionLine version={m.version} updatedAt={m.updatedAt} />
                    {typeof m.confidence === 'number' && (
                      <span className="text-xs text-slate-600">
                        置信度 {Math.round(m.confidence * 100)}%
                      </span>
                    )}
                  </div>
                </div>
                <div className="flex shrink-0 gap-1">
                  {m.status === 'candidate' && (
                    <Button variant="secondary" loading={busy} onClick={() => transition(m, 'validate')}>
                      校验
                    </Button>
                  )}
                  {['validated', 'conflicted'].includes(m.status) && (
                    <Button variant="secondary" loading={busy} onClick={() => transition(m, 'activate')}>
                      激活
                    </Button>
                  )}
                  {['candidate', 'validated', 'active', 'conflicted'].includes(m.status) && (
                    <Button variant="danger" loading={busy} onClick={() => transition(m, 'retract')}>
                      撤回
                    </Button>
                  )}
                  <Button variant="danger" loading={busy} data-testid="delete-memory" onClick={() => { setDeleteReceipt(null); setDeleteTarget(m); }}>
                    删除
                  </Button>
                </div>
              </div>
              {(m.sourceMessageId || m.sourceConversationId) && (
                <div className="mt-2 text-xs">
                  <a href={`/chat${m.sourceMessageId ? `?messageId=${encodeURIComponent(String(m.sourceMessageId))}` : ''}`} className="text-sky-700 underline">
                    查看原对话
                  </a>
                  {m.sourceMessageId && <span className="ml-2 text-slate-600">来源消息 {String(m.sourceMessageId).slice(0, 8)}</span>}
                </div>
              )}
            </Card>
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
          <Empty text="暂无记忆" />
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

export function Goals() {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [priority, setPriority] = useState(50);
  // M6：可选资源预算（留空则套用设置里的默认预算）。
  const [maxCalls, setMaxCalls] = useState('');
  const [maxTokens, setMaxTokens] = useState('');
  const [maxCost, setMaxCost] = useState('');
  const [maxDuration, setMaxDuration] = useState('');
  const [target, setTarget] = useState<Record<string, string>>({});
  const { error, busy, run } = useAction();
  const list = useList<Record<string, any>>('goals', '/goals');

  const create = () => {
    const resourceBudget: Record<string, number> = {};
    if (maxCalls !== '' && Number.isFinite(Number(maxCalls))) resourceBudget.maxModelCalls = Number(maxCalls);
    if (maxTokens !== '' && Number.isFinite(Number(maxTokens))) resourceBudget.maxTokens = Number(maxTokens);
    if (maxCost !== '' && Number.isFinite(Number(maxCost))) resourceBudget.maxCost = Number(maxCost);
    if (maxDuration !== '' && Number.isFinite(Number(maxDuration))) {
      resourceBudget.maxDurationSeconds = Number(maxDuration);
    }
    return run(
      () =>
        api.post('/goals', {
          title,
          description,
          priority: Number(priority),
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
    });
  };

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
    <div>
      <PageHeader title="目标" description="目标状态迁移受状态机约束，需携带当前版本号防止并发覆盖。" />
      <Card className="mb-4 space-y-3">
        <ErrorText error={error} />
        <Field label="目标标题">
          <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="例如：完成本周胶片整理" />
        </Field>
        <Field label="描述">
          <Textarea value={description} onChange={(e) => setDescription(e.target.value)} />
        </Field>
        <Field label={`优先级：${priority}`}>
          <input
            type="range"
            min={0}
            max={100}
            value={priority}
            onChange={(e) => setPriority(Number(e.target.value))}
          />
        </Field>
        <div className="rounded-lg border border-slate-100 bg-slate-50/60 p-3">
          <div className="mb-2 text-xs font-medium text-slate-600">
            资源预算（可选，留空套用默认：20 次调用 / 20000 tokens / 1.0 成本 / 300 秒）
          </div>
          <div className="grid gap-3 md:grid-cols-4">
            <Field label="最大模型调用">
              <Input type="number" min={0} value={maxCalls} onChange={(e) => setMaxCalls(e.target.value)} placeholder="默认" />
            </Field>
            <Field label="最大 Token">
              <Input type="number" min={0} value={maxTokens} onChange={(e) => setMaxTokens(e.target.value)} placeholder="默认" />
            </Field>
            <Field label="最大成本">
              <Input type="number" min={0} step="0.01" value={maxCost} onChange={(e) => setMaxCost(e.target.value)} placeholder="默认" />
            </Field>
            <Field label="最大时长（秒）">
              <Input type="number" min={0} value={maxDuration} onChange={(e) => setMaxDuration(e.target.value)} placeholder="默认" />
            </Field>
          </div>
        </div>
        <Button onClick={create} loading={busy} disabled={!title.trim()}>
          新建目标
        </Button>
      </Card>

      {list.isLoading ? (
        <Spinner />
      ) : list.data?.items?.length ? (
        <div className="space-y-3">
          {list.data.items.map((g) => (
            <Card key={g.id}>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-slate-800">{g.title}</span>
                    <StatusBadge status={g.state ?? g.status} />
                    <Badge>优先级 {g.priority ?? '—'}</Badge>
                    {g.budgetExceeded && <Badge tone="red">预算超限</Badge>}
                  </div>
                  {g.description && (
                    <p className="mt-1 text-sm text-slate-600">{g.description}</p>
                  )}
                  {g.budget && g.usage && (
                    <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-600">
                      <span>
                        模型调用：已用 {g.usage.modelCalls} / 上限 {g.budget.maxModelCalls}
                      </span>
                      <span>
                        Token：已用 {g.usage.totalTokens} / 上限 {g.budget.maxTokens}
                      </span>
                      <span>
                        成本：已用 {Number(g.usage.cost ?? 0).toFixed(2)} / 上限 {g.budget.maxCost}
                      </span>
                      <span>
                        时长：已用 {Math.round(Number(g.usage.durationMs ?? 0) / 1000)}s / 上限 {g.budget.maxDurationSeconds}s
                      </span>
                    </div>
                  )}
                  {g.nextPlanAt && (
                    <div className="mt-1 text-xs text-slate-600">下次规划：{formatDate(g.nextPlanAt)}</div>
                  )}
                  <div className="mt-2">
                    <VersionLine version={g.version} updatedAt={g.updatedAt} />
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
                        {s}
                      </option>
                    ))}
                  </Select>
                  <Button variant="secondary" loading={busy} onClick={() => move(g)}>
                    应用
                  </Button>
                </div>
              </div>
            </Card>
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

export function Interests() {
  const { error, busy, run } = useAction();
  const list = useList<Record<string, any>>('interests', '/interests');
  const [target, setTarget] = useState<Record<string, string>>({});
  const [topicKey, setTopicKey] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [createError, setCreateError] = useState<unknown>(null);

  const create = async () => {
    setCreateError(null);
    if (!topicKey.trim() || !displayName.trim()) {
      setCreateError(new Error('请填写主题标识与显示名称'));
      return;
    }
    await run(
      () =>
        api.post('/interests', {
          topicKey: topicKey.trim(),
          displayName: displayName.trim(),
          evidenceRefs: [],
        }),
      ['interests'],
    );
    setTopicKey('');
    setDisplayName('');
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
    <div>
      <PageHeader title="兴趣" description="记录伙伴观察到的兴趣及其发展阶段。" />
      <Card className="mb-4 space-y-3">
        <ErrorText error={createError ?? error} />
        <div className="grid gap-3 md:grid-cols-2">
          <Field label="主题标识" hint="唯一键，如 film-photography">
            <Input value={topicKey} onChange={(e) => setTopicKey(e.target.value)} />
          </Field>
          <Field label="显示名称">
            <Input value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
          </Field>
        </div>
        <Button onClick={create} loading={busy} disabled={!topicKey.trim() || !displayName.trim()}>
          添加兴趣
        </Button>
      </Card>
      {list.isLoading ? (
        <Spinner />
      ) : list.data?.items?.length ? (
        <div className="grid gap-3 md:grid-cols-2">
          {list.data.items.map((it) => (
            <Card key={it.id}>
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="font-medium text-slate-800">{it.displayName ?? it.topicKey ?? '未命名'}</div>
                  <div className="mt-1 flex items-center gap-2">
                    <StatusBadge status={it.state ?? it.status} />
                    {it.topicKey && <span className="font-mono text-xs text-slate-600">{it.topicKey}</span>}
                    <VersionLine version={it.version} />
                  </div>
                  <div className="mt-1 text-xs text-slate-600">
                    下次复审：{formatDate(it.nextReviewAt)} · 上次探索：{formatDate(it.lastExploredAt)} · 已探索 {it.explorationCount ?? 0} 次
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <Select
                    aria-label={`迁移兴趣状态 ${it.displayName ?? it.topicKey ?? it.id}`}
                    className="w-32"
                    value={target[it.id] ?? ''}
                    onChange={(e) => setTarget((t) => ({ ...t, [it.id]: e.target.value }))}
                  >
                    <option value="" disabled>
                      迁移…
                    </option>
                    {INTEREST_STATES.filter((s) => s !== (it.state ?? it.status)).map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </Select>
                  <Button variant="secondary" loading={busy} onClick={() => move(it)}>
                    应用
                  </Button>
                </div>
              </div>
            </Card>
          ))}
        </div>
      ) : (
        <Card>
          <Empty text="暂无兴趣记录，对话中提取的候选会出现在提案页" />
        </Card>
      )}
    </div>
  );
}

/* ---------------- 关系 ---------------- */

const REL_STATES = ['active', 'repair_pending', 'paused_by_user', 'ended_by_user', 'archived'];

export function Relationship() {
  const { error, busy, run } = useAction();
  const qc = useQueryClient();
  const rel = useQuery({
    queryKey: ['relationship'],
    queryFn: () => api.get<Record<string, any>>('/relationship'),
  });
  const [toState, setToState] = useState('active');

  const move = () =>
    run(
      () =>
        api.post('/relationship/transitions', {
          toState,
          expectedVersion: rel.data?.version ?? 0,
        }),
      ['relationship'],
    ).then(() => qc.invalidateQueries({ queryKey: ['relationship'] }));

  const r = rel.data;
  const curState = r?.state ?? r?.status ?? 'active';
  return (
    <div>
      <PageHeader title="关系状态" description="关系可由用户暂停或结束；状态迁移受严格状态机约束。" />
      {rel.isLoading ? (
        <Spinner />
      ) : (
        <Card className="max-w-lg space-y-4">
          <ErrorText error={error} />
          <div className="flex items-center gap-3">
            <span className="text-sm text-slate-600">当前状态</span>
            <StatusBadge status={curState} />
            <VersionLine version={r?.version} updatedAt={r?.updatedAt} />
          </div>
          <Field label="迁移到">
            <Select value={toState} onChange={(e) => setToState(e.target.value)}>
              {REL_STATES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </Select>
          </Field>
          <Button onClick={move} loading={busy}>
            应用状态变更
          </Button>
        </Card>
      )}
    </div>
  );
}
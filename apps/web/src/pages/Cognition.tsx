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
      <PageHeader
        eyebrow="共同回忆"
        title="回忆时间线"
        description="按日期、关键词、类型与状态筛选长期记忆；可反查原对话，删除后异步清除记忆、向量与可访问引用。"
      />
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
                  <div className="mb-1 flex flex-wrap items-center gap-2 text-xs text-slate-500">
                    <time dateTime={String(m.createdAt ?? m.updatedAt ?? '')}>{formatDate(m.createdAt ?? m.updatedAt)}</time>
                    {m.visibilityScope && <span>可见域：{String(m.visibilityScope)}</span>}
                    {m.provenance?.source && <span>来源：{String(m.provenance.source)}</span>}
                  </div>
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

export function Goals() {
  const timezone = browserTimeZone();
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
        setFormError('“指定时间规划”需要填写规划时间（时区：' + timezone + '）');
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
    <div>
      <PageHeader
        eyebrow="她的世界"
        title="目标与计划"
        description="目标状态迁移受状态机约束并携带版本号防止并发覆盖。规划时机明确区分只记录、现在规划一次与指定时间规划一次；不会在任意空闲时间自行规划。"
      />
      <Card className="mb-4 space-y-3">
        <ErrorText error={error ?? (formError ? new Error(formError) : null)} />
        <Field label="目标标题">
          <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="例如：完成本周胶片整理" />
        </Field>
        <Field label="描述">
          <Textarea value={description} onChange={(e) => setDescription(e.target.value)} />
        </Field>
        <div className="grid gap-3 md:grid-cols-3">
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
          <Field label={`首次规划时间（本地时区 ${timezone}）`}>
            <Input
              type="datetime-local"
              data-testid="goal-first-plan-at"
              aria-label="首次规划时间"
              disabled={planningMode !== 'scheduled'}
              value={firstPlanAt}
              onChange={(e) => setFirstPlanAt(e.target.value)}
            />
          </Field>
          <Field label="截止时间（可选，不影响只记录是否调度）">
            <Input
              type="datetime-local"
              data-testid="goal-due-at"
              aria-label="截止时间"
              value={dueAt}
              onChange={(e) => setDueAt(e.target.value)}
            />
          </Field>
        </div>
        <div data-testid="goal-planning-hint" className="rounded-lg border border-slate-100 bg-slate-50/70 px-3 py-2 text-xs text-slate-600">
          {planningMode === 'record'
            ? '“只记录”不会自行执行或进入定时规划；即使填写截止时间也不会触发模型调用。'
            : planningMode === 'now'
              ? `保存后立即规划一次（当前时区 ${timezone}，UTC 存储）；首次完成后不再自动规划，失败可在目标详情手动重试。`
              : `将在 ${firstPlanAt ? formatDate(new Date(firstPlanAt).toISOString()) : '指定时间'}（${timezone}）首次规划一次；首次完成后不再自动规划，改期会使旧任务失效。`}
          {' '}当前时区：{timezone}；所有时间按本地时区输入、UTC 存储。
        </div>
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
            <div key={g.id} className="rounded-xl border border-slate-200 bg-white p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-slate-800">{g.title}</span>
                    <StatusBadge status={g.state ?? g.status} />
                    <Badge>优先级 {g.priority ?? '—'}</Badge>
                    {g.source && <Badge tone="blue">来源 {String(g.source)}</Badge>}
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
                  {g.nextPlanAt ? (
                    <div data-testid="goal-next-plan" className="mt-1 text-xs text-slate-600">
                      预计下次规划：{formatDate(g.nextPlanAt)}（{timezone}）
                    </div>
                  ) : (
                    <div data-testid="goal-next-plan" className="mt-1 text-xs text-slate-600">
                      下一步：{g.planningMode === 'record' ? '仅记录，不会自行规划或执行' : g.planningMode === 'now_once' || g.planningMode === 'scheduled_once' ? '单次规划已结束或尚未入队，不再自动重复；可在下方手动重试或改期' : '暂无下一触发时间'}
                    </div>
                  )}
                  <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-slate-600">
                    <span>规划时机：{PLANNING_MODE_LABEL[String(g.planningMode ?? 'legacy')] ?? g.planningMode}</span>
                    <span>计划版本：v{g.planVersion ?? 1}</span>
                    {g.firstPlanAt && <span>首次计划：{formatDate(g.firstPlanAt)}</span>}
                    {g.dueAt && <span>截止：{formatDate(g.dueAt)}</span>}
                  </div>
                  {(g.lastPlanStatus || g.lastPlanAt) && (
                    <div data-testid="goal-last-plan" className="mt-1 rounded-lg border border-slate-100 bg-slate-50/60 px-2 py-1 text-xs text-slate-600">
                      最近结果：{g.lastPlanStatus ?? '—'}
                      {g.lastPlanReason ? ` · 受阻/原因：${g.lastPlanReason}` : ''}
                      {g.lastPlanSummary ? ` · ${g.lastPlanSummary}` : ''}
                      {g.lastPlanAt ? ` · ${formatDate(g.lastPlanAt)}` : ''}
                    </div>
                  )}
                  {(g.state === 'active') && (
                    <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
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

export function Interests() {
  const { error, busy, run } = useAction();
  const list = useList<Record<string, any>>('interests', '/interests');
  const [target, setTarget] = useState<Record<string, string>>({});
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
      <PageHeader
        eyebrow="她的世界"
        title="兴趣档案"
        description="记录伙伴观察到的兴趣及其发展阶段；普通用户只需填写名称，内部主题键会自动生成并可展开修改。"
      />
      <Card className="mb-4 space-y-3">
        <ErrorText error={createError ?? error} />
        <Field label="兴趣名称">
          <Input value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="例如：胶片摄影" />
        </Field>
        <details className="rounded-lg border border-slate-200 bg-slate-50/60 px-3 py-2 text-xs text-slate-600">
          <summary className="cursor-pointer select-none py-1 font-medium text-slate-700">高级：内部主题键（留空自动生成）</summary>
          <Field label="主题标识" hint="仅用于稳定关联；例如 film-photography">
            <Input value={topicKey} onChange={(e) => setTopicKey(e.target.value)} placeholder="留空将自动生成" />
          </Field>
        </details>
        <Button onClick={create} loading={busy} disabled={!displayName.trim()}>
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
                    {Array.isArray(it.evidenceRefs) ? ` · 证据 ${it.evidenceRefs.length} 条` : ''}
                  </div>
                  {it.source && <div className="mt-1 text-xs text-slate-500">来源：{String(it.source)}</div>}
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
        description="用自然语言说明当前关系状态与影响；暂停、结束与归档需要明确确认。状态迁移受严格状态机约束。"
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
                  {REL_STATE_TEXT[s]?.label ?? s}（{s}）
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
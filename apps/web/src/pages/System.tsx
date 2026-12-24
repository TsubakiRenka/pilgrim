import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  ProviderDTO,
  UpsertProviderRequest,
  ChangePasswordRequest,
  CreateExportRequest,
  ProactiveSettings,
  BudgetDefaults,
} from '@pilgrim/contracts';
import { api, getCsrfToken } from '../api/client';
import { useAuth } from '../auth/auth';
import { useDeveloperMode } from '../lib/developer-mode';
import { ModelCapabilitiesPanel } from './ModelCapabilities';
import {
  PageHeader,
  Card,
  Button,
  Field,
  Input,
  Select,
  Badge,
  StatusBadge,
  Empty,
  Spinner,
  ErrorText,
  formatDate,
} from '../components/ui';

interface CognitivePolicy {
  allowL3: boolean;
  allowL1Consultation: boolean;
  maxModelCallsPerTurn: number;
  maxDurationMs: number;
  maxOutputTokens: number;
  l1ContextBudget: number;
  maxCognitiveDepth: number;
}

interface AutonomyPolicy {
  autonomousActivityEnabled: boolean;
  allowProactiveShare: boolean;
  explorationPreference: 'cautious' | 'balanced' | 'exploratory';
  sleepMode: boolean;
}

interface CognitiveTraceStep {
  index: number;
  tier: string;
  role: string;
  taskType: string;
  status: string;
  reasonCode?: string;
  provider?: string | null;
  model?: string | null;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number | null;
  costKnown?: boolean;
  durationMs?: number;
}

interface CognitiveTraceItem {
  id: string;
  traceId: string;
  taskId: string;
  mode: string;
  decision?: Record<string, unknown>;
  steps?: CognitiveTraceStep[];
  finalTier?: string | null;
  status: string;
  durationMs?: number | null;
  createdAt: string;
}

/* ================= 隐私与数据 ================= */

interface ExportItem {
  id: string;
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'expired';
  types?: string[];
  expiresAt?: string | null;
  createdAt?: string;
  requestedAt?: string;
  completedAt?: string | null;
  errorCode?: string | null;
}

interface DeletionItem {
  id: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
  scope?: { types?: string[]; all?: boolean };
  receipt?: Record<string, unknown> | null;
  createdAt?: string;
  requestedAt?: string;
  completedAt?: string | null;
}

export function Privacy() {
  const qc = useQueryClient();
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [delType, setDelType] = useState('memory');

  const exports = useQuery({
    queryKey: ['exports'],
    queryFn: () => api.get<{ items: ExportItem[] }>('/privacy/exports'),
  });
  const deletions = useQuery({
    queryKey: ['deletions'],
    queryFn: () => api.get<{ items: DeletionItem[] }>('/privacy/deletions'),
  });

  const createExport = async () => {
    setError(null);
    setBusy(true);
    try {
      const body: CreateExportRequest = { types: ['profile', 'memories', 'conversations'] };
      await api.post('/privacy/exports', body);
      qc.invalidateQueries({ queryKey: ['exports'] });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const requestDeletion = async () => {
    if (
      !confirm(
        `将请求删除「${delType}」数据。删除会立即解除检索能力并异步传播到向量/派生数据，确定继续？`,
      )
    )
      return;
    setError(null);
    setBusy(true);
    try {
      // FIX-20：若未显式传 all:true，后端要求 ids 非空；这里的下拉是“全部类型”语义。
      await api.post('/privacy/deletions', { types: [delType], all: true });
      qc.invalidateQueries({ queryKey: ['deletions'] });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const download = async (id: string, fileName?: string | null) => {
    const res = await fetch(`/api/privacy/exports/${id}/download`, {
      credentials: 'include',
      headers: getCsrfToken() ? { 'X-CSRF-Token': getCsrfToken() as string } : {},
    });
    if (!res.ok) {
      alert('下载失败：文件可能尚未生成或已过期');
      return;
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName || `export-${id}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div>
      <PageHeader title="隐私与数据" description="数据导出为 JSON；删除采用立即墓碑 + 异步传播，保证可审计。" />
      <ErrorText error={error} />

      <div className="grid gap-4 md:grid-cols-2">
        <Card className="space-y-3">
          <div className="text-base font-semibold text-slate-800">导出我的数据</div>
          <p className="text-sm text-slate-600">
            后台任务生成包含资料、记忆与对话的 JSON 文件，完成后可在此下载；导出文件到期会自动清理。
          </p>
          <Button onClick={createExport} loading={busy}>
            请求导出
          </Button>
          <div className="space-y-2">
            {exports.isLoading ? (
              <Spinner />
            ) : exports.data?.items?.length ? (
              exports.data.items.map((x) => (
                <div
                  key={x.id}
                  className="flex items-center justify-between rounded-lg border border-slate-100 px-3 py-2 text-sm"
                >
                  <div>
                    <StatusBadge status={x.status} />
                    <span className="ml-2 text-xs text-slate-600">
                      {formatDate(x.requestedAt ?? x.createdAt)}
                      {x.expiresAt ? ` · 到期 ${formatDate(x.expiresAt)}` : ''}
                    </span>
                  </div>
                  {x.status === 'succeeded' ? (
                    <Button variant="secondary" onClick={() => download(x.id)}>
                      下载
                    </Button>
                  ) : null}
                </div>
              ))
            ) : (
              <Empty text="暂无导出任务" />
            )}
          </div>
        </Card>

        <Card className="space-y-3 border-rose-100">
          <div className="text-base font-semibold text-rose-700">删除数据</div>
          <p className="text-sm text-slate-600">
            删除请求会立即对应用不可见，并生成传播任务清理向量与派生数据；完成后才会标记 completed。
          </p>
          <Field label="删除范围">
            <Select value={delType} onChange={(e) => setDelType(e.target.value)}>
              <option value="memory">全部记忆</option>
              <option value="conversation">全部对话</option>
              <option value="observation">全部观察记录</option>
              <option value="goal">全部目标</option>
              <option value="knowledge">全部知识项</option>
              <option value="external_source">全部外部来源（含知识重算）</option>
              <option value="all">上述全部数据</option>
            </Select>
          </Field>
          <Button variant="danger" onClick={requestDeletion} loading={busy}>
            请求删除
          </Button>
          <div className="space-y-2">
            {deletions.data?.items?.map((d) => (
              <div
                key={d.id}
                className="flex items-center justify-between rounded-lg border border-slate-100 px-3 py-2 text-sm"
              >
                <span className="text-slate-600">
                  {d.scope?.all ? '全部数据' : (d.scope?.types ?? []).join('、')}
                </span>
                <StatusBadge status={d.status} />
              </div>
            ))}
          </div>
        </Card>
      </div>
    </div>
  );
}

/* ================= 审计 ================= */

interface AuditItem {
  id: string;
  action: string;
  actorType?: string;
  actorId?: string | null;
  targetType?: string | null;
  targetId?: string | null;
  outcome?: string;
  reasonCode?: string | null;
  metadataRedacted?: Record<string, unknown>;
  createdAt?: string;
}

function DeveloperModeCard() {
  const [enabled, setEnabled] = useDeveloperMode();
  return (
    <Card className="mb-4" data-testid="developer-mode-card">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-base font-semibold text-slate-900">开发者模式</div>
          <p className="mt-1 max-w-2xl text-sm leading-6 text-slate-600">
            仅在当前浏览器显示插件 manifest、实例标识、原始配置 JSON、版本与诊断维护入口。开启不会提升或降低任何账号权限，也不会开启对外发送或平台写入。
          </p>
        </div>
        <label className="inline-flex min-h-[44px] shrink-0 cursor-pointer items-center gap-2 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-700">
          <input
            type="checkbox"
            role="switch"
            aria-label="开发者模式"
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
          />
          {enabled ? '已开启（高级维护可见）' : '未开启（普通界面）'}
        </label>
      </div>
    </Card>
  );
}

export function Audit() {
  const [action, setAction] = useState('');
  const list = useQuery({
    queryKey: ['audit', action],
    queryFn: () =>
      api.get<{ items: AuditItem[]; nextCursor?: string | null }>(
        `/audit?limit=100${action ? `&action=${encodeURIComponent(action)}` : ''}`,
      ),
  });

  return (
    <div>
      <PageHeader title="审计日志" description="记录认证、授权、等待确认、操作执行与删除等关键操作（仅所有者可见）。" />
      <DeveloperModeCard />
      <DeveloperCognitiveTracesCard />
      <div className="mb-4">
        <Input
          className="max-w-xs"
          placeholder="按动作类型过滤，如 memory.approved"
          value={action}
          onChange={(e) => setAction(e.target.value)}
        />
      </div>
      <Card className="overflow-x-auto p-0">
        {list.isLoading ? (
          <Spinner />
        ) : list.data?.items?.length ? (
          <table className="w-full text-sm">
            <thead className="border-b border-slate-100 text-left text-xs text-slate-600">
              <tr>
                <th className="px-4 py-3">时间</th>
                <th className="px-4 py-3">动作</th>
                <th className="px-4 py-3">操作者</th>
                <th className="px-4 py-3">详情</th>
              </tr>
            </thead>
            <tbody>
              {list.data.items.map((r) => (
                <tr key={r.id} className="border-b border-slate-50 align-top">
                  <td className="whitespace-nowrap px-4 py-3 text-xs text-slate-600">
                    {formatDate(r.createdAt)}
                  </td>
                  <td className="px-4 py-3">
                    <Badge>{r.action}</Badge>
                  </td>
                  <td className="px-4 py-3 text-xs text-slate-600">
                    {r.actorId ? String(r.actorId).slice(0, 8) : r.actorType ?? '系统'}
                  </td>
                  <td className="max-w-md px-4 py-3">
                    <pre className="whitespace-pre-wrap break-all text-xs text-slate-600">
                      {JSON.stringify(
                        {
                          target: r.targetType ? `${r.targetType}:${r.targetId ?? ''}` : undefined,
                          outcome: r.outcome,
                          reasonCode: r.reasonCode ?? undefined,
                          ...(r.metadataRedacted ?? {}),
                        },
                        null,
                        0,
                      )}
                    </pre>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <Empty text="暂无审计记录" />
        )}
      </Card>
    </div>
  );
}

/* ================= 运维与用量 ================= */

interface JobItem {
  id: string;
  jobType: string;
  status: string;
  attempts: number;
  maxAttempts?: number;
  lastErrorCode?: string | null;
  updatedAt?: string;
}

interface DeadLetterItem {
  id: string;
  consumerName?: string | null;
  jobType?: string | null;
  eventId?: string | null;
  errorCode?: string | null;
  errorDetail?: string | null;
  createdAt?: string;
  requeuedAt?: string | null;
}

function OpsHardeningPanel() {
  const [msg, setMsg] = useState<unknown>(null);
  const [runResult, setRunResult] = useState<Record<string, unknown> | null>(null);
  const [busy, setBusy] = useState(false);
  const health = useQuery({
    queryKey: ['ops-health'],
    queryFn: () => api.get<Record<string, unknown>>('/ops/health'),
    refetchInterval: 30_000,
  });
  const retention = useQuery({
    queryKey: ['ops-retention'],
    queryFn: () =>
      api.get<{
        rules: { id: string; label: string; days: number; defaultDays: number }[];
        runs: { id: string; totalDeleted?: number; total_deleted?: number; createdAt?: string; created_at?: string }[];
      }>('/ops/retention'),
  });
  const reconcile = useQuery({
    queryKey: ['ops-deletion-reconcile'],
    queryFn: () =>
      api.get<{
        residualCount: number;
        findings: { id: string; count: number; severity?: 'residual' | 'info' }[];
      }>('/ops/deletion-reconcile'),
  });

  const runRetention = async (dryRun: boolean) => {
    if (!dryRun && !window.confirm('确认执行真实到期删除？该操作不可逆，请先在隔离库演练并确认保留期规则。')) return;
    setBusy(true);
    setMsg(null);
    try {
      const res = await api.post<Record<string, unknown>>('/ops/retention/run', { dryRun });
      setRunResult(res);
    } catch (e) {
      setMsg(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-base font-semibold text-slate-800">健康摘要与保留期</div>
          <p className="mt-1 text-xs text-slate-600">DB 连通性、24h 失败任务/用量；保留期支持先 dry-run 演练再执行，执行会写回执与审计。</p>
        </div>
        {health.data && (
          <Badge tone={health.data.status === 'ok' ? 'green' : 'red'}>
            {String(health.data.status ?? 'unknown')} · {String(health.data.dbLatencyMs ?? 0)}ms
          </Badge>
        )}
      </div>
      <ErrorText error={msg} />
      {health.data && (
        <div className="grid gap-2 text-xs sm:grid-cols-3">
          <div className="rounded-lg bg-slate-50 p-2">待处理 Job：{String(health.data.pendingJobs ?? 0)}</div>
          <div className="rounded-lg bg-slate-50 p-2">24h 失败任务：{String(health.data.failedJobs24h ?? 0)}</div>
          <div className="rounded-lg bg-slate-50 p-2">
            24h 用量：{String((health.data.usage24h as { requests?: number } | undefined)?.requests ?? 0)} 次 / ¥
            {Number((health.data.usage24h as { cost?: number } | undefined)?.cost ?? 0).toFixed(4)}
          </div>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" loading={busy} onClick={() => void runRetention(true)}>
          保留期演练（dry-run）
        </Button>
        <Button variant="danger" loading={busy} onClick={() => void runRetention(false)}>
          执行到期清理
        </Button>
      </div>
      {retention.data?.rules?.length ? (
        <div className="flex flex-wrap gap-1.5 text-xs text-slate-600">
          {retention.data.rules.map((r) => (
            <span key={r.id} className="rounded bg-slate-100 px-2 py-0.5">
              {r.label} {r.days} 天
            </span>
          ))}
        </div>
      ) : null}
      {runResult && (
        <pre className="max-h-48 overflow-auto rounded-lg bg-slate-50 p-3 text-xs text-slate-700">
          {JSON.stringify(runResult, null, 2)}
        </pre>
      )}
      <div className="text-xs text-slate-600">
        删除对账残留：{reconcile.isLoading ? '检查中…' : String(reconcile.data?.residualCount ?? 0)}
        {reconcile.data?.findings?.filter((f) => f.count > 0).map((f) => (
          <span
            key={f.id}
            className={`ml-2 ${f.severity === 'info' ? 'text-slate-600' : 'text-rose-600'}`}
          >
            {f.id}={f.count}{f.severity === 'info' ? '（信息/设计保留）' : ''}
          </span>
        ))}
      </div>
    </Card>
  );
}

function CostCenterCard() {
  const qc = useQueryClient();
  const [error, setError] = useState<unknown>(null);
  const [scopeType, setScopeType] = useState('tenant');
  const [scopeId, setScopeId] = useState('');
  const [period, setPeriod] = useState('day');
  const [limitUsd, setLimitUsd] = useState('1');
  const [timezone, setTimezone] = useState('Asia/Shanghai');
  const [hardCap, setHardCap] = useState(true);
  const [saved, setSaved] = useState('');
  const usage = useQuery({
    queryKey: ['usage'],
    queryFn: () => api.get<Record<string, any>>('/usage?days=30'),
  });
  const budgets = useQuery({
    queryKey: ['usage-budgets'],
    queryFn: () => api.get<{ items: any[] }>('/usage/budgets'),
  });
  const data = usage.data ?? {};
  const total = data.total ?? {};
  const cards: Array<[string, string]> = [
    ['已用（估算/回传）', `$${Number(total.estimatedCost ?? 0).toFixed(4)}`],
    ['有效预留', `$${Number(total.reservedUsd ?? 0).toFixed(4)}`],
    ['待对账', `$${Number(total.pendingReconcileUsd ?? 0).toFixed(4)} / ${Number(total.pendingReconcileCalls ?? 0)} 次`],
    ['未知价格', `${Number(total.unknownCostCalls ?? 0)} 次`],
    ['调用次数', `${Number(total.calls ?? 0)} 次`],
    ['缓存命中调用', `${Number(total.cachedCalls ?? 0)} 次`],
    ['输入 Token', Number(total.inputTokens ?? 0).toLocaleString()],
    ['输出 Token', Number(total.outputTokens ?? 0).toLocaleString()],
  ];
  const saveBudget = async () => {
    setError(null);
    setSaved('');
    try {
      const body: Record<string, unknown> = {
        scopeType,
        scopeId: scopeId.trim() || (scopeType === 'tenant' ? undefined : ''),
        period,
        limitUsd: Number(limitUsd),
        currency: 'USD',
        timezone,
        hardCap,
        enabled: true,
      };
      if (scopeType === 'call') body.period = 'call';
      await api.put('/usage/budgets', body);
      setSaved('预算限额已保存');
      await qc.invalidateQueries({ queryKey: ['usage-budgets'] });
      await qc.invalidateQueries({ queryKey: ['usage'] });
    } catch (e) {
      setError(e);
    }
  };
  const removeBudget = async (id: string) => {
    setError(null);
    try {
      await api.del(`/usage/budgets/${id}`);
      await qc.invalidateQueries({ queryKey: ['usage-budgets'] });
    } catch (e) {
      setError(e);
    }
  };
  return (
    <Card>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-base font-semibold text-slate-800">费用中心 · 近 30 天</div>
          <div className="text-xs text-slate-600">已用、有效预留、待对账、未知价格与按伙伴/模型/插件明细；普通成员不可见。</div>
        </div>
        <Button onClick={() => qc.invalidateQueries({ queryKey: ['usage'] })}>刷新</Button>
      </div>
      <ErrorText error={error} />
      {usage.isLoading ? (
        <Spinner />
      ) : (
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {cards.map(([label, value]) => (
              <div key={label} className="rounded-xl border border-slate-100 bg-slate-50/60 p-3">
                <div className="text-xs text-slate-600">{label}</div>
                <div className="mt-1 text-xl font-semibold text-slate-800">{value}</div>
              </div>
            ))}
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="text-slate-600">
                <tr>
                  <th className="py-1 pr-3">模型 / 能力</th>
                  <th className="py-1 pr-3">调用</th>
                  <th className="py-1 pr-3">费用</th>
                  <th className="py-1 pr-3">未知价格</th>
                </tr>
              </thead>
              <tbody>
                {(data.byModel ?? []).map((m: any, i: number) => (
                  <tr key={`${m.model}-${i}`} className="border-t border-slate-50">
                    <td className="py-1 pr-3">{m.model} · {m.capabilityKey}</td>
                    <td className="py-1 pr-3">{m.calls}</td>
                    <td className="py-1 pr-3">${Number(m.cost ?? 0).toFixed(4)}</td>
                    <td className="py-1 pr-3">{m.unknownCostCalls}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            <div>
              <div className="mb-1 text-sm font-semibold text-slate-700">按伙伴</div>
              {(data.byAgent ?? []).map((a: any, i: number) => (
                <div key={i} className="flex justify-between border-b border-slate-50 py-1 text-xs">
                  <span>{a.agentId ?? '未归属'} · {a.calls} 次</span>
                  <span>${Number(a.cost ?? 0).toFixed(4)} · 未知 {a.unknownCostCalls}</span>
                </div>
              ))}
            </div>
            <div>
              <div className="mb-1 text-sm font-semibold text-slate-700">按插件实例</div>
              {(data.byPluginInstance ?? []).map((p: any, i: number) => (
                <div key={i} className="flex justify-between border-b border-slate-50 py-1 text-xs">
                  <span>{p.pluginInstanceId} · {p.calls} 次</span>
                  <span>${Number(p.cost ?? 0).toFixed(4)} · 未知 {p.unknownCostCalls}</span>
                </div>
              ))}
              {(data.byPluginInstance ?? []).length === 0 && <div className="text-xs text-slate-500">暂无插件调用</div>}
            </div>
          </div>
          <div>
            <div className="mb-1 text-sm font-semibold text-slate-700">每日明细</div>
            <div className="max-h-48 overflow-auto text-xs">
              {(data.daily ?? []).map((d: any) => (
                <div key={d.day} className="flex justify-between border-b border-slate-50 py-1">
                  <span>{d.day}</span>
                  <span>{d.calls} 次 · 输入 {d.inputTokens} · 输出 {d.outputTokens} · ${Number(d.estimatedCost ?? 0).toFixed(4)}</span>
                </div>
              ))}
            </div>
          </div>
          <div>
            <div className="mb-1 text-sm font-semibold text-slate-700">受阻/待配置事件</div>
            {(data.incidents ?? []).length === 0 ? (
              <div className="text-xs text-slate-500">暂无受阻或待配置价格事件</div>
            ) : (
              (data.incidents ?? []).map((inc: any) => (
                <div key={inc.id} className="border-b border-slate-50 py-1 text-xs">
                  <Badge>{inc.kind}</Badge> <span className="text-slate-600">{formatDate(inc.createdAt)}</span>
                  <span className="ml-2 text-slate-700">{JSON.stringify(inc.details)}</span>
                </div>
              ))
            )}
          </div>
        </div>
      )}
      <div className="mt-5 border-t border-slate-100 pt-4">
        <div className="mb-2 text-sm font-semibold text-slate-700">额度设置（所有调用共用 B1/B2 预算账本）</div>
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-6">
          <Select aria-label="作用域" value={scopeType} onChange={(e) => setScopeType(e.target.value)}>
            <option value="tenant">租户</option>
            <option value="agent">伙伴</option>
            <option value="user">用户</option>
            <option value="task_category">任务类别</option>
            <option value="goal">目标</option>
            <option value="plugin_instance">插件实例</option>
            <option value="media_session">媒体会话</option>
            <option value="call">单次调用</option>
          </Select>
          <Input aria-label="作用域 ID" placeholder="作用域 ID（租户可留空）" value={scopeId} onChange={(e) => setScopeId(e.target.value)} />
          <Select aria-label="周期" value={scopeType === 'call' ? 'call' : period} onChange={(e) => setPeriod(e.target.value)}>
            <option value="day">按日</option>
            <option value="month">按月</option>
            <option value="call">单次</option>
          </Select>
          <Input aria-label="美元限额" placeholder="限额 USD" value={limitUsd} onChange={(e) => setLimitUsd(e.target.value)} />
          <Input aria-label="时区" placeholder="时区" value={timezone} onChange={(e) => setTimezone(e.target.value)} />
          <div className="flex items-center gap-2">
            <label className="flex items-center gap-1 text-xs">
              <input type="checkbox" checked={hardCap} onChange={(e) => setHardCap(e.target.checked)} /> 硬上限
            </label>
            <Button onClick={saveBudget}>保存</Button>
          </div>
        </div>
        {saved && <div className="mt-1 text-xs text-emerald-700">{saved}</div>}
        <div className="mt-3 space-y-1">
          {(budgets.data?.items ?? []).map((b: any) => (
            <div key={b.id} className="flex items-center justify-between rounded border border-slate-100 px-2 py-1 text-xs">
              <span>{b.scopeType}:{b.scopeId} · {b.period} · ${Number(b.limitUsd).toFixed(2)} {b.currency} · {b.timezone} {b.hardCap ? '硬上限' : '软限额'}</span>
              <button className="text-rose-600" onClick={() => removeBudget(b.id)}>删除</button>
            </div>
          ))}
          {(budgets.data?.items ?? []).length === 0 && <div className="text-xs text-slate-500">尚未设置额度限额</div>}
        </div>
      </div>
    </Card>
  );
}

export function Ops() {
  const qc = useQueryClient();
  const [error, setError] = useState<unknown>(null);
  const stats = useQuery({ queryKey: ['ops-stats'], queryFn: () => api.get<Record<string, any>>('/ops/stats') });
  const jobs = useQuery({
    queryKey: ['ops-jobs'],
    queryFn: () => api.get<{ items: JobItem[]; nextCursor?: string | null }>('/ops/jobs?limit=50'),
  });
  const dead = useQuery({
    queryKey: ['dead-letters'],
    queryFn: () => api.get<{ items: DeadLetterItem[]; nextCursor?: string | null }>('/ops/dead-letters'),
  });
  const requeue = async (id: string) => {
    setError(null);
    try {
      await api.post(`/ops/dead-letters/${id}/requeue`);
    } catch (e) {
      setError(e);
    } finally {
      qc.invalidateQueries();
    }
  };

  const [jobNotice, setJobNotice] = useState<string | null>(null);
  const [jobError, setJobError] = useState<unknown>(null);
  const [jobBusy, setJobBusy] = useState<string | null>(null);
  const jobAction = async (id: string, action: 'pause' | 'resume' | 'cancel', label: string) => {
    setJobNotice(null);
    setJobError(null);
    setJobBusy(`${id}:${action}`);
    try {
      await api.post(`/ops/jobs/${id}/${action}`);
      setJobNotice(action === 'cancel' ? '已请求取消任务；运行中的任务会在安全检查点停止且不再触发后续动作。' : `任务已${label}`);
    } catch (e) {
      setJobError(e);
    } finally {
      setJobBusy(null);
      await qc.invalidateQueries({ queryKey: ['ops-jobs'] });
    }
  };

  const flatStats: [string, string][] = [];
  if (stats.data) {
    for (const [k, v] of Object.entries(stats.data)) {
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
        for (const [k2, v2] of Object.entries(v as Record<string, unknown>)) {
          flatStats.push([`${k}.${k2}`, String(v2)]);
        }
      } else {
        flatStats.push([k, String(v)]);
      }
    }
  }

  return (
    <div className="space-y-5">
      <PageHeader title="运行与用量" description="后台任务、死信队列与模型 Token 用量。" />
      <ErrorText error={error} />
      <OpsHardeningPanel />

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {stats.isLoading ? (
          <Spinner />
        ) : (
          flatStats.map(([k, v]) => (
            <Card key={k}>
              <div className="text-xs text-slate-600">{k}</div>
              <div className="mt-1 text-2xl font-semibold text-slate-800">{v}</div>
            </Card>
          ))
        )}
      </div>

      <CostCenterCard />
      <BudgetDefaultsCard />

      <Card className="overflow-x-auto p-0">
        <div className="px-5 pt-5 text-base font-semibold text-slate-800">任务队列</div>
        <p className="px-5 pt-1 text-xs text-slate-600">等待中的后台任务可暂停、恢复或取消；运行中的任务可请求取消，取消后的迟到结果不会触发消息或外部动作。主人实时对话与系统关键任务优先处理。</p>
        <div className="px-5 pt-2">
          <ErrorText error={jobError} />
          {jobNotice && <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-700">{jobNotice}</div>}
        </div>
        {jobs.data?.items?.length ? (
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-slate-600">
              <tr>
                <th className="px-5 py-2">类型</th>
                <th className="px-5 py-2">状态</th>
                <th className="px-5 py-2">尝试</th>
                <th className="px-5 py-2">错误码</th>
                <th className="px-5 py-2">时间</th>
                <th className="px-5 py-2">操作</th>
              </tr>
            </thead>
            <tbody>
              {jobs.data.items.map((j) => (
                <tr key={j.id} className="border-t border-slate-50">
                  <td className="px-5 py-2 font-mono text-xs">{j.jobType}</td>
                  <td className="px-5 py-2">
                    <StatusBadge status={j.status} />
                  </td>
                  <td className="px-5 py-2 text-xs">
                    {j.attempts}
                    {j.maxAttempts ? ` / ${j.maxAttempts}` : ''}
                  </td>
                  <td className="max-w-xs truncate px-5 py-2 text-xs text-rose-700">
                    {j.lastErrorCode ?? '—'}
                  </td>
                  <td className="whitespace-nowrap px-5 py-2 text-xs text-slate-600">
                    {formatDate(j.updatedAt)}
                  </td>
                  <td className="px-5 py-2">
                    <div className="flex flex-wrap gap-1.5">
                      {j.status === 'pending' && (
                        <Button variant="secondary" className="min-h-[36px] px-2.5 py-1.5 text-xs" loading={jobBusy === `${j.id}:pause`} onClick={() => void jobAction(j.id, 'pause', '暂停')}>
                          暂停
                        </Button>
                      )}
                      {j.status === 'paused' && (
                        <Button variant="secondary" className="min-h-[36px] px-2.5 py-1.5 text-xs" loading={jobBusy === `${j.id}:resume`} onClick={() => void jobAction(j.id, 'resume', '恢复')}>
                          恢复
                        </Button>
                      )}
                      {['pending', 'paused', 'running'].includes(j.status) && (
                        <Button variant="danger" className="min-h-[36px] px-2.5 py-1.5 text-xs" loading={jobBusy === `${j.id}:cancel`} onClick={() => void jobAction(j.id, 'cancel', '取消')}>
                          取消
                        </Button>
                      )}
                      {!['pending', 'paused', 'running'].includes(j.status) && <span className="text-xs text-slate-400">—</span>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <Empty text="暂无任务" />
        )}
      </Card>

      <Card className="overflow-x-auto p-0">
        <div className="px-5 pt-5 text-base font-semibold text-rose-700">死信队列</div>
        {dead.data?.items?.length ? (
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-slate-600">
              <tr>
                <th className="px-5 py-2">消费者 / 类型</th>
                <th className="px-5 py-2">失败原因</th>
                <th className="px-5 py-2">时间</th>
                <th className="px-5 py-2"></th>
              </tr>
            </thead>
            <tbody>
              {dead.data.items.map((d) => (
                <tr key={d.id} className="border-t border-slate-50">
                  <td className="px-5 py-2 font-mono text-xs">
                    {d.consumerName ?? d.jobType ?? 'outbox'}
                  </td>
                  <td className="max-w-md truncate px-5 py-2 text-xs text-rose-700">
                    {[d.errorCode, d.errorDetail].filter(Boolean).join('：') || '—'}
                  </td>
                  <td className="whitespace-nowrap px-5 py-2 text-xs text-slate-600">
                    {formatDate(d.createdAt)}
                  </td>
                  <td className="px-5 py-2">
                    {d.requeuedAt ? (
                      <Badge>已重新入队</Badge>
                    ) : (
                      <Button variant="secondary" onClick={() => requeue(d.id)}>
                        重新入队
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <Empty text="没有死信" />
        )}
      </Card>
    </div>
  );
}

/* ================= M6：主动行为 / 默认预算设置 ================= */

export function ProactiveSettingsCard() {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['settings-proactive'],
    queryFn: () => api.get<ProactiveSettings>('/settings/proactive'),
  });
  const [form, setForm] = useState<ProactiveSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (q.data) setForm(q.data);
  }, [q.data]);

  if (q.isLoading || !form) {
    return (
      <Card>
        <Spinner text="加载主动行为设置…" />
      </Card>
    );
  }

  const save = async () => {
    setBusy(true);
    setMsg(null);
    setSaved(false);
    try {
      const next = await api.put<ProactiveSettings>('/settings/proactive', form);
      setForm(next);
      setSaved(true);
      qc.invalidateQueries({ queryKey: ['settings-proactive'] });
    } catch (e) {
      setMsg(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="space-y-3">
      <div>
        <div className="text-base font-semibold text-slate-800">主动行为设置</div>
        <p className="mt-1 text-xs text-slate-600">
          默认关闭。开启后调度器会按关系状态与频控生成主动消息（静默时段内不发送；关系暂停/结束时自动跳过）。
        </p>
      </div>
      <ErrorText error={msg} />
      {saved && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-700">
          已保存主动行为设置
        </div>
      )}
      <div className="grid gap-3 md:grid-cols-2">
        <Field label="启用主动消息">
          <label className="flex h-[38px] items-center gap-2 text-sm text-slate-600">
            <input
              type="checkbox"
              checked={form.enabled}
              onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
            />
            {form.enabled ? '已开启' : '已关闭（默认）'}
          </label>
        </Field>
        <Field label="时区（IANA）" hint="例如 Asia/Shanghai">
          <Input
            value={form.quietHours.timezone}
            onChange={(e) =>
              setForm({ ...form, quietHours: { ...form.quietHours, timezone: e.target.value } })
            }
          />
        </Field>
        <Field label="静默开始">
          <Input
            type="time"
            value={form.quietHours.start}
            onChange={(e) =>
              setForm({ ...form, quietHours: { ...form.quietHours, start: e.target.value } })
            }
          />
        </Field>
        <Field label="静默结束">
          <Input
            type="time"
            value={form.quietHours.end}
            onChange={(e) =>
              setForm({ ...form, quietHours: { ...form.quietHours, end: e.target.value } })
            }
          />
        </Field>
        <Field label="每日上限">
          <Input
            type="number"
            min={0}
            max={100}
            value={form.dailyLimit}
            onChange={(e) => setForm({ ...form, dailyLimit: Number(e.target.value) })}
          />
        </Field>
        <Field label="最小间隔（分钟）">
          <Input
            type="number"
            min={0}
            value={form.minIntervalMinutes}
            onChange={(e) => setForm({ ...form, minIntervalMinutes: Number(e.target.value) })}
          />
        </Field>
      </div>
      <Button onClick={save} loading={busy}>
        保存主动行为设置
      </Button>
    </Card>
  );
}

export function BudgetDefaultsCard() {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['settings-budget-defaults'],
    queryFn: () => api.get<BudgetDefaults>('/settings/budget-defaults'),
  });
  const [form, setForm] = useState<BudgetDefaults | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (q.data) setForm(q.data);
  }, [q.data]);

  if (q.isError) {
    return (
      <Card>
        <ErrorText error={q.error} />
      </Card>
    );
  }
  if (q.isLoading || !form) {
    return (
      <Card>
        <Spinner text="加载默认预算…" />
      </Card>
    );
  }

  const save = async () => {
    setBusy(true);
    setMsg(null);
    setSaved(false);
    try {
      const next = await api.put<BudgetDefaults>('/settings/budget-defaults', form);
      setForm(next);
      setSaved(true);
      qc.invalidateQueries({ queryKey: ['settings-budget-defaults'] });
      qc.invalidateQueries({ queryKey: ['goals'] });
    } catch (e) {
      setMsg(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="space-y-3">
      <div>
        <div className="text-base font-semibold text-slate-800">目标默认预算</div>
        <p className="mt-1 text-xs text-slate-600">
          目标未指定 resourceBudget 的字段会套用这里的默认上限；超限自动将目标置为 blocked（需人工恢复）。
        </p>
      </div>
      <ErrorText error={msg} />
      {saved && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-700">
          已保存默认预算
        </div>
      )}
      <div className="grid gap-3 md:grid-cols-4">
        <Field label="最大模型调用">
          <Input
            type="number"
            min={0}
            value={form.maxModelCalls}
            onChange={(e) => setForm({ ...form, maxModelCalls: Number(e.target.value) })}
          />
        </Field>
        <Field label="最大 Token">
          <Input
            type="number"
            min={0}
            value={form.maxTokens}
            onChange={(e) => setForm({ ...form, maxTokens: Number(e.target.value) })}
          />
        </Field>
        <Field label="最大成本">
          <Input
            type="number"
            min={0}
            step="0.01"
            value={form.maxCost}
            onChange={(e) => setForm({ ...form, maxCost: Number(e.target.value) })}
          />
        </Field>
        <Field label="最大时长（秒）">
          <Input
            type="number"
            min={0}
            value={form.maxDurationSeconds}
            onChange={(e) => setForm({ ...form, maxDurationSeconds: Number(e.target.value) })}
          />
        </Field>
      </div>
      <Button onClick={save} loading={busy}>
        保存默认预算
      </Button>
    </Card>
  );
}

/* ================= 模型设置 ================= */

export function CognitivePolicyCard() {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['settings-cognitive-policy'],
    queryFn: () => api.get<CognitivePolicy>('/settings/cognitive-policy'),
  });
  const [form, setForm] = useState<CognitivePolicy | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => { if (q.data) setForm(q.data); }, [q.data]);
  if (q.isLoading || !form) return <Card><Spinner text="加载认知策略…" /></Card>;
  const save = async () => {
    setBusy(true); setMsg(null); setSaved(false);
    try {
      const next = await api.put<CognitivePolicy>('/settings/cognitive-policy', {
        allowL3: form.allowL3,
        allowL1Consultation: form.allowL1Consultation,
        maxModelCallsPerTurn: Number(form.maxModelCallsPerTurn),
        maxDurationMs: Number(form.maxDurationMs),
        maxOutputTokens: Number(form.maxOutputTokens),
        l1ContextBudget: Number(form.l1ContextBudget),
        maxCognitiveDepth: Number(form.maxCognitiveDepth),
      });
      setForm(next);
      setSaved(true);
      await qc.invalidateQueries({ queryKey: ['settings-cognitive-policy'] });
    } catch (e) { setMsg(e); } finally { setBusy(false); }
  };
  return (
    <Card className="space-y-3">
      <div>
        <div className="text-base font-semibold text-slate-800">认知策略与资源预算</div>
        <p className="mt-1 text-xs leading-5 text-slate-600">日常陪伴始终由主体模型承担，不会因消息简短而交给轻量模型。这里只控制深度协作与专业能力的额外模型调用、时长和输出上限；未单独配置路由时沿用通用模型。</p>
      </div>
      <ErrorText error={msg} />
      {saved && <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-700">已保存认知策略与资源预算</div>}
      <div className="grid gap-3 md:grid-cols-2">
        <Field label="允许深度认知协作（L3）" hint="关闭后复杂问题直接由主体模型处理，不调用深度协作者">
          <label className="flex min-h-[44px] items-center gap-2 text-sm text-slate-600">
            <input type="checkbox" checked={form.allowL3} onChange={(e) => setForm({ ...form, allowL3: e.target.checked })} />
            {form.allowL3 ? '已开启' : '已关闭（降级为主体处理）'}
          </label>
        </Field>
        <Field label="允许主体按需调用专业能力（L1）" hint="用于摘要、整理、提取等明确专业子任务">
          <label className="flex min-h-[44px] items-center gap-2 text-sm text-slate-600">
            <input type="checkbox" checked={form.allowL1Consultation} onChange={(e) => setForm({ ...form, allowL1Consultation: e.target.checked })} />
            {form.allowL1Consultation ? '已开启' : '已关闭'}
          </label>
        </Field>
        <Field label="每轮最多模型调用次数" hint="1–4 次；包含主体模型与内部协作调用">
          <Input type="number" min={1} max={4} value={form.maxModelCallsPerTurn} onChange={(e) => setForm({ ...form, maxModelCallsPerTurn: Number(e.target.value) })} />
        </Field>
        <Field label="单轮最长处理时间（毫秒）" hint="1000–120000；超时停止等待并保留取消语义">
          <Input type="number" min={1000} max={120000} step={500} value={form.maxDurationMs} onChange={(e) => setForm({ ...form, maxDurationMs: Number(e.target.value) })} />
        </Field>
        <Field label="单次输出上限（Token）" hint="128–4096；同时作用于预算估算与实际请求">
          <Input type="number" min={128} max={4096} value={form.maxOutputTokens} onChange={(e) => setForm({ ...form, maxOutputTokens: Number(e.target.value) })} />
        </Field>
        <Field label="L1 专业任务上下文预算（Token）" hint="256–2048；只包含当前任务和少量近期消息，不加载人格与私人记忆">
          <Input type="number" min={256} max={2048} value={form.l1ContextBudget} onChange={(e) => setForm({ ...form, l1ContextBudget: Number(e.target.value) })} />
        </Field>
        <Field label="最大认知协作深度" hint="1–2 层；限制内部协作链长度，防止模型循环调用">
          <Select value={String(form.maxCognitiveDepth)} onChange={(e) => setForm({ ...form, maxCognitiveDepth: Number(e.target.value) })}>
            <option value="1">1 层（推荐：主体 + 单次内部协作）</option>
            <option value="2">2 层（允许更深的协作链）</option>
          </Select>
        </Field>
      </div>
      <Button onClick={() => void save()} loading={busy}>保存认知策略</Button>
    </Card>
  );
}

export function AutonomyPolicyCard() {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['settings-autonomy-policy'],
    queryFn: () => api.get<AutonomyPolicy>('/settings/autonomy-policy'),
  });
  const [form, setForm] = useState<AutonomyPolicy | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => { if (q.data) setForm(q.data); }, [q.data]);
  if (q.isLoading || !form) return <Card><Spinner text="加载自主活动偏好…" /></Card>;
  const save = async () => {
    setBusy(true); setMsg(null); setSaved(false);
    try {
      const next = await api.put<AutonomyPolicy>('/settings/autonomy-policy', form);
      setForm(next);
      setSaved(true);
      await qc.invalidateQueries({ queryKey: ['settings-autonomy-policy'] });
    } catch (e) { setMsg(e); } finally { setBusy(false); }
  };
  return (
    <Card className="space-y-3">
      <div>
        <div className="text-base font-semibold text-slate-800">自主活动、主动联系与休眠</div>
        <p className="mt-1 text-xs leading-5 text-slate-600">控制她是否可以自主探索、根据真实经历主动分享，以及是否进入休眠。休眠时后台认知与主动行为暂缓，主人实时对话仍优先处理；关闭自主探索后不会以自动化名义调用模型。</p>
      </div>
      <ErrorText error={msg} />
      {saved && <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-700">已保存自主活动与主动联系偏好</div>}
      <div className="grid gap-3 md:grid-cols-2">
        <Field label="允许自主探索与活动">
          <label className="flex min-h-[44px] items-center gap-2 text-sm text-slate-600">
            <input type="checkbox" checked={form.autonomousActivityEnabled} onChange={(e) => setForm({ ...form, autonomousActivityEnabled: e.target.checked })} />
            {form.autonomousActivityEnabled ? '已开启' : '已关闭（不发起自主活动）'}
          </label>
        </Field>
        <Field label="允许基于真实经历主动分享" hint="仍受关系状态、联系控制与主动消息频控约束">
          <label className="flex min-h-[44px] items-center gap-2 text-sm text-slate-600">
            <input type="checkbox" checked={form.allowProactiveShare} onChange={(e) => setForm({ ...form, allowProactiveShare: e.target.checked })} />
            {form.allowProactiveShare ? '已开启' : '已关闭'}
          </label>
        </Field>
        <Field label="探索偏好" hint="影响重复路径检测后是否更容易换题，不会随机伪造行为">
          <Select value={form.explorationPreference} onChange={(e) => setForm({ ...form, explorationPreference: e.target.value as AutonomyPolicy['explorationPreference'] })}>
            <option value="cautious">更专注熟悉主题</option>
            <option value="balanced">均衡（推荐）</option>
            <option value="exploratory">更愿意探索替代主题</option>
          </Select>
        </Field>
        <Field label="休眠模式" hint="暂停后台认知/主动行为，保留主人实时对话与关键维护">
          <label className="flex min-h-[44px] items-center gap-2 text-sm text-slate-600">
            <input type="checkbox" checked={form.sleepMode} onChange={(e) => setForm({ ...form, sleepMode: e.target.checked })} />
            {form.sleepMode ? '休眠中（后台延后）' : '正常运行'}
          </label>
        </Field>
      </div>
      <Button onClick={() => void save()} loading={busy}>保存自主偏好</Button>
    </Card>
  );
}

function DeveloperCognitiveTracesCard() {
  const [enabled] = useDeveloperMode();
  const traces = useQuery({
    queryKey: ['dev-cognitive-traces'],
    queryFn: () => api.get<{ traces: CognitiveTraceItem[] }>('/dev/cognitive-traces?limit=20'),
    enabled,
  });
  if (!enabled) return null;
  const items = traces.data?.traces ?? [];
  return (
    <Card className="mb-4 space-y-3" data-testid="developer-cognitive-traces">
      <div>
        <div className="text-base font-semibold text-slate-900">认知调用链（开发者模式）</div>
        <p className="mt-1 text-xs leading-5 text-slate-600">只展示调用等级、用途、模型、状态、Token 与耗时等脱敏结构，不包含提示词、消息正文或隐私引用。</p>
      </div>
      {traces.isLoading ? <Spinner text="加载认知调用链…" /> : traces.isError ? <ErrorText error={traces.error} /> : items.length === 0 ? (
        <Empty text="暂无认知调用记录" />
      ) : (
        <div className="space-y-2">
          {items.map((t) => (
            <details key={t.id} className="rounded-lg border border-slate-200 px-3 py-2">
              <summary className="cursor-pointer text-sm text-slate-700">
                <span className="font-medium">{t.finalTier ?? '—'} · {t.mode}</span>
                <span className="ml-2 text-xs text-slate-500">{t.status} · {t.durationMs ?? 0}ms · {formatDate(t.createdAt)}</span>
              </summary>
              <div className="mt-2 space-y-1 text-xs text-slate-600">
                <div className="flex flex-wrap gap-1.5">
                  <Badge>{t.decision?.tier ? String(t.decision.tier) : '—'}</Badge>
                  {t.decision?.taskPurpose ? <Badge>{String(t.decision.taskPurpose)}</Badge> : null}
                  {t.decision?.reasonCode ? <Badge>{String(t.decision.reasonCode)}</Badge> : null}
                  <span className="font-mono text-[11px] text-slate-400">{t.traceId.slice(0, 8)}</span>
                </div>
                {(t.steps ?? []).length === 0 ? <div className="text-slate-500">无模型调用（本地规则处理）</div> : (t.steps ?? []).map((s) => (
                  <div key={`${t.id}-${s.index}`} className="flex flex-wrap gap-x-3 gap-y-1 rounded bg-slate-50 px-2 py-1.5">
                    <span className="font-medium">{s.tier} · {s.role} · {s.taskType}</span>
                    <span>{s.status}</span>
                    {s.model ? <span>模型：{s.model}</span> : null}
                    {s.inputTokens !== undefined ? <span>{s.inputTokens}+{s.outputTokens ?? 0} Token</span> : null}
                    {s.costKnown ? <span>${Number(s.costUsd ?? 0).toFixed(4)}</span> : null}
                    {!s.costKnown && s.status === 'succeeded' ? <span>费用未知</span> : null}
                    {s.reasonCode ? <span>原因：{s.reasonCode}</span> : null}
                    {s.durationMs !== undefined ? <span>{s.durationMs}ms</span> : null}
                  </div>
                ))}
              </div>
            </details>
          ))}
        </div>
      )}
    </Card>
  );
}

export function Settings() {
  const { me } = useAuth();
  const qc = useQueryClient();
  const [providerId, setProviderId] = useState('openai_compatible');
  const [displayName, setDisplayName] = useState('OpenAI 兼容服务');
  const [baseUrl, setBaseUrl] = useState('');
  const [chatModel, setChatModel] = useState('');
  const [embeddingModel, setEmbeddingModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  // 切换 Provider 时清空已输入的 API Key，避免把 A Provider 的密钥误提交到 B Provider。
  useEffect(() => {
    setApiKey('');
  }, [providerId]);
  const [enabled, setEnabled] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  const [pw, setPw] = useState({ current: '', next: '', confirm: '' });
  const [pwMsg, setPwMsg] = useState<unknown>(null);
  const [pwBusy, setPwBusy] = useState(false);
  const [tab, setTab] = useState<'models' | 'behavior' | 'plugins' | 'account'>('models');

  const providers = useQuery({
    queryKey: ['providers'],
    queryFn: () => api.get<{ items: ProviderDTO[] }>('/settings/providers'),
  });
  const activeProvider = useQuery({
    queryKey: ['active-provider'],
    queryFn: () => api.get<{ activeProviderId: string | null }>('/settings/active-provider'),
  });
  const activeId = activeProvider.data?.activeProviderId ?? null;

  // B3：打开页面/切换 Provider 时按已保存配置回填表单；首次加载优先定位到当前生效的 Provider。
  const initializedRef = useRef(false);
  useEffect(() => {
    const items = providers.data?.items;
    if (!items) return;
    if (!initializedRef.current) {
      if (!activeProvider.data && !activeProvider.isError) return; // 等待 active-provider 返回
      initializedRef.current = true;
      const active = items.find((p) => p.providerId === activeId);
      if (active && active.providerId !== providerId) {
        setProviderId(active.providerId);
        return; // providerId 变化后会再次进入本 effect 完成回填
      }
    }
    const p = items.find((x) => x.providerId === providerId);
    if (p) {
      setDisplayName(p.displayName);
      setBaseUrl(p.baseUrl ?? '');
      setChatModel(p.chatModel ?? '');
      setEmbeddingModel(p.embeddingModel ?? '');
      setEnabled(p.enabled);
    } else if (providerId === 'fake') {
      setDisplayName('Fake 离线模型');
      setBaseUrl('');
      setChatModel('');
      setEmbeddingModel('');
      setEnabled(true);
    } else {
      setDisplayName('OpenAI 兼容服务');
      setBaseUrl('');
      setChatModel('');
      setEmbeddingModel('');
      setEnabled(true);
    }
  }, [providers.data, activeProvider.data, activeProvider.isError, activeId, providerId]);

  const isEditingExisting = !!providers.data?.items?.some((p) => p.providerId === providerId);

  const save = async () => {
    setError(null);
    setSaved(false);
    setBusy(true);
    try {
      const body: UpsertProviderRequest = {
        displayName,
        kind: providerId === 'fake' ? 'fake' : 'openai_compatible',
        baseUrl: providerId === 'fake' ? '' : baseUrl,
        chatModel: chatModel || undefined,
        embeddingModel: embeddingModel || undefined,
        apiKey: apiKey || undefined,
        enabled,
        config: {},
      };
      await api.put(`/settings/providers/${providerId}`, body);
      await api.put('/settings/active-provider', { providerId });
      setSaved(true);
      setApiKey('');
      qc.invalidateQueries({ queryKey: ['providers'] });
      qc.invalidateQueries({ queryKey: ['active-provider'] });
    } catch (e) {
      // Provider 保存与设为当前是两步：后者可能因缺少 cloud.llm 授权失败，仍需刷新列表。
      qc.invalidateQueries({ queryKey: ['providers'] });
      qc.invalidateQueries({ queryKey: ['active-provider'] });
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const changePassword = async () => {
    setPwMsg(null);
    if (pw.next.length < 10) {
      setPwMsg(new Error('新密码至少 10 位'));
      return;
    }
    if (pw.next !== pw.confirm) {
      setPwMsg(new Error('两次输入的新密码不一致'));
      return;
    }
    setPwBusy(true);
    try {
      const body: ChangePasswordRequest = {
        currentPassword: pw.current,
        newPassword: pw.next,
      };
      await api.post('/auth/password', body);
      setPw({ current: '', next: '', confirm: '' });
      setPwMsg('密码已更新');
    } catch (e) {
      setPwMsg(e);
    } finally {
      setPwBusy(false);
    }
  };

  return (
    <div className="space-y-5">
      <PageHeader
        title="模型与能力设置"
        description="通过连接中心与能力路由管理模型服务、密钥（AES-256-GCM + AAD 加密，仅显示掩码）与数据策略。"
      />

      <div className="flex flex-wrap gap-2 border-b border-slate-200 pb-2">
        {(
          [
            ['models', '模型与能力'],
            ['behavior', '伙伴行为'],
            ['plugins', '插件与通道'],
            ['account', '账户与兼容配置'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setTab(key)}
            className={`rounded-lg px-3 py-1.5 text-sm transition ${
              tab === key
                ? 'bg-slate-900 text-white'
                : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === 'models' && <ModelCapabilitiesPanel />}

      {tab === 'behavior' && (
        <>
          <CognitivePolicyCard />
          <AutonomyPolicyCard />
          <ProactiveSettingsCard />
          <BudgetDefaultsCard />
        </>
      )}

      {tab === 'plugins' && (
        <Card className="space-y-2">
          <div className="text-base font-semibold text-slate-800">插件与通道</div>
          <p className="text-sm text-slate-600">
            插件宿主、沙箱、声明式工具接入与第三方 IM 通道将在后续阶段提供。当前版本已固化插件清单/输入信封/观察候选/输出调用契约，并预留连接类型与路由。
          </p>
        </Card>
      )}

      {tab === 'account' && (
        <>
      <Card className="space-y-4">
        <ErrorText error={error} />
        {saved && (
          <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-700">
            已保存 Provider（设为当前需要对应的 cloud.llm 授权）
          </div>
        )}

        <div className="text-sm font-medium text-slate-700">
            Provider 配置
            <span className="ml-2 text-xs font-normal text-slate-600">
              {isEditingExisting ? '编辑已有 Provider（表单已回填已保存配置）' : '新增 Provider（保存后创建）'}
            </span>
          </div>
          <div className="grid gap-3 md:grid-cols-2">
          <Field label="Provider 标识">
            <Select
              value={providerId}
              onChange={(e) => {
                setApiKey('');
                setProviderId(e.target.value);
              }}
            >
              <option value="openai_compatible">openai_compatible</option>
              <option value="fake">fake（离线测试，无需密钥）</option>
            </Select>
          </Field>
          <Field label="显示名称">
            <Input value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
          </Field>
          <Field label="API Base URL" hint="仅允许 https 公网地址，例如 https://api.openai.com/v1">
            <Input
              value={baseUrl}
              disabled={providerId === 'fake'}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="https://…"
            />
          </Field>
          <Field label="对话模型名">
            <Input
              value={chatModel}
              disabled={providerId === 'fake'}
              onChange={(e) => setChatModel(e.target.value)}
              placeholder="gpt-4o-mini 等"
            />
          </Field>
          <Field label="嵌入模型名（可选）" hint="用于记忆向量检索，需支持 /embeddings">
            <Input
              value={embeddingModel}
              disabled={providerId === 'fake'}
              onChange={(e) => setEmbeddingModel(e.target.value)}
              placeholder="text-embedding-3-small 等"
            />
          </Field>
          <Field label="API Key" hint="留空表示不修改已保存的密钥；修改 Base URL 时必须重新填写">
            <Input
              type="password"
              value={apiKey}
              disabled={providerId === 'fake'}
              onChange={(e) => setApiKey(e.target.value)}
              autoComplete="new-password"
            />
          </Field>
          <Field label="启用">
            <label className="flex h-[38px] items-center gap-2 text-sm text-slate-600">
              <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
              启用该 Provider
            </label>
          </Field>
        </div>
        <Button onClick={save} loading={busy}>
          保存并设为当前
        </Button>

        <div className="space-y-2 border-t border-slate-100 pt-4">
          <div className="text-sm font-medium text-slate-700">已配置</div>
          {providers.data?.items?.length ? (
            providers.data.items.map((p) => (
              <div
                key={p.id}
                className="flex items-center justify-between rounded-lg border border-slate-100 px-3 py-2 text-sm"
              >
                <span>
                  {p.displayName}
                  <span className="ml-2 font-mono text-xs text-slate-600">{p.providerId}</span>
                </span>
                <span className="flex items-center gap-2">
                  {p.keyHint && <Badge>{p.keyHint}</Badge>}
                  {!p.hasApiKey && p.kind !== 'fake' && <Badge tone="amber">未绑定密钥</Badge>}
                  {activeId === p.providerId ? <Badge tone="green">当前</Badge> : null}
                </span>
              </div>
            ))
          ) : (
            <span className="text-xs text-slate-600">尚未配置</span>
          )}
        </div>
      </Card>

      <Card className="max-w-md space-y-3">
        <div className="text-base font-semibold text-slate-800">修改密码</div>
        {typeof pwMsg === 'string' ? (
          <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-700">
            {pwMsg}
          </div>
        ) : (
          <ErrorText error={pwMsg} />
        )}
        <Field label="当前密码">
          <Input
            type="password"
            value={pw.current}
            onChange={(e) => setPw((s) => ({ ...s, current: e.target.value }))}
            autoComplete="current-password"
          />
        </Field>
        <Field label="新密码（至少 10 位）">
          <Input
            type="password"
            value={pw.next}
            onChange={(e) => setPw((s) => ({ ...s, next: e.target.value }))}
            autoComplete="new-password"
          />
        </Field>
        <Field label="确认新密码">
          <Input
            type="password"
            value={pw.confirm}
            onChange={(e) => setPw((s) => ({ ...s, confirm: e.target.value }))}
            autoComplete="new-password"
          />
        </Field>
        <Button variant="secondary" onClick={changePassword} loading={pwBusy}>
          更新密码
        </Button>
        <div className="text-xs text-slate-600">当前登录用户：{me?.user.username}</div>
      </Card>
        </>
      )}
    </div>
  );
}
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ActionRequestDTO } from '@pilgrim/contracts';
import { api } from '../api/client';
import { ActionCard, type ActionOp } from './Governance';
import { usePendingCenter, draftNeedsAttention, type PendingRecord } from '../hooks/usePendingCenter';
import {
  PageHeader,
  Card,
  Button,
  Select,
  Badge,
  StatusBadge,
  Empty,
  Spinner,
  ErrorText,
  Modal,
  Textarea,
  SectionHeader,
  InfoBanner,
  formatDate,
} from '../components/ui';

const TARGET_LABELS: Record<string, string> = {
  identity: '身份',
  memory: '记忆',
  goal_strategy: '目标策略',
  interest: '兴趣',
  relationship: '关系',
  world_state: '世界状态',
  preference: '偏好',
};
const DRAFT_ACTION_LABELS: Record<string, string> = {
  publish: '发布内容',
  comment: '评论',
  reply: '回复',
  dm: '私信',
  post: '发帖',
};
const RISK_LABELS: Record<string, string> = {
  high: '高风险',
  medium: '中风险',
  low: '低风险',
};

type SourceKey = 'proposal' | 'action' | 'draft' | 'journal';
interface UnifiedItem {
  key: string;
  source: SourceKey;
  createdAt: string;
  risk: 'high' | 'medium' | 'low';
  state: string;
  raw: PendingRecord;
}

function normalizeRisk(value: unknown): 'high' | 'medium' | 'low' {
  const s = String(value ?? '').toLowerCase();
  if (s.includes('high') || s.includes('高')) return 'high';
  if (s.includes('low') || s.includes('低')) return 'low';
  return 'medium';
}

function proposalRisk(p: PendingRecord): 'high' | 'medium' | 'low' {
  if (p.riskLevel) return normalizeRisk(p.riskLevel);
  if (['identity', 'relationship', 'goal_strategy'].includes(String(p.targetType))) return 'high';
  if (String(p.targetType) === 'memory' || String(p.targetType) === 'preference') return 'medium';
  return 'low';
}

function draftRisk(d: PendingRecord): 'high' | 'medium' | 'low' {
  const rs = (d.risk_summary ?? d.riskSummary ?? {}) as Record<string, unknown>;
  if (rs.riskLevel ?? rs.level ?? rs.risk) return normalizeRisk(rs.riskLevel ?? rs.level ?? rs.risk);
  const action = String(d.action ?? '');
  if (['publish', 'post', 'comment', 'reply', 'dm'].includes(action)) return 'high';
  return 'medium';
}

function timeValue(item: { createdAt?: string; updatedAt?: string; updated_at?: string; created_at?: string }): number {
  const raw = item.createdAt ?? item.updated_at ?? item.updatedAt ?? item.created_at ?? '';
  const t = new Date(String(raw)).getTime();
  return Number.isFinite(t) ? t : 0;
}

export default function Proposals() {
  const qc = useQueryClient();
  const center = usePendingCenter();
  const [sourceFilter, setSourceFilter] = useState<'all' | SourceKey>('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [riskFilter, setRiskFilter] = useState('all');
  const [timeFilter, setTimeFilter] = useState('all');
  const [targetType, setTargetType] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState<Record<string, string>>({});
  const [rejectOpen, setRejectOpen] = useState<string | null>(null);
  const [draftEdit, setDraftEdit] = useState<{ id: string; content: string; version: number; canSubmit: boolean } | null>(null);
  const [genBusy, setGenBusy] = useState(false);
  const [genMsg, setGenMsg] = useState<string | null>(null);
  const [draftApprovingId, setDraftApprovingId] = useState<string | null>(null);
  const [draftApprovalNote, setDraftApprovalNote] = useState<string | null>(null);
  const [journalBusyId, setJournalBusyId] = useState<string | null>(null);
  const [journalRejectId, setJournalRejectId] = useState<string | null>(null);
  const [journalRejectReason, setJournalRejectReason] = useState('');

  const diaryJournals = useQuery({
    queryKey: ['diary-journals', 'pending-center-preview'],
    queryFn: () => api.get<{ items: PendingRecord[] }>('/life/diary?limit=60&view=all'),
    retry: false,
  });

  const historyStatus = ['approved', 'applied', 'rejected'].includes(statusFilter) ? statusFilter : '';

  const history = useQuery({
    queryKey: ['proposals', 'history', historyStatus, targetType],
    enabled: !!historyStatus,
    queryFn: () => {
      const p = new URLSearchParams();
      if (historyStatus) p.set('state', historyStatus);
      if (targetType) p.set('targetType', targetType);
      return api.get<{ items: PendingRecord[] }>(`/proposals?${p.toString()}`);
    },
  });

  const invalidateAll = () => {
    qc.invalidateQueries({ queryKey: ['pending-center'] });
    qc.invalidateQueries({ queryKey: ['proposals'] });
    qc.invalidateQueries({ queryKey: ['actions'] });
  };

  const act = async (id: string, action: 'approve' | 'reject', body?: unknown) => {
    setError(null);
    setNotice(null);
    setBusyId(id);
    try {
      await api.post(`/proposals/${id}/${action}`, body ?? {});
      setNotice(action === 'approve' ? '提案已批准并应用。' : '提案已拒绝。');
      invalidateAll();
      qc.invalidateQueries();
    } catch (err) {
      setError(err);
    } finally {
      setBusyId(null);
      setRejectOpen(null);
    }
  };

  const actAction = async (a: ActionRequestDTO, kind: ActionOp) => {
    setError(null);
    setNotice(null);
    setBusyId(`${a.id}-${kind}`);
    try {
      if (kind === 'confirm') {
        await api.post(`/actions/${a.id}/confirm`, {
          argsHash: a.argsHash,
          expectedVersion: a.version,
        });
        setNotice('操作参数已确认。');
      } else if (kind === 'execute') {
        const key = `ui-${a.id}-${a.version}`;
        await api.post(`/actions/${a.id}/execute`, {}, { 'Idempotency-Key': key });
        setNotice('操作已提交执行。');
      } else if (kind === 'authorize') {
        await api.post(`/actions/${a.id}/authorize`, { expectedVersion: a.version });
        setNotice('已重新评估操作请求。');
      } else {
        await api.post(`/actions/${a.id}/cancel`, { expectedVersion: a.version });
        setNotice('操作请求已取消。');
      }
      invalidateAll();
    } catch (err) {
      setError(err);
    } finally {
      setBusyId(null);
    }
  };

  const submitDraft = async (draft: PendingRecord) => {
    setError(null);
    setNotice(null);
    setBusyId(`draft-submit-${draft.id}`);
    try {
      await api.post(`/social/drafts/${draft.id}/submit`, {});
      setNotice('草稿已提交逐稿审批，并生成对应操作请求；请在上方操作请求中确认参数与执行。');
      invalidateAll();
    } catch (err) {
      setError(err);
    } finally {
      setBusyId(null);
    }
  };

  const approveDraft = async (draft: PendingRecord) => {
    const actionId = String(draft.approval_action_id ?? '');
    if (!actionId) {
      setDraftApprovalNote('这条草稿缺少对应的操作请求，请先提交审批后再确认。');
      return;
    }
    setError(null);
    setNotice(null);
    setDraftApprovalNote(null);
    setDraftApprovingId(String(draft.id));
    try {
      const centerAction = center.data?.actions.find((a) => String(a.id) === actionId);
      const action = centerAction ?? (await api.get<Record<string, any>>(`/actions/${actionId}`));
      const actionState = String(action.state ?? '');
      if (actionState === 'proposed') {
        if (!action.argsHash || action.version === null || action.version === undefined) {
          throw new Error('该审批对象缺少参数摘要或版本，请刷新后重试');
        }
        await api.post(`/actions/${actionId}/confirm`, {
          argsHash: action.argsHash,
          expectedVersion: action.version,
        });
      } else if (actionState !== 'authorized') {
        throw new Error('当前审批状态不可确认，请刷新后重试');
      }
      const res = await api.post<{
        result?: { status?: string; outputSummary?: { summary?: { delivered?: boolean; simulated?: boolean } } };
      }>(`/actions/${actionId}/execute`, {}, { 'Idempotency-Key': `social-draft-web:${actionId}` });
      const output = res.result?.outputSummary as { delivered?: boolean; simulated?: boolean; unsupported?: boolean; externalMessageId?: string } | undefined;
      const delivered = output?.delivered === true && !!output?.externalMessageId;
      const unsupported = output?.unsupported === true;
      setDraftApprovalNote(
        delivered
          ? `已通过真实平台派发并收到消息回执（${output?.externalMessageId}）。`
          : unsupported
            ? '该平台/动作在本版本尚未接入真实写入接口：未发送，不会把草稿标记为已发送。'
            : '已确认执行，但未收到真实外发回执：草稿不会标记为已发送，请检查运行状态或平台连接。',
      );
      invalidateAll();
      qc.invalidateQueries({ queryKey: ['social-drafts'] });
      qc.invalidateQueries({ queryKey: ['growth-day'] });
    } catch (err) {
      setDraftApprovalNote(`确认失败：${err instanceof Error ? err.message : '未知错误'}`);
    } finally {
      setDraftApprovingId(null);
    }
  };

  const actJournal = async (item: PendingRecord, decision: 'approve' | 'reject') => {
    setError(null);
    setNotice(null);
    setJournalBusyId(`${String(item.id)}-${decision}`);
    try {
      if (item.journalVersion === undefined || item.journalVersion === null || !item.contentHash) {
        throw new Error('该日记审批缺少绑定的版本或内容摘要，已拒绝提交，请刷新后重新发起申请。');
      }
      const body: Record<string, unknown> = {
        decision,
        expectedJournalVersion: Number(item.journalVersion),
        expectedContentHash: String(item.contentHash),
      };
      if (decision === 'reject') body.reason = journalRejectReason.trim() || undefined;
      await api.post(`/life/publish-requests/${String(item.id)}/decision`, body);
      setNotice(decision === 'approve' ? '日记公开申请已批准：仅当版本与内容摘要一致时生效。' : '日记公开申请已拒绝。');
      setJournalRejectId(null);
      setJournalRejectReason('');
      invalidateAll();
      qc.invalidateQueries({ queryKey: ['diary-journals'] });
    } catch (err) {
      setError(err);
      invalidateAll();
    } finally {
      setJournalBusyId(null);
    }
  };

  const saveDraftEdit = async (submitAfter: boolean) => {
    if (!draftEdit) return;
    setError(null);
    setNotice(null);
    setBusyId(`draft-edit-${draftEdit.id}`);
    try {
      await api.patch(`/social/drafts/${draftEdit.id}`, {
        expectedVersion: draftEdit.version,
        content: draftEdit.content,
      });
      if (submitAfter) {
        await api.post(`/social/drafts/${draftEdit.id}/submit`, {});
      }
      setNotice(
        submitAfter
          ? '草稿已保存并提交逐稿审批；请在上方操作请求中确认参数与执行。'
          : '草稿已保存为可编辑状态（旧审批关联已失效，如需外发请重新提交审批）。',
      );
      setDraftEdit(null);
      invalidateAll();
    } catch (err) {
      setError(err);
    } finally {
      setBusyId(null);
    }
  };

  // M5.6：异步生成反思提案（仅创建 proposed，仍需人工审批）。
  const generateReflection = async () => {
    setError(null);
    setGenBusy(true);
    setGenMsg('已提交反思生成任务，等待处理…');
    try {
      const res = await api.post<{ jobId: string }>('/reflections/generate', { trigger: 'manual' });
      let finished = false;
      for (let i = 0; i < 30; i++) {
        const job = await api.get<{ status: string; lastErrorCode?: string | null }>(`/jobs/${res.jobId}`);
        if (job.status === 'succeeded') {
          setGenMsg('反思生成完成，已刷新待确认列表');
          finished = true;
          break;
        }
        if (['dead', 'failed', 'cancelled'].includes(job.status)) {
          setGenMsg(`反思生成失败（${job.lastErrorCode || job.status}），未产生提案`);
          finished = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
      if (!finished) setGenMsg('反思任务仍在处理中，稍后可刷新列表查看');
      invalidateAll();
    } catch (err) {
      setGenMsg(null);
      setError(err);
    } finally {
      setGenBusy(false);
    }
  };

  const unified = useMemo<UnifiedItem[]>(() => {
    const data = center.data;
    if (!data) return [];
    const list: UnifiedItem[] = [];
    for (const p of data.proposals) {
      list.push({
        key: `proposal-${p.id}`,
        source: 'proposal',
        createdAt: String(p.createdAt ?? ''),
        risk: proposalRisk(p),
        state: String(p.state ?? 'proposed'),
        raw: p,
      });
    }
    for (const a of data.actions) {
      list.push({
        key: `action-${a.id}`,
        source: 'action',
        createdAt: String(a.createdAt ?? ''),
        risk: normalizeRisk(a.impactLevel),
        state: String(a.state ?? 'proposed'),
        raw: a,
      });
    }
    for (const d of data.drafts) {
      const state = String(d.state ?? '');
      if (!draftNeedsAttention(d)) continue;
      list.push({
        key: `draft-${d.id}`,
        source: 'draft',
        createdAt: String(d.updated_at ?? d.created_at ?? ''),
        risk: draftRisk(d),
        state,
        raw: d,
      });
    }
    for (const j of data.journalApprovals ?? []) {
      list.push({
        key: `journal-${j.id}`,
        source: 'journal',
        createdAt: String(j.createdAt ?? ''),
        risk: 'high',
        state: 'pending',
        raw: j,
      });
    }
    return list.sort((a, b) => timeValue({ createdAt: b.createdAt }) - timeValue({ createdAt: a.createdAt }));
  }, [center.data]);

  const filtered = useMemo(() => {
    const now = Date.now();
    const cutoff =
      timeFilter === '24h'
        ? now - 24 * 60 * 60 * 1000
        : timeFilter === '7d'
          ? now - 7 * 24 * 60 * 60 * 1000
          : timeFilter === '30d'
            ? now - 30 * 24 * 60 * 60 * 1000
            : 0;
    return unified.filter((item) => {
      if (sourceFilter !== 'all' && item.source !== sourceFilter) return false;
      if (statusFilter === 'draft' && !(item.source === 'draft' && item.state === 'draft')) return false;
      if (statusFilter === 'pending_confirmation' && !(item.source === 'draft' && item.state === 'pending_confirmation')) return false;
      if (statusFilter === 'proposed' && item.source === 'draft') return false;
      if (statusFilter === 'pending_confirmation' && item.source === 'journal') return false;
      if (!['all', 'proposed', 'draft', 'pending_confirmation'].includes(statusFilter)) return false;
      if (riskFilter !== 'all' && item.risk !== riskFilter) return false;
      if (targetType && !(item.source === 'proposal' && String(item.raw.targetType) === targetType)) return false;
      if (cutoff && timeValue({ createdAt: item.createdAt }) < cutoff) return false;
      return true;
    });
  }, [unified, sourceFilter, statusFilter, riskFilter, timeFilter, targetType]);

  const pendingDraftCount = useMemo(
    () => (center.data?.drafts ?? []).filter(draftNeedsAttention).length,
    [center.data],
  );

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="待确认"
        title="待确认中心"
        description="成长提案、操作请求与社交草稿都在这里由你决定。需要外发的内容会先展示最终文案；未获你确认前不会真实发送。"
        action={
          <Button loading={genBusy} onClick={generateReflection}>
            生成反思
          </Button>
        }
      />

      {genMsg && (
        <div role="status" className="rounded-xl border border-brand-100 bg-brand-50 px-3.5 py-2.5 text-sm text-brand-700">
          {genMsg}
        </div>
      )}
      {notice && (
        <div role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-sm text-emerald-800">
          {notice}
        </div>
      )}
      <ErrorText error={error} />

      {center.isError && (
        <InfoBanner tone="red">
          未能读取待确认事项：{center.error instanceof Error ? center.error.message : '读取失败'}。当前不显示待办数量，不能视为零待办；请稍后重试。
        </InfoBanner>
      )}
      {center.data?.partial && (
        <InfoBanner tone="amber">
          部分来源读取失败：{center.data.errors.join('、')}。以下仅展示读取成功的来源，不代表零待办，也不能据此认为系统没有待确认事项。
        </InfoBanner>
      )}

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Card>
          <div className="text-xs text-slate-600">成长提案（待处理）</div>
          <div className="mt-1 text-2xl font-semibold text-slate-900">
            {center.data ? center.data.proposals.length : center.isError ? '—' : '…'}
          </div>
        </Card>
        <Card>
          <div className="text-xs text-slate-600">操作请求（待处理）</div>
          <div className="mt-1 text-2xl font-semibold text-slate-900">
            {center.data ? center.data.actions.length : center.isError ? '—' : '…'}
          </div>
        </Card>
        <Card>
          <div className="text-xs text-slate-600">社交草稿（需关注）</div>
          <div className="mt-1 text-2xl font-semibold text-slate-900">
            {center.data ? pendingDraftCount : center.isError ? '—' : '…'}
          </div>
        </Card>
        <Card>
          <div className="text-xs text-slate-600">统一铃铛计数</div>
          <div className="mt-1 text-2xl font-semibold text-slate-900">
            {center.data ? center.data.total : center.isError ? '读取失败' : '…'}
          </div>
          <div className="mt-1 text-[11px] text-slate-500">提案 + 操作；读取失败不显示为 0</div>
        </Card>
      </div>

      <Card className="space-y-3">
        <SectionHeader
          icon="sliders"
          title="筛选"
          description="按来源、状态、风险或时间筛选，也可以查看已处理的历史记录。"
          action={
            <Button variant="secondary" loading={center.isFetching} onClick={() => void center.refetch()}>
              刷新
            </Button>
          }
        />
        <div className="flex flex-wrap gap-2">
          <Select
            aria-label="按来源筛选待确认事项"
            className="w-auto min-w-[140px]"
            value={sourceFilter}
            onChange={(e) => setSourceFilter(e.target.value as typeof sourceFilter)}
          >
            <option value="all">全部来源</option>
            <option value="proposal">成长提案</option>
            <option value="action">操作请求</option>
            <option value="draft">社交草稿</option>
            <option value="journal">日记公开审批</option>
          </Select>
          <Select
            aria-label="按状态筛选提案"
            className="w-auto min-w-[160px]"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
          >
            <option value="all">全部待确认状态</option>
            <option value="proposed">待处理（提案/操作/日记）</option>
            <option value="draft">草稿</option>
            <option value="pending_confirmation">草稿待确认</option>
            <option value="approved">已批准提案（历史）</option>
            <option value="applied">已应用提案（历史）</option>
            <option value="rejected">已拒绝提案（历史）</option>
          </Select>
          <Select
            aria-label="按风险筛选待确认事项"
            className="w-auto min-w-[120px]"
            value={riskFilter}
            onChange={(e) => setRiskFilter(e.target.value)}
          >
            <option value="all">全部风险</option>
            <option value="high">高风险</option>
            <option value="medium">中风险</option>
            <option value="low">低风险</option>
          </Select>
          <Select
            aria-label="按时间筛选待确认事项"
            className="w-auto min-w-[140px]"
            value={timeFilter}
            onChange={(e) => setTimeFilter(e.target.value)}
          >
            <option value="all">全部时间</option>
            <option value="24h">最近 24 小时</option>
            <option value="7d">最近 7 天</option>
            <option value="30d">最近 30 天</option>
          </Select>
          <Select
            aria-label="按类型筛选提案"
            className="w-auto min-w-[140px]"
            value={targetType}
            onChange={(e) => setTargetType(e.target.value)}
          >
            <option value="">全部提案类型</option>
            {Object.entries(TARGET_LABELS).map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </Select>
        </div>
      </Card>

      {draftApprovalNote && (
        <div
          role="status"
          data-testid="draft-approval-note"
          className="rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm text-slate-700"
        >
          {draftApprovalNote}
        </div>
      )}

      {historyStatus ? (
        <section className="space-y-3">
          <SectionHeader icon="clock" title={`历史提案 · ${stateLabel(historyStatus)}`} description="历史提案只读展示；待处理提案请切回「待处理」。" />
          {history.isLoading ? (
            <Spinner text="加载历史提案…" />
          ) : history.isError ? (
            <ErrorText error={history.error} />
          ) : history.data?.items?.length ? (
            history.data.items.map((p) => <ProposalCard key={p.id} p={p} busyId={busyId} onAct={act} onReject={() => setRejectOpen(p.id)} />)
          ) : (
            <Card><Empty text="该状态下没有提案" /></Card>
          )}
        </section>
      ) : center.isLoading ? (
        <Spinner text="加载待确认事项…" />
      ) : center.isError ? null : filtered.length === 0 ? (
        <Card>
          <Empty text="当前筛选下没有待确认事项；可尝试切换筛选条件或刷新。" />
        </Card>
      ) : (
        <div className="space-y-3">
          {filtered.map((item) => {
            if (item.source === 'proposal') {
              const p = item.raw;
              return (
                <ProposalCard key={item.key} p={p} busyId={busyId} onAct={act} onReject={() => setRejectOpen(p.id)} />
              );
            }
            if (item.source === 'action') {
              return (
                <div key={item.key} data-pending-source="action">
                  <div className="mb-1 flex items-center gap-2 text-xs text-slate-500">
                    <Badge tone="blue">操作请求</Badge>
                    <Badge tone={riskTone(item.risk)}>{RISK_LABELS[item.risk]}</Badge>
                  </div>
                  <ActionCard
                    action={item.raw as unknown as ActionRequestDTO}
                    busyId={busyId}
                    onAct={(a, kind) => void actAction(a, kind)}
                  />
                </div>
              );
            }
            if (item.source === 'journal') {
              const j = item.raw;
              const journal = (diaryJournals.data?.items ?? []).find((x) => String(x.id) === String(j.journalId));
              const contentMatches = !journal || (Number(journal.version) === Number(j.journalVersion) && String(journal.id) === String(j.journalId));
              return (
                <Card key={item.key} data-testid={`journal-approval-${String(j.id)}`}>
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="mb-1 flex flex-wrap items-center gap-2">
                        <Badge tone="violet">日记公开审批</Badge>
                        <Badge tone={riskTone(item.risk)}>{RISK_LABELS[item.risk]}</Badge>
                        <StatusBadge status="pending" />
                      </div>
                      <p className="mb-2 text-xs text-slate-600">
                        审批绑定日记版本 v{String(j.journalVersion)} 与内容摘要 {String(j.contentHash ?? '').slice(0, 16)}…；内容或版本变化后原审批失效，必须重新申请。
                      </p>
                      {journal ? (
                        <div className="space-y-2">
                          <div className="text-xs text-slate-600">
                            日记日期 {String(journal.localDate ?? '—')} · 当前服务端版本 v{String(journal.version ?? '—')} · 当前可见范围 {String(journal.visibility ?? 'private')} ·
                            {contentMatches ? ' 与审批绑定一致' : ' 已与审批绑定不一致（批准将被服务端拒绝）'}
                          </div>
                          <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-lg bg-slate-50 p-3 text-xs text-slate-700">{String(journal.content ?? '')}</pre>
                        </div>
                      ) : (
                        <div className="text-xs text-amber-800">未能读取对应日记（ID {String(j.journalId).slice(0, 8)}…）；仍可由服务端独立校验后决定。</div>
                      )}
                      <div className="mt-2 text-xs text-slate-500">申请原因：{String(j.reason ?? '（未填写）')} · 申请人：{String(j.requestedByActor ?? '—')} · {formatDate(j.createdAt)}</div>
                      {journalRejectId === String(j.id) && (
                        <div className="mt-2 rounded-lg border border-rose-200 bg-rose-50 p-2.5">
                          <Textarea aria-label="拒绝日记公开申请原因" rows={2} placeholder="可选：填写拒绝原因" value={journalRejectReason} onChange={(e) => setJournalRejectReason(e.target.value)} />
                          <div className="mt-2 flex gap-2">
                            <Button variant="danger" loading={journalBusyId === `${String(j.id)}-reject`} onClick={() => void actJournal(j, 'reject')}>确认拒绝</Button>
                            <Button onClick={() => { setJournalRejectId(null); setJournalRejectReason(''); }}>取消</Button>
                          </div>
                        </div>
                      )}
                    </div>
                    <div className="flex shrink-0 flex-col gap-2">
                      <Button
                        variant="primary"
                        loading={journalBusyId === `${String(j.id)}-approve`}
                        disabled={journalBusyId !== null || !j.journalVersion || !j.contentHash}
                        onClick={() => void actJournal(j, 'approve')}
                      >
                        按绑定版本批准公开
                      </Button>
                      <Button
                        variant="secondary"
                        disabled={journalBusyId !== null}
                        onClick={() => { setJournalRejectId(String(j.id)); setJournalRejectReason(''); }}
                      >
                        拒绝
                      </Button>
                    </div>
                  </div>
                </Card>
              );
            }
            const d = item.raw;
            const state = String(d.state ?? '');
            const canEdit = ['draft', 'rejected', 'pending_confirmation'].includes(state);
            const canSubmit = ['draft', 'rejected'].includes(state);
            const approvalAction = d.approval_action_id
              ? (center.data?.actions ?? []).find((a) => String(a.id) === String(d.approval_action_id))
              : null;
            const approvalActionState = String(approvalAction?.state ?? '');
            const canApprove = state === 'pending_confirmation' && !!d.approval_action_id &&
              (!approvalAction || ['proposed', 'authorized'].includes(approvalActionState));
            return (
              <Card key={item.key} data-testid={`draft-approval-${String(d.id)}`}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="mb-1 flex flex-wrap items-center gap-2">
                      <Badge tone="violet">社交草稿</Badge>
                      <Badge tone="blue">{d.platform === 'bilibili' ? 'B站' : d.platform === 'qq' ? 'QQ' : String(d.platform ?? '平台')}</Badge>
                      <span className="text-sm font-medium text-slate-800">
                        {DRAFT_ACTION_LABELS[String(d.action)] ?? String(d.action ?? '操作')}
                      </span>
                      <StatusBadge status={state} />
                      <Badge tone={riskTone(item.risk)}>{RISK_LABELS[item.risk]}</Badge>
                    </div>
                    <p className="mb-2 text-xs text-slate-600">原因/用途：公开内容草稿，需逐稿审阅；QQ 主动私聊在审批后经 OneBot 真实派发并返回回执，其余未接入平台不会外发，也不会标记为已发送。</p>
                    <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-lg bg-slate-50 p-3 text-xs text-slate-700">
                      {String(d.content ?? '')}
                    </pre>
                    <details className="mt-2 text-xs text-slate-600">
                      <summary className="cursor-pointer">查看草稿详情</summary>
                      <div className="mt-1 space-y-1 rounded-lg bg-slate-50 p-2">
                        <div>可见范围：{Object.keys(d.audience ?? {}).length ? Object.entries(d.audience as Record<string, unknown>).map(([k, v]) => `${k}=${String(v)}`).join('、') : '默认'}</div>
                        <div>目标：{Object.keys(d.target_ref ?? {}).length ? Object.keys(d.target_ref as Record<string, unknown>).join('、') : '未指定'}</div>
                        <div>版本 v{String(d.version ?? '—')} · 更新 {formatDate(d.updated_at ?? d.created_at)} · 过期 {formatDate(d.expires_at)}</div>
                        {d.approval_action_id && <div>关联审批记录：{String(d.approval_action_id).slice(0, 8)}…</div>}
                      </div>
                    </details>
                    {state === 'pending_confirmation' && (
                      <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50/60 p-2.5 text-xs text-amber-900">
                        <div>请确认最终文案后再执行；修改草稿会使旧审批失效，需要重新提交。</div>
                        {canApprove ? (
                          <Button
                            className="mt-2"
                            variant="secondary"
                            loading={draftApprovingId === String(d.id)}
                            disabled={draftApprovingId !== null}
                            onClick={() => void approveDraft(d)}
                          >
                            确认最终文案并执行
                          </Button>
                        ) : (
                          <div className="mt-1">对应操作请求当前不可确认，请刷新列表后重试。</div>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="flex shrink-0 flex-col gap-2">
                    {canSubmit && (
                      <Button
                        loading={busyId === `draft-submit-${String(d.id)}`}
                        onClick={() => void submitDraft(d)}
                      >
                        提交审批
                      </Button>
                    )}
                    {canEdit && (
                      <Button
                        variant="secondary"
                        onClick={() =>
                          setDraftEdit({
                            id: String(d.id),
                            content: String(d.content ?? ''),
                            version: Number(d.version ?? 1),
                            canSubmit,
                          })
                        }
                      >
                        {state === 'pending_confirmation' ? '取回修改' : '编辑内容'}
                      </Button>
                    )}
                  </div>
                </div>
              </Card>
            );
          })}
        </div>
      )}

      <section className="space-y-2">
        <SectionHeader icon="lock" title="权限申请" description="权限申请审批入口待接入；当前授权统一在「权限与隐私」中查看与调整。" />
        <InfoBanner tone="gray">
          本区域不会伪造权限申请数据。涉及云端模型、媒体处理、网页抓取等授权，请前往「权限与隐私」页面查看和授予；未获项目负责人明确授权的真实外发、发帖、评论与私信不会开启。
          <Link to="/consents" className="ml-1 font-medium text-brand-700 underline underline-offset-2">
            前往权限与隐私
          </Link>
        </InfoBanner>
      </section>

      <Modal
        open={!!rejectOpen}
        title="拒绝提案"
        onClose={() => setRejectOpen(null)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setRejectOpen(null)}>
              取消
            </Button>
            <Button
              variant="danger"
              loading={!!busyId}
              onClick={() => rejectOpen && act(rejectOpen, 'reject', { reason: rejecting[rejectOpen] || '' })}
            >
              确认拒绝
            </Button>
          </>
        }
      >
        <Textarea
          placeholder="拒绝原因（可选）"
          aria-label="拒绝原因"
          value={rejectOpen ? rejecting[rejectOpen] ?? '' : ''}
          onChange={(e) => rejectOpen && setRejecting((m) => ({ ...m, [rejectOpen]: e.target.value }))}
        />
      </Modal>

      <Modal
        open={!!draftEdit}
        title={draftEdit?.canSubmit ? '编辑社交草稿' : '取回并修改社交草稿'}
        onClose={() => setDraftEdit(null)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setDraftEdit(null)}>
              取消
            </Button>
            <Button
              variant="secondary"
              loading={busyId === `draft-edit-${draftEdit?.id}`}
              onClick={() => void saveDraftEdit(false)}
            >
              保存草稿
            </Button>
            {draftEdit?.canSubmit && (
              <Button
                loading={busyId === `draft-edit-${draftEdit?.id}`}
                onClick={() => void saveDraftEdit(true)}
              >
                保存并提交审批
              </Button>
            )}
          </>
        }
      >
        <div className="space-y-3">
          <ErrorText error={error} />
          {!draftEdit?.canSubmit && (
            <InfoBanner tone="amber">
              该草稿当前处于待确认状态。保存修改后会回到可编辑草稿并解除旧审批关联，之后请重新提交审批。
            </InfoBanner>
          )}
          <Textarea
            aria-label="草稿内容"
            className="min-h-[160px]"
            value={draftEdit?.content ?? ''}
            onChange={(e) => setDraftEdit((cur) => (cur ? { ...cur, content: e.target.value } : cur))}
          />
        </div>
      </Modal>
    </div>
  );
}

function riskTone(risk: 'high' | 'medium' | 'low'): 'red' | 'amber' | 'green' {
  if (risk === 'high') return 'red';
  if (risk === 'medium') return 'amber';
  return 'green';
}

function stateLabel(state: string): string {
  return (
    { approved: '已批准', applied: '已应用', rejected: '已拒绝' }[state] ?? state
  );
}

function ProposalCard({
  p,
  busyId,
  onAct,
  onReject,
}: {
  p: PendingRecord;
  busyId: string | null;
  onAct: (id: string, action: 'approve' | 'reject', body?: unknown) => Promise<void>;
  onReject: () => void;
}) {
  return (
    <Card>
      <div className="flex flex-wrap items-start justify-between gap-3" data-pending-source="proposal">
        <div className="min-w-0 flex-1">
          <div className="mb-1 flex flex-wrap items-center gap-2">
            <Badge tone="violet">{TARGET_LABELS[p.targetType] ?? p.targetType}</Badge>
            <Badge>{p.operation}</Badge>
            <StatusBadge status={p.state} />
            <Badge tone={riskTone(proposalRisk(p))}>{RISK_LABELS[proposalRisk(p)]}</Badge>
            {typeof p.confidence === 'number' && (
              <span className="text-xs text-slate-600">置信度 {Math.round(p.confidence * 100)}%</span>
            )}
          </div>
          {p.rationale && <p className="mb-2 text-sm leading-6 text-slate-600">理由：{p.rationale}</p>}
          {Array.isArray(p.evidenceRefs) && p.evidenceRefs.length > 0 && (
            <div className="mb-2 flex flex-wrap items-center gap-1 text-xs text-slate-600">
              <span>证据引用：</span>
              {p.evidenceRefs.map((ref: unknown) => (
                <code key={String(ref)} title={String(ref)} className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] text-slate-600">
                  {String(ref).slice(0, 8)}
                </code>
              ))}
            </div>
          )}
          <div className="mb-1 text-xs text-slate-600">目标对象：{TARGET_LABELS[p.targetType] ?? p.targetType} · 操作：{p.operation}</div>
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-lg bg-slate-50 p-3 text-xs text-slate-700">
            {JSON.stringify(p.proposedPatch, null, 2)}
          </pre>
          {(p.targetType === 'preference' || p.proposedPatch?.correction) && (
            <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50 p-2 text-xs text-slate-700">
              <div className="mb-1 font-medium text-amber-800">
                纠正对比（{p.targetType === 'memory' ? '记忆' : '偏好'}）
              </div>
              <div className="whitespace-pre-wrap">
                <span className="text-slate-500">原：</span>
                {(p.proposedPatch?.correction?.before ??
                  p.proposedPatch?.correction?.oldContent) ||
                  p.proposedPatch?.previousStatement ||
                  p.proposedPatch?.oldContent ||
                  '（见目标记忆/偏好原内容）'}
              </div>
              <div className="mt-1 whitespace-pre-wrap">
                <span className="text-slate-500">改：</span>
                {(p.proposedPatch?.correction?.after ??
                  p.proposedPatch?.correction?.correctedContent) ||
                  p.proposedPatch?.correctedContent ||
                  p.proposedPatch?.statement ||
                  '（见上方提案内容）'}
              </div>
            </div>
          )}
          <div className="mt-2 text-xs text-slate-600">{formatDate(p.createdAt)}</div>
        </div>
        {p.state === 'proposed' && (
          <div className="flex shrink-0 gap-2">
            <Button loading={busyId === String(p.id)} onClick={() => void onAct(String(p.id), 'approve')}>
              批准并应用
            </Button>
            <Button variant="danger" loading={busyId === String(p.id)} onClick={onReject}>
              拒绝
            </Button>
          </div>
        )}
      </div>
    </Card>
  );
}
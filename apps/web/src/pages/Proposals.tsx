import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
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

export default function Proposals() {
  const qc = useQueryClient();
  const [state, setState] = useState('proposed');
  const [targetType, setTargetType] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState<Record<string, string>>({});
  const [rejectOpen, setRejectOpen] = useState<string | null>(null);
  const [genBusy, setGenBusy] = useState(false);
  const [genMsg, setGenMsg] = useState<string | null>(null);

  const query = useQuery({
    queryKey: ['proposals', state, targetType],
    queryFn: () => {
      const p = new URLSearchParams();
      if (state) p.set('state', state);
      if (targetType) p.set('targetType', targetType);
      return api.get<{ items: Record<string, any>[] }>(`/proposals?${p.toString()}`);
    },
  });

  const act = async (id: string, action: 'approve' | 'reject', body?: unknown) => {
    setError(null);
    setBusyId(id);
    try {
      await api.post(`/proposals/${id}/${action}`, body ?? {});
      qc.invalidateQueries({ queryKey: ['proposals'] });
      // 批准可能改变记忆/目标等，统一刷新相关列表。
      qc.invalidateQueries();
    } catch (err) {
      setError(err);
    } finally {
      setBusyId(null);
      setRejectOpen(null);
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
        const job = await api.get<{ status: string; lastErrorCode?: string | null }>(
          `/jobs/${res.jobId}`,
        );
        if (job.status === 'succeeded') {
          setGenMsg('反思生成完成，已刷新提案列表');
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
      qc.invalidateQueries({ queryKey: ['proposals'] });
    } catch (err) {
      setGenMsg(null);
      setError(err);
    } finally {
      setGenBusy(false);
    }
  };

  return (
    <div>
      <PageHeader
        title="等待确认"
        description="模型生成的记忆、身份与关系变更只能以提案形式存在，经你批准后才会应用。可手动触发一次反思，或开启会话自动反思（默认关闭）。"
        action={
          <Button loading={genBusy} onClick={generateReflection}>
            生成反思
          </Button>
        }
      />

      {genMsg && (
        <div className="mb-3 rounded-lg border border-violet-200 bg-violet-50 px-3 py-2 text-sm text-violet-700">
          {genMsg}
        </div>
      )}

      <div className="mb-4 flex flex-wrap gap-2">
        <Select aria-label="按状态筛选提案" value={state} onChange={(e) => setState(e.target.value)} className="w-40">
          <option value="">全部状态</option>
          <option value="proposed">待处理</option>
          <option value="approved">已批准</option>
          <option value="applied">已应用</option>
          <option value="rejected">已拒绝</option>
        </Select>
        <Select aria-label="按类型筛选提案" value={targetType} onChange={(e) => setTargetType(e.target.value)} className="w-40">
          <option value="">全部类型</option>
          {Object.entries(TARGET_LABELS).map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </Select>
      </div>

      <ErrorText error={error} />

      {query.isLoading ? (
        <Spinner />
      ) : query.data?.items?.length ? (
        <div className="space-y-3">
          {query.data.items.map((p) => (
            <Card key={p.id}>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="mb-1 flex flex-wrap items-center gap-2">
                    <Badge tone="violet">
                      {TARGET_LABELS[p.targetType] ?? p.targetType}
                    </Badge>
                    <Badge>{p.operation}</Badge>
                    <StatusBadge status={p.state} />
                    {typeof p.confidence === 'number' && (
                      <span className="text-xs text-slate-600">
                        置信度 {Math.round(p.confidence * 100)}%
                      </span>
                    )}
                  </div>
                  {p.rationale && (
                    <p className="mb-2 text-sm text-slate-600">理由：{p.rationale}</p>
                  )}
                  {Array.isArray(p.evidenceRefs) && p.evidenceRefs.length > 0 && (
                    <div className="mb-2 flex flex-wrap items-center gap-1 text-xs text-slate-600">
                      <span>证据引用：</span>
                      {p.evidenceRefs.map((ref: unknown) => (
                        <code
                          key={String(ref)}
                          title={String(ref)}
                          className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] text-slate-600"
                        >
                          {String(ref).slice(0, 8)}
                        </code>
                      ))}
                    </div>
                  )}
                  <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-lg bg-slate-50 p-3 text-xs text-slate-700">
                    {JSON.stringify(p.proposedPatch, null, 2)}
                  </pre>
                  {(p.targetType === 'preference' || p.proposedPatch?.correction) && (
                    <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50 p-2 text-xs text-slate-700">
                      <div className="mb-1 font-medium text-amber-800">
                        纠正对比（
                        {p.targetType === 'memory' || p.proposedPatch?.correction !== false
                          ? p.targetType === 'memory'
                            ? '记忆'
                            : '偏好'
                          : '偏好'}
                        ）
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
                    <Button
                      loading={busyId === p.id}
                      onClick={() => act(p.id, 'approve')}
                    >
                      批准并应用
                    </Button>
                    <Button
                      variant="danger"
                      loading={busyId === p.id}
                      onClick={() => setRejectOpen(p.id)}
                    >
                      拒绝
                    </Button>
                  </div>
                )}
              </div>
            </Card>
          ))}
        </div>
      ) : (
        <Card>
          <Empty text="当前没有提案" />
        </Card>
      )}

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
              onClick={() =>
                rejectOpen &&
                act(rejectOpen, 'reject', { reason: rejecting[rejectOpen] || '' })
              }
            >
              确认拒绝
            </Button>
          </>
        }
      >
        <Textarea
          placeholder="拒绝原因（可选）"
          value={rejectOpen ? rejecting[rejectOpen] ?? '' : ''}
          onChange={(e) =>
            rejectOpen &&
            setRejecting((m) => ({ ...m, [rejectOpen]: e.target.value }))
          }
        />
      </Modal>
    </div>
  );
}

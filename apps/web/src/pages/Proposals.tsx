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
};

export default function Proposals() {
  const qc = useQueryClient();
  const [state, setState] = useState('proposed');
  const [targetType, setTargetType] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState<Record<string, string>>({});
  const [rejectOpen, setRejectOpen] = useState<string | null>(null);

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

  return (
    <div>
      <PageHeader
        title="提案审批"
        description="模型生成的记忆、身份与关系变更只能以提案形式存在，经你批准后才会应用。"
      />

      <div className="mb-4 flex flex-wrap gap-2">
        <Select value={state} onChange={(e) => setState(e.target.value)} className="w-40">
          <option value="">全部状态</option>
          <option value="proposed">待处理</option>
          <option value="approved">已批准</option>
          <option value="applied">已应用</option>
          <option value="rejected">已拒绝</option>
        </Select>
        <Select value={targetType} onChange={(e) => setTargetType(e.target.value)} className="w-40">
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
                      <span className="text-xs text-slate-400">
                        置信度 {Math.round(p.confidence * 100)}%
                      </span>
                    )}
                  </div>
                  {p.rationale && (
                    <p className="mb-2 text-sm text-slate-600">理由：{p.rationale}</p>
                  )}
                  <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-lg bg-slate-50 p-3 text-xs text-slate-700">
                    {JSON.stringify(p.proposedPatch, null, 2)}
                  </pre>
                  <div className="mt-2 text-xs text-slate-400">{formatDate(p.createdAt)}</div>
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

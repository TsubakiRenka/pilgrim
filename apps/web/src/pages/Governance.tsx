import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  ActionRequestDTO,
  ActionResultDTO,
  ConsentDTO,
  PolicyDecision,
  CreateConsentRequest,
  ActionProposalRequest,
} from '@pilgrim/contracts';
import { api } from '../api/client';
import { useAuth } from '../auth/auth';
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
  formatDate,
} from '../components/ui';

const SCOPES: { value: string; label: string; hint: string }[] = [
  { value: 'cloud.llm', label: '云端大模型', hint: '允许把对话内容发送给已配置的云端模型服务商（需绑定 Provider）' },
  { value: 'cloud.vision', label: '云端视觉理解', hint: '允许把图片发送给已批准的云端视觉服务；只授权本地时不会自动切换云端' },
  { value: 'cloud.audio', label: '云端语音处理', hint: '允许把语音内容发送给已批准的云端语音服务；只授权本地时不会自动切换云端' },
  { value: 'media.image', label: '本地图片处理', hint: '允许上传/采集图片并按保留策略处理；文件上传本身不索取摄像头权限' },
  { value: 'media.audio', label: '本地语音处理', hint: '允许上传/采集音频并按保留策略处理；仅在明确点击录音后才请求麦克风' },
  { value: 'web.fetch', label: '网页只读抓取', hint: '允许服务端抓取公网网页（已屏蔽内网地址）；执行抓取动作前必须授权' },
  { value: 'memory.processing', label: '记忆加工', hint: '允许模型抽取并生成记忆候选' },
  { value: 'data.export', label: '数据导出', hint: '允许生成包含个人数据的导出文件' },
];

function decisionTone(decision?: PolicyDecision | null) {
  if (decision === 'allow' || decision === 'allow_with_constraints') return 'green' as const;
  if (decision === 'deny') return 'red' as const;
  return 'amber' as const;
}

export function Consents() {
  const qc = useQueryClient();
  const { me } = useAuth();
  const isOwner = me?.user.role === 'owner';
  const [scopes, setScopes] = useState<string[]>([]);
  const [purpose, setPurpose] = useState('');
  const [location, setLocation] = useState('either');
  const [providerId, setProviderId] = useState('');
  const [retentionClass, setRetentionClass] = useState('standard');
  const [expiresAt, setExpiresAt] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const list = useQuery({
    queryKey: ['consents'],
    queryFn: () => api.get<{ items: ConsentDTO[] }>('/consents'),
  });

  const toggle = (s: string) =>
    setScopes((cur) => (cur.includes(s) ? cur.filter((x) => x !== s) : [...cur, s]));

  const grant = async () => {
    setError(null);
    if (!scopes.length || !purpose.trim()) {
      setError(new Error('请至少选择一个授权范围并填写用途'));
      return;
    }
    if ((scopes.includes('cloud.llm') || scopes.includes('cloud.vision') || scopes.includes('cloud.audio')) && location === 'local_only') {
      setError(new Error('云端处理授权需要选择「仅已批准云端」或「本地或已批准云端」'));
      return;
    }
    let expiresIso: string | undefined;
    if (expiresAt.trim()) {
      const d = new Date(expiresAt);
      if (Number.isNaN(d.getTime())) {
        setError(new Error('到期时间格式无效'));
        return;
      }
      if (d.getTime() <= Date.now()) {
        setError(new Error('到期时间必须晚于当前时间'));
        return;
      }
      expiresIso = d.toISOString();
    }
    setBusy(true);
    try {
      const body: CreateConsentRequest = {
        scopes: scopes as CreateConsentRequest['scopes'],
        purpose,
        dataCategories: [],
        processingLocation: location as CreateConsentRequest['processingLocation'],
        retentionClass,
        ...(providerId.trim() ? { providerId: providerId.trim() } : {}),
        ...(expiresIso ? { expiresAt: expiresIso } : {}),
      };
      await api.post('/consents', body);
      setPurpose('');
      setScopes([]);
      setProviderId('');
      setExpiresAt('');
      qc.invalidateQueries({ queryKey: ['consents'] });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (item?: ConsentDTO) => {
    if (!item) return;
    if (!confirm('撤销该授权？相关云端功能将立即停止，依赖它的待确认动作会被取消。')) return;
    // 先通知前端停止本地轨道/播放与在途请求，再调用服务端撤销。
    window.dispatchEvent(new CustomEvent('pilgrim:consent-revoked', { detail: { scopes: item.scopes } }));
    try {
      await api.post(`/consents/${item.id}/revoke`);
    } catch (err) {
      setError(err);
    } finally {
      qc.invalidateQueries();
    }
  };

  return (
    <div>
      <PageHeader
        title="授权同意"
        description="所有涉及云端模型、联网抓取与数据导出的处理都需要你明确授权，可随时撤销。"
      />

      {isOwner ? (
        <Card className="mb-5 space-y-4">
        <ErrorText error={error} />
        <div className="grid gap-3 md:grid-cols-2">
          {SCOPES.map((s) => (
            <label
              key={s.value}
              className={`flex cursor-pointer items-start gap-3 rounded-lg border p-3 ${
                scopes.includes(s.value)
                  ? 'border-indigo-400 bg-indigo-50'
                  : 'border-slate-200 hover:bg-slate-50'
              }`}
            >
              <input
                type="checkbox"
                className="mt-1"
                checked={scopes.includes(s.value)}
                onChange={() => toggle(s.value)}
              />
              <span>
                <span className="block text-sm font-medium text-slate-800">{s.label}</span>
                <span className="block text-xs text-slate-600">{s.hint}</span>
              </span>
            </label>
          ))}
        </div>
        <Field label="使用目的">
          <Textarea
            value={purpose}
            onChange={(e) => setPurpose(e.target.value)}
            placeholder="例如：用于日常对话回复与记忆整理"
          />
        </Field>
        <div className="grid gap-3 md:grid-cols-3">
          <Field label="处理位置">
            <Select value={location} onChange={(e) => setLocation(e.target.value)}>
              <option value="local_only">仅本地</option>
              <option value="approved_cloud">仅已批准云端</option>
              <option value="either">本地或已批准云端</option>
            </Select>
          </Field>
          <Field label="保留范围">
            <Select value={retentionClass} onChange={(e) => setRetentionClass(e.target.value)}>
              <option value="ephemeral">仅当次（ephemeral）</option>
              <option value="session">会话期间（session）</option>
              <option value="standard">标准保留（standard）</option>
              <option value="user_managed">用户管理（user_managed）</option>
            </Select>
          </Field>
          <Field label="到期时间（可选，UTC 保存）" hint="留空表示不自动过期，可随时撤销">
            <Input type="datetime-local" value={expiresAt} onChange={(e) => setExpiresAt(e.target.value)} />
          </Field>
        </div>
        <Field label="绑定 Provider（可选）" hint="cloud.llm 授权绑定到具体 Provider 后，切换到其他 Provider 需重新授权">
          <Input
            value={providerId}
            onChange={(e) => setProviderId(e.target.value)}
            placeholder="如 openai_compatible，留空表示不限定"
          />
        </Field>
        <Button onClick={grant} loading={busy}>
          授予同意
        </Button>
      </Card>
      ) : (
        <Card className="mb-5 text-sm text-slate-600">
          <span data-testid="consents-readonly">成员只读：可查看当前授权状态，授予与撤回授权仅所有者可操作。</span>
        </Card>
      )}

      {list.isLoading ? (
        <Spinner />
      ) : list.data?.items?.length ? (
        <div className="space-y-3">
          {list.data.items.map((c) => (
            <Card key={c.id}>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="mb-1 flex flex-wrap gap-2">
                    {c.scopes.map((s) => (
                      <Badge key={s} tone="blue">
                        {SCOPES.find((x) => x.value === s)?.label ?? s}
                      </Badge>
                    ))}
                    <StatusBadge status={c.active ? 'active' : 'revoked'} />
                  </div>
                  <p className="text-sm text-slate-600">{c.purpose}</p>
                  <div className="mt-1 text-xs text-slate-600">
                    {c.processingLocation}
                    {c.providerId ? ` · Provider：${c.providerId}` : ''} · 授权于{' '}
                    {formatDate(c.grantedAt)}
                    {c.revokedAt ? ` · 撤销于 ${formatDate(c.revokedAt)}` : ''}
                    {c.expiresAt ? ` · 到期 ${formatDate(c.expiresAt)}` : ''}
                  </div>
                </div>
                {isOwner && c.active && (
                  <Button
                    variant="danger"
                    data-testid={`consent-revoke-${c.scopes.join('-')}`}
                    onClick={() => void revoke(c)}
                  >
                    撤销
                  </Button>
                )}
              </div>
            </Card>
          ))}
        </div>
      ) : (
        <Card>
          <Empty text="尚未授予任何授权" />
        </Card>
      )}
    </div>
  );
}

export type ActionOp = 'confirm' | 'authorize' | 'execute' | 'cancel';

export function ResultBlock({ result }: { result: ActionResultDTO }) {
  return (
    <div className="mt-2 rounded-lg border border-slate-100 bg-slate-50 p-3 text-xs">
      <div className="mb-1 flex flex-wrap items-center gap-2">
        <StatusBadge status={result.status} />
        {result.errorCode && <Badge tone="red">{result.errorCode}</Badge>}
        {result.retryable && <Badge tone="amber">可重试</Badge>}
        <span className="text-slate-600">{formatDate(result.completedAt ?? result.startedAt)}</span>
      </div>
      {result.errorCode && (
        <div className="text-rose-600">错误码：{result.errorCode}</div>
      )}
      {Object.keys(result.outputSummary ?? {}).length > 0 && (
        <pre tabIndex={0} aria-label="执行输出摘要" className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap text-slate-700">
          {JSON.stringify(result.outputSummary, null, 2)}
        </pre>
      )}
    </div>
  );
}

export function ActionCard({
  action: a,
  busyId,
  onAct,
}: {
  action: ActionRequestDTO;
  busyId: string | null;
  onAct: (a: ActionRequestDTO, kind: ActionOp) => void;
}) {
  const decision = a.decision?.decision;
  // 与后端状态机一致：proposed → confirm → authorized → execute；proposed/authorized 可取消、可重新评估。
  const canConfirm = a.state === 'proposed' && decision === 'require_confirmation';
  const canReevaluate = a.state === 'proposed';
  const canExecute = a.state === 'authorized';
  const canCancel = a.state === 'proposed' || a.state === 'authorized';

  return (
    <Card>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="mb-1 flex flex-wrap items-center gap-2">
            <span className="font-medium text-slate-800">{a.toolName}</span>
            <StatusBadge status={a.state} />
            {decision && <Badge tone={decisionTone(decision)}>策略：{decision}</Badge>}
            <Badge>{a.impactLevel}</Badge>
          </div>
          {a.rationale && <p className="mb-1 text-sm text-slate-600">理由：{a.rationale}</p>}
          <pre tabIndex={0} aria-label="行动提案参数" className="max-h-40 overflow-auto whitespace-pre-wrap rounded-lg bg-slate-50 p-3 text-xs text-slate-700">
            {JSON.stringify(a.arguments ?? {}, null, 2)}
          </pre>
          {a.decision && (
            <div className="mt-2 text-xs text-slate-600">
              <div>
                策略版本：{a.decision.policyVersion} · 参数哈希：
                <span className="font-mono">{a.argsHash?.slice(0, 12)}…</span>
              </div>
              {a.decision.reasons.length > 0 && (
                <ul className="mt-1 list-disc pl-4">
                  {a.decision.reasons.map((r, i) => (
                    <li key={i}>
                      <span className="font-mono">{r.code}</span>：{r.message}
                    </li>
                  ))}
                </ul>
              )}
              <div>过期时间：{formatDate(a.expiresAt)}</div>
            </div>
          )}
          {a.latestResult && <ResultBlock result={a.latestResult} />}
          {a.results && a.results.length > 1 && (
            <details className="mt-2 text-xs text-slate-600">
              <summary className="cursor-pointer">全部执行结果（{a.results.length}）</summary>
              <div className="mt-1 space-y-1">
                {a.results.map((r) => (
                  <ResultBlock key={r.id} result={r} />
                ))}
              </div>
            </details>
          )}
          <div className="mt-2 text-xs text-slate-600">
            v{a.version} · {formatDate(a.createdAt)}
          </div>
        </div>
        <div className="flex shrink-0 flex-col gap-2">
          {canConfirm && (
            <Button
              variant="secondary"
              loading={busyId === `${a.id}-confirm`}
              onClick={() => onAct(a, 'confirm')}
            >
              确认参数
            </Button>
          )}
          {canReevaluate && (
            <Button
              variant="secondary"
              loading={busyId === `${a.id}-authorize`}
              onClick={() => onAct(a, 'authorize')}
            >
              重新评估
            </Button>
          )}
          {canExecute && (
            <Button loading={busyId === `${a.id}-execute`} onClick={() => onAct(a, 'execute')}>
              执行
            </Button>
          )}
          {canCancel && (
            <Button
              variant="danger"
              loading={busyId === `${a.id}-cancel`}
              onClick={() => onAct(a, 'cancel')}
            >
              取消
            </Button>
          )}
        </div>
      </div>
    </Card>
  );
}

export function Actions() {
  const qc = useQueryClient();
  const [toolName, setToolName] = useState('web.fetch_readonly');
  const [argsText, setArgsText] = useState('{\n  "url": "https://example.com"\n}');
  const [rationale, setRationale] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [proposing, setProposing] = useState(false);

  const list = useQuery({
    queryKey: ['actions'],
    queryFn: () => api.get<{ items: ActionRequestDTO[] }>('/actions'),
  });

  const propose = async () => {
    setError(null);
    let args: Record<string, unknown>;
    try {
      args = JSON.parse(argsText);
    } catch {
      setError(new Error('参数不是合法 JSON'));
      return;
    }
    setProposing(true);
    try {
      const body: ActionProposalRequest = {
        toolName,
        arguments: args,
        rationale,
        evidenceRefs: [],
      };
      await api.post('/actions/proposals', body);
      setRationale('');
      qc.invalidateQueries({ queryKey: ['actions'] });
    } catch (err) {
      setError(err);
    } finally {
      setProposing(false);
    }
  };

  const act = async (a: ActionRequestDTO, kind: ActionOp) => {
    setError(null);
    setBusyId(`${a.id}-${kind}`);
    try {
      if (kind === 'confirm') {
        await api.post(`/actions/${a.id}/confirm`, {
          argsHash: a.argsHash,
          expectedVersion: a.version,
        });
      } else if (kind === 'execute') {
        // 幂等键由动作版本派生：同一版本的重复点击/重试会命中幂等回放。
        const key = `ui-${a.id}-${a.version}`;
        await api.post(`/actions/${a.id}/execute`, {}, { 'Idempotency-Key': key });
      } else if (kind === 'authorize') {
        await api.post(`/actions/${a.id}/authorize`, { expectedVersion: a.version });
      } else {
        await api.post(`/actions/${a.id}/cancel`, { expectedVersion: a.version });
      }
      qc.invalidateQueries({ queryKey: ['actions'] });
    } catch (err) {
      setError(err);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div>
      <PageHeader
        title="操作与授权"
        description="所有外部工具调用先经策略评估；高风险动作需确认参数哈希与版本，执行结果可审计、可幂等回放。"
      />

      <Card className="mb-5 space-y-3">
        <ErrorText error={error} />
        <div className="grid gap-3 md:grid-cols-2">
          <Field label="工具">
            <Select value={toolName} onChange={(e) => setToolName(e.target.value)}>
              <option value="web.fetch_readonly">web.fetch_readonly（只读网页抓取）</option>
            </Select>
          </Field>
          <Field label="理由（可选）">
            <Input value={rationale} onChange={(e) => setRationale(e.target.value)} />
          </Field>
        </div>
        <Field label="参数（JSON）">
          <Textarea
            className="min-h-[120px] font-mono text-xs"
            value={argsText}
            onChange={(e) => setArgsText(e.target.value)}
          />
        </Field>
        <Button onClick={propose} loading={proposing}>
          提交行动提案
        </Button>
      </Card>

      {list.isLoading ? (
        <Spinner />
      ) : list.data?.items?.length ? (
        <div className="space-y-3">
          {list.data.items.map((a) => (
            <ActionCard key={a.id} action={a} busyId={busyId} onAct={act} />
          ))}
        </div>
      ) : (
        <Card>
          <Empty text="暂无行动请求" />
        </Card>
      )}
    </div>
  );
}
import { Link as SettingsLink } from 'react-router-dom';
import { SettingsTabs } from '../components/SettingsTabs';
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  ActionRequestDTO,
  ActionResultDTO,
  ConsentDTO,
  ConnectionDTO,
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
  { value: 'cloud.llm', label: '云端大模型', hint: '允许将对话内容发送给已配置的云端模型服务商' },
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
  const [advanced, setAdvanced] = useState(false);
  const retentionLabels: Record<string, string> = { ephemeral: '仅当次', session: '会话期间', standard: '标准保留', user_managed: '用户管理' };
  const [scopes, setScopes] = useState<string[]>([]);
  const [purpose, setPurpose] = useState('');
  const [location, setLocation] = useState('either');
  const [customProvider, setCustomProvider] = useState(false);
  const connections = useQuery({
    queryKey: ['connections', 'consent-picker'],
    queryFn: () => api.get<{ items: ConnectionDTO[] }>('/connections'),
    enabled: isOwner,
  });
  const services = connections.data?.items.filter(c => c.enabled) ?? [];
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
        setAdvanced(true); setError(new Error('到期时间格式无效'));
        return;
      }
      if (d.getTime() <= Date.now()) {
        setAdvanced(true); setError(new Error('到期时间必须晚于当前时间'));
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
      setCustomProvider(false);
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
    <div className="stack">
      <PageHeader
        title="授权同意"
        action={<div className="world-links"><SettingsLink to="/actions">操作记录</SettingsLink><SettingsLink to="/privacy">隐私与数据</SettingsLink></div>}
      />

      {isOwner ? (
        <Card className="stack">
          <ErrorText error={error} />
          <SettingsTabs label="授权设置" advanced={advanced} onChange={setAdvanced} />
          {advanced ? <>
            <p className="muted-sm">仅用于本次新授权。切回常规设置后确认范围并授予同意。</p>
            <div className="form-grid settings-fields">
              <Field label="保留范围">
                <Select value={retentionClass} onChange={(e) => setRetentionClass(e.target.value)}>
                  <option value="ephemeral">仅当次</option>
                  <option value="session">会话期间</option>
                  <option value="standard">标准保留</option>
                  <option value="user_managed">用户管理</option>
                </Select>
              </Field>
              <Field label="到期时间（可选，UTC 保存）" hint="留空表示不自动过期，可随时撤销">
                <Input type="datetime-local" value={expiresAt} onChange={(e) => setExpiresAt(e.target.value)} />
              </Field>
            </div>
            <Field label="限定服务商（可选）" hint="限定后只对所选连接生效，切换服务商需重新授权。">
              <Select aria-label="限定服务商" value={customProvider ? ':custom:' : providerId} onChange={e => {
                const custom = e.target.value === ':custom:';
                setCustomProvider(custom);
                setProviderId(custom ? '' : e.target.value);
              }}>
                <option value="">不限定服务商</option>
                {services.map(c => <option key={c.id} value={c.connectionKey}>{c.displayName}（{c.connectionKey}）</option>)}
                <option value=":custom:">手动填写服务商标识</option>
              </Select>
            </Field>
            {customProvider && <Field label="服务商标识">
              <Input value={providerId} onChange={e => setProviderId(e.target.value)} placeholder="请输入连接标识" />
            </Field>}
            <div><Button variant="secondary" onClick={() => setAdvanced(false)}>返回确认授权范围</Button></div>
          </> : <>
            <div className="form-grid consent-grid">
              {SCOPES.map((s) => (
                <label
                  key={s.value}
                  className={`check-card ${scopes.includes(s.value) ? 'active' : ''}`}
                >
                  <input
                    type="checkbox"
                    className="check-input"
                    checked={scopes.includes(s.value)}
                    onChange={() => toggle(s.value)}
                  />
                  <span>
                    <span className="block strong">{s.label}</span>
                    <span className="block muted-xs">{s.hint}</span>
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
              <Field label="处理位置">
                <Select value={location} onChange={(e) => setLocation(e.target.value)}>
                  <option value="local_only">仅本地</option>
                  <option value="approved_cloud">仅已批准云端</option>
                  <option value="either">本地或已批准云端</option>
                </Select>
              </Field>
            <div className="sub-card panel-head">
              <span className="muted-sm break-text">
                {retentionLabels[retentionClass]} · {expiresAt ? expiresAt.replace('T', ' ') + ' 到期' : '不自动过期'} · {providerId.trim()
                  ? '限定 ' + (services.find(c => c.connectionKey === providerId)?.displayName ?? providerId.trim())
                  : customProvider ? '请补全服务商标识' : '不限定服务商'}
              </span>
              <Button variant="ghost" onClick={() => setAdvanced(true)}>修改授权限制</Button>
            </div>
            <div className="inline-actions">
              <Button onClick={grant} loading={busy} disabled={customProvider ? !providerId.trim() : !!providerId && !services.some(c => c.connectionKey === providerId)}>
                授予同意
              </Button>
              <span className="muted-xs">已选择 {scopes.length} 项权限</span>
            </div>
          </>}
        </Card>
      ) : (
        <Card>
          <span data-testid="consents-readonly">成员只读：可查看当前授权状态，授予与撤回授权仅所有者可操作。</span>
        </Card>
      )}

      {list.isLoading ? (
        <Spinner />
      ) : list.data?.items?.length ? (
        <div className="stack-sm">
          {list.data.items.map((c) => (
            <Card key={c.id}>
              <div className="panel-head">
                <div className="row-main">
                  <div className="badge-row mb-1">
                    {c.scopes.map((s) => (
                      <Badge key={s} tone="blue">
                        {SCOPES.find((x) => x.value === s)?.label ?? s}
                      </Badge>
                    ))}
                    <StatusBadge status={c.active ? 'active' : 'revoked'} />
                  </div>
                  <p className="muted-sm">{c.purpose}</p>
                  <div className="muted-xs mt-1">
                    {{local_only:'仅本地',approved_cloud:'仅已批准云端',either:'本地或已批准云端'}[c.processingLocation] ?? c.processingLocation}
                    {' · '}{retentionLabels[c.retentionClass] ?? c.retentionClass}
                    {c.providerId ? ` · 服务商 ${services.find(s => s.connectionKey === c.providerId)?.displayName ?? c.providerId}` : ''} · 授权于{' '}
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
    <div className="sub-card">
      <div className="badge-row mb-1">
        <StatusBadge status={result.status} />
        {result.errorCode && <Badge tone="red">{result.errorCode}</Badge>}
        {result.retryable && <Badge tone="amber">可重试</Badge>}
        <span className="muted-xs">{formatDate(result.completedAt ?? result.startedAt)}</span>
      </div>
      {result.errorCode && (
        <div className="error-inline">错误码：{result.errorCode}</div>
      )}
      {Object.keys(result.outputSummary ?? {}).length > 0 && (
        <pre tabIndex={0} aria-label="执行输出摘要" className="code mt-1 max-h-40">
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
      <div className="panel-head">
        <div className="row-main">
          <div className="badge-row mb-1">
            <span className="strong">{a.toolName}</span>
            <StatusBadge status={a.state} />
            {decision && <Badge tone={decisionTone(decision)}>策略：{decision}</Badge>}
            <Badge>{a.impactLevel}</Badge>
          </div>
          {a.rationale && <p className="muted-sm mb-1">理由：{a.rationale}</p>}
          <pre tabIndex={0} aria-label="行动提案参数" className="code max-h-40">
            {JSON.stringify(a.arguments ?? {}, null, 2)}
          </pre>
          {a.decision && (
            <div className="muted-xs mt-2">
              <div>
                策略版本：{a.decision.policyVersion} · 参数哈希：
                <span className="mono">{a.argsHash?.slice(0, 12)}…</span>
              </div>
              {a.decision.reasons.length > 0 && (
                <ul className="bullet-list mt-1">
                  {a.decision.reasons.map((r, i) => (
                    <li key={i}>
                      <span className="mono">{r.code}</span>：{r.message}
                    </li>
                  ))}
                </ul>
              )}
              <div>过期时间：{formatDate(a.expiresAt)}</div>
            </div>
          )}
          {a.latestResult && <ResultBlock result={a.latestResult} />}
          {a.results && a.results.length > 1 && (
            <details className="muted-xs mt-2">
              <summary className="cursor-pointer">全部执行结果（{a.results.length}）</summary>
              <div className="stack-xs mt-1">
                {a.results.map((r) => (
                  <ResultBlock key={r.id} result={r} />
                ))}
              </div>
            </details>
          )}
          <div className="muted-xs mt-2">
            v{a.version} · {formatDate(a.createdAt)}
          </div>
        </div>
        <div className="action-buttons">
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
    <div className="stack">
      <PageHeader
        title="操作与授权"
        description="所有外部工具调用先经策略评估；高风险动作需确认参数哈希与版本，执行结果可审计、可幂等回放。"
      />

      <Card className="stack-sm">
        <ErrorText error={error} />
        <div className="form-grid">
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
            className="code-area"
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
        <div className="stack-sm">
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
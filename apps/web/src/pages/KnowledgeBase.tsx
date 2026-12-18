import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, uploadFormData } from '../api/client';
import { Badge, Button, Card, Empty, ErrorText, Field, Input, PageHeader, Select, Spinner, Textarea, formatDate } from '../components/ui';

type Tab = 'sources' | 'knowledge';

interface SourceRow {
  id: string;
  sourceType: string;
  sourceStatus: string;
  title?: string | null;
  canonicalUrl?: string | null;
  summary?: string | null;
  permittedExcerpt?: string | null;
  visibilityScope: string;
  retentionClass: string;
  lastError?: string | null;
  fetchedAt?: string | null;
  createdAt?: string | null;
}

interface KnowledgeRow {
  id: string;
  version: number;
  knowledgeType: string;
  statement: string;
  summary?: string | null;
  subject?: string | null;
  predicate?: string | null;
  domainTags: string[];
  epistemicStatus: string;
  confidence?: number | null;
  visibilityScope: string;
  evidenceCount?: number;
  independentSupportCount?: number;
  provenance?: { source?: string; processing?: string[]; epistemicStatus?: string };
  lastValidatedAt?: string | null;
  validationRuleVersion?: string | null;
  createdAt?: string | null;
}

const SOURCE_STATUS_LABEL: Record<string, string> = {
  available: '可用',
  collecting: '采集中',
  failed: '采集失败',
  unavailable: '不可用',
  restricted: '受限',
  deleted: '已删除',
};

const KNOWLEDGE_STATUS_LABEL: Record<string, string> = {
  candidate: '候选·未验证',
  supported: '有支持证据（未验证）',
  validated: '已验证事实',
  conflicted: '冲突中',
  superseded: '已被取代',
  retracted: '已撤回',
  archived: '已归档',
};

function knowledgeTone(status: string): 'gray' | 'green' | 'amber' | 'red' | 'blue' | 'violet' {
  if (status === 'supported') return 'blue';
  if (status === 'conflicted') return 'red';
  if (status === 'candidate') return 'amber';
  if (status === 'validated') return 'green';
  if (status === 'archived' || status === 'retracted' || status === 'superseded') return 'gray';
  return 'gray';
}

function sourceTone(status: string): 'gray' | 'green' | 'amber' | 'red' | 'blue' {
  if (status === 'available') return 'green';
  if (status === 'collecting') return 'amber';
  if (status === 'failed' || status === 'restricted') return 'red';
  return 'gray';
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export default function KnowledgeBase() {
  const [tab, setTab] = useState<Tab>('sources');
  return (
    <div className="space-y-5">
      <PageHeader
        title="知识与来源"
        description="只读采集外部来源 → 生成知识候选与证据 → 确定性验证 → 检索引用。supported 仅表示有支持证据，不等于已验证事实；MVP 不提供 validated 操作。"
      />
      <div className="flex gap-2 border-b pb-2">
        <Button variant={tab === 'sources' ? 'primary' : 'secondary'} onClick={() => setTab('sources')}>
          来源管理
        </Button>
        <Button variant={tab === 'knowledge' ? 'primary' : 'secondary'} onClick={() => setTab('knowledge')}>
          知识列表
        </Button>
      </div>
      {tab === 'sources' ? <SourcesTab /> : <KnowledgeTab />}
    </div>
  );
}

function SourcesTab() {
  const qc = useQueryClient();
  const [kind, setKind] = useState<'web' | 'file'>('web');
  const [url, setUrl] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState('');
  const [visibilityScope, setVisibilityScope] = useState<'user' | 'agent'>('user');
  const [retentionClass, setRetentionClass] = useState('standard');
  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const list = useQuery({
    queryKey: ['sources'],
    queryFn: () => api.get<{ items: SourceRow[] }>('/sources?limit=50'),
  });

  const submit = async () => {
    setActionError(null);
    setNotice(null);
    setSubmitting(true);
    try {
      let mediaId: string | undefined;
      if (kind === 'file') {
        if (!file) {
          setActionError('请先选择 TXT / Markdown / PDF / DOCX 文件');
          return;
        }
        const form = new FormData();
        form.append('file', file);
        const uploaded = await uploadFormData<{ media: { id: string } }>('/media?retentionClass=session', form);
        mediaId = uploaded.media.id;
      }
      const body =
        kind === 'web'
          ? { kind, url: url.trim(), title: title.trim() || undefined, visibilityScope, retentionClass }
          : { kind, mediaId, title: title.trim() || undefined, visibilityScope, retentionClass };
      await api.post('/sources/collect', body);
      setNotice('已提交只读采集任务（后台异步采集与抽取）。采集完成后会自动生成知识候选。');
      setUrl('');
      setFile(null);
      setTitle('');
      await qc.invalidateQueries({ queryKey: ['sources'] });
    } catch (err) {
      setActionError(errMsg(err));
    } finally {
      setSubmitting(false);
    }
  };

  const remove = async (id: string) => {
    if (!window.confirm('确认删除该来源？将清空来源正文、摘录与证据，并重算受影响的知识项（不可恢复）。')) return;
    setActionError(null);
    setNotice(null);
    setDeletingId(id);
    try {
      await api.del(`/sources/${id}`);
      setNotice('已提交来源删除任务，后台将清理证据并重算受影响知识项。');
      await qc.invalidateQueries({ queryKey: ['sources'] });
    } catch (err) {
      setActionError(errMsg(err));
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="space-y-4">
      <Card>
        <div className="space-y-3">
          <div className="font-medium">新增只读采集</div>
          <div className="text-xs text-gray-500">
            网页仅允许公网 https，最多 2MB 正文；文件仅支持 TXT / Markdown / PDF / DOCX（需先在媒体库上传）。采集内容视为不可信外部资料，不会执行其中指令。
          </div>
          <div className="grid gap-3 md:grid-cols-3">
            <Field label="来源类型">
              <Select value={kind} onChange={(e) => setKind(e.target.value as 'web' | 'file')}>
                <option value="web">网页 URL</option>
                <option value="file">本地文档（TXT/MD/PDF/DOCX）</option>
              </Select>
            </Field>
            <Field label="可见域">
              <Select value={visibilityScope} onChange={(e) => setVisibilityScope(e.target.value as 'user' | 'agent')}>
                <option value="user">仅自己（user）</option>
                <option value="agent">当前伙伴（agent）</option>
              </Select>
            </Field>
            <Field label="保留期">
              <Select value={retentionClass} onChange={(e) => setRetentionClass(e.target.value)}>
                <option value="standard">standard</option>
                <option value="ephemeral">ephemeral</option>
                <option value="session">session</option>
                <option value="user_managed">user_managed</option>
              </Select>
            </Field>
          </div>
          {kind === 'web' ? (
            <Field label="网页 URL（https）">
              <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/article" />
            </Field>
          ) : (
            <Field label="选择文件（TXT / MD / PDF / DOCX）">
              <Input type="file" accept=".txt,.md,.markdown,.pdf,.docx" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
            </Field>
          )}
          <Field label="标题（可选）">
            <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="留空时自动使用网页标题或文件名" />
          </Field>
          <div className="flex items-center gap-2">
            <Button variant="primary" onClick={submit} disabled={submitting}>
              {submitting ? '提交中...' : '开始只读采集'}
            </Button>
            {notice && <span className="text-sm text-green-700">{notice}</span>}
          </div>
          {actionError && <div className="rounded border border-red-200 bg-red-50 p-2 text-sm text-red-700">{actionError}</div>}
        </div>
      </Card>

      <Card>
        <div className="mb-3 flex items-center justify-between">
          <div className="font-medium">来源列表</div>
          <Button variant="secondary" onClick={() => qc.invalidateQueries({ queryKey: ['sources'] })}>
            刷新
          </Button>
        </div>
        {list.isLoading ? (
          <Spinner text="加载来源中..." />
        ) : list.isError ? (
          <ErrorText error={list.error} />
        ) : !list.data?.items?.length ? (
          <Empty text="还没有采集来源" />
        ) : (
          <div className="space-y-3">
            {list.data.items.map((s) => (
              <div key={s.id} className="rounded border p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Badge tone={sourceTone(s.sourceStatus)}>{SOURCE_STATUS_LABEL[s.sourceStatus] ?? s.sourceStatus}</Badge>
                    <span className="font-medium">{s.title || '未命名来源'}</span>
                    <span className="text-xs text-gray-500">
                      {s.sourceType} · {s.visibilityScope} · {s.retentionClass}
                    </span>
                  </div>
                  <Button variant="danger" disabled={deletingId === s.id} onClick={() => remove(s.id)}>
                    {deletingId === s.id ? '删除中...' : '删除来源'}
                  </Button>
                </div>
                {s.canonicalUrl && (
                  <div className="mt-1 break-all text-xs text-blue-700" title={s.canonicalUrl}>
                    {s.canonicalUrl}
                  </div>
                )}
                {s.summary && <div className="mt-2 text-sm text-gray-700">{s.summary}</div>}
                {s.permittedExcerpt && (
                  <div className="mt-1 rounded bg-gray-50 p-2 text-xs text-gray-600">摘录：{s.permittedExcerpt}</div>
                )}
                {s.lastError && s.sourceStatus === 'failed' && (
                  <div className="mt-2 text-xs text-red-700">失败原因：{s.lastError}</div>
                )}
                <div className="mt-1 text-xs text-gray-400">
                  ID: {s.id} · 采集时间：{formatDate(s.fetchedAt ?? s.createdAt ?? null)}
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}

function KnowledgeTab() {
  const qc = useQueryClient();
  const [status, setStatus] = useState('');
  const [type, setType] = useState('');
  const [visibilityScope, setVisibilityScope] = useState('');
  const [tag, setTag] = useState('');
  const [q, setQ] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reason, setReason] = useState('');

  const query = useMemo(() => {
    const p = new URLSearchParams();
    p.set('limit', '50');
    if (status) p.set('status', status);
    if (type) p.set('type', type);
    if (visibilityScope) p.set('visibilityScope', visibilityScope);
    if (tag.trim()) p.set('tag', tag.trim());
    if (q.trim()) p.set('q', q.trim());
    return p.toString();
  }, [status, type, visibilityScope, tag, q]);

  const list = useQuery({
    queryKey: ['knowledge', query],
    queryFn: () => api.get<{ items: KnowledgeRow[]; nextCursor: string | null }>(`/knowledge?${query}`),
  });
  const stats = useQuery({
    queryKey: ['knowledge-stats'],
    queryFn: () =>
      api.get<{ stats: { total: number; byStatus: Record<string, number>; sources: number; validatedFeatureEnabled: boolean } }>(
        '/knowledge/stats',
      ),
  });
  const detail = useQuery({
    queryKey: ['knowledge-detail', selectedId],
    queryFn: () =>
      api.get<{
        item: KnowledgeRow;
        evidence: Array<{
          id: string;
          externalSourceId: string;
          evidenceRole: string;
          excerptRef?: string | null;
          excerptHash?: string | null;
          locator?: string | null;
          independenceGroup?: string | null;
          source?: { id: string; title?: string | null; canonicalUrl?: string | null; sourceStatus?: string };
        }>;
        relations: Array<{ id: string; relationType: string; reason?: string | null; fromStatement: string; toStatement: string }>;
        contradictions: { supports: Array<Record<string, unknown>>; refutes: Array<Record<string, unknown>> } | null;
      }>(`/knowledge/${selectedId}`),
    enabled: !!selectedId,
  });

  const runAction = async (id: string, action: 'revalidate' | 'archive' | 'retract', expectedVersion: number) => {
    const label = action === 'revalidate' ? '重新验证' : action === 'archive' ? '归档' : '撤回';
    if (!window.confirm(`确认${label}该知识项？`)) return;
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      await api.post(`/knowledge/${id}/actions`, { action, expectedVersion, reason: reason.trim() || undefined });
      setNotice(`已${label}，版本已更新。`);
      setReason('');
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['knowledge'] }),
        qc.invalidateQueries({ queryKey: ['knowledge-stats'] }),
        qc.invalidateQueries({ queryKey: ['knowledge-detail', id] }),
      ]);
    } catch (err) {
      setActionError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="grid gap-3 md:grid-cols-4">
        <Card>
          <div className="text-xs text-gray-500">知识项总数</div>
          <div className="text-2xl font-semibold">{stats.data?.stats.total ?? 0}</div>
        </Card>
        <Card>
          <div className="text-xs text-gray-500">有支持证据（未验证）</div>
          <div className="text-2xl font-semibold">{stats.data?.stats.byStatus.supported ?? 0}</div>
        </Card>
        <Card>
          <div className="text-xs text-gray-500">冲突中</div>
          <div className="text-2xl font-semibold text-red-700">{stats.data?.stats.byStatus.conflicted ?? 0}</div>
        </Card>
        <Card>
          <div className="text-xs text-gray-500">外部来源</div>
          <div className="text-2xl font-semibold">{stats.data?.stats.sources ?? 0}</div>
        </Card>
      </div>
      <div className="rounded border border-amber-200 bg-amber-50 p-2 text-xs text-amber-800">
        注意：<b>supported ≠ 已验证事实</b>，仅表示存在支持证据；MVP 未开启自动验证，界面与 API 均不提供标记为 validated 的入口。冲突项会同时展示支持与反驳双方证据。
      </div>

      <Card>
        <div className="grid gap-3 md:grid-cols-5">
          <Field label="状态">
            <Select value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="">全部</option>
              <option value="candidate">候选·未验证</option>
              <option value="supported">有支持证据（未验证）</option>
              <option value="conflicted">冲突中</option>
              <option value="validated">已验证事实</option>
              <option value="superseded">已被取代</option>
              <option value="retracted">已撤回</option>
              <option value="archived">已归档</option>
            </Select>
          </Field>
          <Field label="类型">
            <Select value={type} onChange={(e) => setType(e.target.value)}>
              <option value="">全部</option>
              <option value="fact">事实 fact</option>
              <option value="concept">概念 concept</option>
              <option value="method">方法 method</option>
              <option value="procedure">流程 procedure</option>
              <option value="opinion">观点 opinion</option>
              <option value="hypothesis">假设 hypothesis</option>
            </Select>
          </Field>
          <Field label="可见域">
            <Select value={visibilityScope} onChange={(e) => setVisibilityScope(e.target.value)}>
              <option value="">全部</option>
              <option value="user">仅自己</option>
              <option value="agent">伙伴</option>
              <option value="tenant">租户</option>
              <option value="public">公开</option>
            </Select>
          </Field>
          <Field label="标签">
            <Input value={tag} onChange={(e) => setTag(e.target.value)} placeholder="domain tag" />
          </Field>
          <Field label="关键词">
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索陈述/摘要" />
          </Field>
        </div>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <div className="mb-3 font-medium">知识列表</div>
          {list.isLoading ? (
            <Spinner text="加载知识中..." />
          ) : list.isError ? (
            <ErrorText error={list.error} />
          ) : !list.data?.items?.length ? (
            <Empty text="暂无知识项；请先在来源管理采集网页或文档" />
          ) : (
            <div className="space-y-2">
              {list.data.items.map((k) => (
                <button
                  key={k.id}
                  type="button"
                  onClick={() => {
                    setSelectedId(k.id);
                    setActionError(null);
                    setNotice(null);
                  }}
                  className={`block w-full rounded border p-3 text-left transition ${
                    selectedId === k.id ? 'border-blue-500 bg-blue-50' : 'hover:bg-gray-50'
                  }`}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={knowledgeTone(k.epistemicStatus)}>
                      {KNOWLEDGE_STATUS_LABEL[k.epistemicStatus] ?? k.epistemicStatus}
                    </Badge>
                    <span className="text-xs text-gray-500">{k.knowledgeType}</span>
                    {k.domainTags?.map((t) => (
                      <span key={t} className="rounded bg-gray-100 px-1 text-xs text-gray-600">
                        #{t}
                      </span>
                    ))}
                  </div>
                  <div className="mt-1 line-clamp-2 text-sm">{k.statement}</div>
                  <div className="mt-1 text-xs text-gray-400">
                    证据 {k.evidenceCount ?? 0} · 独立支持组 {k.independentSupportCount ?? 0} · 版本 v{k.version}
                  </div>
                </button>
              ))}
            </div>
          )}
        </Card>

        <Card>
          <div className="mb-3 font-medium">知识详情</div>
          {!selectedId ? (
            <Empty text="点击左侧知识项查看证据与操作" />
          ) : detail.isLoading ? (
            <Spinner text="加载详情中..." />
          ) : detail.isError ? (
            <ErrorText error={detail.error} />
          ) : detail.data ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={knowledgeTone(detail.data.item.epistemicStatus)}>
                  {KNOWLEDGE_STATUS_LABEL[detail.data.item.epistemicStatus] ?? detail.data.item.epistemicStatus}
                </Badge>
                <span className="text-xs text-gray-500">
                  版本 v{detail.data.item.version} · 置信度 {detail.data.item.confidence ?? '—'} · 可见域 {detail.data.item.visibilityScope}
                </span>
              </div>
              <div className="text-sm font-medium">{detail.data.item.statement}</div>
              {detail.data.item.summary && <div className="text-sm text-gray-600">{detail.data.item.summary}</div>}
              <div className="text-xs text-gray-500">
                来源轴：{detail.data.item.provenance?.source ?? '—'} · 处理：
                {(detail.data.item.provenance?.processing ?? []).join('/') || '—'} · 认知：{detail.data.item.provenance?.epistemicStatus ?? '—'}
                {detail.data.item.validationRuleVersion && ` · 规则 ${detail.data.item.validationRuleVersion}`}
                {detail.data.item.lastValidatedAt && ` · 最近验证 ${formatDate(detail.data.item.lastValidatedAt)}`}
              </div>

              {detail.data.contradictions && (
                <div className="rounded border border-red-200 bg-red-50 p-2">
                  <div className="mb-1 text-sm font-medium text-red-800">冲突证据（成对展示）</div>
                  <div className="grid gap-2 md:grid-cols-2">
                    <div>
                      <div className="text-xs font-medium text-green-700">支持（{detail.data.contradictions.supports.length}）</div>
                      {detail.data.contradictions.supports.map((e) => (
                        <div key={String(e.id)} className="mt-1 text-xs text-gray-700">
                          {String(e.excerptRef ?? '（无摘录）')}
                        </div>
                      ))}
                    </div>
                    <div>
                      <div className="text-xs font-medium text-red-700">反驳（{detail.data.contradictions.refutes.length}）</div>
                      {detail.data.contradictions.refutes.map((e) => (
                        <div key={String(e.id)} className="mt-1 text-xs text-gray-700">
                          {String(e.excerptRef ?? '（无摘录）')}
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              )}

              <div>
                <div className="mb-1 text-sm font-medium">证据（{detail.data.evidence.length}）</div>
                <div className="space-y-2">
                  {detail.data.evidence.map((e) => (
                    <div key={e.id} className="rounded border p-2 text-xs">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge tone={e.evidenceRole === 'refutes' ? 'red' : e.evidenceRole === 'supports' ? 'green' : 'gray'}>
                          {e.evidenceRole}
                        </Badge>
                        <span className="text-gray-600">{e.source?.title || e.source?.canonicalUrl || e.externalSourceId}</span>
                        {e.source?.sourceStatus && <span className="text-gray-400">[{e.source.sourceStatus}]</span>}
                      </div>
                      {e.excerptRef && <div className="mt-1 text-gray-700">摘录：{e.excerptRef}</div>}
                      <div className="mt-1 break-all text-gray-400">
                        定位：{e.locator ?? '—'} · 独立性组：{e.independenceGroup ?? '—'} · 摘录哈希：{e.excerptHash ?? '—'}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {detail.data.relations.length > 0 && (
                <div>
                  <div className="mb-1 text-sm font-medium">关系</div>
                  <div className="space-y-1 text-xs">
                    {detail.data.relations.map((r) => (
                      <div key={r.id} className="rounded border p-2">
                        <Badge tone="violet">{r.relationType}</Badge> {r.fromStatement} → {r.toStatement}
                        {r.reason && <div className="text-gray-500">原因：{r.reason}</div>}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <Field label="操作原因（可选）">
                <Textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} placeholder="例如：来源已过时 / 重新核验" />
              </Field>
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={() => runAction(detail.data.item.id, 'revalidate', detail.data.item.version)}
                >
                  重新验证
                </Button>
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={() => runAction(detail.data.item.id, 'archive', detail.data.item.version)}
                >
                  归档
                </Button>
                <Button
                  variant="danger"
                  disabled={busy}
                  onClick={() => runAction(detail.data.item.id, 'retract', detail.data.item.version)}
                >
                  撤回
                </Button>
                <span className="self-center text-xs text-gray-400">不提供“标记为已验证事实”按钮（MVP 禁止 validated）</span>
              </div>
              {notice && <div className="rounded bg-green-50 p-2 text-sm text-green-700">{notice}</div>}
              {actionError && <div className="rounded bg-red-50 p-2 text-sm text-red-700">{actionError}</div>}
            </div>
          ) : null}
        </Card>
      </div>
    </div>
  );
}
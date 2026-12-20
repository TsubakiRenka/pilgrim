import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, postSse, uploadFormData, ApiError } from '../api/client';
import { useAuth } from '../auth/auth';
import { Badge, Button, Empty, Spinner, StatusBadge } from '../components/ui';

interface Conversation {
  id: string;
  title: string;
  updatedAt?: string;
}
interface MessageAttachment {
  mediaId: string;
  mimeType: string;
  kind: string;
  sizeBytes?: number;
  url?: string;
  durationMs?: number;
}
interface CitationItem {
  citationIndex: number;
  knowledgeId: string;
  evidenceId: string;
  sourceId: string;
  sourceTitle: string | null;
  sourceType: string;
  locator: string | null;
  role: 'support' | 'refute';
  knowledgeStatus: 'supported' | 'validated' | 'conflicted';
  statement: string;
  sourceUrl: string | null;
}
interface Message {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  meta?: Record<string, unknown>;
  citations?: CitationItem[];
  citationInvalidated?: boolean;
  createdAt?: string;
}
interface UploadedMedia {
  mediaId: string;
  kind: string;
  mimeType: string;
  name: string;
  previewUrl?: string;
}
interface ConversationPayload {
  conversation: Conversation;
  messages: Message[];
  nextCursor?: string | null;
}
interface ActionProposalNotice {
  actionRequestId?: string;
  toolName: string;
  state?: string;
  decision?: string;
  rejected?: boolean;
  reasons?: { code: string; message: string }[];
  code?: string;
  message?: string;
}

const EXPRESSION_EMOJI: Record<string, string> = {
  happy: '😊',
  smile: '🙂',
  sad: '😢',
  thinking: '🤔',
  surprised: '😮',
  apologetic: '🙇',
  calm: '😌',
  excited: '✨',
};
const EXPRESSION_LABEL: Record<string, string> = {
  happy: '开心',
  smile: '微笑',
  sad: '难过',
  thinking: '思考',
  surprised: '惊讶',
  apologetic: '抱歉',
  calm: '平静',
  excited: '兴奋',
};

function newClientMessageId() {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID();
  }
  return `c-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export default function Chat() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { me } = useAuth();
  const agentId = me?.agent?.id ?? null;
  const [draft, setDraft] = useState('');
  const [streaming, setStreaming] = useState('');
  const [pendingUser, setPendingUser] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [proposals, setProposals] = useState<ActionProposalNotice[]>([]);
  const [expressionEffect, setExpressionEffect] = useState<{ id: string; expression: string } | null>(null);
  // Phase 6：轮询最近成功的 expression.play 动作结果，在 Web UI 显示伙伴表情/状态。
  const expressionEffects = useQuery({
    queryKey: ['expression-effects', agentId],
    enabled: !!agentId,
    retry: false,
    refetchInterval: 8000,
    queryFn: () =>
      api.get<{ items: { id: string; outputSummary?: { expression?: string } | null; output_summary?: { expression?: string } | null }[] }>(
        '/actions/effects/latest?limit=1',
      ),
  });
  const latestEffect = expressionEffects.data?.items?.[expressionEffects.data.items.length - 1];
  const latestEffectExpr = latestEffect?.outputSummary?.expression ?? latestEffect?.output_summary?.expression ?? '';
  useEffect(() => {
    if (!latestEffect?.id || !latestEffectExpr) return;
    setExpressionEffect({ id: latestEffect.id, expression: latestEffectExpr });
    const t = window.setTimeout(() => setExpressionEffect(null), 6000);
    return () => window.clearTimeout(t);
  }, [latestEffect?.id, latestEffectExpr]);
  const [attached, setAttached] = useState<UploadedMedia[]>([]);
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pendingCmidRef = useRef<string | null>(null);
  const pendingConvRef = useRef<string | null>(null);
  const pendingContentRef = useRef<string | null>(null);

  useEffect(() => {
    if (me && !agentId) navigate('/partners?onboarding=1', { replace: true });
  }, [me, agentId, navigate]);

  // 单伙伴单对话（F-12：使用设计对齐的嵌套路径 /api/agents/:agentId/conversation）。
  const convQuery = useQuery({
    queryKey: ['conversation', agentId],
    enabled: !!agentId,
    queryFn: () => api.get<ConversationPayload>(`/agents/${agentId}/conversation`),
  });

  const conversationId = convQuery.data?.conversation?.id ?? null;

  useEffect(() => {
    if (convQuery.error instanceof ApiError && convQuery.error.code === 'PARTNER_REQUIRED') {
      navigate('/partners?onboarding=1', { replace: true });
    }
  }, [convQuery.error, navigate]);

  useEffect(() => {
    if (pendingConvRef.current && pendingConvRef.current !== conversationId) {
      pendingCmidRef.current = null;
      pendingConvRef.current = null;
      pendingContentRef.current = null;
    }
  }, [conversationId]);

  const items = convQuery.data?.messages ?? [];

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [items, streaming, pendingUser, proposals]);

  useEffect(() => {
    if (!convQuery.data) return;
    const latestIso = new Date().toISOString();
    try {
      window.localStorage.setItem('companion:proactive-seen', latestIso);
    } catch {
      /* 忽略隐私模式/配额异常 */
    }
    qc.invalidateQueries({ queryKey: ['proactive-latest'] });
  }, [convQuery.data, conversationId, qc]);

  const refreshConversation = async () => {
    await qc.invalidateQueries({ queryKey: ['conversation', agentId] });
  };

  const uploadFiles = async (files: FileList | null) => {
    if (!files || files.length === 0 || !conversationId) return;
    const remaining = 4 - attached.length;
    if (remaining <= 0) {
      setSendError('一条消息最多携带 4 个附件');
      return;
    }
    const picked = Array.from(files).slice(0, remaining);
    if (files.length > remaining) setSendError(`最多 4 个附件，已忽略多余的 ${files.length - remaining} 个文件`);
    setUploading(true);
    try {
      for (const file of picked) {
        const form = new FormData();
        form.append('file', file, file.name);
        const res = await uploadFormData<{ media: { mediaId: string; kind: string; mimeType: string } }>(
          `/media?retentionClass=session&conversationId=${encodeURIComponent(conversationId)}`,
          form,
        );
        const m = res.media;
        setAttached((cur) => [
          ...cur,
          {
            mediaId: m.mediaId,
            kind: m.kind,
            mimeType: m.mimeType,
            name: file.name,
            previewUrl: m.kind === 'image' ? URL.createObjectURL(file) : undefined,
          },
        ]);
      }
    } catch (err) {
      const code = err instanceof ApiError ? err.code : '';
      if (code === 'MEDIA_TOO_LARGE') setSendError('附件超过大小或时长限制（图片≤10MB，音频≤25MB且≤60秒，文件≤20MB）。');
      else if (code === 'MEDIA_UNSUPPORTED') setSendError('不支持的文件类型（仅 jpeg/png/webp/gif、m4a/wav/mp3/ogg、pdf/txt/md/docx）。');
      else setSendError(err instanceof Error ? err.message : '附件上传失败');
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const removeAttachment = (mediaId: string) => {
    setAttached((cur) => {
      const hit = cur.find((a) => a.mediaId === mediaId);
      if (hit?.previewUrl) URL.revokeObjectURL(hit.previewUrl);
      return cur.filter((a) => a.mediaId !== mediaId);
    });
  };

  const mediaIdsKey = attached.map((a) => a.mediaId).join(',');
  const send = async () => {
    const content = draft.trim();
    if ((!content && attached.length === 0) || !conversationId || busy || uploading) return;
    const pendingKey = `${content}|${mediaIdsKey}`;
    if (
      !pendingCmidRef.current ||
      pendingConvRef.current !== conversationId ||
      pendingContentRef.current !== pendingKey
    ) {
      pendingCmidRef.current = newClientMessageId();
      pendingConvRef.current = conversationId;
      pendingContentRef.current = pendingKey;
    }
    const cmid = pendingCmidRef.current;
    const mediaIds = attached.map((a) => a.mediaId);
    setDraft('');
    setSendError(null);
    setProposals([]);
    setPendingUser(content || (attached.some((a) => a.kind === 'image') ? '发送了图片附件' : '发送了语音/文件附件'));
    setStreaming('');
    setBusy(true);
    try {
      const finalData = await postSse(
        `/agents/${agentId}/conversation/messages`,
        { content, clientMessageId: cmid, ...(mediaIds.length ? { mediaIds } : {}) },
        {
          onEvent: (event, data) => {
            if (event === 'delta' && data?.text) {
              setStreaming((s) => s + data.text);
            } else if (event === 'action_proposal' && data) {
              setProposals((cur) => [...cur, data as ActionProposalNotice]);
            } else if (event === 'media_observation' && data?.failures?.length) {
              setSendError(
                `部分附件未能理解：${(data.failures as { message?: string }[]).map((f) => f.message).filter(Boolean).join('；')}`,
              );
            }
          },
        },
      );
      const stopped = finalData?.cancelled === true || finalData?.reason === 'user_stopped';
      if (stopped) {
        setSendError('已停止生成，本轮回复未保存；再次发送将重试同一消息。');
        setDraft(content);
      } else {
        pendingCmidRef.current = null;
        pendingConvRef.current = null;
        pendingContentRef.current = null;
        for (const a of attached) if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
        setAttached([]);
      }
      await refreshConversation();
    } catch (err) {
      const code = err instanceof ApiError ? err.code : '';
      if (code === 'CONSENT_REQUIRED') {
        setSendError('尚未授予模型调用同意，请先到「授权同意」页开启云端/本地模型处理权限。');
      } else if (code === 'PARTNER_REQUIRED') {
        navigate('/partners?onboarding=1', { replace: true });
      } else if (code === 'IDEMPOTENCY_CONFLICT') {
        pendingCmidRef.current = null;
        pendingConvRef.current = null;
        pendingContentRef.current = null;
        setSendError('重复的消息标识冲突，请重新发送。');
      } else {
        setSendError(err instanceof Error ? err.message : '发送失败，请重试');
      }
      setDraft(content);
      await refreshConversation();
    } finally {
      setBusy(false);
      setStopping(false);
      setPendingUser(null);
      setStreaming('');
    }
  };

  const stop = async () => {
    if (!conversationId || !busy || stopping) return;
    setStopping(true);
    try {
      await api.post(`/agents/${agentId}/conversation/stop`);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : '停止生成失败');
      setStopping(false);
    }
  };

  if (me && !agentId) {
    return <Empty text="还没有伙伴，正在前往创建…" />;
  }

  return (
    <div className="flex h-[calc(100dvh-8.5rem)] flex-col rounded-xl border border-slate-200 bg-white md:h-[calc(100dvh-5.5rem)]">
      <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
        <div className="flex items-center gap-2 text-sm">
          <span className="font-medium text-slate-700">{me?.agent?.name ?? '对话'}</span>
          {me?.agent?.tagline && <span className="text-xs text-slate-600">{me.agent.tagline}</span>}
          <Badge tone="blue">专属单对话</Badge>
        </div>
        <div className="flex gap-3 text-xs">
          {expressionEffect && (
            <span
              aria-live="polite"
              className="rounded-full border border-indigo-100 bg-indigo-50 px-2.5 py-1 text-indigo-700"
              title="伙伴表情状态（expression.play）"
            >
              {EXPRESSION_EMOJI[expressionEffect.expression] ?? '🙂'} {EXPRESSION_LABEL[expressionEffect.expression] ?? expressionEffect.expression}
            </span>
          )}
          <Link to="/partners" className="text-indigo-600 hover:underline">
            人设卡与记忆卡
          </Link>
        </div>
      </div>

      <div ref={scrollRef} className="flex-1 space-y-4 overflow-y-auto px-4 py-5">
        {convQuery.isLoading ? (
          <Spinner text="加载历史消息…" />
        ) : convQuery.isError ? (
          <Empty text="对话加载失败，请刷新重试" />
        ) : items.length === 0 && !pendingUser && !streaming ? (
          <Empty text="和你的伙伴开始第一句对话吧" />
        ) : (
          <>
            {items.map((m) => (
              <MessageBubble
                key={m.id}
                id={m.id}
                role={m.role}
                content={m.content}
                attachments={Array.isArray(m.meta?.attachments) ? (m.meta!.attachments as MessageAttachment[]) : []}
                hasObservation={Array.isArray(m.meta?.observationRefs) && (m.meta!.observationRefs as unknown[]).length > 0}
                proactive={m.meta?.proactive === true}
                citations={m.role === 'assistant' ? (m.citations ?? []) : []}
                citationInvalidated={
                  m.role === 'assistant' &&
                  (m.citationInvalidated === true || Boolean(m.meta?.citationInvalidatedAt))
                }
              />
            ))}
            {pendingUser && <MessageBubble role="user" content={pendingUser} />}
            {streaming && <MessageBubble role="assistant" content={streaming} streaming />}
            {busy && !streaming && <div className="text-xs text-slate-600">伙伴正在思考…</div>}
            {proposals.length > 0 && (
              <div className="space-y-2 rounded-xl border border-indigo-100 bg-indigo-50/60 p-3">
                <div className="text-xs font-medium text-indigo-700">
                  本轮回复包含行动提案（需在行动网关确认/执行）：
                </div>
                {proposals.map((p, i) => (
                  <div key={i} className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="font-mono text-slate-700">{p.toolName}</span>
                    {p.rejected ? (
                      <>
                        <Badge tone="red">已拒绝</Badge>
                        <span className="text-rose-600">{[p.code, p.message].filter(Boolean).join('：')}</span>
                      </>
                    ) : (
                      <>
                        {p.state && <StatusBadge status={p.state} />}
                        {p.decision && <Badge tone="amber">{p.decision}</Badge>}
                      </>
                    )}
                    <Link to="/actions" className="text-indigo-600 underline">
                      前往行动网关
                    </Link>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>

      {sendError && (
        <div className="mx-4 mb-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
          {sendError}
        </div>
      )}

      <div className="border-t border-slate-100 p-3">
        {attached.length > 0 && (
          <div className="mb-2 flex flex-wrap gap-2">
            {attached.map((a) => (
              <div key={a.mediaId} className="flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-xs">
                {a.kind === 'image' && a.previewUrl ? (
                  <img src={a.previewUrl} alt={a.name} className="h-10 w-10 rounded object-cover" />
                ) : (
                  <span>{a.kind === 'audio' ? '🎵' : '📎'}</span>
                )}
                <span className="max-w-[140px] truncate text-slate-600">{a.name}</span>
                <button
                  type="button"
                  onClick={() => removeAttachment(a.mediaId)}
                  className="text-slate-600 hover:text-rose-600"
                  aria-label={`移除附件 ${a.name}`}
                >
                  ✕
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="flex items-end gap-2">
          <input
            ref={fileInputRef}
            type="file"
            className="hidden"
            accept="image/jpeg,image/png,image/webp,image/gif,audio/mpeg,audio/wav,audio/mp4,audio/ogg,.m4a,.mp3,.wav,.ogg,.pdf,.txt,.md,.docx"
            multiple
            onChange={(e) => void uploadFiles(e.target.files)}
          />
          <button
            type="button"
            className="flex h-[44px] w-[44px] shrink-0 items-center justify-center rounded-lg border border-slate-300 text-lg text-slate-600 hover:bg-slate-50 disabled:opacity-50"
            title="添加图片 / 语音 / 文件（最多 4 个）"
            aria-label="添加附件"
            disabled={!conversationId || busy || uploading || attached.length >= 4}
            onClick={() => fileInputRef.current?.click()}
          >
            {uploading ? '…' : '📎'}
          </button>
          <textarea
            aria-label="输入消息"
            className="max-h-32 min-h-[44px] flex-1 resize-none rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100"
            placeholder={conversationId ? '输入消息，Enter 发送，Shift+Enter 换行（可附带图片/语音）' : '正在准备对话…'}
            value={draft}
            disabled={!conversationId}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
          />
          {busy ? (
            <Button variant="secondary" onClick={stop} loading={stopping}>
              停止
            </Button>
          ) : (
            <Button onClick={send} disabled={(!draft.trim() && attached.length === 0) || !conversationId || uploading}>
              发送
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

function MessageBubble({
  id,
  role,
  content,
  streaming,
  proactive,
  attachments,
  hasObservation,
  citations,
  citationInvalidated,
}: {
  id?: string;
  role: string;
  content: string;
  streaming?: boolean;
  proactive?: boolean;
  attachments?: MessageAttachment[];
  hasObservation?: boolean;
  citations?: CitationItem[];
  citationInvalidated?: boolean;
}) {
  const isUser = role === 'user';
  const [ttsBusy, setTtsBusy] = useState(false);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [ttsError, setTtsError] = useState<string | null>(null);
  const [feedbackBusy, setFeedbackBusy] = useState(false);
  const [feedbackDone, setFeedbackDone] = useState<string | null>(null);

  const sendFeedback = async (signal: 'positive' | 'negative' | 'correction' | 'preference') => {
    if (!id || feedbackBusy) return;
    let note: string | undefined;
    if (signal === 'correction') {
      const input = window.prompt('请填写纠正说明（可选，将脱敏后作为候选记忆，不会写入知识库）');
      if (input === null) return;
      note = input.trim() || undefined;
    }
    setFeedbackBusy(true);
    try {
      await api.post(`/messages/${id}/feedback`, { signal, ...(note ? { note } : {}) });
      setFeedbackDone(signal);
    } catch (err) {
      setTtsError(err instanceof Error ? err.message : '反馈提交失败');
    } finally {
      setFeedbackBusy(false);
    }
  };

  const speak = async () => {
    if (!id || ttsBusy) return;
    setTtsBusy(true);
    setTtsError(null);
    try {
      const proposed = await api.post<{
        request: { id: string; state: string; argsHash?: string; version?: number };
        policy: { decision: string };
      }>(
        '/actions/proposals',
        {
          toolName: 'voice.speak',
          arguments: { text: content.slice(0, 5000), messageId: id },
          rationale: '用户明确点击消息气泡的朗读按钮',
        },
      );
      if (proposed.request.state === 'denied') {
        setTtsError('策略拒绝了朗读请求');
        return;
      }
      let actionId = proposed.request.id;
      if (proposed.request.state === 'proposed') {
        const confirmed = await api.post<{ request: { id: string; state: string }; argsHash: string; expectedVersion: number }>(
          `/actions/${actionId}/confirm`,
          { argsHash: proposed.request.argsHash ?? '', expectedVersion: proposed.request.version ?? 1 },
        );
        if (confirmed?.request?.id) actionId = confirmed.request.id;
      }
      const executed = await api.post<{
        result?: { status?: string; outputSummary?: { summary?: { mediaId?: string }; mediaId?: string }; errorCode?: string };
      }>(`/actions/${actionId}/execute`, {}, { 'Idempotency-Key': `tts-${id}-${Date.now()}` });
      const mediaId =
        executed.result?.outputSummary?.summary?.mediaId ?? executed.result?.outputSummary?.mediaId ?? null;
      if (executed.result?.status === 'succeeded' && mediaId) {
        setAudioUrl(`/api/media/${mediaId}`);
      } else {
        setTtsError(executed.result?.errorCode ? `语音生成失败（${executed.result.errorCode}）` : '语音生成失败，请检查语音能力连接');
      }
    } catch (err) {
      setTtsError(err instanceof Error ? err.message : '朗读失败');
    } finally {
      setTtsBusy(false);
    }
  };

  return (
    <div className={`flex ${isUser ? 'justify-end' : 'justify-start'}`}>
      <div
        className={`max-w-[80%] whitespace-pre-wrap break-words rounded-2xl px-4 py-2.5 text-sm leading-relaxed ${
          isUser
            ? 'rounded-br-sm bg-indigo-600 text-white'
            : 'rounded-bl-sm bg-slate-100 text-slate-800'
        }`}
      >
        {proactive && (
          <div className="mb-1">
            <Badge tone="violet">主动关心</Badge>
          </div>
        )}
        {hasObservation && (
          <div className="mb-1">
            <Badge tone="amber">含模型推断观察（非事实）</Badge>
          </div>
        )}
        {attachments && attachments.length > 0 && (
          <div className="mb-2 space-y-1.5">
            {attachments.map((a) => (
              <div key={a.mediaId}>
                {a.kind === 'image' ? (
                  <a href={`/api/media/${a.mediaId}`} target="_blank" rel="noreferrer">
                    <img
                      src={`/api/media/${a.mediaId}`}
                      alt="用户上传的图片"
                      className="max-h-56 max-w-full rounded-lg border border-white/20 object-contain"
                    />
                  </a>
                ) : a.kind === 'audio' ? (
                  <audio controls src={`/api/media/${a.mediaId}`} className="max-w-full" />
                ) : (
                  <a
                    href={`/api/media/${a.mediaId}`}
                    target="_blank"
                    rel="noreferrer"
                    className="underline underline-offset-2"
                  >
                    📎 查看附件
                  </a>
                )}
              </div>
            ))}
          </div>
        )}
        {content}
        {streaming && <span className="ml-0.5 inline-block animate-pulse">▍</span>}
        {!isUser && role === 'assistant' && citationInvalidated && !streaming && (
          <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-xs text-amber-800">
            参考来源已失效，原引用不再展示，请重新核验相关内容。
          </div>
        )}
        {!isUser && role === 'assistant' && !citationInvalidated && citations && citations.length > 0 && !streaming && (
          <details className="mt-2 rounded-lg border border-slate-200 bg-white/70 px-2.5 py-1.5 text-xs text-slate-700">
            <summary className="cursor-pointer font-medium text-slate-700">参考来源（{citations.length}）</summary>
            <ol className="mt-1.5 space-y-1.5">
              {citations.map((c) => {
                const safeUrl =
                  c.sourceUrl && /^https?:\/\//i.test(c.sourceUrl) ? c.sourceUrl : null;
                return (
                  <li key={`${c.citationIndex}-${c.evidenceId}`} className="leading-snug">
                    <span className="mr-1 text-slate-500">[{c.citationIndex}]</span>
                    <Badge tone={c.role === 'support' ? 'green' : 'red'}>
                      {c.role === 'support' ? '支持' : '反驳'}
                    </Badge>{' '}
                    <Badge tone={c.knowledgeStatus === 'conflicted' ? 'amber' : 'blue'}>{c.knowledgeStatus}</Badge>{' '}
                    {safeUrl ? (
                      <a href={safeUrl} target="_blank" rel="noreferrer noopener" className="text-indigo-600 underline">
                        {c.sourceTitle || c.sourceType || '来源'}
                      </a>
                    ) : (
                      <span className="font-medium">{c.sourceTitle || c.sourceType || '来源'}</span>
                    )}
                    {c.locator && <span className="ml-1 text-slate-500">（{c.locator}）</span>}
                    <div className="mt-0.5 text-slate-600">{c.statement}</div>
                  </li>
                );
              })}
            </ol>
          </details>
        )}
        {!isUser && role === 'assistant' && id && !streaming && content.trim() && (
          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs">
            <button
              type="button"
              onClick={() => void speak()}
              disabled={ttsBusy}
              className="rounded border border-slate-300 px-1.5 py-0.5 text-slate-600 hover:bg-white disabled:opacity-50"
            >
              {ttsBusy ? '生成语音…' : '🔊 朗读'}
            </button>
            <button
              type="button"
              disabled={feedbackBusy}
              onClick={() => void sendFeedback('positive')}
              className="rounded border border-slate-300 px-1.5 py-0.5 text-slate-600 hover:bg-white disabled:opacity-50"
              title="这条回复有帮助"
            >
              👍
            </button>
            <button
              type="button"
              disabled={feedbackBusy}
              onClick={() => void sendFeedback('negative')}
              className="rounded border border-slate-300 px-1.5 py-0.5 text-slate-600 hover:bg-white disabled:opacity-50"
              title="这条回复不满意"
            >
              👎
            </button>
            <button
              type="button"
              disabled={feedbackBusy}
              onClick={() => void sendFeedback('correction')}
              className="rounded border border-slate-300 px-1.5 py-0.5 text-slate-600 hover:bg-white disabled:opacity-50"
              title="纠正这条回复"
            >
              ✏️ 纠正
            </button>
            {feedbackDone && <span className="text-emerald-700">反馈已记录，待后台映射为候选记忆</span>}
            {ttsError && <span className="text-rose-600">{ttsError}</span>}
            {audioUrl && <audio controls autoPlay src={audioUrl} className="h-8 max-w-[220px]" />}
          </div>
        )}
      </div>
    </div>
  );
}
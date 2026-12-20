import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, postSse, uploadFormData, ApiError } from '../api/client';
import { useAuth } from '../auth/auth';
import { Badge, Button, Empty, Spinner, StatusBadge } from '../components/ui';
import { MediaCapturePanel } from '../components/MediaCapturePanel';
import { MediaSessionPanel } from '../components/MediaSessionPanel';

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
interface ProactiveContext {
  version: number;
  whyNow: string;
  source: { type: string; id: string | null; label: string };
  topicKey: string;
  topicLabel: string;
  shareKind?: string;
}
interface Message {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  meta?: Record<string, unknown>;
  proactiveContext?: ProactiveContext | null;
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
  const [speakingMeta, setSpeakingMeta] = useState<{ sessionId: string; turnId: string; epoch: number } | null>(null);
  const expressionSyncQueueRef = useRef<Promise<void>>(Promise.resolve());
  // Phase 6：轮询最近成功的 expression.play 动作结果，在 Web UI 显示伙伴表情/状态。
  const expressionEffects = useQuery({
    queryKey: ['expression-effects', agentId],
    enabled: !!agentId,
    retry: false,
    refetchInterval: 8000,
    queryFn: () =>
      api.get<{
        items: {
          id: string;
          outputSummary?: { expression?: string; summary?: { outputSummary?: { expression?: string } } } | null;
          output_summary?: { expression?: string; summary?: { outputSummary?: { expression?: string } } } | null;
        }[];
      }>('/actions/effects/latest?limit=1'),
  });
  const latestEffect = expressionEffects.data?.items?.[expressionEffects.data.items.length - 1];
  const latestEffectExpr =
    latestEffect?.outputSummary?.expression ??
    latestEffect?.outputSummary?.summary?.outputSummary?.expression ??
    latestEffect?.output_summary?.expression ??
    latestEffect?.output_summary?.summary?.outputSummary?.expression ??
    '';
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

  // 语音播放与表情/说话状态同步：复用现有 expression.play 动作，不引入角色动画或音素级口型。
  const syncExpressionPlay = (expression: 'happy' | 'calm') => {
    setExpressionEffect({ id: `speaking-${expression}-${Date.now()}`, expression });
    expressionSyncQueueRef.current = expressionSyncQueueRef.current.then(async () => {
      try {
        const proposed = await api.post<{
          request: { id: string; state: string; argsHash?: string; version?: number };
          policy: { decision: string };
        }>('/actions/proposals', {
          toolName: 'expression.play',
          arguments: {
            expression,
            intensity: expression === 'happy' ? 0.8 : 0.4,
            durationMs: 4000,
          },
          rationale: '语音播放与表情/说话状态同步',
        });
        if (proposed.request.state === 'denied') return;
        let actionId = proposed.request.id;
        if (proposed.request.state === 'proposed') {
          const confirmed = await api.post<{ request?: { id?: string } }>(`/actions/${actionId}/confirm`, {
            argsHash: proposed.request.argsHash ?? '',
            expectedVersion: proposed.request.version ?? 1,
          });
          if (confirmed?.request?.id) actionId = confirmed.request.id;
        }
        await api.post(`/actions/${actionId}/execute`, {}, { 'Idempotency-Key': `expression-${actionId}` });
        await qc.invalidateQueries({ queryKey: ['expression-effects', agentId] });
      } catch {
        /* 表情同步失败不阻断语音播放/停播 */
      }
    });
  };

  const handleVoiceChange = (speaking: boolean, meta?: { sessionId: string; turnId: string; epoch: number }) => {
    setSpeakingMeta(speaking ? meta ?? null : null);
    syncExpressionPlay(speaking ? 'happy' : 'calm');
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
          {speakingMeta && (
            <span
              data-testid="speaking-status"
              aria-live="polite"
              className="rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-1 font-medium text-emerald-700"
              title="语音播放与表情/说话状态同步（expression.play；无角色动画资源，不做音素级口型）"
            >
              🔊 正在说话
            </span>
          )}
          {expressionEffect && (
            <span
              data-testid="expression-status"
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
                proactiveContext={m.proactiveContext ?? null}
                citations={m.role === 'assistant' ? (m.citations ?? []) : []}
                citationInvalidated={
                  m.role === 'assistant' &&
                  (m.citationInvalidated === true || Boolean(m.meta?.citationInvalidatedAt))
                }
                conversationId={conversationId}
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
        <MediaCapturePanel
          conversationId={conversationId}
          disabled={busy || uploading}
          onUploaded={(m) => {
            setAttached((cur) => {
              if (cur.some((x) => x.mediaId === m.mediaId) || cur.length >= 4) return cur;
              return [...cur, m];
            });
          }}
        />
        <MediaSessionPanel conversationId={conversationId} onVoiceChange={handleVoiceChange} />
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

function MessageAttachmentView({ attachment }: { attachment: MessageAttachment }) {
  const [unavailable, setUnavailable] = useState(false);
  if (unavailable) {
    return (
      <div className="rounded-lg border border-dashed border-slate-300 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-500">
        附件已删除或不可访问
      </div>
    );
  }
  if (attachment.kind === 'image') {
    return (
      <a href={`/api/media/${attachment.mediaId}`} target="_blank" rel="noreferrer">
        <img
          src={`/api/media/${attachment.mediaId}`}
          alt="用户上传的图片"
          className="max-h-56 max-w-full rounded-lg border border-white/20 object-contain"
          onError={() => setUnavailable(true)}
        />
      </a>
    );
  }
  if (attachment.kind === 'audio') {
    return (
      <audio
        controls
        src={`/api/media/${attachment.mediaId}`}
        className="max-w-full"
        onError={() => setUnavailable(true)}
      />
    );
  }
  return (
    <a
      href={`/api/media/${attachment.mediaId}`}
      target="_blank"
      rel="noreferrer"
      className="underline underline-offset-2"
    >
      📎 查看附件
    </a>
  );
}

function MessageBubble({
  id,
  role,
  content,
  streaming,
  proactive,
  proactiveContext,
  attachments,
  hasObservation,
  citations,
  citationInvalidated,
  conversationId,
}: {
  id?: string;
  role: string;
  content: string;
  streaming?: boolean;
  proactive?: boolean;
  proactiveContext?: ProactiveContext | null;
  attachments?: MessageAttachment[];
  hasObservation?: boolean;
  citations?: CitationItem[];
  citationInvalidated?: boolean;
  conversationId?: string | null;
}) {
  const isUser = role === 'user';
  const [ttsBusy, setTtsBusy] = useState(false);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [ttsError, setTtsError] = useState<string | null>(null);
  const [feedbackBusy, setFeedbackBusy] = useState(false);
  const [contactBusy, setContactBusy] = useState<null | 'pause_all' | 'reduce_topic'>(null);
  const [contactDone, setContactDone] = useState<string | null>(null);
  const [contactError, setContactError] = useState<string | null>(null);
  const [feedbackDone, setFeedbackDone] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const qc = useQueryClient();
  const [panel, setPanel] = useState<null | 'negative' | 'correction' | 'preference'>(null);
  const [note, setNote] = useState('');
  const [prefStatement, setPrefStatement] = useState('');
  const [prefCategory, setPrefCategory] = useState('tone');
  const [scopeKind, setScopeKind] = useState<'global' | 'conversation' | 'occasion'>('global');
  const [scopeKey, setScopeKey] = useState('');
  const [explicitRequest, setExplicitRequest] = useState(false);
  const [correctionTarget, setCorrectionTarget] = useState<'memory' | 'preference'>('memory');
  const [memoryId, setMemoryId] = useState('');
  const [correctedContent, setCorrectedContent] = useState('');
  const memoriesQuery = useQuery({
    queryKey: ['chat-feedback-memories', conversationId ?? 'none'],
    enabled: panel === 'correction' && correctionTarget === 'memory',
    queryFn: () => api.get<{ items: { id: string; content: string }[] }>('/memories?limit=20&status=active'),
  });

  const closePanel = () => {
    setPanel(null);
    setFeedbackError(null);
  };

  const buildPreference = () => {
    const statement = prefStatement.trim();
    if (!statement) {
      setFeedbackError('请填写偏好内容');
      return null;
    }
    const key =
      scopeKind === 'global'
        ? undefined
        : scopeKind === 'conversation'
          ? scopeKey.trim() || conversationId || ''
          : scopeKey.trim();
    if (scopeKind !== 'global' && !key) {
      setFeedbackError(scopeKind === 'conversation' ? '缺少当前会话范围' : '请填写场合关键词');
      return null;
    }
    return {
      statement,
      category: prefCategory,
      scopeKind,
      ...(key ? { scopeKey: key } : {}),
      explicitRequest,
    };
  };

  const sendFeedback = async (signal: 'positive' | 'negative' | 'correction' | 'preference') => {
    if (!id || feedbackBusy) return;
    setFeedbackError(null);
    let payload: Record<string, unknown> = { signal };
    if (signal === 'negative') {
      const text = note.trim();
      payload = { signal, ...(text ? { note: text } : {}) };
    } else if (signal === 'preference') {
      const preference = buildPreference();
      if (!preference) return;
      const text = note.trim();
      payload = { signal, preference, ...(text ? { note: text } : {}) };
    } else if (signal === 'correction') {
      const text = note.trim();
      if (correctionTarget === 'memory') {
        if (!memoryId) {
          setFeedbackError('请选择要纠正的记忆');
          return;
        }
        if (!correctedContent.trim()) {
          setFeedbackError('请填写纠正后的记忆内容');
          return;
        }
        payload = {
          signal,
          correction: { target: 'memory', memoryId, correctedContent: correctedContent.trim() },
          ...(text ? { note: text } : {}),
        };
      } else {
        const preference = buildPreference();
        if (!preference) return;
        payload = {
          signal,
          preference,
          correction: { target: 'preference' },
          ...(text ? { note: text } : {}),
        };
      }
    }
    payload.clientRequestId = newClientMessageId();
    setFeedbackBusy(true);
    try {
      const res = await api.post<{
        feedback?: { status?: string; statusLabel?: string };
        proposal?: { id: string; state?: string };
        preview?: { before?: string | null; after?: string };
      }>(`/messages/${id}/feedback`, payload);
      setFeedbackDone(signal);
      closePanel();
      if (res.proposal) {
        setFeedbackError(null);
        setFeedbackDone(`${signal}:proposal`);
      }
      qc.invalidateQueries({ queryKey: ['proposals'] });
      qc.invalidateQueries({ queryKey: ['growth-timeline'] });
      qc.invalidateQueries({ queryKey: ['preferences'] });
    } catch (err) {
      setFeedbackError(err instanceof Error ? err.message : '反馈提交失败');
    } finally {
      setFeedbackBusy(false);
    }
  };

  const submitContactControl = async (kind: 'pause_all' | 'reduce_topic') => {
    if (!id || contactBusy) return;
    setContactError(null);
    setContactDone(null);
    setContactBusy(kind);
    try {
      const body: Record<string, unknown> = {
        kind,
        sourceMessageId: id,
        clientRequestId: newClientMessageId(),
      };
      if (kind === 'reduce_topic') {
        if (!proactiveContext?.topicKey) {
          setContactError('这条主动消息缺少可识别的话题类别');
          return;
        }
        body.topicKey = proactiveContext.topicKey;
      }
      await api.post('/contact-controls', body);
      setContactDone(
        kind === 'pause_all'
          ? '已暂停主动提醒，可在「成长 → 主动表达与联系节奏」恢复'
          : `已减少「${proactiveContext?.topicLabel ?? '此类'}」提醒，可在「成长 → 主动表达与联系节奏」恢复`,
      );
      qc.invalidateQueries({ queryKey: ['growth-timeline'] });
      qc.invalidateQueries({ queryKey: ['contact-controls'] });
    } catch (err) {
      setContactError(err instanceof Error ? err.message : '联系控制提交失败');
    } finally {
      setContactBusy(null);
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

  const preferenceFields = (
    <div className="mt-1.5 space-y-1.5 rounded-lg border border-slate-200 bg-white p-2 text-xs">
      <textarea
        aria-label="偏好内容"
        className="min-h-[52px] w-full rounded border border-slate-300 px-2 py-1 text-slate-800"
        placeholder="例如：回答尽量简洁，先给结论"
        maxLength={600}
        value={prefStatement}
        onChange={(e) => setPrefStatement(e.target.value)}
      />
      <div className="flex flex-wrap gap-1.5">
        <select
          aria-label="偏好类别"
          className="rounded border border-slate-300 px-1.5 py-1"
          value={prefCategory}
          onChange={(e) => setPrefCategory(e.target.value)}
        >
          <option value="tone">语气</option>
          <option value="format">格式</option>
          <option value="timing">时机</option>
          <option value="topic">话题</option>
          <option value="boundary">边界</option>
          <option value="interaction">互动</option>
          <option value="other">其他</option>
        </select>
        <select
          aria-label="适用范围"
          className="rounded border border-slate-300 px-1.5 py-1"
          value={scopeKind}
          onChange={(e) => setScopeKind(e.target.value as 'global' | 'conversation' | 'occasion')}
        >
          <option value="global">全局</option>
          <option value="conversation">当前会话</option>
          <option value="occasion">特定场合</option>
        </select>
        {scopeKind === 'occasion' && (
          <input
            aria-label="场合关键词"
            className="w-28 rounded border border-slate-300 px-1.5 py-1"
            placeholder="场合关键词"
            maxLength={100}
            value={scopeKey}
            onChange={(e) => setScopeKey(e.target.value)}
          />
        )}
      </div>
      <label className="flex items-center gap-1.5 text-slate-700">
        <input
          type="checkbox"
          checked={explicitRequest}
          onChange={(e) => setExplicitRequest(e.target.checked)}
        />
        这是我的明确要求（优先于推断偏好，且不能被普通反馈覆盖）
      </label>
    </div>
  );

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
                <MessageAttachmentView attachment={a} />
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
        {proactive && !isUser && !streaming && (
          <div className="mt-2 rounded-lg border border-violet-200 bg-white/70 px-2.5 py-1.5 text-xs text-slate-700">
            <details>
              <summary className="cursor-pointer font-medium text-violet-700">为什么现在</summary>
              <div className="mt-1 space-y-0.5">
                <div>{proactiveContext?.whyNow ?? '基于当前关系与节奏的主动关心。'}</div>
                {proactiveContext && (
                  <div className="text-slate-500">
                    来源：{proactiveContext.source.label} · 类别：{proactiveContext.topicLabel}
                  </div>
                )}
              </div>
            </details>
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={contactBusy !== null}
                onClick={() => void submitContactControl('pause_all')}
                className="rounded border border-violet-300 px-1.5 py-0.5 text-violet-700 hover:bg-violet-50 disabled:opacity-50"
              >
                {contactBusy === 'pause_all' ? '暂停中…' : '暂停主动提醒'}
              </button>
              {proactiveContext?.topicKey && (
                <button
                  type="button"
                  disabled={contactBusy !== null}
                  onClick={() => void submitContactControl('reduce_topic')}
                  className="rounded border border-violet-300 px-1.5 py-0.5 text-violet-700 hover:bg-violet-50 disabled:opacity-50"
                >
                  {contactBusy === 'reduce_topic' ? '提交中…' : '减少这类提醒'}
                </button>
              )}
              <button
                type="button"
                disabled={feedbackBusy || contactBusy !== null}
                onClick={() => {
                  setCorrectionTarget('memory');
                  setPanel(panel === 'correction' ? null : 'correction');
                  setFeedbackError(null);
                }}
                className="rounded border border-slate-300 px-1.5 py-0.5 text-slate-600 hover:bg-white disabled:opacity-50"
              >
                纠正记忆
              </button>
            </div>
            {contactDone && <div className="mt-1 text-emerald-700">{contactDone}</div>}
            {contactError && <div className="mt-1 text-rose-600">{contactError}</div>}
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
              onClick={() => {
                setPanel(panel === 'negative' ? null : 'negative');
                setFeedbackError(null);
              }}
              className="rounded border border-slate-300 px-1.5 py-0.5 text-slate-600 hover:bg-white disabled:opacity-50"
              title="这条回复不满意"
            >
              👎
            </button>
            <button
              type="button"
              disabled={feedbackBusy}
              onClick={() => {
                setPanel(panel === 'correction' ? null : 'correction');
                setFeedbackError(null);
              }}
              className="rounded border border-slate-300 px-1.5 py-0.5 text-slate-600 hover:bg-white disabled:opacity-50"
              title="纠正这条回复或已有记忆/偏好"
            >
              ✏️ 纠正
            </button>
            <button
              type="button"
              disabled={feedbackBusy}
              onClick={() => {
                setPanel(panel === 'preference' ? null : 'preference');
                setFeedbackError(null);
              }}
              className="rounded border border-slate-300 px-1.5 py-0.5 text-slate-600 hover:bg-white disabled:opacity-50"
              title="表达一条偏好"
            >
              ⚙ 偏好
            </button>
            {feedbackDone && (
              <span className="text-emerald-700">
                {feedbackDone.endsWith(':proposal')
                  ? '已生成待确认提案，请前往提案审批确认后生效'
                  : feedbackDone === 'positive'
                    ? '反馈已记录'
                    : '反馈已提交'}
              </span>
            )}
            {feedbackError && <span className="text-rose-600">{feedbackError}</span>}
            {ttsError && <span className="text-rose-600">{ttsError}</span>}
            {audioUrl && <audio controls autoPlay src={audioUrl} className="h-8 max-w-[220px]" />}
            {panel && (
              <div className="w-full basis-full text-xs text-slate-700">
                {panel === 'negative' && (
                  <div className="mt-1 rounded-lg border border-slate-200 bg-white p-2">
                    <textarea
                      aria-label="负反馈说明"
                      className="min-h-[48px] w-full rounded border border-slate-300 px-2 py-1"
                      placeholder="可选：说明哪里不满意（最多 300 字；普通赞/踩不会自动变成事实）"
                      maxLength={300}
                      value={note}
                      onChange={(e) => setNote(e.target.value)}
                    />
                    <div className="mt-1.5 flex gap-2">
                      <Button loading={feedbackBusy} onClick={() => void sendFeedback('negative')}>
                        提交反馈
                      </Button>
                      <Button variant="secondary" onClick={closePanel}>
                        取消
                      </Button>
                    </div>
                  </div>
                )}
                {panel === 'preference' && (
                  <div>
                    {preferenceFields}
                    <textarea
                      aria-label="偏好补充说明"
                      className="mt-1.5 min-h-[40px] w-full rounded border border-slate-300 px-2 py-1"
                      placeholder="补充说明（可选，不会覆盖上方偏好内容）"
                      maxLength={300}
                      value={note}
                      onChange={(e) => setNote(e.target.value)}
                    />
                    <div className="mt-1.5 flex gap-2">
                      <Button loading={feedbackBusy} onClick={() => void sendFeedback('preference')}>
                        提交偏好（待确认）
                      </Button>
                      <Button variant="secondary" onClick={closePanel}>
                        取消
                      </Button>
                    </div>
                  </div>
                )}
                {panel === 'correction' && (
                  <div>
                    <div className="mt-1 flex flex-wrap gap-1.5">
                      <select
                        aria-label="纠正目标"
                        className="rounded border border-slate-300 px-1.5 py-1"
                        value={correctionTarget}
                        onChange={(e) => setCorrectionTarget(e.target.value as 'memory' | 'preference')}
                      >
                        <option value="memory">纠正已有记忆</option>
                        <option value="preference">纠正/更新已有偏好</option>
                      </select>
                    </div>
                    {correctionTarget === 'memory' ? (
                      <div className="mt-1.5 space-y-1.5 rounded-lg border border-slate-200 bg-white p-2">
                        <select
                          aria-label="选择记忆"
                          className="w-full rounded border border-slate-300 px-1.5 py-1"
                          value={memoryId}
                          onChange={(e) => {
                            setMemoryId(e.target.value);
                            const chosen = memoriesQuery.data?.items?.find((m) => m.id === e.target.value);
                            if (chosen) setCorrectedContent(chosen.content);
                          }}
                        >
                          <option value="">{memoriesQuery.isLoading ? '加载记忆中…' : '选择要纠正的记忆'}</option>
                          {memoriesQuery.data?.items?.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.content.slice(0, 60)}
                            </option>
                          ))}
                        </select>
                        <textarea
                          aria-label="纠正后的记忆内容"
                          className="min-h-[52px] w-full rounded border border-slate-300 px-2 py-1"
                          placeholder="填写纠正后的记忆内容（最多 4000 字）"
                          maxLength={4000}
                          value={correctedContent}
                          onChange={(e) => setCorrectedContent(e.target.value)}
                        />
                        <textarea
                          aria-label="纠正说明"
                          className="min-h-[36px] w-full rounded border border-slate-300 px-2 py-1"
                          placeholder="补充说明（可选）"
                          maxLength={300}
                          value={note}
                          onChange={(e) => setNote(e.target.value)}
                        />
                      </div>
                    ) : (
                      <>
                        {preferenceFields}
                        <textarea
                          aria-label="偏好纠正说明"
                          className="mt-1.5 min-h-[36px] w-full rounded border border-slate-300 px-2 py-1"
                          placeholder="补充说明（可选）"
                          maxLength={300}
                          value={note}
                          onChange={(e) => setNote(e.target.value)}
                        />
                      </>
                    )}
                    <div className="mt-1.5 flex gap-2">
                      <Button loading={feedbackBusy} onClick={() => void sendFeedback('correction')}>
                        提交纠正（待确认）
                      </Button>
                      <Button variant="secondary" onClick={closePanel}>
                        取消
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
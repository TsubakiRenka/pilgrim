import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import { useAuth } from '../auth/auth';
import { Badge, Button } from '../components/ui';
import { Icon } from '../components/icons';
import { splitMessageProvenance } from '../lib/message-presentation';

export interface MessageAttachment {
  mediaId: string;
  mimeType: string;
  kind: string;
  sizeBytes?: number;
  url?: string;
  durationMs?: number;
}
export interface CitationItem {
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
export interface ProactiveContext {
  version: number;
  whyNow: string;
  source: { type: string; id: string | null; label: string };
  topicKey: string;
  topicLabel: string;
  shareKind?: string;
}

export function newClientMessageId() {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID();
  }
  return `c-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 展示层空行整理：仅合并正文段之间的连续空行，不修改持久化正文；
 * 代码块、列表、引用及流式文本的原有内容保持不变。
 */
export function buildChatBlocks(content: string): Array<{ kind: 'text' | 'code'; text: string }> {
  const normalized = content.replace(/\r\n?/g, '\n');
  if (!normalized.trim()) return [];
  const lines = normalized.split('\n');
  const blocks: Array<{ kind: 'text' | 'code'; text: string }> = [];
  let textLines: string[] = [];
  let codeLines: string[] | null = null;
  const flushText = () => {
    while (textLines.length && textLines[0]!.trim() === '') textLines.shift();
    while (textLines.length && textLines[textLines.length - 1]!.trim() === '') textLines.pop();
    if (textLines.length) blocks.push({ kind: 'text', text: textLines.join('\n') });
    textLines = [];
  };
  for (const line of lines) {
    const isFence = /^\s*```/.test(line);
    if (codeLines !== null) {
      codeLines.push(line);
      if (isFence) {
        blocks.push({ kind: 'code', text: codeLines.slice(1, -1).join('\n') });
        codeLines = null;
      }
      continue;
    }
    if (isFence) {
      flushText();
      codeLines = [line];
      continue;
    }
    if (line.trim() === '') {
      // 连续空行在展示层合并为一次段落分隔。
      if (textLines.length) flushText();
      continue;
    }
    textLines.push(line);
  }
  if (codeLines !== null) blocks.push({ kind: 'code', text: codeLines.slice(1).join('\n') });
  flushText();
  return blocks;
}

function ChatBody({ content }: { content: string }) {
  const blocks = buildChatBlocks(content);
  return (
    <div className="chat-body">
      {blocks.map((block, index) =>
        block.kind === 'code' ? (
          <pre key={index} tabIndex={0} aria-label="代码块">
            <code>{block.text}</code>
          </pre>
        ) : (
          <p key={index} className={/^\s*>/.test(block.text) ? 'chat-blockquote' : undefined}>
            {block.text}
          </p>
        ),
      )}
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
      className="inline-link underline underline-offset-2"
    >
      📎 查看附件
    </a>
  );
}

export function MessageBubble({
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
  createdAt,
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
  createdAt?: string;
}) {
  const isUser = role === 'user';
  const { text: displayContent, provenance } = splitMessageProvenance(content, role);
  const { me } = useAuth();
  const isOwner = me?.user.role === 'owner';
  const knowledgeStatusLabel: Record<string, string> = {
    supported: '有证据支持',
    validated: '已核验',
    conflicted: '存在冲突',
  };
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
  const [memorySearch, setMemorySearch] = useState('');
  const [memoryCursor, setMemoryCursor] = useState<string | null>(null);
  const [memoryPages, setMemoryPages] = useState<{ id: string; content: string }[][]>([]);
  const memoriesQuery = useQuery({
    queryKey: ['chat-feedback-memories', conversationId ?? 'none', memorySearch],
    enabled: panel === 'correction' && correctionTarget === 'memory',
    queryFn: () =>
      api.get<{ items: { id: string; content: string }[]; nextCursor?: string | null }>(
        `/memories?limit=50&status=active${memorySearch.trim() ? `&query=${encodeURIComponent(memorySearch.trim())}` : ''}`,
      ),
  });
  useEffect(() => {
    if (panel === 'correction' && correctionTarget === 'memory') {
      setMemoryPages((cur) => [memoriesQuery.data?.items ?? [], ...cur.slice(0, 4)]);
      setMemoryCursor(memoriesQuery.data?.nextCursor ?? null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [memoriesQuery.data]);
  const loadMoreMemories = async () => {
    if (!memoryCursor) return;
    try {
      const res = await api.get<{ items: { id: string; content: string }[]; nextCursor?: string | null }>(
        `/memories?limit=50&status=active&cursor=${encodeURIComponent(memoryCursor)}${memorySearch.trim() ? `&query=${encodeURIComponent(memorySearch.trim())}` : ''}`,
      );
      setMemoryPages((cur) => [...cur, res.items]);
      setMemoryCursor(res.nextCursor ?? null);
    } catch {
      setMemoryCursor(null);
    }
  };
  const memoryOptions = Array.from(new Map(memoryPages.flat().map((m) => [m.id, m])).values());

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
          arguments: { text: displayContent.slice(0, 5000), messageId: id },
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
    <div className={`pilgrim-message-row group flex ${isUser ? 'justify-end' : 'justify-start'}`}>
      <div
        className="min-w-0 max-w-[90%] sm:max-w-[76%]"
      >
        <div className={`min-w-0 rounded-2xl px-4 py-2.5 ${isUser ? 'rounded-br-md bg-brand-600 text-white' : 'rounded-bl-md border border-slate-200/70 bg-white text-slate-800'}`}>
        {proactive && (
          <div className="mb-1">
            <Badge tone="violet">主动关心</Badge>
          </div>
        )}
        {hasObservation && (
          <div className="mb-1">
            <Badge tone="amber">AI 识别结果，仅供参考</Badge>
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
        <ChatBody content={displayContent} />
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
              {isOwner && (
                <button
                  type="button"
                  disabled={contactBusy !== null}
                  onClick={() => void submitContactControl('pause_all')}
                  className="rounded border border-violet-300 px-1.5 py-0.5 text-violet-700 hover:bg-violet-50 disabled:opacity-50"
                >
                  {contactBusy === 'pause_all' ? '暂停中…' : '暂停主动提醒'}
                </button>
              )}
              {isOwner && proactiveContext?.topicKey && (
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
                纠正一条记忆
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
                    <Badge tone={c.knowledgeStatus === 'conflicted' ? 'amber' : 'blue'}>{knowledgeStatusLabel[c.knowledgeStatus] ?? '证据状态未知'}</Badge>{' '}
                    {safeUrl ? (
                      <a href={safeUrl} target="_blank" rel="noreferrer noopener" className="inline-link text-indigo-600 underline">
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
        </div>
        {id && !streaming && (
          <div className="pilgrim-message-tools relative flex flex-wrap items-center gap-1 text-xs text-slate-500">
            <details className="relative" data-testid="feedback-more-menu">
              <summary aria-label="消息操作" title="消息操作" className="flex w-11 cursor-pointer list-none items-center justify-center rounded-full hover:bg-slate-200">
                <Icon name="more" className="h-5 w-5" />
              </summary>
              <div className={`absolute top-full z-30 mt-1 grid w-56 max-w-[min(18rem,calc(100vw-1.5rem))] gap-0.5 rounded-xl border border-slate-200 bg-white p-1.5 shadow-lg ${isUser ? 'right-0' : 'left-0'}`}>
                <button type="button" data-testid="message-copy" onClick={() => void navigator.clipboard?.writeText(displayContent).catch(() => undefined)} className="rounded-lg px-3 text-left hover:bg-slate-50">复制</button>
                {!isUser && role === 'assistant' && displayContent.trim() && <>
                  <button type="button" disabled={ttsBusy} onClick={() => void speak()} className="rounded-lg px-3 text-left hover:bg-slate-50 disabled:opacity-50">{ttsBusy ? '生成语音…' : '朗读'}</button>
                  <button type="button" disabled={feedbackBusy} onClick={() => void sendFeedback('positive')} className="rounded-lg px-3 text-left hover:bg-slate-50">正向反馈</button>
                  <button type="button" disabled={feedbackBusy} onClick={() => { setPanel('negative'); setFeedbackError(null); }} className="rounded-lg px-3 text-left hover:bg-slate-50">负向反馈 / 这句话不准确</button>
                  <button type="button" disabled={feedbackBusy} onClick={() => { setCorrectionTarget('memory'); setPanel('correction'); setFeedbackError(null); }} className="rounded-lg px-3 text-left hover:bg-slate-50">纠正一条记忆</button>
                  <button type="button" disabled={feedbackBusy} onClick={() => { setPanel('preference'); setFeedbackError(null); }} className="rounded-lg px-3 text-left hover:bg-slate-50">表达偏好</button>
                </>}
                <details className="border-t border-slate-100 px-2">
                  <summary className="cursor-pointer leading-[44px]">消息详情</summary>
                  <div className="space-y-1 break-words pb-2 text-xs">
                    <div>消息 ID：{id}</div>
                    {createdAt && <div>时间：{new Date(createdAt).toLocaleString()}</div>}
                    {provenance && <div>{provenance}</div>}
                  </div>
                </details>
              </div>
            </details>
            {createdAt && <time className="text-[11px] text-slate-600" dateTime={createdAt}>{new Date(createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>}
            {feedbackDone && (
              <span className="text-emerald-700">
                {feedbackDone.endsWith(':proposal')
                  ? '已生成等待确认的变更，请前往「等待确认」确认后生效'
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
                        <div className="flex gap-1.5">
                          <input
                            aria-label="检索记忆"
                            placeholder="检索记忆内容…"
                            value={memorySearch}
                            onChange={(e) => setMemorySearch(e.target.value)}
                            className="min-h-[36px] flex-1 rounded border border-slate-300 px-2 py-1"
                          />
                        </div>
                        <select
                          aria-label="选择记忆"
                          className="w-full rounded border border-slate-300 px-1.5 py-1"
                          value={memoryId}
                          onChange={(e) => {
                            setMemoryId(e.target.value);
                            const chosen = memoryOptions.find((m) => m.id === e.target.value);
                            if (chosen) setCorrectedContent(chosen.content);
                          }}
                        >
                          <option value="">{memoriesQuery.isLoading ? '加载记忆中…' : '选择要纠正的记忆'}</option>
                          {memoryOptions.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.content.slice(0, 60)}
                            </option>
                          ))}
                        </select>
                        {memoryCursor && (
                          <button type="button" onClick={() => void loadMoreMemories()} className="min-h-[32px] rounded border border-slate-300 px-2 py-1 text-xs text-slate-600">
                            加载更多记忆（已显示 {memoryOptions.length} 条）
                          </button>
                        )}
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

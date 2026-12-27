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
      <div className="att-unavailable">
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
          className="bubble-image"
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
        className="bubble-audio"
        onError={() => setUnavailable(true)}
      />
    );
  }
  return (
    <a
      href={`/api/media/${attachment.mediaId}`}
      target="_blank"
      rel="noreferrer"
      className="inline-link"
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
    <div className="mini-panel">
      <textarea
        aria-label="偏好内容"
        placeholder="例如：回答尽量简洁，先给结论"
        maxLength={600}
        value={prefStatement}
        onChange={(e) => setPrefStatement(e.target.value)}
      />
      <div className="mini-row">
        <select aria-label="偏好类别" value={prefCategory} onChange={(e) => setPrefCategory(e.target.value)}>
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
            placeholder="场合关键词"
            maxLength={100}
            value={scopeKey}
            onChange={(e) => setScopeKey(e.target.value)}
          />
        )}
      </div>
      <label className="check">
        <input
          type="checkbox"
          checked={explicitRequest}
          onChange={(e) => setExplicitRequest(e.target.checked)}
        />
        这是我的明确要求（优先于推断偏好，且不能被普通反馈覆盖）
      </label>
    </div>
  );

  const meInitial = (me?.agent?.name ?? 'P').slice(0, 1);
  return (
    <div className={'msg ' + (isUser ? 'mine' : 'assistant')}>
      {!isUser && (
        <span className="msg-face" aria-hidden>
          {me?.agent?.avatarUrl ? <img src={me.agent.avatarUrl} alt="" /> : meInitial}
        </span>
      )}
      <div className="body">
        <div className={'bubble' + (isUser ? ' mine bubble-user' : ' assistant')}>
          {proactive && (
            <div className="msg-tag">
              <Badge tone="violet">主动关心</Badge>
            </div>
          )}
          {hasObservation && (
            <div className="msg-tag">
              <Badge tone="amber">AI 识别结果，仅供参考</Badge>
            </div>
          )}
          {attachments && attachments.length > 0 && (
            <div className="bubble-files">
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
            <div className="bubble-note warn">参考来源已失效，原引用不再展示，请重新核验相关内容。</div>
          )}
          {proactive && !isUser && !streaming && (
            <div className="bubble-note">
              <details>
                <summary style={{ color: 'var(--accent)' }}>为什么现在</summary>
                <div className="muted" style={{ marginTop: 4 }}>
                  <div>{proactiveContext?.whyNow ?? '基于当前关系与节奏的主动关心。'}</div>
                  {proactiveContext && (
                    <div>
                      来源：{proactiveContext.source.label} · 类别：{proactiveContext.topicLabel}
                    </div>
                  )}
                </div>
              </details>
              <div className="cluster" style={{ marginTop: 6 }}>
                {isOwner && (
                  <button
                    type="button"
                    disabled={contactBusy !== null}
                    onClick={() => void submitContactControl('pause_all')}
                    className="tag violet"
                  >
                    {contactBusy === 'pause_all' ? '暂停中…' : '暂停主动提醒'}
                  </button>
                )}
                {isOwner && proactiveContext?.topicKey && (
                  <button
                    type="button"
                    disabled={contactBusy !== null}
                    onClick={() => void submitContactControl('reduce_topic')}
                    className="tag violet"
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
                  className="tag"
                >
                  纠正一条记忆
                </button>
              </div>
              {contactDone && <div className="tool-status ok" style={{ marginTop: 4 }}>{contactDone}</div>}
              {contactError && <div className="tool-status err" style={{ marginTop: 4 }}>{contactError}</div>}
            </div>
          )}
          {!isUser && role === 'assistant' && !citationInvalidated && citations && citations.length > 0 && !streaming && (
            <details className="bubble-refs">
              <summary>参考来源（{citations.length}）</summary>
              <ol>
                {citations.map((c) => {
                  const safeUrl = c.sourceUrl && /^https?:\/\//i.test(c.sourceUrl) ? c.sourceUrl : null;
                  return (
                    <li key={`${c.citationIndex}-${c.evidenceId}`}>
                      <span className="muted">[{c.citationIndex}]</span>{' '}
                      <Badge tone={c.role === 'support' ? 'green' : 'red'}>
                        {c.role === 'support' ? '支持' : '反驳'}
                      </Badge>{' '}
                      <Badge tone={c.knowledgeStatus === 'conflicted' ? 'amber' : 'blue'}>
                        {knowledgeStatusLabel[c.knowledgeStatus] ?? '证据状态未知'}
                      </Badge>{' '}
                      {safeUrl ? (
                        <a href={safeUrl} target="_blank" rel="noreferrer noopener" className="inline-link">
                          {c.sourceTitle || c.sourceType || '来源'}
                        </a>
                      ) : (
                        <strong>{c.sourceTitle || c.sourceType || '来源'}</strong>
                      )}
                      {c.locator && <span className="muted">（{c.locator}）</span>}
                      <div className="muted" style={{ marginTop: 2 }}>{c.statement}</div>
                    </li>
                  );
                })}
              </ol>
            </details>
          )}
        </div>

        {id && !streaming && (
          <div className="msg-tools pilgrim-message-tools">
            <details className="relative" data-testid="feedback-more-menu">
              <summary aria-label="消息操作" title="消息操作" className="more list-none">
                <Icon name="more" className="h-5 w-5" />
              </summary>
              <div className={'pop-menu absolute ' + (isUser ? 'right' : 'left')}>
                <button
                  type="button"
                  data-testid="message-copy"
                  onClick={() => void navigator.clipboard?.writeText(displayContent).catch(() => undefined)}
                  className="pop-item"
                >
                  复制
                </button>
                {!isUser && role === 'assistant' && displayContent.trim() && (
                  <>
                    <button type="button" disabled={ttsBusy} onClick={() => void speak()} className="pop-item">
                      {ttsBusy ? '生成语音…' : '朗读'}
                    </button>
                    <button
                      type="button"
                      disabled={feedbackBusy}
                      onClick={() => void sendFeedback('positive')}
                      className="pop-item"
                    >
                      正向反馈
                    </button>
                    <button
                      type="button"
                      disabled={feedbackBusy}
                      onClick={() => {
                        setPanel('negative');
                        setFeedbackError(null);
                      }}
                      className="pop-item"
                    >
                      负向反馈 / 这句话不准确
                    </button>
                    <button
                      type="button"
                      disabled={feedbackBusy}
                      onClick={() => {
                        setCorrectionTarget('memory');
                        setPanel('correction');
                        setFeedbackError(null);
                      }}
                      className="pop-item"
                    >
                      纠正一条记忆
                    </button>
                    <button
                      type="button"
                      disabled={feedbackBusy}
                      onClick={() => {
                        setPanel('preference');
                        setFeedbackError(null);
                      }}
                      className="pop-item"
                    >
                      表达偏好
                    </button>
                  </>
                )}
                <details className="pop-detail">
                  <summary>消息详情</summary>
                  <div className="muted">
                    <div>消息 ID：{id}</div>
                    {createdAt && <div>时间：{new Date(createdAt).toLocaleString()}</div>}
                    {provenance && <div>{provenance}</div>}
                  </div>
                </details>
              </div>
            </details>
            {createdAt && (
              <time dateTime={createdAt}>
                {new Date(createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })}
              </time>
            )}
            {feedbackDone && (
              <span className="tool-status ok">
                {feedbackDone.endsWith(':proposal')
                  ? '已生成等待确认的变更，请前往「等待确认」确认后生效'
                  : feedbackDone === 'positive'
                    ? '反馈已记录'
                    : '反馈已提交'}
              </span>
            )}
            {feedbackError && <span className="tool-status err">{feedbackError}</span>}
            {ttsError && <span className="tool-status err">{ttsError}</span>}
            {audioUrl && <audio controls autoPlay src={audioUrl} />}
            {panel && (
              <div className="w-full basis-full">
                {panel === 'negative' && (
                  <div className="mini-panel">
                    <textarea
                      aria-label="负反馈说明"
                      placeholder="可选：说明哪里不满意（最多 300 字；普通赞/踩不会自动变成事实）"
                      maxLength={300}
                      value={note}
                      onChange={(e) => setNote(e.target.value)}
                    />
                    <div className="mini-row">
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
                  <div className="mini-panel">
                    {preferenceFields}
                    <textarea
                      aria-label="偏好补充说明"
                      placeholder="补充说明（可选，不会覆盖上方偏好内容）"
                      maxLength={300}
                      value={note}
                      onChange={(e) => setNote(e.target.value)}
                    />
                    <div className="mini-row">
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
                  <div className="mini-panel">
                    <div className="mini-row">
                      <select
                        aria-label="纠正目标"
                        value={correctionTarget}
                        onChange={(e) => setCorrectionTarget(e.target.value as 'memory' | 'preference')}
                      >
                        <option value="memory">纠正已有记忆</option>
                        <option value="preference">纠正/更新已有偏好</option>
                      </select>
                    </div>
                    {correctionTarget === 'memory' ? (
                      <div className="mini-panel" style={{ marginTop: 0 }}>
                        <input
                          aria-label="检索记忆"
                          placeholder="检索记忆内容…"
                          value={memorySearch}
                          onChange={(e) => setMemorySearch(e.target.value)}
                        />
                        <select
                          aria-label="选择记忆"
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
                          <button type="button" onClick={() => void loadMoreMemories()} className="tag" style={{ justifySelf: 'start' }}>
                            加载更多记忆（已显示 {memoryOptions.length} 条）
                          </button>
                        )}
                        <textarea
                          aria-label="纠正后的记忆内容"
                          placeholder="填写纠正后的记忆内容（最多 4000 字）"
                          maxLength={4000}
                          value={correctedContent}
                          onChange={(e) => setCorrectedContent(e.target.value)}
                        />
                        <textarea
                          aria-label="纠正说明"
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
                          placeholder="补充说明（可选）"
                          maxLength={300}
                          value={note}
                          onChange={(e) => setNote(e.target.value)}
                        />
                      </>
                    )}
                    <div className="mini-row">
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

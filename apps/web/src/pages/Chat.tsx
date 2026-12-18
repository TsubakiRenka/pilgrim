import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, postSse, ApiError } from '../api/client';
import { useAuth } from '../auth/auth';
import { Badge, Button, Empty, Spinner, StatusBadge } from '../components/ui';

interface Conversation {
  id: string;
  title: string;
  updatedAt?: string;
}
interface Message {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  meta?: Record<string, unknown>;
  createdAt?: string;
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

  const send = async () => {
    const content = draft.trim();
    if (!content || !conversationId || busy) return;
    if (
      !pendingCmidRef.current ||
      pendingConvRef.current !== conversationId ||
      pendingContentRef.current !== content
    ) {
      pendingCmidRef.current = newClientMessageId();
      pendingConvRef.current = conversationId;
      pendingContentRef.current = content;
    }
    const cmid = pendingCmidRef.current;
    setDraft('');
    setSendError(null);
    setProposals([]);
    setPendingUser(content);
    setStreaming('');
    setBusy(true);
    try {
      const finalData = await postSse(
        `/agents/${agentId}/conversation/messages`,
        { content, clientMessageId: cmid },
        {
          onEvent: (event, data) => {
            if (event === 'delta' && data?.text) {
              setStreaming((s) => s + data.text);
            } else if (event === 'action_proposal' && data) {
              setProposals((cur) => [...cur, data as ActionProposalNotice]);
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
    <div className="flex h-[calc(100dvh-7rem)] flex-col rounded-xl border border-slate-200 bg-white md:h-[calc(100dvh-5.5rem)]">
      <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
        <div className="flex items-center gap-2 text-sm">
          <span className="font-medium text-slate-700">{me?.agent?.name ?? '对话'}</span>
          {me?.agent?.tagline && <span className="text-xs text-slate-400">{me.agent.tagline}</span>}
          <Badge tone="blue">专属单对话</Badge>
        </div>
        <div className="flex gap-3 text-xs">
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
                role={m.role}
                content={m.content}
                proactive={m.meta?.proactive === true}
              />
            ))}
            {pendingUser && <MessageBubble role="user" content={pendingUser} />}
            {streaming && <MessageBubble role="assistant" content={streaming} streaming />}
            {busy && !streaming && <div className="text-xs text-slate-400">伙伴正在思考…</div>}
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
        <div className="flex items-end gap-2">
          <textarea
            className="max-h-32 min-h-[44px] flex-1 resize-none rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100"
            placeholder={conversationId ? '输入消息，Enter 发送，Shift+Enter 换行' : '正在准备对话…'}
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
            <Button onClick={send} disabled={!draft.trim() || !conversationId}>
              发送
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

function MessageBubble({
  role,
  content,
  streaming,
  proactive,
}: {
  role: string;
  content: string;
  streaming?: boolean;
  proactive?: boolean;
}) {
  const isUser = role === 'user';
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
        {content}
        {streaming && <span className="ml-0.5 inline-block animate-pulse">▍</span>}
      </div>
    </div>
  );
}
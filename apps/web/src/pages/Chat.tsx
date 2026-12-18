import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, postSse, ApiError } from '../api/client';
import { Badge, Button, Empty, Spinner, StatusBadge, formatDate } from '../components/ui';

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
  // 兼容非安全上下文（局域网 HTTP 下没有 crypto.randomUUID）。
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID();
  }
  return `c-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export default function Chat() {
  const { id: routeId } = useParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [draft, setDraft] = useState('');
  const [streaming, setStreaming] = useState('');
  const [pendingUser, setPendingUser] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [proposals, setProposals] = useState<ActionProposalNotice[]>([]);
  const scrollRef = useRef<HTMLDivElement>(null);
  // FIX-20：失败重试必须复用同一个 clientMessageId，后端才能幂等去重。
  const pendingCmidRef = useRef<string | null>(null);
  const pendingConvRef = useRef<string | null>(null);
  const pendingContentRef = useRef<string | null>(null);

  const conversations = useQuery({
    queryKey: ['conversations'],
    queryFn: () => api.get<{ items: Conversation[] }>('/conversations?limit=50'),
  });

  const conversationId = routeId ?? conversations.data?.items?.[0]?.id;

  useEffect(() => {
    if (!routeId && conversations.data?.items?.length) {
      navigate(`/chat/${conversations.data.items[0].id}`, { replace: true });
    }
  }, [routeId, conversations.data, navigate]);

  // 切换会话时丢弃未发送成功的幂等键。
  useEffect(() => {
    if (pendingConvRef.current && pendingConvRef.current !== conversationId) {
      pendingCmidRef.current = null;
      pendingConvRef.current = null;
      pendingContentRef.current = null;
    }
  }, [conversationId]);

  const messages = useQuery({
    queryKey: ['messages', conversationId],
    enabled: !!conversationId,
    queryFn: () =>
      api.get<{ items: Message[] }>(`/conversations/${conversationId}/messages?limit=100`),
  });

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [messages.data, streaming, pendingUser, proposals]);

  // M6-5：打开会话即视为已读最新主动消息，刷新导航红点。
  useEffect(() => {
    if (!messages.data) return;
    const latestIso = new Date().toISOString();
    try {
      window.localStorage.setItem('companion:proactive-seen', latestIso);
    } catch {
      /* 忽略隐私模式/配额异常 */
    }
    qc.invalidateQueries({ queryKey: ['proactive-latest'] });
  }, [messages.data, conversationId, qc]);

  const createConv = useMutation({
    mutationFn: () => api.post<Conversation>('/conversations', { title: '新对话' }),
    onSuccess: (conv) => {
      qc.invalidateQueries({ queryKey: ['conversations'] });
      navigate(`/chat/${conv.id}`);
    },
  });

  const deleteConv = useMutation({
    mutationFn: (id: string) => api.del(`/conversations/${id}`),
    onSuccess: (_d, id) => {
      qc.invalidateQueries({ queryKey: ['conversations'] });
      if (routeId === id) navigate('/chat');
    },
  });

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
        `/conversations/${conversationId}/messages`,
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
      // A2：服务端取消（cancelled 事件）与 done 事件分别判断；停止后保留同一幂等键，
      // 再次发送相同内容可对同一条用户消息重试生成助手回复。
      const stopped = finalData?.cancelled === true || finalData?.reason === 'user_stopped';
      if (stopped) {
        setSendError('已停止生成，本轮回复未保存；再次发送将重试同一消息。');
        setDraft(content);
      } else {
        pendingCmidRef.current = null;
        pendingConvRef.current = null;
        pendingContentRef.current = null;
      }
      await qc.invalidateQueries({ queryKey: ['messages', conversationId] });
      await qc.invalidateQueries({ queryKey: ['conversations'] });
    } catch (err) {
      const code = err instanceof ApiError ? err.code : '';
      if (code === 'CONSENT_REQUIRED') {
        setSendError('尚未授予模型调用同意，请先到「授权同意」页开启云端/本地模型处理权限。');
      } else if (code === 'IDEMPOTENCY_CONFLICT') {
        pendingCmidRef.current = null;
        pendingConvRef.current = null;
        pendingContentRef.current = null;
        setSendError('重复的消息标识冲突，请重新发送。');
      } else {
        setSendError(err instanceof Error ? err.message : '发送失败，请重试');
      }
      // 失败时复用同一幂等键重试，并恢复草稿避免输入丢失。
      setDraft(content);
      await qc.invalidateQueries({ queryKey: ['messages', conversationId] });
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
      await api.post(`/conversations/${conversationId}/stop`);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : '停止生成失败');
      setStopping(false);
    }
  };

  const items = messages.data?.items ?? [];

  return (
    <div className="flex h-[calc(100dvh-7rem)] gap-4 md:h-[calc(100dvh-5.5rem)]">
      {/* 会话列表 */}
      <div className="hidden w-60 shrink-0 flex-col rounded-xl border border-slate-200 bg-white md:flex">
        <div className="border-b border-slate-100 p-3">
          <Button className="w-full" onClick={() => createConv.mutate()} loading={createConv.isPending}>
            + 新建对话
          </Button>
        </div>
        <div className="flex-1 overflow-y-auto p-2">
          {conversations.isLoading ? (
            <Spinner />
          ) : conversations.data?.items?.length ? (
            conversations.data.items.map((c) => (
              <div
                key={c.id}
                className={`group mb-1 cursor-pointer rounded-lg px-3 py-2 text-sm ${
                  c.id === conversationId
                    ? 'bg-indigo-50 text-indigo-700'
                    : 'text-slate-600 hover:bg-slate-100'
                }`}
                onClick={() => navigate(`/chat/${c.id}`)}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate">{c.title || '未命名对话'}</span>
                  <button
                    className="shrink-0 text-xs text-slate-300 opacity-0 hover:text-rose-500 group-hover:opacity-100"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (confirm('删除该对话？删除将进入异步清除流程。')) {
                        deleteConv.mutate(c.id);
                      }
                    }}
                    title="删除对话"
                  >
                    删除
                  </button>
                </div>
                <div className="mt-0.5 truncate text-xs text-slate-400">
                  {formatDate(c.updatedAt)}
                </div>
              </div>
            ))
          ) : (
            <Empty text="还没有对话" />
          )}
        </div>
      </div>

      {/* 消息区 */}
      <div className="flex min-w-0 flex-1 flex-col rounded-xl border border-slate-200 bg-white">
        <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
          <div className="text-sm font-medium text-slate-700">对话</div>
          <Button
            variant="secondary"
            className="md:hidden"
            onClick={() => createConv.mutate()}
          >
            新建
          </Button>
        </div>

        <div ref={scrollRef} className="flex-1 space-y-4 overflow-y-auto px-4 py-5">
          {!conversationId ? (
            <Empty text="选择或新建一个对话开始" />
          ) : messages.isLoading ? (
            <Spinner text="加载历史消息…" />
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
              {busy && !streaming && (
                <div className="text-xs text-slate-400">伙伴正在思考…</div>
              )}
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
              placeholder={conversationId ? '输入消息，Enter 发送，Shift+Enter 换行' : '请先新建对话'}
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
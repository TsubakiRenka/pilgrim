import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AssistantOutputNormalizer, type CameraReply } from '@pilgrim/contracts';
import { api, postSse, uploadFormData, ApiError } from '../api/client';
import { useAuth } from '../auth/auth';
import { Horizon } from '../components/Horizon';
import { PrivatePicker, PrivateResult } from '../components/PrivateTools';
import { Badge, Button, Spinner, Empty } from '../components/ui';
import { Icon } from '../components/icons';
import { MediaCapturePanel, type CapturedMedia } from '../components/MediaCapturePanel';
import { MediaSessionPanel } from '../components/MediaSessionPanel';
import { replyExpression, EXPRESSION_LABEL, FALLBACK_ORDER, type CharacterExpression } from '../characters/renderer';
import { onlineCoreEnabled } from '../characters/core';
import { CharacterStage } from '../components/CharacterAppearancePanel';
import { MessageBubble, newClientMessageId, type MessageAttachment } from './ChatMessage';
import { writeProactiveSeen } from '../lib/proactive-seen';
import { stripMessageProvenance } from '../lib/message-presentation';
import { readChatDraft, writeChatDraft } from '../lib/chat-drafts';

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
  proactiveContext?: import('./ChatMessage').ProactiveContext | null;
  citations?: import('./ChatMessage').CitationItem[];
  citationInvalidated?: boolean;
  createdAt?: string;
  snippet?: string;
  unavailable?: boolean;
}
interface UploadedMedia {
  mediaId: string;
  kind: string;
  mimeType: string;
  name: string;
  previewUrl?: string;
}
interface PendingUpload {
  file: File;
  previewUrl?: string;
}
interface ConversationPayload {
  conversation: Conversation;
  messages: Message[];
  nextCursor?: string | null;
  hasMoreOlder?: boolean;
  mode?: string;
}
interface SearchResult {
  id: string;
  role: string;
  content: string;
  snippet?: string;
  createdAt?: string;
  unavailable?: boolean;
}
interface LocatePayload {
  items: Message[];
  targetMessageId?: string;
  unavailable?: boolean;
  message?: string;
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
  happy: '😊', smile: '🙂', sad: '😢', thinking: '🤔', surprised: '😮', apologetic: '🙇', calm: '😌', excited: '✨',
};
const EMPTY_ATTACHED: UploadedMedia[] = [];

function mergeById(...groups: Message[][]): Message[] {
  const map = new Map<string, Message>();
  for (const group of groups) {
    for (const m of group) map.set(m.id, m);
  }
  return Array.from(map.values());
}

function sortChronological(list: Message[]): Message[] {
  return list
    .map((m, index) => ({ m, index, time: m.createdAt ? Date.parse(m.createdAt) : Number.NaN }))
    .sort((a, b) => {
      if (Number.isFinite(a.time) && Number.isFinite(b.time)) {
        if (a.time !== b.time) return a.time - b.time;
        // 与后端 (created_at, id) 排序一致，保证同时间戳消息的稳定顺序。
        if (a.m.id !== b.m.id) return a.m.id < b.m.id ? -1 : 1;
      }
      return a.index - b.index;
    })
    .map((entry) => entry.m);
}

function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  } catch {
    return 'Asia/Shanghai';
  }
}

function formatLocal(iso: string | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString();
}

export default function Chat() {
  const qc = useQueryClient();
  const { me } = useAuth();
  const agentId = me?.agent?.id ?? null;
  const userId = me?.user?.id ?? '';
  const [searchParams] = useSearchParams();
  const { id: routeConversationId } = useParams<{ id?: string }>();
  const isOwner = me?.user.role === 'owner';

  // U1-B + Stage 3.1 收尾：草稿与附件按 用户+伙伴 隔离；文字草稿持久化到 localStorage，附件仍只保存在当前页面内存。
  // 草稿槽位键使用 userId:agentId，确保同一浏览器切换账户/伙伴不会串草稿；退出登录由 auth 统一清理。
  const draftKey = userId && agentId ? `${userId}:${agentId}` : '';
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const draft = draftKey ? drafts[draftKey] ?? '' : '';
  const writeDraftFor = useCallback(
    (targetAgent: string, value: string) => {
      if (!userId || !targetAgent) return;
      const key = `${userId}:${targetAgent}`;
      writeChatDraft(userId, targetAgent, /^(?:(?:\/tool|调用工具|执行工具|用工具)\s|(?:请)?(?:帮我|给我|帮忙)?(?:记账|记一笔))/i.test(value.trim())?'':value);
      setDrafts((cur) => ({ ...cur, [key]: value }));
    },
    [userId],
  );
  // 中止/失败恢复：只回填目标伙伴槽位中仍为空白/不存在的内容，不覆盖用户后来新输入的文字。
  const restoreDraftFor = useCallback(
    (targetAgent: string, value: string) => {
      if (!userId || !targetAgent || !value) return;
      const key = `${userId}:${targetAgent}`;
      if ((draftsRef.current[key] ?? '').trim().length > 0) return;
      writeChatDraft(userId, targetAgent, /^(?:(?:\/tool|调用工具|执行工具|用工具)\s|(?:请)?(?:帮我|给我|帮忙)?(?:记账|记一笔))/i.test(value.trim())?'':value);
      setDrafts((cur) => {
        const current = cur[key] ?? '';
        if (current.trim().length > 0) return cur;
        return { ...cur, [key]: value };
      });
    },
    [userId],
  );
  // 首次挂载或切换伙伴后读取该 用户+伙伴 的本地草稿；layout effect 避免首帧闪烁。
  useLayoutEffect(() => {
    if (!draftKey || !userId || !agentId) return;
    if (Object.prototype.hasOwnProperty.call(draftsRef.current, draftKey)) return;
    const saved = readChatDraft(userId, agentId);
    if (!saved) return;
    setDrafts((cur) => {
      if (Object.prototype.hasOwnProperty.call(cur, draftKey)) return cur;
      return { ...cur, [draftKey]: saved };
    });
  }, [draftKey, userId, agentId]);
  const setDraft = useCallback(
    (value: string) => {
      if (!agentId) return;
      writeDraftFor(agentId, value);
    },
    [agentId, writeDraftFor],
  );
  const [attachedByAgent, setAttachedByAgent] = useState<Record<string, UploadedMedia[]>>({});
  const attached = agentId ? attachedByAgent[agentId] ?? EMPTY_ATTACHED : EMPTY_ATTACHED;
  // U1-B：文件/图片选择后先进入待确认预览区，只有点击“上传”才发起 POST /media；取消/切换伙伴零上传。
  const [pendingUploadsByAgent, setPendingUploadsByAgent] = useState<Record<string, PendingUpload[]>>({});
  const pendingUploads = agentId ? pendingUploadsByAgent[agentId] ?? [] : [];
  const pendingUploadsRef = useRef(pendingUploadsByAgent);
  pendingUploadsRef.current = pendingUploadsByAgent;
  const [streaming, setStreaming] = useState('');
  const [pendingUser, setPendingUser] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const messageBox=useRef<HTMLTextAreaElement>(null);
  const [toolsOpen,setToolsOpen]=useState(false);
  const [receipt, setReceipt] = useState<({ scope: string; question: string; saving?: boolean } & CameraReply) | null>(null);
  const [privateReply,setPrivateReply]=useState<{scope:string;item:Record<string,unknown>}|null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [proposals, setProposals] = useState<ActionProposalNotice[]>([]);
  const [expressionEffect, setExpressionEffect] = useState<{ id: string; expression: CharacterExpression } | null>(null);
  const [tone, setTone] = useState<{ expression: CharacterExpression } | null>(null);
  const expression = expressionEffect?.expression ?? (busy ? (streaming ? replyExpression(streaming) : 'thinking') : tone?.expression);
  useEffect(() => {
    if (!tone) return;
    const timer = window.setTimeout(() => setTone(null), 6000);
    return () => window.clearTimeout(timer);
  }, [tone]);
  const [speakingMeta, setSpeakingMeta] = useState<{ sessionId: string; turnId: string; epoch: number; audio?: HTMLAudioElement; text?: string } | null>(null);
    const [uploading, setUploading] = useState(false);
  const [consentPrompt, setConsentPrompt] = useState<{
    scopes: ('media.image' | 'media.audio' | 'cloud.llm')[];
    retry: () => void;
    files?: File[];
  } | null>(null);
  const [consentLocation, setConsentLocation] = useState<'local_only' | 'approved_cloud' | 'either'>('local_only');
  const [consentBusy, setConsentBusy] = useState(false);
  const [consentError, setConsentError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [showAddMenu, setShowAddMenu] = useState(false);
  const [showCapture, setShowCapture] = useState(false);
  const [captureSignal, setCaptureSignal] = useState(0);
  const [showMediaSession, setShowMediaSession] = useState(false);
  const [showStage, setShowStage] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);

  // U1-C：最新优先分页、定位/搜索历史。
  const [older, setOlder] = useState<Message[]>([]);
  const [olderCursor, setOlderCursor] = useState<string | null>(null);
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [locatedItems, setLocatedItems] = useState<Message[] | null>(null);
  const [locatedTargetId, setLocatedTargetId] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQ, setSearchQ] = useState('');
  const [searchFrom, setSearchFrom] = useState('');
  const [searchTo, setSearchTo] = useState('');
  const [searchKind, setSearchKind] = useState('');
  const [searchTz, setSearchTz] = useState(localTimeZone);
  const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
  const [searchCursor, setSearchCursor] = useState<string | null>(null);
  const [searchBusy, setSearchBusy] = useState(false);
  const [searchNotice, setSearchNotice] = useState<string | null>(null);
  const [nearBottom, setNearBottom] = useState(true);
  const [hasNewBelow, setHasNewBelow] = useState(false);
  const nearBottomRef = useRef(true);
  const preserveScrollRef = useRef<{ height: number; top: number } | null>(null);
  const historyTokenRef = useRef(0);
  const sendTokenRef = useRef(0);
  const sendAbortRef = useRef<AbortController | null>(null);
  const sendRef = useRef<(options?: { content?: string }) => Promise<void>>(async () => {});
  const interruptPendingRef = useRef<{ agentId: string; conversationId: string; content: string } | null>(null);
  const uploadTokenRef = useRef(0);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const agentRef = useRef<string | null>(agentId);
  const convRef = useRef<string | null>(null);
  const bridgeKeyRef = useRef<string | null>(null);
  const bridgeSeqRef = useRef(0);
  const pendingByScopeRef = useRef<Map<string, { cmid: string; key: string }>>(new Map());
  const autoLocatedRef = useRef<string | null>(null);
  agentRef.current = agentId;

  // A1：授权前展示实际处理方（只读信息）；成员无写权限时只读提示。仅 owner 能读取设置接口。
  const inlineProviders = useQuery({
    queryKey: ['providers'],
    enabled: !!agentId && isOwner,
    retry: false,
    staleTime: 30_000,
    queryFn: () => api.get<{ items: { providerId: string; displayName?: string; kind?: string }[] }>('/settings/providers'),
  });
  const inlineActiveProvider = useQuery({
    queryKey: ['active-provider'],
    enabled: !!agentId && isOwner,
    retry: false,
    staleTime: 30_000,
    queryFn: () => api.get<{ activeProviderId: string | null }>('/settings/active-provider'),
  });
  useEffect(() => {
    setConsentPrompt(null);
    setConsentError(null);
  }, [agentId]);
  const expressionEffects = useQuery({
    queryKey: ['expression-effects', userId, agentId],
    enabled: !!agentId,
    retry: false,
    refetchInterval: 4000,
    queryFn: () =>
      api.get<{
        items: { id: string; createdAt?: string; outputSummary?: { expression?: string; durationMs?: number; summary?: { outputSummary?: { expression?: string } } } | null; output_summary?: { expression?: string; summary?: { outputSummary?: { expression?: string } } } | null }[];
      }>('/actions/effects/latest?limit=1'),
  });
  const latestEffect = expressionEffects.data?.items?.[expressionEffects.data.items.length - 1];
  const appearanceQuery = useQuery({
    queryKey: ['character-appearance', agentId, userId],
    enabled: Boolean(me?.agent?.id),
    queryFn: () => api.get<{ appearance: any }>(`/characters/agents/${me!.agent!.id}/appearance`),
  });
  const latestEffectExpr =
    latestEffect?.outputSummary?.expression ??
    latestEffect?.outputSummary?.summary?.outputSummary?.expression ??
    latestEffect?.output_summary?.expression ??
    latestEffect?.output_summary?.summary?.outputSummary?.expression ??
    '';
  const effectDuration = latestEffect?.outputSummary?.durationMs ?? 6000;
  useEffect(() => {
    const value = FALLBACK_ORDER.find(x => x === latestEffectExpr);
    if (!latestEffect?.id || !value || !latestEffect.createdAt) return;
    const ttl = Math.min(30000, Math.max(500, effectDuration)) - Math.max(0, Date.now() - Date.parse(latestEffect.createdAt));
    if (!(ttl > 0)) return;
    setExpressionEffect({ id: latestEffect.id, expression: value });
    const t = window.setTimeout(() => setExpressionEffect(null), ttl);
    return () => window.clearTimeout(t);
  }, [latestEffect?.id, latestEffectExpr, latestEffect?.createdAt, effectDuration]);

  const convQuery = useQuery({
    // 缓存键含用户 + 伙伴 + 路由会话 id，避免切换账号/伙伴/历史会话时复用旧缓存。
    queryKey: ['conversation', userId, agentId, routeConversationId ?? 'canonical'],
    enabled: !!agentId && !!userId,
    queryFn: async () => {
      if (routeConversationId) {
        const encoded = encodeURIComponent(routeConversationId);
        const [convRaw, hist] = await Promise.all([
          api.get<Conversation | ConversationPayload>(`/conversations/${encoded}`),
          api.get<{ items: Message[]; nextCursor?: string | null; hasMoreOlder?: boolean }>(
            `/conversations/${encoded}/messages?direction=latest&limit=100`,
          ),
        ]);
        const conversation =
          convRaw && typeof convRaw === 'object' && 'conversation' in (convRaw as ConversationPayload)
            ? (convRaw as ConversationPayload).conversation
            : (convRaw as Conversation);
        return {
          conversation,
          messages: hist.items ?? [],
          nextCursor: hist.nextCursor ?? null,
          hasMoreOlder: hist.hasMoreOlder,
        } satisfies ConversationPayload;
      }
      return api.get<ConversationPayload>(`/agents/${agentId}/conversation`);
    },
  });
  const conversationId = convQuery.data?.conversation?.id ?? null;
  convRef.current = conversationId;
  async function confirmMachine(ticket: string) {
    if (!receipt?.choices || receipt.saving || busy || !conversationId || !agentId ||
      receipt.scope !== draftKey + ':' + conversationId) return;
    const inFlight = { ...receipt, saving: true };
    setReceipt(inFlight);
    let result: CameraReply;
    try {
      result = await api.post<CameraReply>('/workbench/filmcam/confirm', { conversationId, ticket });
    } catch (err) {
      result = { text: err instanceof ApiError && err.status < 500 ? err.message :
        '暂时没拿到回执，请先查台账，避免重复记入。' };
    }
    setReceipt(current => current === inFlight ?
      { scope: inFlight.scope, question: inFlight.question, text: result.text } : current);
  }

  // 新伙伴激活后，在身份/对话/缓存一致前锁定发送。
  const switching = !!agentId && !!userId && (!convQuery.isSuccess || (convQuery.isFetching && !convQuery.data));

  useEffect(() => {
    if (me && !agentId) {
      // 创建引导由 /partners?onboarding=1 承接（保留原有入口）。
    }
  }, [me, agentId]);

  useEffect(() => {
    if (convQuery.error instanceof ApiError && convQuery.error.code === 'PARTNER_REQUIRED') {
      setSendError('请先创建并选择伙伴。');
    } else if (convQuery.error && (convQuery.error as ApiError).code) {
      setSendError(convQuery.error instanceof Error ? convQuery.error.message : '会话加载失败');
    }
  }, [convQuery.error]);

  // U1-B：切换伙伴立即中止旧 SSE/上传/轮询引用，清理旧生成流与界面反馈；草稿/附件保留在各自伙伴内存槽。
  useEffect(() => {
    sendAbortRef.current?.abort();
    sendAbortRef.current = null;
    uploadAbortRef.current?.abort();
    uploadAbortRef.current = null;
    sendTokenRef.current += 1;
    uploadTokenRef.current += 1;
    historyTokenRef.current += 1;
    setReceipt(null);
    setStreaming('');
    setPendingUser(null);
    setBusy(false);
    setStopping(false);
    setUploading(false);
    setSendError(null);
    setProposals([]);
    setSpeakingMeta(null);
    setExpressionEffect(null);
    setTone(null);
    setShowAddMenu(false);
    setShowCapture(false);
    setShowMediaSession(false);
    setProfileOpen(false);
    setSearchOpen(false);
    setSearchResults([]);
    setSearchNotice(null);
    setLocatedItems(null);
    setLocatedTargetId(null);
    setOlder([]);
    setOlderCursor(null);
    setHasOlder(false);
    setHasNewBelow(false);
    nearBottomRef.current = true;
    setNearBottom(true);
    autoLocatedRef.current = null;
    bridgeKeyRef.current = null;
    bridgeSeqRef.current += 1;
    // 切换伙伴/离开会话：取消尚未确认上传的本地预览文件，确保零上传、无对象 URL 泄漏。
    const pendingBefore = pendingUploadsRef.current;
    for (const list of Object.values(pendingBefore)) {
      for (const item of list) if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    }
    setPendingUploadsByAgent({});
  }, [agentId, userId, routeConversationId]);

  // 组件卸载（登出/离开）：中止流与上传，释放所有伙伴附件预览 URL。
  useEffect(() => {
    return () => {
      sendAbortRef.current?.abort();
      uploadAbortRef.current?.abort();
      for (const list of Object.values(attachedByAgentRef.current)) {
        for (const a of list) if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
      }
      for (const list of Object.values(pendingUploadsRef.current)) {
        for (const item of list) if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
      bridgeSeqRef.current += 1;
    };
  }, []);
  const attachedByAgentRef = useRef(attachedByAgent);
  attachedByAgentRef.current = attachedByAgent;

  // A1：撤销授权立即停本地采集/播放（卸载面板触发轨道清理）、中止在途请求、阻止迟到结果并清理失效缓存。
  useEffect(() => {
    const onConsentRevoked = () => {
      sendAbortRef.current?.abort('consent_revoked');
      uploadAbortRef.current?.abort('consent_revoked');
      sendTokenRef.current += 1;
      uploadTokenRef.current += 1;
      setShowCapture(false);
      setShowMediaSession(false);
      setStreaming('');
      setPendingUser(null);
      setBusy(false);
      setUploading(false);
      setConsentPrompt(null);
      for (const list of Object.values(attachedByAgentRef.current)) {
        for (const a of list) if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
      }
      for (const list of Object.values(pendingUploadsRef.current)) {
        for (const item of list) if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
      setAttachedByAgent({});
      setPendingUploadsByAgent({});
      setSendError('授权已撤销：已停止本地采集/播放与在途生成，待发送附件缓存已清除；原文字草稿保留。');
      qc.invalidateQueries();
    };
    window.addEventListener('pilgrim:consent-revoked', onConsentRevoked);
    return () => window.removeEventListener('pilgrim:consent-revoked', onConsentRevoked);
  }, [qc]);

  // 规范对话切换：清空分页状态并回到最新。
  useEffect(() => {
    historyTokenRef.current += 1;
    setOlder([]);
    setOlderCursor(convQuery.data?.nextCursor ?? null);
    setHasOlder(convQuery.data?.hasMoreOlder ?? !!convQuery.data?.nextCursor);
    setLocatedItems(null);
    setLocatedTargetId(null);
    setHasNewBelow(false);
    nearBottomRef.current = true;
    setNearBottom(true);
    bridgeKeyRef.current = null;
    bridgeSeqRef.current += 1;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId, agentId, userId, routeConversationId]);

  const items = useMemo(() => {
    return sortChronological(mergeById(older, convQuery.data?.messages ?? []));
  }, [older, convQuery.data?.messages]);
  const olderIdsRef = useRef<Set<string>>(new Set());
  olderIdsRef.current = new Set(older.map((m) => m.id));
  const displayItems = locatedItems ?? items;

  // U1-C：已经上翻历史后，若最新窗口因新消息向前滑动（nextCursor/窗口首条变化），
  // 用旧 cursor 拉取一次桥接页填平“已加载旧消息”与“最新窗口”之间的缺口；旧 olderCursor 仍可继续上翻。
  const latestBridgeKey = useMemo(() => {
    const latest = convQuery.data?.messages ?? [];
    const cursor = convQuery.data?.nextCursor;
    if (!conversationId || !cursor || latest.length === 0) return null;
    return `${conversationId}:${cursor}:${latest[0]?.id ?? ''}:${latest.length}`;
  }, [conversationId, convQuery.data?.nextCursor, convQuery.data?.messages]);

  useEffect(() => {
    if (!latestBridgeKey || !conversationId || !agentId || !userId) return;
    // 尚未上翻过历史：只记录当前最新窗口基线，不触发桥接；否则首次“加载更早”会被误判为窗口滑动。
    if (older.length === 0) {
      bridgeKeyRef.current = latestBridgeKey;
      return;
    }
    if (bridgeKeyRef.current === latestBridgeKey) return;
    const cursor = convQuery.data?.nextCursor;
    if (!cursor) return;
    bridgeKeyRef.current = latestBridgeKey;
    const targetConv = conversationId;
    const targetAgent = agentId;
    const token = historyTokenRef.current;
    const seq = bridgeSeqRef.current + 1;
    bridgeSeqRef.current = seq;
    void (async () => {
      try {
        let cursorToUse: string | null = cursor;
        for (let page = 0; page < 10 && cursorToUse; page += 1) {
          const res: { items: Message[]; nextCursor?: string | null } = await api.get<{
            items: Message[];
            nextCursor?: string | null;
          }>(
            `/conversations/${targetConv}/messages?direction=latest&limit=200&cursor=${encodeURIComponent(cursorToUse)}`,
          );
          if (seq !== bridgeSeqRef.current || token !== historyTokenRef.current) return;
          if (agentRef.current !== targetAgent || convRef.current !== targetConv) return;
          if (!res.items?.length) break;
          const overlapsLoadedOlder = res.items.some((m) => olderIdsRef.current.has(m.id));
          setOlder((cur) => sortChronological(mergeById(cur, res.items)));
          // 已追平到原先加载的旧消息边界，缺口填平即停止；否则继续用游标向前桥接（上限 10 页防止异常循环）。
          if (overlapsLoadedOlder || !res.nextCursor || res.nextCursor === cursorToUse) break;
          cursorToUse = res.nextCursor;
        }
      } catch {
        if (seq === bridgeSeqRef.current) bridgeKeyRef.current = null;
      }
    })();
  }, [latestBridgeKey, older.length, conversationId, agentId, userId, convQuery.data?.nextCursor]);

  // 主动消息已读按 用户+伙伴 隔离写回。
  useEffect(() => {
    if (!convQuery.data || !agentId || !userId || switching) return;
    const latestIso = new Date().toISOString();
    writeProactiveSeen(userId, agentId, latestIso);
    qc.invalidateQueries({ queryKey: ['proactive-latest', agentId] });
  }, [convQuery.data, conversationId, agentId, userId, switching, qc]);

  const refreshConversation = async () => {
    if (!agentId || !userId) return;
    await qc.invalidateQueries({ queryKey: ['conversation', userId, agentId] });
  };

  // R10：语音播放只维护说话状态/嘴形提示，不再强制写入 happy/calm 表情动作。
  const handleVoiceChange = (speaking: boolean, meta?: { sessionId: string; turnId: string; epoch: number; audio?: HTMLAudioElement; text?: string }) => {
    setSpeakingMeta(speaking ? meta ?? null : null);
  };

  // U1-B：文件/图片只暂存为本地预览，确认前不发起任何上传请求。
  const restorePendingFiles = (files: File[]) => {
    const targetAgent = agentRef.current;
    if (!targetAgent) return;
    const entries: PendingUpload[] = files.map((file) => ({
      file,
      previewUrl: file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined,
    }));
    setPendingUploadsByAgent((cur) => ({
      ...cur,
      [targetAgent]: [...(cur[targetAgent] ?? []), ...entries].slice(0, 4),
    }));
  };

  const scopesForFiles = (files: File[]): ('media.image' | 'media.audio')[] => {
    const out: ('media.image' | 'media.audio')[] = [];
    for (const f of files) {
      if (f.type.startsWith('image/') && !out.includes('media.image')) out.push('media.image');
      if (f.type.startsWith('audio/') && !out.includes('media.audio')) out.push('media.audio');
    }
    return out;
  };

  const openInlineConsent = (
    scopes: ('media.image' | 'media.audio' | 'cloud.llm')[],
    retry: () => void,
    files?: File[],
  ) => {
    setConsentError(null);
    setConsentLocation(scopes.includes('cloud.llm') ? 'approved_cloud' : 'local_only');
    setConsentPrompt({ scopes, retry, files });
  };

  const grantInlineConsent = async () => {
    const prompt = consentPrompt;
    if (!prompt || consentBusy) return;
    if (prompt.scopes.some((s) => s.startsWith('cloud.')) && consentLocation === 'local_only') {
      setConsentError('云端处理必须明确允许「仅已批准云端」或「本地或已批准云端」；仅本地授权不会发送到云端。');
      return;
    }
    setConsentBusy(true);
    setConsentError(null);
    try {
      const isCloud = prompt.scopes.includes('cloud.llm');
      await api.post('/consents', {
        scopes: prompt.scopes,
        purpose: isCloud ? '在陪伴聊天中调用模型生成回复' : '在陪伴聊天中上传并处理图片/语音',
        dataCategories: [],
        processingLocation: consentLocation,
        retentionClass: isCloud ? 'standard' : 'session',
      });
      await qc.invalidateQueries({ queryKey: ['consents'] });
      setConsentPrompt(null);
      setSendError(null);
      prompt.retry();
    } catch (err) {
      setConsentError(err instanceof Error ? err.message : '授权失败，请重试');
    } finally {
      setConsentBusy(false);
    }
  };

  const dismissInlineConsent = () => {
    const prompt = consentPrompt;
    setConsentPrompt(null);
    setConsentError(null);
    if (prompt?.files?.length) restorePendingFiles(prompt.files);
    setSendError('未授予所需同意：没有上传或发送任何内容；草稿/待上传预览已保留，不影响文字聊天。');
  };

  const stageFiles = (files: FileList | File[] | null) => {
    const targetAgent = agentRef.current;
    const targetConv = convRef.current;
    if (!targetAgent || !targetConv || !files || files.length === 0) return;
    const currentCount = attachedByAgentRef.current[targetAgent]?.length ?? 0;
    const pendingCount = pendingUploadsRef.current[targetAgent]?.length ?? 0;
    const remaining = 4 - currentCount - pendingCount;
    if (remaining <= 0) {
      setSendError('一条消息最多携带 4 个附件');
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }
    const picked = Array.from(files).slice(0, remaining);
    if (files.length > remaining) setSendError(`最多 4 个附件，已忽略多余的 ${files.length - remaining} 个文件`);
    const entries: PendingUpload[] = picked.map((file) => ({
      file,
      previewUrl: file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined,
    }));
    setPendingUploadsByAgent((cur) => ({
      ...cur,
      [targetAgent]: [...(cur[targetAgent] ?? []), ...entries],
    }));
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const removePendingUpload = (index: number) => {
    if (!agentId) return;
    setPendingUploadsByAgent((cur) => {
      const list = cur[agentId] ?? [];
      const hit = list[index];
      if (hit?.previewUrl) URL.revokeObjectURL(hit.previewUrl);
      return { ...cur, [agentId]: list.filter((_, i) => i !== index) };
    });
  };

  const clearPendingUploads = () => {
    if (!agentId) return;
    const list = pendingUploadsRef.current[agentId] ?? [];
    for (const item of list) if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    setPendingUploadsByAgent((cur) => ({ ...cur, [agentId]: [] }));
  };

  const confirmPendingUploads = () => {
    const targetAgent = agentRef.current;
    const list = pendingUploadsRef.current[targetAgent ?? ''] ?? [];
    if (!targetAgent || list.length === 0) return;
    const files = list.map((item) => item.file);
    clearPendingUploads();
    void uploadFiles(files);
  };

  // U1-B：上传绑定发起时的伙伴/对话/代次；晚到结果不落到另一伙伴，取消/切换使用 AbortSignal。
  const uploadFiles = async (files: File[]) => {
    const targetAgent = agentRef.current;
    const targetConv = convRef.current;
    if (files.length === 0 || !targetConv || !targetAgent) return;
    const currentCount = attachedByAgentRef.current[targetAgent]?.length ?? 0;
    const remaining = 4 - currentCount;
    if (remaining <= 0) {
      setSendError('一条消息最多携带 4 个附件');
      return;
    }
    const picked = files.slice(0, remaining);
    if (files.length > remaining) setSendError(`最多 4 个附件，已忽略多余的 ${files.length - remaining} 个文件`);
    const token = uploadTokenRef.current + 1;
    uploadTokenRef.current = token;
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    setUploading(true);
    try {
      for (const file of picked) {
        const form = new FormData();
        form.append('file', file, file.name);
        const res = await uploadFormData<{ media: { mediaId: string; kind: string; mimeType: string } }>(
          `/media?retentionClass=session&conversationId=${encodeURIComponent(targetConv)}`,
          form,
          { signal: controller.signal },
        );
        if (token !== uploadTokenRef.current || agentRef.current !== targetAgent || convRef.current !== targetConv || controller.signal.aborted) {
          return;
        }
        const m = res.media;
        setAttachedByAgent((cur) => {
          const list = cur[targetAgent] ?? [];
          if (list.length >= 4 || list.some((x) => x.mediaId === m.mediaId)) return cur;
          return {
            ...cur,
            [targetAgent]: [
              ...list,
              { mediaId: m.mediaId, kind: m.kind, mimeType: m.mimeType, name: file.name, previewUrl: m.kind === 'image' ? URL.createObjectURL(file) : undefined },
            ],
          };
        });
      }
    } catch (err) {
      if (controller.signal.aborted || token !== uploadTokenRef.current) return;
      if (agentRef.current !== targetAgent) return;
      const code = err instanceof ApiError ? err.code : '';
      if (code === 'CONSENT_REQUIRED') {
        const scopes = scopesForFiles(picked);
        if (scopes.length > 0) {
          openInlineConsent(scopes, () => void uploadFiles(picked), picked);
          setSendError(null);
        } else {
          setSendError(err instanceof Error ? err.message : '上传前需要补充授权');
        }
      } else if (code === 'MEDIA_TOO_LARGE') setSendError('附件超过大小或时长限制（图片≤10MB，音频≤25MB且≤60秒，文件≤20MB）。');
      else if (code === 'MEDIA_UNSUPPORTED') setSendError('不支持的文件类型（仅 jpeg/png/webp/gif、m4a/wav/mp3/ogg、pdf/txt/md/docx）。');
      else setSendError(err instanceof Error ? err.message : '附件上传失败');
    } finally {
      if (uploadAbortRef.current === controller) uploadAbortRef.current = null;
      if (token === uploadTokenRef.current) setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const removeAttachment = (mediaId: string) => {
    if (!agentId) return;
    setAttachedByAgent((cur) => {
      const list = cur[agentId] ?? [];
      const hit = list.find((a) => a.mediaId === mediaId);
      if (hit?.previewUrl) URL.revokeObjectURL(hit.previewUrl);
      return { ...cur, [agentId]: list.filter((a) => a.mediaId !== mediaId) };
    });
  };

  const mediaIdsKey = attached.map((a) => a.mediaId).join(',');
  const send = async (options?: { content?: string }) => {
    const content = (options?.content ?? draft).trim();
    const targetAgent = agentId;
    const targetConv = conversationId;
    const targetAttached = attached;
    const targetRouteConv = routeConversationId ?? null;
    if (pendingUploads.length > 0) {
      setSendError('请先点击“确认上传”或“取消”处理待上传附件。');
      return;
    }
    if ((!content && targetAttached.length === 0) || !targetConv || !targetAgent || busy || receipt?.saving || uploading || switching) return;
    if (agentRef.current !== targetAgent || convRef.current !== targetConv) return;
    // 被中止/切换伙伴时恢复 A 的草稿，但不覆盖 A 槽位中用户已经新输入的内容。
    const restoreDraft = () => {
      restoreDraftFor(targetAgent, content);
    };
    // 幂等键按 用户+伙伴+规范对话 隔离；A 的待发 retry 键不会带到 B。
    const scopeKey = `${userId}:${targetAgent}:${targetConv}`;
    const pendingKey = `${content}|${mediaIdsKey}`;
    const existing = pendingByScopeRef.current.get(scopeKey);
    const cmid =
      existing && existing.key === pendingKey ? existing.cmid : newClientMessageId();
    pendingByScopeRef.current.set(scopeKey, { cmid, key: pendingKey });

    const token = sendTokenRef.current + 1;
    sendTokenRef.current = token;
    const controller = new AbortController();
    sendAbortRef.current = controller;
    const mediaIds = targetAttached.map((a) => a.mediaId);
    // 打断并发送时可能已有更新的草稿正在输入，自动补发不覆盖新草稿。
    if (options?.content === undefined) setDraft('');
    setSendError(null);
    setProposals([]);
    setReceipt(null);
    setPendingUser(content || (targetAttached.some((a) => a.kind === 'image') ? '发送了图片附件' : '发送了语音/文件附件'));
    setStreaming('');
    setBusy(true);
    setTone(null);
    let replySample = '';
    setHasNewBelow(false);
    nearBottomRef.current = true;
    window.setTimeout(() => scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight }), 0);
    const stillSame = () =>
      token === sendTokenRef.current && agentRef.current === targetAgent && convRef.current === targetConv && !controller.signal.aborted;
    const streamNormalizer = new AssistantOutputNormalizer();
    try {
      const finalData = await postSse(
        targetRouteConv
          ? `/conversations/${encodeURIComponent(targetRouteConv)}/messages`
          : `/agents/${targetAgent}/conversation/messages`,
        { content, clientMessageId: cmid, ...(mediaIds.length ? { mediaIds } : {}) },
        {
          signal: controller.signal,
          onEvent: (event, data) => {
            if (!stillSame()) return;
            if ((event === 'expense_reply' || event === 'filmcam_reply') && typeof data?.text === 'string') {
              setReceipt({
                scope: scopeKey, question: content, text: data.text,
                choices: event === 'filmcam_reply' ? data.choices : undefined,
              });
            }
            if(event==='private_tool'&&data){
              setPrivateReply({scope:draftKey,item:data});
              void qc.invalidateQueries({queryKey:['pending-center']});
            }
            if (event === 'delta' && data?.text) {
              const pieces = streamNormalizer.push(String(data.text));
              if (pieces.length) {
                replySample = (replySample + pieces.join('')).slice(0, 512);
                setStreaming((s) => s + pieces.join(''));
              }
            }
            else if (event === 'action_proposal' && data) setProposals((cur) => [...cur, data as ActionProposalNotice]);
            else if (event === 'media_observation' && data?.failures?.length) {
              setSendError(`部分附件未能理解：${(data.failures as { message?: string }[]).map((f) => f.message).filter(Boolean).join('；')}`);
            }
          },
        },
      );
      if (!stillSame()) return;
      const stopped = finalData?.cancelled === true || finalData?.reason === 'user_stopped';
      const autoSending = Boolean(
        interruptPendingRef.current &&
        interruptPendingRef.current.agentId === targetAgent &&
        interruptPendingRef.current.conversationId === targetConv,
      );
      if (stopped) {
        if (!autoSending) {
          setSendError('已停止生成，本轮回复未保存；再次发送将重试同一消息。');
          restoreDraft();
        }
      } else {
        const mood = replyExpression(replySample);
        if (mood !== 'calm') setTone({ expression: mood });
        void qc.invalidateQueries({ queryKey: ['expression-effects', userId, targetAgent] });
        pendingByScopeRef.current.delete(scopeKey);
        for (const a of targetAttached) if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
        setAttachedByAgent((cur) => ({ ...cur, [targetAgent]: [] }));
      }
      await refreshConversation();
    } catch (err) {
      const autoSending = Boolean(
        interruptPendingRef.current &&
        interruptPendingRef.current.agentId === targetAgent &&
        interruptPendingRef.current.conversationId === targetConv,
      );
      if (!stillSame()) {
        // 发送中被切换伙伴/离开会话/主动取消导致中止：A 槽位的草稿必须恢复。
        if (!autoSending && (controller.signal.aborted || agentRef.current !== targetAgent || convRef.current !== targetConv)) {
          restoreDraft();
        }
        return;
      }
      if (controller.signal.aborted) {
        if (!autoSending) restoreDraft();
        return;
      }
      const code = err instanceof ApiError ? err.code : '';
      if (code === 'CONSENT_REQUIRED') {
        setSendError(null);
        openInlineConsent(['cloud.llm'], () => { void sendRef.current(); });
      }
      else if (code === 'PARTNER_REQUIRED') setSendError('请先创建并选择伙伴。');
      else if (code === 'IDEMPOTENCY_CONFLICT') {
        pendingByScopeRef.current.delete(scopeKey);
        setSendError('重复的消息标识冲突，请重新发送。');
      } else setSendError(err instanceof Error ? err.message : '发送失败，请重试');
      restoreDraft();
      await refreshConversation();
    } finally {
      if (token === sendTokenRef.current) {
        setBusy(false);
        setStopping(false);
        setPendingUser(null);
        setStreaming('');
        if (sendAbortRef.current === controller) sendAbortRef.current = null;
      }
    }
  };
  sendRef.current = send;

  // 生成期间点击“打断并发送”或按 Enter：当前轮停止后，自动发送已暂存的新输入。
  useEffect(() => {
    if (busy) return;
    const pending = interruptPendingRef.current;
    if (!pending) return;
    if (agentRef.current !== pending.agentId || convRef.current !== pending.conversationId) {
      interruptPendingRef.current = null;
      return;
    }
    interruptPendingRef.current = null;
    void sendRef.current({ content: pending.content });
  }, [busy]);

  const stop = async () => {
    const targetAgent = agentRef.current;
    const targetConv = convRef.current;
    if (!targetConv || !busy || stopping) return;
    setStopping(true);
    try {
      await api.post(
        routeConversationId
          ? `/conversations/${encodeURIComponent(targetConv)}/stop`
          : `/agents/${targetAgent}/conversation/stop`,
      );
    } catch (err) {
      const pending = interruptPendingRef.current;
      if (pending && pending.conversationId === targetConv) {
        interruptPendingRef.current = null;
        restoreDraftFor(pending.agentId, pending.content);
      }
      setSendError(err instanceof Error ? err.message : '停止生成失败');
      setStopping(false);
    }
  };

  const interruptAndSend = async () => {
    const content = draft.trim();
    const targetAgent = agentRef.current;
    const targetConv = convRef.current;
    if (!content || !targetAgent || !targetConv || !busy || stopping) return;
    if (pendingUploads.length > 0 || uploading) {
      setSendError('请先处理当前附件，再打断并发送文字。');
      return;
    }
    interruptPendingRef.current = { agentId: targetAgent, conversationId: targetConv, content };
    setDraft('');
    setSendError(null);
    await stop();
  };

  const loadOlder = async () => {
    const targetConv = conversationId;
    const targetAgent = agentId;
    if (!targetConv || !targetAgent || !olderCursor || loadingOlder || locatedItems) return;
    const token = historyTokenRef.current;
    setLoadingOlder(true);
    try {
      const res = await api.get<{ items: Message[]; nextCursor?: string | null; hasMoreOlder?: boolean }>(
        `/conversations/${targetConv}/messages?direction=latest&limit=100&cursor=${encodeURIComponent(olderCursor)}`,
      );
      if (token !== historyTokenRef.current || agentRef.current !== targetAgent || convRef.current !== targetConv) return;
      const el = scrollRef.current;
      if (el) preserveScrollRef.current = { height: el.scrollHeight, top: el.scrollTop };
      setOlder((cur) => mergeById(res.items, cur));
      setOlderCursor(res.nextCursor ?? null);
      setHasOlder(res.hasMoreOlder ?? !!res.nextCursor);
    } catch {
      if (token === historyTokenRef.current) setSendError('更早的消息加载失败，请重试');
    } finally {
      if (token === historyTokenRef.current) setLoadingOlder(false);
    }
  };

  const runSearch = async (append = false) => {
    if (!conversationId || !agentId) return;
    if (!append && !searchQ.trim() && !searchFrom && !searchTo && !searchKind) {
      setSearchNotice('请输入关键词、日期或选择附件类型中的至少一项。');
      return;
    }
    const targetConv = conversationId;
    const targetAgent = agentId;
    const token = historyTokenRef.current;
    setSearchBusy(true);
    setSearchNotice(null);
    try {
      const p = new URLSearchParams();
      if (searchQ.trim()) p.set('q', searchQ.trim());
      if (searchFrom) p.set('from', searchFrom);
      if (searchTo) p.set('to', searchTo);
      if (searchKind) p.set('kinds', searchKind);
      p.set('tz', searchTz || localTimeZone());
      p.set('limit', '30');
      if (append && searchCursor) p.set('cursor', searchCursor);
      const res = await api.get<{ items: SearchResult[]; nextCursor?: string | null }>(
        `/conversations/${targetConv}/messages/search?${p.toString()}`,
      );
      if (token !== historyTokenRef.current || agentRef.current !== targetAgent || convRef.current !== targetConv) return;
      setSearchResults((cur) => (append ? [...cur, ...res.items] : res.items));
      setSearchCursor(res.nextCursor ?? null);
      if (!res.items.length && !append) setSearchNotice('没有找到符合条件的消息（仅搜索当前伙伴可访问的历史）。');
    } catch (err) {
      if (token === historyTokenRef.current) setSearchNotice(err instanceof Error ? err.message : '搜索失败，请重试');
    } finally {
      if (token === historyTokenRef.current) setSearchBusy(false);
    }
  };

  const locateMessage = async (messageId: string, closeSearch = true) => {
    const targetConv = conversationId;
    const targetAgent = agentId;
    if (!targetConv || !targetAgent) return;
    const token = historyTokenRef.current;
    setSearchNotice(null);
    try {
      const res = await api.get<LocatePayload>(
        `/conversations/${targetConv}/messages/locate?messageId=${encodeURIComponent(messageId)}&before=20&after=20`,
      );
      if (token !== historyTokenRef.current || agentRef.current !== targetAgent || convRef.current !== targetConv) return;
      if (res.unavailable || !res.items?.length) {
        setSearchNotice('原消息已不可见或无权访问（已删除/失效的内容不会展示旧摘要或链接）。');
        return;
      }
      setLocatedItems(res.items);
      setLocatedTargetId(res.targetMessageId ?? messageId);
      if (closeSearch) setSearchOpen(false);
    } catch (err) {
      if (token === historyTokenRef.current) setSearchNotice(err instanceof Error ? err.message : '无法定位到原消息');
    }
  };

  // 从共同回忆/深链跳转：/chat?messageId=... 自动定位原消息。
  useEffect(() => {
    const target = searchParams.get('messageId');
    if (!target || !conversationId || switching) return;
    const key = `${agentId}:${conversationId}:${target}`;
    if (autoLocatedRef.current === key) return;
    autoLocatedRef.current = key;
    void locateMessage(target, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, conversationId, agentId, switching]);

  useEffect(() => {
    if (!locatedItems || !locatedTargetId) return;
    window.setTimeout(() => {
      document.getElementById(`msg-${locatedTargetId}`)?.scrollIntoView({ block: 'center' });
    }, 0);
  }, [locatedItems, locatedTargetId]);

  const scrollToBottom = () => {
    nearBottomRef.current = true;
    setNearBottom(true);
    setHasNewBelow(false);
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
  };

  // 仅当用户接近底部时随流式/新消息滚动；浏览旧内容时不抢滚动位置。
  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    nearBottomRef.current = bottom;
    setNearBottom(bottom);
    if (bottom) setHasNewBelow(false);
  };

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const saved = preserveScrollRef.current;
    if (saved) {
      preserveScrollRef.current = null;
      el.scrollTop = el.scrollHeight - saved.height + saved.top;
      return;
    }
    if (nearBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [displayItems, streaming, pendingUser, proposals, receipt]);

  useEffect(() => {
    if (convQuery.dataUpdatedAt && !nearBottomRef.current && !locatedItems) setHasNewBelow(true);
  }, [convQuery.dataUpdatedAt, locatedItems]);

  const closeMenus = () => {
    setShowAddMenu(false);
    setProfileOpen(false);
  };

  if (me && !agentId) {
    return (
      <div className="panel">
        <Empty text={isOwner ? '还没有伙伴，请先在「设置 → 伙伴管理」创建伙伴。' : '当前账号尚未绑定伙伴，请联系所有者为你配置后再开始聊天。'} />
      </div>
    );
  }

  const showAlertImage = showCapture || showMediaSession;
  const canSend = !receipt?.saving && (!!draft.trim() || attached.length > 0) && pendingUploads.length === 0;

  return (
    <div data-testid="chat-page" className="talk chat-layout">
      <div className="chatbar line">
        <button
          type="button"
          data-testid="chat-profile-button"
          aria-haspopup="menu"
          aria-expanded={profileOpen}
          onClick={() => {
            setProfileOpen((v) => !v);
            setShowAddMenu(false);
          }}
          className="chat-profile-btn"
        >
          {me?.agent?.avatarUrl ? (
            <img src={me.agent.avatarUrl} alt="" className="who-avatar" />
          ) : (
            <span className="who-avatar" aria-hidden>
              {(me?.agent?.name ?? 'P').slice(0, 1)}
            </span>
          )}
          <span className="chatbar-title grow">
            <h1>{me?.agent?.name ?? '对话'}</h1>
            <span
              className="muted"
              title="仅表示文字聊天可用；语音/视频需显式开启并授予同意"
            >
              {busy ? '正在回复…' : switching ? '正在切换伙伴…' : '可以聊天'}
            </span>
          </span>
        </button>

        <div className="chatbar-actions">
          {speakingMeta && (
            <span
              data-testid="speaking-status"
              aria-live="polite"
              className="tag green speaking"
              title="语音正在播放（不做未实现的音素级口型）"
            >
              🔊 正在说话
            </span>
          )}
          {expression && expression !== 'calm' && (
            <span
              data-testid="expression-status"
              aria-live="polite"
              className="tag blue expression hidden sm:inline-flex"
              title="伙伴表情状态"
            >
              {EXPRESSION_EMOJI[expression] ?? '🙂'}{' '}
              {EXPRESSION_LABEL[expression]}
            </span>
          )}
          <button
            type="button"
            data-testid="toggle-character-stage"
            aria-label={showStage ? '形象模式：切换回标准模式（不新建会话、不丢草稿）' : '标准模式：切换为形象模式（不新建会话、不丢草稿）'}
            title="标准模式仅文字；形象模式叠加立绘。切换不新建会话、不丢失输入草稿。"
            aria-expanded={showStage}
            aria-pressed={showStage}
            onClick={() => setShowStage((v) => !v)}
            className="pill-btn"
          >
            <Icon name={showStage ? 'image' : 'chat'} className="h-4 w-4" />
            <span className="hidden sm:inline">{showStage ? '形象模式' : '标准模式'}</span>
          </button>
          <button
            type="button"
            data-testid="chat-search-toggle"
            aria-label="搜索聊天历史"
            aria-expanded={searchOpen}
            onClick={() => {
              setSearchOpen((v) => !v);
              closeMenus();
            }}
            className="tool"
            title="搜索历史消息"
          >
            <Icon name="search" className="glyph" />
          </button>
          <button
            type="button"
            data-testid="toggle-media-session"
            aria-label="语音/视频会话"
            aria-expanded={showMediaSession}
            aria-pressed={showMediaSession}
            onClick={() => {
              closeMenus();
              if (!showMediaSession) setShowCapture(false);
              setShowMediaSession((v) => !v);
            }}
            className="pill-btn"
          >
            <Icon name="video" className="glyph" />
            <span className="hidden sm:inline">语音/视频</span>
          </button>
        </div>

        {profileOpen && (
          <div role="menu" aria-label="伙伴简介" className="profile-pop">
            <div className="muted">
              <strong style={{ color: 'var(--text)', fontSize: 14 }}>{me?.agent?.name ?? '伙伴'}</strong>
              <p>{me?.agent?.tagline || '当前伙伴。可在个人资料查看完整人设、身份与版本记录。'}</p>
            </div>
            <a href="/companion" className="pop-item">个人资料</a>
            <a href="/memories" className="pop-item">共同回忆</a>
            {isOwner && (
              <a href="/partners" className="pop-item">切换 / 管理伙伴</a>
            )}
          </div>
        )}
      </div>

      {showStage && me?.agent?.id && (
        <div className="stage-float pointer-events-none" aria-hidden>
          <CharacterStage
            key={agentId}
            appearance={appearanceQuery.data?.appearance ?? null}
            avatarUrl={me.agent.avatarUrl ?? null}
            name={me.agent.name}
            expression={expression ?? (speakingMeta?.text ? replyExpression(speakingMeta.text) : 'calm')}
            online={onlineCoreEnabled(userId ?? '')}
            audio={speakingMeta?.audio}
            speaking={Boolean(speakingMeta)}
            hidden={Boolean(appearanceQuery.data?.appearance?.display?.hidden)}
            scale={Number(appearanceQuery.data?.appearance?.display?.scale ?? 1)}
          />
        </div>
      )}

      {/* U1-C 历史搜索/筛选面板（未加载历史全文搜索、日期跳转、图片/语音/文件筛选） */}
      {searchOpen && (
        <div data-testid="chat-search-panel" className="search-panel">
          <div className="row">
            <input
              aria-label="搜索历史消息内容"
              placeholder="搜索未加载的历史全文…"
              value={searchQ}
              onChange={(e) => setSearchQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) void runSearch(false);
              }}
              className="flex-1 min-w-[160px]"
            />
            <label className="row">
              从
              <input
                type="date"
                aria-label="起始日期"
                value={searchFrom}
                onChange={(e) => setSearchFrom(e.target.value)}
              />
            </label>
            <label className="row">
              至
              <input
                type="date"
                aria-label="结束日期"
                value={searchTo}
                onChange={(e) => setSearchTo(e.target.value)}
              />
            </label>
            <select aria-label="附件类型筛选" value={searchKind} onChange={(e) => setSearchKind(e.target.value)}>
              <option value="">全部类型</option>
              <option value="image">图片</option>
              <option value="audio">语音</option>
              <option value="file">文件</option>
            </select>
            <select
              aria-label="日期时区"
              value={searchTz}
              onChange={(e) => setSearchTz(e.target.value)}
              className="max-w-[150px]"
            >
              <option value={localTimeZone()}>本地时区（{localTimeZone()}）</option>
              <option value="Asia/Shanghai">Asia/Shanghai</option>
              <option value="UTC">UTC</option>
            </select>
            <Button type="button" onClick={() => void runSearch(false)} disabled={searchBusy}>
              {searchBusy ? '搜索中…' : '搜索'}
            </Button>
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                setSearchOpen(false);
                setSearchNotice(null);
              }}
            >
              关闭
            </Button>
          </div>
          {searchNotice && (
            <div className="muted" role="status">
              {searchNotice}
            </div>
          )}
          {searchResults.length > 0 && (
            <div className="results">
              {searchResults.map((r) => (
                <button key={r.id} type="button" onClick={() => void locateMessage(r.id)} className="result-item">
                  <span className="muted" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <span>{r.role === 'user' ? '我' : '伙伴'}</span>
                    <span>{formatLocal(r.createdAt)}</span>
                    {r.unavailable && <Badge tone="amber">内容已不可见</Badge>}
                  </span>
                  <span>
                    {r.unavailable
                      ? '该内容已不可见或已删除'
                      : r.role === 'assistant'
                        ? stripMessageProvenance(r.snippet || r.content.slice(0, 120)) || '（无正文）'
                        : r.snippet || r.content.slice(0, 120)}
                  </span>
                </button>
              ))}
              {searchCursor && (
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => void runSearch(true)}
                  disabled={searchBusy}
                >
                  加载更多搜索结果
                </Button>
              )}
            </div>
          )}
        </div>
      )}

      {locatedItems && (
        <div data-testid="located-banner" className="located-bar">
          <span>正在查看历史定位结果 · 原消息已高亮</span>
          <button
            type="button"
            data-testid="back-to-latest"
            onClick={() => {
              setLocatedItems(null);
              setLocatedTargetId(null);
              setHasNewBelow(false);
              scrollToBottom();
            }}
            className="btn secondary small"
          >
            回到最新
          </button>
        </div>
      )}

      <div ref={scrollRef} onScroll={onScroll} data-testid="message-scroll" className="thread">
        {convQuery.isLoading || switching ? (
          <Spinner text="加载当前伙伴的历史消息…" />
        ) : convQuery.isError ? (
          <Empty text="对话加载失败，请刷新重试" />
        ) : displayItems.length === 0 && !pendingUser && !streaming && receipt?.scope!==draftKey+":"+conversationId ? (
          <section className="welcome">
            {!showStage && <Horizon />}
            <h2>和{me?.agent?.name||'伙伴'}聊聊吧</h2>
            <p>从今天的一件小事开始。</p>
            <div className="welcome-actions">
              <button type="button" onClick={()=>{if(!draft)setDraft('今天我想和你聊聊');messageBox.current?.focus();}}>
                <Icon name="edit" className="glyph" />写下近况
              </button>
              {isOwner&&<button type="button" disabled={!conversationId} onClick={()=>setToolsOpen(true)}>
                <Icon name="plugin" className="glyph" />私聊工具
              </button>}
            </div>
          </section>
        ) : (
          <>
            {!locatedItems && (
              <div className="loadmore">
                {hasOlder && olderCursor ? (
                  <button
                    type="button"
                    data-testid="load-older-messages"
                    disabled={loadingOlder}
                    onClick={() => void loadOlder()}
                    className="btn secondary small"
                  >
                    {loadingOlder ? '加载更早消息…' : '加载更早的消息'}
                  </button>
                ) : (
                  <span className="muted" style={{ fontSize: 11 }}>已到最早的消息</span>
                )}
              </div>
            )}
            {displayItems
              .filter(
                (m) =>
                  !(
                    m.role === 'system' &&
                    (m.meta?.synthetic === true || m.meta?.inputProvenance === 'system_context')
                  ),
              )
              .map((m,index,items) => {
                const same=items[index-1]?.role===m.role;
                const inferred =
                  m.meta?.inputKind === 'transcript' ||
                  !!m.meta?.transcriptionOf ||
                  m.meta?.inputProvenance === 'agent_inference';
                return (
                  <div
                    key={m.id}
                    id={`msg-${m.id}`}
                    data-message-id={m.id}
                    data-synthetic={m.meta?.synthetic === true ? 'true' : undefined}
                    className={'msg-item' + (same?' consecutive':'') + (m.id === locatedTargetId ? ' msg-target' : '')}
                  >
                    {inferred && (
                      <div data-testid="message-source-label" className="msg-source-label">
                        <span className="tag amber">语音转写/模型推断（非用户明确陈述）</span>
                      </div>
                    )}
                    <MessageBubble
                      id={m.id}
                      createdAt={m.createdAt}
                      role={m.role}
                      content={m.unavailable ? '该消息内容已不可见或已删除。' : m.content}
                      attachments={
                        Array.isArray(m.meta?.attachments)
                          ? (m.meta!.attachments as MessageAttachment[])
                          : []
                      }
                      hasObservation={
                        Array.isArray(m.meta?.observationRefs) &&
                        (m.meta!.observationRefs as unknown[]).length > 0
                      }
                      proactive={m.meta?.proactive === true}
                      proactiveContext={m.proactiveContext ?? null}
                      citations={m.role === 'assistant' ? (m.citations ?? []) : []}
                      citationInvalidated={
                        m.role === 'assistant' &&
                        (m.citationInvalidated === true || Boolean(m.meta?.citationInvalidatedAt))
                      }
                      conversationId={conversationId}
                    />
                  </div>
                );
              })}
            {!pendingUser && receipt && receipt.scope === draftKey + ':' + conversationId && (
              <section role="status" className="expense-turn">
                <MessageBubble role="user" content={receipt.question} />
                <MessageBubble role="assistant" content={receipt.text} />
                {!!receipt.choices?.length && (
                  <div className="stack-sm camera-choices">
                    {receipt.choices.map(({ label, ticket }) => (
                      <Button key={ticket} variant="secondary" disabled={busy || receipt.saving}
                        onClick={() => void confirmMachine(ticket)}>{label}</Button>
                    ))}
                    <Button variant="ghost" disabled={receipt.saving}
                      onClick={() => setReceipt({ ...receipt, choices: undefined, text: '已取消，台账没有改动。' })}>
                      {receipt.saving ? '正在核对回执…' : '取消'}
                    </Button>
                  </div>
                )}
                <small>私密回执 · 仅本次显示</small>
              </section>
            )}
            {pendingUser && <MessageBubble role="user" content={pendingUser} />}
            {streaming && <MessageBubble role="assistant" content={streaming} streaming />}
            {busy && !streaming && <div className="typing">伙伴正在思考…</div>}
            {proposals.length > 0 && (
              <div className="notice blue notice-block stack">
                <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--accent)' }}>
                  本轮回复包含需要确认的操作（等待确认）：
                </div>
                {proposals.map((p, i) => (
                  <div key={i} className="cluster" style={{ fontSize: 12 }}>
                    <span className="code" style={{ padding: '2px 6px' }}>{p.toolName}</span>
                    {p.rejected ? (
                      <>
                        <Badge tone="red">已拒绝</Badge>
                        <span style={{ color: 'var(--danger)' }}>
                          {[p.code, p.message].filter(Boolean).join('：')}
                        </span>
                      </>
                    ) : (
                      <>
                        {p.state && <Badge tone="amber">{p.state}</Badge>}
                        {p.decision && <Badge tone="amber">{p.decision}</Badge>}
                      </>
                    )}
                    <a href="/actions" className="inline-link">查看操作与授权</a>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
        {!nearBottom && (
          <button
            type="button"
            data-testid="jump-to-latest"
            onClick={scrollToBottom}
            className="btn secondary small jump"
          >
            {hasNewBelow || streaming ? '有新消息 · 回到最新' : '回到最新'}
          </button>
        )}
      </div>

      {showAlertImage && (
        <div className="chat-session-panel">
          <div className="inner">
            {showCapture && (
              <MediaCapturePanel
                conversationId={conversationId}
                disabled={busy || uploading || switching}
                autoStartMicSignal={captureSignal}
                onUploaded={(m: CapturedMedia) => {
                  if (!agentId || agentRef.current !== agentId) return;
                  setAttachedByAgent((cur) => {
                    const list = cur[agentId] ?? [];
                    if (list.some((x) => x.mediaId === m.mediaId) || list.length >= 4) return cur;
                    return { ...cur, [agentId]: [...list, m] };
                  });
                }}
                onConsentRequired={(scope, retry) => {
                  setSendError(null);
                  openInlineConsent([scope], retry);
                }}
              />
            )}
            {showMediaSession && (
              <MediaSessionPanel conversationId={conversationId} onVoiceChange={handleVoiceChange} />
            )}
          </div>
        </div>
      )}

      {isOwner&&toolsOpen&&<PrivatePicker key={draftKey} scope={draftKey} onClose={()=>setToolsOpen(false)} run={content=>{setToolsOpen(false);void send({content});}}/>}
      <div className="dock">
        {privateReply?.scope===draftKey&&<PrivateResult item={privateReply.item} onClose={()=>setPrivateReply(null)}/>}
        {sendError && (
          <div role="alert" className="notice red dock-alert">
            {sendError}
          </div>
        )}
        <div className="compose">
          {pendingUploads.length > 0 && (
            <div data-testid="upload-preview" className="upload-preview">
              <div style={{ fontWeight: 600, color: 'var(--accent)' }}>
                待确认上传（尚未上传，取消即零上传）
              </div>
              <div className="row" style={{ marginTop: 6 }}>
                {pendingUploads.map((item, index) => (
                  <div key={`${item.file.name}-${item.file.size}-${index}`} className="upload-chip">
                    {item.previewUrl ? (
                      <img src={item.previewUrl} alt={item.file.name} />
                    ) : (
                      <span aria-hidden>{item.file.type.startsWith('audio/') ? '🎵' : '📎'}</span>
                    )}
                    <span className="name" title={item.file.name}>
                      {item.file.name} · {Math.max(1, Math.round(item.file.size / 1024))}KB
                    </span>
                    <button
                      type="button"
                      data-testid={`cancel-pending-upload-${index}`}
                      onClick={() => removePendingUpload(index)}
                      className="tool"
                      aria-label={`取消上传 ${item.file.name}`}
                    >
                      ✕
                    </button>
                  </div>
                ))}
              </div>
              <div className="row" style={{ marginTop: 8 }}>
                <button
                  type="button"
                  data-testid="confirm-upload"
                  onClick={confirmPendingUploads}
                  disabled={uploading}
                  className="btn primary small"
                >
                  确认上传（{pendingUploads.length}）
                </button>
                <button
                  type="button"
                  data-testid="cancel-uploads"
                  onClick={clearPendingUploads}
                  disabled={uploading}
                  className="btn secondary small"
                >
                  取消
                </button>
              </div>
            </div>
          )}

          {attached.length > 0 && (
            <div className="picks" aria-label="已添加的附件">
              {attached.map((a) => (
                <div key={a.mediaId} className="attach-chip">
                  {a.kind === 'image' && a.previewUrl ? (
                    <img src={a.previewUrl} alt={a.name} />
                  ) : (
                    <span aria-hidden>{a.kind === 'audio' ? '🎵' : '📎'}</span>
                  )}
                  <span className="ellipsis" style={{ maxWidth: 140 }}>{a.name}</span>
                  <button
                    type="button"
                    onClick={() => removeAttachment(a.mediaId)}
                    className="tool"
                    aria-label={`移除附件 ${a.name}`}
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
          )}

          {consentPrompt && (
            <div data-testid="chat-consent-card" className="consent-card">
              <div style={{ fontWeight: 600, color: 'var(--accent)' }}>
                聊天内授权（仅授予本次所需范围，不会自动发送云端）
              </div>
              <div className="cluster" style={{ marginTop: 6 }}>
                {consentPrompt.scopes.map((s) => (
                  <span key={s} className="tag blue">
                    {s === 'cloud.llm'
                      ? 'cloud.llm · 云端模型'
                      : s === 'media.image'
                        ? 'media.image · 图片处理'
                        : 'media.audio · 语音处理'}
                  </span>
                ))}
              </div>
              <dl>
                <dt>处理方</dt>
                <dd data-testid="chat-consent-processor">
                  {consentPrompt.scopes.includes('cloud.llm')
                    ? (() => {
                        const activeId = inlineActiveProvider.data?.activeProviderId ?? null;
                        const p = inlineProviders.data?.items?.find((x) => x.providerId === activeId);
                        return p
                          ? `${p.displayName || p.providerId}（${p.kind || 'model_api'}，已配置云端模型服务商）`
                          : `已配置云端模型服务商${activeId ? `（${activeId}）` : ''}`;
                      })()
                    : consentLocation === 'local_only'
                      ? '当前浏览器 / 本地宿主（仅在本地处理，不发送云端）'
                      : '当前浏览器 / 本地宿主，以及已批准的云端服务（需另行授予 cloud.vision / cloud.audio）'}
                </dd>
                <dt>用途</dt>
                <dd>
                  {consentPrompt.scopes.includes('cloud.llm')
                    ? '在陪伴聊天中调用模型生成回复'
                    : '在陪伴聊天中上传并处理图片/语音附件'}
                </dd>
                <dt>保留范围</dt>
                <dd>
                  {consentPrompt.scopes.includes('cloud.llm')
                    ? 'standard（按既有保留策略）'
                    : 'session（会话期间，删除历史素材按既有删除策略）'}
                </dd>
                <dt>到期时间</dt>
                <dd>不自动过期；可随时在「授权管理」撤销</dd>
                <dt>撤销入口</dt>
                <dd>
                  <a href="/consents" className="inline-link">授权管理（查看并撤销）</a>
                </dd>
              </dl>
              {consentPrompt.scopes.some((s) => s === 'media.image' || s === 'media.audio') && (
                <label className="cluster" style={{ marginTop: 6 }}>
                  <span>处理位置：</span>
                  <select
                    aria-label="聊天内授权处理位置"
                    data-testid="chat-consent-location"
                    value={consentLocation}
                    onChange={(e) =>
                      setConsentLocation(e.target.value as 'local_only' | 'approved_cloud' | 'either')
                    }
                    disabled={consentBusy || !isOwner}
                  >
                    <option value="local_only">仅本地（不发送云端）</option>
                    <option value="approved_cloud">仅已批准云端</option>
                    <option value="either">本地或已批准云端</option>
                  </select>
                  <span className="muted">仅授权本地时，本地失败也不会自动切换云端。</span>
                </label>
              )}
              {consentError && (
                <div role="alert" data-testid="chat-consent-error" className="notice red" style={{ marginTop: 8 }}>
                  {consentError}
                </div>
              )}
              {!isOwner ? (
                <div className="notice amber" style={{ marginTop: 8 }}>
                  成员账号不能授予或撤回同意；请所有者在本页点击授权，或前往「授权管理」。文字聊天不受影响。
                  <Button
                    type="button"
                    variant="secondary"
                    data-testid="chat-consent-dismiss"
                    onClick={dismissInlineConsent}
                    className="ml-2"
                  >
                    知道了
                  </Button>
                </div>
              ) : (
                <div className="cluster" style={{ marginTop: 8 }}>
                  <Button
                    type="button"
                    data-testid="chat-consent-grant"
                    disabled={consentBusy}
                    onClick={() => void grantInlineConsent()}
                  >
                    {consentBusy ? '授权中…' : '授权并继续'}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    data-testid="chat-consent-deny"
                    disabled={consentBusy}
                    onClick={dismissInlineConsent}
                  >
                    暂不授权
                  </Button>
                  <span className="muted" style={{ flexBasis: '100%', fontSize: 11 }}>
                    拒绝或取消不会影响文字聊天；授权后回到当前伙伴与原草稿，仍需你点击发送。
                  </span>
                </div>
              )}
            </div>
          )}

          <div className="drive">
            <input
              ref={fileInputRef}
              type="file"
              data-testid="chat-file-input"
              className="hidden"
              accept="image/jpeg,image/png,image/webp,image/gif,audio/mpeg,audio/wav,audio/mp4,audio/ogg,.m4a,.mp3,.wav,.ogg,.pdf,.txt,.md,.docx"
              multiple
              onChange={(e) => stageFiles(e.target.files)}
            />
            <div className="picker">
              <button
                type="button"
                data-testid="chat-add-button"
                aria-label="添加文件、图片、拍照、截图或单次录音"
                aria-haspopup="menu"
                aria-expanded={showAddMenu}
                className="tool"
                disabled={
                  !conversationId ||
                  switching ||
                  busy ||
                  uploading ||
                  pendingUploads.length > 0 ||
                  attached.length >= 4
                }
                onClick={() => {
                  setShowAddMenu((v) => !v);
                  setProfileOpen(false);
                }}
              >
                <Icon name="plus" className="glyph" />
              </button>
              {showAddMenu && (
                <div role="menu" aria-label="添加内容" className="menu-pop">
                  {isOwner&&<button type="button" role="menuitem" disabled={busy||!conversationId} onClick={()=>{setShowAddMenu(false);setToolsOpen(true);}}>私聊工具</button>}
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setShowAddMenu(false);
                      fileInputRef.current?.click();
                    }}
                  >
                    📎 文件
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setShowAddMenu(false);
                      fileInputRef.current?.click();
                    }}
                  >
                    🖼 图片
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="chat-open-capture"
                    onClick={() => {
                      setShowAddMenu(false);
                      setShowMediaSession(false);
                      setShowCapture(true);
                    }}
                  >
                    📷 拍照 / 截图 / 单次录音
                  </button>
                  <div className="muted">
                    采集内容先预览，确认后才上传，取消零上传；单次录音最长 60 秒。
                  </div>
                </div>
              )}
            </div>
            <button
              type="button"
              data-testid="chat-mic-button"
              aria-label="单次录音（先预览，最长 60 秒）"
              disabled={
                !conversationId ||
                switching ||
                busy ||
                uploading ||
                pendingUploads.length > 0 ||
                attached.length >= 4
              }
              onClick={() => {
                setShowMediaSession(false);
                setShowCapture(true);
                setCaptureSignal((n) => n + 1);
                closeMenus();
              }}
              className="tool"
            >
              <Icon name="mic" className="glyph" />
            </button>
            <textarea
              ref={messageBox} aria-label="输入消息"
              rows={1}
              placeholder={
                switching
                  ? '正在切换伙伴，确认身份与对话后即可发送…'
                  : conversationId
                    ? busy
                      ? '可以继续输入；Enter 或“打断并发送”会停止当前回复并发送新内容'
                      : '想说点什么…'
                    : '正在准备对话…'
              }
              value={draft}
              disabled={!conversationId || switching}
              onChange={(e) => setDraft(e.target.value)}
              onPaste={(e) => {
                const items = Array.from(e.clipboardData?.items ?? []);
                const imageFiles: File[] = [];
                for (const item of items) {
                  if (item.kind === 'file' && item.type.startsWith('image/')) {
                    const raw = item.getAsFile();
                    if (raw) {
                      const ext = (raw.type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '') || 'png';
                      const named =
                        raw.name && raw.name !== 'image.png'
                          ? raw
                          : new File([raw], `screenshot-${Date.now()}-${imageFiles.length + 1}.${ext}`, { type: raw.type });
                      imageFiles.push(named);
                    }
                  }
                }
                if (imageFiles.length === 0 && e.clipboardData?.files?.length) {
                  for (const raw of Array.from(e.clipboardData.files)) {
                    if (raw.type.startsWith('image/')) {
                      const ext = (raw.type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '') || 'png';
                      const named =
                        raw.name && raw.name !== 'image.png'
                          ? raw
                          : new File([raw], `screenshot-${Date.now()}-${imageFiles.length + 1}.${ext}`, { type: raw.type });
                      imageFiles.push(named);
                    }
                  }
                }
                if (imageFiles.length > 0) {
                  e.preventDefault();
                  stageFiles(imageFiles);
                }
              }}
              onKeyDown={(e) => {
                if (e.key !== 'Enter' || e.shiftKey) return;
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                e.preventDefault();
                if (busy) void interruptAndSend();
                else void send();
              }}
            />
            {busy ? (
              <>
                {draft.trim() && (
                  <button
                    type="button"
                    data-testid="interrupt-send"
                    onClick={() => void interruptAndSend()}
                    disabled={stopping || uploading || pendingUploads.length > 0}
                    className="btn primary"
                  >
                    {stopping ? '停止中…' : '打断并发送'}
                  </button>
                )}
                <button
                  type="button"
                  data-testid="stop-generation"
                  onClick={() => void stop()}
                  disabled={stopping}
                  className="btn secondary"
                >
                  {stopping ? '停止中…' : '停止'}
                </button>
              </>
            ) : (
              <button
                type="button"
                data-testid="send-message"
                aria-label="发送"
                title="发送"
                onClick={() => void send()}
                disabled={!canSend || !conversationId || uploading || switching}
                className="send"
              >
                <svg
                  viewBox="0 0 24 24"
                  width="22"
                  height="22"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden
                >
                  <path d="M12 20V4m-7 7 7-7 7 7" />
                </svg>
              </button>
            )}
          </div>
        </div>
        <div className={uploading||attached.length||pendingUploads.length?"hint":"hint keyboard-hint"}>
          {uploading
            ? '附件上传中，完成后会加入当前伙伴的待发送附件…'
            : attached.length > 0 ? `发送后才会随消息提交 · ${attached.length} / 4` : pendingUploads.length > 0 ? '确认上传后才会把附件加入待发送列表' : '粘贴或拖入附件　·　Enter 发送　·　Shift + Enter 换行'}
        </div>
      </div>
    </div>
  );
}

import type { ReactNode } from 'react';
import type { IconName } from '../components/icons';
export type Kind = 'image' | 'video' | 'audio' | 'file';
export type Limits = {
  httpBodyLimitBytes: number;
  maxAttachments?: number;
  kinds: Record<Kind, { maxBytes: number; mimes: string[]; maxDurationMs?: number }>;
};
export type Asset = {
  id: string;
  kind: Kind;
  title: string;
  url: string;
  thumb?: string;
  size: number;
  source: string;
  description?: string;
  understanding: string;
  links: string[];
};
export type Message = {
  id: string;
  mine: boolean;
  time: string;
  text: string;
  source: string;
  scope: string;
  assets?: Asset[];
  notice?: string;
  extra?: ReactNode;
};
export type Note = {
  mergedFrom?: string[]; uncertainty?: string;
  id: string;
  title: string;
  text: string;
  date: string;
  source: string;
  detail?: string;
  tag?: string;
  image?: string;
  icon?: IconName;
  ownership?: '她的兴趣' | '你的兴趣' | '共同兴趣' | '你推荐的';
  attempts?: number;
  valid?: number;
  evidence?: number;
};
export type Diary = Note & {
  generationStatus?: string; degradedReason?: string;
  version: number;
  visibility: 'private' | 'shared' | 'public';
  pending: boolean;
};
export type Memory = {
  id: string;
  version: number;
  status: 'active' | 'validated' | 'candidate' | 'conflicted' | 'retracted' | 'superseded';
  firstPersonText: string;
  content: string;
  semanticKindLabel: string;
  source: string;
  date: string;
  scopeKey: string;
  scopeLabel: string;
  evidence: string[];
  uncertainty: string;
  history: string[];
};
export type FriendField = 'receivePrivate'|'replyPrivate'|'initiatePrivate';
export type Friend = { externalUserId:string; displayName:string|null; relationship:'owner'|'third_party'; isFriend:boolean; version:number; receivePrivate:boolean|null; replyPrivate:boolean|null; initiatePrivate:boolean|null };
export type CapabilityView = { key:string; title:string; description:string; accessType:'read'|'write'|'resource'; implementationStatus:string; verificationStatus:string; verificationNote:string; platformSupported:boolean; userConfigured:boolean; effectiveAllowed:boolean; requiresApproval:boolean; effectiveSource:string; reasonCode:string|null; reason:string|null };
export type Group = {
  allowText?:boolean; allowImage?:boolean; allowAudio?:boolean; proactiveMaxPerHour?:number; proactiveMaxPerDay?:number; proactiveCooldownSeconds?:number; dailyTokenBudget?:number|null;
  groupId: string;
  displayName: string;
  version: number;
  mode: 'mention' | 'natural' | 'listen' | 'active' | 'close';
  enabled: boolean;
  allowNaturalContinuation: boolean;
  allowVoice: boolean;
  allowProactiveTopic: boolean;
};
export type PluginCapability = { key: string; title: string; category: string; configured: boolean; effective: boolean; support: 'supported'|'unsupported'|'unverified'; verified: boolean; editable: boolean; reason?: string; version: number };
export type Plugin = {
  capabilities?: PluginCapability[];
  capabilityViews?: CapabilityView[];
  friends?: Friend[];
  id: string;
  kind: 'qq' | 'bili' | 'other';
  name: string;
  summary: string;
  running?: boolean;
  desiredEnabled?: boolean;
  reason?: string;
  version: number;
  login: string;
  connectionAction?: string;
  facts: [string, string][];
  diagnostics: string[];
  groups?: Group[];
  canToggle: boolean;
};
export type Scope = {
  id: string;
  title: string;
  purpose: string;
  provider: string;
  data: string;
  term: string;
  retention: string;
  granted: boolean;
  revocable: boolean;
  revokeEffect?: string;
  blocked?: string;
};
export type Target = {
  id: string;
  type: 'connection' | 'model_route';
  title: string;
  purpose: string;
  route: string;
  proxyId?: string;
  locked?: string;
  mode: 'direct' | 'proxy' | 'inherit';
};
export type Network = {
  nodes: { id: string; name: string; protocol: string; enabled: boolean; test: string }[];
  targets: Target[];
  subscriptions: { id: string; name: string; summary: string; refreshIntervalMinutes?: number; nextRefreshAt?: string; consecutiveFailures?: number; directImportableNodeCount?: number; mihomoManagedNodeCount?: number }[];
  controller: {
    enabled: boolean;
    groups: { name: string; nodes: string[]; current: string; health?: {node:string; status:string; latencyMs?:number; lastCheckedAt?:string}[] }[];
    status: string;
  };
};
export type Impact = { confirmationFingerprint: string; mediaId: string; lines: [string, string][] };
export type Change =
  | {type:'friend'; id:string; friend:Friend; field:FriendField; value:boolean}
  | {type:'friendSync'; id:string}
  | {type:'groupLimits'; id:string; group:Group; patch:Partial<Pick<Group,'allowText'|'allowImage'|'allowAudio'|'proactiveMaxPerHour'|'proactiveMaxPerDay'|'proactiveCooldownSeconds'|'dailyTokenBudget'>>}
  | { type: 'pluginCapability'; id: string; key: string; allow: boolean; version: number }
  | { type: 'latency'; group: string }
  | { type: 'failover' }
  | { type: 'memory'; action: 'validate' | 'activate' | 'retract'; id: string; version: number }
  | { type: 'merge'; id: string; source: string }
  | { type: 'visibility'; id: string; visibility: 'shared' | 'private'; version: number }
  | { type: 'publish'; id: string; version: number }
  | { type: 'consent'; id: string; allow: boolean }
  | { type: 'plugin'; id: string; expectedVersion: number; enabled: boolean }
  | { type: 'group'; id: string; group: Group; mode: Group['mode'] }
  | { type: 'decision'; id: string; approve: boolean }
  | { type: 'pause'; paused: boolean; version: number }
  | { type: 'delete'; impact: Impact }
  | { type: 'description'; id: string; description: string }
  | {
      type: 'assign';
      targetType: Target['type'];
      targetId: string;
      mode: Target['mode'];
      proxyId?: string;
    }
  | { type: 'node'; name: string; protocol: 'http' | 'socks5'; url: string }
  | { type: 'subscription'; name: string; url: string }
  | { type: 'test' | 'refresh' | 'removeSubscription' | 'removeNode'; id: string }
  | {
      type: 'mihomo';
      enabled: boolean;
      controllerUrl?: string;
      secret?: string;
      allowedGroups?: string[];
    }
  | { type: 'select'; group: string; node: string };
export type Topic =
  | 'today'
  | 'interests'
  | 'questions'
  | 'goals'
  | 'moments'
  | 'experiences'
  | 'relationship'
  | 'audit'
  | 'pending'
  | 'tools';
export type PageData = {
  partner: string;
  avatar?: string;
  account: string;
  owner: boolean;
  developer: boolean;
  partnerSwitch?: ReactNode;
  accountActions?: ReactNode;
  pendingCount: number;
  paused: boolean;
  relationshipVersion: number;
  todayLabel: string;
  activity: string;
  banner?: string;
  notes: Record<Topic, Note[]>;
  diary: Diary[];
  memories: Memory[];
  plugins: Plugin[];
  scopes: Scope[];
  assets: Asset[];
  albumIds: string[];
  network: Network;
  models?: { slots: {key:string; model:string; provider?:string; network?:string}[]; services: {id:string; name:string; model:string; network:string; status:string}[]; tasks: {key:string; title:string; model:string}[] };
  messages: Message[];
  limits?: Limits;
  streaming: boolean;
  chatTools?: ReactNode;
  chatDraft?: {text:string; files:File[]; update:(text:string,files:File[])=>void};
  diaryVersionGuard?: boolean;
  diaryVisibilityGuard?: boolean;
  feedback?: ReactNode;
};
export type Port = {
  go: (path: string) => void;
  send: (text: string, files: File[]) => Promise<void>;
  stop?: () => void;
  save: (action: Change) => Promise<void>;
  impact: (id: string) => Promise<Impact>;
  retry: () => void;
  extras?: (section: string, id?: string) => ReactNode;
};
export type View = { data: PageData; port: Port };
export const errorText = (err: unknown) => {
  const key = (err as { code?: string })?.code;
  const errors: Record<string, string> = {
    JOURNAL_VERSION_CHANGED: '日记版本已变化，请刷新并重新确认。',
    JOURNAL_CONTENT_CHANGED: '日记内容已变化，请重新确认。',
    VERSION_CONFLICT: '内容已变化，请刷新并重新确认。',
    MEMORY_MERGE_SCOPE_MISMATCH: '只能合并同一可见范围内的记忆。',
    RELATIONSHIP_EVIDENCE_UNCONFIRMED: '关系变更需要已确认的正式记忆作为依据。',
    CONSENT_REQUIRED: '请先到权限与隐私确认所需授权。',
    MIHOMO_UNAVAILABLE: '无法连接控制器，请检查地址与授权。',
    PROXY_UNAVAILABLE: '代理不可用，未切换为直连。',
    VISIBILITY_SCOPE_DENIED: '当前会话不允许执行这项操作。',
    MEDIA_TOO_LARGE: '文件超过上传限制。',
    MEDIA_UNSUPPORTED: '暂不支持该文件格式。',
    APPROVAL_REQUIRED: '公开内容须单独审批。',
    PREFLIGHT_FAILED: '启用预检未通过，请检查连接配置与授权。',
    PREVIEW: '离线样板不访问外部服务。',
  };
  return (key && errors[key]) || '操作未完成。请刷新核对当前状态后再试。';
};

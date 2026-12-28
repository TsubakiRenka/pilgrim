/**
 * M15.5.2 追加开发：统一插件细粒度权限（FIX-057～065）。
 *
 * 单一权限判定入口：主对话插件工具、自主活动、定时任务、事件触发与重试任务都必须调用
 * `evaluatePluginPermission` / `assertPluginPermission`；读取在下载/模型调用/记忆写入前检查，
 * 写入在实际外部操作前重新检查。权限来源（按优先级）：
 *   1) 插件实例存在且启用、安装已批准、账户/凭据可用（未显式绑定连接时保持既有第一方实例兼容）
 *   2) 能力是否真实实现（unsupported/draft_only 永远拒绝，不能通过前端开关伪装可用）
 *   3) 全局硬禁止（plugin_social_policies subject_type='global' mode='deny'，含 action='*'）
 *   4) 能力自身配置/对象设置（B站实例开关、QQ 逐好友、QQ 逐群模式与媒体/频率/预算）
 *   5) 对象级策略覆盖（不得突破全局禁止/隐私/拉黑）
 *   6) 自主行动策略（只读 / 对外写入逐次确认 / 低风险自主）、安静时段、资源消耗独立授权
 *   7) 预算/频率（QQ 群每日 Token 预算等）
 *
 * 不新建第二套插件运行时、不重复认知/任务调度系统；所有撤销状态保存在数据库表/策略行中，
 * 重启、服务恢复或插件升级不重置；判定每次实时查库，排队/重试/待审批任务在真正执行前重新校验。
 */
import type pg from 'pg';
import { spaceConfig } from '../connections/qzone-http.js';
import { query, withTransaction } from '../db/pool.js';
import { AppError } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { getAutonomyPolicy, isQuietHoursNow, type AutonomyPolicy } from '../settings/cognitive-policy-service.js';

type Queryable = {
  query: <T extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params?: unknown[]) => Promise<{ rows: T[] }>;
};
const VALID_PERMISSION_MODES = new Set<PermissionContextMode>(['interactive', 'autonomous', 'scheduled', 'event', 'retry']);

export type PluginAccessType = 'read' | 'write' | 'resource';
export type PluginImplementationStatus = 'implemented' | 'partial' | 'draft_only' | 'unsupported';
export type PluginVerificationStatus = 'verified_real' | 'verified_controlled' | 'unverified' | 'blocked' | 'unsupported';
export type PermissionContextMode = 'interactive' | 'autonomous' | 'scheduled' | 'event' | 'retry';
export type PermissionSubjectType = 'global' | 'owner' | 'friend' | 'contact' | 'group' | 'object' | 'account';

export interface PluginCapabilityDefinition {
  pluginId: string;
  key: string;
  title: string;
  description: string;
  accessType: PluginAccessType;
  implementationStatus: PluginImplementationStatus;
  verificationStatus: PluginVerificationStatus;
  verificationNote: string;
  supportsObjectPermission: boolean;
  supportsAutonomous: boolean;
  approvalRequirement: 'none' | 'policy' | 'confirm_each_time';
  defaultPermission: 'allow' | 'confirm' | 'deny';
  /** B站实例配置开关名（若有）；QQ 使用结构化好友/群设置。 */
  configSwitch?: string;
  requiresLogin?: boolean;
  /** F038：隐私/群聊/私聊/登录态/第三方等敏感读能力在自主策略不可用时同样 fail-closed。 */
  sensitiveRead?: boolean;
  /** 声明式能力配置字段（第三方 manifest 或内置开关的通用描述）；仅元数据，不含密钥值。 */
  configFields?: Array<Record<string, unknown>>;
  uiTemplate?: string;
  uiComponent?: string;
}

export interface PermissionRequest {
  tenantId: string;
  pluginInstanceId: string;
  agentId?: string;
  capabilityKey: string;
  subjectType?: PermissionSubjectType;
  subjectRef?: string | null;
  context?: {
    mode?: PermissionContextMode;
    isOwner?: boolean;
    agentId?: string;
    userId?: string;
    /** 对外真实写入/执行前已由草稿审批绑定校验通过。 */
    approvalConfirmed?: boolean;
    /** Only the scheduled, owner-authorized space reader supplies this pair. */
    spaceWatch?: { id: string; version: number };
    /** 对入站私聊/群消息的直接回复（不是主动发起/插话）。 */
    replyToInbound?: boolean;
    /** 内容涉及主人隐私/敏感信息（不得通过普通低风险授权绕过）。 */
    sensitive?: boolean;
    /** 资源消耗类操作金额/数量（仅用于审计说明）。 */
    resourceAmount?: number;
    /** 群对象标识（群能力必须提供；也可从 subjectRef 解析）。 */
    groupId?: string;
    accountRef?: string;
    now?: Date;
    auditDenied?: boolean;
  };
}

export interface PermissionCheck {
  code: string;
  ok: boolean;
  detail?: string;
}

export interface PermissionDecision {
  allowed: boolean;
  requiresApproval: boolean;
  reasonCode: string | null;
  reason: string | null;
  capability: PluginCapabilityDefinition | null;
  checks: PermissionCheck[];
  effectiveSource: 'config' | 'object_override' | 'global_default' | 'owner_default' | 'approved' | 'denied' | 'none';
  instanceStatus?: { enabled: boolean; approved: boolean; accountStatus: string };
}

interface InstanceContext {
  id: string;
  tenantId: string;
  enabled: boolean;
  pluginId: string;
  trustLevel: 'first_party' | 'third_party';
  manifest: Record<string, unknown>;
  approvedPermissions: Record<string, unknown>;
  config: Record<string, unknown>;
  platformBinding: Record<string, unknown>;
}

function cap(d: PluginCapabilityDefinition): PluginCapabilityDefinition {
  return d;
}

const REAL_UNVERIFIED = '本地受控夹具验证；真实平台账号/网络尚未验收';

/** B站旧的“只读默认开启、写入默认关闭”兼容开关；升级不扩大既有授权，写类一律默认关闭。 */
const BILIBILI_DEFAULT_ON_SWITCHES = ['allowBrowse', 'allowSearch', 'allowRecommend', 'allowPopular', 'allowFollowing', 'allowFeedRead', 'allowCommentRead', 'allowSubtitles'];
const BILIBILI_SWITCH_LABELS: Record<string, string> = {
  allowBrowse: '浏览视频详情', allowSearch: '搜索视频', allowRecommend: '推荐视频流', allowPopular: '热门视频', allowFollowing: '关注动态视频',
  allowFeedRead: '阅读动态', allowCommentRead: '阅读评论区', allowSubtitles: '字幕感知', allowVision: '图片/关键帧视觉感知', allowAudio: '视频音频感知',
  allowComment: '评论/回复评论', allowLike: '点赞', allowFavorite: '收藏', allowFollow: '关注', allowDynamic: '发布动态',
  allowCoin: '投币（资源消耗）', allowDmReceive: '阅读 B站私信', allowDmReply: '回复 B站私信', allowDmInitiate: '主动发起 B站私信', allowDm: '旧版私信开关',
};

/** 内置第一方能力目录（qq-onebot / bilibili）；第三方清单声明在运行时合并。 */
export const BUILTIN_CAPABILITY_CATALOG: PluginCapabilityDefinition[] = [
  // ---------------- QQ 逐好友（FIX-058） ----------------
  cap({ pluginId: 'qq-onebot', key: 'qq.private.receive', title: '接收并理解好友私聊', description: '接收授权好友的 QQ 私聊并进入隔离社交事件区；不写入主人 canonical 会话/记忆。', accessType: 'read', implementationStatus: 'implemented', verificationStatus: 'unverified', verificationNote: REAL_UNVERIFIED, supportsObjectPermission: true, supportsAutonomous: false, approvalRequirement: 'policy', defaultPermission: 'deny', sensitiveRead: true }),
  cap({ pluginId: 'qq-onebot', key: 'qq.private.reply', title: '回复好友私聊', description: '对授权好友私聊生成并发送隔离回复（OneBot send_private_msg）。', accessType: 'write', implementationStatus: 'implemented', verificationStatus: 'unverified', verificationNote: REAL_UNVERIFIED, supportsObjectPermission: true, supportsAutonomous: false, approvalRequirement: 'policy', defaultPermission: 'deny' }),
  cap({ pluginId: 'qq-onebot', key: 'qq.private.initiate', title: '主动发起好友私聊', description: '主动联系指定好友；需独立权限并逐次审批，审批通过后经 OneBot send_private_msg 真实派发，失败如实回报。', accessType: 'write', implementationStatus: 'implemented', verificationStatus: 'unverified', verificationNote: '已接入审批后 OneBot 派发与回执；真实 QQ 环境尚未验收', supportsObjectPermission: true, supportsAutonomous: true, approvalRequirement: 'confirm_each_time', defaultPermission: 'deny' }),
  cap({ pluginId: 'qq-onebot', key: 'qq.qzone.read', title: '阅读好友 QQ 空间动态', description: 'OneBot v11 标准未提供空间接口；平台不支持。', accessType: 'read', implementationStatus: 'unsupported', verificationStatus: 'unsupported', verificationNote: 'OneBot v11 标准接口不支持读取 QQ 空间动态', supportsObjectPermission: true, supportsAutonomous: false, approvalRequirement: 'policy', defaultPermission: 'deny', sensitiveRead: true }),
  cap({ pluginId: 'qq-onebot', key: 'qq.qzone.read_comments', title: '阅读 QQ 空间评论', description: 'OneBot v11 标准未提供空间评论接口；平台不支持。', accessType: 'read', implementationStatus: 'unsupported', verificationStatus: 'unsupported', verificationNote: 'OneBot v11 标准接口不支持读取 QQ 空间评论', supportsObjectPermission: true, supportsAutonomous: false, approvalRequirement: 'policy', defaultPermission: 'deny', sensitiveRead: true }),
  cap({ pluginId: 'qq-onebot', key: 'qq.qzone.like', title: '点赞 QQ 空间动态', description: '需要独立空间桥接', accessType: 'write', implementationStatus: 'unsupported', verificationStatus: 'unsupported', verificationNote: '未配置桥接', supportsObjectPermission: true, supportsAutonomous: false, approvalRequirement: 'confirm_each_time', defaultPermission: 'deny' }),
  cap({ pluginId: 'qq-onebot', key: 'qq.qzone.publish', title: '发布 QQ 空间动态', description: 'OneBot v11 标准未提供空间发布接口；平台不支持。', accessType: 'write', implementationStatus: 'unsupported', verificationStatus: 'unsupported', verificationNote: 'OneBot v11 标准接口不支持发布 QQ 空间动态', supportsObjectPermission: true, supportsAutonomous: true, approvalRequirement: 'confirm_each_time', defaultPermission: 'deny' }),
  cap({ pluginId: 'qq-onebot', key: 'qq.qzone.comment', title: '评论好友 QQ 空间动态', description: 'OneBot v11 标准未提供空间评论接口；平台不支持。', accessType: 'write', implementationStatus: 'unsupported', verificationStatus: 'unsupported', verificationNote: 'OneBot v11 标准接口不支持评论 QQ 空间动态', supportsObjectPermission: true, supportsAutonomous: true, approvalRequirement: 'confirm_each_time', defaultPermission: 'deny' }),
  cap({ pluginId: 'qq-onebot', key: 'qq.qzone.reply', title: '回复 QQ 空间评论', description: 'OneBot v11 标准未提供空间回复接口；平台不支持。', accessType: 'write', implementationStatus: 'unsupported', verificationStatus: 'unsupported', verificationNote: 'OneBot v11 标准接口不支持回复 QQ 空间评论', supportsObjectPermission: true, supportsAutonomous: true, approvalRequirement: 'confirm_each_time', defaultPermission: 'deny' }),

  // ---------------- QQ 逐群（FIX-059） ----------------
  cap({ pluginId: 'qq-onebot', key: 'qq.group.receive', title: '接收群消息', description: '在群模式为关闭以外的授权群接收消息；关闭群不落库、不进入模型。', accessType: 'read', implementationStatus: 'implemented', verificationStatus: 'unverified', verificationNote: REAL_UNVERIFIED, supportsObjectPermission: true, supportsAutonomous: false, approvalRequirement: 'policy', defaultPermission: 'deny', sensitiveRead: true }),
  cap({ pluginId: 'qq-onebot', key: 'qq.group.perceive.text', title: '理解群文字消息', description: '允许文字段进入群上下文/主体判断（受群模式与媒体开关约束）。', accessType: 'read', implementationStatus: 'implemented', verificationStatus: 'unverified', verificationNote: REAL_UNVERIFIED, supportsObjectPermission: true, supportsAutonomous: false, approvalRequirement: 'policy', defaultPermission: 'allow', sensitiveRead: true }),
  cap({ pluginId: 'qq-onebot', key: 'qq.group.perceive.image', title: '感知群图片', description: '允许图片元数据/句柄进入群上下文；真实图片下载与理解尚未接入，未验证。', accessType: 'read', implementationStatus: 'partial', verificationStatus: 'unverified', verificationNote: '仅保留受限图片段，未下载/未调用视觉模型', supportsObjectPermission: true, supportsAutonomous: false, approvalRequirement: 'policy', defaultPermission: 'deny', sensitiveRead: true }),
  cap({ pluginId: 'qq-onebot', key: 'qq.group.perceive.audio', title: '感知群语音', description: '允许语音元数据/句柄进入群上下文；真实语音下载与 ASR 尚未接入，未验证。', accessType: 'read', implementationStatus: 'partial', verificationStatus: 'unverified', verificationNote: '仅保留受限语音段，未下载/未转写', supportsObjectPermission: true, supportsAutonomous: false, approvalRequirement: 'policy', defaultPermission: 'deny', sensitiveRead: true }),
  cap({ pluginId: 'qq-onebot', key: 'qq.group.reply', title: '回复群聊', description: '在仅回应提及/自然参与/主动参与模式回复群消息；仅观察与关闭模式不允许。', accessType: 'write', implementationStatus: 'implemented', verificationStatus: 'unverified', verificationNote: REAL_UNVERIFIED, supportsObjectPermission: true, supportsAutonomous: false, approvalRequirement: 'policy', defaultPermission: 'deny' }),
  cap({ pluginId: 'qq-onebot', key: 'qq.group.proactive', title: '主动参与群聊', description: '自然接续/主动开话题；受群模式、主体判断、频率与资源预算约束，不设强制发言指标。', accessType: 'write', implementationStatus: 'implemented', verificationStatus: 'unverified', verificationNote: REAL_UNVERIFIED, supportsObjectPermission: true, supportsAutonomous: true, approvalRequirement: 'policy', defaultPermission: 'deny' }),

  // ---------------- B站发现/感知（FIX-061） ----------------
  cap({ pluginId: 'bilibili', key: 'bilibili.video.browse', title: '浏览视频详情', description: '读取公开视频元数据/详情。', accessType: 'read', implementationStatus: 'implemented', verificationStatus: 'unverified', verificationNote: REAL_UNVERIFIED, supportsObjectPermission: false, supportsAutonomous: true, approvalRequirement: 'policy', defaultPermission: 'allow', configSwitch: 'allowBrowse' }),
  cap({ pluginId: 'bilibili', key: 'bilibili.video.search', title: '搜索视频', description: '按关键词搜索公开视频。', accessType: 'read', implementationStatus: 'implemented', verificationStatus: 'unverified', verificationNote: REAL_UNVERIFIED, supportsObjectPermission: false, supportsAutonomous: true, approvalRequirement: 'policy', defaultPermission: 'allow', configSwitch: 'allowSearch' }),
  cap({ pluginId: 'bilibili', key: 'bilibili.video.recommend', title: '推荐视频流', description: '读取推荐/热榜候选并按规则粗排。', accessType: 'read', implementationStatus: 'implemented', verificationStatus: 'unverified', verificationNote: REAL_UNVERIFIED, supportsObjectPermission: false, supportsAutonomous: true, approvalRequirement: 'policy', defaultPermission: 'allow', configSwitch: 'allowRecommend' }),
  cap({ pluginId: 'bilibili', key: 'bilibili.video.popular', title: '热门视频', description: '读取热门视频候选。', accessType: 'read', implementationStatus: 'implemented', verificationStatus: 'unverified', verificationNote: REAL_UNVERIFIED, supportsObjectPermission: false, supportsAutonomous: true, approvalRequirement: 'policy', defaultPermission: 'allow', configSwitch: 'allowPopular' }),
  cap({ pluginId: 'bilibili', key: 'bilibili.video.following', title: '关注动态视频', description: '读取关注列表/关注视频（需要有效登录凭据）。', accessType: 'read', implementationStatus: 'implemented', verificationStatus: 'unverified', verificationNote: REAL_UNVERIFIED, supportsObjectPermission: false, supportsAutonomous: true, approvalRequirement: 'policy', defaultPermission: 'allow', configSwitch: 'allowFollowing', requiresLogin: true, sensitiveRead: true }),
  cap({ pluginId: 'bilibili', key: 'bilibili.dynamic.read', title: '阅读 B站动态', description: '读取动态流/动态详情；第三方内容不进入主人私域记忆。', accessType: 'read', implementationStatus: 'implemented', verificationStatus: 'unverified', verificationNote: REAL_UNVERIFIED, supportsObjectPermission: false, supportsAutonomous: true, approvalRequirement: 'policy', defaultPermission: 'allow', configSwitch: 'allowFeedRead', sensitiveRead: true }),
  cap({ pluginId: 'bilibili', key: 'bilibili.comment.read', title: '阅读评论区', description: '读取视频评论/回复；第三方内容不进入主人私域记忆。', accessType: 'read', implementationStatus: 'implemented', verificationStatus: 'unverified', verificationNote: REAL_UNVERIFIED, supportsObjectPermission: false, supportsAutonomous: true, approvalRequirement: 'policy', defaultPermission: 'allow', configSwitch: 'allowCommentRead' }),
  cap({ pluginId: 'bilibili', key: 'bilibili.perceive.subtitle', title: '字幕感知', description: '读取并校验字幕证据。', accessType: 'read', implementationStatus: 'implemented', verificationStatus: 'unverified', verificationNote: REAL_UNVERIFIED, supportsObjectPermission: false, supportsAutonomous: true, approvalRequirement: 'policy', defaultPermission: 'allow', configSwitch: 'allowSubtitles' }),
  cap({ pluginId: 'bilibili', key: 'bilibili.perceive.image', title: '图片/关键帧视觉感知', description: '下载图片/抽帧并经已配置视觉模型路由分析。', accessType: 'read', implementationStatus: 'implemented', verificationStatus: 'unverified', verificationNote: REAL_UNVERIFIED, supportsObjectPermission: false, supportsAutonomous: true, approvalRequirement: 'policy', defaultPermission: 'deny', configSwitch: 'allowVision' }),
  cap({ pluginId: 'bilibili', key: 'bilibili.perceive.video_frames', title: '视频关键帧采样', description: '按预算抽取有限关键帧用于视觉感知。', accessType: 'read', implementationStatus: 'implemented', verificationStatus: 'unverified', verificationNote: REAL_UNVERIFIED, supportsObjectPermission: false, supportsAutonomous: true, approvalRequirement: 'policy', defaultPermission: 'deny', configSwitch: 'allowVision' }),
  cap({ pluginId: 'bilibili', key: 'bilibili.perceive.audio', title: '视频音频感知', description: '真实音频下载/ASR 尚未接入；声明为未实现。', accessType: 'read', implementationStatus: 'unsupported', verificationStatus: 'unsupported', verificationNote: 'M15.5.1 起音频 ASR 未启用', supportsObjectPermission: false, supportsAutonomous: false, approvalRequirement: 'policy', defaultPermission: 'deny', configSwitch: 'allowAudio' }),

  // ---------------- B站内容互动（FIX-061） ----------------
  cap({ pluginId: 'bilibili', key: 'bilibili.comment.create', title: '评论视频', description: '发表视频评论；必须开启开关、有效登录且通过逐稿审批绑定。', accessType: 'write', implementationStatus: 'implemented', verificationStatus: 'unverified', verificationNote: REAL_UNVERIFIED, supportsObjectPermission: true, supportsAutonomous: false, approvalRequirement: 'confirm_each_time', defaultPermission: 'deny', configSwitch: 'allowComment', requiresLogin: true }),
  cap({ pluginId: 'bilibili', key: 'bilibili.comment.reply', title: '回复评论', description: '回复评论；必须开启开关、有效登录且通过逐稿审批绑定。', accessType: 'write', implementationStatus: 'implemented', verificationStatus: 'unverified', verificationNote: REAL_UNVERIFIED, supportsObjectPermission: true, supportsAutonomous: false, approvalRequirement: 'confirm_each_time', defaultPermission: 'deny', configSwitch: 'allowComment', requiresLogin: true }),
  cap({ pluginId: 'bilibili', key: 'bilibili.like', title: '点赞视频', description: '对外可逆写入；默认关闭，受插件开关与低风险授权约束。', accessType: 'write', implementationStatus: 'implemented', verificationStatus: 'unverified', verificationNote: REAL_UNVERIFIED, supportsObjectPermission: true, supportsAutonomous: true, approvalRequirement: 'policy', defaultPermission: 'deny', configSwitch: 'allowLike', requiresLogin: true }),
  cap({ pluginId: 'bilibili', key: 'bilibili.favorite', title: '收藏视频', description: '对外可逆写入；默认关闭。', accessType: 'write', implementationStatus: 'implemented', verificationStatus: 'unverified', verificationNote: REAL_UNVERIFIED, supportsObjectPermission: true, supportsAutonomous: true, approvalRequirement: 'policy', defaultPermission: 'deny', configSwitch: 'allowFavorite', requiresLogin: true }),
  cap({ pluginId: 'bilibili', key: 'bilibili.follow', title: '关注创作者', description: '对外可逆写入；默认关闭。', accessType: 'write', implementationStatus: 'implemented', verificationStatus: 'unverified', verificationNote: REAL_UNVERIFIED, supportsObjectPermission: true, supportsAutonomous: true, approvalRequirement: 'policy', defaultPermission: 'deny', configSwitch: 'allowFollow', requiresLogin: true }),
  cap({ pluginId: 'bilibili', key: 'bilibili.dynamic.publish', title: '发布 B站动态', description: '平台动态发布接口尚未实现/未验证；不提供虚假成功。', accessType: 'write', implementationStatus: 'unsupported', verificationStatus: 'unsupported', verificationNote: '未实现真实动态发布接口，bilibiliUnsupportedCapability 显式拒绝', supportsObjectPermission: false, supportsAutonomous: true, approvalRequirement: 'confirm_each_time', defaultPermission: 'deny', configSwitch: 'allowDynamic' }),
  cap({ pluginId: 'bilibili', key: 'bilibili.coin', title: '投币（资源消耗）', description: '资源消耗操作，默认关闭且必须独立授权；真实投币接口未实现/未验证。', accessType: 'resource', implementationStatus: 'unsupported', verificationStatus: 'unsupported', verificationNote: '未实现/未验证，始终返回 UNSUPPORTED_BILIBILI_COIN，不伪造成功', supportsObjectPermission: true, supportsAutonomous: false, approvalRequirement: 'confirm_each_time', defaultPermission: 'deny', configSwitch: 'allowCoin', requiresLogin: true }),

  // ---------------- B站私信（FIX-062） ----------------
  cap({ pluginId: 'bilibili', key: 'bilibili.dm.receive', title: '阅读 B站私信', description: '平台私信读取接口尚未实现/未验证；按真实能力状态返回 unsupported。', accessType: 'read', implementationStatus: 'unsupported', verificationStatus: 'unsupported', verificationNote: '当前 B站适配器未实现真实私信读取接口', supportsObjectPermission: true, supportsAutonomous: false, approvalRequirement: 'policy', defaultPermission: 'deny', configSwitch: 'allowDmReceive', sensitiveRead: true }),
  cap({ pluginId: 'bilibili', key: 'bilibili.dm.reply', title: '回复 B站私信', description: '平台私信回复接口尚未实现/未验证；仅可保留草稿，真实发送 unsupported。', accessType: 'write', implementationStatus: 'unsupported', verificationStatus: 'unsupported', verificationNote: 'bilibiliUnsupportedCapability(dm.reply) 显式返回 unsupported', supportsObjectPermission: true, supportsAutonomous: false, approvalRequirement: 'confirm_each_time', defaultPermission: 'deny', configSwitch: 'allowDmReply', requiresLogin: true }),
  cap({ pluginId: 'bilibili', key: 'bilibili.dm.initiate', title: '主动发起 B站私信', description: '陌生人默认禁止主动联系；平台主动私信接口尚未实现/未验证。', accessType: 'write', implementationStatus: 'unsupported', verificationStatus: 'unsupported', verificationNote: 'bilibiliUnsupportedCapability(dm.initiate) 显式返回 unsupported；陌生人默认禁联', supportsObjectPermission: true, supportsAutonomous: true, approvalRequirement: 'confirm_each_time', defaultPermission: 'deny', configSwitch: 'allowDmInitiate', requiresLogin: true }),
];

const BUILTIN_BY_KEY = new Map(BUILTIN_CAPABILITY_CATALOG.map((d) => [`${d.pluginId}:${d.key}`, d]));

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function stringList(v: unknown): string[] {
  return Array.isArray(v) ? v.map(String) : [];
}

/** 第一方渠道夹具/历史安装可能使用不同 plugin_id（provides.channel 仍为 qq/bilibili）；仅第一方映射到内置能力目录。 */
function pluginFamily(inst: InstanceContext): string {
  const provides = asRecord(inst.manifest.provides);
  const channel = String(provides.channel ?? '');
  if (inst.pluginId === 'qq-onebot' || (inst.trustLevel === 'first_party' && channel === 'qq')) return 'qq-onebot';
  if (inst.pluginId === 'bilibili' || (inst.trustLevel === 'first_party' && channel === 'bilibili')) return 'bilibili';
  return inst.pluginId;
}

async function loadInstanceContext(tenantId: string, pluginInstanceId: string): Promise<InstanceContext | null> {
  if (!/^[0-9a-f-]{36}$/i.test(pluginInstanceId)) return null;
  const res = await query<{
    id: string; enabled: boolean; config: Record<string, unknown>; platform_binding: Record<string, unknown>;
    plugin_id: string; trust_level: string; manifest: Record<string, unknown>; approved_permissions: Record<string, unknown> | null;
  }>(
    `SELECT i.id, i.enabled, i.config, i.platform_binding, p.plugin_id, p.trust_level, p.manifest, p.approved_permissions
     FROM plugin_instances i
     JOIN plugin_installations p ON p.id=i.installation_id AND p.tenant_id=i.tenant_id
     WHERE i.tenant_id=$1 AND i.id=$2 AND p.deleted_at IS NULL`,
    [tenantId, pluginInstanceId],
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    id: row.id,
    tenantId,
    enabled: row.enabled === true,
    pluginId: row.plugin_id,
    trustLevel: row.trust_level === 'first_party' ? 'first_party' : 'third_party',
    manifest: asRecord(row.manifest),
    approvedPermissions: asRecord(row.approved_permissions),
    config: asRecord(row.config),
    platformBinding: asRecord(row.platform_binding),
  };
}

/**
 * 解析实例对某能力的声明：第一方内置目录优先；否则读取 manifest.capabilityDeclarations；
 * 旧第一方插件（未声明）仅对 manifest 已提供 actions 做兼容回退：只读类放行，写类默认拒绝。
 * 第三方声明永远不会覆盖内置目录，也不会因 defaultPermission='allow' 自动获得授权。
 */
export function resolveCapabilityDefinition(inst: InstanceContext, capabilityKey: string): PluginCapabilityDefinition | null {
  const family = pluginFamily(inst);
  const builtin = BUILTIN_BY_KEY.get(`${family}:${capabilityKey}`);
  if (builtin && family === 'qq-onebot' && capabilityKey.startsWith('qq.qzone.') && inst.trustLevel === 'first_party' && inst.pluginId === 'qq-onebot') {
    const live = spaceConfig(inst.id);
    if (live && builtin.accessType === 'write' && !live.writes) return { ...builtin, supportsAutonomous: false, description: '当前空间桥接为只读模式。', verificationNote: '写入开关已关闭。' };
    if (live && (builtin.accessType === 'read' || live.writes)) {
      return { ...builtin, description: '主人可按好友开启定时阅读，所有对外写入需逐次确认。', implementationStatus: 'partial', supportsAutonomous: capabilityKey === 'qq.qzone.read' && live.writes,
        verificationStatus: 'verified_controlled', verificationNote: '已通过隔离测试，未验证真实账号。' };
    }
  }
  if (builtin) return builtin;
  const declarations = Array.isArray(inst.manifest.capabilityDeclarations) ? inst.manifest.capabilityDeclarations as Record<string, unknown>[] : [];
  const declared = declarations.find((d) => String(d?.key ?? '') === capabilityKey);
  if (declared) {
    const accessType = ['read', 'write', 'resource'].includes(String(declared.accessType)) ? String(declared.accessType) as PluginAccessType : 'write';
    const impl = ['implemented', 'partial', 'draft_only', 'unsupported'].includes(String(declared.implementationStatus))
      ? String(declared.implementationStatus) as PluginImplementationStatus : 'unsupported';
    const ver = ['verified_real', 'verified_controlled', 'unverified', 'blocked', 'unsupported'].includes(String(declared.verificationStatus))
      ? String(declared.verificationStatus) as PluginVerificationStatus : 'unverified';
    return {
      pluginId: inst.pluginId,
      key: capabilityKey,
      title: String(declared.title ?? capabilityKey).slice(0, 120),
      description: String(declared.description ?? '').slice(0, 600),
      accessType,
      implementationStatus: impl,
      verificationStatus: ver,
      verificationNote: inst.trustLevel === 'third_party' ? '第三方声明，未经真实环境验证' : '插件清单声明',
      // 第三方不能靠声明扩大对象级/自主能力；一律要求显式授权。
      supportsObjectPermission: declared.supportsObjectPermission === true,
      supportsAutonomous: declared.supportsAutonomous === true,
      approvalRequirement: accessType === 'read'
        ? (declared.approvalRequirement === 'none' ? 'none' : 'policy')
        : (declared.approvalRequirement === 'confirm_each_time' ? 'confirm_each_time' : 'policy'),
      defaultPermission: accessType === 'read' && declared.defaultPermission === 'allow' && inst.trustLevel === 'first_party'
        ? 'allow' : (declared.defaultPermission === 'confirm' ? 'confirm' : 'deny'),
      configFields: Array.isArray(declared.configFields)
        ? (declared.configFields as unknown[]).filter((f): f is Record<string, unknown> => Boolean(f && typeof f === 'object' && !Array.isArray(f))).slice(0, 40)
        : undefined,
      uiTemplate: typeof declared.uiTemplate === 'string' ? declared.uiTemplate : undefined,
      uiComponent: typeof declared.uiComponent === 'string' ? declared.uiComponent : undefined,
    };
  }
  // 旧第一方工具/动作兼容：仅限 manifest.provides.actions / provides.tools 已声明项。
  if (inst.trustLevel === 'first_party') {
    const provides = asRecord(inst.manifest.provides);
    const actions = stringList(provides.actions);
    const tools = Array.isArray(provides.tools) ? provides.tools as Record<string, unknown>[] : [];
    const inActions = actions.includes(capabilityKey);
    const tool = tools.find((t) => String(t?.name ?? '') === capabilityKey);
    if (!inActions && !tool) return null;
    const readOnly = tool?.riskLevel === 'read_only'
      || /(^|\.)(status|list|get|read|query|play|speak)$/.test(capabilityKey)
      || capabilityKey === 'communication.voice' || capabilityKey === 'voice.speak';
    const accessType: PluginAccessType = readOnly ? 'read' : 'write';
    return {
      pluginId: inst.pluginId,
      key: capabilityKey,
      title: String(tool?.description ?? capabilityKey).slice(0, 120),
      description: String(tool?.description ?? '旧第一方插件声明能力（兼容回退）').slice(0, 600),
      accessType,
      implementationStatus: 'implemented',
      verificationStatus: 'verified_controlled',
      verificationNote: '本地受控测试验证；真实外部平台未验证',
      supportsObjectPermission: false,
      supportsAutonomous: false,
      approvalRequirement: accessType === 'read' ? 'policy' : 'policy',
      defaultPermission: accessType === 'read' ? 'allow' : 'deny',
    };
  }
  return null;
}

function isApproved(inst: InstanceContext): boolean {
  if (inst.trustLevel === 'first_party') return true;
  if (!Array.isArray(inst.approvedPermissions.capabilities)) return false;
  const caps = stringList(inst.approvedPermissions.capabilities);
  const requires = asRecord(inst.manifest.requires);
  const required = Array.isArray(requires.capabilities) ? requires.capabilities as Record<string, unknown>[] : [];
  return required.every((c) => caps.includes(String(c?.key ?? '')));
}

function policyModeToPermission(mode: string): 'allow' | 'confirm' | 'deny' | null {
  if (mode === 'deny') return 'deny';
  if (mode === 'allow' || mode === 'allow_simulated') return 'allow';
  if (mode === 'confirm' || mode === 'draft') return 'confirm';
  return null;
}

interface PolicyRow {
  subject_type: string;
  subject_ref: string;
  action: string;
  mode: string;
  config: Record<string, unknown>;
  version: number;
}

async function loadPolicyRows(tenantId: string, instanceId: string, capabilityKey: string): Promise<PolicyRow[]> {
  const res = await query<PolicyRow>(
    `SELECT subject_type, subject_ref, action, mode, config, version
     FROM plugin_social_policies
     WHERE tenant_id=$1 AND plugin_instance_id=$2 AND action IN ($3, '*')`,
    [tenantId, instanceId, capabilityKey],
  );
  return res.rows;
}

function selectPolicy(rows: PolicyRow[], matcher: (r: PolicyRow) => boolean): PolicyRow | null {
  const matching = rows.filter(matcher);
  // 精确能力优先于通配 '*'；同优先级保持确定性。
  matching.sort((a, b) => Number(a.action === '*') - Number(b.action === '*'));
  return matching[0] ?? null;
}

interface QqFriendContext {
  relationship: 'owner' | 'third_party';
  friendRow: {
    receive_private: boolean | null;
    reply_private: boolean | null;
    initiate_private: boolean | null;
    read_qzone: boolean | null;
    comment_qzone: boolean | null;
    reply_qzone_comment: boolean | null;
    is_friend: boolean;
  } | null;
  boundOwner: boolean;
  blocked: boolean;
}

async function loadQqFriendContext(tenantId: string, instanceId: string, externalUserId: string): Promise<QqFriendContext> {
  const [friendRes, bindingRes, blockRes] = await Promise.all([
    query<{ receive_private: boolean | null; reply_private: boolean | null; initiate_private: boolean | null; read_qzone: boolean | null; comment_qzone: boolean | null; reply_qzone_comment: boolean | null; is_friend: boolean }>(
      `SELECT receive_private, reply_private, initiate_private, read_qzone, comment_qzone, reply_qzone_comment, is_friend
       FROM qq_friend_permissions WHERE tenant_id=$1 AND plugin_instance_id=$2 AND external_user_id=$3`,
      [tenantId, instanceId, externalUserId],
    ),
    query<{ role: string }>(
      `SELECT u.role FROM channel_identity_bindings b JOIN users u ON u.id=b.user_id AND u.tenant_id=b.tenant_id
       WHERE b.tenant_id=$1 AND b.plugin_instance_id=$2 AND b.external_user_id=$3 LIMIT 1`,
      [tenantId, instanceId, externalUserId],
    ),
    query<{ id: string }>(
      `SELECT id FROM social_user_blocks WHERE tenant_id=$1 AND plugin_instance_id=$2 AND platform='qq'
         AND account_ref='' AND external_user_id=$3 LIMIT 1`,
      [tenantId, instanceId, externalUserId],
    ),
  ]);
  const boundOwner = bindingRes.rows[0]?.role === 'owner';
  return {
    relationship: boundOwner ? 'owner' : 'third_party',
    friendRow: friendRes.rows[0] ?? null,
    boundOwner,
    blocked: Boolean(blockRes.rows[0]),
  };
}

type CanonicalSubjectType = 'global' | 'contact' | 'group' | 'account' | 'object';

interface CanonicalSubject {
  type: CanonicalSubjectType | null;
  rawRef: string;
  /** 不含 contact/group/account 冗余前缀的裸引用；保留 video:/up:/folder: 语义前缀防止跨实体冲突。 */
  refId: string;
  /** 规范复合键（例如 contact:123 / group:123 / object:video:BV1xx / object:up:99）。 */
  key: string;
  conflict: boolean;
  conflictDetail?: string;
}

function canonicalizePolicyType(raw: string | undefined | null): CanonicalSubjectType | null {
  if (!raw) return null;
  if (raw === 'friend' || raw === 'owner' || raw === 'contact' || raw === 'qq_friend') return 'contact';
  if (raw === 'group' || raw === 'qq_group') return 'group';
  if (raw === 'account') return 'account';
  if (raw === 'object') return 'object';
  if (raw === 'global') return 'global';
  return null;
}

/**
 * F037 + NEW-02：统一规范对象类型与对象引用。
 * - 将 friend/owner 映射到 DB 约束一致的 contact（修复 S1 将 friend 与 DB contact 比较导致策略失效的回归）；
 * - 拒绝显式 subjectType 与 subjectRef 前缀冲突（如 friend + group:123）；
 * - 保留 video:/up:/folder: 前缀，杜绝同数字 ID 在不同实体间串用。
 */
function resolveCanonicalSubject(
  subjectType?: PermissionSubjectType | string | null,
  subjectRef?: string | null,
  groupId?: string | null,
): CanonicalSubject {
  const explicitType = canonicalizePolicyType(subjectType ?? null);
  const raw = String(subjectRef ?? (explicitType === 'group' && groupId ? `group:${String(groupId).replace(/^group:/, '')}` : '')).trim();
  const prefixMatch = /^(group|friend|contact|account):(.+)$/.exec(raw);
  const prefixType = prefixMatch ? canonicalizePolicyType(prefixMatch[1]) : null;
  const entityPrefixMatch = /^(video|up|folder):(.+)$/.exec(raw);

  if (explicitType && prefixType && explicitType !== 'object' && explicitType !== prefixType) {
    return {
      type: explicitType,
      rawRef: raw,
      refId: raw,
      key: `${explicitType}:${raw}`,
      conflict: true,
      conflictDetail: `subjectType=${explicitType} 与 subjectRef 前缀 ${prefixType} 冲突`,
    };
  }
  if (explicitType && explicitType !== 'object' && explicitType !== 'global' && entityPrefixMatch) {
    return {
      type: explicitType,
      rawRef: raw,
      refId: raw,
      key: `${explicitType}:${raw}`,
      conflict: true,
      conflictDetail: `subjectType=${explicitType} 不能匹配实体前缀 ${entityPrefixMatch[1]}:`,
    };
  }

  const effectiveType = explicitType ?? prefixType ?? (entityPrefixMatch ? 'object' : null);
  const refId = prefixMatch ? prefixMatch[2]!.trim() : raw;
  const key = effectiveType && refId ? `${effectiveType}:${refId}` : raw;
  return { type: effectiveType, rawRef: raw, refId, key, conflict: false };
}

function policyRowMatchesSubject(row: PolicyRow, subject: CanonicalSubject): boolean {
  const rowType = canonicalizePolicyType(row.subject_type);
  if (!rowType || rowType === 'global') return false;
  if (!subject.type) {
    // 调用方未传类型且未带前缀时，仅允许匹配显式同 ref 的 object 行，不跨 group/contact 误匹配。
    if (!subject.refId) return false;
    return rowType === 'object' && (row.subject_ref === subject.refId || row.subject_ref === '*' || row.subject_ref === '');
  }
  // 严格类型隔离：contact/group/account 之间永不串用；object 通用策略可按完全匹配 ref 作用于同 ref。
  if (rowType !== subject.type && !(rowType === 'object' && subject.type === 'object')) {
    return false;
  }
  const rowRefRaw = String(row.subject_ref ?? '').trim();
  if (rowRefRaw === '' || rowRefRaw === '*') return true;
  const rowPrefix = /^(group|friend|contact|account):(.+)$/.exec(rowRefRaw);
  const rowRefId = rowPrefix ? rowPrefix[2]!.trim() : rowRefRaw;
  if (!subject.refId) return false;
  return rowRefId === subject.refId || rowRefRaw === subject.rawRef || rowRefRaw === subject.key;
}

interface ActionRateConfig {
  maxPerHour: number | null;
  maxPerDay: number | null;
  cooldownSeconds: number;
}

type ActionRateScope = 'instance' | 'capability' | 'object_all' | 'object_capability';

interface ActionRateLayer {
  scope: ActionRateScope;
  lockKey: string;
  rate: ActionRateConfig;
}

function parseActionRateConfig(raw: Record<string, unknown> | null | undefined): ActionRateConfig | null {
  const cfg = raw ?? {};
  const intVal = (v: unknown): number | null => {
    if (v === undefined || v === null) return null;
    const n = Number(v);
    return Number.isFinite(n) ? Math.floor(n) : NaN;
  };
  const maxPerHour = intVal(cfg.maxPerHour);
  const maxPerDay = intVal(cfg.maxPerDay);
  const cooldown = intVal(cfg.cooldownSeconds ?? 0) ?? 0;
  if (maxPerHour === null && maxPerDay === null && cooldown <= 0) return null;
  return {
    maxPerHour: maxPerHour !== null && Number.isFinite(maxPerHour) && maxPerHour >= 0 ? maxPerHour : null,
    maxPerDay: maxPerDay !== null && Number.isFinite(maxPerDay) && maxPerDay >= 0 ? maxPerDay : null,
    cooldownSeconds: Number.isFinite(cooldown) && cooldown > 0 ? cooldown : 0,
  };
}

/**
 * F039：收集全部生效的频率层级（绝不用 .find() 截断，也不让对象级覆盖全局或能力级）。
 * - global + action='*' -> 实例全能力全对象聚合（instance）
 * - global + action=cap -> 实例该能力跨对象聚合（capability）
 * - object + action='*' -> 指定对象全能力聚合（object_all）
 * - object + action=cap -> 指定对象该能力聚合（object_capability）
 */
function pickActionRateLayers(
  rows: PolicyRow[],
  tenantId: string,
  instanceId: string,
  capabilityKey: string,
  subject: CanonicalSubject,
): ActionRateLayer[] {
  const layers: ActionRateLayer[] = [];
  for (const r of rows) {
    const rate = parseActionRateConfig(r.config);
    if (!rate) continue;
    if (r.subject_type === 'global' && (r.subject_ref === '' || r.subject_ref === '*')) {
      const scope: ActionRateScope = r.action === '*' ? 'instance' : 'capability';
      layers.push({
        scope,
        lockKey: scope === 'instance'
          ? `rate:${tenantId}:${instanceId}:*`
          : `rate:${tenantId}:${instanceId}:cap:${capabilityKey}`,
        rate,
      });
    } else if (policyRowMatchesSubject(r, subject)) {
      const scope: ActionRateScope = r.action === '*' ? 'object_all' : 'object_capability';
      layers.push({
        scope,
        lockKey: scope === 'object_all'
          ? `rate:${tenantId}:${instanceId}:subj:${subject.key}:*`
          : `rate:${tenantId}:${instanceId}:subj:${subject.key}:cap:${capabilityKey}`,
        rate,
      });
    }
  }
  return layers;
}

async function reservationStatsForScope(
  db: Queryable,
  tenantId: string,
  instanceId: string,
  capabilityKey: string,
  subjectKey: string,
  scope: ActionRateScope,
): Promise<{ hour: number; day: number; activeHour: number; activeDay: number; newestAt: number | null }> {
  const capFilter = scope === 'capability' || scope === 'object_capability' ? 'AND capability_key=$3' : '';
  const subjFilter = scope === 'object_all' || scope === 'object_capability'
    ? (capFilter ? 'AND subject_key=$4' : 'AND subject_key=$3')
    : '';
  const params: unknown[] = [tenantId, instanceId];
  if (capFilter) params.push(capabilityKey);
  if (subjFilter) params.push(subjectKey);
  const res = await db.query<{
    done_hour: number; done_day: number; active_hour: number; active_day: number; newest: string | Date | null;
  }>(
    `SELECT
       count(*) FILTER (WHERE status IN ('consumed','unknown_outcome') AND created_at > now() - interval '1 hour')::int AS done_hour,
       count(*) FILTER (WHERE status IN ('consumed','unknown_outcome') AND created_at > now() - interval '24 hours')::int AS done_day,
       count(*) FILTER (WHERE status = 'reserved' AND expires_at > now() AND created_at > now() - interval '1 hour')::int AS active_hour,
       count(*) FILTER (WHERE status = 'reserved' AND expires_at > now() AND created_at > now() - interval '24 hours')::int AS active_day,
       max(created_at) FILTER (WHERE status IN ('consumed','unknown_outcome') OR (status = 'reserved' AND expires_at > now())) AS newest
     FROM plugin_action_rate_reservations
     WHERE tenant_id=$1 AND plugin_instance_id=$2 ${capFilter} ${subjFilter}`,
    params,
  ).catch(() => ({ rows: [] as Array<{ done_hour: number; done_day: number; active_hour: number; active_day: number; newest: string | Date | null }> }));
  const r = res.rows[0];
  return {
    hour: Number(r?.done_hour ?? 0),
    day: Number(r?.done_day ?? 0),
    activeHour: Number(r?.active_hour ?? 0),
    activeDay: Number(r?.active_day ?? 0),
    newestAt: r?.newest ? new Date(String(r.newest)).getTime() : null,
  };
}

async function historicalOutcomeStatsForScope(
  db: Queryable,
  tenantId: string,
  pluginId: string,
  instanceId: string,
  capabilityKey: string,
  subject: CanonicalSubject,
  scope: ActionRateScope,
): Promise<{ hour: number; day: number; newestAt: number | null }> {
  const byObject = scope === 'object_all' || scope === 'object_capability';
  const byCap = scope === 'capability' || scope === 'object_capability';
  const normRef = subject.refId;
  if (pluginId === 'qq-onebot') {
    if (capabilityKey === 'qq.private.reply' || capabilityKey === 'qq.group.reply' || capabilityKey === 'qq.group.proactive' || !byCap) {
      const conv = capabilityKey === 'qq.private.reply' ? `private:${normRef}` : `group:${normRef}`;
      const res = byObject
        ? await db.query<{ hour: number; day: number; newest: string | Date | null }>(
            `SELECT count(*) FILTER (WHERE updated_at > now() - interval '1 hour')::int AS hour,
                    count(*) FILTER (WHERE updated_at > now() - interval '24 hours')::int AS day,
                    max(updated_at) AS newest
             FROM social_delivery_receipts
             WHERE tenant_id=$1 AND plugin_instance_id=$2 AND status='sent' AND external_conversation_id=$3`,
            [tenantId, instanceId, conv],
          )
        : await db.query<{ hour: number; day: number; newest: string | Date | null }>(
            `SELECT count(*) FILTER (WHERE updated_at > now() - interval '1 hour')::int AS hour,
                    count(*) FILTER (WHERE updated_at > now() - interval '24 hours')::int AS day,
                    max(updated_at) AS newest
             FROM social_delivery_receipts
             WHERE tenant_id=$1 AND plugin_instance_id=$2 AND status='sent'
               AND ($3::boolean = false OR (
                 ($4 = 'qq.private.reply' AND external_conversation_id LIKE 'private:%')
                 OR ($4 IN ('qq.group.reply','qq.group.proactive') AND external_conversation_id LIKE 'group:%')
               ))`,
            [tenantId, instanceId, byCap, capabilityKey],
          );
      const r = res.rows[0];
      return { hour: Number(r?.hour ?? 0), day: Number(r?.day ?? 0), newestAt: r?.newest ? new Date(String(r.newest)).getTime() : null };
    }
    if (capabilityKey === 'qq.private.initiate') {
      const res = byObject
        ? await db.query<{ hour: number; day: number; newest: string | Date | null }>(
            `SELECT count(*) FILTER (WHERE created_at > now() - interval '1 hour')::int AS hour,
                    count(*) FILTER (WHERE created_at > now() - interval '24 hours')::int AS day,
                    max(created_at) AS newest
             FROM social_drafts
             WHERE tenant_id=$1 AND plugin_instance_id=$2 AND platform='qq' AND action='private.initiate'
               AND audience->>'externalUserId'=$3 AND state NOT IN ('rejected','cancelled')`,
            [tenantId, instanceId, normRef],
          )
        : await db.query<{ hour: number; day: number; newest: string | Date | null }>(
            `SELECT count(*) FILTER (WHERE created_at > now() - interval '1 hour')::int AS hour,
                    count(*) FILTER (WHERE created_at > now() - interval '24 hours')::int AS day,
                    max(created_at) AS newest
             FROM social_drafts
             WHERE tenant_id=$1 AND plugin_instance_id=$2 AND platform='qq' AND action='private.initiate'
               AND state NOT IN ('rejected','cancelled')`,
            [tenantId, instanceId],
          );
      const r = res.rows[0];
      return { hour: Number(r?.hour ?? 0), day: Number(r?.day ?? 0), newestAt: r?.newest ? new Date(String(r.newest)).getTime() : null };
    }
  }
  if (pluginId === 'bilibili') {
    const map: Record<string, string> = {
      'bilibili.comment.create': 'comment.create', 'bilibili.comment.reply': 'comment.reply',
      'bilibili.like': 'like', 'bilibili.favorite': 'favorite', 'bilibili.follow': 'follow',
      'bilibili.dynamic.publish': 'dynamic.publish', 'bilibili.coin': 'coin',
    };
    const action = map[capabilityKey];
    if (action || !byCap) {
      const res = await db.query<{ hour: number; day: number; newest: string | Date | null }>(
        `SELECT count(*) FILTER (WHERE created_at > now() - interval '1 hour')::int AS hour,
                count(*) FILTER (WHERE created_at > now() - interval '24 hours')::int AS day,
                max(created_at) AS newest
         FROM bilibili_write_operations
         WHERE tenant_id=$1 AND plugin_instance_id=$2
           AND ($3::text IS NULL OR action=$3)
           AND status NOT IN ('failed','rejected')`,
        [tenantId, instanceId, byCap ? (action ?? null) : null],
      );
      const r = res.rows[0];
      return { hour: Number(r?.hour ?? 0), day: Number(r?.day ?? 0), newestAt: r?.newest ? new Date(String(r.newest)).getTime() : null };
    }
  }
  const res = byCap
    ? await db.query<{ hour: number; day: number; newest: string | Date | null }>(
        `SELECT count(*) FILTER (WHERE created_at > now() - interval '1 hour')::int AS hour,
                count(*) FILTER (WHERE created_at > now() - interval '24 hours')::int AS day,
                max(created_at) AS newest
         FROM plugin_call_logs
         WHERE tenant_id=$1 AND plugin_instance_id=$2 AND capability_key=$3 AND status='succeeded'`,
        [tenantId, instanceId, capabilityKey],
      )
    : await db.query<{ hour: number; day: number; newest: string | Date | null }>(
        `SELECT count(*) FILTER (WHERE created_at > now() - interval '1 hour')::int AS hour,
                count(*) FILTER (WHERE created_at > now() - interval '24 hours')::int AS day,
                max(created_at) AS newest
         FROM plugin_call_logs
         WHERE tenant_id=$1 AND plugin_instance_id=$2 AND status='succeeded'`,
        [tenantId, instanceId],
      );
  const r = res.rows[0];
  return { hour: Number(r?.hour ?? 0), day: Number(r?.day ?? 0), newestAt: r?.newest ? new Date(String(r.newest)).getTime() : null };
}

async function actionOutcomeStatsForScope(
  db: Queryable,
  tenantId: string,
  pluginId: string,
  instanceId: string,
  capabilityKey: string,
  subject: CanonicalSubject,
  scope: ActionRateScope,
): Promise<{ hour: number; day: number; newestAt: number | null }> {
  const [hist, resv] = await Promise.all([
    historicalOutcomeStatsForScope(db, tenantId, pluginId, instanceId, capabilityKey, subject, scope),
    reservationStatsForScope(db, tenantId, instanceId, capabilityKey, subject.key, scope),
  ]);
  const hour = Math.max(hist.hour, resv.hour) + resv.activeHour;
  const day = Math.max(hist.day, resv.day) + resv.activeDay;
  const newestAt = hist.newestAt !== null && resv.newestAt !== null
    ? Math.max(hist.newestAt, resv.newestAt)
    : (hist.newestAt ?? resv.newestAt);
  return { hour, day, newestAt };
}

/**
 * F039：多层行动频率原子预留守卫（事务内按字典序加 pg_advisory_xact_lock 防止并发穿透与死锁）。
 * 同一 logicalOperationKey 幂等返回既有预留，重试绝不重复计数。
 */
export async function reservePluginActionRate(input: {
  tenantId: string;
  pluginInstanceId: string;
  capabilityKey: string;
  subjectType?: PermissionSubjectType;
  subjectRef?: string | null;
  groupId?: string | null;
  logicalOperationKey: string;
  ttlSeconds?: number;
  now?: Date;
}): Promise<{ allowed: boolean; reservationId: string | null; duplicate?: boolean; reasonCode: string | null; reason: string | null }> {
  const inst = await loadInstanceContext(input.tenantId, input.pluginInstanceId);
  if (!inst) return { allowed: false, reservationId: null, reasonCode: 'PLUGIN_NOT_INSTANCE', reason: '插件实例不存在' };
  const family = pluginFamily(inst);
  const subject = resolveCanonicalSubject(input.subjectType, input.subjectRef, input.groupId);
  if (subject.conflict) {
    return { allowed: false, reservationId: null, reasonCode: 'SUBJECT_TYPE_CONFLICT', reason: subject.conflictDetail ?? '对象类型冲突' };
  }
  const policyRows = await loadPolicyRows(input.tenantId, inst.id, input.capabilityKey);
  const layers = pickActionRateLayers(policyRows, input.tenantId, inst.id, input.capabilityKey, subject);
  if (!layers.length) {
    return { allowed: true, reservationId: null, reasonCode: null, reason: null };
  }
  const lockKeys = Array.from(new Set(layers.map((l) => l.lockKey))).sort((a, b) => a.localeCompare(b));
  const nowMs = (input.now ?? new Date()).getTime();
  const ttlSec = Math.max(30, Math.min(3600, input.ttlSeconds ?? 300));

  return withTransaction(async (client) => {
    for (const lk of lockKeys) {
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [lk]);
    }
    const existing = await client.query<{ id: string; status: string }>(
      `SELECT id, status FROM plugin_action_rate_reservations WHERE tenant_id=$1 AND logical_operation_key=$2 LIMIT 1`,
      [input.tenantId, input.logicalOperationKey],
    );
    if (existing.rows[0] && existing.rows[0].status !== 'released') {
      return { allowed: true, reservationId: existing.rows[0].id, duplicate: true, reasonCode: null, reason: null };
    }
    for (const layer of layers) {
      const stats = await actionOutcomeStatsForScope(client, input.tenantId, family, inst.id, input.capabilityKey, subject, layer.scope);
      if (layer.rate.cooldownSeconds > 0 && stats.newestAt !== null && nowMs - stats.newestAt < layer.rate.cooldownSeconds * 1000) {
        return { allowed: false, reservationId: null, reasonCode: 'ACTION_COOLDOWN_ACTIVE', reason: `该能力在冷却期内（${layer.scope}:${layer.rate.cooldownSeconds}s）` };
      }
      if (layer.rate.maxPerHour !== null && stats.hour >= layer.rate.maxPerHour) {
        return { allowed: false, reservationId: null, reasonCode: 'ACTION_RATE_LIMITED', reason: `该能力已达到每小时上限（${layer.scope}:${layer.rate.maxPerHour}）` };
      }
      if (layer.rate.maxPerDay !== null && stats.day >= layer.rate.maxPerDay) {
        return { allowed: false, reservationId: null, reasonCode: 'ACTION_RATE_LIMITED', reason: `该能力已达到每日上限（${layer.scope}:${layer.rate.maxPerDay}）` };
      }
    }
    const id = existing.rows[0]?.id ?? newId();
    if (existing.rows[0]) {
      await client.query(
        `UPDATE plugin_action_rate_reservations
            SET status='reserved', expires_at=now() + make_interval(secs => $3), updated_at=now()
          WHERE tenant_id=$1 AND id=$2`,
        [input.tenantId, id, ttlSec],
      );
    } else {
      await client.query(
        `INSERT INTO plugin_action_rate_reservations(
           id, tenant_id, plugin_instance_id, capability_key, subject_key, logical_operation_key, status, expires_at
         ) VALUES ($1,$2,$3,$4,$5,$6,'reserved',now() + make_interval(secs => $7))`,
        [id, input.tenantId, inst.id, input.capabilityKey, subject.key, input.logicalOperationKey, ttlSec],
      );
    }
    return { allowed: true, reservationId: id, reasonCode: null, reason: null };
  });
}

/** F039：动作发送结束后回写预留结果（成功 consumed / 发送前失败 released / 外部超时未知 unknown_outcome）。 */
export async function finalizePluginActionRate(
  tenantId: string,
  logicalOperationKey: string,
  status: 'consumed' | 'released' | 'unknown_outcome',
): Promise<void> {
  if (!logicalOperationKey) return;
  await query(
    `UPDATE plugin_action_rate_reservations SET status=$3, updated_at=now()
     WHERE tenant_id=$1 AND logical_operation_key=$2`,
    [tenantId, logicalOperationKey, status],
  ).catch(() => undefined);
}

const FRIEND_FLAG_BY_CAPABILITY: Record<string, keyof NonNullable<QqFriendContext['friendRow']>> = {
  'qq.private.receive': 'receive_private',
  'qq.private.reply': 'reply_private',
  'qq.private.initiate': 'initiate_private',
  'qq.qzone.read': 'read_qzone',
  'qq.qzone.read_comments': 'read_qzone',
  'qq.qzone.comment': 'comment_qzone',
  'qq.qzone.reply': 'reply_qzone_comment',
};

interface GroupSettingRow {
  enabled: boolean;
  mode: string;
  allow_text: boolean;
  allow_image: boolean;
  allow_audio: boolean;
  allow_natural_continuation: boolean;
  allow_proactive_topic: boolean;
  allow_voice: boolean;
  proactive_max_per_hour: number;
  proactive_max_per_day: number;
  proactive_cooldown_seconds: number;
  daily_token_budget: number | null;
}

async function loadGroupSetting(tenantId: string, instanceId: string, groupId: string): Promise<GroupSettingRow | null> {
  if (!groupId) return null;
  const res = await query<GroupSettingRow>(
    `SELECT enabled, mode, allow_text, allow_image, allow_audio,
            allow_natural_continuation, allow_proactive_topic, allow_voice,
            proactive_max_per_hour, proactive_max_per_day, proactive_cooldown_seconds, daily_token_budget
     FROM social_group_settings WHERE tenant_id=$1 AND plugin_instance_id=$2 AND group_id=$3`,
    [tenantId, instanceId, groupId],
  );
  return res.rows[0] ?? null;
}

/** 群每日 token 预算检查（usage_records 真实累计，按 QQ 群独立归属；无预算配置则不限制）。
 * 仅统计带 social_group_id 的群触发模型调用，避免同一插件实例下多个群共享一份总额。 */
async function groupTokenBudgetExceeded(tenantId: string, instanceId: string, groupId: string, budget: number | null): Promise<{ exceeded: boolean; used: number }> {
  if (budget === null || budget === undefined) return { exceeded: false, used: 0 };
  const gid = groupId.replace(/^group:/, '');
  const res = await query<{ used: number }>(
    `SELECT COALESCE(SUM(total_tokens), 0)::bigint AS used FROM usage_records
     WHERE tenant_id=$1 AND plugin_instance_id=$2 AND social_group_id=$3 AND created_at >= date_trunc('day', now())`,
    [tenantId, instanceId, gid],
  );
  const used = Number(res.rows[0]?.used ?? 0);
  return { exceeded: used >= budget, used };
}

function defaultForOwnerFriend(capabilityKey: string): boolean {
  return capabilityKey === 'qq.private.receive' || capabilityKey === 'qq.private.reply';
}

async function accountStatusFor(inst: InstanceContext, def: PluginCapabilityDefinition): Promise<{ ok: boolean; status: string; reasonCode?: string }> {
  const family = pluginFamily(inst);
  if (family === 'bilibili') {
    const cfg = inst.config;
    if (def.requiresLogin) {
      const session = await query<{ login_state: string }>(
        `SELECT s.login_state FROM bilibili_account_sessions s
         WHERE s.tenant_id=$1 AND s.plugin_instance_id=$2 AND s.account_key=$3 LIMIT 1`,
        [inst.tenantId, inst.id, String(cfg.accountKey || 'main')],
      );
      const state = session.rows[0]?.login_state ?? 'anonymous';
      if (state !== 'valid') return { ok: false, status: state, reasonCode: 'LOGIN_REQUIRED' };
      return { ok: true, status: 'valid' };
    }
    return { ok: true, status: 'not_required' };
  }
  if (family === 'qq-onebot') {
    const connectionId = typeof inst.platformBinding.connectionId === 'string' ? inst.platformBinding.connectionId : '';
    if (connectionId) {
      const res = await query<{ enabled: boolean; deleted_at: string | null }>(
        `SELECT enabled, deleted_at FROM connections WHERE tenant_id=$1 AND id=$2 LIMIT 1`,
        [inst.tenantId, connectionId],
      );
      const conn = res.rows[0];
      if (!conn || conn.deleted_at || !conn.enabled) return { ok: false, status: 'connection_unavailable', reasonCode: 'ACCOUNT_UNAVAILABLE' };
      return { ok: true, status: 'connection_bound' };
    }
    const hasIdentity = typeof inst.config.selfId === 'string' && inst.config.selfId.trim().length > 0;
    return { ok: true, status: hasIdentity ? 'configured_unverified' : 'first_party_default_unverified' };
  }
  return { ok: true, status: 'declared' };
}

/**
 * 核心统一判定入口。纯读取/计算，不产生写副作用（不自动写审计）。
 */
export async function evaluatePluginPermission(req: PermissionRequest): Promise<PermissionDecision> {
  const checks: PermissionCheck[] = [];
  const add = (code: string, ok: boolean, detail?: string) => { checks.push({ code, ok, detail }); };
  const deny = (reasonCode: string, reason: string, capability: PluginCapabilityDefinition | null = null): PermissionDecision => {
    add(reasonCode, false, reason);
    return { allowed: false, requiresApproval: false, reasonCode, reason, capability, checks, effectiveSource: 'denied' };
  };
  const inst = await loadInstanceContext(req.tenantId, req.pluginInstanceId);
  if (!inst) return deny('PLUGIN_NOT_INSTANCE', '插件实例不存在或安装已删除');
  if (!inst.enabled) return deny('PLUGIN_DISABLED', '插件实例已停用');
  add('instance_enabled', true);
  if (!isApproved(inst)) return deny('PLUGIN_NOT_APPROVED', '插件安装权限尚未批准');
  add('installation_approved', true);

  const def = resolveCapabilityDefinition(inst, req.capabilityKey);
  if (!def) return deny('CAPABILITY_NOT_DECLARED', `能力 ${req.capabilityKey} 未在插件清单/内置目录声明`);
  add('capability_declared', true);
  if (def.implementationStatus === 'unsupported') {
    return deny('CAPABILITY_UNSUPPORTED', `${def.title} 尚未实现或平台不支持（${def.verificationNote}）`, def);
  }
  if (def.implementationStatus === 'draft_only') {
    return deny('CAPABILITY_DRAFT_ONLY', `${def.title} 仅支持草稿，不能执行外部操作`, def);
  }
  add('implementation_available', true, def.implementationStatus);

  const account = await accountStatusFor(inst, def);
  if (!account.ok) {
    return { ...deny(account.reasonCode ?? 'ACCOUNT_UNAVAILABLE', `账号/凭据状态不可用（${account.status}）`, def), instanceStatus: { enabled: true, approved: true, accountStatus: account.status } };
  }
  add('account_available', true, account.status);
  const instanceStatus = { enabled: true, approved: true, accountStatus: account.status };

  const ctx = req.context ?? {};
  // F044：执行模式必须由可信宿主显式传入有效值，缺失或非法模式一律 fail-closed，不再静默降级为 interactive。
  if (!ctx.mode || !VALID_PERMISSION_MODES.has(ctx.mode)) {
    return {
      ...deny('INVALID_EXECUTION_MODE', `缺少或非法的执行模式（${String(ctx.mode ?? 'missing')}），已安全拒绝`, def),
      instanceStatus,
    };
  }
  const mode = ctx.mode;
  const space = def.key.startsWith('qq.qzone.') && pluginFamily(inst) === 'qq-onebot';
  if (space && mode !== 'interactive') {
    const watch = ctx.spaceWatch;
    if (mode !== 'scheduled' || def.key !== 'qq.qzone.read' || !def.supportsAutonomous || !watch ||
        !ctx.isOwner || req.subjectType !== 'friend' || !ctx.userId || !req.agentId || ctx.agentId !== req.agentId)
      return deny('MANUAL_ONLY', '未开启该好友的空间阅读', def);
    const grant = await query(
      `SELECT 1 FROM qzone_watches w JOIN relationship_states r
       ON r.tenant_id=w.tenant_id AND r.user_id=w.user_id AND r.agent_id=w.agent_id AND r.status='active'
       WHERE w.tenant_id=$1 AND w.user_id=$2 AND w.agent_id=$3 AND w.instance_id=$4 AND w.author=$5
         AND w.id=$6 AND w.version=$7 AND w.mode IN ('like','comment')`,
      [req.tenantId,ctx.userId,req.agentId,req.pluginInstanceId,req.subjectRef,watch.id,watch.version]);
    if (!grant.rowCount) return deny('MANUAL_ONLY', '阅读授权或伙伴状态已变化', def);
  }
  const canonicalSubject = resolveCanonicalSubject(req.subjectType, req.subjectRef, ctx.groupId);
  if (canonicalSubject.conflict) {
    return {
      ...deny('SUBJECT_TYPE_CONFLICT', canonicalSubject.conflictDetail ?? '对象类型与对象引用前缀冲突', def),
      instanceStatus,
    };
  }
  const policyRows = await loadPolicyRows(req.tenantId, inst.id, def.key);

  if (space && policyRows.some(r => (r.subject_type === 'global' || policyRowMatchesSubject(r, canonicalSubject)) && ['allow_simulated','draft'].includes(r.mode)))
    return deny('GLOBAL_POLICY_DENIED', '模拟或草稿权限不能用于真实空间', def);
  // 全局硬禁止永远优先（含通配 '*' 与精确能力；deny 优先于任何局部/全局 allow，不受 selectPolicy 精确优先影响）。
  // loadPolicyRows 已按 action IN (key,'*') 过滤，故此处所有行均匹配当前能力。
  const globalDenyRow = policyRows.find((r) => r.subject_type === 'global' && (r.subject_ref === '' || r.subject_ref === '*') && policyModeToPermission(r.mode) === 'deny');
  if (globalDenyRow) {
    return { ...deny('GLOBAL_POLICY_DENIED', '该能力已被全局策略禁止（含通配拒绝），局部允许不可突破', def), instanceStatus };
  }
  // 已无全局 deny；selectPolicy 精确优先仅用于解析 allow/confirm 默认行为。
  const globalRow = selectPolicy(policyRows, (r) => r.subject_type === 'global' && (r.subject_ref === '' || r.subject_ref === '*'));
  const globalPerm = globalRow ? policyModeToPermission(globalRow.mode) : null;
  add('global_policy', true, globalRow ? `mode=${globalRow.mode}` : 'no_override');

  // 自主行动总策略/安静时段（非交互上下文生效；主人实时对话优先，不受影响）。
  let autonomy: AutonomyPolicy | null = null;
  let autonomyLoadFailed = false;
  if (mode !== 'interactive') {
    autonomy = await getAutonomyPolicy(req.tenantId).catch(() => { autonomyLoadFailed = true; return null; });
    // F038：自主策略读取失败时对写类、资源类以及敏感/私域/登录态/第三方读能力一律 fail-closed（AUTONOMY_UNAVAILABLE）；
    // 仅低风险公开只读感知在有独立显式授权时可保留受限只读；主人实时对话走 interactive 不受影响。
    const isSensitiveRead = def.accessType === 'read' && (def.sensitiveRead === true || def.requiresLogin === true || inst.trustLevel === 'third_party');
    if (autonomyLoadFailed && (def.accessType === 'write' || def.accessType === 'resource' || isSensitiveRead)) {
      return { ...deny('AUTONOMY_UNAVAILABLE', '自主行动策略读取失败，已安全暂停后台写入、资源及敏感读取操作（主人实时对话不受影响）', def), instanceStatus };
    }
    if (autonomy) {
      if (autonomy.sleepMode) {
        return { ...deny('SLEEP_MODE', '休眠模式暂停后台自主/主动行为，仅保留主人实时对话', def), instanceStatus };
      }
      if (isQuietHoursNow(autonomy, ctx.now ?? new Date())) {
        return { ...deny('QUIET_HOURS_ACTIVE', '当前位于安静时段，暂停非交互的自主/对外主动行为', def), instanceStatus };
      }
      add('autonomy_runtime', true);
      if (def.accessType === 'write' || def.accessType === 'resource') {
        if (autonomy.actionPolicyMode === 'read_only') {
          return { ...deny('ACTION_POLICY_READ_ONLY', '当前自主行动策略为只读模式，禁止对外写入/资源消耗', def), instanceStatus };
        }
      }
    }
  }

  let requiresApproval = false;
  let effectiveSource: PermissionDecision['effectiveSource'] = 'none';
  let effectiveAllowed = false;

  // ---------- 1) 结构化配置：B站实例开关 / QQ 群 / QQ 好友 ----------
  const family = pluginFamily(inst);
  if (family === 'bilibili') {
    const cfg = inst.config;
    if (def.configSwitch) {
      // 旧实例配置可能尚未显式写入只读开关；与 bilibili-service 默认值保持一致（仅读类默认开启）。
      const defaultOnSwitch = ['allowBrowse', 'allowSearch', 'allowRecommend', 'allowPopular', 'allowFollowing', 'allowFeedRead', 'allowCommentRead', 'allowSubtitles'].includes(def.configSwitch);
      const configured = cfg[def.configSwitch] === true || (cfg[def.configSwitch] === undefined && defaultOnSwitch);
      if (!configured) {
        return { ...deny('CAPABILITY_DISABLED', `${def.title} 未开启（${def.configSwitch}=false）`, def), instanceStatus };
      }
      add('instance_config_switch', true, def.configSwitch);
    } else {
      add('instance_config_switch', true, 'no_switch_required');
    }
    effectiveAllowed = true;
    effectiveSource = 'config';
  } else if (family === 'qq-onebot' && (def.key.startsWith('qq.group.') || def.key === 'qq.group.receive')) {
    const groupId = String(ctx.groupId ?? (req.subjectRef ?? '')).replace(/^group:/, '');
    const setting = await loadGroupSetting(req.tenantId, inst.id, groupId);
    if (!setting || !setting.enabled) {
      return { ...deny('GROUP_NOT_AUTHORIZED', 'QQ 群未授权或已关闭', def), instanceStatus };
    }
    if (setting.mode === 'close') {
      return { ...deny('GROUP_CLOSED', 'QQ 群已关闭，不得将内容送入模型或对外发送', def), instanceStatus };
    }
    add('group_authorized', true, `mode=${setting.mode}`);
    if (def.key === 'qq.group.receive') {
      effectiveAllowed = true; effectiveSource = 'config';
    } else if (def.key === 'qq.group.perceive.text') {
      if (!setting.allow_text) return { ...deny('GROUP_MEDIA_TEXT_DISABLED', '该群未允许文字感知', def), instanceStatus };
      effectiveAllowed = true; effectiveSource = 'config';
    } else if (def.key === 'qq.group.perceive.image') {
      if (!setting.allow_image) return { ...deny('GROUP_MEDIA_IMAGE_DISABLED', '该群未允许图片感知', def), instanceStatus };
      effectiveAllowed = true; effectiveSource = 'config';
    } else if (def.key === 'qq.group.perceive.audio') {
      if (!setting.allow_audio) return { ...deny('GROUP_MEDIA_AUDIO_DISABLED', '该群未允许语音感知', def), instanceStatus };
      effectiveAllowed = true; effectiveSource = 'config';
    } else if (def.key === 'qq.group.reply') {
      if (setting.mode === 'listen') return { ...deny('GROUP_LISTEN_ONLY', '该群为仅观察（潜水）模式，不得对外发言', def), instanceStatus };
      if (setting.mode === 'mention' && ctx.replyToInbound !== true) {
        return { ...deny('GROUP_MENTION_ONLY', '该群仅回应提及模式，不得自主插话', def), instanceStatus };
      }
      const budget = await groupTokenBudgetExceeded(req.tenantId, inst.id, groupId, setting.daily_token_budget);
      if (budget.exceeded) return { ...deny('GROUP_TOKEN_BUDGET_EXCEEDED', `该群每日 Token 预算已用尽（已用 ${budget.used}）`, def), instanceStatus };
      add('group_token_budget', true, `group=${groupId},used=${budget.used}`);
      effectiveAllowed = true; effectiveSource = 'config';
    } else if (def.key === 'qq.group.proactive') {
      if (setting.mode === 'listen') return { ...deny('GROUP_LISTEN_ONLY', '该群为仅观察（潜水）模式，不得对外发言', def), instanceStatus };
      if (setting.mode === 'mention') return { ...deny('GROUP_MENTION_ONLY', '该群仅回应提及模式，不得自主插话', def), instanceStatus };
      const naturalOk = setting.mode === 'natural' && setting.allow_natural_continuation;
      const activeOk = setting.mode === 'active';
      if (!naturalOk && !activeOk) return { ...deny('GROUP_PROACTIVE_DISABLED', '该群未允许自然接续/主动参与', def), instanceStatus };
      const budget = await groupTokenBudgetExceeded(req.tenantId, inst.id, groupId, setting.daily_token_budget);
      if (budget.exceeded) return { ...deny('GROUP_TOKEN_BUDGET_EXCEEDED', `该群每日 Token 预算已用尽（已用 ${budget.used}）`, def), instanceStatus };
      add('group_token_budget', true, `group=${groupId},used=${budget.used}`);
      effectiveAllowed = true; effectiveSource = 'config';
    }
  } else if (family === 'qq-onebot' && (def.key.startsWith('qq.private.') || def.key.startsWith('qq.qzone.'))) {
    const externalUserId = canonicalSubject.refId;
    if (!externalUserId) return { ...deny('TARGET_REQUIRED', '好友能力必须指定 QQ 联系人对象', def), instanceStatus };
    const friend = await loadQqFriendContext(req.tenantId, inst.id, externalUserId);
    if (friend.blocked) return { ...deny('USER_BLOCKED', '该 QQ 用户已被拉黑', def), instanceStatus };
    // NEW-09：好友已从好友列表移除（is_friend=false）且非绑定主人时，禁止继续收发。
    if (friend.friendRow && friend.friendRow.is_friend === false && friend.relationship !== 'owner') {
      return { ...deny('NOT_A_FRIEND', '对方已不在当前 QQ 好友列表中，已停止授权', def), instanceStatus };
    }
    add('privacy_block', true, friend.relationship);
    if (space && def.key !== 'qq.qzone.publish' && !friend.friendRow?.is_friend)
      return deny('NOT_A_FRIEND', '请先同步并授权该好友', def);
    const flag = FRIEND_FLAG_BY_CAPABILITY[def.key];
    const explicit = flag && friend.friendRow ? friend.friendRow[flag] : null;
    // 系统默认：主人接收/回复允许；第三方默认拒绝；主动发起/空间能力默认拒绝。
    // 全局默认策略（global allow/confirm）是显式默认，但仍可被逐好友 false 覆盖；全局 deny 已在前面硬拦截。
    const defaultAllow = friend.relationship === 'owner' && defaultForOwnerFriend(def.key);
    if (globalPerm === 'allow') {
      effectiveAllowed = true; effectiveSource = 'global_default';
    } else if (globalPerm === 'confirm') {
      effectiveAllowed = true; requiresApproval = true; effectiveSource = 'global_default';
    } else {
      effectiveAllowed = defaultAllow;
      effectiveSource = friend.relationship === 'owner' ? 'owner_default' : 'none';
    }
    if (typeof explicit === 'boolean') {
      if (explicit === false) {
        return { ...deny('FRIEND_OVERRIDE_DENIED', '该好友的局部策略拒绝此能力', def), instanceStatus };
      }
      // 局部允许不能突破全局禁止（已在前面拦截）；可覆盖系统默认拒绝。
      effectiveAllowed = true;
      effectiveSource = 'object_override';
      add('friend_override_allow', true, def.key);
    } else {
      add('friend_override', true, 'inherit');
      if (!effectiveAllowed) {
        return { ...deny(friend.relationship === 'owner' ? 'OWNER_CAPABILITY_NOT_GRANTED' : 'FRIEND_NOT_AUTHORIZED', friend.relationship === 'owner' ? '主人该能力未获得明确授权' : '该第三方好友未获得此权限', def), instanceStatus };
      }
    }
    if (explicit === true && friend.relationship !== 'owner' && def.key === 'qq.private.initiate' && !ctx.approvalConfirmed) {
      requiresApproval = true;
    }
    if (friend.relationship === 'owner') add('owner_distinguished', true, 'owner');
  } else {
    // 通用插件（含第三方工具）：只认显式策略/低风险白名单；第三方声明默认值不能授权。
    if (globalPerm === 'allow') {
      effectiveAllowed = true; effectiveSource = 'global_default';
    } else if (globalPerm === 'confirm') {
      effectiveAllowed = true; requiresApproval = true; effectiveSource = 'global_default';
    } else if (def.defaultPermission === 'allow' && inst.trustLevel === 'first_party') {
      effectiveAllowed = true; effectiveSource = 'config';
    }
    add('generic_default', true, `default=${def.defaultPermission}, trust=${inst.trustLevel}`);
  }

  // 对象级策略（plugin_social_policies）：规范对象类型映射（friend/owner -> contact）+ 严格跨类型隔离 + 对象级 deny-first（F036/F037/NEW-02）。
  const matchingObjectRows = policyRows.filter((r) => policyRowMatchesSubject(r, canonicalSubject));
  const objectDenyRow = matchingObjectRows.find((r) => policyModeToPermission(r.mode) === 'deny');
  if (objectDenyRow) {
    return { ...deny('OBJECT_POLICY_DENIED', '对象级策略禁止此能力（含对象通配拒绝）', def), instanceStatus };
  }
  const objectRow = selectPolicy(matchingObjectRows, () => true);
  if (objectRow) {
    const op = policyModeToPermission(objectRow.mode);
    if (op === 'confirm') { requiresApproval = true; }
    if (op === 'allow') {
      if (effectiveAllowed) {
        effectiveSource = 'object_override';
      } else if (def.key.startsWith('qq.') || family === 'bilibili') {
        // 对 QQ/B站，结构化配置拒绝后对象策略不能反向绕过（如 close 群/未授权好友）。
        return { ...deny('OBJECT_POLICY_CANNOT_BYPASS', '对象策略不能突破群/好友/实例开关的拒绝', def), instanceStatus };
      } else {
        effectiveAllowed = true; effectiveSource = 'object_override';
      }
    }
  }

  if (!effectiveAllowed) {
    return { ...deny(inst.trustLevel === 'third_party' ? 'THIRD_PARTY_NOT_GRANTED' : 'PERMISSION_DENIED', '能力未获得授权（默认拒绝）', def), instanceStatus };
  }

  // 行动频率：全局/能力/对象级所有匹配层级同时生效（F039），按各自真实统计维度分别聚合校验，对象级绝不覆盖全局。
  if (mode !== 'interactive' && (def.accessType === 'write' || def.accessType === 'resource')) {
    const layers = pickActionRateLayers(policyRows, req.tenantId, inst.id, def.key, canonicalSubject);
    if (layers.length) {
      const nowMs = (ctx.now ?? new Date()).getTime();
      const dbPool: Queryable = { query };
      for (const layer of layers) {
        const stats = await actionOutcomeStatsForScope(dbPool, req.tenantId, family, inst.id, def.key, canonicalSubject, layer.scope);
        if (layer.rate.cooldownSeconds > 0 && stats.newestAt !== null && nowMs - stats.newestAt < layer.rate.cooldownSeconds * 1000) {
          return { ...deny('ACTION_COOLDOWN_ACTIVE', `该能力在冷却期内（${layer.scope}:${layer.rate.cooldownSeconds}s）`, def), instanceStatus };
        }
        if (layer.rate.maxPerHour !== null && stats.hour >= layer.rate.maxPerHour) {
          return { ...deny('ACTION_RATE_LIMITED', `该能力已达到每小时上限（${layer.scope}:${layer.rate.maxPerHour}）`, def), instanceStatus };
        }
        if (layer.rate.maxPerDay !== null && stats.day >= layer.rate.maxPerDay) {
          return { ...deny('ACTION_RATE_LIMITED', `该能力已达到每日上限（${layer.scope}:${layer.rate.maxPerDay}）`, def), instanceStatus };
        }
      }
      add('action_rate_limit', true, `layers=${layers.length}`);
    }
  }

  // ---------- 2) 审批/低风险策略 ----------
  if (def.approvalRequirement === 'confirm_each_time' && !ctx.approvalConfirmed) requiresApproval = true;
  if (ctx.sensitive && !ctx.approvalConfirmed) requiresApproval = true;
  if (def.accessType === 'resource') {
    // 资源消耗永不通过普通低风险授权自动执行，必须独立授权+逐次确认。
    if (ctx.approvalConfirmed !== true) requiresApproval = true;
  } else if (def.accessType === 'write' && mode !== 'interactive') {
    const p = autonomy;
    if (p?.actionPolicyMode === 'confirm_each_write') {
      // 默认/逐次确认模式下，任何对外写入（包含私聊/群回复）都必须逐次审批。
      if (!ctx.approvalConfirmed) requiresApproval = true;
    } else {
      const lowRisk = p?.lowRiskCapabilities?.includes(def.key) ?? false;
      const inboundReply = ctx.replyToInbound === true && (def.key === 'qq.group.reply' || def.key === 'qq.private.reply');
      if (!ctx.approvalConfirmed && !lowRisk && !inboundReply) requiresApproval = true;
    }
  } else if (def.accessType === 'write' && mode === 'interactive') {
    if (def.approvalRequirement === 'confirm_each_time' && !ctx.approvalConfirmed) requiresApproval = true;
  }

  if (space && ctx.approvalConfirmed && mode === 'interactive' && ctx.isOwner) requiresApproval = false;
  if (ctx.approvalConfirmed && inst.trustLevel==='third_party' && inst.manifest.kind==='tool' && mode==='interactive' && ctx.isOwner) requiresApproval=false;
  if (requiresApproval) {
    add('approval_required', false, def.key);
    return { allowed: false, requiresApproval: true, reasonCode: 'APPROVAL_REQUIRED', reason: `能力 ${def.key} 需要具体内容/对象/版本绑定的审批后才能执行`, capability: def, checks, effectiveSource, instanceStatus };
  }
  if (ctx.approvalConfirmed) {
    add('approval_confirmed', true);
    effectiveSource = 'approved';
  }
  add('action_policy', true, `mode=${mode}`);
  return { allowed: true, requiresApproval: false, reasonCode: null, reason: null, capability: def, checks, effectiveSource, instanceStatus };
}

/**
 * 断言入口：拒绝时抛出 AppError（通用错误码映射 + details.reasonCode 供前端区分真实拒绝原因）。
 * 不把模拟/未实现能力宣称为成功。
 */
export async function assertPluginPermission(req: PermissionRequest): Promise<PermissionDecision> {
  const decision = await evaluatePluginPermission(req);
  if (decision.allowed) return decision;
  const common = {
    reasonCode: decision.reasonCode,
    reason: decision.reason,
    capabilityKey: req.capabilityKey,
    pluginInstanceId: req.pluginInstanceId,
    implementationStatus: decision.capability?.implementationStatus ?? null,
    verificationStatus: decision.capability?.verificationStatus ?? null,
  };
  if (decision.requiresApproval || decision.reasonCode === 'APPROVAL_REQUIRED') {
    throw new AppError('APPROVAL_REQUIRED', decision.reason ?? '该操作需要审批', { details: common });
  }
  if (decision.reasonCode === 'GLOBAL_POLICY_DENIED' || decision.reasonCode === 'USER_BLOCKED' || decision.reasonCode === 'FRIEND_NOT_AUTHORIZED' || decision.reasonCode === 'FRIEND_OVERRIDE_DENIED' || decision.reasonCode === 'GROUP_NOT_AUTHORIZED' || decision.reasonCode === 'GROUP_CLOSED' || decision.reasonCode === 'GROUP_LISTEN_ONLY' || decision.reasonCode === 'GROUP_MENTION_ONLY' || decision.reasonCode === 'ACTION_POLICY_READ_ONLY' || decision.reasonCode === 'QUIET_HOURS_ACTIVE' || decision.reasonCode === 'SLEEP_MODE' || decision.reasonCode === 'OWNER_CAPABILITY_NOT_GRANTED' || decision.reasonCode === 'THIRD_PARTY_NOT_GRANTED' || decision.reasonCode === 'OBJECT_POLICY_DENIED' || decision.reasonCode === 'OBJECT_POLICY_CANNOT_BYPASS' || decision.reasonCode === 'CAPABILITY_UNSUPPORTED' || decision.reasonCode === 'CAPABILITY_DRAFT_ONLY' || decision.reasonCode === 'CAPABILITY_DISABLED' || decision.reasonCode === 'CAPABILITY_NOT_DECLARED' || decision.reasonCode === 'AUTONOMY_UNAVAILABLE' || decision.reasonCode === 'PERMISSION_DENIED') {
    throw new AppError('POLICY_DENIED', decision.reason ?? '权限检查未通过', { details: common });
  }
  if (decision.reasonCode === 'GROUP_TOKEN_BUDGET_EXCEEDED') {
    throw new AppError('RESOURCE_BUDGET_EXCEEDED', decision.reason ?? '资源预算已用尽', { details: common });
  }
  if (decision.reasonCode === 'LOGIN_REQUIRED') {
    throw new AppError('POLICY_DENIED', decision.reason ?? '需要有效登录', { details: { ...common, loginRequired: true } });
  }
  if (decision.reasonCode === 'PLUGIN_DISABLED' || decision.reasonCode === 'PLUGIN_NOT_APPROVED' || decision.reasonCode === 'ACCOUNT_UNAVAILABLE') {
    throw new AppError('PLUGIN_NOT_ALLOWED', decision.reason ?? '插件不可用', { details: common });
  }
  if (decision.reasonCode === 'PLUGIN_NOT_INSTANCE') {
    throw new AppError('PLUGIN_NOT_FOUND', decision.reason ?? '插件实例不存在', { details: common });
  }
  throw new AppError('POLICY_DENIED', decision.reason ?? '权限检查未通过', { details: common });
}

export interface EffectiveCapabilityView {
  key: string;
  title: string;
  description: string;
  accessType: PluginAccessType;
  implementationStatus: PluginImplementationStatus;
  verificationStatus: PluginVerificationStatus;
  verificationNote: string;
  supportsObjectPermission: boolean;
  supportsAutonomous: boolean;
  approvalRequirement: string;
  defaultPermission: string;
  platformSupported: boolean;
  userConfigured: boolean;
  effectiveAllowed: boolean;
  requiresApproval: boolean;
  effectiveSource: string;
  reasonCode: string | null;
  reason: string | null;
  checks: PermissionCheck[];
  /** 实际实例配置开关与值（B站）；未配置显式值时 configuredValue=null，effectiveConfigValue 为按兼容默认生效值。 */
  configSwitch: string | null;
  configuredValue: boolean | null;
  effectiveConfigValue: boolean | null;
  /** 配置字段元数据（声明式能力字段或内置开关描述）；不含敏感值。 */
  configFields: Array<Record<string, unknown>>;
  uiTemplate: string | null;
  uiComponent: string | null;
  /** 精确 subject/action 策略行（无行时 version=0、policyMode=null）；用于前端回显与乐观锁。 */
  hasPolicy: boolean;
  policyMode: string | null;
  policyConfig: Record<string, unknown>;
  policyVersion: number;
}

function definitionToView(def: PluginCapabilityDefinition): Omit<EffectiveCapabilityView, 'userConfigured' | 'effectiveAllowed' | 'requiresApproval' | 'effectiveSource' | 'reasonCode' | 'reason' | 'checks' | 'configSwitch' | 'configuredValue' | 'effectiveConfigValue' | 'configFields' | 'uiTemplate' | 'uiComponent' | 'hasPolicy' | 'policyMode' | 'policyConfig' | 'policyVersion'> {
  return {
    key: def.key,
    title: def.title,
    description: def.description,
    accessType: def.accessType,
    implementationStatus: def.implementationStatus,
    verificationStatus: def.verificationStatus,
    verificationNote: def.verificationNote,
    supportsObjectPermission: def.supportsObjectPermission,
    supportsAutonomous: def.supportsAutonomous,
    approvalRequirement: def.approvalRequirement,
    defaultPermission: def.defaultPermission,
    platformSupported: def.implementationStatus !== 'unsupported',
  };
}

function normalizePolicySubject(filter?: { subjectType?: PermissionSubjectType; subjectRef?: string; groupId?: string }): { subjectType: string; subjectRef: string } {
  const rawType = filter?.subjectType;
  if (!rawType) return { subjectType: 'global', subjectRef: '*' };
  const type = rawType === 'friend' || rawType === 'owner' ? 'contact' : rawType;
  let ref = String(filter?.subjectRef ?? '').trim();
  if (type === 'global') return { subjectType: 'global', subjectRef: ref || '*' };
  if (!ref && type === 'group' && filter?.groupId) ref = `group:${String(filter.groupId).replace(/^group:/, '')}`;
  return { subjectType: type, subjectRef: ref };
}

/**
 * 有效权限查询：区分用户配置权限（effectiveSource/config）、实际有效权限（effectiveAllowed/requiresApproval）、
 * 平台实现能力（implementationStatus/platformSupported）与真实环境验证状态（verificationStatus/verificationNote）。
 */
export async function getInstanceCapabilities(
  tenantId: string,
  instanceId: string,
  filter?: { subjectType?: PermissionSubjectType; subjectRef?: string; groupId?: string },
): Promise<{
  instanceId: string; pluginId: string; trustLevel: string; enabled: boolean; installApproved: boolean; accountStatus: string;
  subject: { type: string; ref: string | null };
  capabilities: EffectiveCapabilityView[];
  denialReasons: Array<{ capabilityKey: string; reasonCode: string; reason: string }>;
}> {
  const inst = await loadInstanceContext(tenantId, instanceId);
  if (!inst) throw new AppError('PLUGIN_NOT_FOUND', '插件实例不存在');
  const defs: PluginCapabilityDefinition[] = [];
  const family = pluginFamily(inst);
  for (const d of BUILTIN_CAPABILITY_CATALOG.filter((x) => x.pluginId === family)) defs.push(resolveCapabilityDefinition(inst,d.key) ?? d);
  const declared = Array.isArray(inst.manifest.capabilityDeclarations) ? inst.manifest.capabilityDeclarations as Record<string, unknown>[] : [];
  for (const d of declared) {
    const key = String(d?.key ?? '');
    if (!key || defs.some((x) => x.key === key)) continue;
    const resolved = resolveCapabilityDefinition(inst, key);
    if (resolved) defs.push(resolved);
  }
  // 旧第一方工具动作（未在 capabilityDeclarations 中）也纳入目录。
  const provides = asRecord(inst.manifest.provides);
  for (const a of [...stringList(provides.actions), ...(Array.isArray(provides.tools) ? (provides.tools as Record<string, unknown>[]).map((t) => String(t?.name ?? '')) : [])]) {
    if (!a || defs.some((x) => x.key === a)) continue;
    const resolved = resolveCapabilityDefinition(inst, a);
    if (resolved) defs.push(resolved);
  }
  const subjectType = filter?.subjectType;
  const subjectRef = filter?.subjectRef ?? null;
  const policySubject = normalizePolicySubject(filter);
  const allPolicyRes = await query<PolicyRow & { updated_at: string | Date }>(
    `SELECT subject_type, subject_ref, action, mode, config, version, updated_at
     FROM plugin_social_policies WHERE tenant_id=$1 AND plugin_instance_id=$2`,
    [tenantId, instanceId],
  );
  const policyRows = allPolicyRes.rows;
  const capabilities: EffectiveCapabilityView[] = [];
  for (const def of defs) {
    const base = definitionToView(def);
    const configSwitch = def.configSwitch ?? null;
    const rawCfg = configSwitch ? inst.config[configSwitch] : undefined;
    const configuredValue = configSwitch && Object.prototype.hasOwnProperty.call(inst.config, configSwitch)
      ? Boolean(rawCfg)
      : null;
    const defaultOn = configSwitch ? BILIBILI_DEFAULT_ON_SWITCHES.includes(configSwitch) : false;
    const effectiveConfigValue = configSwitch ? (rawCfg === true || (rawCfg === undefined && defaultOn)) : null;
    const configFields = def.configFields && def.configFields.length
      ? def.configFields.map((f) => ({ ...f }))
      : configSwitch
        ? [{ key: configSwitch, label: BILIBILI_SWITCH_LABELS[configSwitch] ?? def.title, type: 'boolean', defaultValue: defaultOn, configuredValue, effectiveValue: effectiveConfigValue }]
        : [];
    const exactPolicy = policyRows.find((r) => r.subject_type === policySubject.subjectType && r.subject_ref === policySubject.subjectRef && r.action === def.key) ?? null;
    const policyView = {
      hasPolicy: Boolean(exactPolicy),
      policyMode: exactPolicy ? String(exactPolicy.mode) : null,
      policyConfig: exactPolicy && exactPolicy.config && typeof exactPolicy.config === 'object' ? exactPolicy.config : {},
      policyVersion: exactPolicy ? Number(exactPolicy.version) : 0,
    };
    // 好友能力仅在 subjectType=friend/owner 或传入 subjectRef 时逐项判定；否则用占位目标展示默认状态。
    const req: PermissionRequest = {
      tenantId,
      pluginInstanceId: instanceId,
      capabilityKey: def.key,
      subjectType,
      subjectRef,
      context: { mode: 'interactive', isOwner: subjectType === 'owner', groupId: filter?.groupId, replyToInbound: def.key.endsWith('.reply') },
    };
    if (def.key.startsWith('qq.private.') || def.key.startsWith('qq.qzone.')) {
      if (!subjectRef) {
        capabilities.push({
          ...base, configSwitch, configuredValue, effectiveConfigValue, configFields,
          uiTemplate: def.uiTemplate ?? null, uiComponent: def.uiComponent ?? null, ...policyView,
          userConfigured: policyView.hasPolicy,
          effectiveAllowed: false,
          requiresApproval: false,
          effectiveSource: 'none',
          reasonCode: 'TARGET_REQUIRED',
          reason: '需指定好友对象后查询有效权限',
          checks: [{ code: 'TARGET_REQUIRED', ok: false }],
        });
        continue;
      }
    }
    if (def.key.startsWith('qq.group.')) {
      if (!filter?.groupId && !subjectRef) {
        capabilities.push({
          ...base, configSwitch, configuredValue, effectiveConfigValue, configFields,
          uiTemplate: def.uiTemplate ?? null, uiComponent: def.uiComponent ?? null, ...policyView,
          userConfigured: policyView.hasPolicy, effectiveAllowed: false, requiresApproval: false, effectiveSource: 'none',
          reasonCode: 'GROUP_REQUIRED', reason: '需指定群对象后查询有效权限', checks: [{ code: 'GROUP_REQUIRED', ok: false }],
        });
        continue;
      }
    }
    const decision = await evaluatePluginPermission(req);
    // 用户配置来源：结构化 config/source 或显式策略行。仅表示“存在配置”，不能据此反推权限允许。
    const hasObjectPolicy = policyRows.some((r) => r.action === def.key && r.subject_type !== 'global' && (!subjectRef || r.subject_ref === subjectRef || r.subject_ref === ''));
    const hasGlobalPolicy = policyRows.some((r) => r.action === def.key && r.subject_type === 'global');
    const source = decision.effectiveSource;
    const userConfigured = source === 'config' || source === 'object_override' || hasObjectPolicy || hasGlobalPolicy;
    capabilities.push({
      ...base, configSwitch, configuredValue, effectiveConfigValue, configFields,
      uiTemplate: def.uiTemplate ?? null, uiComponent: def.uiComponent ?? null, ...policyView,
      userConfigured,
      effectiveAllowed: decision.allowed,
      requiresApproval: decision.requiresApproval,
      effectiveSource: source,
      reasonCode: decision.reasonCode,
      reason: decision.reason,
      checks: decision.checks,
    });
  }
  const first = await evaluatePluginPermissionForStatus(inst, defs[0]?.key ?? '', subjectRef);
  return {
    instanceId,
    pluginId: inst.pluginId,
    trustLevel: inst.trustLevel,
    enabled: inst.enabled,
    installApproved: isApproved(inst),
    accountStatus: first,
    subject: { type: policySubject.subjectType === 'global' ? (subjectType ?? 'global') : policySubject.subjectType, ref: subjectRef },
    capabilities,
    denialReasons: capabilities.filter((c) => !c.effectiveAllowed).map((c) => ({ capabilityKey: c.key, reasonCode: c.reasonCode ?? 'PERMISSION_DENIED', reason: c.reason ?? '未授权' })),
  };
}

async function evaluatePluginPermissionForStatus(inst: InstanceContext, sampleKey: string, subjectRef: string | null): Promise<string> {
  if (inst.pluginId === 'bilibili') {
    const session = await query<{ login_state: string }>(
      `SELECT s.login_state FROM bilibili_account_sessions s
       WHERE s.tenant_id=$1 AND s.plugin_instance_id=$2 AND s.account_key=$3 LIMIT 1`,
      [inst.tenantId, inst.id, String(inst.config.accountKey || 'main')],
    );
    return session.rows[0]?.login_state ?? 'anonymous';
  }
  const connectionId = typeof inst.platformBinding.connectionId === 'string' ? inst.platformBinding.connectionId : '';
  if (connectionId) {
    const res = await query<{ enabled: boolean; deleted_at: string | null }>(
      `SELECT enabled, deleted_at FROM connections WHERE tenant_id=$1 AND id=$2 LIMIT 1`,
      [inst.tenantId, connectionId],
    );
    const conn = res.rows[0];
    return !conn || conn.deleted_at || !conn.enabled ? 'connection_unavailable' : 'connection_bound';
  }
  return typeof inst.config.selfId === 'string' && inst.config.selfId ? 'configured_unverified' : 'first_party_default_unverified';
}

/** 全量能力目录（内置第一方 + 各安装清单中声明的第三方能力）；仅元数据，不含实例配置/密钥。 */
export async function listPluginCapabilityCatalog(tenantId: string): Promise<Array<PluginCapabilityDefinition & { source: 'builtin' | 'manifest' }>> {
  const out: Array<PluginCapabilityDefinition & { source: 'builtin' | 'manifest' }> = BUILTIN_CAPABILITY_CATALOG.map((d) => ({ ...d, source: 'builtin' as const }));
  const res = await query<{ plugin_id: string; trust_level: string; manifest: Record<string, unknown> }>(
    `SELECT DISTINCT ON (plugin_id) plugin_id, trust_level, manifest
     FROM plugin_installations WHERE tenant_id=$1 AND deleted_at IS NULL ORDER BY plugin_id, created_at DESC`,
    [tenantId],
  );
  for (const row of res.rows) {
    if (row.plugin_id === 'qq-onebot' || row.plugin_id === 'bilibili') continue;
    const manifest = asRecord(row.manifest);
    const declarations = Array.isArray(manifest.capabilityDeclarations) ? manifest.capabilityDeclarations as Record<string, unknown>[] : [];
    for (const d of declarations) {
      const key = String(d?.key ?? '');
      if (!key) continue;
      const fakeInst: InstanceContext = { id: '', tenantId, enabled: true, pluginId: row.plugin_id, trustLevel: row.trust_level === 'first_party' ? 'first_party' : 'third_party', manifest, approvedPermissions: {}, config: {}, platformBinding: {} };
      const def = resolveCapabilityDefinition(fakeInst, key);
      if (def) out.push({ ...def, source: 'manifest' });
    }
  }
  return out;
}

/** QQ 好友便捷检查：返回权限判定（不抛错），供私聊入口/任务使用。 */
export async function evaluateQqFriendPermission(input: {
  tenantId: string; pluginInstanceId: string; externalUserId: string; capabilityKey: string;
  context?: PermissionRequest['context'];
}): Promise<PermissionDecision> {
  return evaluatePluginPermission({
    tenantId: input.tenantId,
    pluginInstanceId: input.pluginInstanceId,
    capabilityKey: input.capabilityKey,
    subjectType: 'friend',
    subjectRef: input.externalUserId,
    context: input.context,
  });
}

/** 供上游服务映射已拒绝决策为兼容错误码（不抛出）。 */
export function permissionDeniedResult(decision: PermissionDecision): { status: 'blocked'; errorCode: string; reasonCode: string | null; message: string } {
  return {
    status: 'blocked',
    errorCode: decision.reasonCode ?? 'PERMISSION_DENIED',
    reasonCode: decision.reasonCode,
    message: decision.reason ?? '权限检查未通过',
  };
}
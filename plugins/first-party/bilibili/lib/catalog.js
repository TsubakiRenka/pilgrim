// B1：能力登记——分开保存实现、平台许可、授权对象和验证状态；未核实写入能力保持关闭。
export const BILIBILI_ACTIONS = [
  'video.discover', 'video.metadata', 'video.play', 'video.subtitles', 'video.frames', 'video.audio',
  'comment.list', 'comment.create', 'comment.reply', 'comment.notifications',
  'dm.receive', 'dm.reply', 'dm.initiate',
];

export const BILIBILI_CAPABILITIES = {
  'video.discover': { implemented: true, mode: 'authorized_import_or_platform', platformPermission: 'unverified_for_platform_api' },
  'video.metadata': { implemented: true, mode: 'authorized_import_or_platform', platformPermission: 'unverified_for_platform_api' },
  'video.play': { implemented: true, mode: 'authorized_source_only', platformPermission: 'unverified_for_platform_api' },
  'video.subtitles': { implemented: true, mode: 'authorized_source_only', platformPermission: 'unverified_for_platform_api' },
  'video.frames': { implemented: true, mode: 'authorized_source_only', platformPermission: 'unverified_for_platform_api' },
  'video.audio': { implemented: true, mode: 'authorized_source_only', platformPermission: 'unverified_for_platform_api' },
  'comment.list': { implemented: true, mode: 'authorized_or_import', platformPermission: 'unverified_for_platform_api' },
  'comment.create': { implemented: true, mode: 'draft_only', platformPermission: 'restricted_or_unverified_per_open_platform_rules' },
  'comment.reply': { implemented: true, mode: 'draft_only', platformPermission: 'restricted_or_unverified_per_open_platform_rules' },
  'comment.notifications': { implemented: true, mode: 'offline_events_or_draft', platformPermission: 'unverified_for_platform_api' },
  'dm.receive': { implemented: true, mode: 'offline_events_only', platformPermission: 'unverified_for_platform_api' },
  'dm.reply': { implemented: true, mode: 'draft_only', platformPermission: 'restricted_or_unverified_per_open_platform_rules' },
  'dm.initiate': { implemented: true, mode: 'draft_only', platformPermission: 'restricted_or_unverified_per_open_platform_rules' },
};

export function describeCapabilities() {
  return BILIBILI_ACTIONS.map((action) => ({
    action,
    ...BILIBILI_CAPABILITIES[action],
    verifiedOnRealPlatform: false,
    reason: '未核实目标账号获准使用平台流/字幕/评论/私信写入接口；本地批准不能替代平台许可。',
  }));
}
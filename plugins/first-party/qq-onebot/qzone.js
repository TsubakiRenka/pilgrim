// Q4：QQ空间动作登记与草稿约束。OneBot v11 标准聊天能力不能证明空间操作可用。
export const QZONE_OPERATIONS = ['space.list', 'space.detail', 'space.publish', 'space.comment', 'space.reply', 'space.notifications'];

export const QZONE_CAPABILITY = {
  implemented: false,
  simulationOnly: true,
  platformPermission: 'unverified',
  reason: 'OneBot v11 标准仅覆盖聊天收发；空间接口需按实现端版本/文档/授权对象逐项联调，当前仅保留草稿与模拟。',
};

export function guardQzonePublish(input) {
  const { audience, implementation } = input;
  if (!implementation || implementation.qzoneVerified !== true) {
    return { allowed: false, reason: 'platform_unverified', draftOnly: true, outboundCalls: 0 };
  }
  if (audience === 'friends_only' && implementation.friendsOnlyGuaranteed !== true) {
    // 目标是“仅好友”而接口不能保证时停止，不得改公开。
    return { allowed: false, reason: 'friends_only_not_guaranteed', draftOnly: true, outboundCalls: 0 };
  }
  return { allowed: true, reason: null, draftOnly: false, outboundCalls: 0 };
}
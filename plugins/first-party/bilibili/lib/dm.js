// B5：私信隔离——已验证本人可接续，第三方按账号+对端隔离；陌生人默认不主动联系。
export function canDm({ mode, accountRef, peerId, verifiedLocalUserId, localUserId, stranger = true, blocked = false, stoppedByPeer = false, hasWritePermission = false }) {
  if (blocked) return { allowed: false, reason: 'blocked', draftOnly: true };
  if (stoppedByPeer) return { allowed: false, reason: 'peer_requested_stop', draftOnly: true };
  if (!accountRef || !peerId) return { allowed: false, reason: 'missing_target', draftOnly: true };
  if (mode === 'initiate') {
    if (stranger) return { allowed: false, reason: 'stranger_no_initiate', draftOnly: true };
    if (!hasWritePermission) return { allowed: false, reason: 'platform_permission_unverified', draftOnly: true };
    return { allowed: true, reason: null, draftOnly: false };
  }
  if (mode === 'reply') {
    if (!hasWritePermission) return { allowed: false, reason: 'platform_permission_unverified', draftOnly: true };
    return { allowed: true, reason: null, draftOnly: false };
  }
  if (mode === 'receive') {
    // 只有明确验证绑定的本人才可接续本人会话；同名/同头像不能合并。
    const bound = Boolean(verifiedLocalUserId && localUserId && verifiedLocalUserId === localUserId);
    return { allowed: true, reason: null, draftOnly: true, scope: bound ? 'owner_verified' : 'external_peer_only' };
  }
  return { allowed: false, reason: 'unknown_mode', draftOnly: true };
}

export function dmScopeKey({ platform = 'bilibili', accountRef, peerId }) {
  return `${platform}:${String(accountRef)}:peer:${String(peerId)}`;
}
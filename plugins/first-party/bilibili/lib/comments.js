// B4：评论树校验、通知去重与讨论串往返/冷却限制；缺少父评论时取消，不能改成顶层。
export function validateCommentTarget({ comment, rootId, parentId, videoRef, accountRef, expectedThreadId }) {
  if (!comment) return { ok: false, reason: 'comment_missing' };
  if (comment.deleted) return { ok: false, reason: 'comment_deleted' };
  if (String(comment.videoRef) !== String(videoRef)) return { ok: false, reason: 'video_mismatch' };
  if (accountRef && String(comment.accountRef) !== String(accountRef)) return { ok: false, reason: 'account_mismatch' };
  if (parentId) {
    if (!comment.parentId || String(comment.parentId) !== String(parentId)) return { ok: false, reason: 'parent_missing' };
    if (rootId && String(comment.rootId) !== String(rootId)) return { ok: false, reason: 'thread_mismatch' };
  }
  if (expectedThreadId && comment.threadId && String(comment.threadId) !== String(expectedThreadId)) {
    return { ok: false, reason: 'thread_changed' };
  }
  return { ok: true, reason: null, target: { videoRef, rootId: rootId ?? comment.id, parentId: parentId ?? null, authorRef: comment.authorRef, contentVersion: comment.contentVersion ?? null } };
}

export function createNotificationGate({ maxRoundTrips = 2, cooldownMs = 60000, paused = false } = {}) {
  const seen = new Set();
  const lastAtByThread = new Map();
  const roundTrips = new Map();
  return {
    evaluate(notification, now) {
      if (paused) return { consume: false, canReply: false, reason: 'paused' };
      const id = String(notification.notificationId ?? '');
      if (!id) return { consume: false, canReply: false, reason: 'missing_notification_id' };
      if (seen.has(id)) return { consume: false, canReply: false, reason: 'duplicate_notification' };
      seen.add(id);
      const thread = String(notification.rootId ?? notification.threadId ?? id);
      const last = lastAtByThread.get(thread);
      if (last !== undefined && Number(now) - last < cooldownMs) return { consume: true, canReply: false, reason: 'cooldown' };
      const trips = roundTrips.get(thread) ?? 0;
      if (trips >= maxRoundTrips) return { consume: true, canReply: false, reason: 'roundtrip_limit' };
      lastAtByThread.set(thread, Number(now));
      roundTrips.set(thread, trips + 1);
      return { consume: true, canReply: true, reason: null, thread };
    },
    setPaused(v) { paused = Boolean(v); },
  };
}
// Q3：语音消息保护与请求构造（仅句柄/元数据，不直接读主机路径、不拼模型消息段）。
export const VOICE_FOLLOWUP_WINDOW_MS = 10000;

export function canAttachVoiceFollowup(input) {
  const { platform, accountRef, groupId, actorRef, previous, current, now } = input;
  if (platform !== 'qq' || !previous || !current) return { ok: false, reason: 'missing_context' };
  if (String(previous.accountRef) !== String(accountRef)) return { ok: false, reason: 'account_changed' };
  if (String(previous.groupId ?? '') !== String(groupId ?? '')) return { ok: false, reason: 'group_changed' };
  if (String(previous.actorRef) !== String(actorRef)) return { ok: false, reason: 'speaker_changed' };
  if (!previous.wasRealAt) return { ok: false, reason: 'not_real_at' };
  if (previous.intervened) return { ok: false, reason: 'intervened' };
  if (Number(now) - Number(previous.at) > VOICE_FOLLOWUP_WINDOW_MS) return { ok: false, reason: 'expired' };
  if (current.kind !== 'audio') return { ok: false, reason: 'not_audio' };
  return { ok: true, reason: null };
}

export function buildVoiceSendPayload({ conversationType, externalConversationId, replyToExternalId, handle, idempotencyKey }) {
  if (!handle || !idempotencyKey) throw new Error('missing voice handle or idempotency key');
  if (conversationType === 'group') {
    const groupId = String(externalConversationId).replace(/^group:/, '');
    return { endpoint: '/send_group_msg', body: { group_id: groupId, message: [{ type: 'record', data: { file: handle } }] }, replyToExternalId };
  }
  const userId = String(externalConversationId).replace(/^private:/, '');
  return { endpoint: '/send_private_msg', body: { user_id: userId, message: [{ type: 'record', data: { file: handle } }] }, replyToExternalId };
}
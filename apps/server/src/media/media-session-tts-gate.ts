import type { MediaSessionTtsState } from '@pilgrim/contracts';

export interface MediaSessionTtsGateSnapshot {
  sessionState: string;
  sessionEpoch: number;
  ttsState: MediaSessionTtsState | string;
  ttsReason?: string | null;
  ttsEpoch: number;
  turnState: string;
  turnEpoch: number;
  turnBelongsToSession: boolean;
  latestTurnId: string | null;
  turnId: string;
  consentValid: boolean;
}

export interface MediaSessionTtsGateResult {
  discarded: boolean;
  reason: string | null;
}

/**
 * 会话语音（TTS）落库前的纯状态门禁。
 * 任何属于旧 session 状态、旧 epoch、旧轮次、非 completed 轮次、非最新轮次或撤权后的结果都必须丢弃。
 */
export function evaluateMediaSessionTtsGate(snapshot: MediaSessionTtsGateSnapshot): MediaSessionTtsGateResult {
  if (snapshot.ttsState === 'discarded') {
    return { discarded: true, reason: snapshot.ttsReason || 'already_discarded' };
  }
  if (snapshot.ttsState === 'failed') {
    return { discarded: true, reason: 'already_failed' };
  }
  if (snapshot.ttsState !== 'generating') {
    return { discarded: true, reason: `tts_${snapshot.ttsState}` };
  }
  if (snapshot.sessionState !== 'active') {
    return { discarded: true, reason: `session_${snapshot.sessionState}` };
  }
  if (
    snapshot.sessionEpoch !== snapshot.ttsEpoch ||
    snapshot.turnEpoch !== snapshot.ttsEpoch ||
    snapshot.sessionEpoch !== snapshot.turnEpoch
  ) {
    return { discarded: true, reason: 'epoch_changed' };
  }
  if (!snapshot.turnBelongsToSession) {
    return { discarded: true, reason: 'turn_missing' };
  }
  if (snapshot.turnState !== 'completed') {
    return { discarded: true, reason: `turn_${snapshot.turnState}` };
  }
  if (!snapshot.latestTurnId || snapshot.latestTurnId !== snapshot.turnId) {
    return { discarded: true, reason: 'newer_turn' };
  }
  if (!snapshot.consentValid) {
    return { discarded: true, reason: 'consent_revoked' };
  }
  return { discarded: false, reason: null };
}
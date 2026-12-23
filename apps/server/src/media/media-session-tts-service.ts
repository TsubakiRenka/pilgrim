import { createHash } from 'node:crypto';
import { normalizeAssistantOutput } from '@pilgrim/contracts';
import type pg from 'pg';
import { withTransaction } from '../db/pool.js';
import { AppError } from '../lib/errors.js';
import { writeAudit } from '../lib/audit.js';
import { appendEvent } from '../events/outbox.js';
import { enqueueJob } from '../jobs/queue.js';
import { newId } from '../lib/ids.js';
import { now as clockNow } from '../lib/clock.js';
import { voiceSpeak, type VoiceResult } from '../voice/voice-service.js';
import { assertSessionConsents, type SessionRow } from './media-session-service.js';
import { evaluateMediaSessionTtsGate } from './media-session-tts-gate.js';

interface TtsRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  user_id: string;
  session_id: string;
  turn_id: string;
  epoch: number;
  assistant_message_id: string | null;
  state: 'generating' | 'ready' | 'discarded' | 'failed';
  media_id: string | null;
  reason: string | null;
  created_at: Date;
  completed_at: Date | null;
  discarded_at: Date | null;
}

interface TurnRow {
  id: string;
  session_id: string;
  epoch: number;
  state: string;
  assistant_message_id: string | null;
}

export interface MediaSessionTtsResult {
  ttsId: string;
  sessionId: string;
  turnId: string;
  epoch: number;
  state: 'ready' | 'discarded';
  discarded: boolean;
  reason: string | null;
  mediaId: string | null;
  url: string | null;
  mimeType: string | null;
  durationMs: number | null;
  reused?: boolean;
}

export interface SynthesizeSessionTtsDeps {
  now?: Date;
  correlationId?: string | null;
  /** 测试可注入可控延迟的 fake TTS；默认复用 voiceSpeak（voice-output/audio.synthesize → 媒体对象）。 */
  synthesize?: (input: {
    tenantId: string;
    agentId: string;
    userId: string;
    text: string;
    messageId: string | null;
    correlationId?: string | null;
  }) => Promise<VoiceResult>;
  /** 测试钩子：在合成返回后、最终提交门禁前执行，用于模拟暂停/结束/撤销/打断。 */
  beforeCommit?: (ctx: { ttsId: string; sessionId: string; turnId: string; epoch: number }) => Promise<void>;
}

async function loadOwnedSessionForTts(
  client: pg.PoolClient,
  tenantId: string,
  agentId: string,
  userId: string,
  sessionId: string,
  lock: boolean,
): Promise<SessionRow> {
  const res = await client.query<SessionRow>(
    `SELECT * FROM media_sessions
     WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4${lock ? ' FOR UPDATE' : ''}`,
    [sessionId, tenantId, agentId, userId],
  );
  if (!res.rows[0]) throw new AppError('MEDIA_SESSION_NOT_FOUND', '媒体会话不存在');
  return res.rows[0];
}

async function tombstoneTtsMediaInTx(
  client: pg.PoolClient,
  tenantId: string,
  mediaId: string,
  ttsId: string,
  now: Date,
): Promise<void> {
  await client.query(
    `UPDATE media_objects SET deleted_at=COALESCE(deleted_at,$3)
     WHERE tenant_id=$1 AND id=$2`,
    [tenantId, mediaId, now],
  );
  await enqueueJob(client, {
    tenantId,
    jobType: 'media.cleanup',
    idempotencyKey: `media-tts-late-discard:${ttsId}`,
    payload: { mediaId, tenantId, reason: 'tts_discarded_late' },
    aggregateId: mediaId,
  });
}

async function markTtsFailed(ttsId: string, code: string, now: Date): Promise<void> {
  await withTransaction(async (client) => {
    const rowRes = await client.query<TtsRow>(
      `SELECT * FROM media_session_tts_requests WHERE id=$1 FOR UPDATE`,
      [ttsId],
    );
    const row = rowRes.rows[0];
    if (!row) return;
    if (row.state === 'generating') {
      await client.query(
        `UPDATE media_session_tts_requests
         SET state='failed', reason=$2, updated_at=$3
         WHERE id=$1 AND state='generating'`,
        [ttsId, code, now],
      );
    }
    await writeAudit(client, {
      tenantId: row.tenant_id,
      actorType: 'system',
      actorId: 'media-session-tts-gate',
      action: 'media.session_tts_failed',
      targetType: 'media_session_tts',
      targetId: row.id,
      outcome: 'failure',
      reasonCode: code,
      metadata: {
        sessionId: row.session_id,
        ttsId: row.id,
        turnId: row.turn_id,
        epoch: Number(row.epoch),
        result: 'failed',
        reason: code,
      },
    });
  });
}

/**
 * M15 返工：会话回复的按需语音（TTS）。
 * - 必须由用户显式请求（POST /media/sessions/:id/turns/:turnId/tts），不默认自动播放；
 * - 复用 voiceSpeak（voice-output 插件 / audio.synthesize 能力网关 → 媒体对象）；
 * - 结果绑定 sessionId/turnId/epoch，提交前在同一事务内复核会话、轮次、epoch 与同意状态；
 * - 已作废/迟到的结果不返回媒体、不写 assistant 消息、不进入下一轮上下文，并立即吊销媒体读取；
 * - 审计只记录 ids/turnId/epoch/result/reason，不记录正文。
 */
export async function synthesizeMediaSessionTurnSpeech(
  tenantId: string,
  agentId: string,
  userId: string,
  sessionId: string,
  turnId: string,
  input: { epoch: number },
  deps: SynthesizeSessionTtsDeps = {},
): Promise<MediaSessionTtsResult> {
  const now = deps.now ?? clockNow();
  const ttsId = newId();

  const preflight = await withTransaction(async (client) => {
    const session = await loadOwnedSessionForTts(client, tenantId, agentId, userId, sessionId, true);
    if (session.state !== 'active') {
      throw new AppError(
        ['ended', 'revoked', 'expired'].includes(session.state) ? 'MEDIA_SESSION_TERMINAL' : 'MEDIA_SESSION_INVALID_ACTION',
        `会话处于 ${session.state}，无法生成语音`,
      );
    }
    if (input.epoch !== Number(session.epoch)) {
      throw new AppError('MEDIA_SESSION_OLD_EPOCH', '语音请求 epoch 已过期');
    }
    if (new Date(session.expires_at).getTime() <= now.getTime()) {
      throw new AppError('MEDIA_SESSION_TERMINAL', '会话已超过最大时长');
    }
    try {
      await assertSessionConsents(client, session);
    } catch {
      throw new AppError('CONSENT_REQUIRED', '会话所需的媒体同意已撤销或过期');
    }
    const turnRes = await client.query<TurnRow>(
      `SELECT id, session_id, epoch, state, assistant_message_id
       FROM media_session_turns WHERE id=$1 AND session_id=$2 FOR UPDATE`,
      [turnId, sessionId],
    );
    const turn = turnRes.rows[0];
    if (!turn) throw new AppError('MEDIA_SESSION_INVALID_ACTION', '语音绑定的轮次不存在');
    if (Number(turn.epoch) !== Number(session.epoch)) {
      throw new AppError('MEDIA_SESSION_OLD_EPOCH', '语音绑定的轮次 epoch 已过期');
    }
    if (turn.state !== 'completed' || !turn.assistant_message_id) {
      throw new AppError('MEDIA_SESSION_INVALID_ACTION', '只有已完成的回复可以生成语音');
    }
    const messageRes = await client.query<{ content: string }>(
      `SELECT content FROM messages
       WHERE id=$1 AND tenant_id=$2 AND conversation_id=$3 AND role='assistant'`,
      [turn.assistant_message_id, tenantId, session.conversation_id],
    );
    const text = normalizeAssistantOutput(String(messageRes.rows[0]?.content ?? '')).content.trim();
    if (!text) throw new AppError('VALIDATION_ERROR', '该回复没有可朗读的文本');
    const textHash = createHash('sha256').update(text).digest('hex');
    // M15.2 B5：同会话同文本版本/有效权限可直接复用既有已生成音频，不重复计费合成。
    const reusableRes = await client.query<TtsRow>(
      `SELECT * FROM media_session_tts_requests
       WHERE tenant_id=$1 AND session_id=$2 AND text_hash=$3 AND state='ready' AND media_id IS NOT NULL
       ORDER BY created_at DESC LIMIT 1`,
      [tenantId, sessionId, textHash],
    );
    const reusable = reusableRes.rows[0];
    if (reusable?.media_id) {
      const reuseMediaRes = await client.query<{ id: string; mime: string; duration_ms: number | null }>(
        `SELECT id, mime, duration_ms FROM media_objects
         WHERE tenant_id=$1 AND id=$2 AND user_id=$3 AND deleted_at IS NULL`,
        [tenantId, reusable.media_id, userId],
      );
      const reuseMedia = reuseMediaRes.rows[0];
      if (reuseMedia) {
        await writeAudit(client, {
          tenantId,
          actorType: 'system',
          actorId: 'media-session-tts-gate',
          action: 'media.session_tts_reused',
          targetType: 'media_session_tts',
          targetId: reusable.id,
          outcome: 'success',
          metadata: { sessionId, ttsId: reusable.id, turnId, epoch: Number(session.epoch), result: 'ready' },
        }).catch(() => undefined);
        return {
          kind: 'ready' as const,
          result: {
            ttsId: reusable.id,
            sessionId,
            turnId,
            epoch: Number(session.epoch),
            state: 'ready' as const,
            discarded: false,
            reason: null,
            mediaId: reuseMedia.id,
            url: `/api/media/${reuseMedia.id}`,
            mimeType: reuseMedia.mime,
            durationMs: reuseMedia.duration_ms !== null && reuseMedia.duration_ms !== undefined ? Number(reuseMedia.duration_ms) : null,
            reused: true,
          },
        };
      }
    }

    const existingRes = await client.query<TtsRow>(
      `SELECT * FROM media_session_tts_requests
       WHERE session_id=$1 AND turn_id=$2 AND state IN ('generating','ready')
       ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
      [sessionId, turnId],
    );
    const existing = existingRes.rows[0];
    if (existing?.state === 'generating') {
      throw new AppError('MEDIA_SESSION_CONFLICT', '该轮回复的语音正在生成中');
    }
    if (existing?.state === 'ready' && existing.media_id) {
      const mediaRes = await client.query<{ id: string; mime: string; duration_ms: number | null }>(
        `SELECT id, mime, duration_ms FROM media_objects
         WHERE tenant_id=$1 AND id=$2 AND user_id=$3 AND deleted_at IS NULL`,
        [tenantId, existing.media_id, userId],
      );
      const media = mediaRes.rows[0];
      if (media) {
        return {
          kind: 'ready' as const,
          result: {
            ttsId: existing.id,
            sessionId,
            turnId,
            epoch: Number(existing.epoch),
            state: 'ready' as const,
            discarded: false,
            reason: null,
            mediaId: media.id,
            url: `/api/media/${media.id}`,
            mimeType: media.mime,
            durationMs: media.duration_ms !== null && media.duration_ms !== undefined ? Number(media.duration_ms) : null,
            reused: true,
          },
        };
      }
      await client.query(
        `UPDATE media_session_tts_requests
         SET state='discarded', reason='media_missing', discarded_at=$2, updated_at=$2
         WHERE id=$1`,
        [existing.id, now],
      );
      await writeAudit(client, {
        tenantId,
        actorType: 'system',
        actorId: 'media-session-tts-gate',
        action: 'media.session_tts_discarded',
        targetType: 'media_session_tts',
        targetId: existing.id,
        outcome: 'denied',
        reasonCode: 'media_missing',
        metadata: {
          sessionId,
          ttsId: existing.id,
          turnId,
          epoch: Number(existing.epoch),
          mediaId: existing.media_id,
          result: 'discarded',
          reason: 'media_missing',
        },
      });
    }

    await client.query(
      `INSERT INTO media_session_tts_requests(
         id, tenant_id, agent_id, user_id, session_id, turn_id, epoch,
         assistant_message_id, state, text_hash, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'generating',$9,$10,$10)`,
      [ttsId, tenantId, agentId, userId, sessionId, turnId, Number(session.epoch), turn.assistant_message_id, textHash, now],
    );
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      eventType: 'media.session_tts_requested',
      aggregateType: 'media_session_tts',
      aggregateId: ttsId,
      aggregateVersion: 1,
      idempotencyKey: `media-session-tts-requested:${ttsId}`,
      payload: { sessionId, ttsId, turnId, epoch: Number(session.epoch) },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'media.session_tts_requested',
      targetType: 'media_session_tts',
      targetId: ttsId,
      outcome: 'success',
      metadata: {
        sessionId,
        ttsId,
        turnId,
        epoch: Number(session.epoch),
        result: 'generating',
      },
    });
    return {
      kind: 'generate' as const,
      text,
      assistantMessageId: turn.assistant_message_id,
      epoch: Number(session.epoch),
    };
  });

  if (preflight.kind === 'ready') return preflight.result;

  let voiceResult: VoiceResult;
  try {
    const synthesize =
      deps.synthesize ??
      ((synthInput: {
        tenantId: string;
        agentId: string;
        userId: string;
        text: string;
        messageId: string | null;
        correlationId?: string | null;
      }) =>
        voiceSpeak({
          tenantId: synthInput.tenantId,
          agentId: synthInput.agentId,
          userId: synthInput.userId,
          text: synthInput.text,
          messageId: synthInput.messageId,
          format: 'wav',
          correlationId: synthInput.correlationId ?? null,
        }));
    voiceResult = await synthesize({
      tenantId,
      agentId,
      userId,
      text: preflight.text,
      messageId: preflight.assistantMessageId,
      correlationId: deps.correlationId ?? null,
    });
  } catch (err) {
    const code = (err as { code?: string } | null)?.code ?? 'TTS_SYNTH_FAILED';
    await markTtsFailed(ttsId, String(code), now);
    throw err;
  }

  if (deps.beforeCommit) {
    await deps.beforeCommit({
      ttsId,
      sessionId,
      turnId,
      epoch: preflight.epoch,
    });
  }

  const committed = await withTransaction(async (client) => {
    const session = await loadOwnedSessionForTts(client, tenantId, agentId, userId, sessionId, true);
    const ttsRes = await client.query<TtsRow>(
      `SELECT * FROM media_session_tts_requests WHERE id=$1 AND tenant_id=$2 FOR UPDATE`,
      [ttsId, tenantId],
    );
    const tts = ttsRes.rows[0];
    if (!tts) {
      throw new AppError('MEDIA_NOT_FOUND', '语音请求记录不存在');
    }
    const turnRes = await client.query<TurnRow>(
      `SELECT id, session_id, epoch, state, assistant_message_id
       FROM media_session_turns WHERE id=$1 AND session_id=$2`,
      [turnId, sessionId],
    );
    const turn = turnRes.rows[0] ?? null;
    const latestRes = await client.query<{ id: string }>(
      `SELECT id FROM media_session_turns
       WHERE session_id=$1 ORDER BY created_at DESC, id DESC LIMIT 1`,
      [sessionId],
    );
    let consentValid = true;
    try {
      await assertSessionConsents(client, session);
    } catch {
      consentValid = false;
    }
    const gate = evaluateMediaSessionTtsGate({
      sessionState: session.state,
      sessionEpoch: Number(session.epoch),
      ttsState: tts.state,
      ttsReason: tts.reason,
      ttsEpoch: Number(tts.epoch),
      turnState: turn?.state ?? 'missing',
      turnEpoch: turn ? Number(turn.epoch) : 0,
      turnBelongsToSession: !!turn && turn.session_id === sessionId,
      latestTurnId: latestRes.rows[0]?.id ?? null,
      turnId,
      consentValid,
    });
    const discardReason = gate.discarded
      ? tts.state === 'discarded' && tts.reason
        ? tts.reason
        : gate.reason ?? 'discarded'
      : null;

    if (discardReason) {
      if (tts.state === 'generating') {
        await client.query(
          `UPDATE media_session_tts_requests
           SET state='discarded', reason=$2, discarded_at=$3, updated_at=$3
           WHERE id=$1 AND state='generating'`,
          [ttsId, discardReason, now],
        );
      }
      if (voiceResult.mediaId) {
        await tombstoneTtsMediaInTx(client, tenantId, voiceResult.mediaId, ttsId, now);
      }
      await appendEvent(client, {
        tenantId,
        agentId,
        userId,
        eventType: 'media.session_tts_discarded',
        aggregateType: 'media_session_tts',
        aggregateId: ttsId,
        aggregateVersion: 1,
        idempotencyKey: `media-session-tts-late-discarded:${ttsId}`,
        payload: { sessionId, ttsId, turnId, epoch: Number(tts.epoch), reason: discardReason },
      });
      await writeAudit(client, {
        tenantId,
        actorType: 'system',
        actorId: 'media-session-tts-gate',
        action: 'media.session_tts_discarded',
        targetType: 'media_session_tts',
        targetId: ttsId,
        outcome: 'denied',
        reasonCode: discardReason,
        metadata: {
          sessionId,
          ttsId,
          turnId,
          epoch: Number(tts.epoch),
          mediaId: voiceResult.mediaId,
          result: 'discarded',
          reason: discardReason,
          late: true,
        },
      });
      return {
        ttsId,
        sessionId,
        turnId,
        epoch: Number(tts.epoch),
        state: 'discarded' as const,
        discarded: true,
        reason: discardReason,
        mediaId: null,
        url: null,
        mimeType: null,
        durationMs: null,
      };
    }

    const mediaRes = await client.query<{ id: string; mime: string; duration_ms: number | null }>(
      `SELECT id, mime, duration_ms FROM media_objects
       WHERE tenant_id=$1 AND id=$2 AND user_id=$3 AND deleted_at IS NULL`,
      [tenantId, voiceResult.mediaId, userId],
    );
    const media = mediaRes.rows[0];
    if (!media) {
      const reason = 'media_missing';
      await client.query(
        `UPDATE media_session_tts_requests
         SET state='discarded', reason=$2, discarded_at=$3, updated_at=$3
         WHERE id=$1 AND state='generating'`,
        [ttsId, reason, now],
      );
      await writeAudit(client, {
        tenantId,
        actorType: 'system',
        actorId: 'media-session-tts-gate',
        action: 'media.session_tts_discarded',
        targetType: 'media_session_tts',
        targetId: ttsId,
        outcome: 'denied',
        reasonCode: reason,
        metadata: {
          sessionId,
          ttsId,
          turnId,
          epoch: Number(tts.epoch),
          mediaId: voiceResult.mediaId,
          result: 'discarded',
          reason,
        },
      });
      return {
        ttsId,
        sessionId,
        turnId,
        epoch: Number(tts.epoch),
        state: 'discarded' as const,
        discarded: true,
        reason,
        mediaId: null,
        url: null,
        mimeType: null,
        durationMs: null,
      };
    }

    await client.query(
      `UPDATE media_session_tts_requests
       SET state='ready', media_id=$2, completed_at=$3, updated_at=$3
       WHERE id=$1 AND state='generating'`,
      [ttsId, voiceResult.mediaId, now],
    );
    await appendEvent(client, {
      tenantId,
      agentId,
      userId,
      eventType: 'media.session_tts_ready',
      aggregateType: 'media_session_tts',
      aggregateId: ttsId,
      aggregateVersion: 1,
      idempotencyKey: `media-session-tts-ready:${ttsId}`,
      payload: { sessionId, ttsId, turnId, epoch: Number(tts.epoch), mediaId: voiceResult.mediaId },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'system',
      actorId: 'media-session-tts-gate',
      action: 'media.session_tts_ready',
      targetType: 'media_session_tts',
      targetId: ttsId,
      outcome: 'success',
      metadata: {
        sessionId,
        ttsId,
        turnId,
        epoch: Number(tts.epoch),
        mediaId: voiceResult.mediaId,
        result: 'ready',
      },
    });
    return {
      ttsId,
      sessionId,
      turnId,
      epoch: Number(tts.epoch),
      state: 'ready' as const,
      discarded: false,
      reason: null,
      mediaId: media.id,
      url: `/api/media/${media.id}`,
      mimeType: media.mime,
      durationMs: media.duration_ms !== null && media.duration_ms !== undefined ? Number(media.duration_ms) : null,
    };
  });

  return committed;
}
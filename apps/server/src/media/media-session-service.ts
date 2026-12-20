import { createHash } from 'node:crypto';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type pg from 'pg';
import type { ChatMessage } from '../llm/gateway.js';
import { query, withTransaction } from '../db/pool.js';
import { AppError } from '../lib/errors.js';
import { writeAudit } from '../lib/audit.js';
import { appendEvent } from '../events/outbox.js';
import { enqueueJob } from '../jobs/queue.js';
import { newId } from '../lib/ids.js';
import { now as clockNow } from '../lib/clock.js';
import { getConfig } from '../config.js';
import { findActiveConsent, revokeConsent } from '../privacy/consent-service.js';
import { sniffMedia, estimateWavDurationMs } from './media-service.js';
import { addUserMessage } from '../domain/chat-service.js';
import { buildConversationContext } from '../context/builder.js';
import { completeChat } from '../capabilities/gateway.js';

export const MEDIA_SESSION_LIMITS = {
  maxDurationMs: 10 * 60 * 1000,
  idleDisconnectMs: 30 * 1000,
  pausedTimeoutMs: 2 * 60 * 1000,
  reconnectGraceMs: 60 * 1000,
  audioChunkMaxBytes: 5 * 1024 * 1024,
  frameChunkMaxBytes: 2 * 1024 * 1024,
  audioChunkMaxDurationMs: 5500,
  maxChunksPerSession: 200,
  maxSessionBytes: 30 * 1024 * 1024,
  frameIntervalMs: 2000,
} as const;

const TERMINAL_STATES = new Set(['ended', 'revoked', 'expired']);

export interface SessionRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  user_id: string;
  conversation_id: string;
  mode: 'audio' | 'video';
  state: 'active' | 'paused' | 'disconnected' | 'ended' | 'revoked' | 'expired';
  epoch: number;
  audio_consent_ref: string;
  visual_consent_ref: string | null;
  max_duration_ms: number;
  started_at: Date;
  last_activity_at: Date;
  paused_at: Date | null;
  disconnected_at: Date | null;
  ended_at: Date | null;
  expires_at: Date;
  end_reason: string | null;
  updated_at: Date;
}

interface ChunkRow {
  id: string;
  session_id: string;
  tenant_id: string;
  agent_id: string;
  user_id: string;
  epoch: number;
  seq: number;
  kind: 'audio' | 'frame';
  mime: string;
  size_bytes: number;
  duration_ms: number | null;
  sha256: string;
  storage_path: string;
  status: string;
  observation_id: string | null;
  error_code: string | null;
  created_at: Date;
  processed_at: Date | null;
  discarded_at: Date | null;
}

export function sessionDto(row: SessionRow) {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    mode: row.mode,
    state: row.state,
    epoch: Number(row.epoch),
    audioConsentRef: row.audio_consent_ref,
    visualConsentRef: row.visual_consent_ref,
    maxDurationMs: Number(row.max_duration_ms),
    startedAt: new Date(row.started_at).toISOString(),
    lastActivityAt: new Date(row.last_activity_at).toISOString(),
    pausedAt: row.paused_at ? new Date(row.paused_at).toISOString() : null,
    disconnectedAt: row.disconnected_at ? new Date(row.disconnected_at).toISOString() : null,
    endedAt: row.ended_at ? new Date(row.ended_at).toISOString() : null,
    expiresAt: new Date(row.expires_at).toISOString(),
    endReason: row.end_reason,
  };
}

function chunkDto(row: ChunkRow) {
  return {
    id: row.id,
    sessionId: row.session_id,
    epoch: Number(row.epoch),
    seq: Number(row.seq),
    kind: row.kind,
    mime: row.mime,
    sizeBytes: Number(row.size_bytes),
    durationMs: row.duration_ms,
    sha256: row.sha256,
    status: row.status,
    observationId: row.observation_id,
    errorCode: row.error_code,
    createdAt: new Date(row.created_at).toISOString(),
    processedAt: row.processed_at ? new Date(row.processed_at).toISOString() : null,
    discardedAt: row.discarded_at ? new Date(row.discarded_at).toISOString() : null,
  };
}

export function mediaSessionRoot(): string {
  return join(getConfig().DATA_DIR, 'media-sessions');
}

export function resolveSessionChunkPath(storagePath: string): string {
  return join(mediaSessionRoot(), storagePath);
}

const poolDb = {
  query: (sql: string, params?: unknown[]) => query(sql, params),
} as unknown as Pick<pg.PoolClient, 'query'>;

async function loadOwnedSession(
  db: Pick<pg.PoolClient, 'query'>,
  tenantId: string,
  agentId: string,
  userId: string,
  sessionId: string,
  lock = false,
): Promise<SessionRow> {
  const res = await db.query<SessionRow>(
    `SELECT * FROM media_sessions
     WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4${lock ? ' FOR UPDATE' : ''}`,
    [sessionId, tenantId, agentId, userId],
  );
  if (!res.rows[0]) throw new AppError('MEDIA_SESSION_NOT_FOUND', '媒体会话不存在');
  return res.rows[0];
}

export async function assertSessionConsents(
  db: Pick<pg.PoolClient, 'query'>,
  session: SessionRow,
): Promise<void> {
  const refs = [session.audio_consent_ref, ...(session.mode === 'video' && session.visual_consent_ref ? [session.visual_consent_ref] : [])];
  const res = await db.query<{ id: string }>(
    `SELECT id FROM consent_grants
     WHERE id = ANY($1::uuid[]) AND tenant_id=$2 AND user_id=$3
       AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())`,
    [refs, session.tenant_id, session.user_id],
  );
  const found = new Set(res.rows.map((r) => r.id));
  for (const ref of refs) {
    if (!found.has(ref)) throw new AppError('CONSENT_REQUIRED', '会话所需的媒体同意已撤销或过期');
  }
}

export async function startMediaSession(
  tenantId: string,
  agentId: string,
  userId: string,
  input: { mode: 'audio' | 'video'; conversationId: string },
  correlationId?: string | null,
  opts?: { now?: Date },
): Promise<ReturnType<typeof sessionDto>> {
  const now = opts?.now ?? clockNow();
  const conv = await query(
    `SELECT id FROM conversations
     WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND user_id=$4 AND deleted_at IS NULL`,
    [input.conversationId, tenantId, agentId, userId],
  );
  if (!conv.rows[0]) throw AppError.notFound('对话不存在');
  const audioConsent = await findActiveConsent(tenantId, userId, 'media.audio');
  if (!audioConsent) throw new AppError('CONSENT_REQUIRED', '开启语音会话前需要授予「media.audio」同意');
  let visualConsentId: string | null = null;
  if (input.mode === 'video') {
    const visual = await findActiveConsent(tenantId, userId, 'media.image');
    if (!visual) throw new AppError('CONSENT_REQUIRED', '开启视频会话前需要授予「media.image」同意');
    visualConsentId = String(visual.id);
  }
  const id = newId();
  const expiresAt = new Date(now.getTime() + MEDIA_SESSION_LIMITS.maxDurationMs);
  try {
    return await withTransaction(async (client) => {
      const res = await client.query<SessionRow>(
        `INSERT INTO media_sessions(
           id, tenant_id, agent_id, user_id, conversation_id, mode, state, epoch,
           audio_consent_ref, visual_consent_ref, max_duration_ms, started_at, last_activity_at, expires_at
         ) VALUES ($1,$2,$3,$4,$5,$6,'active',1,$7,$8,$9,$10,$10,$11)
         RETURNING *`,
        [
          id,
          tenantId,
          agentId,
          userId,
          input.conversationId,
          input.mode,
          String(audioConsent.id),
          visualConsentId,
          MEDIA_SESSION_LIMITS.maxDurationMs,
          now,
          expiresAt,
        ],
      );
      await appendEvent(client, {
        tenantId,
        agentId,
        userId,
        eventType: 'media.session_started',
        aggregateType: 'media_session',
        aggregateId: id,
        aggregateVersion: 1,
        idempotencyKey: `media-session-started:${id}`,
        payload: { sessionId: id, mode: input.mode, conversationId: input.conversationId, epoch: 1 },
      });
      await writeAudit(client, {
        tenantId,
        actorType: 'user',
        actorId: userId,
        action: 'media.session_started',
        targetType: 'media_session',
        targetId: id,
        outcome: 'success',
        correlationId: correlationId ?? null,
        metadata: { sessionId: id, mode: input.mode, conversationId: input.conversationId },
      });
      return sessionDto(res.rows[0]!);
    });
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === '23505') {
      throw new AppError('MEDIA_SESSION_CONFLICT', '已有进行中的媒体会话，请先结束或撤销当前会话');
    }
    throw err;
  }
}

interface ActiveTtsRow {
  id: string;
  turn_id: string;
  epoch: number;
  media_id: string | null;
  state: string;
}

/**
 * M15 返工：会话状态/epoch/轮次变化时作废未完成的 TTS 请求并立即吊销其媒体读取。
 * 审计只记录 ids/turnId/epoch/result/reason，不记录回复正文或合成文本。
 */
export async function invalidateSessionTtsInTx(
  client: pg.PoolClient,
  session: Pick<SessionRow, 'id' | 'tenant_id' | 'agent_id' | 'user_id' | 'epoch'>,
  reason: string,
  now: Date,
  opts?: { turnId?: string | null },
): Promise<number> {
  const params: unknown[] = [session.id];
  let sql = `SELECT id, turn_id, epoch, media_id, state
             FROM media_session_tts_requests
             WHERE session_id=$1 AND state IN ('generating','ready')`;
  if (opts?.turnId) {
    params.push(opts.turnId);
    sql += ` AND turn_id=$${params.length}`;
  }
  sql += ' FOR UPDATE';
  const active = await client.query<ActiveTtsRow>(sql, params);
  if (active.rows.length === 0) return 0;

  const ids = active.rows.map((r) => r.id);
  await client.query(
    `UPDATE media_session_tts_requests
     SET state='discarded', reason=$2, discarded_at=$3, updated_at=$3
     WHERE id = ANY($1::uuid[])`,
    [ids, reason, now],
  );
  for (const row of active.rows) {
    if (row.media_id) {
      await client.query(
        `UPDATE media_objects SET deleted_at=COALESCE(deleted_at,$3)
         WHERE tenant_id=$1 AND id=$2`,
        [session.tenant_id, row.media_id, now],
      );
      await enqueueJob(client, {
        tenantId: session.tenant_id,
        jobType: 'media.cleanup',
        idempotencyKey: `media-tts-discard:${row.id}`,
        payload: { mediaId: row.media_id, tenantId: session.tenant_id, reason: 'tts_discarded' },
        aggregateId: row.media_id,
      });
    }
    await appendEvent(client, {
      tenantId: session.tenant_id,
      agentId: session.agent_id,
      userId: session.user_id,
      eventType: 'media.session_tts_discarded',
      aggregateType: 'media_session_tts',
      aggregateId: row.id,
      aggregateVersion: 1,
      idempotencyKey: `media-session-tts-discarded:${row.id}`,
      payload: { sessionId: session.id, ttsId: row.id, turnId: row.turn_id, epoch: Number(row.epoch), reason },
    });
    await writeAudit(client, {
      tenantId: session.tenant_id,
      actorType: 'system',
      actorId: 'media-session-tts-gate',
      action: 'media.session_tts_discarded',
      targetType: 'media_session_tts',
      targetId: row.id,
      outcome: 'denied',
      reasonCode: reason,
      metadata: {
        sessionId: session.id,
        ttsId: row.id,
        turnId: row.turn_id,
        epoch: Number(row.epoch),
        mediaId: row.media_id,
        result: 'discarded',
        reason,
      },
    });
  }
  return active.rows.length;
}

export async function markSessionTerminalInTx(
  client: pg.PoolClient,
  session: SessionRow,
  nextState: 'ended' | 'revoked' | 'expired',
  endReason: string,
  now: Date,
): Promise<{ eventType: string }> {
  await client.query(
    `UPDATE media_sessions
     SET state=$2, ended_at=$3, end_reason=$4, paused_at=NULL, disconnected_at=NULL, updated_at=$3
     WHERE id=$1`,
    [session.id, nextState, now, endReason],
  );
  await client.query(
    `UPDATE media_session_chunks
     SET status='discarded', discarded_at=$2, error_code=COALESCE(error_code, $3)
     WHERE session_id=$1 AND status IN ('received','processing')`,
    [session.id, now, `SESSION_${nextState.toUpperCase()}`],
  );
  await client.query(
    `UPDATE media_session_turns
     SET state='discarded'
     WHERE session_id=$1 AND state IN ('pending','generating')`,
    [session.id],
  );
  const ttsReason =
    nextState === 'revoked' && endReason === 'consent_revoked' ? 'consent_revoked' : `session_${nextState}`;
  await invalidateSessionTtsInTx(client, session, ttsReason, now);
  const eventType =
    nextState === 'ended' ? 'media.session_ended' : nextState === 'revoked' ? 'media.session_revoked' : 'media.session_expired';
  await appendEvent(client, {
    tenantId: session.tenant_id,
    agentId: session.agent_id,
    userId: session.user_id,
    eventType,
    aggregateType: 'media_session',
    aggregateId: session.id,
    aggregateVersion: Number(session.epoch) + 1,
    idempotencyKey: `media-session-${nextState}:${session.id}`,
    payload: { sessionId: session.id, epoch: Number(session.epoch), endReason },
  });
  await writeAudit(client, {
    tenantId: session.tenant_id,
    actorType: 'user',
    actorId: session.user_id,
    action: `media.session_${nextState}`,
    targetType: 'media_session',
    targetId: session.id,
    outcome: 'success',
    metadata: { sessionId: session.id, endReason, epoch: Number(session.epoch) },
  });
  return { eventType };
}

export async function cleanupSessionArtifacts(sessionId: string): Promise<{ filesDeleted: number }> {
  const { rows } = await query<{ id: string; storage_path: string }>(
    `SELECT id, storage_path FROM media_session_chunks WHERE session_id=$1 AND storage_path <> ''`,
    [sessionId],
  );
  let filesDeleted = 0;
  for (const row of rows) {
    try {
      await unlink(resolveSessionChunkPath(row.storage_path));
      filesDeleted += 1;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        // 文件删除失败时保留路径供下次清理重试。
        continue;
      }
    }
    await query(`UPDATE media_session_chunks SET storage_path='' WHERE id=$1`, [row.id]);
  }
  return { filesDeleted };
}

export async function actionMediaSession(
  tenantId: string,
  agentId: string,
  userId: string,
  sessionId: string,
  action: 'pause' | 'resume' | 'end' | 'revoke' | 'disconnect' | 'reconnect' | 'interrupt',
  opts?: { turnId?: string | null; now?: Date; correlationId?: string | null },
) {
  const now = opts?.now ?? clockNow();
  let terminalReject: AppError | null = null;
  let shouldCleanup = false;
  let revokeRefs: string[] = [];
  let interruptCount = 0;

  const result = await withTransaction(async (client) => {
    const session = await loadOwnedSession(client, tenantId, agentId, userId, sessionId, true);
    if (action === 'interrupt') {
      if (TERMINAL_STATES.has(session.state)) {
        throw new AppError('MEDIA_SESSION_TERMINAL', '会话已结束，无法打断');
      }
      const upd = await client.query(
        `UPDATE media_session_turns
         SET state='interrupted', interrupted_at=$2
         WHERE session_id=$1 AND state IN ('pending','generating')
           ${opts?.turnId ? 'AND id=$3' : ''}`,
        opts?.turnId ? [sessionId, now, opts.turnId] : [sessionId, now],
      );
      interruptCount = upd.rowCount ?? 0;
      const ttsDiscardedCount = await invalidateSessionTtsInTx(client, session, 'interrupted', now, {
        turnId: opts?.turnId ?? null,
      });
      await client.query(`UPDATE media_sessions SET last_activity_at=$2, updated_at=$2 WHERE id=$1`, [session.id, now]);
      await writeAudit(client, {
        tenantId,
        actorType: 'user',
        actorId: userId,
        action: 'media.session_interrupted',
        targetType: 'media_session',
        targetId: session.id,
        outcome: 'success',
        metadata: { sessionId: session.id, interruptedCount: interruptCount, ttsDiscardedCount },
      });
      return {
        session: sessionDto({ ...session, last_activity_at: now }),
        interruptedCount: interruptCount,
        ttsDiscardedCount,
      };
    }
    if (TERMINAL_STATES.has(session.state)) {
      throw new AppError('MEDIA_SESSION_TERMINAL', '会话已处于终态');
    }
    if (action === 'pause') {
      if (session.state !== 'active') throw new AppError('MEDIA_SESSION_INVALID_ACTION', '只有进行中的会话可以暂停');
      const upd = await client.query<SessionRow>(
        `UPDATE media_sessions SET state='paused', paused_at=$2, last_activity_at=$2, updated_at=$2
         WHERE id=$1 RETURNING *`,
        [session.id, now],
      );
      await invalidateSessionTtsInTx(client, session, 'session_paused', now);
      await appendEvent(client, {
        tenantId,
        agentId,
        userId,
        eventType: 'media.session_paused',
        aggregateType: 'media_session',
        aggregateId: session.id,
        aggregateVersion: Number(session.epoch) + 1,
        idempotencyKey: `media-session-paused:${session.id}:${now.getTime()}`,
        payload: { sessionId: session.id, epoch: Number(session.epoch) },
      });
      await writeAudit(client, {
        tenantId,
        actorType: 'user',
        actorId: userId,
        action: 'media.session_paused',
        targetType: 'media_session',
        targetId: session.id,
        outcome: 'success',
        metadata: { sessionId: session.id, epoch: Number(session.epoch) },
      });
      return { session: sessionDto(upd.rows[0]!) };
    }
    if (action === 'resume') {
      if (session.state !== 'paused') throw new AppError('MEDIA_SESSION_INVALID_ACTION', '只有已暂停的会话可以恢复');
      if (new Date(session.expires_at).getTime() <= now.getTime()) {
        await markSessionTerminalInTx(client, session, 'expired', 'max_duration', now);
        shouldCleanup = true;
        terminalReject = new AppError('MEDIA_SESSION_TERMINAL', '会话已超过最大时长');
        return { session: null };
      }
      if (session.paused_at && new Date(session.paused_at).getTime() + MEDIA_SESSION_LIMITS.pausedTimeoutMs <= now.getTime()) {
        await markSessionTerminalInTx(client, session, 'expired', 'paused_timeout', now);
        shouldCleanup = true;
        terminalReject = new AppError('MEDIA_SESSION_TERMINAL', '暂停超时，会话已过期');
        return { session: null };
      }
      try {
        await assertSessionConsents(client, session);
      } catch (err) {
        await markSessionTerminalInTx(client, session, 'revoked', 'consent_revoked', now);
        shouldCleanup = true;
        throw err;
      }
      const upd = await client.query<SessionRow>(
        `UPDATE media_sessions
         SET state='active', epoch=epoch+1, paused_at=NULL, last_activity_at=$2, updated_at=$2
         WHERE id=$1 RETURNING *`,
        [session.id, now],
      );
      await invalidateSessionTtsInTx(client, upd.rows[0]!, 'epoch_changed', now);
      await appendEvent(client, {
        tenantId,
        agentId,
        userId,
        eventType: 'media.session_resumed',
        aggregateType: 'media_session',
        aggregateId: session.id,
        aggregateVersion: Number(upd.rows[0]!.epoch),
        idempotencyKey: `media-session-resumed:${session.id}:${upd.rows[0]!.epoch}`,
        payload: { sessionId: session.id, epoch: Number(upd.rows[0]!.epoch) },
      });
      await writeAudit(client, {
        tenantId,
        actorType: 'user',
        actorId: userId,
        action: 'media.session_resumed',
        targetType: 'media_session',
        targetId: session.id,
        outcome: 'success',
        metadata: { sessionId: session.id, epoch: Number(upd.rows[0]!.epoch) },
      });
      return { session: sessionDto(upd.rows[0]!) };
    }
    if (action === 'disconnect') {
      if (session.state !== 'active') throw new AppError('MEDIA_SESSION_INVALID_ACTION', '只有进行中的会话可以标记断线');
      const upd = await client.query<SessionRow>(
        `UPDATE media_sessions SET state='disconnected', disconnected_at=$2, last_activity_at=$2, updated_at=$2
         WHERE id=$1 RETURNING *`,
        [session.id, now],
      );
      await invalidateSessionTtsInTx(client, session, 'session_disconnected', now);
      await appendEvent(client, {
        tenantId,
        agentId,
        userId,
        eventType: 'media.session_disconnected',
        aggregateType: 'media_session',
        aggregateId: session.id,
        aggregateVersion: Number(session.epoch) + 1,
        idempotencyKey: `media-session-disconnected:${session.id}:${now.getTime()}`,
        payload: { sessionId: session.id, epoch: Number(session.epoch) },
      });
      await writeAudit(client, {
        tenantId,
        actorType: 'user',
        actorId: userId,
        action: 'media.session_disconnected',
        targetType: 'media_session',
        targetId: session.id,
        outcome: 'success',
        metadata: { sessionId: session.id, epoch: Number(session.epoch) },
      });
      return { session: sessionDto(upd.rows[0]!) };
    }
    if (action === 'reconnect') {
      if (session.state !== 'disconnected') throw new AppError('MEDIA_SESSION_INVALID_ACTION', '只有断线会话可以重连');
      if (new Date(session.expires_at).getTime() <= now.getTime()) {
        await markSessionTerminalInTx(client, session, 'expired', 'max_duration', now);
        shouldCleanup = true;
        terminalReject = new AppError('MEDIA_SESSION_TERMINAL', '会话已超过最大时长');
        return { session: null };
      }
      if (
        session.disconnected_at &&
        new Date(session.disconnected_at).getTime() + MEDIA_SESSION_LIMITS.reconnectGraceMs <= now.getTime()
      ) {
        await markSessionTerminalInTx(client, session, 'expired', 'reconnect_timeout', now);
        shouldCleanup = true;
        terminalReject = new AppError('MEDIA_SESSION_TERMINAL', '断线超过重连宽限期，会话已过期');
        return { session: null };
      }
      try {
        await assertSessionConsents(client, session);
      } catch (err) {
        await markSessionTerminalInTx(client, session, 'revoked', 'consent_revoked', now);
        shouldCleanup = true;
        throw err;
      }
      const upd = await client.query<SessionRow>(
        `UPDATE media_sessions
         SET state='active', epoch=epoch+1, disconnected_at=NULL, last_activity_at=$2, updated_at=$2
         WHERE id=$1 RETURNING *`,
        [session.id, now],
      );
      await invalidateSessionTtsInTx(client, upd.rows[0]!, 'epoch_changed', now);
      await appendEvent(client, {
        tenantId,
        agentId,
        userId,
        eventType: 'media.session_resumed',
        aggregateType: 'media_session',
        aggregateId: session.id,
        aggregateVersion: Number(upd.rows[0]!.epoch),
        idempotencyKey: `media-session-reconnected:${session.id}:${upd.rows[0]!.epoch}`,
        payload: { sessionId: session.id, epoch: Number(upd.rows[0]!.epoch), reconnected: true },
      });
      await writeAudit(client, {
        tenantId,
        actorType: 'user',
        actorId: userId,
        action: 'media.session_reconnected',
        targetType: 'media_session',
        targetId: session.id,
        outcome: 'success',
        metadata: { sessionId: session.id, epoch: Number(upd.rows[0]!.epoch) },
      });
      return { session: sessionDto(upd.rows[0]!) };
    }
    if (action === 'end') {
      await markSessionTerminalInTx(client, session, 'ended', 'user_ended', now);
      shouldCleanup = true;
      return { session: sessionDto({ ...session, state: 'ended', ended_at: now, end_reason: 'user_ended' }) };
    }
    if (action === 'revoke') {
      revokeRefs = [session.audio_consent_ref, ...(session.visual_consent_ref ? [session.visual_consent_ref] : [])];
      await markSessionTerminalInTx(client, session, 'revoked', 'user_revoked', now);
      shouldCleanup = true;
      return { session: sessionDto({ ...session, state: 'revoked', ended_at: now, end_reason: 'user_revoked' }) };
    }
    throw new AppError('MEDIA_SESSION_INVALID_ACTION', '不支持的会话操作');
  });

  if (shouldCleanup) await cleanupSessionArtifacts(sessionId);
  if (revokeRefs.length > 0) {
    for (const ref of new Set(revokeRefs)) {
      await revokeConsent(tenantId, userId, ref).catch(() => undefined);
    }
  }
  if (terminalReject) throw terminalReject;
  return result;
}

export async function getMediaSessionDetail(
  tenantId: string,
  agentId: string,
  userId: string,
  sessionId: string,
) {
  const session = await loadOwnedSession(poolDb, tenantId, agentId, userId, sessionId, false);
  const chunks = await query<ChunkRow>(
    `SELECT * FROM media_session_chunks WHERE session_id=$1 ORDER BY epoch ASC, seq ASC`,
    [sessionId],
  );
  const turns = await query(
    `SELECT id, epoch, user_message_id, assistant_message_id, state, from_seq, to_seq, created_at, completion_at, interrupted_at
     FROM media_session_turns WHERE session_id=$1 ORDER BY created_at ASC`,
    [sessionId],
  );
  const ttsRequests = await query<{
    id: string;
    turn_id: string;
    epoch: number;
    state: string;
    media_id: string | null;
    reason: string | null;
    created_at: Date;
    completed_at: Date | null;
    discarded_at: Date | null;
  }>(
    `SELECT id, turn_id, epoch, state, media_id, reason, created_at, completed_at, discarded_at
     FROM media_session_tts_requests WHERE session_id=$1 ORDER BY created_at ASC, id ASC`,
    [sessionId],
  );
  const latestEpoch = Number(session.epoch);
  const processed = chunks.rows.filter((c) => c.status === 'processed' && Number(c.epoch) === latestEpoch);
  const transcripts = processed.filter((c) => c.kind === 'audio').map((c) => ({
    chunkId: c.id,
    seq: Number(c.seq),
    observationId: c.observation_id,
  }));
  return {
    session: sessionDto(session),
    latestEpoch,
    entrySeq: processed.length ? Number(processed[processed.length - 1]!.seq) : null,
    chunks: chunks.rows.map((r) => chunkDto(r)),
    turns: turns.rows.map((r) => ({
      id: String(r.id),
      epoch: Number(r.epoch),
      userMessageId: r.user_message_id,
      assistantMessageId: r.assistant_message_id,
      state: String(r.state),
      fromSeq: r.from_seq,
      toSeq: r.to_seq,
      createdAt: new Date(r.created_at as Date).toISOString(),
      completionAt: r.completion_at ? new Date(r.completion_at as Date).toISOString() : null,
      interruptedAt: r.interrupted_at ? new Date(r.interrupted_at as Date).toISOString() : null,
    })),
    transcripts,
    ttsRequests: ttsRequests.rows.map((r) => ({
      id: r.id,
      turnId: r.turn_id,
      epoch: Number(r.epoch),
      state: r.state,
      mediaId: r.media_id,
      mediaUrl: r.state === 'ready' && r.media_id ? `/api/media/${r.media_id}` : null,
      reason: r.reason,
      createdAt: new Date(r.created_at).toISOString(),
      completedAt: r.completed_at ? new Date(r.completed_at).toISOString() : null,
      discardedAt: r.discarded_at ? new Date(r.discarded_at).toISOString() : null,
    })),
  };
}

export async function uploadMediaSessionChunk(
  tenantId: string,
  agentId: string,
  userId: string,
  sessionId: string,
  input: { epoch: number; seq: number; kind: 'audio' | 'frame'; buffer: Buffer; filename?: string },
  correlationId?: string | null,
  opts?: { now?: Date },
) {
  const now = opts?.now ?? clockNow();
  let writtenPath: string | null = null;
  let chunkId = newId();
  let duplicate = false;
  let fullPath: string | null = null;
  try {
    const result = await withTransaction(async (client) => {
      const session = await loadOwnedSession(client, tenantId, agentId, userId, sessionId, true);
      if (TERMINAL_STATES.has(session.state)) {
        throw new AppError('MEDIA_SESSION_TERMINAL', '会话已结束，不再接收分片');
      }
      if (session.state !== 'active') {
        throw new AppError('MEDIA_SESSION_INVALID_ACTION', `会话处于 ${session.state}，暂不接收分片`);
      }
      if (input.epoch !== Number(session.epoch)) {
        throw new AppError('MEDIA_SESSION_OLD_EPOCH', '分片 epoch 已过期');
      }
      await assertSessionConsents(client, session);
      if (input.kind === 'frame' && session.mode !== 'video') {
        throw new AppError('MEDIA_CAPTURE_INVALID', '语音会话不接受图像帧');
      }
      const existing = await client.query<ChunkRow>(
        `SELECT * FROM media_session_chunks WHERE session_id=$1 AND epoch=$2 AND seq=$3`,
        [sessionId, input.epoch, input.seq],
      );
      if (existing.rows[0]) {
        duplicate = true;
        return { chunk: chunkDto(existing.rows[0]), duplicate: true };
      }
      if (!Number.isInteger(input.seq) || input.seq < 0) throw new AppError('VALIDATION_ERROR', 'seq 必须是非负整数');
      const sniffed = sniffMedia(input.buffer, input.filename ?? '');
      if (!sniffed) throw new AppError('MEDIA_UNSUPPORTED', '不支持的分片格式');
      if (input.kind === 'audio') {
        if (sniffed.kind !== 'audio') throw new AppError('MEDIA_UNSUPPORTED', '音频分片魔数校验失败');
        if (!['audio/wav', 'audio/ogg', 'audio/mpeg', 'audio/mp4'].includes(sniffed.mimeType)) {
          throw new AppError('MEDIA_UNSUPPORTED', '音频分片格式不受支持');
        }
        if (input.buffer.length > MEDIA_SESSION_LIMITS.audioChunkMaxBytes) {
          throw new AppError('MEDIA_SESSION_LIMIT', '音频分片超过 5MB 限制');
        }
        const dur = sniffed.mimeType === 'audio/wav' ? estimateWavDurationMs(input.buffer) : null;
        if (dur !== null && dur > MEDIA_SESSION_LIMITS.audioChunkMaxDurationMs) {
          throw new AppError('MEDIA_SESSION_LIMIT', '音频分片超过 5 秒时长上限');
        }
      } else {
        if (sniffed.kind !== 'image') throw new AppError('MEDIA_UNSUPPORTED', '图像帧魔数校验失败');
        if (!['image/jpeg', 'image/png', 'image/webp'].includes(sniffed.mimeType)) {
          throw new AppError('MEDIA_UNSUPPORTED', '图像帧格式不受支持');
        }
        if (input.buffer.length > MEDIA_SESSION_LIMITS.frameChunkMaxBytes) {
          throw new AppError('MEDIA_SESSION_LIMIT', '图像帧超过 2MB 限制');
        }
      }
      const stats = await client.query<{ cnt: number; max_seq: number | null; total: number }>(
        `SELECT count(*)::int AS cnt, max(seq) AS max_seq, COALESCE(sum(size_bytes),0)::bigint AS total
         FROM media_session_chunks WHERE session_id=$1 AND epoch=$2`,
        [sessionId, input.epoch],
      );
      const cnt = Number(stats.rows[0]?.cnt ?? 0);
      const maxSeq = stats.rows[0]?.max_seq === null || stats.rows[0]?.max_seq === undefined ? -1 : Number(stats.rows[0].max_seq);
      const total = Number(stats.rows[0]?.total ?? 0);
      if (cnt >= MEDIA_SESSION_LIMITS.maxChunksPerSession) {
        throw new AppError('MEDIA_SESSION_LIMIT', '会话分片数量达到上限');
      }
      if (total + input.buffer.length > MEDIA_SESSION_LIMITS.maxSessionBytes) {
        throw new AppError('MEDIA_SESSION_LIMIT', '会话存储额度超限');
      }
      if (input.seq <= maxSeq) {
        throw new AppError('MEDIA_SESSION_OUT_OF_ORDER', '分片 seq 必须严格递增');
      }
      const sha256 = createHash('sha256').update(input.buffer).digest('hex');
      const storagePath = `${tenantId}/${sessionId}/${input.epoch}-${input.seq}.${sniffed.ext}`;
      fullPath = resolveSessionChunkPath(storagePath);
      await mkdir(dirname(fullPath), { recursive: true });
      await writeFile(fullPath, input.buffer, { mode: 0o600 });
      writtenPath = fullPath;
      const durationMs = input.kind === 'audio' ? estimateWavDurationMs(input.buffer) : null;
      const inserted = await client.query<ChunkRow>(
        `INSERT INTO media_session_chunks(
           id, session_id, tenant_id, agent_id, user_id, epoch, seq, kind, mime, size_bytes,
           duration_ms, sha256, storage_path, status
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'received')
         RETURNING *`,
        [
          chunkId,
          sessionId,
          tenantId,
          agentId,
          userId,
          input.epoch,
          input.seq,
          input.kind,
          sniffed.mimeType,
          input.buffer.length,
          durationMs,
          sha256,
          storagePath,
        ],
      );
      await client.query(
        `UPDATE media_sessions SET last_activity_at=$2, updated_at=$2 WHERE id=$1`,
        [sessionId, now],
      );
      await writeAudit(client, {
        tenantId,
        actorType: 'user',
        actorId: userId,
        action: 'media.session_chunk_received',
        targetType: 'media_session_chunk',
        targetId: chunkId,
        outcome: 'success',
        correlationId: correlationId ?? null,
        metadata: { sessionId, chunkId, epoch: input.epoch, seq: input.seq, kind: input.kind, sizeBytes: input.buffer.length },
      });
      await enqueueJob(client, {
        tenantId,
        jobType: 'media.session_chunk',
        idempotencyKey: `media-session-chunk:${chunkId}`,
        payload: { chunkId, tenantId },
        aggregateId: chunkId,
      });
      return { chunk: chunkDto(inserted.rows[0]!), duplicate: false };
    });
    return result;
  } catch (err) {
    if (writtenPath && !duplicate) await unlink(writtenPath).catch(() => undefined);
    throw err;
  }
}

export interface SubmitTurnDeps {
  now?: Date;
  correlationId?: string | null;
  replyGenerator?: (args: {
    tenantId: string;
    agentId: string;
    userId: string;
    messages: ChatMessage[];
    conversationId: string;
    signal?: AbortSignal;
  }) => Promise<{ text: string; model?: string | null }>;
  beforeReplyCommit?: () => Promise<void>;
}

export async function submitMediaSessionTurn(
  tenantId: string,
  agentId: string,
  userId: string,
  sessionId: string,
  deps: SubmitTurnDeps = {},
) {
  const now = deps.now ?? clockNow();
  let turnId = newId();
  let userMessageId: string | null = null;
  let epoch = 1;
  let observations: Array<{ id: string; modality: string; content: string; label: string; mediaId: string }> = [];
  let transcriptText = '';

  // 1) 锁会话并校验：有未处理/处理中分片时拒绝基于半截内容回复。
  const prepared = await withTransaction(async (client) => {
    const session = await loadOwnedSession(client, tenantId, agentId, userId, sessionId, true);
    if (TERMINAL_STATES.has(session.state)) throw new AppError('MEDIA_SESSION_TERMINAL', '会话已结束');
    if (session.state !== 'active') throw new AppError('MEDIA_SESSION_INVALID_ACTION', `会话处于 ${session.state}，无法发送本段`);
    await assertSessionConsents(client, session);
    if (new Date(session.expires_at).getTime() <= now.getTime()) {
      await markSessionTerminalInTx(client, session, 'expired', 'max_duration', now);
      throw new AppError('MEDIA_SESSION_TERMINAL', '会话已超过最大时长');
    }
    epoch = Number(session.epoch);
    const pending = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM media_session_chunks
       WHERE session_id=$1 AND epoch=$2 AND status IN ('received','processing')`,
      [sessionId, epoch],
    );
    if (Number(pending.rows[0]?.n ?? 0) > 0) {
      throw new AppError('MEDIA_SESSION_PROCESSING', '仍有分片正在处理，请稍后重试发送本段', { retryable: true });
    }
    const chunks = await client.query<ChunkRow>(
      `SELECT * FROM media_session_chunks
       WHERE session_id=$1 AND epoch=$2 AND status='processed' AND observation_id IS NOT NULL
       ORDER BY seq ASC`,
      [sessionId, epoch],
    );
    if (chunks.rows.length === 0) {
      throw new AppError('MEDIA_SESSION_INVALID_ACTION', '当前 epoch 没有已处理的音频或画面');
    }
    const obsIds = chunks.rows.map((c) => c.observation_id).filter((x): x is string => !!x);
    const obsRes = await client.query<{ id: string; modality: string; observation_type: string; content: Record<string, unknown> }>(
      `SELECT id, modality, observation_type, content FROM observations
       WHERE tenant_id=$1 AND tenant_id=$1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL`,
      [tenantId, obsIds],
    );
    const obsMap = new Map(obsRes.rows.map((r) => [r.id, r]));
    const audioTexts: string[] = [];
    observations = [];
    for (const c of chunks.rows) {
      const o = c.observation_id ? obsMap.get(c.observation_id) : null;
      if (!o) continue;
      const text = typeof o.content?.text === 'string' ? o.content.text : '';
      observations.push({
        id: o.id,
        modality: String(o.modality),
        content: JSON.stringify({ text, mediaId: sessionId, chunkId: c.id }),
        label: `[${c.kind === 'audio' ? '语音转写' : '图像理解'}|模型推断|based on session:${sessionId}]`,
        mediaId: c.id,
      });
      if (c.kind === 'audio') audioTexts.push(text);
    }
    transcriptText = audioTexts.join('\n');
    // 切换到新轮次：旧轮次尚未完成/尚未播放的 TTS 立即失效，迟到结果不得进入新轮次。
    await invalidateSessionTtsInTx(client, session, 'new_turn', now);
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO media_session_turns(
         id, session_id, tenant_id, agent_id, user_id, epoch, state, from_seq, to_seq
       ) VALUES ($1,$2,$3,$4,$5,$6,'pending',$7,$8) RETURNING id`,
      [turnId, sessionId, tenantId, agentId, userId, epoch, Number(chunks.rows[0]!.seq), Number(chunks.rows[chunks.rows.length - 1]!.seq)],
    );
    turnId = inserted.rows[0]!.id;
    await client.query(`UPDATE media_sessions SET last_activity_at=$2, updated_at=$2 WHERE id=$1`, [sessionId, now]);
    return { session, observationCount: observations.length };
  });

  const userContent = transcriptText.trim() || '（本段为图像帧，请根据标注为模型推断的画面描述回应）';
  const userMediaIds = Array.from(new Set(observations.map((o) => o.mediaId)));
  const added = await addUserMessage(
    tenantId,
    agentId,
    userId,
    prepared.session.conversation_id,
    {
      content: userContent,
      clientMessageId: `session-turn:${turnId}`,
      mediaIds: userMediaIds,
      meta: {
        sessionId,
        turnId,
        epoch,
        source: 'media_session',
        observationRefs: observations.map((o) => ({
          id: o.id,
          modality: o.modality,
          observationType: 'session',
          label: o.label,
          provenance: 'model_inference',
        })),
      },
      sourceChannel: 'web',
    },
    deps.correlationId ?? undefined,
  );
  userMessageId = String(added.message.id);
  await query(
    `UPDATE media_session_turns SET user_message_id=$2, state='generating' WHERE id=$1 AND state='pending'`,
    [turnId, userMessageId],
  );

  // 若在写消息期间已被打断/过期/撤销，直接按迟到结果丢弃。
  let context: Awaited<ReturnType<typeof buildConversationContext>> | null = null;
  try {
    context = await buildConversationContext({
      tenantId,
      agentId,
      userId,
      conversationId: prepared.session.conversation_id,
      triggerMessageId: userMessageId,
      currentObservations: observations,
      mediaFailures: [],
    });
  } catch {
    context = null;
  }
  const messages: ChatMessage[] = context?.messages ?? [
    { role: 'system', content: '你是一个谨慎的陪伴型 AI，请区分用户陈述与模型推断。' },
    { role: 'user', content: userContent },
  ];

  let replyText = '';
  let replyModel: string | null = null;
  let generateError: unknown = null;
  try {
    if (deps.replyGenerator) {
      const out = await deps.replyGenerator({
        tenantId,
        agentId,
        userId,
        messages,
        conversationId: prepared.session.conversation_id,
      });
      replyText = out.text;
      replyModel = out.model ?? null;
    } else {
      const out = await completeChat(
        tenantId,
        { agentId, userId, taskType: 'conversation', source: 'media.session', correlationId: deps.correlationId ?? null },
        { messages, taskType: 'conversation' },
      );
      replyText = out.text;
      replyModel = out.model ?? null;
    }
  } catch (err) {
    generateError = err;
  }
  if (deps.beforeReplyCommit) await deps.beforeReplyCommit();

  if (generateError) {
    await query(
      `UPDATE media_session_turns SET state='failed' WHERE id=$1 AND state='generating'`,
      [turnId],
    );
    throw generateError;
  }

  // 2) 提交前事务门禁：会话状态/epoch/同意/turn 状态任一变化，迟到回复丢弃且不写 assistant 消息。
  const commit = await withTransaction(async (client) => {
    const session = await loadOwnedSession(client, tenantId, agentId, userId, sessionId, true);
    const turnRes = await client.query<{ id: string; state: string; epoch: number }>(
      `SELECT id, state, epoch FROM media_session_turns WHERE id=$1 AND session_id=$2 FOR UPDATE`,
      [turnId, sessionId],
    );
    const turn = turnRes.rows[0];
    if (!turn) return { committed: false, reason: 'turn_missing' as const };
    let reason: string | null = null;
    if (TERMINAL_STATES.has(session.state)) reason = `session_${session.state}`;
    else if (session.state !== 'active') reason = `session_${session.state}`;
    else if (Number(session.epoch) !== Number(turn.epoch) || Number(session.epoch) !== epoch) reason = 'epoch_changed';
    else if (turn.state !== 'generating') reason = `turn_${turn.state}`;
    if (!reason) {
      try {
        await assertSessionConsents(client, session);
      } catch {
        reason = 'consent_revoked';
      }
    }
    if (reason) {
      const nextState = turn.state === 'interrupted' ? 'interrupted' : 'discarded';
      if (nextState === 'discarded') {
        await client.query(`UPDATE media_session_turns SET state='discarded' WHERE id=$1`, [turnId]);
      }
      await appendEvent(client, {
        tenantId,
        agentId,
        userId,
        eventType: 'media.session_chunk_discarded',
        aggregateType: 'media_session_turn',
        aggregateId: turnId,
        aggregateVersion: 1,
        idempotencyKey: `media-turn-discarded:${turnId}`,
        payload: { sessionId, turnId, reason },
      });
      await writeAudit(client, {
        tenantId,
        actorType: 'system',
        actorId: 'media-session-worker',
        action: 'media.session_turn_discarded',
        targetType: 'media_session_turn',
        targetId: turnId,
        outcome: 'denied',
        reasonCode: reason,
        metadata: { sessionId, turnId, reason, epoch },
      });
      return { committed: false, reason: reason as string };
    }
    await client.query(
      `UPDATE media_session_turns SET state='completed', completion_at=$2 WHERE id=$1`,
      [turnId, now],
    );
    const assistantMessageId = newId();
    await client.query(
      `INSERT INTO messages(id, tenant_id, conversation_id, role, content, meta, client_message_id)
       VALUES ($1,$2,$3,'assistant',$4,$5,NULL)`,
      [
        assistantMessageId,
        tenantId,
        prepared.session.conversation_id,
        replyText,
        JSON.stringify({ sessionId, turnId, epoch, source: 'media_session', model: replyModel, inferenceLabel: '模型回复' }),
      ],
    );
    await client.query(`UPDATE messages SET meta=COALESCE(meta,'{}'::jsonb) WHERE id=$1`, [userMessageId]);
    await client.query(
      `UPDATE media_session_turns SET assistant_message_id=$2 WHERE id=$1`,
      [turnId, assistantMessageId],
    );
    await client.query(`UPDATE conversations SET updated_at=now() WHERE id=$1`, [prepared.session.conversation_id]);
    await client.query(`UPDATE media_sessions SET last_activity_at=$2, updated_at=$2 WHERE id=$1`, [sessionId, now]);
    await writeAudit(client, {
      tenantId,
      actorType: 'system',
      actorId: 'media-session-worker',
      action: 'media.session_turn_completed',
      targetType: 'media_session_turn',
      targetId: turnId,
      outcome: 'success',
      metadata: { sessionId, turnId, epoch, observationCount: observations.length },
    });
    return { committed: true, assistantMessageId, reason: null };
  });

  if (!commit.committed) {
    return {
      turnId,
      userMessageId,
      assistantMessageId: null,
      state: 'discarded' as const,
      discarded: true,
      reason: commit.reason,
      reply: null,
      epoch,
    };
  }
  return {
    turnId,
    userMessageId,
    assistantMessageId: commit.assistantMessageId,
    state: 'completed' as const,
    discarded: false,
    reason: null,
    reply: { text: replyText, model: replyModel, ttsSuppressed: false },
    epoch,
  };
}

export interface SweepResult {
  checked: number;
  disconnected: number;
  expired: number;
  chunksDiscarded: number;
  filesDeleted: number;
}

export async function sweepMediaSessions(now: Date = clockNow(), tenantId?: string | null): Promise<SweepResult> {
  const result: SweepResult = { checked: 0, disconnected: 0, expired: 0, chunksDiscarded: 0, filesDeleted: 0 };
  const terminalSessions: string[] = [];
  await withTransaction(async (client) => {
    const params: unknown[] = [];
    let sql = `SELECT * FROM media_sessions
               WHERE state IN ('active','paused','disconnected')`;
    if (tenantId) {
      params.push(tenantId);
      sql += ` AND tenant_id=$${params.length}`;
    }
    sql += ' FOR UPDATE SKIP LOCKED';
    const sessions = await client.query<SessionRow>(sql, params);
    for (const session of sessions.rows) {
      result.checked += 1;
      const expiresMs = new Date(session.expires_at).getTime();
      if (expiresMs <= now.getTime()) {
        await markSessionTerminalInTx(client, session, 'expired', 'max_duration', now);
        result.expired += 1;
        terminalSessions.push(session.id);
        continue;
      }
      if (session.state === 'active') {
        const idle = new Date(session.last_activity_at).getTime() + MEDIA_SESSION_LIMITS.idleDisconnectMs <= now.getTime();
        if (idle) {
          await client.query(
            `UPDATE media_sessions SET state='disconnected', disconnected_at=$2, updated_at=$2 WHERE id=$1`,
            [session.id, now],
          );
          await invalidateSessionTtsInTx(client, session, 'session_disconnected', now);
          await appendEvent(client, {
            tenantId: session.tenant_id,
            agentId: session.agent_id,
            userId: session.user_id,
            eventType: 'media.session_disconnected',
            aggregateType: 'media_session',
            aggregateId: session.id,
            aggregateVersion: Number(session.epoch) + 1,
            idempotencyKey: `media-session-idle-disconnect:${session.id}:${now.getTime()}`,
            payload: { sessionId: session.id, reason: 'idle_timeout' },
          });
          result.disconnected += 1;
        }
      } else if (session.state === 'paused') {
        const pausedAt = session.paused_at ? new Date(session.paused_at).getTime() : 0;
        if (pausedAt + MEDIA_SESSION_LIMITS.pausedTimeoutMs <= now.getTime()) {
          await markSessionTerminalInTx(client, session, 'expired', 'paused_timeout', now);
          result.expired += 1;
          terminalSessions.push(session.id);
        }
      } else if (session.state === 'disconnected') {
        const discAt = session.disconnected_at ? new Date(session.disconnected_at).getTime() : 0;
        if (discAt + MEDIA_SESSION_LIMITS.reconnectGraceMs <= now.getTime()) {
          await markSessionTerminalInTx(client, session, 'expired', 'reconnect_timeout', now);
          result.expired += 1;
          terminalSessions.push(session.id);
        }
      }
    }
  });
  for (const sid of terminalSessions) {
    const rows = await query<{ n: number }>(`SELECT count(*)::int AS n FROM media_session_chunks WHERE session_id=$1 AND status='discarded'`, [sid]);
    result.chunksDiscarded += Number(rows.rows[0]?.n ?? 0);
    const cleaned = await cleanupSessionArtifacts(sid);
    result.filesDeleted += cleaned.filesDeleted;
  }
  return result;
}
import { createHash } from 'node:crypto';
import { normalizeAssistantOutput } from '@pilgrim/contracts';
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
import { addUserMessage, recordAssistantMessageInTx } from '../domain/chat-service.js';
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
  /** M15.1：明确单代次上限（整场上限仍为 200），暂停/重连后的新代次不重置整场预算。 */
  maxChunksPerEpoch: 120,
  maxSessionBytes: 30 * 1024 * 1024,
  maxEpochBytes: 18 * 1024 * 1024,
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
  turn_id?: string | null;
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
    turnId: (row as ChunkRow & { turn_id?: string | null }).turn_id ?? null,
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
        // 终态必须先提交（不能在事务内抛错导致 revoked 一并回滚），事务结束后再向调用方抛错。
        await markSessionTerminalInTx(client, session, 'revoked', 'consent_revoked', now);
        shouldCleanup = true;
        terminalReject =
          err instanceof AppError ? err : new AppError('CONSENT_REQUIRED', '媒体处理同意已撤销或失效');
        return { session: null };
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
        terminalReject =
          err instanceof AppError ? err : new AppError('CONSENT_REQUIRED', '媒体处理同意已撤销或失效');
        return { session: null };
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
  const processed = chunks.rows.filter(
    (c) => c.status === 'processed' && Number(c.epoch) === latestEpoch && !(c as ChunkRow & { turn_id?: string | null }).turn_id,
  );
  const transcripts = processed.filter((c) => c.kind === 'audio').map((c) => ({
    chunkId: c.id,
    seq: Number(c.seq),
    observationId: c.observation_id,
  }));
  return {
    session: sessionDto(session),
    latestEpoch,
    entrySeq: chunks.rows.reduce((max, c) => (Number(c.epoch) === latestEpoch ? Math.max(max, Number(c.seq)) : max), -1) >= 0
      ? chunks.rows.reduce((max, c) => (Number(c.epoch) === latestEpoch ? Math.max(max, Number(c.seq)) : max), -1)
      : null,
    availableSeq: processed.reduce((max, c) => Math.max(max, Number(c.seq)), -1) >= 0
      ? processed.reduce((max, c) => Math.max(max, Number(c.seq)), -1)
      : null,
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
      // 未清理的过期会话也不能再接收新分片：先提交 expired 终态，再在事务外拒绝。
      if (new Date(session.expires_at).getTime() <= now.getTime()) {
        await markSessionTerminalInTx(client, session, 'expired', 'max_duration', now);
        return { expired: true as const };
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
      const stats = await client.query<{ cnt: number; epoch_cnt: number; max_seq: number | null; total: number; epoch_total: number }>(
        `SELECT count(*)::int AS cnt,
                count(*) FILTER (WHERE epoch=$2)::int AS epoch_cnt,
                max(seq) FILTER (WHERE epoch=$2) AS max_seq,
                COALESCE(sum(size_bytes),0)::bigint AS total,
                COALESCE(sum(size_bytes) FILTER (WHERE epoch=$2),0)::bigint AS epoch_total
         FROM media_session_chunks WHERE session_id=$1`,
        [sessionId, input.epoch],
      );
      const cnt = Number(stats.rows[0]?.cnt ?? 0);
      const epochCnt = Number(stats.rows[0]?.epoch_cnt ?? 0);
      const maxSeq = stats.rows[0]?.max_seq === null || stats.rows[0]?.max_seq === undefined ? -1 : Number(stats.rows[0].max_seq);
      const total = Number(stats.rows[0]?.total ?? 0);
      const epochTotal = Number(stats.rows[0]?.epoch_total ?? 0);
      if (cnt >= MEDIA_SESSION_LIMITS.maxChunksPerSession) {
        throw new AppError('MEDIA_SESSION_LIMIT', '整场会话分片数量达到上限');
      }
      if (epochCnt >= MEDIA_SESSION_LIMITS.maxChunksPerEpoch) {
        throw new AppError('MEDIA_SESSION_LIMIT', '当前代次分片数量达到上限');
      }
      if (total + input.buffer.length > MEDIA_SESSION_LIMITS.maxSessionBytes) {
        throw new AppError('MEDIA_SESSION_LIMIT', '整场会话存储额度超限');
      }
      if (epochTotal + input.buffer.length > MEDIA_SESSION_LIMITS.maxEpochBytes) {
        throw new AppError('MEDIA_SESSION_LIMIT', '当前代次存储额度超限');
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
    if ('expired' in result) {
      throw new AppError('MEDIA_SESSION_TERMINAL', '会话已超过最大时长');
    }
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

async function evaluateTurnGateInTx(
  client: pg.PoolClient,
  input: {
    tenantId: string;
    agentId: string;
    userId: string;
    sessionId: string;
    turnId: string;
    expectedEpoch: number;
    now: Date;
  },
): Promise<{ ok: boolean; reason: string | null; session: SessionRow; turnState: string }> {
  const session = await loadOwnedSession(client, input.tenantId, input.agentId, input.userId, input.sessionId, true);
  const turnRes = await client.query<{ id: string; state: string; epoch: number; user_message_id: string | null }>(
    `SELECT id, state, epoch, user_message_id FROM media_session_turns WHERE id=$1 AND session_id=$2 FOR UPDATE`,
    [input.turnId, input.sessionId],
  );
  const turn = turnRes.rows[0];
  if (!turn) {
    return { ok: false, reason: 'turn_missing', session, turnState: 'missing' };
  }
  let reason: string | null = null;
  if (TERMINAL_STATES.has(session.state)) reason = `session_${session.state}`;
  else if (session.state !== 'active') reason = `session_${session.state}`;
  else if (Number(session.epoch) !== Number(turn.epoch) || Number(session.epoch) !== input.expectedEpoch) reason = 'epoch_changed';
  else if (turn.state !== 'generating') reason = `turn_${turn.state}`;
  else if (new Date(session.expires_at).getTime() <= input.now.getTime()) {
    reason = 'session_expired';
    await markSessionTerminalInTx(client, session, 'expired', 'max_duration', input.now);
  } else {
    // 最终门禁实时检查：生成期间触发消息或会话被删除时，干净丢弃本轮，避免 recordAssistantMessageInTx 抛错
    // 导致轮次长期停在 generating 阻塞后续会话。
    const convRes = await client.query<{ id: string }>(
      `SELECT id FROM conversations
       WHERE id=$1 AND tenant_id=$2 AND user_id=$3 AND agent_id=$4 AND deleted_at IS NULL`,
      [session.conversation_id, input.tenantId, input.userId, input.agentId],
    );
    if (!convRes.rows[0]) {
      reason = 'conversation_deleted';
    } else if (turn.user_message_id) {
      const msgRes = await client.query<{ id: string }>(
        `SELECT id FROM messages
         WHERE id=$1 AND tenant_id=$2 AND conversation_id=$3 AND deleted_at IS NULL`,
        [turn.user_message_id, input.tenantId, session.conversation_id],
      );
      if (!msgRes.rows[0]) reason = 'user_message_deleted';
    }
    if (!reason) {
      try {
        await assertSessionConsents(client, session);
      } catch {
        reason = 'consent_revoked';
        await markSessionTerminalInTx(client, session, 'revoked', 'consent_revoked', input.now);
      }
    }
  }
  if (reason) {
    if (turn.state === 'pending' || turn.state === 'generating') {
      await client.query(
        `UPDATE media_session_turns SET state='discarded', reason_code=COALESCE(reason_code,$2), completion_at=COALESCE(completion_at,$3) WHERE id=$1`,
        [input.turnId, reason, input.now],
      );
    }
    await appendEvent(client, {
      tenantId: input.tenantId,
      agentId: input.agentId,
      userId: input.userId,
      eventType: 'media.session_chunk_discarded',
      aggregateType: 'media_session_turn',
      aggregateId: input.turnId,
      aggregateVersion: 1,
      idempotencyKey: `media-turn-discarded:${input.turnId}`,
      payload: { sessionId: input.sessionId, turnId: input.turnId, reason },
    });
    await writeAudit(client, {
      tenantId: input.tenantId,
      actorType: 'system',
      actorId: 'media-session-worker',
      action: 'media.session_turn_discarded',
      targetType: 'media_session_turn',
      targetId: input.turnId,
      outcome: 'denied',
      reasonCode: reason,
      metadata: { sessionId: input.sessionId, turnId: input.turnId, reason, epoch: input.expectedEpoch },
    });
  }
  return { ok: !reason, reason, session, turnState: String(turn.state) };
}

function mapExistingTurnResult(args: {
  turn: {
    id: string;
    epoch: number;
    state: string;
    user_message_id: string | null;
    assistant_message_id: string | null;
    reason_code?: string | null;
  };
  reply: { text: string; model: string | null } | null;
}) {
  const state = args.turn.state;
  const processing = state === 'pending' || state === 'generating';
  const discarded = state === 'interrupted' || state === 'discarded';
  const completed = state === 'completed' && !!args.reply;
  return {
    turnId: args.turn.id,
    userMessageId: args.turn.user_message_id,
    assistantMessageId: completed ? args.turn.assistant_message_id : null,
    state: completed ? ('completed' as const) : discarded ? ('discarded' as const) : state === 'failed' ? ('failed' as const) : processing ? ('pending' as const) : ('discarded' as const),
    discarded,
    reason: discarded ? (state === 'interrupted' ? 'turn_interrupted' : 'turn_discarded') : state === 'failed' ? 'turn_failed' : null,
    reply: completed ? { text: args.reply!.text, model: args.reply!.model, ttsSuppressed: false } : null,
    epoch: Number(args.turn.epoch),
    duplicate: true,
    processing,
    empty: false,
  };
}

export async function submitMediaSessionTurn(
  tenantId: string,
  agentId: string,
  userId: string,
  sessionId: string,
  deps: SubmitTurnDeps & {
    requestId?: string | null;
    retryTurnId?: string | null;
    throughSeq?: number | null;
  } = {},
) {
  const now = deps.now ?? clockNow();
  const requestId = deps.requestId?.trim() || null;
  const retryTurnId = deps.retryTurnId ?? null;
  const requestedThroughSeq = deps.throughSeq ?? null;
  if (requestedThroughSeq !== null && (!Number.isInteger(requestedThroughSeq) || requestedThroughSeq < 0)) {
    throw AppError.validation('throughSeq 必须是非负整数');
  }
  const fingerprint = createHash('sha256')
    .update(JSON.stringify({ sessionId, retryTurnId: retryTurnId ?? null, throughSeq: requestedThroughSeq }))
    .digest('hex');

  type ObservationRef = {
    id: string;
    modality: string;
    content: string;
    label: string;
    mediaId: string;
    chunkId: string;
    seq: number;
  };

  type Prepared =
    | {
        kind: 'existing';
        turn: {
          id: string;
          epoch: number;
          state: string;
          user_message_id: string | null;
          assistant_message_id: string | null;
          reason_code: string | null;
        };
        conversationId: string;
      }
    | { kind: 'empty'; epoch: number; throughSeq: number; duplicate: boolean }
    | { kind: 'reject'; error: AppError; cleanup: boolean }
    | {
        kind: 'run';
        session: SessionRow;
        turnId: string;
        epoch: number;
        throughSeq: number;
        inputKind: 'transcript' | 'image_only';
        observations: ObservationRef[];
        transcriptText: string;
        retried: boolean;
      };

  const prepared: Prepared = await withTransaction(async (client): Promise<Prepared> => {
    const session = await loadOwnedSession(client, tenantId, agentId, userId, sessionId, true);
    const epoch = Number(session.epoch);

    // 幂等台账优先于终态/过期/同意校验：已完成请求在会话结束后重放时，
    // 必须返回既有回执（或旧代次/指纹冲突），而不是被会话终态短路成错误。
    if (requestId) {
      const ledger = await client.query<{
        request_id: string;
        request_fingerprint: string | null;
        epoch: number;
        through_seq: number | null;
        turn_id: string | null;
        result_kind: string;
      }>(
        `SELECT request_id, request_fingerprint, epoch, through_seq, turn_id, result_kind
           FROM media_session_turn_requests
          WHERE session_id=$1 AND request_id=$2 FOR UPDATE`,
        [sessionId, requestId],
      );
      const receipt = ledger.rows[0];
      if (receipt) {
        if (receipt.request_fingerprint && receipt.request_fingerprint !== fingerprint) {
          throw AppError.conflict('IDEMPOTENCY_CONFLICT', '同一 requestId 携带了不同参数');
        }
        if (Number(receipt.epoch) !== epoch) {
          // 旧代次请求不得直接返回旧轮次内容；要求调用方使用当前代次的新 requestId 重新提交。
          throw new AppError('MEDIA_SESSION_OLD_EPOCH', '该 requestId 属于旧会话代次，请使用当前代次重新提交');
        }
        if (receipt.result_kind === 'empty') {
          return {
            kind: 'empty',
            epoch: Number(receipt.epoch),
            throughSeq: Number(receipt.through_seq ?? 0),
            duplicate: true,
          };
        }
        if (receipt.turn_id) {
          const turnRow = await client.query<{
            id: string; epoch: number; state: string; user_message_id: string | null;
            assistant_message_id: string | null; reason_code: string | null;
          }>(
            `SELECT id, epoch, state, user_message_id, assistant_message_id, reason_code
               FROM media_session_turns WHERE id=$1 AND session_id=$2`,
            [receipt.turn_id, sessionId],
          );
          if (turnRow.rows[0]) {
            return {
              kind: 'existing',
              turn: {
                id: turnRow.rows[0].id,
                epoch: Number(turnRow.rows[0].epoch),
                state: turnRow.rows[0].state,
                user_message_id: turnRow.rows[0].user_message_id,
                assistant_message_id: turnRow.rows[0].assistant_message_id,
                reason_code: turnRow.rows[0].reason_code,
              },
              conversationId: session.conversation_id,
            };
          }
        }
        throw AppError.conflict('IDEMPOTENCY_CONFLICT', '幂等回执对应的轮次已不可用');
      }
    }

    if (TERMINAL_STATES.has(session.state)) throw new AppError('MEDIA_SESSION_TERMINAL', '会话已结束');
    if (session.state !== 'active') throw new AppError('MEDIA_SESSION_INVALID_ACTION', `会话处于 ${session.state}，无法发送本段`);
    if (new Date(session.expires_at).getTime() <= now.getTime()) {
      // 先提交 expired 终态，再在事务外抛错（避免事务回滚把终态一并回滚）。
      await markSessionTerminalInTx(client, session, 'expired', 'max_duration', now);
      return {
        kind: 'reject',
        error: new AppError('MEDIA_SESSION_TERMINAL', '会话已超过最大时长'),
        cleanup: true,
      };
    }
    try {
      await assertSessionConsents(client, session);
    } catch (err) {
      await markSessionTerminalInTx(client, session, 'revoked', 'consent_revoked', now);
      return {
        kind: 'reject',
        error: err instanceof AppError ? err : new AppError('CONSENT_REQUIRED', '媒体处理同意已撤销或失效'),
        cleanup: true,
      };
    }

    const persistEmptyReceipt = async (throughSeqValue: number) => {
      if (!requestId) return;
      await client.query(
        `INSERT INTO media_session_turn_requests(
           id, tenant_id, session_id, request_id, request_fingerprint, epoch, through_seq,
           retry_turn_id, turn_id, result_kind
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NULL,'empty')`,
        [newId(), tenantId, sessionId, requestId, fingerprint, epoch, throughSeqValue, retryTurnId],
      );
    };

    const readChunkObservations = async (chunks: ChunkRow[]): Promise<{ observations: ObservationRef[]; transcriptText: string }> => {
      const obsIds = chunks.map((c) => c.observation_id).filter((x): x is string => !!x);
      if (obsIds.length === 0) return { observations: [], transcriptText: '' };
      const obsRes = await client.query<{
        id: string; modality: string; observation_type: string; content: Record<string, unknown>;
      }>(
        `SELECT id, modality, observation_type, content FROM observations
          WHERE tenant_id=$1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL`,
        [tenantId, obsIds],
      );
      const obsMap = new Map(obsRes.rows.map((r) => [r.id, r]));
      const observations: ObservationRef[] = [];
      const audioTexts: string[] = [];
      for (const c of chunks) {
        const o = c.observation_id ? obsMap.get(c.observation_id) : null;
        if (!o) continue;
        const text = typeof o.content?.text === 'string' ? o.content.text : '';
        if (!text.trim()) continue;
        observations.push({
          id: o.id,
          modality: String(o.modality),
          content: text,
          label: `[${c.kind === 'audio' ? '语音转写' : '图像理解'}|模型推断|基于 media:${c.id}]`,
          mediaId: c.id,
          chunkId: c.id,
          seq: Number(c.seq),
        });
        if (c.kind === 'audio') audioTexts.push(text);
      }
      return { observations, transcriptText: audioTexts.join('\n') };
    };

    // 同一会话仅允许一个进行中的轮次（会话行已 FOR UPDATE 串行化）：
    // 必须在重试分支之前检查，避免 A 失败、B 生成中时重试 A 并发生成两条回复；
    // 重试目标自身仍在途中时直接返回原轮次。
    const inFlight = await client.query<{ id: string }>(
      `SELECT id FROM media_session_turns WHERE session_id=$1 AND state IN ('pending','generating') LIMIT 1`,
      [sessionId],
    );
    if (inFlight.rows[0]) {
      if (retryTurnId && inFlight.rows[0].id === retryTurnId) {
        const activeTurn = await client.query<{
          id: string; epoch: number; state: string; user_message_id: string | null;
          assistant_message_id: string | null; reason_code: string | null;
        }>(
          `SELECT id, epoch, state, user_message_id, assistant_message_id, reason_code
             FROM media_session_turns WHERE id=$1 AND session_id=$2`,
          [retryTurnId, sessionId],
        );
        if (activeTurn.rows[0]) {
          return {
            kind: 'existing',
            turn: {
              id: activeTurn.rows[0].id,
              epoch: Number(activeTurn.rows[0].epoch),
              state: activeTurn.rows[0].state,
              user_message_id: activeTurn.rows[0].user_message_id,
              assistant_message_id: activeTurn.rows[0].assistant_message_id,
              reason_code: activeTurn.rows[0].reason_code,
            },
            conversationId: session.conversation_id,
          };
        }
      }
      throw new AppError('MEDIA_SESSION_PROCESSING', '上一轮仍在生成中，请先等待或打断后再发送', { retryable: true });
    }

    // 显式重试原失败轮次：复核授权/代次/原片段仍有效，不重复领取或改写片段归属。
    if (retryTurnId) {
      const turnRes = await client.query<{
        id: string; epoch: number; state: string; from_seq: number | null; to_seq: number | null;
        request_id: string | null; user_message_id: string | null;
      }>(
        `SELECT id, epoch, state, from_seq, to_seq, request_id, user_message_id
           FROM media_session_turns WHERE id=$1 AND session_id=$2 FOR UPDATE`,
        [retryTurnId, sessionId],
      );
      const turn = turnRes.rows[0];
      if (!turn) throw new AppError('MEDIA_SESSION_INVALID_ACTION', '要重试的原轮次不存在');
      if (Number(turn.epoch) !== epoch) throw new AppError('MEDIA_SESSION_OLD_EPOCH', '原轮次属于旧代次，请开始新会话');
      if (turn.state === 'pending' || turn.state === 'generating') {
        return {
          kind: 'existing',
          turn: {
            id: turn.id, epoch: Number(turn.epoch), state: turn.state, user_message_id: turn.user_message_id,
            assistant_message_id: null, reason_code: null,
          },
          conversationId: session.conversation_id,
        };
      }
      if (turn.state !== 'failed') {
        throw new AppError('MEDIA_SESSION_INVALID_ACTION', '只有失败的轮次可以显式重试');
      }
      const chunksRes = await client.query<ChunkRow>(
        `SELECT * FROM media_session_chunks WHERE turn_id=$1 AND session_id=$2 ORDER BY seq ASC FOR UPDATE`,
        [turn.id, sessionId],
      );
      if (chunksRes.rows.length === 0) {
        throw new AppError('MEDIA_SESSION_INVALID_ACTION', '原轮次片段已失效或已删除，不能重试');
      }
      const built = await readChunkObservations(chunksRes.rows);
      if (built.observations.length === 0) {
        throw new AppError('MEDIA_SESSION_INVALID_ACTION', '原轮次观察已删除，不能重试');
      }
      await client.query(
        `UPDATE media_session_turns
            SET state='pending', through_seq=COALESCE(through_seq, $2),
                input_kind=$3, observation_refs=$4::jsonb
          WHERE id=$1`,
        [
          turn.id, turn.to_seq ?? null,
          built.transcriptText.trim() ? 'transcript' : 'image_only',
          JSON.stringify(built.observations.map((o) => ({
            id: o.id, modality: o.modality, mediaId: o.mediaId, chunkId: o.chunkId, seq: o.seq,
          }))),
        ],
      );
      if (requestId) {
        // 重试不覆盖原轮次的 request_id；本次重试请求作为独立台账回执映射到同一原轮次。
        await client.query(
          `INSERT INTO media_session_turn_requests(
             id, tenant_id, session_id, request_id, request_fingerprint, epoch, through_seq,
             retry_turn_id, turn_id, result_kind
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'turn')`,
          [
            newId(), tenantId, sessionId, requestId, fingerprint, epoch,
            turn.to_seq ?? requestedThroughSeq ?? 0, turn.id, turn.id,
          ],
        );
      }
      await invalidateSessionTtsInTx(client, session, 'turn_retried', now);
      await writeAudit(client, {
        tenantId,
        actorType: 'user',
        actorId: userId,
        action: 'media.session_turn_retried',
        targetType: 'media_session_turn',
        targetId: turn.id,
        outcome: 'success',
        metadata: { sessionId, turnId: turn.id, epoch, requestId },
      });
      return {
        kind: 'run',
        session,
        turnId: turn.id,
        epoch,
        throughSeq: turn.to_seq ?? requestedThroughSeq ?? 0,
        inputKind: built.transcriptText.trim() ? 'transcript' : 'image_only',
        observations: built.observations,
        transcriptText: built.transcriptText,
        retried: true,
      };
    }

    // 冻结本轮边界：显式 throughSeq 优先；否则以当前请求时已知最大 seq 为界，边界后的新片段留给下一轮。
    const maxRes = await client.query<{ max_seq: number | null }>(
      `SELECT max(seq) AS max_seq FROM media_session_chunks WHERE session_id=$1 AND epoch=$2`,
      [sessionId, epoch],
    );
    const throughSeq = requestedThroughSeq ?? (maxRes.rows[0]?.max_seq === null || maxRes.rows[0]?.max_seq === undefined
      ? -1
      : Number(maxRes.rows[0].max_seq));
    if (throughSeq < 0) {
      await persistEmptyReceipt(0);
      return { kind: 'empty', epoch, throughSeq: 0, duplicate: false };
    }

    const pending = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM media_session_chunks
        WHERE session_id=$1 AND epoch=$2 AND seq <= $3 AND status IN ('received','processing')`,
      [sessionId, epoch, throughSeq],
    );
    if (Number(pending.rows[0]?.n ?? 0) > 0) {
      throw new AppError('MEDIA_SESSION_PROCESSING', '边界内仍有分片正在处理，请稍后重试发送本段', { retryable: true });
    }
    const chunksRes = await client.query<ChunkRow>(
      `SELECT c.* FROM media_session_chunks c
        JOIN observations o ON o.id = c.observation_id AND o.tenant_id = c.tenant_id AND o.deleted_at IS NULL
        WHERE c.session_id=$1 AND c.epoch=$2 AND c.seq <= $3
          AND c.status='processed' AND c.turn_id IS NULL AND c.observation_id IS NOT NULL
        ORDER BY c.seq ASC FOR UPDATE OF c`,
      [sessionId, epoch, throughSeq],
    );
    if (chunksRes.rows.length === 0) {
      await persistEmptyReceipt(throughSeq);
      return { kind: 'empty', epoch, throughSeq, duplicate: false };
    }
    const built = await readChunkObservations(chunksRes.rows);
    if (built.observations.length === 0) {
      await persistEmptyReceipt(throughSeq);
      return { kind: 'empty', epoch, throughSeq, duplicate: false };
    }

    const turnId = newId();
    const inputKind = built.transcriptText.trim() ? 'transcript' : 'image_only';
    const selectedChunks = chunksRes.rows.filter((c) => built.observations.some((o) => o.chunkId === c.id));
    const fromSeq = Number(selectedChunks[0]!.seq);
    const toSeq = Number(selectedChunks[selectedChunks.length - 1]!.seq);
    await client.query(
      `INSERT INTO media_session_turns(
         id, session_id, tenant_id, agent_id, user_id, epoch, state, from_seq, to_seq,
         request_id, request_fingerprint, through_seq, input_kind, observation_refs
       ) VALUES ($1,$2,$3,$4,$5,$6,'pending',$7,$8,$9,$10,$11,$12,$13::jsonb)`,
      [
        turnId, sessionId, tenantId, agentId, userId, epoch, fromSeq, toSeq,
        requestId, requestId ? fingerprint : null, throughSeq, inputKind,
        JSON.stringify(built.observations.map((o) => ({
          id: o.id, modality: o.modality, mediaId: o.mediaId, chunkId: o.chunkId, seq: o.seq,
        }))),
      ],
    );
    if (requestId) {
      await client.query(
        `INSERT INTO media_session_turn_requests(
           id, tenant_id, session_id, request_id, request_fingerprint, epoch, through_seq,
           retry_turn_id, turn_id, result_kind
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'turn')`,
        [newId(), tenantId, sessionId, requestId, fingerprint, epoch, throughSeq, null, turnId],
      );
    }
    const bound = await client.query(
      `UPDATE media_session_chunks SET turn_id=$2
        WHERE id = ANY($1::uuid[]) AND turn_id IS NULL`,
      [selectedChunks.map((c) => c.id), turnId],
    );
    if ((bound.rowCount ?? 0) !== selectedChunks.length) {
      throw new AppError('MEDIA_SESSION_CONFLICT', '片段归属发生竞争，请重试发送', { retryable: true });
    }
    await invalidateSessionTtsInTx(client, session, 'new_turn', now);
    await client.query(`UPDATE media_sessions SET last_activity_at=$2, updated_at=$2 WHERE id=$1`, [sessionId, now]);
    return {
      kind: 'run',
      session,
      turnId,
      epoch,
      throughSeq,
      inputKind,
      observations: built.observations,
      transcriptText: built.transcriptText,
      retried: false,
    };
  });

  if (prepared.kind === 'reject') {
    if (prepared.cleanup) await cleanupSessionArtifacts(sessionId);
    throw prepared.error;
  }

  if (prepared.kind === 'empty') {
    return {
      turnId: null,
      userMessageId: null,
      assistantMessageId: null,
      state: 'empty' as const,
      discarded: false,
      reason: 'no_new_chunks',
      reply: null,
      epoch: prepared.epoch,
      duplicate: prepared.duplicate,
      processing: false,
      empty: true,
    };
  }

  if (prepared.kind === 'existing') {
    let reply: { text: string; model: string | null } | null = null;
    if (prepared.turn.assistant_message_id) {
      const msg = await query<{ content: string; meta: Record<string, unknown> | null }>(
        `SELECT content, meta FROM messages WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL`,
        [prepared.turn.assistant_message_id, tenantId],
      );
      if (msg.rows[0]) {
        reply = {
          text: normalizeAssistantOutput(msg.rows[0].content).content,
          model: typeof msg.rows[0].meta?.model === 'string' ? String(msg.rows[0].meta.model) : null,
        };
      }
    }
    return mapExistingTurnResult({ turn: prepared.turn, reply });
  }

  const { session, turnId, epoch, inputKind, observations, transcriptText } = prepared;
  const retried = prepared.retried;
  const isTranscript = inputKind === 'transcript';
  const userContent = isTranscript ? transcriptText.trim() : '';
  const userMediaIds = Array.from(new Set(observations.map((o) => o.mediaId)));
  const observationMeta = observations.map((o) => ({
    id: o.id,
    modality: o.modality,
    observationType: 'session',
    label: o.label,
    provenance: 'model_inference',
    chunkId: o.chunkId,
    seq: o.seq,
  }));

  const added = await addUserMessage(
    tenantId,
    agentId,
    userId,
    session.conversation_id,
    {
      content: userContent,
      clientMessageId: `session-turn:${turnId}`,
      mediaIds: userMediaIds,
      role: isTranscript ? 'user' : 'system',
      inputProvenance: isTranscript ? 'agent_inference' : 'system_context',
      skipObservation: true,
      skipMemoryExtract: !isTranscript,
      meta: {
        sessionId,
        turnId,
        epoch,
        source: 'media_session',
        ...(isTranscript ? { speaker: 'user', transcript: true, epistemicStatus: 'inferred' } : { synthetic: true, placeholder: 'image_only' }),
        observationRefs: observationMeta,
      },
      sourceChannel: 'web',
    },
    deps.correlationId ?? undefined,
  );
  const userMessageId = String(added.message.id);
  const activated = await query<{ id: string }>(
    `UPDATE media_session_turns
        SET user_message_id=$2, state='generating'
      WHERE id=$1 AND state='pending' AND epoch=$3 RETURNING id`,
    [turnId, userMessageId, epoch],
  );
  if (!activated.rows[0]) {
    return {
      turnId,
      userMessageId,
      assistantMessageId: null,
      state: 'discarded' as const,
      discarded: true,
      reason: 'turn_interrupted',
      reply: null,
      epoch,
      duplicate: false,
      processing: false,
      empty: false,
    };
  }

  // 服务端在调用模型前再次复核归属/授权/有效期/代次/轮次。
  const preModelGate = await withTransaction((client) =>
    evaluateTurnGateInTx(client, {
      tenantId, agentId, userId, sessionId, turnId, expectedEpoch: epoch, now: clockNow(),
    }),
  );
  if (!preModelGate.ok) {
    return {
      turnId,
      userMessageId,
      assistantMessageId: null,
      state: 'discarded' as const,
      discarded: true,
      reason: preModelGate.reason,
      reply: null,
      epoch,
      duplicate: false,
      processing: false,
      empty: false,
    };
  }

  // 必要上下文失败/预算溢出必须 0 模型调用：不吞错回落通用人格；用户消息保留可重试。
  let context: Awaited<ReturnType<typeof buildConversationContext>>;
  try {
    context = await buildConversationContext({
      tenantId,
      agentId,
      userId,
      conversationId: session.conversation_id,
      triggerMessageId: userMessageId,
      currentObservations: observations.map((o) => ({
        id: o.id,
        modality: o.modality,
        content: o.content,
        label: o.label,
        mediaId: o.mediaId,
      })),
      mediaFailures: [],
    });
  } catch (err) {
    await query(
      `UPDATE media_session_turns SET state='failed', reason_code=$2
        WHERE id=$1 AND state='generating'`,
      [turnId, err instanceof AppError ? err.code.toLowerCase() : 'context_failed'],
    );
    throw err;
  }
  const messages: ChatMessage[] = context.messages;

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
        conversationId: session.conversation_id,
      });
      replyText = out.text;
      replyModel = out.model ?? null;
    } else {
      const out = await completeChat(
        tenantId,
        {
          agentId,
          userId,
          taskType: 'conversation',
          usageTaskType: 'media_session_reply',
          source: 'media.session',
          correlationId: deps.correlationId ?? `media-turn:${turnId}`,
        },
        { messages, taskType: 'conversation' },
      );
      replyText = out.text;
      replyModel = out.model ?? null;
    }
  } catch (err) {
    generateError = err;
  }
  let rawReplyText = replyText;
  if (!generateError) {
    const normalizedReply = normalizeAssistantOutput(replyText);
    if (!normalizedReply.content.trim()) {
      generateError = new AppError('CAPABILITY_OUTPUT_INVALID', '模型未生成可展示内容', {
        retryable: false,
        details: { turnId, retryable: false, state: 'failed' },
      });
    } else {
      rawReplyText = replyText;
      replyText = normalizedReply.content;
    }
  }
  if (deps.beforeReplyCommit) await deps.beforeReplyCommit();

  if (generateError) {
    const emptyOutput = generateError instanceof AppError && generateError.code === 'CAPABILITY_OUTPUT_INVALID';
    const failed = await query<{ state: string }>(
      `UPDATE media_session_turns SET state='failed', reason_code=$2
        WHERE id=$1 AND state='generating' RETURNING state`,
      [turnId, emptyOutput ? 'empty_output' : 'model_failed'],
    );
    if (!failed.rows[0]) {
      const stateRow = await query<{ state: string; epoch: number; user_message_id: string | null }>(
        `SELECT state, epoch, user_message_id FROM media_session_turns WHERE id=$1`,
        [turnId],
      );
      const row = stateRow.rows[0];
      return {
        turnId,
        userMessageId: row?.user_message_id ?? userMessageId,
        assistantMessageId: null,
        state: 'discarded' as const,
        discarded: true,
        reason: row?.state === 'interrupted' ? 'turn_interrupted' : 'turn_discarded',
        reply: null,
        epoch,
        duplicate: false,
        processing: false,
        empty: false,
      };
    }
    if (generateError instanceof AppError && generateError.code === 'CAPABILITY_OUTPUT_INVALID') {
      throw generateError;
    }
    // 保留失败轮次归属回执：客户端用 details.turnId 显式 retryTurnId 重试原轮次，不重新领取片段。
    throw new AppError(
      'INTERNAL_ERROR',
      generateError instanceof Error ? generateError.message : '媒体会话回复生成失败，可重试原轮次',
      { retryable: true, details: { turnId, retryable: true, state: 'failed' } },
    );
  }

  // 提交前最终门禁：必须使用当前时间重新检查（模型生成期间会话可能已过期/撤权/删除触发消息），
  // 迟到回复不得写入。
  let assistantMessageId: string | null = null;
  const commit = await withTransaction(async (client) => {
    const commitNow = clockNow();
    const gate = await evaluateTurnGateInTx(client, {
      tenantId, agentId, userId, sessionId, turnId, expectedEpoch: epoch, now: commitNow,
    });
    if (!gate.ok) return { committed: false, reason: gate.reason ?? 'gate_failed' };
    const recorded = await recordAssistantMessageInTx(client, {
      tenantId,
      agentId,
      userId,
      conversationId: session.conversation_id,
      replyToMessageId: userMessageId,
      content: replyText,
      rawContent: rawReplyText,
      contextPackageId: context.contextPackageId,
      provider: replyModel ? 'capability-gateway' : 'media-session-simulator',
      capabilityKey: 'llm.chat',
      model: replyModel ?? 'media-session',
      usage: {
        inputTokens: Math.ceil(JSON.stringify(messages).length / 4),
        outputTokens: Math.ceil(replyText.length / 4),
        totalTokens: Math.ceil((JSON.stringify(messages).length + replyText.length) / 4),
        estimated: true,
      },
      finishReason: 'stop',
      correlationId: deps.correlationId ?? `media-turn:${turnId}`,
      selectedKnowledgeRefs: context.selectedKnowledgeRefs,
      selectedPreferenceRefs: context.selectedPreferenceRefs,
      extraMeta: {
        sessionId,
        turnId,
        epoch,
        source: 'media_session',
        inferenceLabel: '模型回复',
        observationRefs: observationMeta,
        mediaDerived: true,
        ...(Array.from(new Set(observations.map((o) => o.mediaId).filter(Boolean))).length > 0
          ? { mediaIds: Array.from(new Set(observations.map((o) => o.mediaId).filter(Boolean))) }
          : {}),
      },
      // 纯画面占位没有用户明确陈述，不触发记忆提取，避免把画面占位/模型推断写成用户事实。
      skipMemoryExtract: !isTranscript,
    });
    assistantMessageId = recorded.id;
    await client.query(
      `UPDATE media_session_turns SET state='completed', completion_at=$2, assistant_message_id=$3, reason_code=NULL
        WHERE id=$1`,
      [turnId, commitNow, recorded.id],
    );
    await client.query(`UPDATE media_sessions SET last_activity_at=$2, updated_at=$2 WHERE id=$1`, [sessionId, commitNow]);
    await writeAudit(client, {
      tenantId,
      actorType: 'system',
      actorId: 'media-session-worker',
      action: 'media.session_turn_completed',
      targetType: 'media_session_turn',
      targetId: turnId,
      outcome: 'success',
      metadata: {
        sessionId, turnId, epoch, observationCount: observations.length,
        inputKind, retried, duplicateCommit: recorded.duplicate,
      },
    });
    return { committed: true, reason: null };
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
      duplicate: false,
      processing: false,
      empty: false,
    };
  }
  return {
    turnId,
    userMessageId,
    assistantMessageId,
    state: 'completed' as const,
    discarded: false,
    reason: null,
    reply: { text: replyText, model: replyModel, ttsSuppressed: false },
    epoch,
    duplicate: false,
    processing: false,
    empty: false,
    retried,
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
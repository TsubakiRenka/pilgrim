import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import type pg from 'pg';
import type { MediaRef } from '@pilgrim/contracts';
import { query, withTransaction } from '../db/pool.js';
import { AppError } from '../lib/errors.js';
import { writeAudit } from '../lib/audit.js';
import { appendEvent } from '../events/outbox.js';
import { appendObservationCreatedEvent } from '../events/observation-events.js';
import { newId } from '../lib/ids.js';
import { now as clockNow } from '../lib/clock.js';
import {
  assertSessionConsents,
  cleanupSessionArtifacts,
  markSessionTerminalInTx,
  resolveSessionChunkPath,
} from './media-session-service.js';
import { analyzeMediaBuffer } from './multimodal-service.js';
import {
  analyzeAudioBuffer,
  fingerprintFrame,
  fingerprintFrameAsync,
  shouldSkipFrame,
  type ImageFingerprint,
} from './perception-rules.js';

interface SessionRow {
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
  last_processed_frame_fingerprint?: string | null;
  last_processed_frame_at?: Date | null;
  last_processed_audio_fingerprint?: string | null;
  last_processed_audio_at?: Date | null;
  disconnected_at: Date | null;
  ended_at: Date | null;
  end_reason: string | null;
  updated_at: Date;
  expires_at: Date;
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
}

export interface ProcessChunkDeps {
  now?: Date;
  correlationId?: string | null;
  resolveChunk?: (args: {
    chunk: ChunkRow;
    session: SessionRow;
    buffer: Buffer;
  }) => Promise<{ observationType: string; content: string; model: string | null }>;
  beforePersist?: () => Promise<void>;
  beforeResolve?: () => Promise<void>;
}

export interface ProcessChunkResult {
  chunkId: string;
  sessionId: string;
  outcome: 'processed' | 'discarded' | 'failed' | 'already_processed';
  observationId?: string | null;
  reason?: string | null;
}

async function discardChunkInTx(
  client: pg.PoolClient,
  session: SessionRow,
  chunk: ChunkRow,
  now: Date,
  reasonCode: string,
  action = 'media.session_chunk_discarded',
): Promise<void> {
  await client.query(
    `UPDATE media_session_chunks
     SET status='discarded', discarded_at=$2, error_code=$3
     WHERE id=$1 AND status IN ('received','processing')`,
    [chunk.id, now, reasonCode],
  );
  await client.query(`UPDATE media_sessions SET updated_at=$2 WHERE id=$1`, [session.id, now]).catch(() => undefined);
  await appendEvent(client, {
    tenantId: chunk.tenant_id,
    agentId: chunk.agent_id,
    userId: chunk.user_id,
    eventType: 'media.session_chunk_discarded',
    aggregateType: 'media_session_chunk',
    aggregateId: chunk.id,
    aggregateVersion: Number(chunk.epoch) + 1,
    idempotencyKey: `media-chunk-discarded:${chunk.id}:${reasonCode}`,
    payload: { sessionId: session.id, chunkId: chunk.id, reason: reasonCode },
  });
  // 审计仅记录 id、动作与大小，不含任何转写/图像正文。
  await writeAudit(client, {
    tenantId: chunk.tenant_id,
    actorType: 'system',
    actorId: 'media-session-worker',
    action,
    targetType: 'media_session_chunk',
    targetId: chunk.id,
    outcome: 'denied',
    reasonCode,
    metadata: {
      sessionId: session.id,
      chunkId: chunk.id,
      epoch: Number(chunk.epoch),
      seq: Number(chunk.seq),
      kind: chunk.kind,
      sizeBytes: Number(chunk.size_bytes),
      reason: reasonCode,
    },
  });
}

export async function processMediaSessionChunk(
  chunkId: string,
  deps: ProcessChunkDeps = {},
): Promise<ProcessChunkResult> {
  const now = deps.now ?? clockNow();
  let chunk: ChunkRow | null = null;
  let session: SessionRow | null = null;
  let stage: 'processed' | 'discarded' | 'failed' | 'already' | 'expired' = 'failed';
  let stageReason: string | null = null;
  let sessionExpiredToClean = false;

  const staged = await withTransaction(async (client) => {
    const pre = await client.query<{ session_id: string }>(
      `SELECT session_id FROM media_session_chunks WHERE id=$1`,
      [chunkId],
    );
    if (!pre.rows[0]) {
      stage = 'discarded';
      stageReason = 'chunk_missing';
      return null;
    }
    const sRes = await client.query<SessionRow>(
      `SELECT * FROM media_sessions WHERE id=$1 FOR UPDATE`,
      [pre.rows[0].session_id],
    );
    const cRes = await client.query<ChunkRow>(
      `SELECT * FROM media_session_chunks WHERE id=$1 FOR UPDATE`,
      [chunkId],
    );
    const s = sRes.rows[0]!;
    const c = cRes.rows[0]!;
    session = s;
    chunk = c;
    if (c.status === 'processed') {
      stage = 'already';
      const obsId = c.observation_id;
      return { alreadyObservationId: obsId };
    }
    if (c.status === 'discarded' || c.status === 'failed') {
      stage = 'discarded';
      stageReason = c.error_code ?? `chunk_${c.status}`;
      return null;
    }
    if (c.status === 'processing') {
      // 另一个 worker 持有中；本次直接返回丢弃结果由调用方决定是否重试。
      stage = 'discarded';
      stageReason = 'already_processing';
      return null;
    }
    const terminal = ['ended', 'revoked', 'expired'].includes(s.state);
    let reason: string | null = null;
    if (terminal) reason = `session_${s.state}`;
    else if (s.state !== 'active') reason = `session_${s.state}`;
    else if (Number(c.epoch) !== Number(s.epoch)) reason = 'old_epoch';
    else if (new Date(s.expires_at).getTime() <= now.getTime()) reason = 'session_expired';
    if (!reason) {
      try {
        await assertSessionConsents(client, s);
      } catch {
        reason = 'consent_revoked';
      }
    }
    if (reason) {
      if (reason === 'session_expired' && s.state === 'active') {
        await markSessionTerminalInTx(client, s, 'expired', 'max_duration', now);
        sessionExpiredToClean = true;
      } else if (reason === 'consent_revoked' && s.state === 'active') {
        await markSessionTerminalInTx(client, s, 'revoked', 'consent_revoked', now);
        sessionExpiredToClean = true;
      } else {
        await discardChunkInTx(client, s, c, now, reason, 'media.session_chunk_late_discarded');
      }
      // 即使已由 markSessionTerminalInTx 标记为 discarded，也补审计/事件（幂等键确保不重复）。
      if (reason === 'session_expired' || reason === 'consent_revoked') {
        await writeAudit(client, {
          tenantId: c.tenant_id,
          actorType: 'system',
          actorId: 'media-session-worker',
          action: 'media.session_chunk_late_discarded',
          targetType: 'media_session_chunk',
          targetId: c.id,
          outcome: 'denied',
          reasonCode: reason,
          metadata: {
            sessionId: s.id,
            chunkId: c.id,
            epoch: Number(c.epoch),
            seq: Number(c.seq),
            kind: c.kind,
            sizeBytes: Number(c.size_bytes),
            reason,
          },
        });
      }
      stage = 'discarded';
      stageReason = reason;
      return null;
    }
    const claimed = await client.query<ChunkRow>(
      `UPDATE media_session_chunks SET status='processing' WHERE id=$1 AND status='received' RETURNING *`,
      [c.id],
    );
    if (!claimed.rows[0]) {
      stage = 'discarded';
      stageReason = 'claim_failed';
      return null;
    }
    await client.query(`UPDATE media_sessions SET last_activity_at=$2, updated_at=$2 WHERE id=$1`, [s.id, now]);
    return { claimed: claimed.rows[0] };
  });

  if (sessionExpiredToClean && session) {
    await cleanupSessionArtifacts((session as SessionRow).id);
  }
  if (stage !== 'failed') {
    if (stage === 'already') {
      return {
        chunkId,
        sessionId: (session as SessionRow | null)?.id ?? '',
        outcome: 'already_processed',
        observationId: staged?.alreadyObservationId ?? null,
        reason: null,
      };
    }
    return {
      chunkId,
      sessionId: (session as SessionRow | null)?.id ?? '',
      outcome: 'discarded',
      observationId: null,
      reason: stageReason,
    };
  }
  const claimed = staged?.claimed as ChunkRow | undefined;
  const s = session as SessionRow | null;
  if (!claimed || !s) {
    return { chunkId, sessionId: s?.id ?? '', outcome: 'discarded', observationId: null, reason: stageReason ?? 'claim_failed' };
  }

  let buffer: Buffer;
  try {
    buffer = await readFile(resolveSessionChunkPath(claimed.storage_path));
  } catch {
    await withTransaction(async (client) => {
      await client.query(
        `UPDATE media_session_chunks SET status='failed', error_code='file_missing' WHERE id=$1 AND status='processing'`,
        [claimed.id],
      );
    });
    return { chunkId, sessionId: s.id, outcome: 'failed', observationId: null, reason: 'file_missing' };
  }

  let resolved: { observationType: string; content: string; model: string | null };
  let frameFingerprint: ImageFingerprint | null = null;
  let audioFingerprint: string | null = null;
  // M15.2 B5：模型调用前先做本地感知降频；静音与近似重复帧不送模型。
  if (claimed.kind === 'audio') {
    const activity = analyzeAudioBuffer(buffer);
    audioFingerprint = activity.reason + ':' + activity.rms + ':' + activity.peak + ':' + (activity.durationMs ?? 'unknown');
    if (activity.silent) {
      await withTransaction(async (client) => {
        await client.query(
          `UPDATE media_session_chunks SET perception_reason=$2, perception_fingerprint=$3 WHERE id=$1 AND status='processing'`,
          [claimed.id, activity.reason, audioFingerprint],
        );
        const sRes = await client.query<SessionRow>(`SELECT * FROM media_sessions WHERE id=$1 FOR UPDATE`, [s.id]);
        const cRes = await client.query<ChunkRow>(`SELECT * FROM media_session_chunks WHERE id=$1 FOR UPDATE`, [claimed.id]);
        const curS = sRes.rows[0]!;
        const curC = cRes.rows[0]!;
        if (curS.state === 'active' && curC.status === 'processing') {
          await discardChunkInTx(client, curS, curC, now, activity.reason, 'media.session_chunk_discarded');
          await client.query(
            `UPDATE media_sessions SET last_processed_audio_fingerprint=$2, last_processed_audio_at=$3 WHERE id=$1`,
            [curS.id, audioFingerprint, now],
          );
          await writeAudit(client, {
            tenantId: curC.tenant_id,
            actorType: 'system',
            actorId: 'media-session-worker',
            action: 'media.session_chunk_skipped',
            targetType: 'media_session_chunk',
            targetId: curC.id,
            outcome: 'denied',
            reasonCode: activity.reason,
            metadata: {
              sessionId: curS.id,
              chunkId: curC.id,
              epoch: Number(curC.epoch),
              seq: Number(curC.seq),
              kind: 'audio',
              rms: activity.rms,
              peak: activity.peak,
              durationMs: activity.durationMs,
              reason: activity.reason,
            },
          });
        }
      });
      return { chunkId: claimed.id, sessionId: s.id, outcome: 'discarded', observationId: null, reason: activity.reason };
    }
  } else {
    frameFingerprint = await fingerprintFrameAsync(buffer);
    let previous: ImageFingerprint | null = null;
    if (s.last_processed_frame_fingerprint) {
      try {
        previous = JSON.parse(s.last_processed_frame_fingerprint) as ImageFingerprint;
      } catch {
        previous = null;
      }
    }
    const skipDecision = shouldSkipFrame({
      previous,
      next: frameFingerprint,
      lastProcessedAt: s.last_processed_frame_at ? new Date(s.last_processed_frame_at) : null,
      now,
    });
    await query(
      `UPDATE media_session_chunks SET perception_fingerprint=$2, perception_reason=$3 WHERE id=$1 AND status='processing'`,
      [claimed.id, JSON.stringify(frameFingerprint), skipDecision.reason],
    ).catch(() => undefined);
    if (skipDecision.skip) {
      await withTransaction(async (client) => {
        const sRes = await client.query<SessionRow>(`SELECT * FROM media_sessions WHERE id=$1 FOR UPDATE`, [s.id]);
        const cRes = await client.query<ChunkRow>(`SELECT * FROM media_session_chunks WHERE id=$1 FOR UPDATE`, [claimed.id]);
        const curS = sRes.rows[0]!;
        const curC = cRes.rows[0]!;
        if (curS.state === 'active' && curC.status === 'processing') {
          await discardChunkInTx(client, curS, curC, now, skipDecision.reason, 'media.session_chunk_discarded');
          await writeAudit(client, {
            tenantId: curC.tenant_id,
            actorType: 'system',
            actorId: 'media-session-worker',
            action: 'media.session_chunk_skipped',
            targetType: 'media_session_chunk',
            targetId: curC.id,
            outcome: 'denied',
            reasonCode: skipDecision.reason,
            metadata: {
              sessionId: curS.id,
              chunkId: curC.id,
              epoch: Number(curC.epoch),
              seq: Number(curC.seq),
              kind: 'frame',
              distance: skipDecision.distance,
              reason: skipDecision.reason,
            },
          });
        }
      });
      return { chunkId: claimed.id, sessionId: s.id, outcome: 'discarded', observationId: null, reason: skipDecision.reason };
    }
  }
  try {
    if (deps.beforeResolve) await deps.beforeResolve();
    if (deps.resolveChunk) {
      resolved = await deps.resolveChunk({ chunk: claimed, session: s, buffer });
    } else {
      const modality = claimed.kind === 'audio' ? 'audio' : 'image';
      const mediaRef: MediaRef = {
        mediaId: claimed.id,
        mimeType: claimed.mime,
        sizeBytes: buffer.length,
        kind: modality,
        sha256: createHash('sha256').update(buffer).digest('hex'),
        ...(claimed.duration_ms !== null && claimed.duration_ms !== undefined ? { durationMs: Number(claimed.duration_ms) } : {}),
      };
      const out = await analyzeMediaBuffer(
        claimed.tenant_id,
        { agentId: claimed.agent_id, userId: claimed.user_id, correlationId: deps.correlationId ?? null, mediaSessionId: s.id },
        modality,
        mediaRef,
        claimed.mime,
        buffer,
      );
      resolved = { observationType: out.observationType, content: out.content, model: out.model };
    }
  } catch (err) {
    const e = err instanceof AppError ? err : null;
    const code = e?.code === 'CONSENT_REQUIRED' ? 'consent_revoked' : 'provider_error';
    await withTransaction(async (client) => {
      const chunkRes = await client.query<ChunkRow>(
        `SELECT * FROM media_session_chunks WHERE id=$1 FOR UPDATE`,
        [claimed.id],
      );
      const cur = chunkRes.rows[0];
      if (!cur || cur.status !== 'processing') return;
      if (code === 'consent_revoked') {
        await discardChunkInTx(client, s, cur, now, code, 'media.session_chunk_late_discarded');
        return;
      }
      await client.query(
        `UPDATE media_session_chunks SET status='failed', error_code=$2, discarded_at=NULL WHERE id=$1`,
        [cur.id, code],
      );
      await writeAudit(client, {
        tenantId: cur.tenant_id,
        actorType: 'system',
        actorId: 'media-session-worker',
        action: 'media.session_chunk_failed',
        targetType: 'media_session_chunk',
        targetId: cur.id,
        outcome: 'failure',
        reasonCode: code,
        metadata: {
          sessionId: s.id,
          chunkId: cur.id,
          epoch: Number(cur.epoch),
          seq: Number(cur.seq),
          kind: cur.kind,
          sizeBytes: Number(cur.size_bytes),
        },
      });
    });
    return { chunkId: claimed.id, sessionId: s.id, outcome: 'failed', observationId: null, reason: code };
  }

  if (deps.beforePersist) await deps.beforePersist();

  const persisted = await withTransaction(async (client) => {
    // 提交门禁：先锁会话，再锁分片，复检状态/epoch/同意；任一变化则丢弃迟到结果。
    const sRes = await client.query<SessionRow>(
      `SELECT * FROM media_sessions WHERE id=$1 FOR UPDATE`,
      [s.id],
    );
    const cRes = await client.query<ChunkRow>(
      `SELECT * FROM media_session_chunks WHERE id=$1 FOR UPDATE`,
      [claimed.id],
    );
    const curSession = sRes.rows[0]!;
    const curChunk = cRes.rows[0]!;
    let reason: string | null = null;
    if (['ended', 'revoked', 'expired'].includes(curSession.state)) reason = `session_${curSession.state}`;
    else if (curSession.state !== 'active') reason = `session_${curSession.state}`;
    else if (Number(curSession.epoch) !== Number(curChunk.epoch)) reason = 'old_epoch';
    else if (new Date(curSession.expires_at).getTime() <= now.getTime()) reason = 'session_expired';
    else if (curChunk.status !== 'processing') reason = `chunk_${curChunk.status}`;
    if (!reason) {
      try {
        await assertSessionConsents(client, curSession);
      } catch {
        reason = 'consent_revoked';
      }
    }
    if (reason) {
      if ((reason === 'consent_revoked' || reason === 'session_expired') && curSession.state === 'active') {
        if (reason === 'consent_revoked') await markSessionTerminalInTx(client, curSession, 'revoked', 'consent_revoked', now);
        else await markSessionTerminalInTx(client, curSession, 'expired', 'max_duration', now);
        await writeAudit(client, {
          tenantId: curChunk.tenant_id,
          actorType: 'system',
          actorId: 'media-session-worker',
          action: 'media.session_chunk_late_discarded',
          targetType: 'media_session_chunk',
          targetId: curChunk.id,
          outcome: 'denied',
          reasonCode: reason,
          metadata: {
            sessionId: curSession.id,
            chunkId: curChunk.id,
            epoch: Number(curChunk.epoch),
            seq: Number(curChunk.seq),
            kind: curChunk.kind,
            sizeBytes: Number(curChunk.size_bytes),
            reason,
          },
        });
      } else if (curChunk.status === 'processing') {
        await discardChunkInTx(client, curSession, curChunk, now, reason, 'media.session_chunk_late_discarded');
      }
      return { discarded: true, reason, observationId: null as string | null };
    }
    const observationId = newId();
    const modality = curChunk.kind === 'audio' ? 'audio' : 'image';
    await client.query(
      `INSERT INTO observations(
         id, tenant_id, agent_id, user_id, session_id, modality, observation_type, content,
         provenance_type, source_ref, confidence, observed_at, privacy_scope, retention_class,
         consent_ref, raw_object_ref, provenance_source, provenance_processing, epistemic_status,
         visibility_scope, owner_user_id
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'inference',$9,0.6,$10,'agent_local','session',$11,$12,
                 'system_generated','["inferred"]'::jsonb,'inferred','private',$4)`,
      [
        observationId,
        curChunk.tenant_id,
        curChunk.agent_id,
        curChunk.user_id,
        curSession.conversation_id,
        modality,
        resolved.observationType,
        JSON.stringify({
          text: resolved.content,
          sessionId: curSession.id,
          chunkId: curChunk.id,
          epoch: Number(curChunk.epoch),
          seq: Number(curChunk.seq),
          kind: curChunk.kind,
          model: resolved.model,
          inferred: true,
        }),
        curSession.id,
        now,
        curChunk.kind === 'audio' ? curSession.audio_consent_ref : (curSession.visual_consent_ref ?? curSession.audio_consent_ref),
        curChunk.id,
      ],
    );
    await client.query(
      `UPDATE media_session_chunks
       SET status='processed', observation_id=$2, processed_at=$3, error_code=NULL
       WHERE id=$1`,
      [curChunk.id, observationId, now],
    );
    if (curChunk.kind === 'frame' && frameFingerprint) {
      await client.query(
        `UPDATE media_sessions
         SET last_activity_at=$2, updated_at=$2,
             last_processed_frame_fingerprint=$3, last_processed_frame_at=$2
         WHERE id=$1`,
        [curSession.id, now, JSON.stringify(frameFingerprint)],
      );
    } else if (curChunk.kind === 'audio') {
      await client.query(
        `UPDATE media_sessions
         SET last_activity_at=$2, updated_at=$2,
             last_processed_audio_fingerprint=$3, last_processed_audio_at=$2
         WHERE id=$1`,
        [curSession.id, now, audioFingerprint],
      );
    } else {
      await client.query(`UPDATE media_sessions SET last_activity_at=$2, updated_at=$2 WHERE id=$1`, [curSession.id, now]);
    }
    await appendObservationCreatedEvent(client, {
      tenantId: curChunk.tenant_id,
      agentId: curChunk.agent_id,
      userId: curChunk.user_id,
      sessionId: curSession.conversation_id,
      observationId,
      source: 'media.session_chunk',
    });
    await writeAudit(client, {
      tenantId: curChunk.tenant_id,
      actorType: 'system',
      actorId: 'media-session-worker',
      action: 'media.session_chunk_processed',
      targetType: 'media_session_chunk',
      targetId: curChunk.id,
      outcome: 'success',
      metadata: {
        sessionId: curSession.id,
        chunkId: curChunk.id,
        observationId,
        epoch: Number(curChunk.epoch),
        seq: Number(curChunk.seq),
        kind: curChunk.kind,
        sizeBytes: Number(curChunk.size_bytes),
        inference: 'model_inferred',
      },
    });
    return { discarded: false, reason: null, observationId };
  });

  if (persisted.discarded) {
    if (persisted.reason === 'consent_revoked' || persisted.reason === 'session_expired') {
      await cleanupSessionArtifacts(s.id);
    }
    return { chunkId: claimed.id, sessionId: s.id, outcome: 'discarded', observationId: null, reason: persisted.reason };
  }
  return { chunkId: claimed.id, sessionId: s.id, outcome: 'processed', observationId: persisted.observationId, reason: null };
}

export async function failStaleProcessingChunks(now: Date = clockNow()): Promise<number> {
  // 防御性兜底：进程崩溃可能留下 processing 分片；超过 2 分钟视为失败，由 sweeper 清理。
  const res = await query(
    `UPDATE media_session_chunks
     SET status='failed', error_code='worker_interrupted'
     WHERE status='processing' AND processed_at IS NULL AND created_at < $1`,
    [new Date(now.getTime() - 2 * 60 * 1000)],
  );
  return res.rowCount ?? 0;
}
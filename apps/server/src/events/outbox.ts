import type pg from 'pg';
import { newId, isUuid } from '../lib/ids.js';
import { nowIso } from '../lib/time.js';
import { now as clockNow } from '../lib/clock.js';
import { eventEnvelopeSchema, type EventEnvelope } from '@companion/contracts';

export interface AppendEventArgs {
  tenantId: string;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  aggregateVersion: number;
  agentId?: string | null;
  userId?: string | null;
  sessionId?: string | null;
  correlationId?: string | null;
  causationId?: string | null;
  idempotencyKey?: string | null;
  producer?: string;
  partitionKey?: string;
  privacy?: EventEnvelope['privacy'];
  payload?: Record<string, unknown>;
  topic?: string;
}

type TxClient = pg.PoolClient;

function asUuid(v: string | null | undefined): string | null {
  return isUuid(v) ? v : null;
}

/**
 * 在业务事务内同时写 events 与 outbox（文档 8.2 / FIX-17）。
 * - 写入前用 eventEnvelopeSchema 校验事件信封；
 * - 提供 idempotencyKey 时依赖 (tenant_id, idempotency_key) 唯一索引：重复键返回既有 eventId，
 *   不产生重复事件与 outbox。
 * 必须传入已 BEGIN 的事务 client；业务聚合更新与本调用一起 COMMIT。
 */
export async function appendEvent(client: TxClient, args: AppendEventArgs): Promise<string> {
  const eventId = newId();
  const occurredAt = nowIso(clockNow());
  const recordedAt = occurredAt;
  const partitionKey =
    args.partitionKey ??
    `${args.tenantId}:${args.agentId ?? '-'}:${args.aggregateType}:${args.aggregateId}`;
  const privacy = args.privacy ?? {
    scope: 'agent_local',
    sensitivity: 'personal',
    retentionClass: 'standard',
    cloudProcessingAllowed: false,
  };
  const payload = args.payload ?? {};
  const topic = args.topic ?? args.eventType;
  const producer = args.producer ?? 'server';

  // FIX-17：事件信封校验（失败抛错，阻止写入畸形事件）。
  const envelope = {
    eventId,
    schemaVersion: 1,
    eventType: args.eventType,
    tenantId: args.tenantId,
    agentId: asUuid(args.agentId),
    userId: asUuid(args.userId),
    sessionId: asUuid(args.sessionId),
    aggregateType: args.aggregateType,
    aggregateId: args.aggregateId,
    aggregateVersion: args.aggregateVersion,
    partitionKey,
    occurredAt,
    recordedAt,
    producer,
    correlationId: asUuid(args.correlationId),
    causationId: asUuid(args.causationId),
    idempotencyKey: args.idempotencyKey ?? null,
    privacy,
    payload,
  };
  const parsed = eventEnvelopeSchema.safeParse(envelope);
  if (!parsed.success) {
    throw new Error(
      `事件信封校验失败：${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`,
    );
  }

  if (args.idempotencyKey) {
    const existing = await client.query<{ event_id: string }>(
      `SELECT event_id FROM events WHERE tenant_id=$1 AND idempotency_key=$2 LIMIT 1`,
      [args.tenantId, args.idempotencyKey],
    );
    if (existing.rows[0]) return existing.rows[0].event_id;

    // 并发场景：依赖部分唯一索引 ON CONFLICT DO NOTHING（不会中止当前事务）。
    const inserted = await client.query<{ event_id: string }>(
      `INSERT INTO events(
         event_id, schema_version, event_type, tenant_id, agent_id, user_id, session_id,
         aggregate_type, aggregate_id, aggregate_version, partition_key, occurred_at,
         recorded_at, producer, correlation_id, causation_id, idempotency_key, privacy, payload
       ) VALUES ($1,1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
       ON CONFLICT (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
       RETURNING event_id`,
      [
        eventId,
        args.eventType,
        args.tenantId,
        asUuid(args.agentId),
        asUuid(args.userId),
        asUuid(args.sessionId),
        args.aggregateType,
        args.aggregateId,
        args.aggregateVersion,
        partitionKey,
        occurredAt,
        recordedAt,
        producer,
        asUuid(args.correlationId),
        asUuid(args.causationId),
        args.idempotencyKey,
        JSON.stringify(privacy),
        JSON.stringify(payload),
      ],
    );
    if (!inserted.rows[0]) {
      const again = await client.query<{ event_id: string }>(
        `SELECT event_id FROM events WHERE tenant_id=$1 AND idempotency_key=$2 LIMIT 1`,
        [args.tenantId, args.idempotencyKey],
      );
      return again.rows[0]?.event_id ?? eventId;
    }
  } else {
    await client.query(
      `INSERT INTO events(
         event_id, schema_version, event_type, tenant_id, agent_id, user_id, session_id,
         aggregate_type, aggregate_id, aggregate_version, partition_key, occurred_at,
         recorded_at, producer, correlation_id, causation_id, idempotency_key, privacy, payload
       ) VALUES ($1,1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [
        eventId,
        args.eventType,
        args.tenantId,
        asUuid(args.agentId),
        asUuid(args.userId),
        asUuid(args.sessionId),
        args.aggregateType,
        args.aggregateId,
        args.aggregateVersion,
        partitionKey,
        occurredAt,
        recordedAt,
        producer,
        asUuid(args.correlationId),
        asUuid(args.causationId),
        null,
        JSON.stringify(privacy),
        JSON.stringify(payload),
      ],
    );
  }

  await client.query(
    `INSERT INTO outbox(
       id, tenant_id, event_id, topic, partition_key, payload, status
     ) VALUES ($1,$2,$3,$4,$5,$6,'pending')
     ON CONFLICT (tenant_id, event_id, topic) DO NOTHING`,
    [newId(), args.tenantId, eventId, topic, partitionKey, JSON.stringify(payload)],
  );

  return eventId;
}
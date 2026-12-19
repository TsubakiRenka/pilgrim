import type pg from 'pg';
import { appendEvent } from './outbox.js';

/**
 * 在写入 observation 的同一事务内发出 observation.created。
 * 事件只携带定位信息，不携带正文/可见域；消费者始终回读 observations 权威行决定 scope。
 * 固定 idempotencyKey 保证同一 observation 即使被重复触发也只产生一条事件。
 */
export async function appendObservationCreatedEvent(
  client: pg.PoolClient,
  input: {
    tenantId: string;
    agentId?: string | null;
    userId?: string | null;
    sessionId?: string | null;
    correlationId?: string | null;
    observationId: string;
    source?: string;
  },
): Promise<string> {
  return appendEvent(client, {
    tenantId: input.tenantId,
    agentId: input.agentId ?? null,
    userId: input.userId ?? null,
    sessionId: input.sessionId ?? null,
    correlationId: input.correlationId ?? null,
    eventType: 'observation.created',
    aggregateType: 'observation',
    aggregateId: input.observationId,
    aggregateVersion: 1,
    idempotencyKey: `observation-created:${input.observationId}`,
    payload: {
      observationId: input.observationId,
      ...(input.source ? { source: input.source } : {}),
    },
  });
}
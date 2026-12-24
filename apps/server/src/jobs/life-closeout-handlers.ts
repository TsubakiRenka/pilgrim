import { registerJobHandler, registerEventConsumer, NonRetryableError, type EventRow } from './worker.js';
import { isUuid } from '../lib/ids.js';
import {
  LIFE_DAILY_PIPELINE_JOB,
  LIFE_GROWTH_DERIVE_JOB,
  LIFE_SHARED_DERIVE_JOB,
  runLifeDailyPipeline,
  runLifeGrowthDerive,
  runLifeSharedDerive,
  enqueueLifeEventFollowups,
} from '../domain/life-data-pipeline.js';

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

registerJobHandler(LIFE_DAILY_PIPELINE_JOB, async (job) => {
  const p = job.payload as Record<string, unknown>;
  const agentId = str(p.agentId), userId = str(p.userId), dateKey = str(p.dateKey), timeZone = str(p.timeZone);
  if (!isUuid(agentId) || !isUuid(userId) || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
    throw new NonRetryableError('life.daily.pipeline 参数不合法');
  }
  await runLifeDailyPipeline(job.tenant_id, {
    agentId, userId, dateKey,
    timeZone: timeZone || undefined,
    trigger: str(p.trigger) || 'schedule',
    correlationId: str(p.correlationId) || job.correlation_id || null,
  });
});

registerJobHandler(LIFE_GROWTH_DERIVE_JOB, async (job) => {
  const p = job.payload as Record<string, unknown>;
  const agentId = str(p.agentId), userId = str(p.userId);
  if (!isUuid(agentId) || !isUuid(userId)) throw new NonRetryableError('life.growth.derive 参数不合法');
  await runLifeGrowthDerive(job.tenant_id, {
    agentId, userId,
    sinceDays: typeof p.sinceDays === 'number' ? p.sinceDays : 14,
    timeZone: str(p.timeZone) || undefined,
    correlationId: str(p.correlationId) || job.correlation_id || null,
  });
});

registerJobHandler(LIFE_SHARED_DERIVE_JOB, async (job) => {
  const p = job.payload as Record<string, unknown>;
  const agentId = str(p.agentId), userId = str(p.userId);
  if (!isUuid(agentId) || !isUuid(userId)) throw new NonRetryableError('life.shared.derive 参数不合法');
  await runLifeSharedDerive(job.tenant_id, {
    agentId, userId,
    sinceDays: typeof p.sinceDays === 'number' ? p.sinceDays : 14,
    timeZone: str(p.timeZone) || undefined,
    correlationId: str(p.correlationId) || job.correlation_id || null,
  });
});

registerEventConsumer(
  'life-data-closure',
  ['chat.assistant_message', 'goal.completed', 'knowledge.supported', 'knowledge.validated'],
  async (client, event: EventRow) => {
    await enqueueLifeEventFollowups(client, event);
  },
);

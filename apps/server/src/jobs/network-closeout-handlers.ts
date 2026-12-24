import { registerJobHandler, NonRetryableError } from './worker.js';
import { isUuid } from '../lib/ids.js';
import { refreshSubscription } from '../connections/network-proxy-service.js';
import { runMihomoFailover } from '../connections/network-proxy-service.js';

registerJobHandler('network.subscription.refresh', async (job) => {
  const p = job.payload as Record<string, unknown>;
  const subscriptionId = typeof p.subscriptionId === 'string' ? p.subscriptionId : '';
  if (!isUuid(subscriptionId)) throw new NonRetryableError('network.subscription.refresh 缺少有效 subscriptionId');
  await refreshSubscription(
    job.tenant_id,
    { userId: null, actorType: 'system', correlationId: job.correlation_id ?? null },
    subscriptionId,
  );
});

registerJobHandler('mihomo.failover', async (job) => {
  await runMihomoFailover(job.tenant_id, {
    actorUserId: null,
    actorType: 'system',
    correlationId: job.correlation_id ?? null,
  });
});

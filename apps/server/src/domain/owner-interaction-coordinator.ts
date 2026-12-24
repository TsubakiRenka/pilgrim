/**
 * 主人实时交互协调：进入对话时暂停正在进行的自主活动并请求中止运行中的后台认知任务，
 * 对话结束后根据收集到的真实进度与用户话语决定恢复/保持暂停/取消。
 * 只影响自主活动与后台任务，不触碰权限、历史数据、通知投递或主人回复任务。
 */
import { query } from '../db/pool.js';
import { isForegroundJobType } from '../jobs/job-priority.js';
import {
  pauseActiveGrowthActivitiesForOwnerInteraction,
  resumeGrowthActivitiesAfterOwnerTurn,
} from './growth-day-service.js';

export interface OwnerInteractionStart {
  pausedActivityIds: string[];
  interruptedJobIds: string[];
}

export async function coordinateOwnerInteractionStart(input: {
  tenantId: string;
  agentId: string;
  userId: string;
  conversationId: string;
}): Promise<OwnerInteractionStart> {
  const paused = await pauseActiveGrowthActivitiesForOwnerInteraction({
    tenantId: input.tenantId,
    agentId: input.agentId,
    userId: input.userId,
    conversationId: input.conversationId,
    reason: 'owner_interaction',
  }).catch(() => ({ pausedIds: [] as string[], preserved: [] }));

  // 请求中止运行中的非前台任务：worker 心跳/模型信号会在检查点中止并拒绝迟到结果。
  const running = await query<{ id: string; job_type: string }>(
    `SELECT id, job_type FROM jobs
      WHERE tenant_id=$1 AND status='running' AND cancel_requested_at IS NULL`,
    [input.tenantId],
  ).catch(() => ({ rows: [] as Array<{ id: string; job_type: string }> }));
  const backgroundIds = running.rows.filter((r) => !isForegroundJobType(r.job_type)).map((r) => r.id);
  if (backgroundIds.length > 0) {
    await query(
      `UPDATE jobs SET cancel_requested_at=now(), updated_at=now()
        WHERE tenant_id=$1 AND id = ANY($2::uuid[]) AND status='running' AND cancel_requested_at IS NULL`,
      [input.tenantId, backgroundIds],
    ).catch(() => undefined);
  }
  return { pausedActivityIds: paused.pausedIds, interruptedJobIds: backgroundIds };
}

export async function coordinateOwnerInteractionFinish(input: {
  tenantId: string;
  agentId: string;
  userId: string;
  conversationId: string;
  outcome: 'completed' | 'cancelled' | 'failed';
  userText?: string | null;
}): Promise<{ decision: 'resumed' | 'stayed_paused' | 'cancelled' | 'none'; affectedIds: string[] }> {
  return resumeGrowthActivitiesAfterOwnerTurn(input).catch(() => ({ decision: 'none' as const, affectedIds: [] as string[] }));
}

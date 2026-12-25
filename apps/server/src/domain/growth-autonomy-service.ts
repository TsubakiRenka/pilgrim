import { query } from '../db/pool.js';
import { nowMs as clockNowMs } from '../lib/clock.js';
import { writeAudit } from '../lib/audit.js';

/**
 * M15.5 自主成长辅助：路径依赖提示、暂停尊重、探索替代候选。
 * 规则驱动、不直接发消息/发帖/调用模型；是否行动仍由既有自主调度、联系控制与行为策略决定。
 */
export interface ActivitySlice {
  id?: string;
  kind?: string;
  title?: string;
  state?: string;
  pauseReason?: string | null;
  resumeAfter?: string | null;
  updatedAt?: string | null;
  progress?: Record<string, unknown>;
}

export function activityTopic(activity: ActivitySlice): string {
  const p = activity.progress ?? {};
  for (const key of ['topicKey', 'interestKey', 'topic', 'category']) {
    if (typeof p[key] === 'string' && p[key]!.trim()) return String(p[key]).trim().slice(0, 80);
  }
  // 内容主题不能退化为活动类型字面量（如 video_watch），否则不同视频会被误判为同一主题。
  const title = String(activity.title ?? '').replace(/^(准备探索|准备观看|观看)\s*[:：]\s*/, '').trim();
  const m = /^[#「【]?\s*([^\s#」】]{2,16})/.exec(title);
  if (m?.[1]) return `title:${m[1]}`;
  return `unknown:${activity.id}`;
}

export function evaluatePathDependency(input: {
  activities: ActivitySlice[];
  alternatives?: Array<{ topicKey: string; displayName?: string }>;
  minSamples?: number;
  concentrationThreshold?: number;
}): {
  concentrated: boolean;
  dominantTopic: string | null;
  ratio: number;
  sampleCount: number;
  attemptCount: number;
  failedAttemptCount: number;
  suggestion: 'none' | 'explore_alternate';
  alternate: { topicKey: string; displayName?: string } | null;
  reasonCode: string;
} {
  // F034：区分失败/阻塞尝试与有效活动样本，避免重复失败或阻塞重试人为拉高主题集中度。
  const counts = new Map<string, number>();
  let attemptCount = 0;
  let failedAttemptCount = 0;
  for (const a of input.activities) {
    const st = String(a.state ?? '');
    if (['cancelled', 'expired'].includes(st)) continue;
    attemptCount += 1;
    const lc = String((a.progress as Record<string, unknown> | undefined)?.lifecycle_state ?? (a.progress as Record<string, unknown> | undefined)?.lifecycle ?? '');
    if (st === 'failed' || st === 'unsupported' || lc === 'failed' || lc === 'unsupported') {
      failedAttemptCount += 1;
      continue;
    }
    const t = activityTopic(a);
    counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  const sampleCount = [...counts.values()].reduce((a, b) => a + b, 0);
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const [dominantTopic, topCount] = sorted[0] ?? [null, 0];
  const ratio = sampleCount > 0 ? topCount / sampleCount : 0;
  const minSamples = input.minSamples ?? 3;
  const threshold = input.concentrationThreshold ?? 0.7;
  const concentrated = Boolean(dominantTopic) && sampleCount >= minSamples && ratio >= threshold;
  const alternative = (input.alternatives ?? []).find((x) => x.topicKey && x.topicKey !== dominantTopic) ?? null;
  return {
    concentrated,
    dominantTopic,
    ratio: Math.round(ratio * 1000) / 1000,
    sampleCount,
    attemptCount,
    failedAttemptCount,
    suggestion: concentrated && alternative ? 'explore_alternate' : 'none',
    alternate: concentrated && alternative ? alternative : null,
    reasonCode: concentrated ? (alternative ? 'PATH_CONCENTRATED_ALTERNATE_AVAILABLE' : 'PATH_CONCENTRATED_NO_ALTERNATE') : 'PATH_BALANCED',
  };
}

/** 下一次自主探索前的纯策略决策：先尊重暂停/减少主题/联系控制，再考虑替代路径，绝不以“探索”为名越过用户边界。 */
export function planAutonomousNextStep(input: {
  nowMs: number;
  activities: ActivitySlice[];
  alternatives?: Array<{ topicKey: string; displayName?: string }>;
  contactControls?: Array<{ kind: 'pause_all' | 'reduce_topic'; topicKey?: string | null }>;
  reducedTopics?: string[];
}): {
  action: 'respect_pause' | 'suppress_contact' | 'explore_alternate' | 'continue_existing' | 'choose_new';
  topicKey: string | null;
  reasonCode: string;
  externalSideEffectAllowed: false;
  modelCalls: 0;
} {
  const paused = input.activities.find((a) => {
    if (a.state !== 'paused') return false;
    if (!a.resumeAfter) return true;
    return new Date(a.resumeAfter).getTime() > input.nowMs;
  });
  if (paused) return { action: 'respect_pause', topicKey: null, reasonCode: 'ACTIVITY_PAUSED_RESPECTED', externalSideEffectAllowed: false, modelCalls: 0 };
  if (input.contactControls?.some((c) => c.kind === 'pause_all')) {
    return { action: 'suppress_contact', topicKey: null, reasonCode: 'CONTACT_PAUSE_ALL', externalSideEffectAllowed: false, modelCalls: 0 };
  }
  const blockedTopics = new Set([
    ...(input.contactControls ?? []).filter((c) => c.kind === 'reduce_topic' && c.topicKey).map((c) => String(c.topicKey)),
    ...(input.reducedTopics ?? []),
  ]);
  const dependency = evaluatePathDependency({ activities: input.activities, alternatives: input.alternatives });
  if (dependency.suggestion === 'explore_alternate' && dependency.alternate && !blockedTopics.has(dependency.alternate.topicKey)) {
    return { action: 'explore_alternate', topicKey: dependency.alternate.topicKey, reasonCode: 'PATH_DEPENDENCY_ALTERNATE_SELECTED', externalSideEffectAllowed: false, modelCalls: 0 };
  }
  // F060 + F033：DB 查询按 updated_at DESC 返回，优先按 updatedAt DESC 取最近活动（无时间戳时取索引 0）；
  // 并且 continue_existing 分支同样必须检查 blockedTopics，禁止继续用户要求减少的主题。
  const eligible = input.activities.filter((a) => {
    const st = String(a.state ?? '');
    return !['cancelled', 'expired', 'failed', 'unsupported'].includes(st);
  });
  const sortedNewestFirst = [...eligible].sort((a, b) => {
    const ta = a.updatedAt ? new Date(a.updatedAt).getTime() : NaN;
    const tb = b.updatedAt ? new Date(b.updatedAt).getTime() : NaN;
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return tb - ta;
    return 0;
  });
  const newestAllowed = sortedNewestFirst.find((a) => !blockedTopics.has(activityTopic(a)));
  if (!newestAllowed) {
    // 没有任何非屏蔽的可继续活动时：优先寻找非屏蔽替代兴趣，否则进入 choose_new。
    const openAlt = (input.alternatives ?? []).find((x) => x.topicKey && !blockedTopics.has(x.topicKey));
    if (openAlt) {
      return {
        action: 'explore_alternate',
        topicKey: openAlt.topicKey,
        reasonCode: 'RECENT_TOPIC_REDUCED_ALTERNATE_SELECTED',
        externalSideEffectAllowed: false,
        modelCalls: 0,
      };
    }
    return {
      action: 'choose_new',
      topicKey: null,
      reasonCode: sortedNewestFirst.length > 0 ? 'EXISTING_TOPICS_BLOCKED_CHOOSE_NEW' : 'NO_EXISTING_ACTIVITY_CHOOSE_NEW',
      externalSideEffectAllowed: false,
      modelCalls: 0,
    };
  }
  return {
    action: 'continue_existing',
    topicKey: activityTopic(newestAllowed),
    reasonCode: dependency.concentrated ? 'ALTERNATE_BLOCKED_OR_UNAVAILABLE' : 'NO_PATH_DEPENDENCY',
    externalSideEffectAllowed: false,
    modelCalls: 0,
  };
}

export async function getGrowthAutonomyInsight(tenantId: string, agentId: string, userId: string) {
  const activitiesRes = await query<{
    id: string; kind: string; title: string; state: string; pause_reason: string | null;
    resume_after: string | null; progress: Record<string, unknown>; updated_at: string;
  }>(
    `SELECT id, kind, title, state, pause_reason, resume_after, progress, updated_at
       FROM growth_activities
      WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
        AND updated_at >= now() - interval '30 days'
      ORDER BY updated_at DESC, id DESC LIMIT 100`,
    [tenantId, agentId, userId],
  );
  const activities: ActivitySlice[] = activitiesRes.rows.map((r) => ({
    id: r.id, kind: r.kind, title: r.title, state: r.state, pauseReason: r.pause_reason,
    resumeAfter: r.resume_after, updatedAt: r.updated_at ? new Date(String(r.updated_at)).toISOString() : null, progress: r.progress ?? {},
  }));
  const insights = await query<{ topic_key: string; display_name: string }>(
    `SELECT topic_key, display_name FROM interest_profiles
      WHERE tenant_id=$1 AND agent_id=$2 AND state NOT IN ('archived','dormant')
        AND source_kind IN ('user_interest','joint_interest','self_interest')
        AND (user_id=$3 OR user_id IS NULL)
      ORDER BY affinity DESC, curiosity DESC LIMIT 12`,
    [tenantId, agentId, userId],
  );
  const controls = await query<{ kind: 'pause_all' | 'reduce_topic'; topic_key: string | null }>(
    `SELECT kind, topic_key FROM contact_controls WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND state='active'`,
    [tenantId, agentId, userId],
  );
  const dependency = evaluatePathDependency({
    activities,
    alternatives: insights.rows.map((x) => ({ topicKey: x.topic_key, displayName: x.display_name })),
  });
  const nextStep = planAutonomousNextStep({
    nowMs: clockNowMs(),
    activities,
    alternatives: insights.rows.map((x) => ({ topicKey: x.topic_key, displayName: x.display_name })),
    contactControls: controls.rows.map((c) => ({ kind: c.kind, topicKey: c.topic_key })),
  });
  await writeAudit(queryPool(), {
    tenantId, actorType: 'system', actorId: 'growth.autonomy',
    action: 'growth.path_dependency.evaluated', targetType: 'agent', targetId: agentId,
    outcome: 'success', metadata: { concentrated: dependency.concentrated, dominantTopic: dependency.dominantTopic, ratio: dependency.ratio, suggestion: dependency.suggestion, nextAction: nextStep.action },
  }).catch(() => undefined);
  return { dependency, nextStep, recentActivityCount: activities.length, modelCalls: 0 as const };
}

// writeAudit 接受 Queryable；避免在查询函数里持有一个不必要的专用类型。
function queryPool() {
  return { query } as unknown as Parameters<typeof writeAudit>[0];
}

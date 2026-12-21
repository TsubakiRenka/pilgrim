import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  goalPlanJobKey,
  normalizeGoalPlanningInput,
} from '../../src/domain/goal-relationship-service.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');
const now = new Date('2026-12-22T00:00:00.000Z');

describe('M15.2 A2 目标规划时机', () => {
  it('显式只记录：即使有未来截止时间也不进入调度', () => {
    const p = normalizeGoalPlanningInput({ planningMode: 'record', dueAt: '2026-12-23T00:00:00.000Z' }, now);
    expect(p.planningMode).toBe('record');
    expect(p.nextPlanAt).toBeNull();
    expect(p.dueAt?.toISOString()).toBe('2026-12-23T00:00:00.000Z');
  });

  it('现在规划一次：nextPlanAt=now，一次性', () => {
    const p = normalizeGoalPlanningInput({ planningMode: 'now' }, now);
    expect(p.planningMode).toBe('now_once');
    expect(p.firstPlanAt?.toISOString()).toBe(now.toISOString());
    expect(p.nextPlanAt?.toISOString()).toBe(now.toISOString());
  });

  it('指定时间规划一次：校验过去时间、缺少时间和截止冲突', () => {
    const p = normalizeGoalPlanningInput(
      { planningMode: 'scheduled', firstPlanAt: '2026-12-23T00:00:00.000Z', dueAt: '2026-12-24T00:00:00.000Z' },
      now,
    );
    expect(p.planningMode).toBe('scheduled_once');
    expect(p.nextPlanAt?.toISOString()).toBe('2026-12-23T00:00:00.000Z');
    expect(() => normalizeGoalPlanningInput({ planningMode: 'scheduled' }, now)).toThrow(/firstPlanAt/);
    expect(() => normalizeGoalPlanningInput({ planningMode: 'scheduled', firstPlanAt: '2026-12-21T23:59:00.000Z' }, now)).toThrow(/必须晚于当前时间/);
    expect(() => normalizeGoalPlanningInput({
      planningMode: 'scheduled',
      firstPlanAt: '2026-12-24T00:00:00.000Z',
      dueAt: '2026-12-23T00:00:00.000Z',
    }, now)).toThrow(/不能晚于截止时间/);
    expect(() => normalizeGoalPlanningInput({ planningMode: 'record', dueAt: '2026-12-21T00:00:00.000Z' }, now)).toThrow(/截止时间必须晚于当前时间/);
  });

  it('旧客户端缺省保持原行为：有 dueAt 按 dueAt，无时间不调度', () => {
    const withDue = normalizeGoalPlanningInput({ dueAt: '2026-12-23T00:00:00.000Z' }, now);
    expect(withDue.planningMode).toBe('legacy');
    expect(withDue.nextPlanAt?.toISOString()).toBe('2026-12-23T00:00:00.000Z');
    const noTime = normalizeGoalPlanningInput({}, now);
    expect(noTime.planningMode).toBe('legacy');
    expect(noTime.nextPlanAt).toBeNull();
  });

  it('逻辑执行标识包含租户外键（goalId）、计划版本与触发时刻，重试 attempt 不覆盖原标识前缀', () => {
    const t = new Date('2026-12-23T00:00:00.000Z');
    expect(goalPlanJobKey('g1', 1, t)).toBe(`goal.plan:g1:1:${t.getTime()}`);
    expect(goalPlanJobKey('g1', 1, t, 2)).toBe(`goal.plan:g1:1:${t.getTime()}:retry:2`);
  });

  it('调度扫描排除 record、保留 legacy due_at 兜底，且规划执行前重读计划版本/状态/同意/预算', () => {
    const scheduler = read('apps/server/src/domain/scheduler-service.ts');
    expect(scheduler).toContain("g.planning_mode <> 'record'");
    expect(scheduler).toContain("CASE WHEN g.planning_mode='legacy' THEN g.due_at ELSE NULL END");
    expect(scheduler).toContain("row.planning_mode === 'legacy'");
    expect(scheduler).toContain('planVersion');
    const planning = read('apps/server/src/domain/planning-service.ts');
    expect(planning).toContain('PLAN_VERSION_STALE');
    expect(planning).toContain('GOAL_RECORD_ONLY');
    expect(planning).toContain('GOAL_ALREADY_PLANNED');
    expect(planning).toContain("mode === 'now_once' || mode === 'scheduled_once'");
    expect(planning).toContain('preflightCapability');
    expect(planning).toContain('enforceGoalBudget');
    const migration = read('apps/server/migrations/0043_m15_2_goal_planning_modes.sql');
    expect(migration).toContain('planning_mode');
    expect(migration).toContain('plan_version');
    expect(migration).toContain('last_plan_status');
  });
});
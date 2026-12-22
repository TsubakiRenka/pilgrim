import { describe, expect, it } from 'vitest';
import { TurnCoordinator, replayInterruptScenario } from '../../src/domain/turn-coordinator.js';

describe('M15.3 S4 自然交流合并窗口与打断代次', () => {
  it('急停/改口回放：明天 + 去天台 合并，生成中“改成河边”提升代次，旧段取消、新轮两段封顶', () => {
    const r = replayInterruptScenario(1_700_000_000_000);
    expect(r.first.mergedText).toBe('明天\n去天台');
    expect(r.first.generation).toBe(1);
    expect(r.corrected.action).toBe('urgent_cancel_and_queued');
    expect(r.corrected.cancelledTurnId).toBe(r.first.turnId);
    expect(r.second?.mergedText).toBe('改成河边');
    expect(r.second?.generation).toBe(3);
    expect(r.second?.interruptedTurnId).toBeNull();
    expect(r.staleSend0.allowed).toBe(false);
    expect(r.newSend0?.allowed).toBe(true);
    expect(r.newSend1?.allowed).toBe(true);
    expect(r.newSend2?.allowed).toBe(false);
    expect(r.newSend2?.reason).toBe('max_segments_exceeded');
  });

  it('不同场合 generation 独立，互不取消', () => {
    const c = new TurnCoordinator({ mergeWindowMs: 800, maxWaitMs: 2000 });
    c.enqueue('private:u1', '在吗', 1000);
    c.enqueue('group:g1', '群里聊', 1000);
    const turns = c.tick(1800);
    expect(turns).toHaveLength(2);
    const priv = turns.find((t) => t.scopeKey === 'private:u1')!;
    const grp = turns.find((t) => t.scopeKey === 'group:g1')!;
    expect(c.cancel('group:g1', 1900).cancelledTurnId).toBe(grp.turnId);
    expect(c.isCurrent('private:u1', priv.turnId, priv.generation)).toBe(true);
    expect(c.authorizeSegmentSend('private:u1', priv.turnId, priv.generation, 0).allowed).toBe(true);
    expect(c.authorizeSegmentSend('group:g1', grp.turnId, grp.generation, 0).allowed).toBe(false);
  });

  it('最大等待 2s 到点必冲刷，后续短消息合并到同一轮', () => {
    const c = new TurnCoordinator({ mergeWindowMs: 800, maxWaitMs: 2000 });
    c.enqueue('private:u2', '第一段', 0);
    c.enqueue('private:u2', '第二段', 600);
    c.enqueue('private:u2', '第三段', 1400);
    expect(c.tick(1999)).toHaveLength(0);
    const flushed = c.tick(2000);
    expect(flushed).toHaveLength(1);
    expect(flushed[0]!.reason).toBe('max_wait');
    expect(flushed[0]!.messages).toEqual(['第一段', '第二段', '第三段']);
  });

  it('迟到模型结果不能写入：旧 turnId/generation 校验失败', () => {
    const c = new TurnCoordinator({ mergeWindowMs: 100, maxWaitMs: 500 });
    c.enqueue('private:u3', '原问题', 0);
    const oldTurn = c.flush('private:u3', 100)!;
    expect(oldTurn).toBeTruthy();
    c.enqueue('private:u3', '停止', 200, { urgent: true });
    expect(c.isCurrent('private:u3', oldTurn.turnId, oldTurn.generation)).toBe(false);
    const auth = c.authorizeSegmentSend('private:u3', oldTurn.turnId, oldTurn.generation, 0);
    expect(auth.allowed).toBe(false);
  });
});
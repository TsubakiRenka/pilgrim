/**
 * M15.3 S4：自然交流的短消息合并窗口与打断代次（纯状态机，可注入时钟，不调用模型）。
 * - 每个场合（私聊/群聊/外部联系）独立 generation，互不取消；
 * - 连续短消息在 mergeWindow 内合并，最长等待 maxWait（默认 800/2000ms）；
 * - 急停、撤回、纠正、授权操作立即处理并提升代次；
 * - 每轮最多两段发送；发送前校验 turnId + generation，旧代次未发段取消，已发段保留。
 */
import { randomUUID } from 'node:crypto';

export interface TurnCoordinatorOptions {
  mergeWindowMs?: number;
  maxWaitMs?: number;
  maxReplySegments?: number;
  maxInputSegments?: number;
  newId?: () => string;
  /** 合并窗口回调（由宿主排入队列/调用模型）；本模块不直接调用模型。 */
  onFlush?: (turn: MergedTurn) => void;
}

export interface MergedTurn {
  scopeKey: string;
  turnId: string;
  generation: number;
  messages: string[];
  /** 与 messages 一一对应的输入引用（宿主传数据库消息 id）；纠正保留上下文时用于重建有效意图。 */
  inputRefs: string[];
  mergedText: string;
  firstMessageAt: number;
  flushedAt: number;
  reason: 'merge_window' | 'max_wait' | 'urgent' | 'flush';
  interruptedTurnId: string | null;
}

export interface EnqueueResult {
  action: 'queued' | 'urgent_cancel_and_queued' | 'urgent_immediate';
  dueAt: number;
  mergedCount: number;
  cancelledTurnId: string | null;
}

interface ActiveTurn {
  turnId: string;
  generation: number;
  startedAt: number;
  sentSegments: number;
  cancelled: boolean;
  cancelReason: string | null;
}

interface ScopeState {
  generation: number;
  pendingTexts: string[];
  pendingRefs: string[];
  pendingKinds: Array<'statement' | 'correction'>;
  firstAt: number | null;
  lastAt: number | null;
  dueAt: number | null;
  active: ActiveTurn | null;
  nextWaiters: Array<{ turnId: string; generation: number }>;
}

export class TurnCoordinator {
  private readonly mergeWindowMs: number;
  private readonly maxWaitMs: number;
  private readonly maxReplySegments: number;
  private readonly maxInputSegments: number;
  private readonly newId: () => string;
  private readonly onFlush?: (turn: MergedTurn) => void;
  private readonly scopes = new Map<string, ScopeState>();

  constructor(opts: TurnCoordinatorOptions = {}) {
    this.mergeWindowMs = Math.max(10, opts.mergeWindowMs ?? 800);
    this.maxWaitMs = Math.max(this.mergeWindowMs, opts.maxWaitMs ?? 2000);
    this.maxReplySegments = Math.max(1, Math.min(2, opts.maxReplySegments ?? 2));
    this.maxInputSegments = Math.max(1, opts.maxInputSegments ?? 8);
    this.newId = opts.newId ?? randomUUID;
    this.onFlush = opts.onFlush;
  }

  private getScope(scopeKey: string): ScopeState {
    let s = this.scopes.get(scopeKey);
    if (!s) {
      s = {
        generation: 0,
        pendingTexts: [],
        pendingRefs: [],
        pendingKinds: [],
        firstAt: null,
        lastAt: null,
        dueAt: null,
        active: null,
        nextWaiters: [],
      };
      this.scopes.set(scopeKey, s);
    }
    return s;
  }

  /**
   * 入站消息：普通消息进入合并窗口；急停/撤回/纠正/授权操作（urgent=true）立即提升代次并处理。
   * 原消息由调用方保留在数据库；这里保留待合并文本用于本轮生成。
   */
  enqueue(
    scopeKey: string,
    text: string,
    now: number,
    opts: { urgent?: boolean; inputRef?: string; preservePending?: boolean } = {},
  ): EnqueueResult {
    const s = this.getScope(scopeKey);
    const trimmed = text.trim();
    if (opts.urgent) {
      // M15.5 B03：纠正不能只清空待合并文本；保留未处理输入及其引用，由调用方用引用重建有效意图。
      // 急停/取消类仍清空待处理队列，避免停止后误发旧草稿。
      const stopLike = /^(?:停止|停下|算了|不要了|取消|别发|撤回|不发了)[。！!~～]*$/.test(trimmed);
      const preserve = opts.preservePending ?? !stopLike;
      const cancelled = this.cancelInternal(s, 'urgent_interrupt', now, !preserve);
      if (trimmed) {
        if (!s.pendingTexts.includes(trimmed)) {
          s.pendingTexts.push(trimmed);
          s.pendingRefs.push(opts.inputRef ?? `input:${this.newId()}`);
          s.pendingKinds.push(stopLike ? 'statement' : 'correction');
        }
        s.firstAt = s.firstAt ?? now;
        s.lastAt = now;
        s.dueAt = now;
      }
      return {
        action: cancelled ? 'urgent_cancel_and_queued' : 'urgent_immediate',
        dueAt: now,
        mergedCount: s.pendingTexts.length,
        cancelledTurnId: cancelled,
      };
    }
    if (!trimmed) {
      return { action: 'queued', dueAt: s.dueAt ?? now + this.mergeWindowMs, mergedCount: s.pendingTexts.length, cancelledTurnId: null };
    }
    if (s.pendingTexts.length >= this.maxInputSegments) {
      // 到达合并上限时先冲刷，不丢消息。
      this.flushScope(scopeKey, now, 'flush');
    }
    const first = s.firstAt ?? now;
    s.pendingTexts.push(trimmed);
    s.pendingRefs.push(opts.inputRef ?? `input:${this.newId()}`);
    s.pendingKinds.push('statement');
    s.firstAt = first;
    s.lastAt = now;
    s.dueAt = Math.min(first + this.maxWaitMs, now + this.mergeWindowMs);
    return {
      action: 'queued',
      dueAt: s.dueAt,
      mergedCount: s.pendingTexts.length,
      cancelledTurnId: null,
    };
  }

  /** 推进时钟：对到期窗口调用冲刷；返回本次冲刷出的轮次。 */
  tick(now: number): MergedTurn[] {
    const out: MergedTurn[] = [];
    for (const [scopeKey, s] of this.scopes) {
      if (s.pendingTexts.length > 0 && s.dueAt !== null && now >= s.dueAt) {
        const turn = this.flushScope(scopeKey, now, s.firstAt !== null && now >= s.firstAt + this.maxWaitMs ? 'max_wait' : 'merge_window');
        if (turn) out.push(turn);
      }
    }
    return out;
  }

  /** 手动立即冲刷（如“看看现在”/校正后）。 */
  flush(scopeKey: string, now: number, reason: 'urgent' | 'flush' = 'flush'): MergedTurn | null {
    return this.flushScope(scopeKey, now, reason);
  }

  private flushScope(scopeKey: string, now: number, reason: MergedTurn['reason']): MergedTurn | null {
    const s = this.getScope(scopeKey);
    if (s.pendingTexts.length === 0) return null;
    const messages = s.pendingTexts.splice(0);
    const inputRefs = s.pendingRefs.splice(0);
    s.pendingKinds.splice(0);
    const firstMessageAt = s.firstAt ?? now;
    s.firstAt = null;
    s.lastAt = null;
    s.dueAt = null;
    // 上一轮若仍在生成：新代次让旧轮全部未发段失效（已发段保留）。
    let interruptedTurnId: string | null = null;
    if (s.active) {
      interruptedTurnId = s.active.turnId;
      s.active.cancelled = true;
      s.active.cancelReason = 'superseded_by_new_turn';
    }
    s.generation += 1;
    const generation = s.generation;
    const turn: MergedTurn = {
      scopeKey,
      turnId: this.newId(),
      generation,
      messages,
      inputRefs,
      mergedText: messages.join('\n'),
      firstMessageAt,
      flushedAt: now,
      reason,
      interruptedTurnId,
    };
    s.active = {
      turnId: turn.turnId,
      generation,
      startedAt: now,
      sentSegments: 0,
      cancelled: false,
      cancelReason: null,
    };
    this.onFlush?.(turn);
    return turn;
  }

  /**
   * 后台生成完成/发送前校验：turnId + generation 必须仍是当前活动轮次。
   * 返回 false 时调用方必须丢弃迟到结果，不能写入消息、语音或投递。
   */
  isCurrent(scopeKey: string, turnId: string, generation: number): boolean {
    const s = this.scopes.get(scopeKey);
    if (!s || !s.active) return false;
    return !s.active.cancelled && s.active.turnId === turnId && s.active.generation === generation && s.generation === generation;
  }

  /**
   * 发送一段回复前校验代次与最多两段限制；返回允许/拒绝原因。
   * 先发出的段保留；旧代次/超两段的未发段取消。
   */
  authorizeSegmentSend(
    scopeKey: string,
    turnId: string,
    generation: number,
    segmentIndex: number,
  ): { allowed: boolean; reason: string | null; sentSegments: number; maxSegments: number } {
    const s = this.scopes.get(scopeKey);
    const maxSegments = this.maxReplySegments;
    if (!s || !s.active) return { allowed: false, reason: 'turn_not_active', sentSegments: 0, maxSegments };
    if (!this.isCurrent(scopeKey, turnId, generation)) {
      return { allowed: false, reason: s.active.cancelReason ?? 'stale_generation', sentSegments: s.active.sentSegments, maxSegments };
    }
    if (segmentIndex >= maxSegments) {
      return { allowed: false, reason: 'max_segments_exceeded', sentSegments: s.active.sentSegments, maxSegments };
    }
    if (segmentIndex !== s.active.sentSegments) {
      return { allowed: false, reason: 'segment_order_mismatch', sentSegments: s.active.sentSegments, maxSegments };
    }
    s.active.sentSegments += 1;
    return { allowed: true, reason: null, sentSegments: s.active.sentSegments, maxSegments };
  }

  markComplete(scopeKey: string, turnId: string, generation: number): boolean {
    const s = this.scopes.get(scopeKey);
    if (!s?.active || s.active.turnId !== turnId || s.active.generation !== generation) return false;
    s.active = null;
    return true;
  }

  /** 急停/撤回/取消：立即提升代次并清空待合并消息，返回被取消的 turnId。 */
  cancel(scopeKey: string, now = Date.now(), reason = 'cancelled'): { cancelledTurnId: string | null; generation: number } {
    void now;
    const s = this.getScope(scopeKey);
    const cancelledTurnId = this.cancelInternal(s, reason, now, true);
    return { cancelledTurnId, generation: s.generation };
  }

  private cancelInternal(s: ScopeState, reason: string, _now: number, clearPending: boolean): string | null {
    let cancelledTurnId: string | null = null;
    if (s.active) {
      s.active.cancelled = true;
      s.active.cancelReason = reason;
      cancelledTurnId = s.active.turnId;
      s.active = null;
    }
    s.generation += 1;
    if (clearPending) {
      s.pendingTexts = [];
      s.pendingRefs = [];
      s.pendingKinds = [];
      s.firstAt = null;
      s.lastAt = null;
      s.dueAt = null;
    }
    return cancelledTurnId;
  }

  /** 供验收/测试读取，不暴露可变引用。 */
  snapshot(scopeKey: string) {
    const s = this.getScope(scopeKey);
    return {
      generation: s.generation,
      pendingTexts: [...s.pendingTexts],
      pendingRefs: [...s.pendingRefs],
      dueAt: s.dueAt,
      active: s.active ? { ...s.active } : null,
    };
  }
}

/** S4 回放：明天 / 去天台 / 改成河边；第一段生成中改口，旧未发段取消，新轮合并最终文本。 */
export function replayInterruptScenario(now = 1_700_000_000_000) {
  const coordinator = new TurnCoordinator({ mergeWindowMs: 800, maxWaitMs: 2000 });
  coordinator.enqueue('private:1', '明天', now);
  coordinator.enqueue('private:1', '去天台', now + 200);
  // 合并窗口从最后一条短消息起算 800ms（now+1000），且不超过首条 2000ms。
  const firstFlush = coordinator.tick(now + 1000);
  if (firstFlush.length !== 1) throw new Error('S4 replay: 首次合并未触发');
  const first = firstFlush[0]!;
  const corrected = coordinator.enqueue('private:1', '改成河边', now + 1100, { urgent: true });
  const second = coordinator.tick(now + 1100)[0] ?? null;
  const staleSend0 = coordinator.authorizeSegmentSend('private:1', first.turnId, first.generation, 0);
  const newSend0 = second ? coordinator.authorizeSegmentSend('private:1', second.turnId, second.generation, 0) : null;
  const newSend1 = second ? coordinator.authorizeSegmentSend('private:1', second.turnId, second.generation, 1) : null;
  const newSend2 = second ? coordinator.authorizeSegmentSend('private:1', second.turnId, second.generation, 2) : null;
  return { first, corrected, second, staleSend0, newSend0, newSend1, newSend2 };
}
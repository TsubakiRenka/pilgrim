// 进程内写操作幂等、业务参数摘要绑定与并发合并。
// 规则：
//   1) operationId（宿主提供）全局绑定一个规范化业务参数摘要（动作+目标+正文+媒体ID+可见范围等）；
//      同一 operationId 对应不同摘要必须返回 IDEMPOTENCY_CONFLICT，绝不复用原结果。
//   2) 首次有效预览返回前原子 reserve 绑定（state='reserved'）；reserved 仅占用编号与摘要，
//      不代表执行成功或宿主审批通过。同摘要允许重复预览/后续确认，不同摘要冲突。
//   3) 成功（succeeded）与结果不确定（unknown_external_outcome）终态会被缓存：
//      同摘要重放不再触达桥接/上游；unknown 重放仍是 unknown（禁止盲目重试）。
//   4) 确定失败（failed，未产生外部副作用）不缓存结果，但保留摘要绑定；
//      同摘要可在宿主修正授权后重试，不同摘要仍冲突。
//   5) 跨进程/跨重启的持久化幂等结果由 H 分支宿主存储与桥接服务端负责；本存储只覆盖单进程。

import { createHash } from 'node:crypto';

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX = 1000;

function normalizeForDigest(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value.normalize('NFC');
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map((item) => normalizeForDigest(item));
  if (typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) continue;
      out[key] = normalizeForDigest(value[key]);
    }
    return out;
  }
  return String(value);
}

/**
 * 计算规范化完整业务参数摘要（SHA-256 hex）。
 * 不包含 confirm（控制流程开关）与 operationId（幂等键本身），
 * 但包含动作、目标、正文、媒体 ID 顺序、可见范围等所有会改变外部效果的参数。
 */
export function computeOperationDigest(action, businessArgs) {
  const canonical = JSON.stringify({
    version: 1,
    action: String(action),
    args: normalizeForDigest(businessArgs ?? {}),
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function conflictResult(operationId) {
  return {
    status: 'failed',
    errorCode: 'IDEMPOTENCY_CONFLICT',
    outputSummary: {
      ok: false,
      operationId,
      conflict: true,
      message: '同一 operationId 已绑定到不同的业务参数（动作/目标/正文/媒体/可见范围不一致），已拒绝复用原结果且未执行写入。',
    },
  };
}

export class IdempotencyStore {
  constructor({ ttlMs = DEFAULT_TTL_MS, max = DEFAULT_MAX, now = () => Date.now() } = {}) {
    this.ttlMs = ttlMs;
    this.max = max;
    this.now = now;
    /** @type {Map<string, {fingerprint:string, state:'reserved'|'inflight'|'completed'|'failed', result?:object, promise?:Promise<object>, at:number}>} */
    this.entries = new Map();
  }

  _prune() {
    const cutoff = this.now() - this.ttlMs;
    for (const [key, entry] of this.entries) {
      if (entry.state === 'inflight') continue;
      if (entry.at < cutoff) this.entries.delete(key);
    }
    while (this.entries.size > this.max) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      if (oldest?.state === 'inflight') break;
      this.entries.delete(oldestKey);
    }
  }

  /**
   * 首次有效预览/确认前原子绑定 operationId 与摘要：
   *   - 不存在：创建 state='reserved'（只保留绑定，不代表成功/审批通过）；
   *   - 已存在且摘要不同：立即冲突；
   *   - 已存在且摘要相同：保留原状态并返回其类型，不覆盖终态/执行中状态。
   * @returns {{type:'conflict'|'reserved'|'failed'|'completed'|'inflight', result?:object, promise?:Promise<object>, created?:boolean}}
   */
  reserve(operationId, fingerprint) {
    this._prune();
    const existing = this.entries.get(operationId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return { type: 'conflict', result: conflictResult(operationId) };
      }
      if (existing.state === 'completed') {
        return { type: 'completed', result: { ...existing.result, replayed: true } };
      }
      if (existing.state === 'inflight') {
        return { type: 'inflight', promise: existing.promise };
      }
      if (existing.state === 'reserved') return { type: 'reserved' };
      return { type: 'failed' };
    }
    this.entries.set(operationId, { fingerprint, state: 'reserved', at: this.now() });
    return { type: 'reserved', created: true };
  }

  /**
   * 在不触发任何外部预检（如点赞状态查询、可见范围能力探测）之前检查 operationId 绑定：
   *   - 摘要不一致：立即冲突；
   *   - 已有终态（成功或 unknown）：直接重放，不再触达桥接；
   *   - 并发 inflight：等待同一 promise；
   *   - 尚未绑定/仅 reserved/确定失败：返回 none/reserved/failed，允许继续正常预检后调用 run。
   * @returns {{type:'none'|'reserved'|'failed'|'conflict'|'completed'|'inflight', result?:object, promise?:Promise<object>}}
   */
  precheck(operationId, fingerprint) {
    this._prune();
    const existing = this.entries.get(operationId);
    if (!existing) return { type: 'none' };
    if (existing.fingerprint !== fingerprint) {
      return { type: 'conflict', result: conflictResult(operationId) };
    }
    if (existing.state === 'completed') {
      return { type: 'completed', result: { ...existing.result, replayed: true } };
    }
    if (existing.state === 'inflight') {
      return { type: 'inflight', promise: existing.promise };
    }
    if (existing.state === 'reserved') return { type: 'reserved' };
    return { type: 'failed' };
  }

  /**
   * @param {string} operationId 宿主提供的稳定操作编号（已校验非空）
   * @param {string} fingerprint computeOperationDigest 结果
   * @param {() => Promise<object>} producer 仅在同摘要首次/确定失败重试时执行
   * @returns {Promise<object>} BridgeResult 形状；重放结果带 replayed:true
   */
  async run(operationId, fingerprint, producer) {
    this._prune();
    const existing = this.entries.get(operationId);

    if (existing) {
      if (existing.fingerprint !== fingerprint) return conflictResult(operationId);
      if (existing.state === 'inflight') return existing.promise;
      if (existing.state === 'completed') return { ...existing.result, replayed: true };
      // state === 'reserved' 或 'failed'：同摘要允许进入执行；下面重建 inflight。
    }

    const entry = existing ?? { fingerprint, state: 'inflight', at: this.now() };
    entry.fingerprint = fingerprint;
    entry.at = this.now();
    const pending = (async () => {
      try {
        const result = await producer();
        if (result && (result.status === 'succeeded' || result.status === 'unknown_external_outcome')) {
          entry.state = 'completed';
          entry.result = { ...result };
          entry.promise = undefined;
        } else {
          entry.state = 'failed';
          entry.result = undefined;
          entry.promise = undefined;
        }
        entry.at = this.now();
        return result;
      } catch (err) {
        entry.state = 'failed';
        entry.result = undefined;
        entry.promise = undefined;
        entry.at = this.now();
        throw err;
      }
    })();
    entry.state = 'inflight';
    entry.promise = pending;
    this.entries.set(operationId, entry);
    return pending;
  }
}
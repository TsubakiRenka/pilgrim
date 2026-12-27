// 宿主受控桥接适配器（Q 分支只定义适配缝与线上实现；模拟适配器仅存在于测试目录，不打入运行包）。
//
// 业务代码只依赖 Bridge：
//   BridgeRequest  { operation, input, operationId, operationDigest, deadlineMs }
//   BridgeResult   { status: 'succeeded'|'failed'|'unknown_external_outcome', outputSummary, errorCode? }
//
// H 分支负责实现宿主能力 op.qzone.bridge：按租户/实例/动作绑定固定的 onebot-qzone
// 独立服务路由、保管访问令牌与媒体换取，并逐次校验宿主审批记录与完整业务参数摘要。
// 插件不配置服务地址、Cookie、身份或授权状态。
//
// 写操作分类原则：
//   - 仅当宿主/桥接明确返回“未发出/确定未生效”的失败码时才映射为 failed；
//   - 请求发出后的空响应、非法响应、超时、连接中断、上游坏响应、未知失败码，
//     一律进入 unknown_external_outcome，由宿主按同一 operationId + operationDigest 对账，
//     本插件不自动重试写入。

import { mapBridgeError, failed, unknownOutcome, succeeded } from './results.js';

export const BRIDGE_CAPABILITY_KEY = 'op.qzone.bridge';
export const BRIDGE_SCHEMA_VERSION = '1';

export const OPERATIONS = Object.freeze({
  HEALTH: 'qzone.health',
  FEED_LIST: 'qzone.feed.list',
  COMMENTS_LIST: 'qzone.comments.list',
  LIKE_STATUS: 'qzone.like.status',
  LIKE: 'qzone.post.like',
  COMMENT_CREATE: 'qzone.comment.create',
  POST_CREATE: 'qzone.post.create',
});

export const WRITE_OPERATIONS = new Set([
  OPERATIONS.LIKE,
  OPERATIONS.COMMENT_CREATE,
  OPERATIONS.POST_CREATE,
]);

// 这些错误码代表确定未产生外部副作用，可以安全返回 failed 并允许同摘要重试。
const DETERMINISTIC_FAILURE_CODES = new Set([
  'BRIDGE_NOT_CONFIGURED',
  'BRIDGE_DENIED',
  'UPSTREAM_AUTH_EXPIRED',
  'UPSTREAM_NOT_SUPPORTED',
  'UPSTREAM_RATE_LIMITED',
  'LIKE_STATE_UNKNOWN',
  'MEDIA_NOT_AUTHORIZED',
  'VALIDATION_ERROR',
  'DEADLINE_EXCEEDED',
  'MISSING_OPERATION_ID',
]);

function isWriteOperation(operation) {
  return WRITE_OPERATIONS.has(operation);
}

function uncertainWriteResult(errorCode, operation, operationId, extra = {}) {
  return unknownOutcome(errorCode, {
    operation,
    operationId,
    outcomeUnknown: true,
    ...extra,
  });
}

/**
 * @param {{capabilitiesCall: Function}} host definePlugin 返回的宿主上下文
 * @param {{timeoutMs?: number}} [options]
 */
export function createHostBridge(host, options = {}) {
  const defaultTimeoutMs = options.timeoutMs ?? 12000;

  return async function hostBridge(request) {
    const { operation, input, operationId, operationDigest, deadlineMs } = request;
    const isWrite = isWriteOperation(operation);

    // 硬截止时间：已过期时不得再发起任何桥接调用（写操作返回确定失败，未发出）。
    const budget = typeof deadlineMs === 'number' && Number.isFinite(deadlineMs)
      ? deadlineMs
      : defaultTimeoutMs;
    if (budget <= 0) {
      return failed('DEADLINE_EXCEEDED', { operation, operationId, message: '执行截止时间已用尽，未发起桥接调用。' });
    }
    if (!host || typeof host.capabilitiesCall !== 'function') {
      return failed('BRIDGE_NOT_CONFIGURED', { operation, operationId, message: '宿主未提供 capabilities.call。' });
    }
    const timeoutMs = Math.max(1, Math.min(budget, defaultTimeoutMs));

    try {
      const raw = await host.capabilitiesCall(
        BRIDGE_CAPABILITY_KEY,
        {
          schemaVersion: BRIDGE_SCHEMA_VERSION,
          operation,
          input: input ?? {},
          operationId,
          ...(typeof operationDigest === 'string' && operationDigest ? { operationDigest } : {}),
          deadlineMs: timeoutMs,
        },
        { timeoutMs },
      );

      // 宿主 handleHostRequest 返回 { output, meta }；H 也可能直接返回 BridgeResult。
      const body = raw && typeof raw === 'object' && ('status' in raw)
        ? raw
        : (raw?.output && typeof raw.output === 'object' && !Array.isArray(raw.output) ? raw.output : raw);

      if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.status !== 'string') {
        if (isWrite) {
          return uncertainWriteResult('UPSTREAM_BAD_RESPONSE', operation, operationId, {
            reason: '写入请求发出后宿主桥接返回空响应或非法结构化结果',
          });
        }
        return failed('BRIDGE_BAD_RESPONSE', { operation, operationId, reason: '宿主桥接未返回结构化结果' });
      }

      if (body.status === 'succeeded') {
        return succeeded(body.outputSummary && typeof body.outputSummary === 'object' ? body.outputSummary : {});
      }
      if (body.status === 'unknown_external_outcome') {
        return unknownOutcome(String(body.errorCode ?? 'UNKNOWN_EXTERNAL_OUTCOME'), {
          operation,
          operationId,
          ...(body.outputSummary ?? {}),
        });
      }
      if (body.status === 'failed') {
        const code = String(body.errorCode ?? 'BRIDGE_FAILED');
        const summary = { operation, operationId, ...(body.outputSummary ?? {}) };
        if (isWrite && !DETERMINISTIC_FAILURE_CODES.has(code)) {
          return uncertainWriteResult(code, operation, operationId, summary);
        }
        return failed(code, summary);
      }

      if (isWrite) {
        return uncertainWriteResult('UPSTREAM_BAD_RESPONSE', operation, operationId, {
          reason: `写入请求发出后收到非法桥接状态：${String(body.status).slice(0, 60)}`,
        });
      }
      return failed('BRIDGE_BAD_RESPONSE', { operation, operationId, reason: `非法桥接状态：${String(body.status).slice(0, 60)}` });
    } catch (err) {
      const mapped = mapBridgeError(err, operation);
      // 写操作遇到超时/连接中断/空响应/上游坏响应/未知异常：无法确认上游是否已处理，
      // 统一 unknown_external_outcome，禁止盲目重发；同一 operationId + operationDigest 交由宿主对账。
      if (isWrite && !DETERMINISTIC_FAILURE_CODES.has(mapped.errorCode)) {
        return unknownOutcome(mapped.errorCode, {
          operation,
          operationId,
          retryable: mapped.retryable,
          outcomeUnknown: true,
          message: mapped.message,
        });
      }
      return failed(mapped.errorCode, {
        operation,
        operationId,
        retryable: mapped.retryable,
        message: mapped.message,
      });
    }
  };
}
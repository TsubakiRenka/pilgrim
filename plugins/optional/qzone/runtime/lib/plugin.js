// Q 分支业务处理器：严格 actionKind/payload 协议、参数校验、分页去重、
// 写前完整预览、点赞状态保护、逐项可见范围保障、operationId + 业务参数摘要幂等、
// 首次预览绑定预留、多阶段共享绝对截止时间、统一审批提示与读写调用计数。
// 不直接发起网络请求；所有外部访问经注入的 Bridge（线上为 op.qzone.bridge 宿主能力）。

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { validateInput } from './validate.js';
import {
  decodeCursor,
  encodeCursor,
  isValidUpstreamCursor,
} from './cursor.js';
import { IdempotencyStore, computeOperationDigest } from './idempotency.js';
import {
  normalizeFeeds,
  normalizeComments,
  deriveLikeStatus,
} from './normalize.js';
import {
  OPERATIONS,
  WRITE_OPERATIONS,
} from './bridge.js';
import { succeeded, failed, unknownOutcome } from './results.js';

const PLUGIN_VERSION = '0.1.3';

const MANIFEST_URL = new URL('../plugin.json', import.meta.url);

function loadToolSchemas() {
  try {
    const manifest = JSON.parse(readFileSync(fileURLToPath(MANIFEST_URL), 'utf8'));
    const map = new Map();
    for (const tool of manifest.provides?.tools ?? []) {
      map.set(tool.name, tool.inputSchema ?? { type: 'object', properties: {}, additionalProperties: false });
    }
    return map;
  } catch {
    // 测试环境若以拷贝方式加载且 plugin.json 不在上级目录，使用内置兜底 schema。
    return new Map();
  }
}

const ACTIONS = [
  'qzone.feed.list',
  'qzone.comments.list',
  'qzone.post.like',
  'qzone.comment.create',
  'qzone.post.create',
];

const WRITE_ACTIONS = new Set([
  'qzone.post.like',
  'qzone.comment.create',
  'qzone.post.create',
]);

const AUDIENCE_LABELS = Object.freeze({
  public: '公开可见',
  friends_only: '仅好友可见',
  private: '仅自己可见',
});

// confirm=true 只是业务层“请求进入确认执行流程”的开关，不是宿主审批/授权凭据。
const CONFIRMATION_NOTICE = 'confirm=true 仅表示请求进入确认执行流程，不代表宿主已授权或审批通过。';

// 宿主 subject-tool-service 注入的信封字段；业务参数位于 payload.args（=模型 safeArgs）。
const ENVELOPE_KEYS = new Set([
  'args', 'source', 'channel', 'invocationId', 'operationId', 'deadlineMs', 'context',
]);

const DEFAULTS = {
  defaultFeedLimit: 5,
  defaultCommentLimit: 20,
  bridgeTimeoutMs: 12000,
};

let ephemeralReadSeq = 0;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function applyConfig(raw) {
  const cfg = { ...DEFAULTS };
  if (isPlainObject(raw)) {
    if (Number.isInteger(raw.defaultFeedLimit)) {
      cfg.defaultFeedLimit = Math.min(20, Math.max(1, raw.defaultFeedLimit));
    }
    if (Number.isInteger(raw.defaultCommentLimit)) {
      cfg.defaultCommentLimit = Math.min(50, Math.max(1, raw.defaultCommentLimit));
    }
    if (Number.isInteger(raw.bridgeTimeoutMs)) {
      cfg.bridgeTimeoutMs = Math.min(25000, Math.max(1000, raw.bridgeTimeoutMs));
    }
  }
  return cfg;
}

function resolveActionKind(params) {
  const primary = typeof params.actionKind === 'string' ? params.actionKind : undefined;
  const legacyName = typeof params.toolName === 'string'
    ? params.toolName
    : (typeof params.name === 'string' ? params.name : undefined);

  if (primary && legacyName && primary !== legacyName) {
    return { error: failed('CONFLICTING_METHOD', {
      message: `actionKind 与旧名称字段不一致：${primary} != ${legacyName}`,
    }) };
  }
  const action = primary ?? legacyName;
  if (!action || !ACTIONS.includes(action)) {
    return { error: failed('UNKNOWN_METHOD', {
      message: `未声明的动作：${String(action ?? '(空)').slice(0, 120)}`,
      allowed: ACTIONS,
    }) };
  }
  return { action };
}

function extractInput(action, params) {
  const payload = params.payload;
  if (payload === undefined || payload === null) return { input: {} };
  if (!isPlainObject(payload)) {
    return { error: failed('VALIDATION_ERROR', { fields: [{ path: 'payload', reason: '必须是对象' }] }) };
  }

  if (payload.args !== undefined) {
    if (!isPlainObject(payload.args)) {
      return { error: failed('VALIDATION_ERROR', { fields: [{ path: 'payload.args', reason: '必须是对象' }] }) };
    }
    return { input: payload.args };
  }

  const input = {};
  for (const [key, value] of Object.entries(payload)) {
    if (ENVELOPE_KEYS.has(key)) continue;
    input[key] = value;
  }
  return { input };
}

function nonEmptyHostString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 200);
}

/**
 * 仅信任宿主顶层字段：operationId 优先，其次 invocationId（宿主调用编号）。
 * payload/模型参数中的 operationId 会被严格 schema 拒绝。
 */
function resolveHostOperationId(params) {
  const operation = nonEmptyHostString(params.operationId);
  if (operation) return { id: operation, source: 'operationId' };
  const invocation = nonEmptyHostString(params.invocationId);
  if (invocation) return { id: invocation, source: 'invocationId' };
  return { id: null, source: null };
}

/**
 * 建立本次 execute 的绝对截止时间。params.deadlineMs 为宿主传入的预算/剩余毫秒
 * （若为 >1e12 的纪元时间戳则换算为剩余）。多阶段操作共享同一 deadline.at，
 * 每次桥接调用前重新计算 remaining；到期后禁止继续发起任何调用/写入。
 */
function createDeadline(params, config, now) {
  const raw = params.deadlineMs;
  let budget;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    budget = raw > 1e12 ? raw - now() : raw;
  } else {
    budget = config.bridgeTimeoutMs;
  }
  const cap = Math.min(config.bridgeTimeoutMs, 29000);
  const effective = Math.min(budget, cap);
  const at = now() + effective;
  return {
    at,
    remaining() {
      const left = at - now();
      return left > 0 ? left : 0;
    },
  };
}

/**
 * 统一附加插件维护的输出元数据，禁止桥接返回值覆盖：
 *   - readCalls / writeCalls：按本次实际桥接调用计数；
 *   - 写动作固定带 requiresHostApproval=true 与统一 confirmationNotice（审批要求≠审批结果）；
 *   - operationId / operationDigest：有则来自宿主/插件规范摘要，缺失时 operationId=null；
 *   - hostOperationIdBound 区分是否具备宿主稳定编号（纯预览可为 false）。
 */
function attachExecutionMetadata(result, counts, state) {
  const base = result && typeof result === 'object' ? result : failed('INTERNAL_ERROR', {});
  const summary = isPlainObject(base.outputSummary) ? { ...base.outputSummary } : {};
  summary.readCalls = counts.read;
  summary.writeCalls = counts.write;

  if (state.isWriteAction) {
    const hostOperationId = state.ctx ? state.ctx.hostOperationId : (state.hostOperationId ?? null);
    const digest = state.ctx?.operationDigest ?? null;
    summary.requiresHostApproval = true;
    summary.confirmationNotice = CONFIRMATION_NOTICE;
    summary.operationId = hostOperationId ?? null;
    summary.hostOperationIdBound = Boolean(hostOperationId);
    if (typeof digest === 'string' && digest) summary.operationDigest = digest;
    else delete summary.operationDigest;
  }

  return { ...base, outputSummary: summary };
}

/**
 * @param {object} deps
 * @param {(req:object)=>Promise<object>} deps.bridge 桥接函数（线上由 bridge.js 创建）
 * @param {()=>number} [deps.now]
 */
export function createQzoneHandlers({ bridge, now = () => Date.now() } = {}) {
  if (typeof bridge !== 'function') {
    throw new Error('createQzoneHandlers 需要 bridge 函数');
  }
  const schemas = loadToolSchemas();
  const idempotency = new IdempotencyStore({ now });
  let config = { ...DEFAULTS };

  async function fetchCapabilities(ctx) {
    const res = await ctx.call(OPERATIONS.HEALTH, { probe: 'capabilities' });
    if (res.status !== 'succeeded') return { ok: false, res };
    const raw = isPlainObject(res.outputSummary) ? res.outputSummary : {};
    const present = isPlainObject(raw.audienceGuarantees);
    return {
      ok: true,
      res,
      guaranteesPresent: present,
      guarantees: present ? raw.audienceGuarantees : {},
    };
  }

  function encodeNextPage(summary, seenIds, scope) {
    const declaredHasMore = summary.hasMore === true || summary.has_more === true;
    const nextRaw = summary.nextCursor ?? summary.next_cursor ?? summary.next_start ?? null;
    const hasCursorValue = nextRaw !== null && nextRaw !== undefined && nextRaw !== '';
    const hasMore = declaredHasMore || hasCursorValue;
    if (!hasMore) return { ok: true, hasMore: false, nextCursor: null };
    if (nextRaw === null || nextRaw === undefined || nextRaw === '') {
      return { ok: false, hasMore: true, reason: 'UPSTREAM_NEXT_CURSOR_MISSING', upstreamCursorPresent: false };
    }
    if (!isValidUpstreamCursor(nextRaw)) {
      return { ok: false, hasMore: true, reason: 'UPSTREAM_NEXT_CURSOR_INVALID', upstreamCursorPresent: true };
    }
    const token = encodeCursor(nextRaw, seenIds, scope);
    if (!token) {
      return { ok: false, hasMore: true, reason: 'CURSOR_TOKEN_CAPACITY_EXCEEDED', upstreamCursorPresent: true };
    }
    return { ok: true, hasMore: true, nextCursor: token };
  }

  function paginationIncomplete(page, scope, partialItemCount) {
    const messages = {
      UPSTREAM_NEXT_CURSOR_MISSING: '上游声明还有下一页但未提供下一页位置，已返回结构化异常，不伪造末页。',
      UPSTREAM_NEXT_CURSOR_INVALID: '上游声明的下一页位置类型或长度非法，已返回结构化异常，不伪造末页。',
      CURSOR_TOKEN_CAPACITY_EXCEEDED: '上游分页位置超出游标容量上限（2048 字符），无法编码有效游标，已返回结构化异常而非静默中断。',
    };
    return failed('PAGINATION_INCOMPLETE', {
      reason: page.reason,
      scope,
      hasMore: true,
      nextCursor: null,
      upstreamCursorPresent: page.upstreamCursorPresent === true,
      partialItemCount,
      message: messages[page.reason] ?? '分页游标无法编码，已返回结构化异常。',
    });
  }

  async function handleFeedList(input, ctx) {
    const scope = 'qzone.feed.list';
    let decoded;
    try {
      decoded = decodeCursor(input.cursor, scope);
    } catch {
      return failed('VALIDATION_ERROR', { fields: [{ path: 'cursor', reason: '游标非法、已损坏或作用域不匹配' }] });
    }
    const limit = input.limit ?? config.defaultFeedLimit;
    const res = await ctx.call(OPERATIONS.FEED_LIST, {
      cursor: decoded.upstreamCursor || undefined,
      limit,
    });
    if (res.status !== 'succeeded') return res;

    const summary = res.outputSummary ?? {};
    const normalized = normalizeFeeds(summary.items ?? summary.feeds ?? summary.list ?? []);
    const fresh = normalized.filter((item) => !decoded.seen.has(item.feedId));
    const seen = [...decoded.seen, ...fresh.map((i) => i.feedId)];
    const page = encodeNextPage(summary, seen, scope);
    if (!page.ok) return paginationIncomplete(page, scope, fresh.length);

    return succeeded({
      items: fresh,
      nextCursor: page.nextCursor,
      hasMore: page.hasMore,
      adapter: summary.adapter ?? 'host-bridge',
      ...(summary.notice ? { notice: summary.notice } : {}),
    });
  }

  async function handleCommentsList(input, ctx) {
    const scope = `qzone.comments.list:${input.postId}`;
    let decoded;
    try {
      decoded = decodeCursor(input.cursor, scope);
    } catch {
      return failed('VALIDATION_ERROR', { fields: [{ path: 'cursor', reason: '游标非法、已损坏或作用域不匹配' }] });
    }
    const limit = input.limit ?? config.defaultCommentLimit;
    const res = await ctx.call(OPERATIONS.COMMENTS_LIST, {
      postId: input.postId,
      cursor: decoded.upstreamCursor || undefined,
      limit,
    });
    if (res.status !== 'succeeded') return res;

    const summary = res.outputSummary ?? {};
    const normalized = normalizeComments(summary.items ?? summary.comments ?? summary.list ?? [], input.postId);
    // 跨页去重：过滤掉窗口内已返回过的评论 ID；窗口容量策略见 lib/cursor.js 与文档。
    const items = normalized.filter((c) => !decoded.seen.has(c.commentId));
    const availability = ['embedded', 'partial', 'not_embedded', 'unknown'].includes(summary.availability)
      ? summary.availability
      : (items.length > 0 ? 'embedded' : 'unknown');
    const seen = [...decoded.seen, ...items.map((i) => i.commentId)];
    const page = encodeNextPage(summary, seen, scope);
    if (!page.ok) return paginationIncomplete(page, scope, items.length);

    return succeeded({
      postId: input.postId,
      items,
      nextCursor: page.nextCursor,
      hasMore: page.hasMore,
      availability,
      adapter: summary.adapter ?? 'host-bridge',
      ...(summary.notice ? { notice: summary.notice } : {}),
    });
  }

  async function handleLike(input, ctx) {
    const businessArgs = { postId: input.postId };
    const digest = computeOperationDigest('qzone.post.like', businessArgs);
    ctx.operationDigest = digest;

    const conflictFrom = (pre) => ({
      ...pre.result,
      outputSummary: { ...(pre.result.outputSummary ?? {}), operationDigest: digest },
    });
    const wrapLikeResult = (result, replayed) => {
      const summary = isPlainObject(result?.outputSummary) ? result.outputSummary : {};
      if (result?.status !== 'succeeded') {
        return {
          ...result,
          outputSummary: {
            ...summary,
            operationDigest: digest,
            ...(replayed ? { replayed: true } : {}),
          },
        };
      }
      const out = summary;
      return succeeded({
        ...out,
        postId: input.postId,
        liked: out.liked ?? true,
        changed: replayed ? false : (out.changed ?? true),
        requiresConfirmation: false,
        operationId: ctx.hostOperationId,
        operationDigest: digest,
        ...(replayed ? { changed: false, replayed: true } : {}),
      });
    };

    // 首次有效预览在返回前绑定；确认写入在进入任何预检前原子预留，确保并发下不会绑定两份摘要。
    if (ctx.hostOperationId) {
      const pre = input.confirm === true
        ? idempotency.reserve(ctx.operationId, digest)
        : idempotency.precheck(ctx.operationId, digest);
      if (pre.type === 'conflict') return conflictFrom(pre);
      if (input.confirm === true) {
        if (pre.type === 'completed') return wrapLikeResult(pre.result, true);
        if (pre.type === 'inflight') {
          const awaited = await pre.promise;
          return wrapLikeResult(awaited, true);
        }
      }
    }

    const statusRes = await ctx.call(OPERATIONS.LIKE_STATUS, { postId: input.postId });
    if (statusRes.status !== 'succeeded') return { ...statusRes, outputSummary: { ...statusRes.outputSummary, operationDigest: digest } };

    const statusSummary = statusRes.outputSummary ?? {};
    let liked = typeof statusSummary.liked === 'boolean' ? statusSummary.liked : null;
    if (liked === null) {
      const derived = deriveLikeStatus(statusSummary, statusSummary.selfUin);
      liked = derived.liked;
      if (liked === null) {
        return failed('LIKE_STATE_UNKNOWN', {
          postId: input.postId,
          reason: derived.reason,
          availability: derived.availability ?? null,
          operationDigest: digest,
          message: '无法确认当前点赞状态（评论/点赞列表可能未内嵌或不完整），为避免重复切换未执行写入。',
        });
      }
    }

    if (liked === true) {
      if (input.confirm !== true && ctx.hostOperationId) {
        const reserved = idempotency.reserve(ctx.operationId, digest);
        if (reserved.type === 'conflict') return conflictFrom(reserved);
      }
      return succeeded({
        postId: input.postId,
        liked: true,
        changed: false,
        requiresConfirmation: false,
        operationId: ctx.hostOperationId,
        operationDigest: digest,
        notice: '当前已点赞，未重复提交。',
      });
    }

    const preview = {
      action: 'qzone.post.like',
      postId: input.postId,
      currentLiked: false,
      intendedWrite: 'like',
      operationDigest: digest,
    };
    if (input.confirm !== true) {
      if (ctx.hostOperationId) {
        const reserved = idempotency.reserve(ctx.operationId, digest);
        if (reserved.type === 'conflict') return conflictFrom(reserved);
      }
      return succeeded({
        postId: input.postId,
        liked: false,
        changed: false,
        requiresConfirmation: true,
        confirmed: false,
        requiresHostApproval: true,
        confirmationNotice: CONFIRMATION_NOTICE,
        preview,
        operationId: ctx.hostOperationId,
        operationDigest: digest,
      });
    }

    const result = await idempotency.run(ctx.operationId, digest, async () => ctx.call(OPERATIONS.LIKE, { postId: input.postId }));
    return wrapLikeResult(result, result.replayed === true);
  }

  async function handleCommentCreate(input, ctx) {
    const parentId = input.parentId ?? null;
    const businessArgs = { postId: input.postId, parentId, text: input.text };
    const digest = computeOperationDigest('qzone.comment.create', businessArgs);
    ctx.operationDigest = digest;

    const conflictFrom = (pre) => ({
      ...pre.result,
      outputSummary: { ...(pre.result.outputSummary ?? {}), operationDigest: digest },
    });
    const wrapCommentResult = (result, replayed) => {
      const summary = isPlainObject(result?.outputSummary) ? result.outputSummary : {};
      if (result?.status !== 'succeeded') {
        return {
          ...result,
          outputSummary: {
            ...summary,
            operationDigest: digest,
            ...(replayed ? { replayed: true } : {}),
          },
        };
      }
      const out = summary;
      const commentId = out.commentId ?? null;
      return succeeded({
        ...out,
        postId: input.postId,
        parentId,
        commentId,
        idExtracted: typeof commentId === 'string' && commentId.length > 0,
        requiresConfirmation: false,
        operationId: ctx.hostOperationId,
        operationDigest: digest,
        replayed: replayed === true || out.replayed === true,
      });
    };

    if (ctx.hostOperationId) {
      const pre = input.confirm === true
        ? idempotency.reserve(ctx.operationId, digest)
        : idempotency.precheck(ctx.operationId, digest);
      if (pre.type === 'conflict') return conflictFrom(pre);
    }

    const preview = {
      action: 'qzone.comment.create',
      postId: input.postId,
      parentId,
      text: input.text,
      textLength: input.text.length,
      operationDigest: digest,
    };
    if (input.confirm !== true) {
      if (ctx.hostOperationId) {
        const reserved = idempotency.reserve(ctx.operationId, digest);
        if (reserved.type === 'conflict') return conflictFrom(reserved);
      }
      return succeeded({
        postId: input.postId,
        parentId,
        commentId: null,
        requiresConfirmation: true,
        confirmed: false,
        requiresHostApproval: true,
        confirmationNotice: CONFIRMATION_NOTICE,
        preview,
        operationId: ctx.hostOperationId,
        operationDigest: digest,
      });
    }

    const result = await idempotency.run(ctx.operationId, digest, async () => ctx.call(OPERATIONS.COMMENT_CREATE, businessArgs));
    return wrapCommentResult(result, result.replayed === true);
  }

  async function handlePostCreate(input, ctx) {
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    const mediaIds = Array.isArray(input.mediaIds) ? [...input.mediaIds] : [];
    if (!text && mediaIds.length === 0) {
      return failed('VALIDATION_ERROR', {
        fields: [{ path: 'text', reason: '文本与图片至少提供一项' }],
      });
    }

    const businessArgs = { text, mediaIds, audience: input.audience };
    const digest = computeOperationDigest('qzone.post.create', businessArgs);
    ctx.operationDigest = digest;

    const conflictFrom = (pre) => ({
      ...pre.result,
      outputSummary: { ...(pre.result.outputSummary ?? {}), operationDigest: digest },
    });
    const wrapPostResult = (result, replayed) => {
      const summary = isPlainObject(result?.outputSummary) ? result.outputSummary : {};
      if (result?.status !== 'succeeded') {
        return {
          ...result,
          outputSummary: {
            ...summary,
            operationDigest: digest,
            ...(replayed ? { replayed: true } : {}),
          },
        };
      }
      const out = summary;
      return succeeded({
        ...out,
        audience: input.audience,
        mediaCount: mediaIds.length,
        feedId: out.feedId ?? out.tid ?? null,
        requiresConfirmation: false,
        operationId: ctx.hostOperationId,
        operationDigest: digest,
        ...(replayed ? { replayed: true } : {}),
      });
    };

    // 已确认写入先原子预留/检查绑定，冲突立即返回，不先做能力探测；
    // 已完成或结果未知的重放不再次探测/写入（尤其禁止对 unknown 盲目重试）。
    if (ctx.hostOperationId) {
      const pre = input.confirm === true
        ? idempotency.reserve(ctx.operationId, digest)
        : idempotency.precheck(ctx.operationId, digest);
      if (pre.type === 'conflict') return conflictFrom(pre);
      if (input.confirm === true) {
        if (pre.type === 'completed') return wrapPostResult(pre.result, true);
        if (pre.type === 'inflight') {
          const awaited = await pre.promise;
          return wrapPostResult(awaited, true);
        }
      }
    }

    // 逐项验证当前可见范围是否有桥接能力明确保障；任何探测异常统一
    // AUDIENCE_NOT_GUARANTEED + causeCode，预算耗尽优先 DEADLINE_EXCEEDED，均零写入。
    const cap = await fetchCapabilities(ctx);
    if (!cap.ok) {
      if (cap.res.errorCode === 'DEADLINE_EXCEEDED' || ctx.deadline.remaining() <= 0) {
        return failed('DEADLINE_EXCEEDED', {
          audience: input.audience,
          operationDigest: digest,
          message: '执行截止时间已用尽（可见范围探测阶段），未继续预览或发布。',
        });
      }
      const causeCode = typeof cap.res.errorCode === 'string' && /^(UPSTREAM_(TIMEOUT|UNAVAILABLE|AUTH_EXPIRED|RATE_LIMITED|BAD_RESPONSE)|BRIDGE_(BAD_RESPONSE|NOT_CONFIGURED|TIMEOUT)|POLICY_DENIED|PROVIDER_TIMEOUT)$/.test(cap.res.errorCode)
        ? cap.res.errorCode
        : 'CAPABILITY_PROBE_FAILED';
      return failed('AUDIENCE_NOT_GUARANTEED', {
        audience: input.audience,
        supported: false,
        causeCode,
        probeStatus: cap.res.status ?? 'failed',
        operationDigest: digest,
        message: `无法完成可见范围能力探测（causeCode=${causeCode}），已阻止发布；不得静默降级为其它可见范围。`,
      });
    }
    if (ctx.deadline.remaining() <= 0) {
      return failed('DEADLINE_EXCEEDED', {
        audience: input.audience,
        operationDigest: digest,
        message: '执行截止时间已用尽（能力探测后），未继续预览或发布。',
      });
    }
    if (!cap.guaranteesPresent || !Object.prototype.hasOwnProperty.call(cap.guarantees, input.audience)) {
      return failed('AUDIENCE_NOT_GUARANTEED', {
        audience: input.audience,
        supported: false,
        causeCode: 'AUDIENCE_GUARANTEE_MISSING',
        operationDigest: digest,
        message: `桥接能力未返回 ${input.audience}（${AUDIENCE_LABELS[input.audience] ?? input.audience}）的可见范围保障字段，已阻止发布；不得静默降级。`,
      });
    }
    if (cap.guarantees[input.audience] !== true) {
      const value = cap.guarantees[input.audience];
      const causeCode = typeof value === 'boolean' ? 'AUDIENCE_UNSUPPORTED' : 'AUDIENCE_GUARANTEE_INVALID';
      return failed('AUDIENCE_NOT_GUARANTEED', {
        audience: input.audience,
        supported: false,
        causeCode,
        operationDigest: digest,
        message: `当前桥接能力未明确保证 ${input.audience}（${AUDIENCE_LABELS[input.audience] ?? input.audience}）的映射与实际可见范围，已阻止发布；不得静默降级为其它可见范围。`,
      });
    }

    const preview = {
      action: 'qzone.post.create',
      audience: input.audience,
      audienceLabel: AUDIENCE_LABELS[input.audience] ?? input.audience,
      text,
      textLength: text.length,
      mediaIds,
      images: mediaIds.map((mediaId, index) => ({ index, mediaId })),
      mediaCount: mediaIds.length,
      mediaScope: 'single_call_authorization_only',
      operationDigest: digest,
    };
    if (input.confirm !== true) {
      if (ctx.hostOperationId) {
        const reserved = idempotency.reserve(ctx.operationId, digest);
        if (reserved.type === 'conflict') return conflictFrom(reserved);
      }
      return succeeded({
        audience: input.audience,
        mediaCount: mediaIds.length,
        feedId: null,
        requiresConfirmation: true,
        confirmed: false,
        requiresHostApproval: true,
        confirmationNotice: CONFIRMATION_NOTICE,
        preview,
        operationId: ctx.hostOperationId,
        operationDigest: digest,
      });
    }

    const result = await idempotency.run(ctx.operationId, digest, async () => ctx.call(OPERATIONS.POST_CREATE, businessArgs));
    return wrapPostResult(result, result.replayed === true);
  }

  async function executeInternal(params, counts, state) {
    const resolved = resolveActionKind(params);
    if (resolved.error) return resolved.error;
    const action = resolved.action;
    state.action = action;
    state.isWriteAction = WRITE_ACTIONS.has(action);

    state.hostOperationId = resolveHostOperationId(params).id;
    const extracted = extractInput(action, params);
    if (extracted.error) return extracted.error;

    const schema = schemas.get(action) ?? {
      type: 'object',
      properties: {
        cursor: { type: 'string' },
        limit: { type: 'integer' },
        postId: { type: 'string' },
        parentId: { type: 'string' },
        text: { type: 'string' },
        mediaIds: { type: 'array' },
        audience: { type: 'string' },
        confirm: { type: 'boolean' },
      },
      additionalProperties: false,
    };
    const checked = validateInput(extracted.input, schema);
    if (!checked.valid) {
      return failed('VALIDATION_ERROR', { fields: checked.errors });
    }
    const input = checked.value;
    const isWriteAction = WRITE_ACTIONS.has(action);
    const hostId = resolveHostOperationId(params);
    state.hostOperationId = hostId.id;

    // 真实写入（confirm=true）必须使用宿主提供的稳定编号，缺失时拒绝；
    // 纯预览允许无稳定编号，但仅作只读预览，不保存绑定、不构成审批或执行授权。
    if (isWriteAction && !hostId.id && input.confirm === true) {
      return failed('MISSING_OPERATION_ID', {
        action,
        message: '真实写入必须由宿主在顶层提供稳定 operationId（或宿主 invocationId）；缺失时已拒绝执行，不生成随机替代编号。',
      });
    }

    const operationId = hostId.id
      ?? `read-${action}-${now().toString(36)}-${++ephemeralReadSeq}`;
    const deadline = createDeadline(params, config, now);

    const ctx = {
      action,
      operationId,
      hostOperationId: hostId.id,
      operationIdSource: hostId.source,
      operationDigest: null,
      deadline,
      context: isPlainObject(params.context) ? params.context : {},
      async call(operation, callInput) {
        const isWriteCall = WRITE_OPERATIONS.has(operation);
        let callOperationId;
        if (isWriteCall) {
          callOperationId = ctx.operationId;
        } else if (operation === OPERATIONS.HEALTH) {
          callOperationId = `${ctx.operationId}:health`;
        } else if (operation === OPERATIONS.LIKE_STATUS) {
          callOperationId = `${ctx.operationId}:status`;
        } else {
          callOperationId = ctx.operationId;
        }

        const remaining = deadline.remaining();
        if (remaining <= 0) {
          return failed('DEADLINE_EXCEEDED', {
            operation,
            operationId: callOperationId,
            message: '执行截止时间已用尽，未发起桥接调用。',
          });
        }

        if (isWriteCall) {
          state.writeDispatched = true;
          counts.write += 1;
        } else {
          counts.read += 1;
        }
        return bridge({
          operation,
          input: callInput,
          operationId: callOperationId,
          ...(isWriteCall && ctx.operationDigest ? { operationDigest: ctx.operationDigest } : {}),
          deadlineMs: remaining,
        });
      },
    };
    state.ctx = ctx;

    if (deadline.remaining() <= 0) {
      return failed('DEADLINE_EXCEEDED', {
        action,
        operationId,
        message: '执行截止时间已用尽，未执行任何桥接调用。',
      });
    }

    switch (action) {
      case 'qzone.feed.list':
        return handleFeedList(input, ctx);
      case 'qzone.comments.list':
        return handleCommentsList(input, ctx);
      case 'qzone.post.like':
        return handleLike(input, ctx);
      case 'qzone.comment.create':
        return handleCommentCreate(input, ctx);
      case 'qzone.post.create':
        return handlePostCreate(input, ctx);
      default:
        return failed('UNKNOWN_METHOD', { allowed: ACTIONS });
    }
  }

  const handlers = {
    async initialize(params = {}) {
      if (params.config) config = applyConfig(params.config);
      return {
        protocolVersion: 1,
        apiVersion: '1',
        pluginId: 'pilgrim-qzone',
        version: PLUGIN_VERSION,
      };
    },

    async configure(params = {}) {
      // 宿主可能传 {config} 或直接传配置对象。
      const next = applyConfig(params.config ?? params);
      config = next;
      return { ok: true, config: next };
    },

    async health() {
      try {
        const res = await bridge({
          operation: OPERATIONS.HEALTH,
          input: {},
          operationId: `health-${now()}`,
          deadlineMs: Math.min(4000, config.bridgeTimeoutMs),
        });
        if (res.status === 'succeeded') {
          return { status: 'ok', adapter: 'host-bridge', ...(res.outputSummary ?? {}) };
        }
        return {
          status: 'degraded',
          adapter: 'host-bridge',
          errorCode: res.errorCode ?? 'BRIDGE_UNAVAILABLE',
          checkedAt: new Date(now()).toISOString(),
        };
      } catch (err) {
        return {
          status: 'error',
          adapter: 'host-bridge',
          errorCode: 'BRIDGE_UNAVAILABLE',
          message: err instanceof Error ? err.message.slice(0, 160) : 'health failed',
          checkedAt: new Date(now()).toISOString(),
        };
      }
    },

    async execute(params = {}) {
      const counts = { read: 0, write: 0 };
      const state = {
        writeDispatched: false,
        action: null,
        isWriteAction: false,
        hostOperationId: null,
        ctx: null,
      };
      let result;
      try {
        result = await executeInternal(params, counts, state);
      } catch (err) {
        // 插件进程不能因业务异常崩溃。写请求可能已发出时按“结果未知”处理，禁止盲目重试；
        // 其余（参数/本地解析/读路径）为确定失败。
        const message = err instanceof Error ? err.message.slice(0, 200) : String(err);
        if (err?.code === 'INVALID_CURSOR') {
          result = failed('VALIDATION_ERROR', { fields: [{ path: 'cursor', reason: '游标非法或已损坏' }] });
        } else if (state.writeDispatched) {
          result = unknownOutcome('WRITE_OUTCOME_UNCERTAIN', { message, outcomeUnknown: true });
        } else {
          result = failed('INTERNAL_ERROR', { message });
        }
      }
      return attachExecutionMetadata(result, counts, state);
    },

    async shutdown() {
      return { ok: true };
    },
  };

  return handlers;
}
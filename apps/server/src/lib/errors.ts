import type { ErrorCode } from '@pilgrim/contracts';

const STATUS_BY_CODE: Record<ErrorCode, number> = {
  VALIDATION_ERROR: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  CONSENT_REQUIRED: 403,
  VERSION_CONFLICT: 409,
  IDEMPOTENCY_CONFLICT: 409,
  RATE_LIMITED: 429,
  PROVIDER_TIMEOUT: 504,
  PROVIDER_UNAVAILABLE: 502,
  POLICY_DENIED: 403,
  RESOURCE_BUDGET_EXCEEDED: 429,
  EXPIRED: 410,
  NOT_FOUND: 404,
  INTERNAL_ERROR: 500,
  CONNECTION_NOT_FOUND: 404,
  CONNECTION_IN_USE: 409,
  CONNECTION_DISABLED: 409,
  CAPABILITY_NOT_FOUND: 404,
  CAPABILITY_INPUT_INVALID: 400,
  CAPABILITY_OUTPUT_INVALID: 502,
  ROUTE_NOT_CONFIGURED: 409,
  ROUTE_IN_USE: 409,
  ROUTE_IS_DEFAULT: 409,
  PLUGIN_NOT_ALLOWED: 403,
  PLUGIN_NOT_FOUND: 404,
  PLUGIN_ALREADY_EXISTS: 409,
  PLUGIN_INSTALL_INVALID: 400,
  CHARACTER_PACK_INVALID: 400,
  PLUGIN_IN_USE: 409,
  MEDIA_NOT_FOUND: 404,
  MEDIA_TOO_LARGE: 413,
  MEDIA_UNSUPPORTED: 415,
  SOURCE_NOT_FOUND: 404,
  KNOWLEDGE_NOT_FOUND: 404,
  KNOWLEDGE_INVALID_TRANSITION: 409,
  CHANNEL_NOT_FOUND: 404,
  CHANNEL_USER_UNBOUND: 403,
  UNKNOWN_EXTERNAL_OUTCOME: 504,
  PLUGIN_UNHEALTHY: 503,
  CAPABILITY_CANCELLED: 499,
  BUDGET_EXCEEDED: 429,
  PRICE_NOT_CONFIGURED: 409,
  PROVIDER_INVALID_OUTPUT: 502,
  CANNOT_CALL: 403,
  PARTNER_REQUIRED: 409,
  AGENT_NOT_FOUND: 404,
  AGENT_NAME_CONFLICT: 409,
  AGENT_LIMIT_REACHED: 409,
  AGENT_ARCHIVED: 409,
  AGENT_BOUND_TO_CHANNEL: 409,
  PERSONA_VERSION_IN_USE: 409,
  PERSONA_VERSION_ARCHIVED: 409,
  PERSONA_VERSION_REFERENCED: 409,
  MEMORY_NOT_EDITABLE: 409,
  MEMORY_DUPLICATE: 409,
  RESEARCH_INVALID_STATE: 409,
  RESEARCH_DEADLINE_EXCEEDED: 409,
  RESEARCH_BUDGET_EXHAUSTED: 409,
  PREFERENCE_NOT_FOUND: 404,
  PREFERENCE_VERSION_CONFLICT: 409,
  PREFERENCE_EXPLICIT_PROTECTED: 409,
  PREFERENCE_INVALID_STATE: 409,
  PREFERENCE_SOURCE_INVALID: 409,
  CONTACT_CONTROL_NOT_FOUND: 404,
  CONTACT_CONTROL_INVALID: 400,
  CONTACT_CONTROL_SOURCE_INVALID: 422,
  CONTACT_CONTROL_TOPIC_MISMATCH: 422,
  MEDIA_CAPTURE_INVALID: 422,
  MEDIA_CLAIM_INVALID: 422,
  MEDIA_SESSION_NOT_FOUND: 404,
  MEDIA_SESSION_CONFLICT: 409,
  MEDIA_SESSION_TERMINAL: 409,
  MEDIA_SESSION_OLD_EPOCH: 409,
  MEDIA_SESSION_OUT_OF_ORDER: 409,
  MEDIA_SESSION_PROCESSING: 409,
  MEDIA_SESSION_LIMIT: 413,
  MEDIA_SESSION_INVALID_ACTION: 409,
  DEVICE_SIMULATOR_NOT_FOUND: 404,
  DEVICE_SIMULATOR_INVALID: 422,
  DEVICE_SIMULATOR_CONFLICT: 409,
  PROXY_UNAVAILABLE: 502,
};

export interface AppErrorOptions {
  retryable?: boolean;
  details?: unknown;
  cause?: unknown;
}

/** 统一业务异常；路由错误处理器据此输出标准错误体。 */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly httpStatus: number;
  readonly retryable: boolean;
  readonly details?: unknown;

  constructor(code: ErrorCode, message: string, opts: AppErrorOptions = {}) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.httpStatus = STATUS_BY_CODE[code] ?? 500;
    this.retryable = opts.retryable ?? false;
    this.details = opts.details;
    if (opts.cause !== undefined) {
      (this as { cause?: unknown }).cause = opts.cause;
    }
  }

  static validation(message = '请求参数校验失败', details?: unknown) {
    return new AppError('VALIDATION_ERROR', message, { details });
  }
  static unauthenticated(message = '未登录或会话已过期') {
    return new AppError('UNAUTHENTICATED', message);
  }
  static forbidden(message = '没有执行该操作的权限') {
    return new AppError('FORBIDDEN', message);
  }
  static notFound(message = '资源不存在') {
    return new AppError('NOT_FOUND', message);
  }
  static conflict(code: ErrorCode, message: string, details?: unknown) {
    return new AppError(code, message, { details });
  }
}

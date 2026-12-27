// 统一 ActionResult 构造。宿主 executeWithInstance 仅接受
// succeeded / failed / unknown_external_outcome 三种 status。

export function succeeded(outputSummary = {}) {
  return { status: 'succeeded', outputSummary };
}

export function failed(errorCode, outputSummary = {}) {
  return { status: 'failed', errorCode, outputSummary: { ok: false, ...outputSummary } };
}

/**
 * 写入请求已发出但无法确认远端结果（超时/连接中断/响应解析失败）。
 * 禁止自动盲重试；应由宿主按同一 operationId 查远端或由幂等存储重放。
 */
export function unknownOutcome(errorCode, outputSummary = {}) {
  return {
    status: 'unknown_external_outcome',
    errorCode,
    outputSummary: { ok: false, outcomeUnknown: true, ...outputSummary },
  };
}

/** 把桥接/宿主异常映射为 Q 插件稳定错误码。 */
export function mapBridgeError(err, operation) {
  const code = String(err?.code ?? err?.errorCode ?? '').toUpperCase();
  const message = err instanceof Error ? err.message : String(err ?? '桥接调用失败');

  if (code === 'BRIDGE_NOT_CONFIGURED' || code === 'CAPABILITY_NOT_BOUND' || code === 'CAPABILITY_NOT_CONFIGURED') {
    return { errorCode: 'BRIDGE_NOT_CONFIGURED', retryable: false, message: '宿主尚未绑定 QQ 空间受控桥接能力（op.qzone.bridge）。' };
  }
  if (code === 'POLICY_DENIED' || code === 'PERMISSION_DENIED' || code === 'CAPABILITY_DENIED' || code === 'APPROVAL_REQUIRED') {
    return { errorCode: 'BRIDGE_DENIED', retryable: false, message: '宿主权限门或桥接路由拒绝了本次调用（可能已撤权/未审批）。' };
  }
  if (code === 'UPSTREAM_AUTH_EXPIRED' || code === 'QZONE_AUTH_EXPIRED' || code === 'AUTH_ERROR' || code === 'SESSION_EXPIRED') {
    return { errorCode: 'UPSTREAM_AUTH_EXPIRED', retryable: false, message: 'QQ 空间登录态失效，需要管理员在独立桥接服务侧重新登录；插件不接收 Cookie。' };
  }
  if (code === 'UPSTREAM_RATE_LIMITED' || code === 'RATE_LIMITED') {
    return { errorCode: 'UPSTREAM_RATE_LIMITED', retryable: true, message: 'QQ 空间接口限流，请稍后由宿主调度重试。' };
  }
  if (code === 'UPSTREAM_NOT_SUPPORTED' || code === 'NOT_SUPPORTED' || code === 'CAPABILITY_UNSUPPORTED') {
    return { errorCode: 'UPSTREAM_NOT_SUPPORTED', retryable: false, message: '当前部署的 onebot-qzone 版本不支持该操作或该对象类型。' };
  }
  if (code === 'LIKE_STATE_UNKNOWN') {
    return { errorCode: 'LIKE_STATE_UNKNOWN', retryable: false, message: '无法确认当前点赞状态，为避免重复切换未执行点赞。' };
  }
  if (code === 'MEDIA_NOT_AUTHORIZED' || code === 'MEDIA_NOT_FOUND' || code === 'MEDIA_EXPIRED') {
    return { errorCode: 'MEDIA_NOT_AUTHORIZED', retryable: false, message: '图片不存在、已过期或未在本次调用中授权。' };
  }
  if (code === 'DEADLINE_EXCEEDED' || code === 'PLUGIN_TIMEOUT' || code === 'PROVIDER_TIMEOUT' || code === 'TIMEOUT' || code === 'ETIMEDOUT') {
    // 读操作超时是确定失败；写操作超时由调用方按是否已发出请求决定 unknown。
    return { errorCode: 'UPSTREAM_TIMEOUT', retryable: true, message: `${operation} 超过截止时间。` };
  }
  if (code === 'UPSTREAM_BAD_RESPONSE' || code === 'PARSE_ERROR') {
    return { errorCode: 'UPSTREAM_BAD_RESPONSE', retryable: false, message: '上游返回了无法解析的内容（可能是风控页/空响应/异常 JSON）。' };
  }
  if (code === 'UPSTREAM_UNAVAILABLE' || code === 'NETWORK_ERROR' || code === 'ECONNRESET' || code === 'ECONNREFUSED') {
    return { errorCode: 'UPSTREAM_UNAVAILABLE', retryable: true, message: 'QQ 空间桥接服务或上游网络不可用。' };
  }
  return { errorCode: 'BRIDGE_CALL_FAILED', retryable: false, message: `${operation} 桥接调用失败：${message.slice(0, 200)}` };
}

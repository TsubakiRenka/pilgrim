/** 可独立测试的摄影画面观察处理核心；所有外部访问都经宿主回调。 */
function mapHostError(err, stage) {
  const code = String(err?.code ?? '');
  if (code === 'CONSENT_REQUIRED') return { code: 'CONSENT_REQUIRED', message: '缺少视觉处理同意，请先在授权页允许后再试。' };
  if (code === 'MEDIA_NOT_FOUND' || code === 'MEDIA_EXPIRED') return { code: 'MEDIA_UNAVAILABLE', message: '媒体不存在、已过期或无权读取。' };
  if (code === 'BUDGET_EXCEEDED' || code === 'PRICE_NOT_CONFIGURED' || code === 'QUOTA_EXCEEDED') {
    return { code: 'QUOTA_EXCEEDED', message: '视觉能力额度不足或未配置价格，未发出付费调用。' };
  }
  if (code === 'CAPABILITY_TIMEOUT' || code === 'PLUGIN_TIMEOUT' || code === 'TIMEOUT' || code === 'ABORTED') {
    return { code: 'TIMEOUT', message: '视觉能力调用超时，结果未知，请勿重复计费重试。' };
  }
  if (code === 'CAPABILITY_NOT_BOUND' || code === 'CAPABILITY_NOT_CONFIGURED') {
    return { code: 'CAPABILITY_NOT_BOUND', message: '未绑定可用的视觉能力路由。' };
  }
  return { code: code || 'PROVIDER_UNAVAILABLE', message: `${stage}失败：${err?.message ?? String(err)}` };
}

export async function processPhotoNote(params, host) {
  const mediaRef = params?.mediaRef ?? params?.input?.media?.find((m) => String(m.mimeType ?? '').startsWith('image/'));
  if (!mediaRef?.mediaId) {
    return { error: { code: 'VALIDATION_ERROR', message: '需要一张通过宿主授权的图片媒体（mediaId）。' } };
  }
  let config;
  try {
    config = await host.configGet();
  } catch {
    config = {};
  }
  const language = typeof config?.language === 'string' ? config.language : typeof params?.config?.language === 'string' ? params.config.language : 'zh-CN';
  let media;
  try {
    media = await host.mediaGet(mediaRef.mediaId);
  } catch (err) {
    return { error: mapHostError(err, '读取媒体') };
  }
  if (!media?.dataBase64) {
    return { error: { code: 'MEDIA_UNAVAILABLE', message: '媒体内容为空、失效或无权读取。' } };
  }
  let result;
  try {
    result = await host.capabilitiesCall(
      'vision.analyze',
      {
        mediaId: mediaRef.mediaId,
        imageBase64: media.dataBase64,
        mimeType: media.mimeType ?? mediaRef.mimeType ?? 'image/png',
        prompt: `请只描述画面可见内容，用${language}输出一段简洁观察；不要推测人物身份、地点真名或画面外事实。`,
        language,
      },
      { timeoutMs: Math.min(Number(params?.deadlineMs ?? 25000), 28000) },
    );
  } catch (err) {
    return { error: mapHostError(err, '视觉分析') };
  }
  const body = result?.result && typeof result.result === 'object' ? result.result : result;
  const content = typeof body?.content === 'string' ? body.content.trim() : '';
  if (!content) {
    return { error: { code: 'CAPABILITY_OUTPUT_INVALID', message: '视觉能力未返回有效的中文观察。' } };
  }
  return {
    content,
    observationType: 'photo_visible_observation',
    model: typeof body?.model === 'string' ? body.model : null,
    // 宿主会再次重写 provenance；插件始终自报模型推断，绝不冒充用户事实。
    provenance: 'inference',
    epistemicStatus: 'inferred',
    sourceRef: mediaRef.mediaId,
    usage: body?.usage ?? null,
  };
}
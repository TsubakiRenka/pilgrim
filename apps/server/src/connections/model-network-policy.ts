import { AppError } from '../lib/errors.js';
import { buildLocalNetworkPolicy, type LocalNetworkPolicy } from '../policy/local-network.js';

/**
 * 判断连接数据策略是否满足访问本机/私网模型端点的唯一授权条件。
 * 必须是管理员配置连接上的 local_only + allowPrivateNetwork=true，缺一即走默认公网 SSRF 策略。
 */
export function isExplicitLocalModelConnection(dataPolicy: Record<string, unknown> | null | undefined): boolean {
  return dataPolicy?.processingLocation === 'local_only' && dataPolicy?.allowPrivateNetwork === true;
}

/** 拼接 OpenAI 兼容端点，保持与旧 llm/gateway endpoint() 完全一致的规则。 */
export function modelEndpointUrl(baseUrl: string, suffix: string): string {
  const base = String(baseUrl ?? '').replace(/\/+$/, '');
  if (!base) throw AppError.validation('模型连接 Base URL 未配置');
  if (suffix && base.endsWith(suffix)) return base;
  return `${base}${suffix ?? ''}`;
}

/**
 * 仅当连接显式授权 local_only 时，为“本次实际请求 URL”生成绑定 origin+精确路径的本地网络策略。
 * 每次调用都从当前连接记录/解密后的 provider 重新生成，配置撤权或变更后旧授权立即失效。
 */
export function localNetworkPolicyForUrl(
  rawUrl: string,
  dataPolicy: Record<string, unknown> | null | undefined,
  opts: { allowQuery?: boolean } = {},
): LocalNetworkPolicy | undefined {
  if (!isExplicitLocalModelConnection(dataPolicy)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw AppError.validation('URL 格式不正确');
  }
  const allowQuery = opts.allowQuery === true || parsed.search.length > 0;
  return buildLocalNetworkPolicy(rawUrl, { allowedPaths: [parsed.pathname], allowQuery });
}
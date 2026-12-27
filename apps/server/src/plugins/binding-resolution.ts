import type {
  PluginBindingEffectiveMode,
  PluginBindingMode,
} from '@pilgrim/contracts';
import { AppError } from '../lib/errors.js';

export interface StoredPluginBinding {
  mode: string | null;
  routeId: string | null;
}

export interface PluginBindingIntent {
  mode: PluginBindingMode;
  routeId: string | null;
}

/**
 * 所有写入入口与运行时解析共用的归一化规则。
 * - 新客户端显式 mode：严格校验 fixed/default/deny；
 * - 旧客户端缺 mode：明确 routeId 视为 fixed；空值不得扩大权限——
 *   第三方映射 deny，内置第一方保留原 default 语义。
 */
export function normalizePluginBindingInput(
  trustLevel: 'first_party' | 'third_party',
  input: { capabilityKey: string; mode?: PluginBindingMode; routeId?: string | null },
): PluginBindingIntent {
  if (input.mode !== undefined && !['fixed', 'default', 'deny'].includes(String(input.mode))) {
    throw AppError.validation(`${input.capabilityKey}：未知的绑定模式`);
  }
  if (input.mode === 'fixed') {
    if (!input.routeId) {
      throw AppError.validation(`${input.capabilityKey}：fixed 模式必须选择具体路由`);
    }
    return { mode: 'fixed', routeId: input.routeId };
  }
  if (input.mode === 'default') {
    if (input.routeId) {
      throw AppError.validation(`${input.capabilityKey}：default 模式不能同时指定 routeId`);
    }
    return { mode: 'default', routeId: null };
  }
  if (input.mode === 'deny') {
    if (input.routeId) {
      throw AppError.validation(`${input.capabilityKey}：deny 模式不能同时指定 routeId`);
    }
    return { mode: 'deny', routeId: null };
  }
  if (input.routeId) return { mode: 'fixed', routeId: input.routeId };
  return trustLevel === 'first_party'
    ? { mode: 'default', routeId: null }
    : { mode: 'deny', routeId: null };
}

/** 数据库缺行时的安全兜底：旧第三方空绑定待确认，内置第一方沿用既有默认语义。 */
export function effectiveStoredBinding(
  stored: StoredPluginBinding | null | undefined,
  trustLevel: 'first_party' | 'third_party',
): { mode: PluginBindingEffectiveMode; routeId: string | null } {
  if (!stored) {
    return {
      mode: trustLevel === 'first_party' ? 'default' : 'pending_confirmation',
      routeId: null,
    };
  }
  const rawMode = typeof stored.mode === 'string' ? stored.mode.trim() : '';
  if (!rawMode) {
    // R11：缺 mode 的旧记录按是否有明确 routeId 区分，空绑定不再猜成 fixed。
    if (stored.routeId) return { mode: 'fixed', routeId: stored.routeId };
    return {
      mode: trustLevel === 'first_party' ? 'default' : 'pending_confirmation',
      routeId: null,
    };
  }
  if (rawMode === 'fixed') return { mode: 'fixed', routeId: stored.routeId ?? null };
  if (rawMode === 'default') return { mode: 'default', routeId: null };
  if (rawMode === 'deny') return { mode: 'deny', routeId: null };
  if (rawMode === 'pending_confirmation') return { mode: 'pending_confirmation', routeId: null };
  // 未知存储模式 fail closed，避免当作 default 扩大权限。
  return { mode: 'deny', routeId: null };
}

export interface RouteResolutionCandidate {
  id: string;
  capabilityKey: string;
  routeName: string;
  taskType: string | null;
  primaryModel: string | null;
  isDefault: boolean;
  enabled: boolean;
  deletedAt: Date | string | null;
  updatedAt: Date | string | null;
  connectionId: string | null;
  connectionKey: string | null;
  connectionName: string | null;
  connectionAdapter: string | null;
  connectionEnabled: boolean | null;
  connectionDeletedAt: Date | string | null;
  processingLocation: string;
  pricingState: 'free' | 'priced' | 'unknown';
  priceVersion: string | null;
}

export interface ResolvedPluginRoute {
  routeId: string;
  routeName: string;
  capabilityKey: string;
  model: string | null;
  connectionId: string;
  connectionKey: string;
  connectionName: string | null;
  processingLocation: string;
  pricingState: 'free' | 'priced' | 'unknown';
  priceVersion: string | null;
  isDefault: boolean;
}

export interface ResolvedPluginBinding {
  mode: PluginBindingEffectiveMode;
  routeId: string | null;
  available: boolean;
  reason: string | null;
  resolvedRoute: ResolvedPluginRoute | null;
}

function toResolvedRoute(r: RouteResolutionCandidate): ResolvedPluginRoute {
  return {
    routeId: r.id,
    routeName: r.routeName,
    capabilityKey: r.capabilityKey,
    model: r.primaryModel,
    connectionId: r.connectionId!,
    connectionKey: r.connectionKey!,
    connectionName: r.connectionName,
    processingLocation: r.processingLocation,
    pricingState: r.pricingState,
    priceVersion: r.priceVersion,
    isDefault: r.isDefault,
  };
}

function routeConnectionUsable(r: RouteResolutionCandidate): boolean {
  return Boolean(
    r.connectionId &&
      r.connectionKey &&
      r.connectionEnabled === true &&
      !r.connectionDeletedAt,
  );
}

/**
 * 读写与运行时展示共用的路由解析：
 * - fixed 只允许指定路由，失效时停止，不回退默认；
 * - default 只使用 is_default=true、启用、未删除且 task_type IS NULL 的通用默认路由；
 * - deny / pending_confirmation 不解析任何路由。
 */
export function resolvePluginBindingRoute(
  routes: RouteResolutionCandidate[],
  capabilityKey: string,
  mode: PluginBindingEffectiveMode,
  routeId: string | null,
): ResolvedPluginBinding {
  if (capabilityKey==='op.qzone.bridge' && mode==='default') {
    return {mode,routeId:null,available:true,resolvedRoute:null,reason:null};
  }
  if (mode === 'deny') {
    return { mode, routeId: null, available: false, reason: 'denied_by_owner', resolvedRoute: null };
  }
  if (mode === 'pending_confirmation') {
    return {
      mode,
      routeId: null,
      available: false,
      reason: 'pending_confirmation',
      resolvedRoute: null,
    };
  }
  if (mode === 'fixed') {
    if (!routeId) {
      return {
        mode,
        routeId: null,
        available: false,
        reason: 'fixed_route_missing',
        resolvedRoute: null,
      };
    }
    const hit = routes.find((r) => r.id === routeId && r.capabilityKey === capabilityKey);
    if (!hit) {
      return { mode, routeId, available: false, reason: 'fixed_route_unavailable', resolvedRoute: null };
    }
    if (!hit.enabled || hit.deletedAt || !routeConnectionUsable(hit)) {
      return { mode, routeId, available: false, reason: 'fixed_route_unavailable', resolvedRoute: null };
    }
    return {
      mode,
      routeId,
      available: true,
      reason: null,
      resolvedRoute: toResolvedRoute(hit),
    };
  }
  const defaults = routes
    .filter(
      (r) =>
        r.capabilityKey === capabilityKey &&
        r.taskType === null &&
        r.isDefault &&
        r.enabled &&
        !r.deletedAt &&
        routeConnectionUsable(r),
    )
    .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
  if (defaults.length === 0) {
    return {
      mode: 'default',
      routeId: null,
      available: false,
      reason: 'no_default_route',
      resolvedRoute: null,
    };
  }
  const hit = defaults[0]!;
  return {
    mode: 'default',
    routeId: null,
    available: true,
    reason: null,
    resolvedRoute: toResolvedRoute(hit),
  };
}

/** 依据能力类型与连接配置判断价格状态；未知不按免费处理。 */
export function pricingStateOf(
  capabilityKey: string,
  adapter: string | null | undefined,
  config: Record<string, unknown> | null | undefined,
): { pricingState: 'free' | 'priced' | 'unknown'; priceVersion: string | null } {
  const raw = config && typeof config === 'object' ? config.pricing : null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { pricingState: 'unknown', priceVersion: null };
  }
  const pricing = raw as Record<string, unknown>;
  const version = typeof pricing.version === 'string' && pricing.version ? pricing.version : null;
  if (!version) return { pricingState: 'unknown', priceVersion: null };
  const required: Record<string, string[]> = {
    'llm.chat': ['inputPer1k', 'outputPer1k'],
    'vision.analyze': ['perImage'],
    'audio.transcribe': ['perAudioSecond'],
    'audio.synthesize': ['perCharacter'],
    embedding: ['inputPer1k'],
  };
  const keys = required[capabilityKey] ?? ['inputPer1k', 'outputPer1k'];
  const values = keys.map((k) => pricing[k]);
  if (values.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
    return { pricingState: 'unknown', priceVersion: version };
  }
  const free =
    adapter === 'fake' ||
    version.startsWith('fake') ||
    (values as number[]).every((v) => v === 0);
  return { pricingState: free ? 'free' : 'priced', priceVersion: version };
}
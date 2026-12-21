// @companion/plugin-sdk 类型声明
export const PLUGIN_PROTOCOL_VERSION: 1;
export const PLUGIN_PROTOCOL_LIMITS: {
  maxLineBytes: number;
  maxConcurrentCalls: number;
  defaultTimeoutMs: number;
  supportedMethods: string[];
  hostCallbacks: string[];
  unavailableCallbacks: string[];
};
export interface PluginContext {
  capabilitiesCall(capabilityKey: string, input: unknown, opts?: { timeoutMs?: number }): Promise<{ content?: unknown; [key: string]: unknown }>;
  capabilitiesStream(capabilityKey: string, input: unknown): Promise<never>;
  mediaGet(mediaId: string): Promise<{ mimeType: string; dataBase64: string; sha256?: string; mediaId?: string }>;
  mediaPut(media: { kind: string; mimeType: string; dataBase64: string; retentionClass?: string; durationMs?: number }): Promise<unknown>;
  ingest(envelope: { type: string; payload: unknown; externalMessageId?: string }): Promise<unknown>;
  configGet(): Promise<Record<string, unknown>>;
  healthReport(report: { ok: boolean; message?: string; details?: unknown }): Promise<unknown>;
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string, meta?: unknown): void;
}
export interface PluginRuntime {
  requestHost(method: string, params?: unknown, timeoutMs?: number): Promise<unknown>;
}
export function definePlugin(
  handlers: Record<string, (params: any, extra: any) => Promise<unknown> | unknown>,
): { runtime: PluginRuntime } & PluginContext;
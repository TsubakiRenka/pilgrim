// @companion/plugin-sdk 类型声明
export interface PluginContext {
  capabilitiesCall(capabilityKey: string, input: unknown, opts?: { timeoutMs?: number }): Promise<unknown>;
  mediaGet(mediaId: string): Promise<{ mimeType: string; dataBase64: string; sha256?: string }>;
  mediaPut(media: { kind: string; mimeType: string; dataBase64: string; retentionClass?: string; durationMs?: number }): Promise<unknown>;
  log(level: string, message: string, meta?: unknown): void;
}
export interface PluginRuntime {
  requestHost(method: string, params?: unknown, timeoutMs?: number): Promise<unknown>;
}
export function definePlugin(
  handlers: Record<string, (params: any, extra: any) => Promise<unknown> | unknown>,
): { runtime: PluginRuntime } & PluginContext;
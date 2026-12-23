import { splitAssistantMessageForDisplay, stripKnownMessageProvenance } from '@pilgrim/contracts';

/** Display-only extraction. Never rewrite the persisted message or arbitrary user text. */
export function splitMessageProvenance(content: string, role: string): { text: string; provenance?: string } {
  const result = splitAssistantMessageForDisplay(content, role);
  return {
    text: result.text,
    ...(result.provenance ? { provenance: result.provenance } : {}),
  };
}

/**
 * Display-only cleanup for timeline/activity labels that may embed the known
 * generated-message provenance header (e.g. "她说：[来源：AI生成 | 消息:...] ...").
 * Never rewrites persisted content.
 */
export function stripMessageProvenance(content: string): string {
  if (!content) return content;
  return stripKnownMessageProvenance(content);
}
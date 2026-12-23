/** Display-only extraction. Never rewrite the persisted message or arbitrary user text. */
export function splitMessageProvenance(content: string, role: string): { text: string; provenance?: string } {
  if (role !== 'assistant') return { text: content };
  // Only the known generated-message header, anchored at the start with an identifier; retain the original header in the details.
  const match = content.match(/^\s*\[来源[:：]\s*AI生成\s*\|\s*消息[:：]\s*([0-9a-f-]{8,128})\s*\][ \t]*(?:\r?\n)?/i);
  if (!match) return { text: content };
  return { text: content.slice(match[0].length).replace(/^\r?\n/, ''), provenance: match[0].trim() };
}


/**
 * Display-only cleanup for timeline/activity labels that may embed the known
 * generated-message provenance header (e.g. "她说：[来源：AI生成 | 消息:...] ...").
 * Never rewrites persisted content.
 */
export function stripMessageProvenance(content: string): string {
  if (!content) return content;
  const cleaned = content
    .replace(/\s*\[来源[:：]\s*AI生成\s*\|\s*消息[:：]\s*[0-9a-f-]{8,128}\s*\]\s*/gi, '')
    .trim();
  return cleaned || content;
}

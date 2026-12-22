// Q2：结构化消息段拆分模块。真实 @ / reply / image / record / file 独立保留，不把 CQ 码二次解释。
export function splitSegments(message) {
  const segments = [];
  if (!Array.isArray(message)) {
    const text = typeof message === 'string' ? message : '';
    return text ? [{ kind: 'text', text }] : [];
  }
  for (const seg of message) {
    if (!seg || typeof seg !== 'object') continue;
    const type = String(seg.type ?? '');
    const data = seg.data && typeof seg.data === 'object' ? seg.data : {};
    if (type === 'text' && data.text) segments.push({ kind: 'text', text: String(data.text) });
    else if (type === 'at') segments.push({ kind: 'at', target: String(data.qq ?? '') });
    else if (type === 'reply') segments.push({ kind: 'reply', messageId: String(data.id ?? '') });
    else if (type === 'image') segments.push({ kind: 'image', handle: String(data.file ?? data.url ?? data.id ?? ''), source: data.url ? 'url' : 'file_id' });
    else if (type === 'record') segments.push({ kind: 'audio', handle: String(data.file ?? data.url ?? data.id ?? ''), source: data.url ? 'url' : 'file_id' });
    else if (type === 'file') segments.push({ kind: 'file', handle: String(data.file_id ?? data.id ?? data.file ?? '') });
  }
  return segments;
}

export function isRealAt(segments, selfId) {
  return Boolean(selfId) && segments.some((s) => s.kind === 'at' && s.target === String(selfId));
}

export function isRealReply(segments, sentBySelfIds) {
  return segments.some((s) => s.kind === 'reply' && sentBySelfIds && sentBySelfIds.has(s.messageId));
}
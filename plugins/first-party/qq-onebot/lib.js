// QQ OneBot v11 纯解析函数（零依赖；可被插件入口与单元测试复用）。
export function decodeClientFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (buffer.length - offset >= 2) {
    const b0 = buffer[offset];
    const b1 = buffer[offset + 1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let pos = offset + 2;
    if (len === 126) {
      if (buffer.length < pos + 2) break;
      len = buffer.readUInt16BE(pos);
      pos += 2;
    } else if (len === 127) {
      if (buffer.length < pos + 8) break;
      const big = buffer.readBigUInt64BE(pos);
      if (big > BigInt(32 * 1024 * 1024)) throw new Error('WS frame too large');
      len = Number(big);
      pos += 8;
    }
    const maskLen = masked ? 4 : 0;
    if (buffer.length < pos + maskLen + len) break;
    const mask = masked ? buffer.subarray(pos, pos + 4) : null;
    pos += maskLen;
    const data = Buffer.from(buffer.subarray(pos, pos + len));
    if (mask) {
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
    }
    if (opcode === 0x1) frames.push(data.toString('utf8'));
    else if (opcode === 0x8) frames.push('__CLOSE__');
    else if (opcode === 0x9) frames.push('__PING__');
    offset = pos + len;
  }
  return { frames, rest: buffer.subarray(offset) };
}

export function parseOneBotMessage(event) {
  const message = event?.message;
  const segments = [];
  const rawSegments = Array.isArray(message)
    ? message
    : typeof message === 'string'
      ? [{ type: 'text', data: { text: message } }]
      : [];
  let text = '';
  const media = [];
  for (const seg of rawSegments) {
    if (!seg || typeof seg !== 'object') continue;
    const type = String(seg.type ?? '');
    const data = seg.data && typeof seg.data === 'object' ? seg.data : {};
    if (type === 'text') {
      const t = String(data.text ?? '');
      if (t) {
        text += t;
        segments.push({ kind: 'text', text: t });
      }
    } else if (type === 'at') {
      // Q2：保留真实 at 结构，绝不拼进正文后用字符串判断点名。
      const qq = String(data.qq ?? '');
      if (qq) segments.push({ kind: 'at', target: qq });
    } else if (type === 'reply') {
      const id = String(data.id ?? '');
      if (id) segments.push({ kind: 'reply', messageId: id });
    } else if (type === 'face') {
      const id = String(data.id ?? '');
      if (id) segments.push({ kind: 'face', target: id });
    } else if (type === 'image' || type === 'record') {
      const url =
        typeof data.url === 'string'
          ? data.url
          : typeof data.file === 'string' && /^https?:\/\//.test(data.file)
            ? data.file
            : null;
      const handle = String(data.file ?? data.url ?? data.id ?? '');
      if (handle) segments.push({ kind: type === 'record' ? 'audio' : 'image', handle, source: url ? 'url' : 'file_id' });
      if (url) media.push({ kind: type === 'record' ? 'audio' : 'image', url });
    } else if (type === 'file') {
      const handle = String(data.file_id ?? data.id ?? data.file ?? '');
      if (handle) segments.push({ kind: 'file', handle });
    }
  }
  // 仅在来源本来就没有结构化 message 且 raw_message 为纯文本时回退；不把 CQ 码二次解释。
  if (!text.trim() && typeof event?.raw_message === 'string' && typeof message !== 'string') {
    text = event.raw_message;
  }
  return { text: text.trim(), media, segments };
}

export function normalizeConversation(event) {
  const isGroup = event?.message_type === 'group' || event?.group_id;
  if (isGroup) return { type: 'group', id: `group:${String(event.group_id)}`, groupId: String(event.group_id) };
  return {
    type: 'private',
    id: `private:${String(event?.user_id ?? event?.sender?.user_id ?? '')}`,
    groupId: null,
  };
}
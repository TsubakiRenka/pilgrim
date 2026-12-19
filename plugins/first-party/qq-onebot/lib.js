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
  const segments = Array.isArray(message)
    ? message
    : typeof message === 'string'
      ? [{ type: 'text', data: { text: message } }]
      : [];
  let text = '';
  const media = [];
  for (const seg of segments) {
    if (!seg || typeof seg !== 'object') continue;
    const type = String(seg.type ?? '');
    const data = seg.data && typeof seg.data === 'object' ? seg.data : {};
    if (type === 'text') {
      text += String(data.text ?? '');
    } else if (type === 'at') {
      const qq = String(data.qq ?? '');
      if (qq) text += ` @${qq} `;
    } else if (type === 'image' || type === 'record') {
      const url =
        typeof data.url === 'string'
          ? data.url
          : typeof data.file === 'string' && /^https?:\/\//.test(data.file)
            ? data.file
            : null;
      if (url) media.push({ kind: type === 'record' ? 'audio' : 'image', url });
    }
  }
  if (!text.trim() && typeof event?.raw_message === 'string') text = event.raw_message;
  return { text: text.trim(), media };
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
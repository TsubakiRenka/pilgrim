// Q 分支不透明游标：包装上游分页位置，并携带有限去重窗口的已见 ID。
// 游标绑定作用域（动作 + 对象，例如 feed 或 comments:postId），跨动作/跨对象/版本不符/
// 结构篡改/基础长度超限一律拒绝。游标仅由本插件生成与解析，模型/用户不得构造。
//
// 容量策略（Q-R1.1）：
//   - 单个 token 硬上限 MAX_TOKEN_LENGTH=2048 字符，不随长度需求无限扩大；
//   - 优先保留上游分页位置 c（上游游标最长 MAX_UPSTREAM_CURSOR_LENGTH=1024 字符），
//     只有连同最小载荷都无法编码时才失败并由业务层返回结构化 PAGINATION_INCOMPLETE；
//   - 去重窗口为“最近已返回 ID 的后缀”：最多 MAX_SEEN=200 个，且必须实际满足 token<=2048，
//     容量不足时从最旧 ID 开始丢弃（s 数组合法长度为 0..200）；
//   - 超出窗口的旧 ID 不再参与跨页去重，理论上可能在后续页再次出现（调用方需按窗口边界理解）；
//   - 不依赖宿主短期分页状态存储；若未来需要跨任意页严格去重，应由宿主按契约提供短期状态。

export const CURSOR_VERSION = 2;
export const MAX_SEEN = 200;
export const MAX_TOKEN_LENGTH = 2048;
export const MAX_UPSTREAM_CURSOR_LENGTH = 1024;

function toBase64Url(json) {
  return Buffer.from(json, 'utf8').toString('base64url');
}

function fromBase64Url(token) {
  return Buffer.from(token, 'base64url').toString('utf8');
}

function invalid(message) {
  const err = new Error(message);
  err.code = 'INVALID_CURSOR';
  return err;
}

export function isValidUpstreamCursor(value) {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return value.length <= MAX_UPSTREAM_CURSOR_LENGTH;
}

/**
 * 编码游标：始终优先保留 upstreamCursor；去重窗口按“最多 200 个 + token<=2048”取最近后缀。
 * @param {string|number|null|undefined} upstreamCursor 上游下一页位置（原样透传）
 * @param {string[]} seenIds 已返回 ID（本页及之前页，按出现顺序）
 * @param {string} scope 游标作用域（动作/动态 ID）
 * @returns {string|null} 若上游位置缺失/非法，或仅保留上游位置仍超出 token 上限，返回 null
 */
export function encodeCursor(upstreamCursor, seenIds, scope) {
  if (upstreamCursor === null || upstreamCursor === undefined || upstreamCursor === '') return null;
  if (typeof scope !== 'string' || !scope) throw new Error('encodeCursor 需要作用域');
  if (!isValidUpstreamCursor(upstreamCursor)) return null;
  const c = String(upstreamCursor);
  const unique = Array.isArray(seenIds)
    ? [...new Set(seenIds.filter((x) => typeof x === 'string' && x))].slice(-MAX_SEEN)
    : [];

  for (let take = unique.length; take >= 0; take -= 1) {
    const s = take === unique.length ? unique : unique.slice(unique.length - take);
    const token = toBase64Url(JSON.stringify({
      v: CURSOR_VERSION,
      sc: scope,
      c,
      s,
    }));
    if (token.length <= MAX_TOKEN_LENGTH) return token;
  }
  return null;
}

/**
 * @param {string|null|undefined} token
 * @param {string} expectedScope
 * @returns {{upstreamCursor:string, seen:Set<string>}}
 * @throws {Error} code=INVALID_CURSOR
 */
export function decodeCursor(token, expectedScope) {
  if (typeof expectedScope !== 'string' || !expectedScope) throw invalid('缺少游标作用域');
  if (token === undefined || token === null || token === '') {
    return { upstreamCursor: '', seen: new Set() };
  }
  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) {
    throw invalid('cursor 长度不合法');
  }
  let raw;
  try {
    raw = JSON.parse(fromBase64Url(token));
  } catch {
    throw invalid('cursor 无法解析');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid('cursor 内容不合法');
  if (raw.v !== CURSOR_VERSION) throw invalid('cursor 版本不匹配');
  if (raw.sc !== expectedScope) throw invalid('cursor 作用域不匹配（跨动作或跨对象复用）');
  if (typeof raw.c !== 'string' && typeof raw.c !== 'number') throw invalid('cursor 上游位置不合法');
  const upstreamCursor = String(raw.c);
  if (!isValidUpstreamCursor(upstreamCursor)) {
    throw invalid('cursor 上游位置长度或类型不合法');
  }
  if (!Array.isArray(raw.s) || raw.s.length > MAX_SEEN || raw.s.some((x) => typeof x !== 'string')) {
    throw invalid('cursor 已见 ID 结构不合法或超出窗口上限');
  }
  const seen = new Set(raw.s);
  return { upstreamCursor, seen };
}
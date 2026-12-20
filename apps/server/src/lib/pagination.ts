/** FIX-25：统一 limit + 不透明 cursor 分页工具。cursor 为偏移量的 base64url。 */
export interface PageParams {
  limit: number;
  offset: number;
  cursor?: string;
}

export function encodeCursor(offset: number): string {
  return Buffer.from(`o:${offset}`, 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    const m = /^o:(\d+)$/.exec(raw);
    if (!m) return 0;
    return Math.min(1_000_000, Number(m[1]));
  } catch {
    return 0;
  }
}

export function parseLimit(raw: unknown, fallback = 50, max = 200): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) return fallback;
  return Math.min(max, n);
}

export function pageParams(rawLimit: unknown, cursor?: string, fallback = 50): PageParams {
  return {
    limit: parseLimit(rawLimit, fallback),
    offset: decodeCursor(cursor),
    cursor,
  };
}

/** 查询时多取一条（limit+1）判断是否还有下一页。 */
export function slicePage<T>(rows: T[], limit: number, offset: number, totalInPage = rows.length): { items: T[]; nextCursor: string | null } {
  const hasMore = totalInPage > limit;
  return {
    items: rows.slice(0, limit),
    nextCursor: hasMore ? encodeCursor(offset + limit) : null,
  };
}

/** M15.1 最新优先模式的向前（更旧）不透明游标，编码 created_at + id 键集。 */
export interface LatestMessageCursor {
  createdAt: string;
  id: string;
}

export function encodeLatestCursor(cursor: LatestMessageCursor): string {
  return Buffer.from(JSON.stringify({ v: 'latest:1', t: cursor.createdAt, id: cursor.id }), 'utf8').toString('base64url');
}

export function decodeLatestCursor(raw: string | undefined): LatestMessageCursor | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (parsed.v !== 'latest:1' || typeof parsed.t !== 'string' || typeof parsed.id !== 'string') return null;
    if (!Number.isFinite(Date.parse(parsed.t))) return null;
    if (!/^[0-9a-f-]{36}$/i.test(parsed.id)) return null;
    return { createdAt: parsed.t, id: parsed.id };
  } catch {
    return null;
  }
}
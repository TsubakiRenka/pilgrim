/** 当前 UTC ISO 字符串。 */
export function nowIso(d: Date = new Date()): string {
  return d.toISOString();
}

export function isoFrom(d: Date | string | null | undefined): string | null {
  if (!d) return null;
  return (d instanceof Date ? d : new Date(d)).toISOString();
}

/** M6：IANA 时区下的本地年月日时分（hourCycle h23，避免 24 点）。 */
export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export function isValidTimeZone(tz: string): boolean {
  if (!tz || !tz.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function zonedParts(date: Date, timezone: string): ZonedParts {
  const tz = isValidTimeZone(timezone) ? timezone : 'UTC';
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const map: Record<string, number> = {};
  for (const p of fmt.formatToParts(date)) {
    if (p.type !== 'literal') map[p.type] = Number(p.value);
  }
  return {
    year: map.year ?? 1970,
    month: map.month ?? 1,
    day: map.day ?? 1,
    hour: map.hour ?? 0,
    minute: map.minute ?? 0,
    second: map.second ?? 0,
  };
}

export function localDateKey(date: Date, timezone: string): string {
  const p = zonedParts(date, timezone);
  return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

export function timeToMinutes(hhmm: string): number {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm);
  if (!m) return 0;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** 静默时段：[start, end)，跨午夜时 start > end 表示 23:00→次日 08:00；start===end 视为全天静默。 */
export function isQuietHours(
  date: Date,
  quiet: { start: string; end: string; timezone: string },
): boolean {
  const p = zonedParts(date, quiet.timezone);
  const cur = p.hour * 60 + p.minute;
  const start = timeToMinutes(quiet.start);
  const end = timeToMinutes(quiet.end);
  if (start === end) return true;
  if (start < end) return cur >= start && cur < end;
  return cur >= start || cur < end;
}

function tzOffsetMs(date: Date, timezone: string): number {
  const p = zonedParts(date, timezone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const truncated = Math.floor(date.getTime() / 1000) * 1000;
  return asUtc - truncated;
}

function nextDateKey(dateKey: string): string {
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + 1));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

/** 某本地日期 00:00 对应的 UTC 时刻（迭代求偏移，兼容 DST）。 */
export function localMidnightUtc(dateKey: string, timezone: string): Date {
  const tz = isValidTimeZone(timezone) ? timezone : 'UTC';
  const [y, m, d] = dateKey.split('-').map(Number);
  let ts = Date.UTC(y, m - 1, d, 0, 0, 0);
  for (let i = 0; i < 3; i++) {
    const off = tzOffsetMs(new Date(ts), tz);
    const next = Date.UTC(y, m - 1, d, 0, 0, 0) - off;
    if (next === ts) break;
    ts = next;
  }
  return new Date(ts);
}

/** 当前本地自然日的 UTC 起止范围 [start, end)；用于 dailyLimit 统计。 */
export function localDayRangeUtc(date: Date, timezone: string): { dateKey: string; start: Date; end: Date } {
  const tz = isValidTimeZone(timezone) ? timezone : 'UTC';
  const dateKey = localDateKey(date, tz);
  const start = localMidnightUtc(dateKey, tz);
  const end = localMidnightUtc(nextDateKey(dateKey), tz);
  return { dateKey, start, end };
}
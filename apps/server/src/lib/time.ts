/** 当前 UTC ISO 字符串。 */
export function nowIso(d: Date = new Date()): string {
  return d.toISOString();
}

export function isoFrom(d: Date | string | null | undefined): string | null {
  if (!d) return null;
  return (d instanceof Date ? d : new Date(d)).toISOString();
}

/** 把 snake_case 数据库行转为 API 使用的 camelCase；Date 转 ISO 字符串。 */
export function camelRow<T = Record<string, unknown>>(row: Record<string, unknown>): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    const camelKey = key.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
    if (value instanceof Date) {
      out[camelKey] = value.toISOString();
    } else {
      out[camelKey] = value;
    }
  }
  return out as T;
}

export function camelRows<T = Record<string, unknown>>(
  rows: Record<string, unknown>[],
): T[] {
  return rows.map((r) => camelRow<T>(r));
}

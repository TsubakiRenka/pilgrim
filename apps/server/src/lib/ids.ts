import { v7 as uuidv7 } from 'uuid';

/** 生成 UUIDv7（时间有序，纯 JS，无原生依赖）。 */
export function newId(): string {
  return uuidv7();
}

/** 宽松 UUID 校验（兼容 v4/v7 等；用于外部输入与 uuid 列的兜底校验）。 */
export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

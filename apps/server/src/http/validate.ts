import { z, type ZodTypeAny } from 'zod';
import { AppError } from '../lib/errors.js';

/** 统一在路由边界用 zod 校验请求体；失败转 VALIDATION_ERROR。返回 schema 输出类型（default 已生效）。 */
export function parse<S extends ZodTypeAny>(schema: S, data: unknown): z.output<S> {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw AppError.validation('请求参数校验失败', result.error.issues);
  }
  return result.data;
}

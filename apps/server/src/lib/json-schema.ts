import type { ErrorCode } from '@companion/contracts';
import { AppError } from './errors.js';

/** 轻量 JSON Schema 校验器（操作能力输入/输出契约用；不引入额外运行依赖）。 */
export function validateJsonSchemaValue(schema: unknown, value: unknown, path = '$'): string[] {
  const errors: string[] = [];
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return errors;
  const s = schema as Record<string, unknown>;

  if (Array.isArray(s.enum) && !s.enum.some((item) => JSON.stringify(item) === JSON.stringify(value))) {
    errors.push(`${path} 不在允许的枚举值中`);
  }
  if ('const' in s && JSON.stringify(s.const) !== JSON.stringify(value)) {
    errors.push(`${path} 与常量不匹配`);
  }

  const types = Array.isArray(s.type) ? (s.type as unknown[]) : s.type ? [s.type] : [];
  if (types.length > 0 && !types.some((t) => matchesType(String(t), value))) {
    errors.push(`${path} 类型应为 ${types.join('|')}`);
    return errors;
  }

  if (typeof value === 'string') {
    if (typeof s.minLength === 'number' && value.length < s.minLength) errors.push(`${path} 长度过短`);
    if (typeof s.maxLength === 'number' && value.length > s.maxLength) errors.push(`${path} 长度过长`);
    if (typeof s.pattern === 'string') {
      try {
        if (!new RegExp(s.pattern).test(value)) errors.push(`${path} 不符合格式要求`);
      } catch {
        errors.push(`${path} schema pattern 非法`);
      }
    }
  }
  if (typeof value === 'number') {
    if (typeof s.minimum === 'number' && value < s.minimum) errors.push(`${path} 小于最小值 ${s.minimum}`);
    if (typeof s.maximum === 'number' && value > s.maximum) errors.push(`${path} 大于最大值 ${s.maximum}`);
  }
  if (Array.isArray(value)) {
    if (typeof s.minItems === 'number' && value.length < s.minItems) errors.push(`${path} 元素数量不足`);
    if (typeof s.maxItems === 'number' && value.length > s.maxItems) errors.push(`${path} 元素数量过多`);
    if (s.items && typeof s.items === 'object') {
      value.forEach((item, idx) => errors.push(...validateJsonSchemaValue(s.items, item, `${path}[${idx}]`)));
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const required = Array.isArray(s.required) ? (s.required as unknown[]).map(String) : [];
    for (const key of required) {
      if (!(key in obj)) errors.push(`${path}.${key} 为必填项`);
    }
    const props = (s.properties && typeof s.properties === 'object' ? s.properties : {}) as Record<string, unknown>;
    for (const [key, propSchema] of Object.entries(props)) {
      if (key in obj) errors.push(...validateJsonSchemaValue(propSchema, obj[key], `${path}.${key}`));
    }
    if (s.additionalProperties === false) {
      for (const key of Object.keys(obj)) {
        if (!(key in props)) errors.push(`${path}.${key} 不允许出现`);
      }
    }
  }
  return errors;
}

function matchesType(type: string, value: unknown): boolean {
  switch (type) {
    case 'object':
      return !!value && typeof value === 'object' && !Array.isArray(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    default:
      return true;
  }
}

export function assertJsonSchemaInput(schema: unknown, value: unknown, code: ErrorCode = 'VALIDATION_ERROR'): void {
  const errors = validateJsonSchemaValue(schema, value);
  if (errors.length > 0) {
    throw new AppError(code, `参数不符合 JSON Schema：${errors.slice(0, 3).join('；')}`);
  }
}
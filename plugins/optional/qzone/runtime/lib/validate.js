// 零依赖的严格输入校验器，仅实现 plugin.json inputSchema 用到的 JSON Schema 子集。
// 拒绝未声明字段、类型错误、越界与非法枚举；不做任何隐式类型转换（字符串数字不自动转数字）。

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function validateNode(value, schema, path, errors) {
  if (!schema || typeof schema !== 'object') return;

  if (schema.enum && !schema.enum.includes(value)) {
    errors.push({ path, reason: `必须是枚举值之一：${schema.enum.join(' / ')}` });
    return;
  }

  const declaredType = schema.type;
  const types = Array.isArray(declaredType) ? declaredType : declaredType ? [declaredType] : [];
  const matchesType = (t) => {
    const actual = typeOf(value);
    if (t === 'integer') return actual === 'number' && Number.isInteger(value);
    if (t === 'number') return actual === 'number';
    return t === actual;
  };
  if (types.length > 0 && !types.some(matchesType)) {
    errors.push({ path, reason: `类型应为 ${types.join('|')}，实际为 ${typeOf(value)}` });
    return;
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push({ path, reason: `字符串长度不能小于 ${schema.minLength}` });
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push({ path, reason: `字符串长度不能超过 ${schema.maxLength}` });
    }
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
      errors.push({ path, reason: '字符串格式不合法' });
    }
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push({ path, reason: `不能小于 ${schema.minimum}` });
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push({ path, reason: `不能大于 ${schema.maximum}` });
    }
    if (schema.integer && !Number.isInteger(value)) {
      errors.push({ path, reason: '必须是整数' });
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push({ path, reason: `最多 ${schema.maxItems} 项` });
    }
    if (schema.items) {
      value.forEach((item, i) => validateNode(item, schema.items, `${path}[${i}]`, errors));
    }
  }

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const props = schema.properties ?? {};
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(props, key)) {
          errors.push({ path: path ? `${path}.${key}` : key, reason: '未声明的多余参数' });
        }
      }
    }
    for (const key of schema.required ?? []) {
      if (value[key] === undefined) {
        errors.push({ path: path ? `${path}.${key}` : key, reason: '缺少必填参数' });
      }
    }
    for (const [key, child] of Object.entries(props)) {
      if (value[key] !== undefined) validateNode(value[key], child, path ? `${path}.${key}` : key, errors);
    }
  }
}

/**
 * 按 schema 严格校验。JSON Schema 的 default 仅作文档/宿主表单提示，
 * 不在此隐式填值：实例配置默认值由业务处理器结合 config 决定，避免覆盖管理员配置。
 * @returns {{valid:true, value:object} | {valid:false, errors:Array<{path:string,reason:string}>}}
 */
export function validateInput(input, schema) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const errors = [];
  validateNode(source, schema, '', errors);
  if (errors.length > 0) return { valid: false, errors };
  return { valid: true, value: { ...source } };
}

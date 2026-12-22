import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Field, InfoBanner, Input, Select, Textarea } from './ui';

export interface PluginConfigProperty {
  type?: string;
  title?: string;
  description?: string;
  default?: unknown;
  enum?: unknown[];
  enumNames?: string[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  format?: string;
  writeOnly?: boolean;
  group?: string;
  'x-group'?: string;
  'x-sensitive'?: boolean;
  items?: PluginConfigProperty;
  properties?: Record<string, PluginConfigProperty>;
  [key: string]: unknown;
}

export interface PluginConfigSchema {
  type?: string;
  properties?: Record<string, PluginConfigProperty>;
  required?: string[];
  [key: string]: unknown;
}

export function schemaProperties(schema: unknown): Record<string, PluginConfigProperty> {
  if (!schema || typeof schema !== 'object') return {};
  const props = (schema as PluginConfigSchema).properties;
  return props && typeof props === 'object' && !Array.isArray(props) ? props : {};
}

/** Display-only hints for existing first-party QQ manifests (including already installed versions). */
export function presentationSchema(schema: unknown, pluginId: string): unknown {
  if (pluginId !== 'qq-onebot' || !schema || typeof schema !== 'object') return schema;
  const presentation: Record<string, Partial<PluginConfigProperty>> = {
    selfId: { title: '机器人 QQ 号', description: '可选，用于识别并忽略自己的消息。' },
    accountKey: { title: '账号标识', 'x-advanced': true },
    listenHost: { title: '反向连接监听地址', description: '默认仅监听本机。若需外部 OneBot 连接，请确认部署网络并配置访问令牌。', 'x-advanced': true },
    listenPort: { title: '反向连接监听端口', minimum: 1, maximum: 65535, type: 'integer', 'x-advanced': true },
    wsPath: { title: '反向连接路径', 'x-advanced': true },
  };
  return { ...schema, properties: Object.fromEntries(Object.entries(schemaProperties(schema)).map(([key, prop]) => [key, { ...prop, ...presentation[key] }])) };
}

export function isSensitiveProperty(prop: PluginConfigProperty): boolean {
  return Boolean(prop['x-sensitive'] || prop.writeOnly || prop.format === 'password');
}

const UNSUPPORTED_SCHEMA_KEYWORDS = [
  'oneOf', 'anyOf', 'allOf', '$ref', 'not', 'if', 'then', 'else',
  'patternProperties', 'dependentSchemas', '$defs', 'definitions',
] as const;

/**
 * 显式识别当前通用表单不支持的复杂 JSON Schema 结构。
 * 目的：遇到组合 schema、引用、元组/对象数组等复杂结构时停止编辑并明确报错，而不是用近似控件静默丢弃或改写配置。
 */
export function unsupportedSchemaReasons(schema: unknown): string[] {
  const reasons = new Set<string>();
  const visit = (node: unknown, label: string) => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return;
    const s = node as Record<string, unknown>;
    for (const keyword of UNSUPPORTED_SCHEMA_KEYWORDS) {
      if (s[keyword] !== undefined) reasons.add(`${label}使用了暂不支持的 schema 关键字 ${keyword}`);
    }
    if (Array.isArray(s.type)) reasons.add(`${label}使用了暂不支持的多类型联合`);
    if (s.additionalProperties && typeof s.additionalProperties === 'object') {
      reasons.add(`${label}使用了暂不支持的 additionalProperties 子 schema`);
    }
    if (s.type === 'array' || s.items !== undefined) {
      if (Array.isArray(s.items)) {
        reasons.add(`${label}使用了暂不支持的元组数组 schema`);
      } else if (s.items && typeof s.items === 'object') {
        const items = s.items as Record<string, unknown>;
        const itemType = typeof items.type === 'string' ? items.type : '';
        const composition = ['oneOf', 'anyOf', 'allOf', '$ref'].some((k) => items[k] !== undefined);
        if (composition || items.properties || items.items || itemType === 'object' || itemType === 'array') {
          reasons.add(`${label}的数组元素为暂不支持的复杂类型`);
        } else if (!['string', 'number', 'integer', 'boolean'].includes(itemType) && !Array.isArray(items.enum)) {
          reasons.add(`${label}的数组元素类型暂不支持`);
        }
      }
    }
    if (s.properties && typeof s.properties === 'object' && !Array.isArray(s.properties)) {
      for (const [key, child] of Object.entries(s.properties as Record<string, unknown>)) {
        const childObj = child && typeof child === 'object' && !Array.isArray(child) ? (child as PluginConfigProperty) : {};
        visit(child, `配置项「${childObj.title || key}」`);
      }
    }
  };
  visit(schema, '根 schema ');
  return [...reasons];
}

export function initialConfigFromSchema(schema: unknown): Record<string, unknown> {
  const props = schemaProperties(schema);
  const out: Record<string, unknown> = {};
  for (const [key, prop] of Object.entries(props)) {
    if (isSensitiveProperty(prop)) continue; // 密钥不进入普通插件 JSON 配置
    if (prop.default !== undefined) out[key] = prop.default;
  }
  return out;
}

export function validateConfigAgainstSchema(
  schema: unknown,
  value: Record<string, unknown>,
): string[] {
  const raw = schema && typeof schema === 'object' ? (schema as PluginConfigSchema) : {};
  const props = schemaProperties(raw);
  const errors: string[] = unsupportedSchemaReasons(schema);
  for (const key of raw.required ?? []) {
    if (isSensitiveProperty(props[key] ?? {})) continue;
    const v = value[key];
    if (v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0)) {
      errors.push(`请填写必填项：${props[key]?.title || key}`);
    }
  }
  for (const [key, prop] of Object.entries(props)) {
    if (isSensitiveProperty(prop)) continue;
    const v = value[key];
    if (v === undefined || v === null || v === '') continue;
    const label = prop.title || key;
    if (prop.enum && !prop.enum.some((opt) => String(opt) === String(v))) {
      errors.push(`${label} 不在允许的选项中`);
    }
    if ((prop.type === 'object' || prop.properties) && (typeof v !== 'object' || Array.isArray(v))) errors.push(`${label} 必须是有效的 JSON 对象`);
    if (prop.type === 'array') {
      if (!Array.isArray(v)) errors.push(`${label} 必须是列表`);
      else if (prop.items) {
        const item = prop.items;
        v.forEach((entry, index) => {
          if (Array.isArray(item.enum) && !item.enum.some((opt) => String(opt) === String(entry))) {
            errors.push(`${label} 第 ${index + 1} 项不在允许的选项中`);
          }
          if (item.type === 'number' || item.type === 'integer') {
            const n = Number(entry);
            if (!Number.isFinite(n)) errors.push(`${label} 第 ${index + 1} 项必须是数字`);
            else {
              if (item.type === 'integer' && !Number.isInteger(n)) errors.push(`${label} 第 ${index + 1} 项必须是整数`);
              if (typeof item.minimum === 'number' && n < item.minimum) errors.push(`${label} 第 ${index + 1} 项不能小于 ${item.minimum}`);
              if (typeof item.maximum === 'number' && n > item.maximum) errors.push(`${label} 第 ${index + 1} 项不能大于 ${item.maximum}`);
            }
          } else if (item.type === 'boolean' && typeof entry !== 'boolean') {
            errors.push(`${label} 第 ${index + 1} 项必须是布尔值`);
          } else if (item.type === 'string' && typeof entry !== 'string') {
            errors.push(`${label} 第 ${index + 1} 项必须是文本`);
          }
        });
      }
    }
    if (prop.type === 'number' || prop.type === 'integer') {
      const n = Number(v);
      if (!Number.isFinite(n)) errors.push(`${label} 必须是数字`);
      else {
        if (prop.type === 'integer' && !Number.isInteger(n)) errors.push(`${label} 必须是整数`);
        if (typeof prop.minimum === 'number' && n < prop.minimum) errors.push(`${label} 不能小于 ${prop.minimum}`);
        if (typeof prop.maximum === 'number' && n > prop.maximum) errors.push(`${label} 不能大于 ${prop.maximum}`);
      }
    }
    if (prop.type === 'string' && typeof v === 'string') {
      if (typeof prop.minLength === 'number' && v.length < prop.minLength) errors.push(`${label} 至少 ${prop.minLength} 个字符`);
      if (typeof prop.maxLength === 'number' && v.length > prop.maxLength) errors.push(`${label} 最多 ${prop.maxLength} 个字符`);
    }
  }
  return errors;
}

function ArrayStringField({
  prop,
  value,
  disabled,
  onChange,
}: {
  prop: PluginConfigProperty;
  value: unknown;
  disabled?: boolean;
  onChange: (next: unknown[] | undefined) => void;
}) {
  const text = Array.isArray(value) ? value.map((x) => String(x)).join(', ') : '';
  const [draft, setDraft] = useState(text);
  useEffect(() => { setDraft((previous) => previous.split(/[,，\n]/).map((v) => v.trim()).filter(Boolean).join(', ') === text ? previous : text); }, [text]);
  return (
    <Input
      value={draft}
      disabled={disabled}
      aria-label={prop.title || '列表配置'}
      placeholder="多个值用逗号分隔"
      onChange={(e) => {
        setDraft(e.target.value);
        const itemType = prop.items?.type;
        const parts = e.target.value
          .split(/[,，\n]/)
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => {
            if (itemType === 'number' || itemType === 'integer') {
              const n = Number(s);
              return Number.isFinite(n) ? n : s;
            }
            if (itemType === 'boolean') return s === 'true' ? true : s === 'false' ? false : s;
            return s;
          });
        onChange(parts.length ? parts : undefined);
      }}
    />
  );
}

/**
 * 普通插件配置 schema 表单：支持分组、枚举、范围、布尔/数组/嵌套对象与敏感字段标记。
 * 所有内容通过 React 文本节点渲染，不使用 HTML 注入；敏感字段不进入普通 JSON 配置。
 */
export function PluginSchemaForm({
  schema,
  value,
  onChange,
  disabled,
}: {
  schema: unknown;
  value: Record<string, unknown>;
  onChange: (next: Record<string, unknown>) => void;
  disabled?: boolean;
}) {
  const props = schemaProperties(schema);
  const entries = Object.entries(props);
  const groups = useMemo(() => {
    const ordered: Array<{ name: string; fields: Array<[string, PluginConfigProperty]> }> = [];
    for (const entry of entries) {
      const advanced = entry[1]['x-advanced'] === true && !(schema as PluginConfigSchema)?.required?.includes(entry[0]);
      const g = advanced ? '高级设置' : String(entry[1]['x-group'] ?? entry[1].group ?? '基本设置');
      let found = ordered.find((x) => x.name === g);
      if (!found) {
        found = { name: g, fields: [] };
        ordered.push(found);
      }
      found.fields.push(entry);
    }
    return ordered;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [schema]);

  const unsupported = unsupportedSchemaReasons(schema);
  if (unsupported.length > 0) {
    return (
      <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs leading-5 text-rose-800">
        <div className="font-semibold">此插件配置 schema 使用了暂不支持的复杂结构，已停止编辑以避免丢失数据：</div>
        <ul className="mt-1 list-disc pl-5">
          {unsupported.map((reason) => <li key={reason}>{reason}</li>)}
        </ul>
        <div className="mt-1">请修正 manifest 或联系插件作者；当前实例配置未被修改。</div>
      </div>
    );
  }
  if (entries.length === 0) return null;

  const setKey = (key: string, next: unknown) => {
    const copy = { ...value };
    if (next === undefined) delete copy[key];
    else copy[key] = next;
    onChange(copy);
  };

  return (
    <div className="space-y-4">
      {groups.sort((a, b) => Number(a.name === '高级设置') - Number(b.name === '高级设置')).map((group) => {
        const fields = <div className="grid gap-3 md:grid-cols-2">
            {group.fields.map(([key, prop]) => {
              const label = prop.title || key;
              const required = Boolean(
                (schema as PluginConfigSchema | null)?.required?.includes(key) && !isSensitiveProperty(prop),
              );
              const sensitive = isSensitiveProperty(prop);
              const description = prop.description || (sensitive ? '敏感字段由连接中心/安全凭据接口托管，只写不回显，不会写入普通插件配置。' : undefined);
              const current = value[key];
              let control: ReactNode;
              if (sensitive) {
                control = <div role="note" className="rounded-lg bg-slate-50 p-3 text-xs text-slate-600">敏感凭据必须通过受支持的安全连接表单保存；此字段不回显、不写入普通插件配置。</div>;
              } else if (Array.isArray(prop.enum)) {
                control = (
                  <Select
                    aria-label={label}
                    disabled={disabled}
                    value={current === undefined || current === null ? '' : String(current)}
                    onChange={(e) => {
                      const raw = e.target.value;
                      if (!raw) {
                        setKey(key, undefined);
                        return;
                      }
                      const matched = prop.enum!.find((opt) => String(opt) === raw);
                      setKey(key, matched ?? raw);
                    }}
                  >
                    <option value="">未设置</option>
                    {prop.enum.map((opt, idx) => (
                      <option key={`${String(opt)}-${idx}`} value={String(opt)}>
                        {prop.enumNames?.[idx] ?? String(opt)}
                      </option>
                    ))}
                  </Select>
                );
              } else if (prop.type === 'boolean') {
                control = (
                  <label className="flex min-h-[44px] items-center gap-2 text-sm text-slate-700">
                    <input
                      type="checkbox"
                      aria-label={label}
                      disabled={disabled}
                      checked={Boolean(current ?? prop.default ?? false)}
                      onChange={(e) => setKey(key, e.target.checked)}
                    />
                    {Boolean(current ?? prop.default ?? false) ? '已开启' : '未开启'}
                  </label>
                );
              } else if (prop.type === 'integer' || prop.type === 'number') {
                control = (
                  <Input
                    type="number"
                    aria-label={label}
                    disabled={disabled}
                    min={prop.minimum}
                    max={prop.maximum}
                    step={prop.type === 'integer' ? 1 : 'any'}
                    value={current === undefined || current === null ? '' : String(current)}
                    placeholder={prop.default !== undefined ? String(prop.default) : undefined}
                    onChange={(e) => {
                      const raw = e.target.value;
                      if (raw === '') {
                        setKey(key, undefined);
                        return;
                      }
                      const n = Number(raw);
                      setKey(key, Number.isFinite(n) ? n : raw);
                    }}
                  />
                );
              } else if (prop.type === 'array') {
                control = (
                  <ArrayStringField
                    prop={prop}
                    value={current}
                    disabled={disabled}
                    onChange={(next) => setKey(key, next)}
                  />
                );
              } else if (prop.type === 'object' || prop.properties) {
                control = (
                  <Textarea
                    aria-label={label}
                    disabled={disabled}
                    className="font-mono text-xs"
                    defaultValue={current && typeof current === 'object' ? JSON.stringify(current, null, 2) : '{}'}
                    onBlur={(e) => {
                      try {
                        const parsed = JSON.parse(e.target.value || '{}');
                        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) setKey(key, parsed);
                        else setKey(key, e.target.value);
                      } catch {
                        // 标记无效草稿，保存时由校验拒绝而不是静默保存旧值。
                        setKey(key, e.target.value);
                      }
                    }}
                  />
                );
              } else {
                control = (
                  <Input
                    aria-label={label}
                    disabled={disabled}
                    type={prop['x-sensitive'] ? 'password' : 'text'}
                    value={current === undefined || current === null ? '' : String(current)}
                    placeholder={prop.default !== undefined ? String(prop.default) : undefined}
                    onChange={(e) => setKey(key, e.target.value === '' ? undefined : e.target.value)}
                  />
                );
              }
              return (
                <div key={key} className={prop.type === 'object' || prop.properties ? 'md:col-span-2' : undefined}>
                  <Field label={label} hint={description} required={required}>
                    {control}
                  </Field>

                </div>
              );
            })}
          </div>;
        return group.name === '高级设置' ? (
          <details key={group.name} className="rounded-xl border border-slate-200 px-3"><summary className="cursor-pointer py-3 text-sm font-medium text-slate-600">高级配置</summary><div className="pb-3">{fields}</div></details>
        ) : <fieldset key={group.name} className="space-y-3"><legend className="mb-2 text-sm font-semibold text-slate-700">{group.name}</legend>{fields}</fieldset>;
      })}
      {entries.some(([, prop]) => isSensitiveProperty(prop)) && (
        <InfoBanner tone="amber">
          此插件声明了敏感配置字段。密钥只应写入连接中心/安全凭据接口（AES-256-GCM 加密、只写不回显），不会保存在普通实例配置 JSON 中。
        </InfoBanner>
      )}
    </div>
  );
}

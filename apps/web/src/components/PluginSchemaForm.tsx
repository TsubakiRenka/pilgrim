import { useMemo, useState, type ReactNode } from 'react';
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

export function isSensitiveProperty(prop: PluginConfigProperty): boolean {
  return Boolean(prop['x-sensitive'] || prop.writeOnly || prop.format === 'password');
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
  const errors: string[] = [];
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
  onChange: (next: string[] | undefined) => void;
}) {
  const text = Array.isArray(value) ? value.map((x) => String(x)).join(', ') : '';
  const [draft, setDraft] = useState(text);
  return (
    <Input
      value={draft}
      disabled={disabled}
      aria-label={prop.title || '列表配置'}
      placeholder="多个值用逗号分隔"
      onChange={(e) => {
        setDraft(e.target.value);
        const parts = e.target.value
          .split(/[,，\n]/)
          .map((s) => s.trim())
          .filter(Boolean);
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
      const g = String(entry[1]['x-group'] ?? entry[1].group ?? '基本设置');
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

  if (entries.length === 0) return null;

  const setKey = (key: string, next: unknown) => {
    const copy = { ...value };
    if (next === undefined) delete copy[key];
    else copy[key] = next;
    onChange(copy);
  };

  return (
    <div className="space-y-4">
      {groups.map((group) => (
        <fieldset key={group.name} className="space-y-3 rounded-xl border border-slate-200 p-3">
          <legend className="px-1 text-xs font-semibold text-slate-700">{group.name}</legend>
          <div className="grid gap-3 md:grid-cols-2">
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
                control = (
                  <Input
                    type="password"
                    value=""
                    disabled
                    autoComplete="new-password"
                    aria-label={label}
                    placeholder="请在连接中心配置凭据；这里不回显也不保存"
                  />
                );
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
                      } catch {
                        // 非法 JSON 不写回配置；交由校验错误提示，输入保留在文本框中。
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
                  <div className="mt-0.5 text-[11px] text-slate-400">字段键：{key}</div>
                </div>
              );
            })}
          </div>
        </fieldset>
      ))}
      {entries.some(([, prop]) => isSensitiveProperty(prop)) && (
        <InfoBanner tone="amber">
          此插件声明了敏感配置字段。密钥只应写入连接中心/安全凭据接口（AES-256-GCM 加密、只写不回显），不会保存在普通实例配置 JSON 中。
        </InfoBanner>
      )}
    </div>
  );
}
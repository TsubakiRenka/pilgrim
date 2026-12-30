import { z } from 'zod';
import { cameraActions, type CameraAction } from '@pilgrim/contracts';
import { safeFetch } from '../lib/safe-http.js';
import { buildLocalNetworkPolicy } from '../policy/local-network.js';
import { hashArguments } from '../lib/crypto.js';

const root = '/api/agent/v1/pilgrim/filmcam';
const versioned = { id: 'string', expectedVersion: 'integer' };
const fields = {
  summary: {
    'batchId?': 'string',
    'id?': 'string',
    'q?': 'string',
    'offset?': 'integer',
    'limit?': 'integer',
  },
  stock: {
    title: 'string',
    amount: 'number',
    currency: 'JPY|CNY',
    date: 'date',
    'serial?': 'string',
    'batchId?': 'string',
    'note?': 'string',
  },
  list: { ...versioned, date: 'date', 'targetPrice?': 'CNY' },
  cost: { ...versioned, amount: 'CNY', date: 'date', description: 'string' },
  sell: {
    ...versioned,
    date: 'date',
    price: 'CNY',
    buyerConfirmed: 'true',
    'feeRate?': 'percent',
    'feeAmount?': 'CNY',
  },
};
const manifest = z.object({
  protocol: z.literal('pilgrim.filmcam.v1'),
  path: z.literal(root),
  summaryUnit: z.literal('CNY_minor'),
  tools: z
    .array(
      z.object({
        name: z.string(),
        method: z.string(),
        path: z.string(),
        write: z.boolean(),
        requiresIdempotencyKey: z.boolean(),
        scopes: z.array(z.string()),
        fields: z.record(z.string()),
      }),
    )
    .max(32),
});
export class CameraRejected extends Error {}
const incompatible = () =>
  new CameraRejected('工作台返回的台账格式不匹配，请检查工作台是否为 0.13.0 或兼容版本。');
export function discoverCamera(raw: unknown): CameraAction[] {
  const result = manifest.safeParse(raw);
  if (!result.success) throw incompatible();
  const enabled: CameraAction[] = [];
  for (const name of ['summary', ...cameraActions] as const) {
    const matches = result.data.tools.filter((t) => t.name === name);
    const tool = matches[0],
      write = name !== 'summary';
    if (!tool && write) continue;
    const scopes = ['batch:read', 'filmcam:read', ...(write ? ['filmcam:direct_' + name] : [])].sort();
    if (
      !tool ||
      matches.length !== 1 ||
      tool.path !== root + '/' + name ||
      tool.method !== (write ? 'POST' : 'GET') ||
      tool.write !== write ||
      tool.requiresIdempotencyKey !== write ||
      tool.scopes.slice().sort().join(',') !== scopes.join(',') ||
      hashArguments(tool.fields) !== hashArguments(fields[name])
    )
      throw incompatible();
    if (name !== 'summary') enabled.push(name);
  }
  return enabled;
}
const int = z.number().int().safe();
const id = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/);
const text = z
  .string()
  .max(300)
  .transform((v) => v.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, ' ').trim());
const states = z.enum(['stock', 'listed', 'keep', 'sold']);
const metrics = z.object({
  count: int.nonnegative(),
  soldCount: int.nonnegative(),
  total: int,
  net: int,
  profit: int,
  delta: int,
  stock: int,
  self: int,
  estimated: z.boolean(),
});
const record = z.object({
  id,
  title: text,
  serial: text.nullish(),
  batchId: id.or(z.literal('')).nullish(),
  recordVersion: int.positive(),
  state: states,
  cost: int,
  net: int,
  profit: int.nullable(),
  extra: int,
  estimated: z.boolean(),
  fee: int,
  raw: z.number().finite(),
  yen: z.boolean(),
  base: int,
  shipping: int,
  tax: int,
  other: int,
  gross: int,
  date: text.nullish(),
  sellDate: text.nullish(),
  listedDate: text.nullish(),
});
const snapshot = z.object({
  unit: z.literal('CNY_minor'),
  all: metrics,
  batches: z.array(
    metrics.extend({
      id: id.or(z.literal('')),
      title: text,
      settled: z.boolean().nullable(),
      due: int,
      jpy: z.number().finite(),
    }),
  ),
  items: z.array(record).max(100),
  count: int.nonnegative(),
});
export type CameraSummary = z.infer<typeof snapshot>;
export type CameraRecord = z.infer<typeof record>;
export const cameraReceipt = z.object({
  itemId: id,
  recordVersion: int.positive(),
  state: states,
  replayed: z.boolean(),
});
export function cameraClient(base: string, token: string) {
  async function request(
    action: CameraAction | 'summary' | '',
    params?: Record<string, string>,
    body?: object,
    key?: string,
  ) {
    // Paths are pinned locally, never taken from the remote manifest or chat.
    const path = root + (action ? '/' + action : '');
    const url = base + path + (params ? '?' + new URLSearchParams(params) : '');
    const response = await safeFetch(url, {
      method: body ? 'POST' : 'GET',
      allowAuthorization: true,
      maxRedirects: 0,
      localNetworkPolicy: buildLocalNetworkPolicy(url, { allowedPaths: [path], allowQuery: !!params }),
      timeoutMs: 6500,
      signal: AbortSignal.timeout(6500),
      maxBytes: action === 'summary' ? 1024 * 1024 : 32 * 1024,
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        ...(key ? { 'idempotency-key': key } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const r = await response.json();
    if (r?.ok === false) {
      const code = r?.error?.code;
      if (response.status === 401 || response.status === 403)
        throw new CameraRejected('工作台没有授予这项权限，或令牌已失效。请检查台账连接。');
      if (response.status === 404)
        throw new CameraRejected('找不到台账接口或对应机器。请检查工作台版本和编号。');
      if (response.status === 409) {
        if (code === 'duplicate_serial') throw new CameraRejected('该序列号已经入库，请先核对原记录。');
        if (code === 'idempotency_conflict') throw Error('receipt mismatch');
        throw new CameraRejected('机器、批次或记录版本有变化，请重新查询后再操作。');
      }
      if (response.status === 422 || response.status === 400)
        throw new CameraRejected('工作台未接受这笔记录，请核对日期、金额、批次和商品状态。');
      if (response.status === 429) throw new CameraRejected('查询或操作太频繁，请稍后再试。');
    }
    if (response.status !== 200 || r?.ok !== true) throw Error('no reliable receipt');
    return r.data as unknown;
  }
  return {
    discover: async () => discoverCamera(await request('')),
    summary: async (params: Record<string, string>) => {
      const parsed = snapshot.safeParse(await request('summary', params));
      if (!parsed.success) throw incompatible();
      return parsed.data;
    },
    write: async (action: CameraAction, body: object, key: string) =>
      cameraReceipt.parse(await request(action, undefined, body, key)),
  };
}

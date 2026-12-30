import { describe, it, expect } from 'vitest';
import { cameraIntent } from '../../src/domain/filmcam-intent.js';
import { discoverCamera, CameraRejected } from '../../src/connections/filmcam-client.js';

const time = Date.parse('2026-01-01T16:05:00Z');
const parse = (text: string) => cameraIntent(text, time);
describe('private camera commands', () => {
  it('keeps ordinary conversation and expense routing unchanged', () => {
    for (const text of [
      '记账 快递费20元',
      '帮我看看台账',
      '我在闲鱼上架 RB67 2400元',
      '“台账 入库 F3 1000元”',
      '/filmcams',
    ])
      expect(parse(text)).toBeUndefined();
    expect(parse('台账 帮助')).toEqual({ op: 'help' });
    expect(parse('胶片机台账：查询 RB67 第2页')).toEqual({ op: 'query', target: 'RB67', page: 2 });
    expect(parse('台账 批次 B-00001 回本了吗？')).toEqual({ op: 'query', batchId: 'B-00001', page: 1 });
    expect(parse('台账 批次 第3页')).toEqual({ op: 'query', batches: true, page: 3 });
    expect(parse('台账 查 入库 RB67 1000元')?.op).toBe('query');
  });
  it('handles local dates, currency, grouped amounts and full-width text', () => {
    expect(parse('台账：昨天 入库 Mamiya RB67 １２，３４５日元，序列号：A-20，批次 B-00001')).toEqual({
      op: 'stock',
      date: '2026-01-01',
      title: 'Mamiya RB67',
      amount: 12345,
      currency: 'JPY',
      serial: 'A-20',
      batchId: 'B-00001',
    });
    expect(parse('/filmcam 入库 Nikon F3 880.50元')).toMatchObject({
      op: 'stock',
      date: '2026-01-02',
      amount: 880.5,
      currency: 'CNY',
    });
    expect(parse('台账 前天 F-01000 上架 1,500元')).toMatchObject({
      op: 'list',
      target: 'F-01000',
      targetPrice: 1500,
      date: '2025-12-31',
    });
    expect(parse('台账 上架 F-01000')).toEqual({ op: 'list', target: 'F-01000', date: '2026-01-02' });
    expect(parse('台账 追加费用 F-01000 快门检修 80.05元')).toMatchObject({
      op: 'cost',
      description: '快门检修',
      amount: 80.05,
      target: 'F-01000',
    });
    expect(parse('台账 RB67 邮费 5块')).toMatchObject({
      op: 'cost',
      description: '邮费',
      amount: 5,
      target: 'RB67',
    });
  });
  it('requires explicit buyer confirmation and treats fees as percentages or yuan', () => {
    expect(parse('台账 售出 F-00001 2500元 手续费 0元')).toMatchObject({
      op: 'sell',
      price: 2500,
      feeAmount: 0,
      buyerConfirmed: false,
    });
    expect(parse('台账 F-00001 卖出 2500元，手续费 1.6%，买家已确认收货')).toMatchObject({
      op: 'sell',
      price: 2500,
      feeRate: 1.6,
      buyerConfirmed: true,
    });
  });
  it.each([
    '入库 F3 2500',
    '入库 RB67 12000 20元',
    '入库 F3 自用 1200日元',
    '入库 F3 -250元',
    '入库 F3 0日元',
    '入库 F3 1.111元',
    '入库 F3 1,23日元',
    '入库 F3 99,999,999.01日元',
    '入库 F3 123.45 25元',
    '入库 F3 20美元',
    '入库 F3 20元 买入 F4 25元',
    '入库 RB67 2台 5000元',
    '入库 RB67 和 F3 3000元',
    '入库 RB67 5000元 另加运费 25元',
    '入库 预计 RB67 5000元',
    '入库 F3 500日元 批次 1',
    '入库 F3 500日元 序列号 A 序列号 B',
    '2026-02-31 入库 F3 500日元',
    '2026-01-03 入库 F3 10元',
    '入库 F3 500日元？',
    '别入库 F3 1000日元',
    '如果售出 F-00001 1000元',
    '售出 F-00001 1000元 手续费 1001元',
    '售出 F-00001 1000元 费率 120%',
    '售出 F-00001 1000元 手续费 10元 费率 1%',
    '售出 F-00001 1000元 买家还没确认收货',
    '售出 F-00001 1000元 未确认收货',
    'F-00001 已发货 1000元',
    '售出 F-00001 1000元 买家已确认收货吗',
    'F-00001 运费 20元 和 维修费 30元',
    '追加费用 F-00001 海关税费 25元',
    '追加费用 F-00001 国际运费 25元',
    '追加费用 F-00001 国际邮费 25元',
    'F-00001 运费 -20元',
    '售出 F-00001 1200日元',
    '台账 上架 F-00001',
    '上架 F-00001 1000元\n入库 F3 500元',
  ])('keeps ambiguous input private and declines to write %s', (text) => {
    expect(parse('台账 ' + text)?.op).toBe('invalid');
  });
});

describe('workbench manifest', () => {
  const path = '/api/agent/v1/pilgrim/filmcam';
  const summary = {
    name: 'summary',
    method: 'GET',
    path: path + '/summary',
    write: false,
    requiresIdempotencyKey: false,
    fields: {
      'batchId?': 'string',
      'id?': 'string',
      'q?': 'string',
      'offset?': 'integer',
      'limit?': 'integer',
    },
    scopes: ['filmcam:read', 'batch:read'],
  };
  const tools = (...items: unknown[]) => ({
    protocol: 'pilgrim.filmcam.v1',
    summaryUnit: 'CNY_minor',
    path,
    tools: items,
  });
  it('accepts read-only and refuses protocol or authorization drift', () => {
    expect(discoverCamera(tools(summary))).toEqual([]);
    for (const bad of [
      tools(),
      tools(summary, summary),
      tools({ ...summary, path: 'https://other.invalid/summary' }),
      tools({ ...summary, scopes: ['*'] }),
      tools({ ...summary, fields: {} }),
      { ...tools(summary), summaryUnit: 'CNY' },
      tools(summary, { ...summary, name: 'sell', method: 'POST', write: true }),
    ])
      expect(() => discoverCamera(bad)).toThrow(CameraRejected);
  });
});

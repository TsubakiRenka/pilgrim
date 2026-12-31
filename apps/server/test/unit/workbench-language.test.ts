import { describe, it, expect } from 'vitest';
import { interpret, mayBeWorkbench, type Dialogue } from '../../src/domain/workbench-language.js';
const now = Date.parse('2026-02-05T16:15:00.000Z');
const last = { focus: { id: 'F-00001', title: 'RB67', batchId: 'B-00021' } };
const read = (s: string, state: Dialogue = {}) => {
  const result = interpret(s, state, true, now);
  if (result) expect(mayBeWorkbench(s), s).toBe(true);
  return result;
};
describe('聊天中的台账和个人支出', () => {
  it('只在明确语义下确定日期、机型和原币', () => {
    expect(read('昨天在日本收了台RB67，花了12000日元。')).toMatchObject({
      kind: 'camera',
      intent: { op: 'stock', title: 'RB67', currency: 'JPY', amount: 12000, date: '2026-02-05' },
    });
    expect(read('前天在日本买了一台 Nikon F3，花了 １２，０００ 日元')).toMatchObject({
      kind: 'camera',
      intent: { title: 'Nikon F3', amount: 12000, currency: 'JPY', date: '2026-02-04' },
    });
    expect(read('今天收了台RB67，花了1万2日元')).toMatchObject({ kind: 'camera', intent: { amount: 12000 } });
    expect(read('今天收了台RB67，花了12000')).toMatchObject({ kind: 'ask' });
    expect(read('帮我把RB67上架，标价2500元')).toMatchObject({
      kind: 'camera',
      intent: { op: 'list', target: 'RB67', targetPrice: 2500 },
    });
    expect(read('查一下RB67的成本')).toMatchObject({
      kind: 'camera',
      intent: { op: 'query', target: 'RB67' },
    });
  });
  it('自然语言可以关闭，原指令不依赖开关', () => {
    expect(interpret('午饭花了15元', {}, false, now)).toBeUndefined();
    expect(interpret('记账 买菜15块', {}, false, now)).toMatchObject({
      kind: 'expense',
      entry: { title: '买菜', amountMinor: 1500 },
    });
    expect(interpret('台账 入库 RB67 8000日元', {}, false, now)).toMatchObject({
      kind: 'camera',
      intent: { op: 'stock' },
    });
  });
  it('快捷指令优先，明确记个人维修支出不会改机器成本', () => {
    expect(read('记账 维修费80元', last)).toMatchObject({
      kind: 'expense',
      entry: { title: '维修费', amountMinor: 8000 },
    });
    expect(read('记账 午饭花了20元')).toMatchObject({ kind: 'expense', entry: { title: '午饭' } });
  });
  it('可以补充机型的原币价、机器编号和收货价', () => {
    const r = read('刚才那台维修费80元');
    if (r?.kind !== 'ask') throw Error('缺少机器编号应追问');
    expect(read('F-00002', { pending: r.pending })).toMatchObject({
      kind: 'camera',
      intent: { op: 'cost', target: 'F-00002', amount: 80 },
    });
    const p = read('昨天在日本收了台 Nikon F3');
    if (p?.kind !== 'ask') throw Error('没有明确报价应追问');
    expect(read('12000', { pending: p.pending })).toMatchObject({ kind: 'ask' });
    expect(read('12000JPY', { pending: p.pending })).toMatchObject({
      kind: 'camera',
      intent: { op: 'stock', title: 'Nikon F3', amount: 12000, currency: 'JPY', date: '2026-02-05' },
    });
    expect(read('收了台 Nikon F3，12000日元')).toMatchObject({
      kind: 'camera',
      intent: { title: 'Nikon F3', amount: 12000 },
    });
    expect(read('帮我把这台挂闲鱼2500元', last)).toMatchObject({
      kind: 'camera',
      intent: { op: 'list', target: 'F-00001', targetPrice: 2500 },
    });
    expect(read('刚才那台挂咸鱼了', last)).toMatchObject({
      kind: 'camera',
      intent: { op: 'list', target: 'F-00001' },
    });
    expect(read('买家确认收货了，2500元', last)).toMatchObject({
      kind: 'camera',
      intent: { op: 'sell', target: 'F-00001', price: 2500, buyerConfirmed: true },
    });
  });
  it('机型和事项可以口语化，其他设备不会按相机入库', () => {
    expect(read('收了台GX680，800元')).toMatchObject({
      kind: 'camera',
      intent: { op: 'stock', title: 'GX680', amount: 800 },
    });
    expect(read('买了台相机 XYZ 1200元')).toMatchObject({
      kind: 'camera',
      intent: { op: 'stock', title: 'XYZ', amount: 1200 },
    });
    const ask = read('帮我记一下昨天午饭');
    if (ask?.kind !== 'ask') throw Error('缺少金额应追问');
    expect(read('20元', { pending: ask.pending })).toMatchObject({
      kind: 'expense',
      entry: { title: '午饭', amountMinor: 2000, date: '2026-02-05' },
    });
  });
  it('连续对话只跟随当前私聊里明确的机器或批次', () => {
    for (const text of ['那台RB67修了一下花了80', '这台维修又花了80块', '这台再加80元维修费']) {
      expect(read(text, last)).toMatchObject({
        kind: 'camera',
        intent: { op: 'cost', target: 'F-00001', amount: 80 },
      });
    }
    expect(read('这批还差多少钱回本？', last)).toMatchObject({
      kind: 'camera',
      intent: { op: 'query', batchId: 'B-00021' },
    });
    expect(read('刚才那批回本了吗', last)).toMatchObject({ kind: 'camera', intent: { batchId: 'B-00021' } });
    expect(read('这台维修又花了80块')).toMatchObject({ kind: 'ask' });
    expect(read('这台上架了，标价2500元', last)).toMatchObject({
      kind: 'camera',
      intent: { op: 'list', targetPrice: 2500 },
    });
    expect(read('这台卖了2500元，手续费25元', last)).toMatchObject({
      kind: 'camera',
      intent: { op: 'sell', buyerConfirmed: false, feeAmount: 25 },
    });
  });
  it('追问成交价后仍要求明确的收货信息', () => {
    const r = read('买家确认收货了，帮我记一下', last);
    expect(r).toMatchObject({ kind: 'ask' });
    if (r?.kind !== 'ask') throw Error();
    expect(read('2500元，手续费25元', { ...last, pending: r.pending })).toMatchObject({
      kind: 'camera',
      intent: { target: 'F-00001', op: 'sell', buyerConfirmed: true, price: 2500, feeAmount: 25 },
    });
  });
  it('区分日常开销和机器成本，按分记个人支出', () => {
    expect(read('昨天午饭花了28.5元，帮我记一下')).toMatchObject({
      kind: 'expense',
      entry: { title: '午饭', amountMinor: 2850, date: '2026-02-05' },
    });
    expect(read('帮我记一下，买菜花了15块')).toMatchObject({
      kind: 'expense',
      entry: { title: '买菜', amountMinor: 1500 },
    });
    expect(read('今天打车花了30块钱')).toMatchObject({
      kind: 'expense',
      entry: { title: '打车', amountMinor: 3000 },
    });
    expect(read('午饭花了28.50元', last)).toMatchObject({ kind: 'expense', entry: { title: '午饭' } });
    expect(read('维修费80元', last)?.kind).not.toBe('expense');
  });
  it.each([
    '我在看小说',
    '买了台 iPhone 16 花了5000元',
    '今天买了一台 PS5，花了3200元',
    '买了台咖啡机花了500元',
    '你觉得 RB67 怎么样？',
    '周末去日本玩吧',
    '2500元',
    '还记得我之前说过的话吗',
    '确认',
    '取消',
  ])('普通聊天照旧 %s', (s) => {
    expect(read(s)).toBeUndefined();
  });
  it.each([
    '明天准备买一台RB67，花了8000日元',
    '如果我买了一台RB67，花了12000日元',
    '今天午饭花了15元吗？',
    '他午饭花了15元',
    '我没买菜花了10元',
    '记账 朋友说午饭花了20元',
    '收了台RB67 12,34日元',
    '收了台 123 2500元',
    '台账 入库 RB67 价格不详',
    '记账 午饭20元晚饭30元',
    '买菜花了15元，又打车20元',
    '朋友说他买菜花了20元',
    '你觉得午饭花了20块贵吗',
    '例子：昨天买了一台F3花了1000元',
    '买家没确认收货',
    '那台发货了，2500元',
    '这台卖了2500元，买家还没确认收货',
    '这台买家拒收了',
    '昨天这台维修又花了-80元',
    '这台国际运费花了80元',
    '帮我记一下税费100元',
    '那台维修费50元和运费20元',
    '今天收了台RB67，花了12,34日元',
    '收入1000元',
    '午饭花了15美元',
    '今天收了两台RB67，花了24000日元',
    '帮我记一下午饭花了十几块',
  ])('不把猜测、引用、发货或多笔写入 %s', (s) => {
    const r = read(s, last);
    expect(r?.kind).not.toBe('expense');
    if (r?.kind === 'camera') expect(['help', 'query', 'invalid']).toContain(r.intent.op);
  });
});

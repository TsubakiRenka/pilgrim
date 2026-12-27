import { expect, test } from 'vitest';
import { expenseIntent, expenseReply } from '../../src/domain/expense-intent.js';
test('explicit CNY expense, exact minor units and local role voice', () => {
  expect(expenseIntent('记账“买菜15块”')).toEqual({ title: '买菜', amountMinor: 1500 });
  expect(expenseIntent('请帮我记一笔：咖啡 0.10元。')).toEqual({ title: '咖啡', amountMinor: 10 });
  expect(expenseIntent('帮我记账 今天买菜花了15块钱')).toEqual({ title: '买菜', amountMinor: 1500 });
  expect(expenseReply('买菜', 1500, '外冷内热')).toBe('嗯，买菜花了 15 元。帮你记好了。');
  expect(expenseReply('咖啡', 1205, '活泼')).toContain('12.05 元');
});
test('discussion is not an instruction', () => {
  for (const s of [
    '买菜15块',
    '别记账 买菜15块',
    '她说记账 买菜15元',
    '如果我说记账买菜15元',
    '今天花了15元',
  ])
    expect(expenseIntent(s)).toBeUndefined();
});
test('ambiguous, compound, unsupported or invalid values never dispatch', () => {
  for (const s of [
    '举例买菜15块',
    '用法比如买菜15块',
    '工资300元',
    '暂时跳过午饭16元',
    '买菜',
    '买菜15',
    '买菜0元',
    '买菜1.123元',
    '买菜15元打车20元',
    '买菜15元？',
    '收入工资123元',
    '买菜-15块',
    '昨天买菜15块',
    '买菜约15元',
    '撤销买菜15元',
    '买菜15美元',
    '买菜1万元',
    '买菜十元',
    '取消买菜20元',
    '买菜15块\\n其他',
  ])
    expect(expenseIntent('记账 ' + s)).toBeNull();
});

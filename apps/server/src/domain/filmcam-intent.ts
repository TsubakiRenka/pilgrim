import { z } from 'zod';

// undefined = ordinary conversation. An invalid prefixed message remains private.
type Query = { op: 'query'; target?: string; batchId?: string; batches?: true; page: number };
type Day = { date: string };
type Stock = {
  op: 'stock';
  title: string;
  amount: number;
  currency: 'JPY' | 'CNY';
  serial?: string;
  batchId?: string;
} & Day;
type Cost = { op: 'cost'; target: string; amount: number; description: string } & Day;
type List = { op: 'list'; target: string; targetPrice?: number } & Day;
type Sell = {
  op: 'sell';
  target: string;
  price: number;
  buyerConfirmed: boolean;
  feeRate?: number;
  feeAmount?: number;
} & Day;
export type CameraWrite = Stock | Cost | List | Sell;
export type CameraIntent = Query | CameraWrite | { op: 'help' } | { op: 'invalid'; text: string };

export const cameraHelp = [
  '用「台账」开头，一次处理一台。日期可在动作前写昨天或 2026-12-28。',
  '台账 查 RB67　或　台账 批次 B-00001',
  '台账 入库 RB67 12000日元 序列号 7788',
  '台账 上架 F-00001 2500元',
  '台账 F-00001 维修费 80元',
  '台账 售出 F-00001 2500元 手续费 25元',
  '只有买家确认收货才能记售出。也可用机型查找再点选。',
].join('\n');
const prefix = /^(?:请)?(?:帮我|给我|帮忙)?(?:胶片机台账|相机台账|台账|\/filmcam\b)/iu;
const invalid = (
  text = '没改台账。请核对编号、币种和金额，一次只写一台。发「台账 帮助」能看例子。',
): CameraIntent => ({ op: 'invalid', text });
const amount = String.raw`((?:0|[1-9]\d{0,7})(?:\.\d{1,2})?)`;
const target = String.raw`([A-Za-z0-9\p{Script=Han}][A-Za-z0-9\p{Script=Han} ._+\-/]{0,79}?)`;
const yuan = String.raw`(?:元|块钱?|人民币|CNY)`;
const stock = new RegExp(
  '^(?:入库|进货|买入) *' + target + ' +' + amount + ' *(日元|日币|JPY|円|元|人民币|CNY)(.*)$',
  'iu',
);
const listing = new RegExp('^(?:上架|在售) *' + target + '(?: +' + amount + ' *' + yuan + ')?$', 'iu');
const cost = new RegExp(
  '^(?:(?:追加费用|加费用|追加|费用|加) *)?' +
    target +
    ' +(?:追加|加)?([A-Za-z\\p{Script=Han}]{1,24}) *' +
    amount +
    ' *' +
    yuan +
    '$',
  'iu',
);
const selling = new RegExp(
  '^(?:售出|卖出|已售|成交) *' +
    target +
    ' +' +
    amount +
    ' *' +
    yuan +
    '(?: *(?:手续费|平台费|费率) *' +
    amount +
    ' *(' +
    yuan +
    '|%))?$',
  'iu',
);
const forbidden =
  /台账|买入|在售|出售|自用|自留|留用|待定|未付|估价|未买|不要执行|拟购|(?:和|及|两台|两部|一共|共计|各自|预估|约为|假定|能否|演示|请问|例子|或者|大于|小于|超过|低于)|[0-9一二三四五六七八九十百千两] *(?:台|部|件|套|个)|不(?:要|是|用|确定|记|加|能|卖|买|入|上)|没|别|勿|取消|撤销|退货|退回|删除|修改|转发|样例|举例|测试|假如|假设|比如|可能|准备|打算|大约|预计|估计|预算|大概|仅供|如果|是否|尚未|还未|未确认|未收货|发货|确认收货|买家|明天|后天|昨天|前天|上周|上月|去年|今天|合计|总计|[?？]|(?:元|日币|円|块钱?) *[和再及加]|[\d.] *(?:元|円|块|日币|JPY|CNY|USD|HKD|美元|欧元|日元|港币)|\d{4}-\d\d-\d\d|(?:再|同时|另外|顺便|以及)|(?:入库|上架|卖出|售出|进货|已售|成交|记账)/iu;
const labels =
  /^(?:运费|邮费|快递费?|寄件费?|保养费?|维护费?|维修费?|修理费?|清洁费?|包装费?|检测费?|配件费?|耗材费?|清洗费?|清灰费?|整备费?|手续费|平台费|其他费用|其他)$/u;
function validTarget(x: string) {
  return (
    !forbidden.test(x) &&
    !/(?:^| )\d+\.\d+(?: |$)/.test(x) &&
    !/[+\-/]$/.test(x) &&
    !/(?:万|亿|千|百|约|左右|费用|手续费|费率|块钱|日元|人民币)$/.test(x)
  );
}
export function shanghaiDay(now = Date.now()) {
  return new Date(now + 8 * 3600_000).toISOString().slice(0, 10);
}
export function cameraIntent(raw: string, now = Date.now()): CameraIntent | undefined {
  const input = raw.trim().normalize('NFKC');
  if (!prefix.test(input)) return;
  if (input.length > 220 || /[\r\n\u0000-\u001f]/.test(input)) return invalid();
  let body = input
    .replace(prefix, '')
    .replace(/^[: ,]+/, '')
    .replace(/[。!]$/, '')
    .trim()
    .replace(/ +/g, ' ');
  if (!body || /^(?:帮助|怎么用|示例)$/.test(body)) return { op: 'help' };
  const pageMatch = / +第?([1-9]\d{0,3})页$/.exec(body);
  const page = Number(pageMatch?.[1] || 1);
  const q = (pageMatch ? body.slice(0, pageMatch.index) : body).replace(/[?？]$/, '').trim();
  if (
    /^(?:查|查询|查看|看看|看)? *(?:概况|汇总|总览|库存|仓库|回本|回本情况|回本了没|回本了吗|赚了多少|利润|全部|所有机器|列表)$/.test(
      q,
    )
  )
    return { op: 'query', page };
  if (/^(?:查|查询|查看|看看|看)? *批次(?:列表)?$/.test(q)) return { op: 'query', page, batches: true };
  const batch =
    /^(?:查询|查看|查|看看|看)? *(?:批次 *)?(B-\d+)(?: *(?:还差多少|回本了没|回本了吗|回本|利润|赚了多少|回本情况))?$/i.exec(
      q,
    );
  if (batch) return { op: 'query', page, batchId: batch[1]!.toUpperCase() };
  const search = /^(?:查询|查看|查下|查|看看|看|搜索) *(.{1,80})$/.exec(q);
  if (search || /^F-\d+$/i.test(q)) return { op: 'query', page, target: (search?.[1] || q).trim() };
  if (pageMatch || /[?？]/.test(body)) return invalid();
  let date = shanghaiDay(now);
  const day = /^(今天|昨天|前天|\d{4}-\d{2}-\d{2}) */.exec(body);
  if (day) {
    body = body.slice(day[0].length);
    date =
      day[1] === '昨天'
        ? shanghaiDay(now - 86400000)
        : day[1] === '前天'
          ? shanghaiDay(now - 172800000)
          : day[1] === '今天'
            ? date
            : day[1]!;
    if (!z.string().date().safeParse(date).success || date > shanghaiDay(now))
      return invalid('日期不对，没改台账。请用今天或更早的实际日期。');
  }
  // Strip only complete thousands groups. A misplaced comma must never
  // turn the last group into a smaller price and the first into a model.
  body = body.replace(
    /(^| |费)([1-9]\d{0,2}(?:,\d{3})+)(?=(?:\.\d{1,2})? *(?:日元|日币|JPY|円|元|人民币|CNY|块))/gi,
    (_, prefix: string, digits: string) => prefix + digits.replaceAll(',', ''),
  );
  if (/\d *, *\d/.test(body)) return invalid();
  body = body.replace(/ *, */g, ' ').trim();
  const s = stock.exec(body);
  if (s) {
    if (
      /(?:^| )\d{4,}(?: |$)/.test(s[1]!) ||
      !validTarget(s[1]!) ||
      !(Number(s[2]) > 0) ||
      Number(s[2]) > 99999999
    )
      return invalid();
    const item: Stock = {
      op: 'stock',
      title: s[1]!,
      amount: Number(s[2]),
      currency: /^(日元|日币|JPY|円)$/i.test(s[3]!) ? 'JPY' : 'CNY',
      date,
    };
    let rest = s[4]!.trim();
    while (rest) {
      const extra = /^(批次|序列号|机身号|编号|SN)[: ]*([A-Za-z0-9_-]{1,40})(?: +|$)/i.exec(rest);
      if (!extra) return invalid();
      if (extra[1] === '批次') {
        if (item.batchId || !/^B-\d+$/i.test(extra[2]!)) return invalid();
        item.batchId = extra[2]!.toUpperCase();
      } else {
        if (item.serial) return invalid();
        item.serial = extra[2]!;
      }
      rest = rest.slice(extra[0].length);
    }
    return item;
  }
  const confirmed = /(?:^| *)(?:买家已确认收货|买家确认收货了|买家已经确认收货|买家已收货并确认)$/.exec(body);
  if (confirmed) body = body.slice(0, confirmed.index).trim();
  body = body.replace(/^(.{1,80}?) +(上架|售出|卖出|已售|成交)(?= |$)/, '$2 $1');
  const sale = selling.exec(body);
  if (sale && validTarget(sale[1]!) && Number(sale[2]) > 0 && Number(sale[2]) <= 99999999) {
    const item: Sell = {
      op: 'sell',
      target: sale[1]!,
      date,
      price: Number(sale[2]),
      buyerConfirmed: !!confirmed,
    };
    if (sale[3]) {
      if (sale[4] === '%') item.feeRate = Number(sale[3]);
      else item.feeAmount = Number(sale[3]);
      if ((item.feeRate ?? 0) > 100 || (item.feeAmount ?? 0) > item.price)
        return invalid('手续费超过范围，没记售出。');
    }
    return item;
  }
  if (confirmed || /发货|收货|买家/.test(body))
    return invalid('没有记售出。等买家确认收货后，再发「台账 售出 F-00001 2500元」。');
  if (/自用|自留|留用|结算|结清|批次运费|国际运费|海关|关税/.test(body))
    return invalid('没改台账。自用、批次结算、国际运费和税费请在工作台核对后录入。');
  const l = listing.exec(body);
  if (l && validTarget(l[1]!) && (!l[2] || (Number(l[2]) > 0 && Number(l[2]) <= 99999999)))
    return { op: 'list', target: l[1]!, date, ...(l[2] ? { targetPrice: Number(l[2]) } : {}) };
  const c = cost.exec(body);
  if (c && validTarget(c[1]!) && Number(c[3]) > 0 && Number(c[3]) <= 99999999) {
    if (!labels.test(c[2]!) && !/^(?:追加费用|追加|费用|加费用) /.test(body)) return invalid();
    if (forbidden.test(c[2]!) || /国际|跨境|税|海关|批次/.test(c[2]!))
      return invalid('没改台账。国际运费和关税请到工作台按批次录入。');
    return { op: 'cost', target: c[1]!, date, description: c[2]!, amount: Number(c[3]) };
  }
  return invalid();
}

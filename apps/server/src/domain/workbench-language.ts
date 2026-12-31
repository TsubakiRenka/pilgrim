import { cameraIntent, shanghaiDay, type CameraIntent } from './filmcam-intent.js';
import { expenseIntent } from './expense-intent.js';

export type Focus = { id?: string; title?: string; batchId?: string | null };
type Pending = { field: 'stock' | 'price' | 'target' | 'expense' | 'sale'; before: string; after: string };
export type Dialogue = {
  focus?: Focus;
  pending?: Pending;
  picks?: { code: string; ticket: string; sale: boolean }[];
};
type Interpretation =
  | { kind: 'camera'; intent: CameraIntent }
  | { kind: 'expense'; entry: { title: string; amountMinor: number; date?: string } }
  | { kind: 'ask'; text: string; pending: Pending }
  | { kind: 'notice'; text: string; keepFocus?: boolean }
  | { kind: 'cancel'; text: string }
  | { kind: 'pick'; code: string; sale: boolean };
const notice = (text: string): Interpretation => ({ kind: 'notice', text });
const ask = (text: string, field: Pending['field'], before: string, after = ''): Interpretation => ({
  kind: 'ask',
  text,
  pending: { field, before, after },
});
const invalid = () => notice('没记入。请一次只说一笔，写清机型或事项、金额和币种。');
const needId = '你指的是哪台？请回复台账编号，例如 F-00001。';
const noSale = '没有记售出。买家确认收货后再告诉我成交价。';
const confirm = ' 买家已确认收货';
const token = /^(选|选择|买家已确认收货|确认收货) *(\d{4,6})$/;
const cancellation = /^(?:取消|算了|不记了|取消记账|取消台账|取消选择)$/;
const cash = /^(?:[1-9]\d{0,7}|0)(?:\.\d{1,2})? *(?:元|块钱?|人民币|CNY|日元|日币|JPY|円)?$/i;
const saleCash =
  /^(\d+(?:\.\d{1,2})?) *(?:元|块钱?|人民币|CNY)?(?:[ ,]*(?:手续费|平台费|费率) *\d+(?:\.\d{1,2})? *(?:元|块钱?|%))?$/i;
const reference = /^(?:(?:刚才|刚刚|上面|前面|之前)?[这那一]台|它|这个机子|这部|那部)/;
const model =
  /^(?:F-\d+|[A-Za-z0-9][A-Za-z0-9_./+-]*(?: [A-Za-z0-9][A-Za-z0-9_./+-]*){0,4}|(?:佳能|尼康|玛米亚|美能达|宾得|富士|奥林巴斯|徕卡|哈苏|康泰时|禄来|柯尼卡|勃朗尼卡) *[A-Za-z0-9][A-Za-z0-9_./+ -]*)$/i;
// "买了台…" also describes phones, computers and other everyday purchases.
// For an unfamiliar name require an explicit camera cue or the existing 台账 command.
const cameraName =
  /^(?:佳能|尼康|玛米亚|美能达|宾得|富士|奥林巴斯|徕卡|哈苏|康泰时|禄来|柯尼卡|勃朗尼卡|(?:Nikon|Canon|Mamiya|Pentax|Fujifilm|Fuji|Olympus|Minolta|Leica|Hasselblad|Contax|Konica|Rollei(?:flex)?|Bronica|Yashica|Ricoh|Polaroid|Voigtlander|Minox|Linhof|Kodak)(?= |\d|$)|(?:RB67|RZ67|GX680|GW690|GSW690|GA645|M645|AE-?1|A-1|F-?1|F[2-6]|FM[23]?|FE2?|FA|OM-?[1-4]|X-?700|M[2-7]|MP|G[12]|T[23]|500C|503C)[a-z]*(?: |$))/i;
const expenseWords =
  /^(?:早饭|早餐|午饭|中饭|午餐|晚饭|晚餐|夜宵|吃饭|买菜|菜钱|买水果|水果|外卖|点外卖|打车|出租车|地铁|坐地铁|公交|坐公交|车费|停车|停车费|加油|加油费|交通费|咖啡|买咖啡|奶茶|买奶茶|饮料|买水|零食|超市|购物|日用品|房租|水费|电费|话费|网费|充话费|买胶卷|胶卷|冲洗胶卷|冲扫|洗照片|买书|电影票|看电影)$/;
const excluded =
  /[?？“”「」"'<>;；\r\n]|(?:如果|假如|比如|示例|样例|例子|演示|测试|转发|准备|打算|可能|预计|预算|估计|大约|大概|差不多|好像|似乎|应该|还没|尚未|未确认|未收货|没确认|没收货|不确定|拒收|退款|退货|取消|撤回|不要|别记|不记|不想|明天|后天|下周|上月|上周|还没|问问|需不需要|要不要|听说|朋友说|再买|或者|总共|合计|两笔|一起|还有|顺便|以及|然后|他花|她花|他说|她说|别人|还给|报销|借钱|收入|赠送|发货|已拍下|下单了|卖给|收款|已付款|国际|跨境|海关|关税|税费)/;
const expenseExcluded =
  /相机|机身|胶片机|买家|卖出|售出|进货|维修|修理|手续费|维护|运费|快递费|台账|平台费|费率|批次|这台|那台|税|入库|上架|日元|日币|美元|港币|欧元/;
function camera(line: string, now: number): Interpretation {
  const intent = cameraIntent('台账 ' + line, now);
  return intent ? { kind: 'camera', intent } : invalid();
}
function yuan(s: string) {
  return /\d$/.test(s) ? s + '元' : s;
}
function stockPrice(s: string) {
  return s.replace(/块钱?$/, '元');
}
function isModel(s: string) {
  return model.test(s) && /[a-z\p{Script=Han}]/iu.test(s);
}
function money(s: string) {
  return s
    .replace(
      /(^|[^a-z\d.,])([1-9]\d{0,2}(?:,\d{3})+)(?=(?:\.\d{1,2})? *(?:日元|日币|JPY|円|元|人民币|CNY|块))/gi,
      (_, p: string, n: string) => p + n.replaceAll(',', ''),
    )
    .replace(
      /(^|[^\d.,])([1-9]\d{0,3})万([1-9])?(?= *(?:日元|日币|円|元|人民币|块))/g,
      (_, p: string, n: string, f: string) => p + String(Number(n) * 10000 + Number(f || 0) * 1000),
    );
}
function fill(p: Pending, body: string, now: number): Interpretation | undefined {
  if (p.field === 'target' && /^F-\d+$/i.test(body)) return camera(p.before + body + p.after, now);
  if (p.field === 'stock' && cash.test(body)) {
    if (/\d$/.test(body))
      return ask('进货价需要币种，请带上日元或人民币再发一次。', 'stock', p.before, p.after);
    return camera(p.before + stockPrice(body) + p.after, now);
  }
  if (p.field === 'price' && saleCash.test(body)) return camera(p.before + yuan(body) + p.after, now);
  if (p.field === 'sale') {
    const parts = /^(F-\d+) +(.+)$/i.exec(body);
    if (parts && saleCash.test(parts[2]!))
      return camera(p.before + parts[1] + ' ' + yuan(parts[2]!) + p.after, now);
  }
  if (p.field === 'expense' && cash.test(body)) {
    const entry = expenseIntent('记账 ' + p.before + ' ' + yuan(body));
    return entry ? { kind: 'expense', entry: { ...entry, date: p.after } } : invalid();
  }
  if (/^[\d.,]+ *(?:元|日元|块钱?)?$/.test(body) || /^F-\d+$/i.test(body)) return invalid();
}
// Fast filter for the two ingress paths. Replies containing just a price or a choice
// are consumed only when the same conversation has an unexpired question.
export function mayBeWorkbench(text: string) {
  return /台账|记账|记一|记下|记个|记到|记了|帮我记|给我记|买家|收货|回本|上架|闲鱼|咸鱼|在售|库存|进货|入库|成本|利润|赚了多少|还差多少|批次|售出|卖了|卖出|成交|买了?一?台|收了?一?台|入手|购入|买入|进了|花了|花费|付了|用了|支出|快递费|运费|维修|维护|保养|修理|修了|配件|清洁|整备|邮费|这台|那台|手续费|平台费|日币|JPY|CNY|[元块円]|\/filmcam|^(?:选|取消|算了|不记了|F-\d+|[\d.]+$)/iu.test(
    text.trim().normalize('NFKC'),
  );
}
export function interpret(
  raw: string,
  ctx: Dialogue,
  natural: boolean,
  now = Date.now(),
): Interpretation | undefined {
  const direct = cameraIntent(raw, now);
  if (direct) return { kind: 'camera', intent: direct };
  const expense = expenseIntent(raw);
  const input = raw
    .trim()
    .normalize('NFKC')
    .replace(/[。!]+$/, '')
    .trim();
  const pick = token.exec(input);
  if (pick) return { kind: 'pick', code: pick[2]!, sale: pick[1]!.endsWith('收货') };
  if ((ctx.pending || ctx.picks) && cancellation.test(input))
    return { kind: 'cancel', text: '已取消，没有写入。' };
  if (
    expense &&
    (!natural ||
      (!excluded.test(input) && !/(?:这台|那台|台账|买家|上架|进货|入库|售出|批次)/.test(expense.title)))
  )
    return { kind: 'expense', entry: expense };
  const fallback =
    expense === undefined
      ? undefined
      : notice('这笔还没记。请一次只说一笔人民币支出，比如「记账 买菜15元」。');
  if (!natural || input.length > 200 || !input) return fallback;
  let body = money(input).replace(/ +/g, ' ');
  if (ctx.pending) {
    const filled = fill(ctx.pending, body, now);
    if (filled) return filled;
  }
  const batch =
    /^(?:帮我)?(?:看看|看下|查下|查一下)? *(?:刚才|刚刚|上面|前面|之前)?(?:这|那)(?:一)?批(?:货|机器)? *(?:还差多少(?:钱|元)?(?:才能|能|才)?回本|回本了?吗|回本了没|赚了多少|利润多少|成本多少|还差多少)[?]?$/.test(
      body,
    );
  if (batch)
    return ctx.focus?.batchId
      ? camera(ctx.focus.batchId, now)
      : notice('还没确定批次。发「台账 批次」查编号，再发「台账 批次 B-00001」。');
  const lookup =
    /^(?:帮我)?(?:查一下|查下|查查|查|看看|看下) *(.*?)(?:的)?(?:台账|库存|成本|利润|回本情况|批次)[?]?$/.exec(
      body,
    );
  if (lookup) {
    const t = lookup[1]!.trim();
    if (!t && /库存|台账|回本情况|批次/.test(body))
      return camera(body.includes('批次') ? '批次' : '库存', now);
    if (reference.test(t) && ctx.focus?.id && !t.replace(reference, '').trim())
      return camera(ctx.focus.id, now);
    if (isModel(t)) return camera('查 ' + t, now);
  }
  if (/(?:买家|这台|那台|F-\d+).*(?:没确认|未确认|未收货|没收货|已发货|发货了|拒收|退货)/i.test(body))
    return {
      kind: 'notice',
      text: noSale,
      keepFocus: /^(?:这台|那台|买家)(?:已经|已|还|没|尚|未|发货|拒收|退货)/.test(body),
    };
  if (excluded.test(body)) return fallback;
  const explicit = /(?:记账|帮我记|给我记|记一下|记一笔|记个账|记下来|记到.*账)/.test(body);
  body = body
    .replace(
      /^(?:请)?(?:麻烦)?(?:(?:帮我|给我)?(?:记一笔账?|记一下|记个账|记下来|记账|记下)|帮我|给我)[ ,:]*/,
      '',
    )
    .replace(/[ ,]*(?:请)?(?:帮我|给我)?(?:记一笔账?|记一下|记个账|记下来|记账|记下)$/, '')
    .trim();
  const when = /^(?:我)?(今天|今日|昨天|前天)?[ ,]*(?:我)? */.exec(body)!;
  const date = shanghaiDay(now - (when[1] === '昨天' ? 1 : when[1] === '前天' ? 2 : 0) * 86400000);
  body = body.slice(when[0].length).trim();
  const purchase =
    /^(?:在日本|从日本|日本)?(?:收了|收|买了|买入了?|购入了?|入手了?|进了)(?:一)?台 *(.+)$/.exec(body);
  if (purchase) {
    // Anchor the price at the end so a space in “Nikon F3” is not a delimiter.
    const detail = purchase[1]!;
    const split =
      /^(.+?)[ ,]*(?:花了|买成|进价|花费|用了|价格是|价格|付了) *(.+)$/.exec(detail) ??
      /^(.+?)[ ,]+(\d+(?:\.\d+)? *(?:日元|日币|JPY|円|元|人民币|CNY|块钱?)?)$/i.exec(detail);
    const label = (split?.[1] ?? detail).trim();
    const name = label.replace(/^(?:胶片相机|胶片机|相机) *| *(?:胶片相机|胶片机|相机)$/g, '');
    if (label === name && !cameraName.test(name)) return fallback;
    const value = split?.[2]?.trim();
    if (!isModel(name) || /(?:^| )\d+ *, *\d/.test(detail)) return invalid();
    const line = date + ' 入库 ' + name + ' ';
    if (!value || /^[0-9.]+$/.test(value))
      return ask(name + ' 的进货价是多少？请写上币种，例如「12000日元」或「600元」。', 'stock', line);
    if (!cash.test(value)) return invalid();
    return camera(line + stockPrice(value), now);
  }
  function machine(value: string) {
    const named = value.replace(reference, '').trim();
    if (named && !isModel(named)) return null;
    if (!named) return value && reference.test(value) ? ctx.focus?.id : undefined;
    if (reference.test(value) && ctx.focus?.title?.toLowerCase() === named.toLowerCase()) return ctx.focus.id;
    return named;
  }
  const linked = (value: string, op: string, rest: string): Interpretation => {
    const target = machine(value);
    if (target === null) return invalid();
    const before = date + ' ' + op + ' ';
    return target ? camera(before + target + rest, now) : ask(needId, 'target', before, rest);
  };
  const cost =
    /^(.{0,66}?)(维修费?|维护费?|修理费?|保养费?|快递费?|邮费|运费|配件费?|清洁费?|修了一下|修了|整备费?|手续费|平台费)(?:又|再|了|,| )*(?:花了|用了|付了|花费|加了|追加|加)? *(\d+(?:\.\d{1,2})?) *(?:元|块钱?|人民币)?$/.exec(
      body,
    );
  const add =
    /^(.{1,66}?)(?:再加|追加|加上|加) *(\d+(?:\.\d{1,2})?) *(?:元|块钱?|人民币) *(维修费|维护费|修理费|保养费|快递费|邮费|运费|配件费|清洁费|整备费|手续费|平台费)$/.exec(
      body,
    );
  if ((cost || add) && !/买家|卖了|卖出|售出|成交|售价/.test(body)) {
    const name = (cost || add)![1]!.trim();
    const desc = cost ? cost[2]!.replace(/^修了.*$/, '维修费') : add![3]!;
    const value = cost ? cost[3]! : add![2]!;
    if (!name && !ctx.focus?.id && !explicit) return fallback;
    return linked(name, '追加费用', ' ' + desc + ' ' + value + '元');
  }
  const listing =
    /^(?:把)?(.{1,65}?)(?:已经|已)?(?:上架了?(?:到?[闲咸]鱼)?|挂(?:到|上|在)?[闲咸]鱼了?)(?:[ ,]*(?:标价|价格|售价|挂|卖)? *(\d+(?:\.\d{1,2})?) *(?:元|块钱?|人民币))?$/.exec(
      body,
    );
  if (listing) {
    const item = listing[1]!.trim();
    if (!reference.test(item) && !isModel(item)) return fallback;
    return linked(item, '上架', listing[2] ? ' ' + listing[2] + '元' : '');
  }
  const receipt = /(?:买家(?:已经|已)?确认收货(?:了)?|买家已收货并确认)/;
  const confirmed = receipt.test(body);
  const saleLine = body.replace(receipt, ' ').replace(/^[ ,]+|[ ,]+$/g, '');
  const sale = /^(.{0,65}?)(?:卖了|卖出|售出|成交价?|售价)(?:了|是|为)? *(.+)$/.exec(saleLine);
  if (sale || confirmed) {
    const amountOnly = confirmed && !sale && saleCash.test(saleLine);
    const name = (sale?.[1] ?? (amountOnly ? '' : saleLine)).replace(/[ ,]+$/, '').trim();
    if (!name && !confirmed && !explicit && !ctx.focus?.id) return fallback;
    const id = machine(name || '这台');
    if (id === null) return fallback ?? invalid();
    const after = confirmed ? confirm : '';
    const price = amountOnly ? saleLine : sale?.[2]?.trim();
    if (!price) {
      if (!id)
        return ask(
          '是哪台机器，成交价多少？请回复「F-00001 2500元」这样的编号和价格。',
          'sale',
          date + ' 售出 ',
          after,
        );
      return ask(
        id + ' 成交价是多少？可回复「2500元 手续费25元」。',
        'price',
        date + ' 售出 ' + id + ' ',
        after,
      );
    }
    if (!saleCash.test(price)) return invalid();
    return linked(name || '这台', '售出', ' ' + yuan(price) + after);
  }
  const spent =
    /^([\p{Script=Han}a-zA-Z]{1,24}?) *(?:花了|用了|支付了|付了|花费了?|支出|消费了?) *(\d+(?:\.\d{1,2})?) *(元|人民币|块钱?)?$/u.exec(
      body,
    );
  if (spent && !expenseExcluded.test(spent[1]!) && (explicit || expenseWords.test(spent[1]!))) {
    if (!spent[3]) return ask('这笔支出的人民币金额是多少？例如「28.50元」。', 'expense', spent[1]!, date);
    const entry = expenseIntent('记账 ' + spent[1] + spent[2] + spent[3]);
    return entry ? { kind: 'expense', entry: { ...entry, date } } : invalid();
  }
  if (explicit && expenseWords.test(body))
    return ask(body + '花了多少？请回复人民币金额，例如「28元」。', 'expense', body, date);
  if (explicit && !expenseExcluded.test(body)) {
    const entry = expenseIntent('记账 ' + body);
    if (entry) return { kind: 'expense', entry: { ...entry, date } };
    return invalid();
  }
  return fallback;
}

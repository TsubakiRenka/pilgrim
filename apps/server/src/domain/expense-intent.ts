// Deliberately strict: no LLM, forwarded content, amount guesses or multiple records.
const prefix = /^(?:请)?(?:帮我|给我|帮忙)?(?:记账|记一笔账?)/u;
export function expenseIntent(raw: string) {
  const text = raw.trim();
  if (!prefix.test(text)) return undefined;
  if (text.length > 96 || /[\r\n]/u.test(text)) return null;
  const body = text
    .replace(prefix, '')
    .replace(/^[\t ：:,，]+/u, '')
    .replace(/[。！!]$/u, '')
    .trim();
  const unquoted =
    (body.startsWith('“') && body.endsWith('”')) || (body.startsWith('"') && body.endsWith('"'))
      ? body.slice(1, -1).trim()
      : body;
  const description = unquoted
    .replace(/^(?:今天|今日)?(?:支出|消费)?[ ]*/u, '')
    .replace(/(?:花了|花费|用了|付了)[ ]*(?=[0-9])/u, '');
  const m =
    /^([\p{Script=Han}A-Za-z]{1,24})[ ]*(0|[1-9]\d{0,5})(?:\.(\d{1,2}))?[ ]*(?:块钱?|元|人民币)$/u.exec(
      description,
    );
  if (
    !m ||
    /[不没别勿否疑或约退昨明前后改删撤欠借还收赚转猜若想问假设试例万亿两零〇一二三四五六七八九十百千半几多至]|如|比如|演示|样例|模板|能否|要不要|怎么|如何|打个比方|规则|功能|指令|暂停|停止|忘记|跳过|下周|下月|周末|上周|上月|去年|明年|英镑|韩币|港元|预估|预计|大约|估计|准备|合计|总计|保留|关闭|打开|支出|消费|记账|结余|入账|到账|卖出|工资|红包|报销|余额|盈利|奖金|分红|美元|日元|欧元|港币|大概|可能|预算|取消|测试|块|元|以及|还有|加上|和|再|顺便|计划|打算|是否|需要|确认|应该|大于|小于|超过|少于|花了|USD|HKD|JPY|EUR/i.test(
      m[1]!,
    )
  )
    return null;
  const amountMinor = Number(m[2]) * 100 + Number((m[3] ?? '').padEnd(2, '0'));
  return amountMinor > 0 ? { title: m[1]!, amountMinor } : null;
}
export function expenseReply(title: string, minor: number, style: string) {
  const money = (minor / 100)
    .toFixed(2)
    .replace(/\.00$/, '')
    .replace(/(\.\d)0$/, '$1');
  if (/冷|寡言|简短|简洁|淡|克制|彼方/.test(style))
    return '嗯，' + title + '花了 ' + money + ' 元。帮你记好了。';
  if (/活泼|元气|俏皮|欢快/.test(style)) return '记好啦！' + title + '，支出 ' + money + ' 元。';
  return '好的，已经记好了，' + title + '花了 ' + money + ' 元。';
}

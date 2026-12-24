/** M15.5 收尾：兴趣来源分类（规则层，不调用模型）。用户反复委托不自动成为主体自身兴趣。 */
export type InterestSourceKind =
  | 'unknown'
  | 'user_interest'
  | 'user_delegation'
  | 'joint_interest'
  | 'self_interest'
  | 'temporary_curiosity';

const DELEGATION_PATTERN = /(帮我|替我|按我说|用户让|用户委托|委托我|代我|负责帮.{0,8}(看|查|整理|关注))/;
const CURIOSITY_PATTERN = /(突然好奇|忽然好奇|随便看看|临时好奇|一时好奇|偶尔刷到)/;
const JOINT_PATTERN = /(一起|我们共同|我们一起|共同兴趣|都感兴趣)/;
const USER_PATTERN = /(用户喜欢|用户关注|用户常看|主人喜欢|主人关注|我喜欢|我关注)/;

export function classifyInterestOwnership(input: {
  text?: string | null;
  ownerType?: string | null;
  explicitSourceKind?: string | null;
}): InterestSourceKind {
  const explicit = input.explicitSourceKind;
  if (
    explicit === 'unknown' || explicit === 'user_interest' || explicit === 'user_delegation' ||
    explicit === 'joint_interest' || explicit === 'self_interest' || explicit === 'temporary_curiosity'
  ) {
    return explicit;
  }
  const text = String(input.text ?? '');
  if (DELEGATION_PATTERN.test(text)) return 'user_delegation';
  if (JOINT_PATTERN.test(text)) return 'joint_interest';
  if (CURIOSITY_PATTERN.test(text)) return 'temporary_curiosity';
  if (USER_PATTERN.test(text)) return 'user_interest';
  if (input.ownerType === 'user') return 'user_interest';
  if (input.ownerType === 'joint') return 'joint_interest';
  if (input.ownerType === 'agent') return 'self_interest';
  return 'unknown';
}

/** 只有主体自身/共同/真实用户兴趣可参与自主活动召回；用户委托与临时好奇不能冒充稳定自身兴趣。 */
export function isStableAutonomousInterest(kind: string): boolean {
  return kind !== 'user_delegation' && kind !== 'temporary_curiosity' && kind !== 'unknown';
}

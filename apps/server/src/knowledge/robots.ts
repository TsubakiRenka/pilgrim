/**
 * 来源采集/只读网页抓取的 robots.txt 规则（轻量、可测试）：
 * - 优先匹配与 User-Agent 匹配的组；否则使用 `*` 组；无匹配组默认允许。
 * - 支持 Disallow / Allow 前缀与 `*`、`$` 通配；最长匹配优先，等长 Allow 胜出。
 * - 调用方负责对 robots.txt 返回 401/403 时 fail-closed（全部禁止），404/410 视为无规则允许。
 */
export const COLLECTOR_USER_AGENT = 'CompanionAI-KnowledgeCollector';

interface Rule {
  allow: boolean;
  pattern: string;
}

function agentMatches(agentToken: string, userAgent: string): boolean {
  const token = agentToken.trim().toLowerCase();
  if (!token) return false;
  if (token === '*') return true;
  return userAgent.toLowerCase().includes(token);
}

function parseGroups(robotsTxt: string): Array<{ agents: string[]; rules: Rule[] }> {
  const groups: Array<{ agents: string[]; rules: Rule[] }> = [];
  let current: { agents: string[]; rules: Rule[] } | null = null;
  let sawRule = false;
  for (const rawLine of robotsTxt.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) {
      if (current && sawRule) {
        current = null;
        sawRule = false;
      }
      continue;
    }
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (field === 'user-agent') {
      if (!current || sawRule) {
        current = { agents: [], rules: [] };
        groups.push(current);
        sawRule = false;
      }
      current.agents.push(value);
    } else if ((field === 'disallow' || field === 'allow') && current) {
      sawRule = true;
      // 空 Disallow 表示不限制。
      if (field === 'disallow' && value === '') continue;
      if (value) current.rules.push({ allow: field === 'allow', pattern: value });
    }
  }
  return groups;
}

function patternMatches(pattern: string, target: string): number | null {
  if (!pattern) return 0;
  let anchoredEnd = false;
  let p = pattern;
  if (p.endsWith('$')) {
    anchoredEnd = true;
    p = p.slice(0, -1);
  }
  const escaped = p
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  const re = new RegExp(`^${escaped}${anchoredEnd ? '$' : ''}`);
  const m = target.match(re);
  return m ? m[0].length : null;
}

export function isPathAllowedByRobots(
  robotsTxt: string,
  pathWithQuery: string,
  userAgent: string = COLLECTOR_USER_AGENT,
): boolean {
  if (!robotsTxt || !robotsTxt.trim()) return true;
  const groups = parseGroups(robotsTxt);
  const specific = groups.filter((g) => g.agents.some((a) => a.trim() !== '*' && agentMatches(a, userAgent)));
  const wildcard = groups.filter((g) => g.agents.some((a) => a.trim() === '*'));
  const chosen = specific.length > 0 ? specific : wildcard;
  if (chosen.length === 0) return true;
  let best: { allow: boolean; length: number } | null = null;
  for (const g of chosen) {
    for (const rule of g.rules) {
      const len = patternMatches(rule.pattern, pathWithQuery);
      if (len === null) continue;
      if (!best || len > best.length || (len === best.length && rule.allow && !best.allow)) {
        best = { allow: rule.allow, length: len };
      }
    }
  }
  return best ? best.allow : true;
}

/**
 * 从 robots.txt HTTP 状态判断（RFC 9309 fail-closed 口径）：
 * 401/403/429 与 5xx 一律按禁止处理（获取被拒/限流/服务器异常）；404/410 视为无规则允许。
 */
export function robotsStatusDisallowsAll(status: number): boolean {
  return status === 401 || status === 403 || status === 429 || status >= 500;
}

export function robotsStatusMeansAllowAll(status: number): boolean {
  return status === 404 || status === 410;
}

export type RobotsFetchDecision = 'deny' | 'allow_all' | 'parse' | 'unavailable_allow';

/** 抓取 robots.txt 后的处置（网络异常/超时由调用方按 deny 处理）。 */
export function classifyRobotsFetchStatus(status: number): RobotsFetchDecision {
  if (robotsStatusDisallowsAll(status)) return 'deny';
  if (robotsStatusMeansAllowAll(status)) return 'allow_all';
  if (status >= 200 && status < 300) return 'parse';
  if (status >= 400 && status < 500) return 'unavailable_allow';
  return 'deny';
}
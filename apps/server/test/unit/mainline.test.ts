import { describe, it, expect } from 'vitest';
import {
  createOperationCapabilitySchema,
  updateOperationCapabilitySchema,
} from '@companion/contracts';
import { isKnowledgeVisible } from '../../src/knowledge/retrieval-service.js';
import { isExplicitLocalPrivateIp } from '../../src/lib/safe-http.js';
import {
  classifyRobotsFetchStatus,
  isPathAllowedByRobots,
  robotsStatusDisallowsAll,
  robotsStatusMeansAllowAll,
} from '../../src/knowledge/robots.js';
import { assertCanMutateKnowledge } from '../../src/knowledge/knowledge-service.js';

const baseCreate = {
  capabilityKey: 'op.demo.get',
  title: 'Demo',
  riskLevel: 'R1' as const,
  method: 'GET' as const,
  pathTemplate: '/demo',
  inputSchema: { type: 'object' },
  outputSchema: { type: 'object' },
  allowedHosts: ['api.example.com'],
};

describe('主干收尾：操作能力 PATCH 契约行为', () => {
  it('只改 title 不要求同时携带 enabled/allowedHosts', () => {
    const parsed = updateOperationCapabilitySchema.parse({ expectedVersion: 3, title: '新标题' });
    expect(parsed.title).toBe('新标题');
    expect(parsed.allowedHosts).toBeUndefined();
  });

  it('只传 enabled:true 通过契约解析（合并现有 allowedHosts 后由服务端判定）', () => {
    const parsed = updateOperationCapabilitySchema.parse({ expectedVersion: 2, enabled: true });
    expect(parsed.enabled).toBe(true);
    expect(parsed.allowedHosts).toBeUndefined();
  });

  it('启用同时传空 allowedHosts 仍被拒绝；关闭能力允许', () => {
    expect(() =>
      updateOperationCapabilitySchema.parse({ expectedVersion: 2, enabled: true, allowedHosts: [] }),
    ).toThrow();
    const off = updateOperationCapabilitySchema.parse({ expectedVersion: 2, enabled: false });
    expect(off.enabled).toBe(false);
  });

  it('POST 创建仍必须提供合法 allowedHosts', () => {
    expect(createOperationCapabilitySchema.safeParse(baseCreate).success).toBe(true);
    expect(
      createOperationCapabilitySchema.safeParse({ ...baseCreate, allowedHosts: [] }).success,
    ).toBe(false);
    const { allowedHosts: _omitted, ...missing } = baseCreate;
    expect(createOperationCapabilitySchema.safeParse(missing).success).toBe(false);
  });
});

describe('主干收尾：可见域与出站安全行为', () => {
  const ctx = { tenantId: 't1', agentId: 'a1', userId: 'u1' };
  it('跨用户私有知识不可见，同用户/同 Agent 可见', () => {
    const otherUser = { tenantId: 't1', agentId: 'a1', ownerUserId: 'u2', visibilityScope: 'user' };
    const sameUser = { tenantId: 't1', agentId: 'a1', ownerUserId: 'u1', visibilityScope: 'user' };
    const otherAgent = { tenantId: 't1', agentId: 'a2', ownerUserId: 'u1', visibilityScope: 'agent' };
    const tenantScope = { tenantId: 't1', agentId: 'a2', ownerUserId: 'u2', visibilityScope: 'tenant' };
    expect(isKnowledgeVisible(otherUser, ctx)).toBe(false);
    expect(isKnowledgeVisible(sameUser, ctx)).toBe(true);
    expect(isKnowledgeVisible(otherAgent, ctx)).toBe(false);
    expect(isKnowledgeVisible(tenantScope, ctx)).toBe(true);
    expect(isKnowledgeVisible({ ...sameUser, tenantId: 't2' }, ctx)).toBe(false);
  });

  it('SSRF：显式私网仅 RFC1918/环回/ULA 放行，元数据/CGNAT/公网拒绝', () => {
    expect(isExplicitLocalPrivateIp('192.168.1.2')).toBe(true);
    expect(isExplicitLocalPrivateIp('127.0.0.1')).toBe(true);
    expect(isExplicitLocalPrivateIp('169.254.169.254')).toBe(false);
    expect(isExplicitLocalPrivateIp('100.64.1.1')).toBe(false);
    expect(isExplicitLocalPrivateIp('1.1.1.1')).toBe(false);
  });

  it('来源采集 robots 规则：Disallow/Allow 最长匹配、通配符、按 UA 分组与状态码语义', () => {
    const wildcard = ['User-agent: *', 'Disallow: /private', 'Allow: /private/public'].join('\n');
    expect(isPathAllowedByRobots(wildcard, '/news')).toBe(true);
    expect(isPathAllowedByRobots(wildcard, '/private/x')).toBe(false);
    expect(isPathAllowedByRobots(wildcard, '/private/public/x')).toBe(true);
    const robots = [
      'User-agent: *',
      'Disallow: /private',
      '',
      'User-agent: CompanionAI-KnowledgeCollector',
      'Disallow: /secret',
      'Disallow: /*.pdf$',
      'Allow: /secret/open',
    ].join('\n');
    // 命中具体 UA 组时不再回退到 * 组。
    expect(isPathAllowedByRobots(robots, '/private/x')).toBe(true);
    expect(isPathAllowedByRobots(robots, '/news')).toBe(true);
    expect(isPathAllowedByRobots(robots, '/secret/data')).toBe(false);
    expect(isPathAllowedByRobots(robots, '/secret/open/page')).toBe(true);
    expect(isPathAllowedByRobots(robots, '/docs/a.pdf')).toBe(false);
    expect(isPathAllowedByRobots(robots, '/docs/a.pdf?x=1')).toBe(true);
    expect(isPathAllowedByRobots('', '/anything')).toBe(true);
    expect(robotsStatusDisallowsAll(403)).toBe(true);
    expect(robotsStatusMeansAllowAll(404)).toBe(true);
    // P2 fail-closed：5xx / 429 拒绝，404/410 无规则，2xx 解析，网络失败由调用方 deny。
    expect(classifyRobotsFetchStatus(500)).toBe('deny');
    expect(classifyRobotsFetchStatus(503)).toBe('deny');
    expect(classifyRobotsFetchStatus(429)).toBe('deny');
    expect(classifyRobotsFetchStatus(401)).toBe('deny');
    expect(classifyRobotsFetchStatus(404)).toBe('allow_all');
    expect(classifyRobotsFetchStatus(410)).toBe('allow_all');
    expect(classifyRobotsFetchStatus(200)).toBe('parse');
    expect(classifyRobotsFetchStatus(400)).toBe('unavailable_allow');
  });

  it('知识手动动作权限：owner 与他人/无 owner 场景明确判定', () => {
    expect(() => assertCanMutateKnowledge({ owner_user_id: 'u1', user_id: 'u1' }, 'u1', 'member')).not.toThrow();
    expect(() => assertCanMutateKnowledge({ owner_user_id: 'u2', user_id: 'u2' }, 'u1', 'owner')).toThrow();
    expect(() => assertCanMutateKnowledge({ owner_user_id: null, user_id: null }, 'u1', 'member')).toThrow();
    expect(() => assertCanMutateKnowledge({ owner_user_id: null, user_id: null }, 'u1', 'owner')).not.toThrow();
  });
});
import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mapLegacyProvenance, normalizeProvenance, formatProvenanceTag } from '../../src/lib/provenance.js';
import {
  canDeriveVisibility,
  canViewKnowledgeScope,
  canViewVisibleRow,
  isKnowledgeVisibilityScope,
  isVisibilityScope,
} from '../../src/lib/visibility.js';
// @ts-expect-error 纯 JS 迁移脚本由 Node 直接运行，导出函数用于一致性测试
import { mapLegacyProvenance as scriptProvenance, mapGoalOrigin, RULE_VERSION, MIGRATION_IDS } from '../../../../scripts/data-migrate.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const migrations = join(root, 'apps/server/migrations');

describe('Phase2 兼容基础：Provenance 双轴映射', () => {
  it('固定映射表覆盖所有旧 provenance_type 与 direct_observation modality', () => {
    expect(mapLegacyProvenance('user_assertion')).toMatchObject({
      provenanceSource: 'user_input',
      provenanceProcessing: ['normalized'],
      epistemicStatus: 'asserted',
    });
    expect(mapLegacyProvenance('direct_observation', 'image')).toMatchObject({
      provenanceSource: 'user_input',
      epistemicStatus: 'observed',
    });
    expect(mapLegacyProvenance('direct_observation', 'web')).toMatchObject({ provenanceSource: 'external_web' });
    expect(mapLegacyProvenance('direct_observation', 'device')).toMatchObject({ provenanceSource: 'device_telemetry' });
    expect(mapLegacyProvenance('direct_observation', 'unknown')).toMatchObject({ provenanceSource: 'system_generated' });
    expect(mapLegacyProvenance('external_source')).toMatchObject({
      provenanceSource: 'external_web',
      provenanceProcessing: ['parsed'],
      epistemicStatus: 'extracted',
    });
    expect(mapLegacyProvenance('tool_result')).toMatchObject({ provenanceSource: 'tool_result', epistemicStatus: 'observed' });
    expect(mapLegacyProvenance('inference')).toMatchObject({
      provenanceSource: 'system_generated',
      provenanceProcessing: ['inferred'],
      epistemicStatus: 'inferred',
    });
    expect(mapLegacyProvenance('model_generated')).toMatchObject({ epistemicStatus: 'inferred' });
    // 异常旧值不抛错，回退 system_generated + legacySource。
    expect(mapLegacyProvenance('mystery_type')).toMatchObject({ provenanceSource: 'system_generated', epistemicStatus: 'observed' });
  });

  it('脚本映射与运行时映射完全一致，规则版本固定为 v03-backfill-1', () => {
    expect(RULE_VERSION).toBe('v03-backfill-1');
    for (const legacy of [
      'user_assertion',
      'direct_observation',
      'external_source',
      'tool_result',
      'inference',
      'model_generated',
      'unknown',
    ]) {
      for (const modality of [null, 'text', 'image', 'audio', 'video', 'web', 'device']) {
        const ts = mapLegacyProvenance(legacy, modality);
        const js = scriptProvenance(legacy, modality);
        expect({ source: ts.provenanceSource, processing: ts.provenanceProcessing, epistemic: ts.epistemicStatus }).toEqual(js);
      }
    }
    expect(MIGRATION_IDS).toEqual([
      'v03-provenance-backfill-v1',
      'v03-visibility-backfill-v1',
      'v03-goal-fields-backfill-v1',
      'v03-semantic-reclassify-v1',
    ]);
  });

  it('normalizeProvenance 保留显式双轴并在缺失时补默认，格式化 provenance 标签', () => {
    const n = normalizeProvenance({
      provenanceType: 'model_generated',
      provenanceSource: 'plugin',
      provenanceProcessing: ['parsed', 'bogus'],
      epistemicStatus: 'inferred',
    });
    expect(n.provenanceSource).toBe('plugin');
    expect(n.provenanceProcessing).toEqual(['parsed']);
    expect(n.epistemicStatus).toBe('inferred');
    expect(formatProvenanceTag({ provenanceSource: 'external_web', epistemicStatus: 'extracted' })).toBe(
      '[provenance:external_web|extracted]',
    );
  });
});

describe('Phase2 兼容基础：可见域判定与不变量', () => {
  const tenant = '11111111-1111-4111-8111-111111111111';
  const owner = '22222222-2222-4222-8222-222222222222';
  const other = '33333333-3333-4333-8333-333333333333';
  const agent = '44444444-4444-4444-8444-444444444444';

  it('private/shared/group/internal/public 的跨用户访问控制', () => {
    expect(isVisibilityScope('group')).toBe(true);
    expect(isVisibilityScope('tenant')).toBe(false);
    const base = { tenant_id: tenant, owner_user_id: owner, agent_id: agent, group_id: 'g1' };
    expect(canViewVisibleRow({ ...base, visibility_scope: 'private' }, { tenantId: tenant, userId: owner })).toBe(true);
    expect(canViewVisibleRow({ ...base, visibility_scope: 'private' }, { tenantId: tenant, userId: other })).toBe(false);
    expect(canViewVisibleRow({ ...base, visibility_scope: 'private' }, { tenantId: '99999999-9999-4999-8999-999999999999', userId: owner })).toBe(false);
    expect(
      canViewVisibleRow(
        { ...base, visibility_scope: 'shared', audience_user_ids: [other] },
        { tenantId: tenant, userId: other },
      ),
    ).toBe(true);
    expect(canViewVisibleRow({ ...base, visibility_scope: 'shared' }, { tenantId: tenant, userId: other })).toBe(false);
    expect(
      canViewVisibleRow({ ...base, visibility_scope: 'group' }, { tenantId: tenant, userId: other, groupId: 'g1' }),
    ).toBe(true);
    expect(
      canViewVisibleRow({ ...base, visibility_scope: 'group' }, { tenantId: tenant, userId: other, groupId: 'g2' }),
    ).toBe(false);
    expect(canViewVisibleRow({ ...base, visibility_scope: 'internal' }, { tenantId: tenant, userId: other })).toBe(false);
    expect(
      canViewVisibleRow({ ...base, visibility_scope: 'internal' }, { tenantId: tenant, userId: other, isInternal: true }),
    ).toBe(true);
    expect(canViewVisibleRow({ ...base, visibility_scope: 'public' }, { tenantId: tenant, userId: other })).toBe(true);
  });

  it('知识可见域派生不得宽于来源，user scope 按归属校验', () => {
    expect(isKnowledgeVisibilityScope('agent')).toBe(true);
    expect(canDeriveVisibility('user', 'agent')).toBe(false);
    expect(canDeriveVisibility('agent', 'tenant')).toBe(false);
    expect(canDeriveVisibility('tenant', 'agent')).toBe(true);
    expect(canDeriveVisibility('public', 'public')).toBe(true);
    expect(canViewKnowledgeScope('user', owner, agent, { tenantId: tenant, userId: owner, agentId: agent })).toBe(true);
    expect(canViewKnowledgeScope('user', owner, agent, { tenantId: tenant, userId: other, agentId: agent })).toBe(false);
    expect(canViewKnowledgeScope('tenant', owner, agent, { tenantId: tenant, userId: other })).toBe(true);
  });
});

describe('Phase2 兼容基础：迁移文件与验收脚本', () => {
  it('0017-0020 完整存在且包含台账/双轴/可见域/目标关系扩展', () => {
    const m17 = readFileSync(join(migrations, '0017_data_migrations.sql'), 'utf8');
    expect(m17).toContain('CREATE TABLE IF NOT EXISTS data_migrations');
    expect(m17).toContain('CREATE TABLE IF NOT EXISTS data_migration_items');
    const m18 = readFileSync(join(migrations, '0018_provenance_expand.sql'), 'utf8');
    expect(m18).toContain('provenance_source');
    expect(m18).toContain('provenance_processing');
    expect(m18).toContain('epistemic_status');
    expect(m18).toContain('v03_fill_provenance_axes');
    const m19 = readFileSync(join(migrations, '0019_visibility_scope.sql'), 'utf8');
    expect(m19).toContain('owner_user_id');
    expect(m19).toContain('audience_user_ids');
    expect(m19).toContain('external_thread_id');
    expect(m19).toContain('v03_fill_message_owner');
    const m20 = readFileSync(join(migrations, '0020_goal_relationship_ext.sql'), 'utf8');
    expect(m20).toContain('ended_by_system');
    expect(m20).toContain('motivation');
    expect(m20).toContain('interest_refs');
    expect(m20).toContain('v03_fill_goal_fields');
    expect(existsSync(join(root, 'scripts/verify-data-migrations.sql'))).toBe(true);
    expect(mapGoalOrigin('curiosity')).toEqual({ motivation: 'curiosity', initiatedBy: 'agent' });
    expect(mapGoalOrigin('user_request')).toEqual({ motivation: 'user_request', initiatedBy: 'user' });
    expect(mapGoalOrigin('relationship')).toEqual({ motivation: 'relationship', initiatedBy: 'system' });
  });
});
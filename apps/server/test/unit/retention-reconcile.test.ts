import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_RETENTION_RULES, sumReconcileResidualCount } from '../../src/ops/retention-service.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

describe('保留期对账口径与媒体清理可观测性', () => {
  it('residualCount 仅汇总 residual，排除 info（设计保留血缘证据/失败记录）', () => {
    expect(
      sumReconcileResidualCount([
        { id: 'a', count: 2, severity: 'residual' },
        { id: 'lineage', count: 8, severity: 'info' },
        { id: 'b', count: 1, severity: 'residual' },
      ]),
    ).toBe(3);
    expect(sumReconcileResidualCount([])).toBe(0);
  });

  it('保留期基线：messages 默认 3650 天，其余规则保持不变', () => {
    const days = Object.fromEntries(DEFAULT_RETENTION_RULES.map((r) => [r.id, r.defaultDays]));
    expect(days.messages).toBe(3650);
    expect(days.external_sources_expired).toBe(90);
    expect(days.media_unmanaged).toBe(30);
  });

  it('对账 SQL：来源正文残留与血缘证据分列，媒体按 purgeStatus + 文件存在性判定', () => {
    const svc = read('apps/server/src/ops/retention-service.ts');
    expect(svc).toContain('deleted_source_content_residuals');
    expect(svc).toContain('deleted_sources_lineage_evidence');
    expect(svc).not.toContain('deleted_sources_still_referenced');
    expect(svc).toContain("severity: 'info'");
    expect(svc).toContain('media_purge_failures_recorded');
    expect(svc).toContain("meta.purgeStatus === 'purged'");
    expect(svc).toContain('await stat(resolveStoragePath(String(row.storage_path)))');
    expect(svc).toContain('sumReconcileResidualCount(findings)');
    expect(svc).toContain('mediaCleanup.errors.push');
    // 不再吞掉事务后的媒体清理失败。
    expect(svc).not.toContain('await purgeMediaObject(tenantId, id).catch(() => undefined)');
  });

  it('媒体清理：失败写 metadata 标记并返回结构化结果；批量清理跳过已标记 purged 的行', () => {
    const media = read('apps/server/src/media/media-service.ts');
    expect(media).toContain('export interface MediaPurgeResult');
    expect(media).toContain("'purgeStatus','failed','purgeError'");
    expect(media).toContain("'purgeStatus','purged','purgedAt'");
    expect(media).toContain("logger.error('媒体物理清理失败'");
    expect(media).toContain("COALESCE(metadata->>'purgeStatus','') <> 'purged'");
    expect(media).toContain('failed: number;');
    expect(media).not.toContain('await unlink(resolveStoragePath(String(row.storage_path))).catch(() => undefined)');
  });

  it('media.cleanup Job 将清理失败暴露为任务失败（可重试/死信可观测）', () => {
    const handlers = read('apps/server/src/jobs/handlers.ts');
    expect(handlers).toContain('媒体物理清理失败');
    expect(handlers).toContain('result.failed > 0');
  });

  it('前端对账展示区分 info 与 residual，不再把所有 finding 标红', () => {
    const system = read('apps/web/src/pages/System.tsx');
    expect(system).toContain("severity?: 'residual' | 'info'");
    expect(system).toContain("f.severity === 'info'");
    expect(system).toContain('信息/设计保留');
  });
});
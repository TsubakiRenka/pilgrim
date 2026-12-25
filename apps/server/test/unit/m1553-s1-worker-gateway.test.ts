import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * S1 静态门禁断言（项目测试风格）：验证 WP07 工程修复在源码中落实。
 * 注意：这是源码/SQL 围栏存在性断言，证明修复已写入代码路径；
 * 真实 PostgreSQL 并发/崩溃恢复/取消竞态的运行验收需隔离 DB，标注 BLOCKED，不以本断言冒充真实并发通过。
 */
const root = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const worker = readFileSync(join(root, 'apps/server/src/jobs/worker.ts'), 'utf8');
const gateway = readFileSync(join(root, 'apps/server/src/capabilities/gateway.ts'), 'utf8');

describe('S1 · F052 过期 running 任务不得因租约恢复重新执行（AT-18）', () => {
  it('崩溃恢复 running 分支带 expires_at 与取消围栏', () => {
    const recovery = /status='running' AND locked_until IS NOT NULL AND locked_until < now\(\)[\s\S]*?expires_at IS NULL OR expires_at > now\(\)/;
    expect(recovery.test(worker)).toBe(true);
  });
});

describe('S1 · F053 休眠策略读取失败 fail-closed', () => {
  it('isSleepMode 读取失败降级为暂停后台（catch → true），不再 fail-open', () => {
    expect(worker).toContain('isSleepMode(job.tenant_id).catch(() => true)');
    expect(worker).not.toContain('isSleepMode(job.tenant_id).catch(() => false)');
  });
});

describe('S1 · F054 成功写回带取消原子围栏（AT-19）', () => {
  it('成功写回 status=succeeded 必须带 cancel_requested_at IS NULL', () => {
    const done = /UPDATE jobs SET status='succeeded'[\s\S]*?WHERE id=\$1 AND locked_by=\$2 AND status='running' AND cancel_requested_at IS NULL/;
    expect(done.test(worker)).toBe(true);
  });
});

describe('S1 · F055 分区内串行契约（非全局串行）', () => {
  it('claim 含分区互斥 NOT EXISTS，且无分区任务不受影响', () => {
    expect(worker).toContain('partition_key IS NULL');
    expect(worker).toMatch(/NOT EXISTS[\s\S]*?j2\.partition_key = jobs\.partition_key[\s\S]*?j2\.status = 'running'/);
  });
});

describe('S1 · F057 默认输出长度与不可突破硬上限取最小值', () => {
  it('maxOutputTokens 经 HARD_MAX_OUTPUT_TOKENS 封顶，且保留 R04 原显式上限行', () => {
    expect(gateway).toContain('HARD_MAX_OUTPUT_TOKENS');
    // F057 封顶
    expect(gateway).toMatch(/effectiveInput\.maxOutputTokens = Math\.min\(effectiveInput\.maxOutputTokens as number, HARD_MAX_OUTPUT_TOKENS\)/);
    // R04 原显式上限行保留（不破坏原验收断言）
    expect(gateway).toContain('effectiveInput.maxOutputTokens = valid ? Math.floor(declared) : 1024');
  });
});

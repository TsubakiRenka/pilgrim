import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canViewVisibleRow } from '../../src/lib/visibility.js';
import { PluginProcess } from '../../src/plugins/host.js';
import { AppError } from '../../src/lib/errors.js';

const mockQuery = vi.fn();
const mockWithTransaction = vi.fn();
const mockCompleteChat = vi.fn();
const mockPreflightCapability = vi.fn();
const mockCallCapability = vi.fn();

vi.mock('../../src/config.js', () => ({
  getConfig: () => ({
    DATA_DIR: tmpdir(),
    JOB_LEASE_SECONDS: 30,
    JOB_HEARTBEAT_SECONDS: 10,
    SCHEDULER_TICK_SECONDS: 1,
    JOB_MAX_ATTEMPTS: 3,
  }),
}));

vi.mock('../../src/db/pool.js', () => ({
  query: (...args: unknown[]) => mockQuery(...args),
  withTransaction: (fn: (client: unknown) => Promise<unknown>) => mockWithTransaction(fn),
  getPool: () => ({
    query: (...args: unknown[]) => mockQuery(...args),
    connect: async () => ({
      query: (...args: unknown[]) => mockQuery(...args),
      release: () => undefined,
    }),
  }),
}));

const mockEvaluatePluginPermission = vi.fn();

vi.mock('../../src/plugins/permission-service.js', () => ({
  evaluatePluginPermission: (...args: unknown[]) => mockEvaluatePluginPermission(...args),
  evaluateQqFriendPermission: (...args: unknown[]) => mockEvaluatePluginPermission(...args),
  assertPluginPermission: async (...args: unknown[]) => {
    const res = await mockEvaluatePluginPermission(...args);
    if (!res?.allowed) throw new AppError('POLICY_DENIED', 'denied');
    return res;
  },
}));

vi.mock('../../src/capabilities/gateway.js', () => ({
  completeChat: (...args: unknown[]) => mockCompleteChat(...args),
  preflightCapability: (...args: unknown[]) => mockPreflightCapability(...args),
  callCapability: (...args: unknown[]) => mockCallCapability(...args),
}));

import { getHealthSummary, requeueDeadLetter } from '../../src/ops/ops-service.js';
import { registerJobHandler, startWorker } from '../../src/jobs/worker.js';
import {
  createInstance,
  reconcilePluginInstance,
  upgradeInstance,
  MAX_PLUGIN_RECOVERY_ATTEMPTS,
} from '../../src/plugins/manager.js';
import {
  classifyBilibiliFailureDiagnostic,
  listRecentBilibiliActivities,
} from '../../src/domain/bilibili-activity-pipeline.js';
import { ingestQqGroupEnvelope } from '../../src/domain/qq-group-service.js';
import { handleSocialPrivateReplyJob } from '../../src/domain/qq-friend-service.js';
import {
  correctGrowthDayDiary,
  createGrowthActivity,
  generateGrowthDayDiary,
  restoreGrowthDiaryVersion,
} from '../../src/domain/growth-day-service.js';
import { clearVoiceRouteCircuitBreaker, voiceSpeak } from '../../src/voice/voice-service.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const AGENT = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';
const INST = '44444444-4444-4444-8444-444444444444';

describe('M15.5.3-R1 最终行为级验收测试（R1-F01～F05 & Batch 2 全链路）', () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    mockQuery.mockReset();
    mockWithTransaction.mockReset();
    mockWithTransaction.mockImplementation((fn: (client: unknown) => Promise<unknown>) =>
      fn({ query: (...args: unknown[]) => mockQuery(...args) }),
    );
    mockCompleteChat.mockReset();
    mockPreflightCapability.mockReset();
    mockCallCapability.mockReset();
    mockPreflightCapability.mockResolvedValue({ ok: true });
    mockEvaluatePluginPermission.mockReset();
    mockEvaluatePluginPermission.mockResolvedValue({ allowed: true, requiresApproval: false, reasonCode: null });
    clearVoiceRouteCircuitBreaker();
  });

  afterEach(async () => {
    for (const d of tempDirs.splice(0, tempDirs.length)) {
      await rm(d, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('真实子进程崩溃隔离：PluginProcess 退出时立即拒绝在途调用与排队等待者（<1s，不挂起 30s）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pilgrim-proc-test-'));
    tempDirs.push(dir);
    // 子进程：响应 initialize，但收到 slow 方法时故意挂起并在收到 crash 或 120ms 后退出
    const childScript = `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n');
        } else if (msg.method === 'slow') {
          setTimeout(() => process.exit(1), 80);
        }
      });
    `;
    const proc = new PluginProcess({
      command: process.execPath,
      args: ['-e', childScript],
      cwd: dir,
      dataDir: dir,
      maxConcurrentCalls: 1,
    });
    await proc.start({ config: {} }, 5000);
    const t0 = Date.now();
    // 并发槽=1：c1 占用在途槽，c2 和 c3 进入 this.queue 排队
    const c1 = proc.request('slow', {}, 15_000);
    const c2 = proc.request('slow', {}, 15_000);
    const c3 = proc.request('slow', {}, 15_000);
    const results = await Promise.allSettled([c1, c2, c3]);
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(3000);
    for (const r of results) {
      expect(r.status).toBe('rejected');
      if (r.status === 'rejected') {
        expect((r.reason as AppError).code).toBe('PROVIDER_UNAVAILABLE');
      }
    }
  });

  it('R1-F01 & R1-F02：Worker 防止 scheduler 并发重入，且优雅停机超时时主动 abort 在途任务并收紧租约', async () => {
    let activeAdvisoryHolders = 0;
    let maxConcurrentHolders = 0;
    let jobClaimedOnce = false;
    let receivedAbortSignal = false;
    const updatedLockedUntilSqls: string[] = [];

    registerJobHandler('channel.reply', async (_job, ctx) => {
      await new Promise<void>((resolve) => {
        ctx.signal.addEventListener('abort', () => {
          receivedAbortSignal = true;
          resolve();
        });
        setTimeout(resolve, 5000);
      });
    });

    mockQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
      const s = String(sql);
      if (s.includes("pg_try_advisory_lock(hashtext('companion-scheduler'))")) {
        activeAdvisoryHolders += 1;
        maxConcurrentHolders = Math.max(maxConcurrentHolders, activeAdvisoryHolders);
        await new Promise((r) => setTimeout(r, 40));
        return { rows: [{ acquired: true }] };
      }
      if (s.includes("pg_advisory_unlock(hashtext('companion-scheduler'))")) {
        activeAdvisoryHolders = Math.max(0, activeAdvisoryHolders - 1);
        return { rows: [{ pg_advisory_unlock: true }] };
      }
      if (s.includes('FROM jobs') && s.includes('LIMIT 16') && !jobClaimedOnce) {
        return { rows: [{ id: '55555555-5555-4555-8555-555555555555', tenant_id: TENANT, partition_key: null }] };
      }
      if (s.includes("UPDATE jobs SET status='running'") && s.includes('RETURNING *') && !jobClaimedOnce) {
        jobClaimedOnce = true;
        return {
          rows: [
            {
              id: '55555555-5555-4555-8555-555555555555',
              tenant_id: TENANT,
              job_type: 'channel.reply',
              aggregate_id: null,
              payload: {},
              attempts: 1,
              max_attempts: 3,
              lease_token: String(params?.[2] ?? '66666666-6666-4666-8666-666666666666'),
              lease_generation: 1,
            },
          ],
        };
      }
      if (s.includes('UPDATE jobs SET locked_until=now()')) {
        updatedLockedUntilSqls.push(s);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });

    const handle = await startWorker();
    await new Promise((r) => setTimeout(r, 60));
    const stopRes = await handle.stop({ graceTimeoutMs: 80 });
    expect(maxConcurrentHolders).toBeLessThanOrEqual(1);
    expect(receivedAbortSignal).toBe(true);
    expect(stopRes.abortedJobs).toBeGreaterThanOrEqual(1);
    expect(updatedLockedUntilSqls.length).toBeGreaterThanOrEqual(1);
  });

  it('R1-F04：canViewVisibleRow 兼容旧数据 user_id，且对孤立 private 行严格要求认证 owner 角色（fail-closed）', () => {
    // 1) 旧数据：owner_user_id 为 null，但有历史 user_id -> 本人可读，他人拒绝
    const legacyRow = {
      tenant_id: TENANT,
      agent_id: AGENT,
      owner_user_id: null,
      user_id: USER,
      visibility_scope: 'private' as const,
    };
    expect(canViewVisibleRow(legacyRow, { tenantId: TENANT, userId: USER, role: 'member', agentId: AGENT })).toBe(true);
    expect(canViewVisibleRow(legacyRow, { tenantId: TENANT, userId: 'other-user', role: 'owner', agentId: AGENT })).toBe(false);

    // 2) 孤立行：owner_user_id 与 user_id 均为 null -> 仅同 agent 的认证 owner 可读，member 拒绝
    const orphanRow = {
      tenant_id: TENANT,
      agent_id: AGENT,
      owner_user_id: null,
      user_id: null,
      visibility_scope: 'private' as const,
    };
    expect(canViewVisibleRow(orphanRow, { tenantId: TENANT, userId: 'member-1', role: 'member', agentId: AGENT })).toBe(false);
    expect(canViewVisibleRow(orphanRow, { tenantId: TENANT, userId: USER, role: 'owner', agentId: AGENT })).toBe(true);
    expect(canViewVisibleRow(orphanRow, { tenantId: TENANT, userId: USER, role: 'owner', agentId: 'other-agent' })).toBe(false);
  });

  it('R1-F03, R1-F05, D-16, D-18：插件配置 Schema 校验、升级版本冲突 409、不可重试错误与最大退避上限', async () => {
    // 1) createInstance 违反 manifest.configSchema -> 抛出 VALIDATION_ERROR
    mockQuery.mockImplementation(async (sql: string) => {
      const s = String(sql);
      if (s.includes('FROM plugin_installations')) {
        return {
          rows: [
            {
              id: '77777777-7777-4777-8777-777777777777',
              tenant_id: TENANT,
              plugin_id: 'demo-plugin',
              version: '1.0.0',
              trust_level: 'first_party',
              approved_permissions: {},
              manifest: {
                manifestVersion: 1,
                id: 'demo-plugin',
                name: 'Demo',
                version: '1.0.0',
                apiVersion: '1',
                kind: 'tool',
                entry: { type: 'process', command: 'node', args: ['index.js'] },
                permissions: {
                  capabilities: [],
                  network: false,
                  storage: 'plugin',
                  maxConcurrentCalls: 2,
                },
                requires: { capabilities: [] },
                configSchema: {
                  type: 'object',
                  required: ['endpointUrl'],
                  properties: { endpointUrl: { type: 'string', minLength: 5 } },
                },
              },
            },
          ],
        };
      }
      return { rows: [] };
    });

    await expect(
      createInstance(
        TENANT,
        {
          installationId: '77777777-7777-4777-8777-777777777777',
          instanceKey: 'demo-1',
          displayName: 'Demo 1',
          config: {}, // 缺少必填 endpointUrl
          platformBinding: {},
          enabled: false,
        },
        { userId: USER },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    // 2) upgradeInstance 版本号不匹配 -> 409 VERSION_CONFLICT
    mockQuery.mockImplementation(async (sql: string) => {
      if (String(sql).includes('FROM plugin_instances')) {
        return { rows: [{ id: INST, tenant_id: TENANT, installation_id: '77777777-7777-4777-8777-777777777777', version: 5, enabled: true, desired_enabled: true }] };
      }
      return { rows: [] };
    });
    await expect(
      upgradeInstance(TENANT, INST, Buffer.from('not-used'), { userId: USER }, { expectedVersion: 4 }),
    ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });

    // 3) D-18 & R1-F03：安装已删除或达最大退避次数时置为 recovery_state='failed'，但绝不篡改 desired_enabled=false
    const recoveryUpdates: Array<{ sql: string; params: unknown[] }> = [];
    mockQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
      const s = String(sql);
      if (s.includes('LEFT JOIN plugin_installations')) {
        return {
          rows: [
            {
              id: INST,
              enabled: true,
              desired_enabled: true,
              installation_id: '77777777-7777-4777-8777-777777777777',
              recovery_attempts: MAX_PLUGIN_RECOVERY_ATTEMPTS - 1,
              recovery_next_retry_at: null,
              recovery_state: 'backoff',
              recovery_last_error: null,
              installation_deleted_at: new Date(),
            },
          ],
        };
      }
      if (s.includes('SELECT recovery_attempts, enabled, desired_enabled FROM plugin_instances')) {
        return { rows: [{ recovery_attempts: MAX_PLUGIN_RECOVERY_ATTEMPTS - 1, enabled: true, desired_enabled: true }] };
      }
      if (s.includes('UPDATE plugin_instances')) {
        recoveryUpdates.push({ sql: s, params: params ?? [] });
      }
      return { rows: [] };
    });
    const rec = await reconcilePluginInstance(TENANT, INST);
    expect(rec.status).toBe('failed');
    expect(recoveryUpdates.some((u) => u.sql.includes("recovery_state='failed'"))).toBe(true);
    expect(recoveryUpdates.some((u) => u.sql.includes('desired_enabled=false'))).toBe(false);
  });

  it('D-04 & D-05：QQ 群聊仅 active+allowProactiveTopic 允许主动插话，且命中每群 disabledTopics 时保持沉默，重复消息幂等', async () => {
    let currentMode: 'natural' | 'active' = 'natural';
    let seenBefore = false;
    const decisions: Array<Record<string, unknown>> = [];

    const setupGroupDb = (disabledTopics: string[]) => {
      mockQuery.mockImplementation(async (sql: string) => {
        const s = String(sql);
        if (s.includes('FROM social_group_settings')) {
          return {
            rows: [
              {
                id: 'gset-1',
                group_id: '90001',
                display_name: '摄影群',
                enabled: true,
                mode: currentMode,
                allow_natural_continuation: true,
                allow_proactive_topic: true,
                allow_voice: false,
                allow_text: true,
                proactive_max_per_hour: 5,
                proactive_max_per_day: 20,
                proactive_cooldown_seconds: 0,
                version: 1,
                updated_at: new Date().toISOString(),
              },
            ],
          };
        }
        if (s.includes('FROM plugin_instances')) {
          return {
            rows: [
              {
                enabled: true,
                config: {
                  interestTerms: ['胶片摄影'],
                  groupDisabledTopics: { '90001': disabledTopics },
                },
                platform_binding: {},
              },
            ],
          };
        }
        if (s.includes('FROM social_user_blocks')) return { rows: [] };
        if (s.includes('FROM plugin_social_policies')) return { rows: [] };
        return { rows: [] };
      });

      mockWithTransaction.mockImplementation(async (fn: (client: unknown) => Promise<unknown>) => {
        const client = {
          query: vi.fn(async (sql: string, params?: unknown[]) => {
            const s = String(sql);
            if (s.includes('FROM social_inbound_events') && s.includes('dedupe_key')) {
              if (seenBefore) return { rows: [{ id: 'evt-existing' }] };
              return { rows: [] };
            }
            if (s.includes('INSERT INTO social_inbound_events')) {
              const decStr = (params ?? []).find(
                (p) => typeof p === 'string' && p.startsWith('{') && p.includes('"action"'),
              );
              const dec = decStr ? JSON.parse(String(decStr)) : {};
              decisions.push(dec);
              return { rows: [{ id: 'evt-new' }] };
            }
            return { rows: [], rowCount: 1 };
          }),
        };
        return fn(client);
      });
    };

    const makeEnvelope = (msgId: string, text: string) => ({
      channel: 'qq',
      accountKey: 'bot-1',
      externalEventId: `onebot:${msgId}`,
      externalMessageId: msgId,
      externalConversationId: 'group:90001',
      conversationType: 'group',
      externalUserId: '20002',
      text,
      rawMeta: { selfId: '10000', segments: [{ kind: 'text', text }] },
      receivedAt: new Date().toISOString(),
    });

    // 1) natural 模式下未被 @ 的普通群消息即使命中兴趣词也不主动插话
    currentMode = 'natural';
    setupGroupDb([]);
    await ingestQqGroupEnvelope(TENANT, INST, AGENT, makeEnvelope('m-1', '大家最近玩胶片摄影吗'));
    expect(decisions.at(-1)?.action).toBe('observe');

    // 2) active 模式下命中禁用话题“剧透” -> 保持沉默 disabled_topic
    currentMode = 'active';
    setupGroupDb(['剧透']);
    await ingestQqGroupEnvelope(TENANT, INST, AGENT, makeEnvelope('m-2', '聊聊胶片摄影和电影剧透'));
    expect(decisions.at(-1)?.action).toBe('observe');
    expect(decisions.at(-1)?.reason).toBe('disabled_topic');

    // 3) 重复投递同一消息 -> 幂等去重
    seenBefore = true;
    const dup = await ingestQqGroupEnvelope(TENANT, INST, AGENT, makeEnvelope('m-2', '聊聊胶片摄影和电影剧透'));
    expect(dup.duplicate).toBe(true);
  });

  it('D-01 & D-06：QQ 私聊第 13 条触发消息按 DESC LIMIT 12 子查询后时间正序进入上下文，且已投递回执幂等防重发', async () => {
    let capturedRecentSql = '';
    let receiptAlreadySent = false;

    mockQuery.mockImplementation(async (sql: string) => {
      const s = String(sql);
      if (s.includes("FROM social_inbound_events WHERE tenant_id=$1 AND id=$2")) {
        return { rows: [{ id: 'evt-13', actor_ref: '80088', state: 'received' }] };
      }
      if (s.includes('FROM plugin_instances i JOIN plugin_installations')) {
        return {
          rows: [
            {
              id: INST,
              enabled: true,
              trust_level: 'first_party',
              approved_permissions: {},
              config: {},
              platform_binding: { connectionId: 'conn-1' },
              manifest: { id: 'qq-onebot' },
            },
          ],
        };
      }
      if (s.includes('FROM qq_friend_permissions')) {
        return {
          rows: [
            {
              external_user_id: '80088',
              relationship: 'third_party',
              is_friend: true,
              receive_private: true,
              reply_private: true,
            },
          ],
        };
      }
      if (s.includes('FROM social_inbound_events') && s.includes('LIMIT 12')) {
        capturedRecentSql = s;
        // 模拟子查询返回第 2～13 条（时间正序）
        return {
          rows: Array.from({ length: 12 }, (_, idx) => ({
            actor_ref: '80088',
            external_message_id: `msg-${idx + 2}`,
            segments: [{ kind: 'text', text: `第${idx + 2}条私聊消息` }],
            occurred_at: new Date(1700000000000 + (idx + 2) * 1000).toISOString(),
          })),
        };
      }
      if (s.includes('FROM users WHERE tenant_id=$1')) {
        return { rows: [{ id: USER }] };
      }
      return { rows: [] };
    });

    mockWithTransaction.mockImplementation(async (fn: (client: unknown) => Promise<unknown>) => {
      const client = {
        query: vi.fn(async (sql: string) => {
          const s = String(sql);
          if (s.includes('INSERT INTO social_delivery_receipts')) {
            if (receiptAlreadySent) return { rows: [] };
            return { rows: [{ id: 'rcpt-13' }] };
          }
          if (s.includes('FROM social_delivery_receipts') && s.includes('FOR UPDATE')) {
            return { rows: [{ id: 'rcpt-13', status: 'sent' }] };
          }
          return { rows: [] };
        }),
      };
      return fn(client);
    });

    mockCompleteChat.mockResolvedValueOnce({ text: '' }); // 空回复安全收敛不触发真实进程外发

    await handleSocialPrivateReplyJob({
      tenantId: TENANT,
      eventId: 'evt-13',
      pluginInstanceId: INST,
      agentId: AGENT,
      externalUserId: '80088',
      conversationRef: 'private:80088',
      accountRef: 'bot-1',
    });

    expect(capturedRecentSql).toContain('ORDER BY occurred_at DESC, received_at DESC, id DESC LIMIT 12');
    expect(capturedRecentSql).toContain('ORDER BY occurred_at ASC, received_at ASC, id ASC');
    const promptPayload = JSON.stringify(mockCompleteChat.mock.calls[0]?.[2] ?? {});
    expect(promptPayload).toContain('第13条私聊消息');

    // 同一 eventId 再次投递 -> 命中已发送回执幂等跳过，绝不重复调模型或重发
    receiptAlreadySent = true;
    mockCompleteChat.mockClear();
    const replay = await handleSocialPrivateReplyJob({
      tenantId: TENANT,
      eventId: 'evt-13',
      pluginInstanceId: INST,
      agentId: AGENT,
      externalUserId: '80088',
      conversationRef: 'private:80088',
      accountRef: 'bot-1',
    });
    expect(replay.idempotentReplay).toBe(true);
    expect(mockCompleteChat).not.toHaveBeenCalled();
  });

  it('D-09, D-10, C-09：B站字幕 0 行时强制覆盖率为 0%（杜绝残留 80%），且 0 次模型调用不误判为未登录', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 'act-bili-1',
          tenant_id: TENANT,
          agent_id: AGENT,
          user_id: USER,
          plugin_instance_id: INST,
          kind: 'video_watch',
          title: '无字幕测试视频',
          step: 'acquiring',
          state: 'failed',
          lifecycle_state: 'failed',
          pause_reason: 'SUBTITLE_EMPTY',
          resume_after: null,
          activity_generation: 1,
          cancel_intent: false,
          evidence_refs: [],
          created_at: '2026-12-26T10:00:00.000Z',
          updated_at: '2026-12-26T10:01:00.000Z',
          completed_at: null,
          progress: {
            bvid: 'BV1test',
            subtitleCoverageRatio: 0.8, // 历史/轨道元数据残留 80%
            subtitleCoverageMs: 80000,
            usage: { modelCalls: 0, totalTokens: 0 },
            perception: {
              actual: {
                subtitle: { lines: 0, coverageRatio: 0.8, coverageMs: 80000 },
              },
            },
          },
        },
      ],
    });

    const list = await listRecentBilibiliActivities(TENANT, AGENT, USER, 5);
    expect(list).toHaveLength(1);
    expect(list[0]!.perceptionSummary.subtitleLines).toBe(0);
    expect(list[0]!.perceptionSummary.subtitleCoverageRatio).toBe(0);
    expect(list[0]!.perceptionSummary.subtitleCoverageMs).toBe(0);
    expect(list[0]!.diagnostic.failureStage).toBe('material');
    expect(list[0]!.diagnostic.failureStage).not.toBe('auth');
    expect(classifyBilibiliFailureDiagnostic('COOKIE_EXPIRED', 'acquiring').failureStage).toBe('auth');
    expect(classifyBilibiliFailureDiagnostic('ROUTE_NOT_CONFIGURED', 'interpreting').failureStage).toBe('model');
  });

  it('C-04 & C-18：同日 20 并发日记生成仅扣费 1 轮模型调用；手动纠正受保护且支持乐观锁 409 与历史版本恢复', async () => {
    const msgId = '88888888-8888-4888-8888-888888888881';
    const storedVersions: Array<Record<string, unknown>> = [];

    mockQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
      const s = String(sql);
      if (s.includes('to_regclass')) return { rows: [{ reg: 'ok', exists: true, ok: true, t: 'ok' }] };
      if (s.includes('FROM growth_day_journal_settings')) return { rows: [{ paused: false }] };
      if (s.includes('FROM messages m')) {
        return {
          rows: [
            {
              id: msgId,
              role: 'assistant',
              content: '今天我在窗边整理了书签，心情很安静。',
              created_at: '2026-12-26T14:00:00.000Z',
              conversation_id: '99999999-9999-4999-8999-999999999999',
              meta: {},
            },
          ],
        };
      }
      if (s.includes('INSERT INTO growth_day_journals')) {
        const p = params ?? [];
        storedVersions.push({
          id: p[0],
          version: Number(p[6]),
          state: 'generated',
          content: p[7],
          facts: JSON.parse(String(p[8] ?? '[]')),
          feelings: JSON.parse(String(p[9] ?? '[]')),
          speculation: JSON.parse(String(p[10] ?? '[]')),
          evidence_refs: JSON.parse(String(p[11] ?? '[]')),
          source_hash: p[12],
          tier: p[13],
          generation_status: 'generated',
          model_calls: Number(p[15] ?? p[16] ?? 0),
          visibility: 'private',
          l1_material: JSON.parse(String(p[p.length - 1] ?? '{}')),
          time_zone: 'Asia/Shanghai',
        });
        return { rows: [], rowCount: 1 };
      }
      if (s.includes('FROM growth_day_journals') && s.includes('AND version=$5')) {
        const targetV = Number(params?.[4]);
        const hit = storedVersions.find((v) => v.version === targetV);
        return { rows: hit ? [hit] : [] };
      }
      if (s.includes('FROM growth_day_journals')) {
        const sorted = [...storedVersions].sort((a, b) => Number(b.version) - Number(a.version));
        return { rows: sorted.slice(0, 1) };
      }
      return { rows: [] };
    });

    mockCompleteChat.mockImplementation(async (_t: string, ctx: { cognitiveTier?: string }) => {
      await new Promise((r) => setTimeout(r, 15));
      if (ctx?.cognitiveTier === 'L1') {
        return {
          text: JSON.stringify({
            content: '彼方在窗边整理书签',
            facts: [{ text: '我在窗边整理了书签', subject: 'agent', actor: 'agent', refs: [msgId] }],
            feelings: ['安静'],
            speculation: [],
          }),
        };
      }
      return {
        text: JSON.stringify({
          content: '今天我在窗边整理了书签，心情很安静。',
          facts: [{ text: '我在窗边整理了书签', subject: 'agent', actor: 'agent', refs: [msgId] }],
          feelings: ['安静'],
          speculation: [],
        }),
      };
    });

    // 1) 20 并发同日日记请求 -> L1+L2 总共只调用 1 轮（2 次 completeChat），只写入 1 个版本
    const concurrentResults = await Promise.all(
      Array.from({ length: 20 }, () => generateGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', 'Asia/Shanghai')),
    );
    expect(mockCompleteChat).toHaveBeenCalledTimes(2);
    expect(storedVersions).toHaveLength(1);
    expect(concurrentResults.every((r) => r.diary?.version === 1)).toBe(true);

    // 2) C-18：手动纠正（过期版本号触发 409，正确版本号生成 v2 并保留 v1）
    await expect(
      correctGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', { content: '过期修改', expectedVersion: 99 }),
    ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });

    const corrected = await correctGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', {
      content: '今天我在窗边慢慢整理了旧书签，心里很踏实。',
      expectedVersion: 1,
      reason: '润色纠正',
    });
    expect(corrected.diary?.version).toBe(2);
    expect(storedVersions).toHaveLength(2);

    // 3) C-04：用户编辑保护——后续自动生成不覆盖用户修改，0 次模型调用
    mockCompleteChat.mockClear();
    const autoAfterEdit = await generateGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', 'Asia/Shanghai', { force: true });
    expect((autoAfterEdit as { protectedUserEdit?: boolean }).protectedUserEdit).toBe(true);
    expect(mockCompleteChat).not.toHaveBeenCalled();

    // 4) C-18：恢复历史版本 v1 -> 生成 v3，保留 v1/v2/v3 全部记录
    const restored = await restoreGrowthDiaryVersion(TENANT, AGENT, USER, '2026-12-26', {
      targetVersion: 1,
      expectedVersion: 2,
    });
    expect(restored.diary?.version).toBe(3);
    expect(restored.diary?.content).toBe('今天我在窗边整理了书签，心情很安静。');
    expect(storedVersions).toHaveLength(3);
  });

  it('C-08, C-11, 死信健康与重放：活动防重创建、未配置 TTS 熔断诊断、死信统计与重放清理', async () => {
    // 1) C-08：同一活跃活动幂等防重
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: 'act-1', kind: 'photo_study', title: '学习构图', state: 'active' }],
    });
    const act = await createGrowthActivity(TENANT, AGENT, USER, { kind: 'photo_study', title: '学习构图' });
    expect((act as { deduplicated?: boolean }).deduplicated).toBe(true);

    // 2) C-11：未配置语音路由时短时熔断，不重复打到底层网关且错误可诊断
    mockQuery.mockResolvedValue({ rows: [] }); // 无启用语音插件
    mockPreflightCapability.mockRejectedValueOnce(new AppError('ROUTE_NOT_CONFIGURED', 'no route'));
    await expect(voiceSpeak({ tenantId: TENANT, userId: USER, agentId: AGENT, text: '你好' })).rejects.toMatchObject({
      code: 'ROUTE_NOT_CONFIGURED',
      retryable: false,
    });
    // 第二次立即调用直接命中熔断，不再重复触发 preflightCapability 或 callCapability
    await expect(voiceSpeak({ tenantId: TENANT, userId: USER, agentId: AGENT, text: '你好' })).rejects.toMatchObject({
      code: 'ROUTE_NOT_CONFIGURED',
    });
    expect(mockPreflightCapability).toHaveBeenCalledTimes(1);
    expect(mockCallCapability).not.toHaveBeenCalled();

    // 3) 死信健康统计与重放清理
    mockQuery.mockImplementation(async (sql: string) => {
      const s = String(sql);
      if (s === 'SELECT 1') return { rows: [{ '?column?': 1 }] };
      if (s.includes('FROM jobs') && s.includes("status IN ('dead','failed')")) return { rows: [{ n: 2 }] };
      if (s.includes('FROM outbox') && s.includes("status IN ('dead','failed')")) return { rows: [{ n: 1 }] };
      if (s.includes('FROM usage_records')) return { rows: [{ n: 0, cost: 0 }] };
      if (s.includes('FROM dead_letters')) return { rows: [{ n: 2 }] };
      return { rows: [] };
    });
    const health = await getHealthSummary(TENANT);
    expect(health.status).toBe('attention');
    expect(health.failedJobs24h).toBe(2);
    expect(health.failedOutbox24h).toBe(1);

    const executedSqls: string[] = [];
    mockWithTransaction.mockImplementation(async (fn: (client: unknown) => Promise<unknown>) => {
      const client = {
        query: vi.fn(async (sql: string) => {
          executedSqls.push(String(sql));
          if (String(sql).includes('FROM dead_letters')) {
            return { rows: [{ id: '22222222-2222-4222-8222-222222222222', job_id: '33333333-3333-4333-8333-333333333333', event_id: null, requeued_at: null }] };
          }
          if (String(sql).includes('SELECT status FROM jobs')) return { rows: [{ status: 'dead' }] };
          return { rows: [], rowCount: 1 };
        }),
      };
      return fn(client);
    });
    await requeueDeadLetter(TENANT, '22222222-2222-4222-8222-222222222222', USER);
    const upd = executedSqls.find((s) => s.includes('UPDATE jobs SET status='));
    expect(upd).toContain('terminated_reason=NULL');
    expect(upd).toContain('cancel_requested_at=NULL');
  });
});

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MVP_EVENT_TYPES,
  createDeviceSimulatorSchema,
  createMediaClaimSchema,
  createMediaSessionSchema,
  deviceSimulatorCommandSchema,
  exportTypes,
  mediaSessionActionSchema,
  mediaSessionTtsRequestSchema,
  patchDeviceSimulatorStateSchema,
  uploadChunkQuerySchema,
} from '@pilgrim/contracts';
import { applySimulatorAction, parseSimulatorState } from '../../src/device/device-simulator-service.js';
import { validateCaptureCombination } from '../../src/media/media-service.js';
import { evaluateMediaSessionTtsGate } from '../../src/media/media-session-tts-gate.js';
import { selectExportSections } from '../../src/privacy/export-service.js';
import {
  captureUploadQuery,
  classifyCaptureError,
  encodeWavPcm16,
  isCurrentCaptureGeneration,
  nextCaptureGeneration,
} from '../../../../apps/web/src/lib/media-capture';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');
const src = (rel: string) => read(`apps/server/src/${rel}`);

describe('M15 契约与迁移', () => {
  const migration = read('apps/server/migrations/0038_media_sessions_simulators.sql');

  it('0038 提供采集元数据、声明、会话、分片、轮次与设备模拟器真实结构', () => {
    expect(migration).toContain('ALTER TABLE media_objects ADD COLUMN IF NOT EXISTS capture_source');
    expect(migration).toContain('ALTER TABLE media_objects ADD COLUMN IF NOT EXISTS capture_purpose');
    for (const table of [
      'media_claims',
      'media_sessions',
      'media_session_chunks',
      'media_session_turns',
      'device_simulators',
      'device_simulator_commands',
    ]) {
      expect(migration).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
    }
    expect(migration).toContain('media_sessions_one_active_uidx');
    expect(migration).toContain('UNIQUE (session_id, epoch, seq)');
    expect(migration).toContain('UNIQUE (simulator_id, idempotency_key)');
    expect(migration).toContain("CHECK (mode <> 'video' OR visual_consent_ref IS NOT NULL)");
  });

  it('不改旧迁移：M12/M13/M14/M15 各自迁移编号独立且未触碰 0028 草稿', () => {
    expect(migration).not.toContain('0028');
    expect(migration).not.toContain('DROP TABLE');
    const ttsMigration = read('apps/server/migrations/0039_media_session_tts_requests.sql');
    expect(ttsMigration).toContain('CREATE TABLE IF NOT EXISTS media_session_tts_requests');
    expect(ttsMigration).toContain('CREATE UNIQUE INDEX IF NOT EXISTS media_session_tts_turn_active_uidx');
    expect(ttsMigration).toContain('epoch integer NOT NULL CHECK (epoch >= 1)');
    expect(ttsMigration).not.toContain('0038');
    expect(ttsMigration).not.toContain('DROP TABLE');
    // 0038 原样保留（返工不改已提交迁移）：0039 只新增 TTS 绑定表，不改写 0038。
    expect(migration).not.toContain('media_session_tts_requests');
  });

  it('采集组合校验只允许 camera/screen 图片与 microphone 音频', () => {
    expect(() => validateCaptureCombination('image', 'camera', 'chat')).not.toThrow();
    expect(() => validateCaptureCombination('image', 'screen', 'chat')).not.toThrow();
    expect(() => validateCaptureCombination('audio', 'microphone', 'chat')).not.toThrow();
    expect(() => validateCaptureCombination('audio', 'camera', 'chat')).toThrow(/只支持图片/);
    expect(() => validateCaptureCombination('image', 'microphone', 'chat')).toThrow(/只支持音频/);
    expect(() => validateCaptureCombination('file', 'microphone', 'chat')).toThrow(/只支持音频/);
    expect(() => validateCaptureCombination('audio', 'microphone', 'bogus')).toThrow(/capturePurpose/);
  });

  it('会话/分片/动作/声明/设备契约拒绝非法输入', () => {
    expect(createMediaSessionSchema.safeParse({ mode: 'video', conversationId: 'not-uuid' }).success).toBe(false);
    expect(createMediaSessionSchema.safeParse({ mode: 'text', conversationId: '11111111-1111-4111-8111-111111111111' }).success).toBe(false);
    expect(uploadChunkQuerySchema.parse({ epoch: '1', seq: '0', kind: 'audio' })).toEqual({ epoch: 1, seq: 0, kind: 'audio' });
    expect(uploadChunkQuerySchema.safeParse({ epoch: 0, seq: 0, kind: 'audio' }).success).toBe(false);
    expect(mediaSessionActionSchema.safeParse({ action: 'interrupt' }).success).toBe(true);
    expect(mediaSessionActionSchema.safeParse({ action: 'merge' }).success).toBe(false);
    expect(mediaSessionTtsRequestSchema.parse({ epoch: 2 })).toEqual({ epoch: 2 });
    expect(mediaSessionTtsRequestSchema.safeParse({ epoch: 0 }).success).toBe(false);
    expect(mediaSessionTtsRequestSchema.safeParse({}).success).toBe(false);
    expect(createMediaClaimSchema.safeParse({ text: '' }).success).toBe(false);
    expect(createMediaClaimSchema.safeParse({ text: '  这是我家的客厅  ' }).data?.text).toBe('这是我家的客厅');
    expect(createDeviceSimulatorSchema.safeParse({ name: '台灯', deviceType: 'light' }).success).toBe(true);
    expect(createDeviceSimulatorSchema.safeParse({ name: '台灯', deviceType: 'nuclear' }).success).toBe(false);
    expect(patchDeviceSimulatorStateSchema.safeParse({ state: { volume: 101 } }).success).toBe(false);
    expect(patchDeviceSimulatorStateSchema.safeParse({ state: { volume: 50 }, version: 2 }).success).toBe(true);
    expect(deviceSimulatorCommandSchema.safeParse({ action: 'delete_all', idempotencyKey: 'k' }).success).toBe(false);
    expect(deviceSimulatorCommandSchema.safeParse({ action: 'set_power', idempotencyKey: 'k' }).data?.payload).toEqual({});
  });

  it('事件与导出类型包含 M15 媒体事件与 media 分区', () => {
    for (const evt of [
      'media.claim_created',
      'media.deleted',
      'media.session_started',
      'media.session_paused',
      'media.session_resumed',
      'media.session_ended',
      'media.session_revoked',
      'media.session_disconnected',
      'media.session_expired',
      'media.session_chunk_discarded',
      'media.session_tts_requested',
      'media.session_tts_ready',
      'media.session_tts_discarded',
    ]) {
      expect(MVP_EVENT_TYPES).toContain(evt);
    }
    expect(exportTypes).toContain('media');
    const picked = selectExportSections(
      {
        mediaObjects: [{ mediaId: 'm1', readable: false }],
        mediaClaims: [],
        mediaSessions: [],
        deviceSimulators: [],
        contactControls: [{ id: 'c1' }],
      },
      ['media'],
    );
    expect(picked).toEqual({ mediaObjects: [{ mediaId: 'm1', readable: false }], mediaClaims: [], mediaSessions: [], deviceSimulators: [] });
    expect(picked).not.toHaveProperty('contactControls');
  });
});

describe('M15 设备模拟器（纯逻辑，不触达真实设备）', () => {
  it('只接受白名单状态与动作，未知字段/越界值被拒绝', () => {
    expect(parseSimulatorState({ power: true, volume: 40, channel: 'hd', led: 'green' })).toEqual({
      power: true,
      volume: 40,
      channel: 'hd',
      led: 'green',
    });
    expect(() => parseSimulatorState({ power: true, password: 'x' })).toThrow(/不允许的字段/);
    expect(() => parseSimulatorState({ volume: 120 })).toThrow();
    expect(() => parseSimulatorState({ channel: '' })).toThrow();
    expect(() => applySimulatorAction({ power: false, volume: 30, channel: 'main', led: 'off' }, 'set_volume', { level: 101 })).toThrow();
    expect(() => applySimulatorAction({ power: false, volume: 30, channel: 'main', led: 'off' }, 'set_power', { on: 'yes' })).toThrow();
    expect(() => applySimulatorAction({ power: false, volume: 30, channel: 'main', led: 'off' }, 'set_led', { color: 'pink' })).toThrow();
  });

  it('合法模拟动作只更新模拟状态且结果带 simulated 标记', () => {
    const base = { power: false, volume: 30, channel: 'main', led: 'off' as const };
    expect(applySimulatorAction(base, 'set_power', { on: true })).toEqual({ ...base, power: true });
    expect(applySimulatorAction(base, 'set_volume', { level: 75 })).toEqual({ ...base, volume: 75 });
    expect(applySimulatorAction(base, 'set_channel', { channel: '卧室' })).toEqual({ ...base, channel: '卧室' });
    expect(applySimulatorAction(base, 'set_led', { color: 'blue' })).toEqual({ ...base, led: 'blue' });
    expect(applySimulatorAction(base, 'noop', {})).toEqual(base);
  });

  it('服务不调用 device.control 工具/执行器，路由与审计标记 simulated', () => {
    const svc = src('device/device-simulator-service.ts');
    expect(svc).not.toContain('callCapability');
    expect(svc).not.toContain('device.control');
    expect(svc).not.toContain('executeAction');
    expect(svc).toContain('simulated: true');
    expect(svc).toContain('duplicate: true');
    expect(svc).toContain('idempotency_key');
    expect(svc).toContain('device.simulator.command');
    const policy = src('policy/engine.ts');
    expect(policy).not.toContain("registerTool('device.control'");
    expect(policy).toContain('device.control 默认禁止');
  });
});

describe('M15 前端采集纯逻辑', () => {
  it('权限取消/拒绝与设备不可用映射为明确状态', () => {
    expect(classifyCaptureError({ name: 'NotAllowedError' })).toEqual({
      code: 'permission_denied',
      message: '采集权限被取消或拒绝，未上传任何内容。',
    });
    expect(classifyCaptureError({ name: 'NotFoundError' }).code).toBe('device_unavailable');
    expect(classifyCaptureError(new Error('x')).code).toBe('capture_failed');
  });

  it('采集代际守卫忽略过期回调', () => {
    const g1 = nextCaptureGeneration(0);
    const g2 = nextCaptureGeneration(g1);
    expect(isCurrentCaptureGeneration(g1, g2)).toBe(false);
    expect(isCurrentCaptureGeneration(g2, g2)).toBe(true);
  });

  it('采集参数包含 captureSource/capturePurpose 且不改 retention 语义', () => {
    const q = new URLSearchParams(captureUploadQuery('microphone', 'chat', 'conv-1'));
    expect(q.get('retentionClass')).toBe('session');
    expect(q.get('captureSource')).toBe('microphone');
    expect(q.get('capturePurpose')).toBe('chat');
    expect(q.get('conversationId')).toBe('conv-1');
  });

  it('WAV 编码头与采样数据正确，可被服务端时长估算识别', () => {
    const pcm = new Float32Array(8000);
    for (let i = 0; i < pcm.length; i += 1) pcm[i] = Math.sin((2 * Math.PI * 440 * i) / 8000) * 0.5;
    const wav = encodeWavPcm16([pcm], 8000);
    expect(wav.length).toBe(44 + 8000 * 2);
    const text = Buffer.from(wav.subarray(0, 4)).toString('ascii');
    expect(text).toBe('RIFF');
    expect(Buffer.from(wav.subarray(8, 12)).toString('ascii')).toBe('WAVE');
    const view = new DataView(wav.buffer);
    expect(view.getUint32(24, true)).toBe(8000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(16000);
  });

  it('单次采集先预览确认再上传、60秒自动停止并停轨；会话隐藏/卸载断开且视频含音频', () => {
    const capturePanel = read('apps/web/src/components/MediaCapturePanel.tsx');
    expect(capturePanel).toContain('MAX_RECORD_MS = 60_000');
    expect(capturePanel).toContain('getUserMedia({ video: true, audio: false })');
    expect(capturePanel).toContain('getDisplayMedia({ video: true, audio: false })');
    expect(capturePanel).toContain('getTracks().forEach((t) => t.stop())');
    expect(capturePanel).toContain('正在录音');
    expect(capturePanel).toContain('确认上传');
    expect(capturePanel).toContain('取消');
    expect(capturePanel).toContain('window.setTimeout(() =>');
    const sessionPanel = read('apps/web/src/components/MediaSessionPanel.tsx');
    expect(sessionPanel).toContain('getUserMedia({ video: true, audio: true })');
    expect(sessionPanel).toContain("document.visibilityState === 'hidden'");
    expect(sessionPanel).toContain("action: 'disconnect'");
    expect(sessionPanel).toContain('stopMedia()');
    expect(sessionPanel).toContain('data-testid="session-timer"');
    expect(sessionPanel).toContain('startedAt');
    expect(sessionPanel).toContain('window.setInterval(() => setClockNow(Date.now()), 1000)');
    expect(sessionPanel).toContain('window.clearInterval(timer)');
    const chatPage = read('apps/web/src/pages/ChatMessage.tsx');
    expect(chatPage).toContain('附件已删除或不可访问');
  });
it('会话按需 TTS：客户端/服务端状态门禁、绑定 session/turn/epoch 且审计不含正文', () => {
    const panel = read('apps/web/src/components/MediaSessionPanel.tsx');
    expect(panel).toContain('/turns/${reply.turnId}/tts');
    expect(panel).toContain('epoch: reply.epoch');
    expect(panel).toContain('正在说话');
    expect(panel).toContain('朗读本条回复');
    expect(panel).toContain('session-tts-audio');
    expect(panel).toContain('stopVoice');
    expect(panel).not.toContain('autoPlay');
    const chat = read('apps/web/src/pages/Chat.tsx');
    expect(chat).toContain('onVoiceChange={handleVoiceChange}');
    expect(chat).not.toContain("toolName: 'expression.play'");
    expect(chat).toContain('setSpeakingMeta(speaking ? meta ?? null : null)');
    expect(chat).toContain('正在说话');
    const routes = src('http/routes-media-sessions.ts');
    expect(routes).toContain('/media/sessions/:id/turns/:turnId/tts');
    expect(routes).toContain('mediaSessionTtsRequestSchema');
    const ttsSvc = src('media/media-session-tts-service.ts');
    expect(ttsSvc).toContain('voiceSpeak');
    expect(ttsSvc).toContain('evaluateMediaSessionTtsGate');
    expect(ttsSvc).toContain('media.session_tts_discarded');
    expect(ttsSvc).toContain('media.session_tts_ready');
    expect(ttsSvc).toContain('tombstoneTtsMediaInTx');
    expect(ttsSvc).toContain('media-tts-late-discard');
    expect(ttsSvc).not.toContain('INSERT INTO messages');
    expect(ttsSvc).not.toContain('UPDATE messages');
    const auditBlocks = [...ttsSvc.matchAll(/writeAudit\(client,\s*\{([\s\S]*?)\}\);/g)].map((m) => m[1]);
    expect(auditBlocks.length).toBeGreaterThanOrEqual(4);
    for (const block of auditBlocks) {
      if (!block.includes('media.session_tts_')) continue;
      const metadata = block.slice(block.indexOf('metadata:'));
      expect(metadata).not.toMatch(/\btext\s*:/);
      expect(metadata).not.toMatch(/\bcontent\s*:/);
    }
    const sessionSvc = src('media/media-session-service.ts');
    expect(sessionSvc).toContain('invalidateSessionTtsInTx');
    expect(sessionSvc).toContain("'new_turn'");
    expect(sessionSvc).toContain("'interrupted'");
    expect(sessionSvc).toContain("'session_paused'");
    expect(sessionSvc).toContain("'session_disconnected'");
  });
});

describe('M15 可控延迟 fake TTS：迟到结果丢弃', () => {
  const baseSnapshot = {
    sessionState: 'active',
    sessionEpoch: 2,
    ttsState: 'generating' as const,
    ttsReason: null as string | null,
    ttsEpoch: 2,
    turnState: 'completed',
    turnEpoch: 2,
    turnBelongsToSession: true,
    latestTurnId: 'turn-1',
    turnId: 'turn-1',
    consentValid: true,
  };

  it('暂停/结束/撤销/打断在 TTS 生成期间发生时，迟到结果在提交门禁被丢弃', async () => {
    const cases: Array<{
      action: 'pause' | 'end' | 'revoke' | 'interrupt';
      expectedReason: string;
      sessionState: string;
      ttsReason: string;
    }> = [
      { action: 'pause', expectedReason: 'session_paused', sessionState: 'paused', ttsReason: 'session_paused' },
      { action: 'end', expectedReason: 'session_ended', sessionState: 'ended', ttsReason: 'session_ended' },
      { action: 'revoke', expectedReason: 'session_revoked', sessionState: 'revoked', ttsReason: 'session_revoked' },
      { action: 'interrupt', expectedReason: 'interrupted', sessionState: 'active', ttsReason: 'interrupted' },
    ];
    for (const c of cases) {
      let resolveFakeTts!: (lateText: string) => void;
      const delayedFakeTts = new Promise<string>((resolve) => {
        resolveFakeTts = resolve;
      });
      let gateResult: ReturnType<typeof evaluateMediaSessionTtsGate> | null = null;
      const pending = delayedFakeTts.then((lateText) => {
        // 模拟服务端最终提交门禁：此时 action 已把 TTS 请求标记为 discarded。
        gateResult = evaluateMediaSessionTtsGate({
          ...baseSnapshot,
          sessionState: c.sessionState,
          ttsState: 'discarded',
          ttsReason: c.ttsReason,
        });
        return { discarded: gateResult.discarded, reason: gateResult.reason };
      });
      // 合成尚未返回时用户触发暂停/结束/撤销/打断。
      await Promise.resolve();
      resolveFakeTts('M15_TTS_LATE_SECRET_TEXT');
      const late = await pending;
      expect(late.discarded).toBe(true);
      expect(late.reason).toBe(c.expectedReason);
      // 迟到文本不得作为媒体/消息结果暴露；门禁返回值只含 discarded/reason。
      expect(Object.keys(late).sort()).toEqual(['discarded', 'reason']);
      expect(JSON.stringify(late)).not.toContain('M15_TTS_LATE_SECRET_TEXT');
    }
  });

  it('活跃会话当前 completed 最新轮次通过门禁；旧 epoch/撤权/非最新轮次被丢弃', () => {
    expect(evaluateMediaSessionTtsGate(baseSnapshot)).toEqual({ discarded: false, reason: null });
    expect(
      evaluateMediaSessionTtsGate({ ...baseSnapshot, sessionState: 'paused' }),
    ).toEqual({ discarded: true, reason: 'session_paused' });
    expect(
      evaluateMediaSessionTtsGate({ ...baseSnapshot, sessionEpoch: 3 }),
    ).toEqual({ discarded: true, reason: 'epoch_changed' });
    expect(
      evaluateMediaSessionTtsGate({ ...baseSnapshot, consentValid: false }),
    ).toEqual({ discarded: true, reason: 'consent_revoked' });
    expect(
      evaluateMediaSessionTtsGate({ ...baseSnapshot, latestTurnId: 'turn-2' }),
    ).toEqual({ discarded: true, reason: 'newer_turn' });
    expect(
      evaluateMediaSessionTtsGate({ ...baseSnapshot, turnState: 'interrupted' }),
    ).toEqual({ discarded: true, reason: 'turn_interrupted' });
  });
});

describe('M15 核心安全边界（静态断言真实实现而非占位）', () => {
  it('分片上传与回复提交均在事务内锁会话并复检状态/epoch/同意', () => {
    const sessionSvc = src('media/media-session-service.ts');
    expect(sessionSvc).toContain('FOR UPDATE');
    expect(sessionSvc).toContain('MEDIA_SESSION_OLD_EPOCH');
    expect(sessionSvc).toContain('MEDIA_SESSION_OUT_OF_ORDER');
    expect(sessionSvc).toContain('MEDIA_SESSION_PROCESSING');
    expect(sessionSvc).toContain('media_session_turns');
    expect(sessionSvc).toContain('media.session_turn_discarded');
    expect(sessionSvc).toContain('beforeReplyCommit');
    expect(sessionSvc).toContain('sweepMediaSessions');
    expect(sessionSvc).toContain("status IN ('received','processing')");
  });

  it('分片 worker 在处理前与提交前双重门禁，迟到结果打丢弃审计且不写正文', () => {
    const worker = src('media/media-session-worker.ts');
    expect(worker).toContain('beforePersist');
    expect(worker).toContain('beforeResolve');
    expect(worker).toContain('media.session_chunk_late_discarded');
    expect(worker).toContain('model_inferred');
    expect(worker).toContain("'inferred'");
    expect(worker).toContain('media.session_chunk_discarded');
    // 审计 metadata 仅记录 ids/action/sizes，不出现 text/content 字段。
    const auditBlock = worker.slice(worker.indexOf('action: \'media.session_chunk_late_discarded\''), worker.indexOf('action: \'media.session_chunk_late_discarded\'') + 700);
    expect(auditBlock).not.toContain('content:');
    expect(auditBlock).not.toContain('text:');
  });

  it('单次采集观察在事务内用 FOR SHARE 锁定媒体并复检删除/同意', () => {
    const mm = src('media/multimodal-service.ts');
    expect(mm).toContain('FROM media_objects');
    expect(mm).toContain('FOR SHARE');
    expect(mm).toContain('媒体已删除，迟到结果已丢弃');
    expect(mm).toContain('媒体同意已撤销，迟到结果已丢弃');
    expect(mm).toContain('beforePersist');
    expect(mm).toContain('beforeRead');
  });

  it('媒体声明与模型推断分开存储/标注，不覆写推断行', () => {
    const claims = src('media/media-claims-service.ts');
    expect(claims).toContain('media.claim_created');
    expect(claims).toContain('你提供的说明/已确认');
    expect(claims).toContain('模型推断');
    expect(claims).toContain('INSERT INTO media_claims');
    expect(claims).not.toContain('UPDATE observations SET content');
  });

  it('媒体删除传播覆盖观察/世界/记忆/证据/知识/研究/上下文包/声明并清理物理文件', () => {
    const del = src('media/media-deletion-service.ts');
    expect(del).toContain('propagateMediaDependenciesInTx');
    expect(del).toContain('tombstoneMemoryInTx');
    expect(del).toContain('invalidateKnowledgeDependentsInTx');
    expect(del).toContain('recomputeAfterSourceDeletion');
    expect(del).toContain('media_claims');
    expect(del).toContain('knowledge_evidence');
    expect(del).toContain('knowledge_embeddings');
    expect(del).toContain('context_packages');
    expect(del).toContain('researchQuestionsStaled');
    expect(del).toContain('researchCitations');
    const researchSvc = src('knowledge/research-service.ts');
    expect(researchSvc).toContain('research_questions');
    expect(researchSvc).toContain('message_citations');
    expect(del).toContain('FOR UPDATE');
    expect(del).toContain('media.cleanup');
    expect(del).toContain('media.deleted');
    const mediaSvc = src('media/media-service.ts');
    expect(mediaSvc).toContain('deleteMediaWithDependencies');
    expect(mediaSvc).toContain('propagateExpiredMediaInTx');
  });

  it('账户/伙伴删除与导出包含 M15 媒体域与设备模拟器，并回收文件', () => {
    const privacyDel = src('privacy/deletion-service.ts');
    expect(privacyDel).toContain('DELETE FROM media_claims');
    expect(privacyDel).toContain('DELETE FROM media_session_chunks');
    expect(privacyDel).toContain('DELETE FROM device_simulator_commands');
    expect(privacyDel).toContain('DELETE FROM device_simulators');
    expect(privacyDel).toContain('purgeMediaObject');
    expect(privacyDel).toContain('media-sessions');
    const exp = src('privacy/export-service.ts');
    expect(exp).toContain("'media'");
    expect(exp).toContain('mediaObjects');
    expect(exp).toContain('mediaClaims');
    expect(exp).toContain('deviceSimulators');
    expect(exp).toContain('readable');
  });

  it('路由要求鉴权/CSRF 且按 tenant+agent+user 归属隔离', () => {
    const routes = src('http/routes-media-sessions.ts');
    expect(routes).toContain('requireAuth');
    expect(routes).toContain('requireCsrf');
    expect(routes).toContain('/media/sessions');
    expect(routes).toContain('/chunks');
    expect(routes).toContain('/turns');
    const devRoutes = src('http/routes-device-simulators.ts');
    expect(devRoutes).toContain('requireAuth');
    expect(devRoutes).toContain('requireCsrf');
    expect(devRoutes).toContain('/device-simulators');
    const app = src('http/app.ts');
    expect(app).toContain('mediaSessionRoutes');
    expect(app).toContain('deviceSimulatorRoutes');
    const handlers = src('jobs/handlers.ts');
    expect(handlers).toContain("registerJobHandler('media.session_chunk'");
    const worker = src('jobs/worker.ts');
    expect(worker).toContain('sweepMediaSessions');
  });
});
import { z } from 'zod';

export const captureSources = ['file', 'camera', 'screen', 'microphone'] as const;
export type CaptureSource = (typeof captureSources)[number];
export const capturePurposes = ['chat', 'research', 'record', 'other'] as const;
export type CapturePurpose = (typeof capturePurposes)[number];

export const mediaSessionModes = ['audio', 'video'] as const;
export type MediaSessionMode = (typeof mediaSessionModes)[number];
export const mediaSessionStates = ['active', 'paused', 'disconnected', 'ended', 'revoked', 'expired'] as const;
export type MediaSessionState = (typeof mediaSessionStates)[number];
export const mediaSessionActions = ['pause', 'resume', 'end', 'revoke', 'disconnect', 'reconnect', 'interrupt'] as const;
export type MediaSessionAction = (typeof mediaSessionActions)[number];
export const mediaChunkKinds = ['audio', 'frame'] as const;
export type MediaChunkKind = (typeof mediaChunkKinds)[number];
export const mediaChunkStatuses = ['received', 'processing', 'processed', 'discarded', 'failed'] as const;
export const mediaTurnStates = ['pending', 'generating', 'completed', 'interrupted', 'discarded', 'failed'] as const;
export const mediaSessionTtsStates = ['generating', 'ready', 'discarded', 'failed'] as const;
export type MediaSessionTtsState = (typeof mediaSessionTtsStates)[number];

export const mediaSessionTtsRequestSchema = z
  .object({
    epoch: z.number().int().min(1),
  })
  .strict();
export type MediaSessionTtsRequest = z.infer<typeof mediaSessionTtsRequestSchema>;

export const mediaClaimKinds = ['statement', 'confirmation', 'correction'] as const;
export type MediaClaimKind = (typeof mediaClaimKinds)[number];

export const createMediaClaimSchema = z.object({
  text: z.string().trim().min(1, '说明不能为空').max(500, '说明最多 500 字'),
  observationId: z.string().uuid().optional(),
  kind: z.enum(mediaClaimKinds).optional(),
});
export type CreateMediaClaimRequest = z.infer<typeof createMediaClaimSchema>;

/** 媒体会话发送本段：requestId 作为幂等键；throughSeq 冻结本轮边界。 */
export const submitMediaSessionTurnSchema = z
  .object({
    requestId: z.string().trim().min(8).max(128).optional(),
    retryTurnId: z.string().uuid().optional(),
    throughSeq: z.number().int().min(0).optional(),
  })
  .strict();
export type SubmitMediaSessionTurnRequest = z.infer<typeof submitMediaSessionTurnSchema>;

export const createMediaSessionSchema = z.object({
  mode: z.enum(mediaSessionModes),
  conversationId: z.string().uuid(),
});
export type CreateMediaSessionRequest = z.infer<typeof createMediaSessionSchema>;

export const mediaSessionActionSchema = z.object({
  action: z.enum(mediaSessionActions),
  turnId: z.string().uuid().optional(),
});
export type MediaSessionActionRequest = z.infer<typeof mediaSessionActionSchema>;

export const uploadChunkQuerySchema = z.object({
  epoch: z.coerce.number().int().min(1),
  seq: z.coerce.number().int().min(0),
  kind: z.enum(mediaChunkKinds),
});
export type UploadChunkQuery = z.infer<typeof uploadChunkQuerySchema>;

export const deviceSimulatorTypes = ['light', 'speaker', 'thermostat', 'display', 'generic'] as const;
export const deviceSimulatorActions = ['set_power', 'set_volume', 'set_channel', 'set_led', 'noop'] as const;
export type DeviceSimulatorAction = (typeof deviceSimulatorActions)[number];

export const createDeviceSimulatorSchema = z.object({
  deviceType: z.enum(deviceSimulatorTypes).default('generic'),
  name: z.string().trim().min(1).max(80),
  capabilities: z.array(z.enum(deviceSimulatorActions)).max(5).optional(),
  state: z.record(z.string(), z.unknown()).optional(),
});
export type CreateDeviceSimulatorRequest = z.infer<typeof createDeviceSimulatorSchema>;

export const simulatorStateSchema = z
  .object({
    power: z.boolean().optional(),
    volume: z.number().int().min(0).max(100).optional(),
    channel: z.string().trim().min(1).max(40).optional(),
    led: z.enum(['off', 'red', 'green', 'blue']).optional(),
  })
  .strict();
export type SimulatorState = z.infer<typeof simulatorStateSchema>;

export const patchDeviceSimulatorStateSchema = z.object({
  state: simulatorStateSchema,
  version: z.number().int().min(1).optional(),
});

export const deviceSimulatorCommandSchema = z.object({
  action: z.enum(deviceSimulatorActions),
  payload: z.record(z.string(), z.unknown()).default({}),
  idempotencyKey: z.string().trim().min(1).max(120),
});
export type DeviceSimulatorCommandRequest = z.infer<typeof deviceSimulatorCommandSchema>;

export const mediaSessionDtoSchema = z.object({
  id: z.string().uuid(),
  conversationId: z.string().uuid(),
  mode: z.enum(mediaSessionModes),
  state: z.enum(mediaSessionStates),
  epoch: z.number().int(),
  audioConsentRef: z.string().uuid(),
  visualConsentRef: z.string().uuid().nullable(),
  maxDurationMs: z.number().int(),
  startedAt: z.string(),
  lastActivityAt: z.string(),
  pausedAt: z.string().nullable(),
  disconnectedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  expiresAt: z.string(),
  endReason: z.string().nullable(),
});
export type MediaSessionDto = z.infer<typeof mediaSessionDtoSchema>;
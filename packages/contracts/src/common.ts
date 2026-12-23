import { z } from 'zod';

/** 文档 11.1 规定的统一错误码。 */
export const ERROR_CODES = [
  'VALIDATION_ERROR',
  'UNAUTHENTICATED',
  'FORBIDDEN',
  'CONSENT_REQUIRED',
  'VERSION_CONFLICT',
  'IDEMPOTENCY_CONFLICT',
  'RATE_LIMITED',
  'PROVIDER_TIMEOUT',
  'PROVIDER_UNAVAILABLE',
  'POLICY_DENIED',
  'RESOURCE_BUDGET_EXCEEDED',
  'EXPIRED',
  'NOT_FOUND',
  'INTERNAL_ERROR',
  'CONNECTION_NOT_FOUND',
  'CONNECTION_IN_USE',
  'CONNECTION_DISABLED',
  'CAPABILITY_NOT_FOUND',
  'CAPABILITY_INPUT_INVALID',
  'CAPABILITY_OUTPUT_INVALID',
  'ROUTE_NOT_CONFIGURED',
  'ROUTE_IN_USE',
  'ROUTE_IS_DEFAULT',
  'PLUGIN_NOT_ALLOWED',
  'PLUGIN_NOT_FOUND',
  'PLUGIN_ALREADY_EXISTS',
  'PLUGIN_INSTALL_INVALID',
  'CHARACTER_PACK_INVALID',
  'PLUGIN_IN_USE',
  'MEDIA_NOT_FOUND',
  'MEDIA_TOO_LARGE',
  'MEDIA_UNSUPPORTED',
  'SOURCE_NOT_FOUND',
  'KNOWLEDGE_NOT_FOUND',
  'KNOWLEDGE_INVALID_TRANSITION',
  'CHANNEL_NOT_FOUND',
  'CHANNEL_USER_UNBOUND',
  'UNKNOWN_EXTERNAL_OUTCOME',
  'PLUGIN_UNHEALTHY',
  'CAPABILITY_CANCELLED',
  'BUDGET_EXCEEDED',
  'PRICE_NOT_CONFIGURED',
  'PROVIDER_INVALID_OUTPUT',
  'CANNOT_CALL',
  'PARTNER_REQUIRED',
  'AGENT_NOT_FOUND',
  'AGENT_NAME_CONFLICT',
  'AGENT_LIMIT_REACHED',
  'AGENT_ARCHIVED',
  'AGENT_BOUND_TO_CHANNEL',
  'PERSONA_VERSION_IN_USE',
  'PERSONA_VERSION_ARCHIVED',
  'PERSONA_VERSION_REFERENCED',
  'MEMORY_NOT_EDITABLE',
  'MEMORY_DUPLICATE',
  'RESEARCH_INVALID_STATE',
  'RESEARCH_DEADLINE_EXCEEDED',
  'RESEARCH_BUDGET_EXHAUSTED',
  'PREFERENCE_NOT_FOUND',
  'PREFERENCE_VERSION_CONFLICT',
  'PREFERENCE_EXPLICIT_PROTECTED',
  'PREFERENCE_INVALID_STATE',
  'PREFERENCE_SOURCE_INVALID',
  'CONTACT_CONTROL_NOT_FOUND',
  'CONTACT_CONTROL_INVALID',
  'CONTACT_CONTROL_SOURCE_INVALID',
  'CONTACT_CONTROL_TOPIC_MISMATCH',
  'MEDIA_CAPTURE_INVALID',
  'MEDIA_CLAIM_INVALID',
  'MEDIA_SESSION_NOT_FOUND',
  'MEDIA_SESSION_CONFLICT',
  'MEDIA_SESSION_TERMINAL',
  'MEDIA_SESSION_OLD_EPOCH',
  'MEDIA_SESSION_OUT_OF_ORDER',
  'MEDIA_SESSION_PROCESSING',
  'MEDIA_SESSION_LIMIT',
  'MEDIA_SESSION_INVALID_ACTION',
  'DEVICE_SIMULATOR_NOT_FOUND',
  'DEVICE_SIMULATOR_INVALID',
  'DEVICE_SIMULATOR_CONFLICT',
  'PROXY_UNAVAILABLE',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export const uuidSchema = z.string().uuid();

export const pageQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().optional(),
});

export type PageQuery = z.infer<typeof pageQuerySchema>;

export const provenanceTypes = [
  'direct_observation',
  'user_assertion',
  'external_source',
  'inference',
  'model_generated',
  'tool_result',
] as const;

export type ProvenanceType = (typeof provenanceTypes)[number];

export const provenanceSources = [
  'user_input',
  'external_web',
  'external_file',
  'device_telemetry',
  'tool_result',
  'system_generated',
  'plugin',
] as const;
export const provenanceProcessingValues = ['parsed', 'normalized', 'inferred', 'summarized', 'translated'] as const;
export const epistemicStatuses = ['asserted', 'observed', 'extracted', 'inferred'] as const;

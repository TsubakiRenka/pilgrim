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

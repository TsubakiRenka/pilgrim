import { provenanceTypes, type ProvenanceType } from '@companion/contracts';

export const provenanceSources = [
  'user_input',
  'external_web',
  'external_file',
  'device_telemetry',
  'tool_result',
  'system_generated',
  'plugin',
] as const;
export type ProvenanceSource = (typeof provenanceSources)[number];

export const provenanceProcessingValues = ['normalized', 'parsed', 'summarized', 'inferred', 'transcribed', 'described'] as const;
export type ProvenanceProcessing = (typeof provenanceProcessingValues)[number];

export const epistemicStatuses = ['asserted', 'observed', 'extracted', 'inferred'] as const;
export type EpistemicStatus = (typeof epistemicStatuses)[number];

export interface ProvenanceAxes {
  provenanceSource: ProvenanceSource;
  provenanceProcessing: ProvenanceProcessing[];
  epistemicStatus: EpistemicStatus;
  /** 旧列双写值，保证 M2-M8 代码与回滚兼容。 */
  legacyProvenanceType: ProvenanceType;
}

/**
 * D-05：旧 provenance_type → 新双轴映射（data-migrate 与运行时兼容共用）。
 * 无法判定时回退 system_generated + legacySource，不中断迁移。
 */
export function mapLegacyProvenance(
  legacy: string,
  modality?: string | null,
): ProvenanceAxes {
  const legacyType: ProvenanceType = (provenanceTypes as readonly string[]).includes(legacy)
    ? (legacy as ProvenanceType)
    : 'model_generated';
  switch (legacy) {
    case 'user_assertion':
      return { provenanceSource: 'user_input', provenanceProcessing: ['normalized'], epistemicStatus: 'asserted', legacyProvenanceType: legacyType };
    case 'direct_observation': {
      let source: ProvenanceSource = 'system_generated';
      if (modality === 'web') source = 'external_web';
      else if (modality === 'device') source = 'device_telemetry';
      else if (modality && ['text', 'image', 'audio', 'video'].includes(modality)) source = 'user_input';
      return { provenanceSource: source, provenanceProcessing: ['normalized'], epistemicStatus: 'observed', legacyProvenanceType: legacyType };
    }
    case 'external_source':
      return { provenanceSource: 'external_web', provenanceProcessing: ['parsed'], epistemicStatus: 'extracted', legacyProvenanceType: legacyType };
    case 'tool_result':
      return { provenanceSource: 'tool_result', provenanceProcessing: ['normalized'], epistemicStatus: 'observed', legacyProvenanceType: legacyType };
    case 'inference':
      return { provenanceSource: 'system_generated', provenanceProcessing: ['inferred'], epistemicStatus: 'inferred', legacyProvenanceType: legacyType };
    case 'model_generated':
      return { provenanceSource: 'system_generated', provenanceProcessing: ['inferred'], epistemicStatus: 'inferred', legacyProvenanceType: legacyType };
    default:
      return { provenanceSource: 'system_generated', provenanceProcessing: ['normalized'], epistemicStatus: 'observed', legacyProvenanceType: legacyType };
  }
}

export function normalizeProvenance(input: {
  provenanceType?: string;
  provenanceSource?: string;
  provenanceProcessing?: string[];
  epistemicStatus?: string;
  modality?: string | null;
}): ProvenanceAxes {
  const base = mapLegacyProvenance(input.provenanceType ?? 'direct_observation', input.modality);
  const source = (provenanceSources as readonly string[]).includes(input.provenanceSource ?? '')
    ? (input.provenanceSource as ProvenanceSource)
    : base.provenanceSource;
  const processing = Array.isArray(input.provenanceProcessing)
    ? input.provenanceProcessing.filter((p): p is ProvenanceProcessing => (provenanceProcessingValues as readonly string[]).includes(p))
    : [];
  const epistemic = (epistemicStatuses as readonly string[]).includes(input.epistemicStatus ?? '')
    ? (input.epistemicStatus as EpistemicStatus)
    : base.epistemicStatus;
  return {
    provenanceSource: source,
    provenanceProcessing: processing.length ? processing : base.provenanceProcessing,
    epistemicStatus: epistemic,
    legacyProvenanceType: base.legacyProvenanceType,
  };
}

export function formatProvenanceTag(axes: { provenanceSource: string; epistemicStatus: string }): string {
  return `[provenance:${axes.provenanceSource}|${axes.epistemicStatus}]`;
}
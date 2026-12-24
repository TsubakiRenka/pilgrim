/** M8.2：统一认知上下文（CognitiveContextService）公共类型。 */

export type CognitiveTaskType =
  | 'conversation'
  | 'professional'
  | 'proactive'
  | 'planning'
  | 'interest_review'
  | 'reflection';

export type ContextAudience =
  | { scope: 'private' }
  | { scope: 'group'; groupId: string }
  | { scope: 'internal' };

export type ContextTrigger =
  | { kind: 'user_message'; messageId: string }
  | { kind: 'observation'; observationId: string; eventId?: string }
  | { kind: 'event'; eventId: string }
  | { kind: 'goal'; goalId: string; eventId?: string }
  | { kind: 'interest'; interestId: string; eventId?: string }
  | { kind: 'action'; actionId: string; jobId: string }
  | {
      kind: 'job';
      jobId: string;
      /** 反思等任务的来源（manual / session），用于审计触发来源。 */
      source?: string;
      conversationId?: string | null;
    };

export interface CognitiveContextRequest {
  tenantId: string;
  agentId: string;
  userId: string;
  taskType: CognitiveTaskType;
  audience: ContextAudience;
  trigger: ContextTrigger;
  purpose: string;
  conversationId?: string | null;
  budgetTokens?: number;
}

export interface CognitiveContextAnchor {
  agentId: string;
  userId: string;
  identity: {
    id: string;
    version: number;
    displayName: string;
    tagline: string | null;
    background: string;
    coreValues: unknown;
    personalityTraits: unknown;
    selfConcept: unknown;
    speakingStyle: unknown;
    boundaries: unknown;
    sceneTones: unknown;
    invariants: unknown;
  };
  relationship: {
    exists: boolean;
    id: string | null;
    /** 关系行不存在时以 active 作为兼容默认，但 exists=false 必须保留。 */
    status: string;
    version: number | null;
    boundaries: unknown;
    communicationPreferences: unknown;
    commitments: unknown;
    sharedContextRefs: unknown;
  };
}

export interface ContextSectionMeta {
  name: string;
  tokenEstimate: number;
  budget: number;
  provenanceRefs: string[];
  trimmed: boolean;
  trimReason?: string;
}

export interface SelectedRefs {
  messages: string[];
  observations: string[];
  memory: string[];
  knowledge: string[];
  preferences: string[];
  goals: string[];
  interests: string[];
  actions: string[];
  worldStates: string[];
}

export interface CognitiveContextSnapshot {
  taskType: CognitiveTaskType;
  audience: ContextAudience;
  triggerRefs: string[];
  identitySnapshotRef: string;
  identityVersion: number;
  identitySourceRef: string;
  relationshipRef: string | null;
  relationshipVersion: number | null;
  relationshipExists: boolean;
  relationshipStatus: string;
  relationshipSourceRef: string | null;
  sections: ContextSectionMeta[];
  selectedRefs: SelectedRefs;
  provenanceRefs: string[];
  trimReasons: string[];
  mandatoryOverflow: boolean;
  totalTokenEstimate: number;
  tokenBudget: number;
  policyVersion: string;
  contextPackageId: string;
  engine: 'unified';
}

export interface ContextCompareSummary {
  taskType: CognitiveTaskType;
  identitySnapshotRef: string;
  identityVersion: number;
  identitySourceRef: string;
  relationshipRef: string | null;
  relationshipVersion: number | null;
  relationshipStatus: string;
  selectedRefs: SelectedRefs;
  provenanceRefs: string[];
  trimReasons: string[];
}

export function emptySelectedRefs(): SelectedRefs {
  return {
    messages: [],
    observations: [],
    memory: [],
    knowledge: [],
    preferences: [],
    goals: [],
    interests: [],
    actions: [],
    worldStates: [],
  };
}
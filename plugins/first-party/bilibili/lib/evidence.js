// B3：学习成果与来源支持；评论/私信/UP主回复只能是第三人观察，不能授权或写入用户事实。
export function buildKnowledgeCandidate({ statement, evidences = [], counterexamples = [] }) {
  const located = evidences.filter((e) => e && e.videoRef && Number.isFinite(Number(e.startMs)) && Number.isFinite(Number(e.endMs)));
  if (!located.length) {
    return { statement, status: 'unsupported_candidate', support: [], counterexamples, note: '没有可定位证据，不标为有来源支持。' };
  }
  return {
    statement,
    status: 'source_supported_candidate',
    support: located.map((e) => ({ videoRef: e.videoRef, partRef: e.partRef, startMs: e.startMs, endMs: e.endMs, sourceVersion: e.sourceVersion })),
    counterexamples,
    note: '保留条件与反例；不自动升级为验证事实。',
  };
}

export function classifyThirdPartyObservation({ sourceType, audience, content }) {
  if (!['comment', 'dm', 'creator_reply'].includes(sourceType)) return { allowed: false, reason: 'not_third_party_observation' };
  return {
    allowed: true,
    observation: { sourceType, audience, content, provenance: 'third_party_observation', usedFor: ['context'], canAuthorize: false, canChangePersona: false, canBecomeUserFact: false },
  };
}
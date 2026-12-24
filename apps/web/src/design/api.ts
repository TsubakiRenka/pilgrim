// Opt-in S3 adapter. The preview never imports this module.
import { api, uploadFormData } from '../api/client';
import type { Change, Limits, Impact, Friend, CapabilityView } from './model';
const key = encodeURIComponent;
export const read = {
  capabilities: (id:string, query = '') => api.get<{capabilities:CapabilityView[]}>('/plugins/instances/'+key(id)+'/capabilities'+query),
  friends: (id:string) => api.get<{items:Friend[]}>('/plugins/instances/'+key(id)+'/qq/friends'),
  groups: (id:string) => api.get('/plugins/instances/'+key(id)+'/qq/groups'),
  autonomy: () => api.get('/settings/autonomy-policy'),
  limits: () => api.get<Limits>('/media/upload-capabilities'),
  scopes: () => api.get('/consents/scopes'),
  memoryView: (view: 'candidate' | 'confirmed' | 'historical') => api.get('/memories?view=' + view),
  memoryCard: (agentId: string) =>
    api.get('/agents/' + key(agentId) + '/memory-card?includePending=true'),
  audit: () => api.get('/memories/quality/audit'),
  memory: (id: string) => api.get('/memories/' + key(id)),
  diary: () => api.get('/life/diary'),
  moments: () => api.get('/life/growth-moments'),
  experiences: () => api.get('/life/shared-experiences'),
  findings: () => api.get('/exploration/findings'),
  media: (id: string) => api.get('/media/' + key(id) + '/meta'),
  network: (
    resource:
      | 'assignments'
      | 'subscriptions'
      | 'proxies'
      | 'mihomo'
      | 'mihomo/proxies'
      | 'legacy-migration/preview',
  ) => api.get('/network/' + resource),
};
export async function inspectMedia(id: string): Promise<Impact> {
  const response = await api.get<Record<string, unknown>>('/media/' + key(id) + '/impact');
  const labels: Record<string, string> = {
    observations: '观察',
    mediaClaims: '媒体声明',
    externalSources: '外部来源',
    memoriesRetracted: '撤回记忆',
    memoriesUpdated: '更新记忆',
    memoryEmbeddings: '记忆索引',
    knowledgeEvidence: '知识证据',
    knowledgeRecomputed: '重算知识',
    knowledgeRetracted: '撤回知识',
    knowledgeEmbeddings: '知识索引',
    contextPackages: '上下文',
    worldEntries: '生活记录',
    researchCitations: '研究引用',
    researchQuestionsStaled: '问题待复核',
    messagesRedacted: '消息脱敏',
  };
  const token = response.confirmationFingerprint;
  if (response.mediaId !== id || typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token))
    throw Error('impact');
  const lines: [string, string][] = [];
  for (const [k, label] of Object.entries(labels)) {
    if (typeof response[k] !== 'number') throw Error('impact');
    lines.push([label, String(response[k])]);
  }
  for (const [k, label] of [
    ['retained', '保留'],
    ['notes', '说明'],
  ])
    if (Array.isArray(response[k]) && response[k].length) lines.push([label, response[k].join('、')]);
  return { mediaId: id, confirmationFingerprint: token, lines };
}
// Invoke only from the existing consent-checked, agent-scoped send flow.
export async function uploadOne(file: File, conversationId: string, signal: AbortSignal) {
  const form = new FormData();
  form.append('file', file);
  const res = await uploadFormData<{ media: { mediaId: string; kind: string; mimeType: string } }>(
    '/media?retentionClass=session&conversationId=' + key(conversationId),
    form,
    { signal },
  );
  if (!res.media.mediaId) throw Error('mediaId');
  return res.media;
}
type HostChange = Extract<Change, { type: 'decision' | 'consent' | 'pause' }>;
export async function persist(
  a: Change,
  host: (action: HostChange) => Promise<unknown>,
): Promise<unknown> {
  switch (a.type) {
    case 'friend':
      return api.put('/plugins/instances/'+key(a.id)+'/qq/friends/'+key(a.friend.externalUserId), {expectedVersion:a.friend.version,[a.field]:a.value});
    case 'friendSync': {
      const r=await api.post<{ok:boolean;message?:string}>('/plugins/instances/'+key(a.id)+'/qq/friends/sync',{});
      if(!r.ok) throw Error(r.message || '好友同步失败');
      return r;
    }
    case 'groupLimits':
      return api.put('/plugins/instances/'+key(a.id)+'/qq/groups/'+key(a.group.groupId),{enabled:a.group.enabled,mode:a.group.mode,allowNaturalContinuation:a.group.allowNaturalContinuation,allowProactiveTopic:a.group.allowProactiveTopic,allowVoice:a.group.allowVoice,...a.patch,expectedVersion:a.group.version});
    case 'group': {
      const { group: g, mode } = a,
        keep = mode === 'natural' || mode === 'active';
      return api.put('/plugins/instances/' + key(a.id) + '/qq/groups/' + key(g.groupId), {
        expectedVersion: g.version,
        enabled: mode !== 'close',
        mode,
        allowNaturalContinuation: keep,
        allowProactiveTopic: keep && g.allowProactiveTopic,
        allowVoice: mode !== 'close' && mode !== 'listen' && g.allowVoice,
      });
    }
    case 'decision':
    case 'pause':
    case 'consent':
      return host(a);
    case 'memory':
      return api.post('/memories/' + key(a.id) + '/' + a.action, { version: a.version });
    case 'merge':
      return api.post('/memories/' + key(a.id) + '/merge', {
        sourceMemoryIds: [a.source],
        confirm: true,
      });
    case 'description':
      return api.patch('/media/' + key(a.id) + '/description', { description: a.description });
    case 'delete':
      return api.post('/media/' + key(a.impact.mediaId) + '/delete', {
        confirm: true,
        confirmationFingerprint: a.impact.confirmationFingerprint,
      });
    case 'visibility':
      throw {code:'APPROVAL_VERSION_GUARD_REQUIRED'}; // Host binds verified version contract.
    case 'publish':
      return api.post('/life/diary/'+key(a.id)+'/publish-request',{expectedJournalVersion:a.version});
    case 'pluginCapability':
      throw {code:'PLUGIN_CONTRACT_PENDING'}; // Bind through host after FIX-057–065.
    case 'latency':
      return api.post('/network/mihomo/latency', {group:a.group});
    case 'failover':
      return api.post('/network/mihomo/failover', {});
    case 'plugin': {
      const path = '/plugins/instances/' + key(a.id);
      if (a.enabled && !(await api.get<{ canEnable: boolean }>(path + '/preflight')).canEnable)
        throw { code: 'PREFLIGHT_FAILED' };
      return api.put(path, { enabled: a.enabled, expectedVersion: a.expectedVersion });
    }
    case 'assign': {
      const { targetType, targetId, mode, proxyId } = a;
      return mode === 'inherit'
        ? api.del('/network/assignments', { targetType, targetId })
        : api.put('/network/assignments', { targetType, targetId, mode, proxyId });
    }
    case 'node':
      return api.post('/network/proxies', { name: a.name, url: a.url, protocol: a.protocol });
    case 'test':
      return api.post('/network/proxies/' + key(a.id) + '/test', {});
    case 'subscription':
      return api.post('/network/subscriptions', { name: a.name, url: a.url, format: 'auto' });
    case 'refresh':
      return api.post('/network/subscriptions/' + key(a.id) + '/refresh', {});
    case 'removeNode':
      return api.del('/network/proxies/' + key(a.id));
    case 'removeSubscription':
      return api.del('/network/subscriptions/' + key(a.id));
    case 'mihomo':
      return api.put('/network/mihomo', {
        enabled: a.enabled,
        controllerUrl: a.controllerUrl,
        secret: a.secret,
        allowedGroups: a.allowedGroups,
      });
    case 'select':
      return api.post('/network/mihomo/select', { group: a.group, node: a.node });
  }
}

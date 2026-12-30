import { SettingsTabs } from '../components/SettingsTabs';
import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  AgentDetailDTO,
  AgentSummaryDTO,
  MemoryCardItemDTO,
  MemoryCardResponseDTO,
  MemoryCardSection,
  PersonaCardDTO,
} from '@pilgrim/contracts';
import { api, ApiError } from '../api/client';
import { useAuth } from '../auth/auth';
import { activatePartnerAndRefresh } from '../partners/partner-actions';
import { CharacterAppearancePanel } from '../components/CharacterAppearancePanel';
import { AutonomyPolicyCard, CognitivePolicyCard, ProactiveSettingsCard } from './System';
import {
  Badge,
  Button,
  Card,
  Empty,
  ErrorText,
  Field,
  Input,
  Modal,
  PageHeader,
  Select,
  Spinner,
  Textarea,
  formatDate,
} from '../components/ui';

function splitList(text: string): string[] {
  const out = text
    .split(/[\n,，、;；]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return Array.from(new Set(out));
}

function listToText(values?: string[] | null): string {
  return (values ?? []).join('\n');
}

function styleStr(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

const SECTION_META: Record<MemoryCardSection, { label: string; hint: string }> = {
  about_user: { label: '关于你', hint: '偏好、事实、习惯与重要信息' },
  about_us: { label: '关于我们', hint: '关系、共同经历与称呼' },
  commitments: { label: '约定与承诺', hint: '双方约定、边界、长期任务' },
  recent: { label: '最近的事', hint: '近期的经历与心情' },
  other: { label: '其他', hint: '未归类的记忆' },
};
const SECTION_ORDER: MemoryCardSection[] = [
  'about_user',
  'about_us',
  'commitments',
  'recent',
  'other',
];

const CLARITY_META: Record<string, { label: string; tone: 'green' | 'blue' | 'amber' | 'gray' | 'red' | 'violet' }> = {
  vivid: { label: '清晰', tone: 'green' },
  clear: { label: '记得', tone: 'blue' },
  fuzzy: { label: '模糊', tone: 'amber' },
  trace: { label: '依稀', tone: 'violet' },
  forgotten: { label: '已遗忘', tone: 'gray' },
};

const activateAndRefresh = activatePartnerAndRefresh;

function CreateAgentForm({
  onCreated,
  compact = false,
}: {
  onCreated: (agent: AgentDetailDTO) => void | Promise<void>;
  compact?: boolean;
}) {
  const qc = useQueryClient();
  const { refresh } = useAuth();
  const [name, setName] = useState('');
  const [avatarUrl, setAvatarUrl] = useState('');
  const [tagline, setTagline] = useState('');
  const [background, setBackground] = useState('');
  const [coreValues, setCoreValues] = useState('');
  const [personalityTraits, setPersonalityTraits] = useState('');
  const [selfConcept, setSelfConcept] = useState('');
  const [boundaries, setBoundaries] = useState('');
  const [tone, setTone] = useState('');
  const [pace, setPace] = useState('');
  const [humor, setHumor] = useState('');
  const [initiative, setInitiative] = useState('');
  const [sentenceLength, setSentenceLength] = useState('');
  const [notes, setNotes] = useState('');
  const [sceneWeb, setSceneWeb] = useState('');
  const [initialMemories, setInitialMemories] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState(1);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const speakingStyle: Record<string, string> = {};
      if (tone.trim()) speakingStyle.tone = tone.trim();
      if (pace.trim()) speakingStyle.pace = pace.trim();
      if (humor.trim()) speakingStyle.humor = humor.trim();
      if (initiative.trim()) speakingStyle.initiative = initiative.trim();
      if (sentenceLength.trim()) speakingStyle.sentenceLength = sentenceLength.trim();
      if (notes.trim()) speakingStyle.notes = notes.trim();
      const body = {
        name: name.trim(),
        avatarUrl: avatarUrl.trim() || null,
        tagline: tagline.trim(),
        background: background.trim(),
        coreValues: splitList(coreValues),
        personalityTraits: splitList(personalityTraits),
        selfConcept: splitList(selfConcept),
        speakingStyle,
        boundaries: splitList(boundaries),
        sceneTones: sceneWeb.trim() ? { web: sceneWeb.trim() } : {},
        initialMemories: initialMemories
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 10)
          .map((content) => ({ section: 'about_user' as const, content, pinned: true })),
      };
      const created = await api.post<AgentDetailDTO>('/agents', body);
      await activateAndRefresh(created.id, qc, refresh);
      await onCreated(created);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="stack">
      <ErrorText error={error} />
      <ol className="steps" aria-label="创建伙伴步骤">
        {['基本信息', '人格与语气', '边界与初始记忆'].map((label, index) => {
          const n = index + 1;
          return (
            <li key={label} className="step-item">
              <span
                className={`step-dot ${step === n ? 'current' : step > n ? 'done' : ''}`}
              >
                {n}
              </span>
              <span className={step === n ? 'strong' : 'truncate'}>{label}</span>
              {index < 2 && <span aria-hidden className="step-sep">/</span>}
            </li>
          );
        })}
      </ol>

      {step === 1 && (
        <div className="form-grid">
          <Field label="伙伴名称 *" hint="1–40 个字符，同一租户下活跃伙伴不可重名" required>
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：小伴" required />
          </Field>
          <Field label="头像 URL（可选）">
            <Input
              value={avatarUrl}
              onChange={(e) => setAvatarUrl(e.target.value)}
              placeholder="https://… 或留空使用默认图标"
            />
          </Field>
          <Field label="一句话签名（可选）">
            <Input value={tagline} onChange={(e) => setTagline(e.target.value)} placeholder="例如：慢热但很认真听你说话" />
          </Field>
          <Field label="角色背景">
            <Textarea
              value={background}
              onChange={(e) => setBackground(e.target.value)}
              placeholder="TA 的成长经历、身份设定或世界观背景"
            />
          </Field>
        </div>
      )}

      {step === 2 && (
        <>
          <div className="form-grid">
            <Field label="核心价值观（每行/逗号分隔）">
              <Textarea value={coreValues} onChange={(e) => setCoreValues(e.target.value)} placeholder="真诚&#10;尊重边界" />
            </Field>
            <Field label="性格特征（每行/逗号分隔）">
              <Textarea
                value={personalityTraits}
                onChange={(e) => setPersonalityTraits(e.target.value)}
                placeholder="温和&#10;好奇&#10;有一点幽默"
              />
            </Field>
            <Field label="自我概念（每行/逗号分隔）">
              <Textarea
                value={selfConcept}
                onChange={(e) => setSelfConcept(e.target.value)}
                placeholder="我是谁、我如何看待自己"
              />
            </Field>
          </div>
          <div className="form-grid">
            <Field label="语气（tone）">
              <Input value={tone} onChange={(e) => setTone(e.target.value)} placeholder="温柔、克制" />
            </Field>
            <Field label="语速/节奏（pace）">
              <Input value={pace} onChange={(e) => setPace(e.target.value)} placeholder="舒缓，不催促" />
            </Field>
            <Field label="幽默感（humor）">
              <Input value={humor} onChange={(e) => setHumor(e.target.value)} placeholder="偶尔冷幽默" />
            </Field>
            <Field label="主动性（initiative）">
              <Input value={initiative} onChange={(e) => setInitiative(e.target.value)} placeholder="会主动关心但不打扰" />
            </Field>
            <Field label="句子长度（sentenceLength）">
              <Input value={sentenceLength} onChange={(e) => setSentenceLength(e.target.value)} placeholder="短句为主" />
            </Field>
            <Field label="其他说话习惯（notes）">
              <Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="少用感叹号" />
            </Field>
          </div>
        </>
      )}

      {step === 3 && (
        <>
          <div className="form-grid">
            <Field label="边界与雷区（每行一条）" hint="写入人设卡与上下文，模型不会越过这些边界">
              <Textarea
                value={boundaries}
                onChange={(e) => setBoundaries(e.target.value)}
                placeholder="不替我做重大决定&#10;不主动打探隐私"
              />
            </Field>
            <Field label="Web 场景语气（可选）">
              <Textarea value={sceneWeb} onChange={(e) => setSceneWeb(e.target.value)} placeholder="网页聊天时轻松自然" />
            </Field>
          </div>
          <Field label="初始记忆（可选，每行一条）" hint="最多 10 条，写入「关于你」分区并置顶">
            <Textarea
              value={initialMemories}
              onChange={(e) => setInitialMemories(e.target.value)}
              placeholder="我的名字是…&#10;我喜欢安静的环境"
            />
          </Field>
        </>
      )}

      <div className="inline-actions">
        {step > 1 && (
          <Button type="button" variant="secondary" onClick={() => setStep((s) => Math.max(1, s - 1))}>
            上一步
          </Button>
        )}
        {step < 3 ? (
          <Button type="button" onClick={() => setStep((s) => Math.min(3, s + 1))} disabled={step === 1 && !name.trim()}>
            下一步
          </Button>
        ) : (
          <Button type="submit" loading={busy}>
            创建伙伴
          </Button>
        )}
        <span className="muted-xs">第 {step} / 3 步；填写内容在切换步骤时保留。</span>
      </div>
    </form>
  );
}

function PersonaTab({
  detail,
  onChanged,
  readOnly = false,
}: {
  detail: AgentDetailDTO;
  onChanged: () => Promise<void>;
  readOnly?: boolean;
}) {
  const persona = detail.persona;
  const [advanced, setAdvanced] = useState(false);
  const [name, setName] = useState(persona.name);
  const [avatarUrl, setAvatarUrl] = useState(persona.avatarUrl ?? '');
  const [tagline, setTagline] = useState(persona.tagline);
  const [background, setBackground] = useState(persona.background);
  const [coreValues, setCoreValues] = useState(listToText(persona.coreValues));
  const [traits, setTraits] = useState(listToText(persona.personalityTraits));
  const [selfConcept, setSelfConcept] = useState(listToText(persona.selfConcept));
  const [boundaries, setBoundaries] = useState(listToText(persona.boundaries));
  const [speakingStyle, setSpeakingStyle] = useState<Record<string, unknown>>(persona.speakingStyle ?? {});
  const [sceneText, setSceneText] = useState(
    Object.entries(persona.sceneTones ?? {})
      .map(([k, v]) => `${k}: ${v}`)
      .join('\n'),
  );
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [versionError, setVersionError] = useState<unknown>(null);
  const [expandedVersion, setExpandedVersion] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const qc = useQueryClient();

  // F-13：保存成功提示自动消失，不长期残留。
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    setName(persona.name);
    setAvatarUrl(persona.avatarUrl ?? '');
    setTagline(persona.tagline);
    setBackground(persona.background);
    setCoreValues(listToText(persona.coreValues));
    setTraits(listToText(persona.personalityTraits));
    setSelfConcept(listToText(persona.selfConcept));
    setBoundaries(listToText(persona.boundaries));
    setSpeakingStyle(persona.speakingStyle ?? {});
    setSceneText(
      Object.entries(persona.sceneTones ?? {})
        .map(([k, v]) => `${k}: ${v}`)
        .join('\n'),
    );
  }, [persona.version, detail.id]);

  const versions = useQuery({
    queryKey: ['persona-versions', detail.id],
    queryFn: () => api.get<{ items: PersonaCardDTO[] }>(`/agents/${detail.id}/persona-card/versions`),
  });

  const refreshAll = async () => {
    await qc.invalidateQueries({ queryKey: ['agent-detail', detail.id] });
    await qc.invalidateQueries({ queryKey: ['persona-versions', detail.id] });
    await qc.invalidateQueries({ queryKey: ['agents'] });
  };

  const save = async () => {
    if (readOnly) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const parsedScenes: Record<string, string> = {};
      for (const line of sceneText.split('\n')) {
        const idx = line.indexOf(':');
        const idxCn = line.indexOf('：');
        const cut = idx >= 0 ? idx : idxCn;
        if (cut <= 0) continue;
        const k = line.slice(0, cut).trim();
        const v = line.slice(cut + 1).trim();
        if (k && v) parsedScenes[k] = v;
      }
      await api.put(`/agents/${detail.id}/persona-card`, {
        expectedVersion: persona.version,
        name: name.trim(),
        avatarUrl: avatarUrl.trim() || null,
        tagline: tagline.trim(),
        background: background.trim(),
        coreValues: splitList(coreValues),
        personalityTraits: splitList(traits),
        selfConcept: splitList(selfConcept),
        speakingStyle,
        boundaries: splitList(boundaries),
        sceneTones: parsedScenes,
      });
      setNotice('人设卡已保存为新版本');
      await refreshAll();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const rollback = async (toVersion: number) => {
    if (readOnly) return;
    if (!window.confirm(`确认回滚到 v${toVersion}？将生成一个新版本并保留历史。`)) return;
    setError(null);
    setNotice(null);
    try {
      await api.post(`/agents/${detail.id}/persona-card/rollback`, {
        toVersion,
        expectedVersion: persona.version,
      });
      setNotice(`已回滚到 v${toVersion} 的内容（生成新版本）`);
      await refreshAll();
    } catch (err) {
      setError(err);
    }
  };

  const archiveVersion = async (version: number, archived: boolean) => {
    if (readOnly) return;
    setVersionError(null);
    setNotice(null);
    try {
      await api.patch(`/agents/${detail.id}/persona-card/versions/${version}/archive`, {
        archived,
        expectedVersion: persona.version,
      });
      setNotice(archived ? `已归档 v${version}；历史仍可追溯，不会影响当前人格、记忆与成长记录` : `已恢复 v${version}`);
      await refreshAll();
    } catch (err) {
      setVersionError(err);
    }
  };

  const deleteVersion = async (version: number) => {
    if (readOnly) return;
    const ok = window.confirm(
      `确认删除人设卡历史版本 v${version}？\n\n影响范围：仅移除该历史版本快照；当前使用版本、记忆、关系、兴趣、目标、成长记录与历史对话不会改变。\n是否可恢复：否（版本列表中将不再显示）。\n若该版本仍被历史上下文、成长记录或反思引用，服务端会拒绝删除，届时请改为归档。`,
    );
    if (!ok) return;
    setVersionError(null);
    setNotice(null);
    try {
      await api.del(`/agents/${detail.id}/persona-card/versions/${version}?expectedVersion=${persona.version}`);
      setNotice(`已删除历史版本 v${version}`);
      await refreshAll();
    } catch (err) {
      setVersionError(err);
    }
  };

  const tone = styleStr(speakingStyle.tone);
  const pace = styleStr(speakingStyle.pace);
  const humor = styleStr(speakingStyle.humor);
  const initiative = styleStr(speakingStyle.initiative);
  const sentenceLength = styleStr(speakingStyle.sentenceLength);
  const notes = styleStr(speakingStyle.notes);
  const setStyle = (key: string, value: string) =>
    setSpeakingStyle((s) => ({ ...s, [key]: value }));

  return (
    <div className="stack">
      <ErrorText error={error} />
      {notice && (
        <div className="notice green">
          {notice}
        </div>
      )}
      <div className="badge-row muted-xs">
        <Badge tone="blue">人设卡 v{persona.version}</Badge>
        <span>更新于 {formatDate(persona.updatedAt)}</span>
        <span>· 修改将生成新版本，不覆盖历史</span>
      </div>

      {readOnly && (
        <div className="notice amber">
          人设卡为只读状态：请先到「归档与删除」恢复该伙伴后再编辑。
        </div>
      )}
      <SettingsTabs label="人设设置" advanced={advanced} onChange={setAdvanced} />
      <div className="form-grid">
        {advanced ? <>
          <Field label="自我概念（每行/逗号分隔）">
            <Textarea value={selfConcept} onChange={(e) => setSelfConcept(e.target.value)} disabled={readOnly} />
          </Field>
          <Field label="节奏">
            <Input value={pace} onChange={(e) => setStyle('pace', e.target.value)} disabled={readOnly} />
          </Field>
          <Field label="幽默">
            <Input value={humor} onChange={(e) => setStyle('humor', e.target.value)} disabled={readOnly} />
          </Field>
          <Field label="句子长度">
            <Input value={sentenceLength} onChange={(e) => setStyle('sentenceLength', e.target.value)} disabled={readOnly} />
          </Field>
          <Field label="其他说话习惯">
            <Input value={notes} onChange={(e) => setStyle('notes', e.target.value)} disabled={readOnly} />
          </Field>
          <Field label="场景语气（每行 场景: 语气）">
            <Textarea
              value={sceneText}
              onChange={(e) => setSceneText(e.target.value)}
              placeholder="web: 轻松自然"
              disabled={readOnly}
            />
          </Field>
        </> : <>
          <Field label="名称">
            <Input value={name} onChange={(e) => setName(e.target.value)} disabled={readOnly} />
          </Field>
          <Field label="头像 URL">
            <Input value={avatarUrl} onChange={(e) => setAvatarUrl(e.target.value)} disabled={readOnly} />
          </Field>
          <Field label="一句话签名">
            <Input value={tagline} onChange={(e) => setTagline(e.target.value)} disabled={readOnly} />
          </Field>
          <Field label="角色背景">
            <Textarea value={background} onChange={(e) => setBackground(e.target.value)} disabled={readOnly} />
          </Field>
          <Field label="核心价值观（每行/逗号分隔）">
            <Textarea value={coreValues} onChange={(e) => setCoreValues(e.target.value)} disabled={readOnly} />
          </Field>
          <Field label="性格特征（每行/逗号分隔）">
            <Textarea value={traits} onChange={(e) => setTraits(e.target.value)} disabled={readOnly} />
          </Field>
          <Field label="语气">
            <Input value={tone} onChange={(e) => setStyle('tone', e.target.value)} disabled={readOnly} />
          </Field>
          <Field label="主动性">
            <Input value={initiative} onChange={(e) => setStyle('initiative', e.target.value)} disabled={readOnly} />
          </Field>
          <Field label="边界与雷区（每行一条）">
            <Textarea value={boundaries} onChange={(e) => setBoundaries(e.target.value)} disabled={readOnly} />
          </Field>
        </>}
      </div>
      <div className="notice amber">
        <div className="strong">不可修改的核心约束（只读）</div>
        <ul className="bullet-list mt-1">
          {persona.invariants.map((inv) => (
            <li key={inv}>{inv}</li>
          ))}
        </ul>
      </div>

      <div className="inline-actions">
        <span className="muted-xs">常规和高级设置会一起保存。</span>
        <Button onClick={save} loading={busy} disabled={readOnly}>
          保存人设卡（生成 v{persona.version + 1}）
        </Button>
      </div>

      {advanced && (
        <div className="item-card" data-testid="persona-version-history">
          <div className="subtitle mb-1">版本历史</div>
          <p className="muted-xs mb-2">
            切换基础人设不会回滚记忆、兴趣、目标、关系、成长或历史对话；当前使用版本不可归档或删除。
          </p>
          <ErrorText error={versionError} />
          {versions.isLoading ? (
            <Spinner />
          ) : versions.data?.items?.length ? (
            <div className="stack-sm">
              {versions.data.items.map((v, index) => {
                const newer = versions.data.items[index - 1];
                const previous = versions.data.items[index + 1];
                const isCurrent = v.version === persona.version;
                const archived = Boolean(v.archivedAt);
                return (
                  <div
                    key={v.version}
                    data-testid={`persona-version-${v.version}`}
                    className="sub-card"
                  >
                    <div className="panel-head">
                      <div className="row-main stack-xs">
                        <div className="badge-row">
                          <span className="strong">v{v.version} · {v.name || '未命名版本'}</span>
                          {isCurrent && <Badge tone="green">当前使用</Badge>}
                          {archived && <Badge tone="amber">已归档</Badge>}
                          {!isCurrent && !archived && <Badge tone="gray">历史版本</Badge>}
                        </div>
                        <div className="muted-xs">{formatDate(v.updatedAt)}</div>
                        <div className="muted-xs">{v.changeSummary || '初始版本'}</div>
                      </div>
                      <div className="inline-actions">
                        <Button
                          variant="secondary"
                          onClick={() => setExpandedVersion((cur) => (cur === v.version ? null : v.version))}
                        >
                          {expandedVersion === v.version ? '收起详情' : '查看详情'}
                        </Button>
                        {!isCurrent && !archived && (
                          <>
                            <Button variant="secondary" onClick={() => rollback(v.version)} disabled={readOnly}>
                              切换到此版本
                            </Button>
                            <Button variant="secondary" onClick={() => archiveVersion(v.version, true)} disabled={readOnly}>
                              归档
                            </Button>
                          </>
                        )}
                        {archived && (
                          <Button variant="secondary" onClick={() => archiveVersion(v.version, false)} disabled={readOnly}>
                            恢复归档
                          </Button>
                        )}
                        {!isCurrent && (
                          <Button variant="secondary" onClick={() => deleteVersion(v.version)} disabled={readOnly}>
                            删除
                          </Button>
                        )}
                      </div>
                    </div>
                    {expandedVersion === v.version && (
                      <div className="sub-card stack-xs mt-2">
                        <div><span className="muted-xs">名称：</span>{v.name}</div>
                        <div><span className="muted-xs">一句话签名：</span>{v.tagline || '（空）'}</div>
                        <div><span className="muted-xs">角色背景：</span>{v.background || '（空）'}</div>
                        <div><span className="muted-xs">核心价值观：</span>{v.coreValues.join('、') || '（空）'}</div>
                        <div><span className="muted-xs">性格特征：</span>{v.personalityTraits.join('、') || '（空）'}</div>
                        <div><span className="muted-xs">自我概念：</span>{v.selfConcept.join('、') || '（空）'}</div>
                        <div><span className="muted-xs">边界与雷区：</span>{v.boundaries.join('、') || '（空）'}</div>
                        <div className="muted-xs">
                          差异摘要：{v.changeSummary || '初始版本'}
                          {newer ? `；之后创建了 v${newer.version}` : '；当前为最新保留版本'}
                          {previous ? `；可与此前 v${previous.version} 对照` : ''}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="empty-inline">暂无历史版本</div>
          )}
        </div>
      )}
    </div>
  );
}

function MemoryItemCard({
  agentId,
  item,
  onChanged,
  readOnly = false,
}: {
  agentId: string;
  item: MemoryCardItemDTO;
  onChanged: () => Promise<void>;
  readOnly?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [content, setContent] = useState(item.content);
  const [error, setError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  const clarity = CLARITY_META[item.clarity] ?? { label: item.clarity, tone: 'gray' as const };

  useEffect(() => setContent(item.content), [item.content]);

  /** F-13：返回是否成功，失败时调用方保持编辑态并显示错误。 */
  const patch = async (body: Record<string, unknown>): Promise<boolean> => {
    if (readOnly) return false;
    setError(null);
    try {
      await api.patch(`/agents/${agentId}/memory-card/${item.id}`, body);
      await onChanged();
      return true;
    } catch (err) {
      setError(err);
      return false;
    }
  };

  const remove = async () => {
    if (readOnly) return;
    if (!window.confirm('确认删除这条记忆？删除将进入异步清除流程。')) return;
    setError(null);
    try {
      await api.del(`/agents/${agentId}/memory-card/${item.id}`);
      await onChanged();
    } catch (err) {
      setError(err);
    }
  };

  return (
    <div className="sub-card stack-sm">
      <ErrorText error={error} />
      {editing ? (
        <div className="stack-sm">
          <Textarea value={content} onChange={(e) => setContent(e.target.value)} />
          <div className="inline-actions">
            <Button
              loading={saving}
              disabled={readOnly}
              onClick={async () => {
                if (!content.trim()) return;
                setSaving(true);
                const ok = await patch({ content: content.trim(), expectedVersion: item.version });
                setSaving(false);
                if (ok) setEditing(false);
              }}
            >
              保存修订
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                setContent(item.content);
                setEditing(false);
              }}
            >
              取消
            </Button>
          </div>
        </div>
      ) : (
        <div className="prewrap">{item.content}</div>
      )}
      <div className="badge-row muted-xs">
        <Badge tone={item.source === 'manual' ? 'green' : 'gray'}>
          {item.source === 'manual' ? '手动' : item.provenanceLabel}
        </Badge>
        {item.pinned && <Badge tone="amber">置顶</Badge>}
        <Badge tone={clarity.tone}>{clarity.label}</Badge>
        {item.status !== 'active' && <Badge tone="violet">{item.status}</Badge>}
        {item.conflicts.length > 0 && <Badge tone="red">冲突待确认</Badge>}
        <span className="muted-xs">
          置信 {item.confidence.toFixed(2)} · 召回 {item.recallCount} 次
          {item.lastSeenAt ? ` · 最近 ${formatDate(item.lastSeenAt)}` : ''}
        </span>
      </div>
      {!editing && (
        <div className="inline-actions">
          <Button variant="secondary" disabled={readOnly} onClick={() => patch({ pinned: !item.pinned, expectedVersion: item.version })}>
            {item.pinned ? '取消置顶' : '置顶'}
          </Button>
          <Button variant="secondary" disabled={readOnly} onClick={() => setEditing(true)}>
            编辑
          </Button>
          {item.clarity !== 'vivid' && (
            <Button variant="secondary" disabled={readOnly} onClick={() => patch({ reset: true, expectedVersion: item.version })}>
              重置清晰度
            </Button>
          )}
          <Button variant="danger" disabled={readOnly} onClick={remove}>
            删除
          </Button>
        </div>
      )}
    </div>
  );
}

function MemoryCardTab({
  detail,
  onChanged,
  readOnly = false,
}: {
  detail: AgentDetailDTO;
  onChanged: () => Promise<void>;
  readOnly?: boolean;
}) {
  const qc = useQueryClient();
  const [section, setSection] = useState<MemoryCardSection>('about_user');
  const [content, setContent] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const card = useQuery({
    queryKey: ['memory-card', detail.id],
    queryFn: () =>
      api.get<MemoryCardResponseDTO>(
        `/agents/${detail.id}/memory-card?includeForgotten=true&includePending=true`,
      ),
  });

  const refreshAll = async () => {
    await qc.invalidateQueries({ queryKey: ['memory-card', detail.id] });
    await onChanged();
  };

  const add = async () => {
    if (readOnly || !content.trim()) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await api.post(`/agents/${detail.id}/memory-card`, {
        section,
        content: content.trim(),
        pinned: true,
        idempotencyKey: `web-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      });
      setContent('');
      setNotice('已加入记忆卡');
      await refreshAll();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const data = card.data;
  const groups = data?.groups;

  return (
    <div className="stack">
      <ErrorText error={error} />
      {notice && (
        <div className="notice green">
          {notice}
        </div>
      )}

      {readOnly ? (
        <div className="notice amber">
          记忆卡为只读状态：请先到「归档与删除」恢复该伙伴后再新增、编辑或删除记忆。
        </div>
      ) : (
        <div className="sub-card add-memory-row">
          <Field label="分区">
            <Select value={section} onChange={(e) => setSection(e.target.value as MemoryCardSection)}>
              {SECTION_ORDER.map((s) => (
                <option key={s} value={s}>
                  {SECTION_META[s].label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={`新增记忆（${SECTION_META[section].hint}）`}>
            <Input
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder="例如：我喜欢在深夜写代码"
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void add();
                }
              }}
            />
          </Field>
          <div className="inline-actions items-end">
            <Button onClick={add} loading={busy} disabled={!content.trim() || readOnly}>
              添加
            </Button>
          </div>
        </div>
      )}

      {card.isLoading ? (
        <Spinner text="加载记忆卡…" />
      ) : card.isError ? (
        <ErrorText error={card.error} />
      ) : !groups ? (
        <Empty text="暂无记忆" />
      ) : (
        <>
          <div className="badge-row muted-xs">
            <span>有效记忆 {data?.counts.total ?? 0}</span>
            <span>置顶 {data?.counts.pinned ?? 0}</span>
            <span>待确认候选 {data?.counts.pending ?? 0}</span>
            <span>已遗忘 {data?.counts.forgotten ?? 0}</span>
            <span>约 {data?.totalTokenEstimate ?? 0} tokens</span>
            <span>
              最近衰减维护：{data?.lastDecayAt ? formatDate(data.lastDecayAt) : '尚未运行'}
            </span>
          </div>
          {SECTION_ORDER.map((sec) => {
            const items = groups[sec] ?? [];
            return (
              <div key={sec} className="space-y-2">
                <div className="badge-row">
                  <span className="subtitle">{SECTION_META[sec].label}</span>
                  <Badge>{items.length}</Badge>
                  <span className="muted-xs">{SECTION_META[sec].hint}</span>
                </div>
                {items.length === 0 ? (
                  <div className="dashed-empty">
                    这个分区还没有记忆
                  </div>
                ) : (
                  items.map((item) => (
                    <MemoryItemCard
                      key={item.id}
                      agentId={detail.id}
                      item={item}
                      onChanged={refreshAll}
                      readOnly={readOnly}
                    />
                  ))
                )}
              </div>
            );
          })}
        </>
      )}
    </div>
  );
}

function DangerTab({ detail }: { detail: AgentDetailDTO }) {
  const qc = useQueryClient();
  const { refresh } = useAuth();
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmName, setConfirmName] = useState('');
  const [busy, setBusy] = useState(false);

  const archive = async () => {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await api.post(`/agents/${detail.id}/archive`, {});
      await refresh();
      await qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'me' });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const restore = async () => {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await api.post(`/agents/${detail.id}/restore`, {});
      await qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'me' });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setError(null);
    setNotice(null);
    if (confirmName !== detail.name) {
      setError(new Error('请输入完整伙伴名称以确认删除'));
      return;
    }
    setBusy(true);
    try {
      const job = await api.del<{ id?: string }>(`/agents/${detail.id}`, { confirmName });
      setNotice(`已提交删除任务（ID: ${job?.id ?? '未知'}），关联消息、记忆、人设卡与关系数据将异步清除。`);
      setConfirmName('');
      await refresh();
      await qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'me' });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack">
      <ErrorText error={error} />
      {notice && (
        <div className="notice green">
          {notice}
        </div>
      )}
      <div className="summary-grid muted-sm">
        <div>记忆记录：{detail.counts.memories}</div>
        <div>会话数：{detail.counts.conversations}</div>
        <div>目标数：{detail.counts.goals}</div>
        <div>兴趣数：{detail.counts.interests}</div>
        <div>外部渠道绑定：{detail.channelBindingCount}</div>
        <div>关系状态：{detail.relationshipStatus ?? '尚未建立'}</div>
      </div>

      <div className="item-card">
        <div className="subtitle">归档 / 恢复</div>
        <p className="muted-xs">
          归档后该伙伴不再出现在聊天切换列表，数据保留；已绑定外部渠道的伙伴需先解除绑定。
        </p>
        <div className="mt-2">
          {detail.isArchived ? (
            <Button onClick={restore} loading={busy}>
              恢复伙伴
            </Button>
          ) : (
            <Button variant="secondary" onClick={archive} loading={busy}>
              归档伙伴
            </Button>
          )}
        </div>
      </div>

      <div className="notice red">
        <div className="subtitle">永久删除伙伴</div>
        <p className="muted-xs">
          将清除该伙伴的人设卡、记忆与向量、对话消息、目标、关系与上下文包，并生成删除回执。此操作不可恢复。
          {detail.channelBindingCount > 0 && ' 当前已绑定外部渠道，需先迁移绑定后再删除。'}
        </p>
        <div className="inline-actions items-end mt-2">
          <Field label={`输入伙伴名称「${detail.name}」确认`}>
            <Input value={confirmName} onChange={(e) => setConfirmName(e.target.value)} placeholder={detail.name} />
          </Field>
          <Button variant="danger" onClick={remove} loading={busy} disabled={!confirmName.trim()}>
            删除伙伴
          </Button>
        </div>
      </div>
    </div>
  );
}

function BehaviorSettings() {
  const [advanced, setAdvanced] = useState(false);
  return (
    <div className="stack">
      <SettingsTabs label="伙伴行为设置" advanced={advanced} onChange={setAdvanced} />
      <div className="settings-pane stack" hidden={advanced}>
        <AutonomyPolicyCard />
        <ProactiveSettingsCard />
      </div>
      <div className="settings-pane" hidden={!advanced}>
        <CognitivePolicyCard />
      </div>
    </div>
  );
}

export default function Partners() {
  const { me, refresh } = useAuth();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const onboarding = params.get('onboarding') === '1';
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [tab, setTab] = useState<'persona' | 'memory' | 'appearance' | 'behavior' | 'settings'>('persona');
  const [createOpen, setCreateOpen] = useState(false);
  const [switchError, setSwitchError] = useState<unknown>(null);
  const [chatBusy, setChatBusy] = useState(false);

  const agents = useQuery({
    queryKey: ['agents'],
    queryFn: () => api.get<{ items: AgentSummaryDTO[]; activeAgentId: string | null }>('/agents?includeArchived=true'),
  });

  const items = agents.data?.items ?? [];

  useEffect(() => {
    if (selectedId && items.some((a) => a.id === selectedId)) return;
    const fallback =
      me?.agent?.id ??
      agents.data?.activeAgentId ??
      items.find((a) => a.isActive)?.id ??
      items.find((a) => !a.isArchived)?.id ??
      items[0]?.id ??
      null;
    if (fallback !== selectedId) setSelectedId(fallback);
  }, [items, me?.agent?.id, agents.data?.activeAgentId, selectedId]);

  const detail = useQuery({
    queryKey: ['agent-detail', selectedId],
    enabled: !!selectedId,
    queryFn: () => api.get<AgentDetailDTO>(`/agents/${selectedId}`),
  });

  const switchTo = async (id: string) => {
    setSwitchError(null);
    try {
      await activateAndRefresh(id, qc, refresh);
      setSelectedId(id);
      if (onboarding) navigate('/chat', { replace: true });
    } catch (err) {
      setSwitchError(err);
    }
  };

  const refreshDetail = async () => {
    if (!selectedId) return;
    await qc.invalidateQueries({ queryKey: ['agent-detail', selectedId] });
    await qc.invalidateQueries({ queryKey: ['agents'] });
    await refresh();
  };

  // F-03：所选伙伴不是当前伙伴时，先激活并刷新 /auth/me 与缓存，成功后才进入聊天；失败留在本页显示错误。
  const goChat = async () => {
    if (!detailData || chatBusy) return;
    if (detailData.isArchived) {
      setSwitchError(new Error('该伙伴已归档，请先恢复后再聊天'));
      return;
    }
    setSwitchError(null);
    if (detailData.isActive) {
      navigate('/chat');
      return;
    }
    setChatBusy(true);
    try {
      await activateAndRefresh(detailData.id, qc, refresh);
      setSelectedId(detailData.id);
      navigate('/chat');
    } catch (err) {
      setSwitchError(err);
    } finally {
      setChatBusy(false);
    }
  };

  const onboardingMode = items.length === 0;

  if (agents.isLoading) {
    return <Spinner text="加载伙伴列表…" />;
  }

  if (onboardingMode) {
    return (
      <div className="mx-auto max-w-3xl">
        <PageHeader
          title="创建你的第一位伙伴"
          description="为 TA 设定名字、人设卡与几条初始记忆。创建后会自动进入你们专属的单对话。"
        />
        <Card>
          <CreateAgentForm
            onCreated={async () => {
              await qc.invalidateQueries({ queryKey: ['agents'] });
              navigate('/chat', { replace: true });
            }}
          />
        </Card>
      </div>
    );
  }

  const detailData = detail.data;

  return (
    <div className="stack">
      <PageHeader
        title="伙伴与人设卡"
        description="管理多个伙伴、版本化人设卡与记忆卡。切换当前伙伴后，聊天、认知与治理数据均按伙伴隔离。"
      />
      <ErrorText error={switchError} />

      <div className="partners-layout">
        <div className="stack-sm">
          <Card className="stack-xs panel-tight">
            <div className="panel-head">
              <div className="subtitle">我的伙伴</div>
              <Button variant="secondary" onClick={() => setCreateOpen(true)}>
                + 新建
              </Button>
            </div>
            {items.map((a) => (
              <div
                key={a.id}
                onClick={() => setSelectedId(a.id)}
                className={`partner-card ${a.id === selectedId ? 'active' : ''}`}
              >
                <div className="partner-row">
                  {a.avatarUrl ? (
                    <img src={a.avatarUrl} alt={a.name} className="avatar-sm" />
                  ) : (
                    <div className="avatar-sm fallback">
                      {a.name.slice(0, 1)}
                    </div>
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="badge-row">
                      <span className="truncate subtitle">{a.name}</span>
                      {a.isActive && <Badge tone="green">当前</Badge>}
                      {a.isArchived && <Badge>已归档</Badge>}
                    </div>
                    <div className="truncate muted-xs">{a.tagline || '还没有签名'}</div>
                    <div className="muted-xs mt-1">
                      v{a.personaVersion} · 记忆 {a.memoryCount}
                    </div>
                  </div>
                </div>
                {!a.isActive && !a.isArchived && (
                  <div className="inline-actions justify-end mt-2">
                    <Button
                      variant="secondary"
                      onClick={(e) => {
                        e.stopPropagation();
                        void switchTo(a.id);
                      }}
                    >
                      切换为当前伙伴
                    </Button>
                  </div>
                )}
              </div>
            ))}
          </Card>
          {onboarding && (
            <div className="notice amber">
              初始化完成！创建并选择伙伴后即可开始聊天。
            </div>
          )}
        </div>

        <div className="row-main stack-sm">
          {!selectedId ? (
            <Card>
              <Empty text="请选择或创建一个伙伴" />
            </Card>
          ) : detail.isLoading ? (
            <Card>
              <Spinner text="加载伙伴详情…" />
            </Card>
          ) : detail.isError || !detailData ? (
            <Card>
              <ErrorText error={detail.error} />
            </Card>
          ) : (
            <Card className="stack">
              <div className="panel-head">
                <div className="partner-row">
                  {detailData.avatarUrl ? (
                    <img
                      src={detailData.avatarUrl}
                      alt={detailData.name}
                      className="avatar-lg"
                    />
                  ) : (
                    <div className="avatar-lg fallback">
                      {detailData.name.slice(0, 1)}
                    </div>
                  )}
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="detail-title">{detailData.name}</h2>
                      {detailData.isActive ? <Badge tone="green">当前伙伴</Badge> : <Badge>未切换</Badge>}
                      {detailData.isArchived && <Badge>已归档</Badge>}
                    </div>
                    <div className="muted-xs">{detailData.tagline || '还没有签名'}</div>
                  </div>
                </div>
                <Button

                  onClick={goChat}
                  loading={chatBusy}
                  disabled={detailData.isArchived || chatBusy}
                  title={detailData.isArchived ? '已归档的伙伴需恢复后才能聊天' : undefined}
                >
                  {detailData.isArchived ? '已归档' : chatBusy ? '正在切换…' : detailData.isActive ? '去和 TA 聊天' : '切换并去聊天'}
                </Button>
              </div>

              <div className="detail-tabs" aria-label="伙伴详情分组">
                {(
                  [
                    ['persona', '人设卡'],
                    ['memory', `记忆卡（${detailData.counts.memories}）`],
                    ['appearance', '形象与声音'],
                    ['behavior', '行为与主动消息'],
                    ['settings', '归档与删除'],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setTab(key)}
                    className={`detail-tab ${tab === key ? 'active' : ''}`}
                    aria-pressed={tab === key}
                  >
                    {label}{key === 'appearance' && <span aria-hidden="true"> · Live2D</span>}
                  </button>
                ))}
              </div>

              {detailData.isArchived && tab !== 'settings' && (
                <div className="notice amber">
                  该伙伴已归档，只读查看；请到「归档与删除」恢复后再编辑。
                </div>
              )}

              {tab === 'persona' && (
                <PersonaTab key={detailData.id} detail={detailData} onChanged={refreshDetail} readOnly={detailData.isArchived} />
              )}
              {tab === 'memory' && (
                <MemoryCardTab detail={detailData} onChanged={refreshDetail} readOnly={detailData.isArchived} />
              )}
              {tab === 'appearance' && (
                <CharacterAppearancePanel key={detailData.id} agentId={detailData.id} avatarUrl={detailData.avatarUrl} name={detailData.name} />
              )}
              {tab === 'behavior' && <BehaviorSettings />}
              {tab === 'settings' && <DangerTab detail={detailData} />}
            </Card>
          )}
        </div>
      </div>

      <Modal open={createOpen} title="创建新伙伴" onClose={() => setCreateOpen(false)}>
        <div className="modal-scroll">
          <CreateAgentForm
            compact
            onCreated={async (created) => {
              setCreateOpen(false);
              setSelectedId(created.id);
              setTab('persona');
              await qc.invalidateQueries({ queryKey: ['agents'] });
            }}
          />
        </div>
      </Modal>
    </div>
  );
}

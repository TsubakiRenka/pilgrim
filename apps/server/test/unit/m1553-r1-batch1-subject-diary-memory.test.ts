import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  inferSemanticKind,
  assessMemoryDraft,
  classifyMemoryOverlap,
  detectSubjectRole,
  encodeAttributionTags,
  extractAttributionFromProcessing,
  decorateMemoryRecord,
  previewMemoryReclassification,
  type SemanticKind,
} from '../../src/domain/memory-quality-service.js';

const mockQuery = vi.fn();
const mockCompleteChat = vi.fn();
const mockPreflight = vi.fn().mockResolvedValue(undefined);

vi.mock('../../src/db/pool.js', () => ({
  query: (...args: unknown[]) => mockQuery(...args),
  withTransaction: async (fn: (client: unknown) => Promise<unknown>) => fn({ query: mockQuery }),
  getPool: () => ({ query: mockQuery }),
}));

vi.mock('../../src/capabilities/gateway.js', () => ({
  completeChat: (...args: unknown[]) => mockCompleteChat(...args),
  preflightCapability: (...args: unknown[]) => mockPreflight(...args),
}));

import { generateGrowthDayDiary } from '../../src/domain/growth-day-service.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const AGENT = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';
const CONV = '44444444-4444-4444-8444-444444444444';

function setupDiaryDbMock(messages: Array<{ id: string; role: string; content: string; created_at: string; conversation_id?: string; meta?: Record<string, unknown> }>) {
  mockQuery.mockImplementation(async (sql: string) => {
    const s = String(sql);
    if (s.includes('to_regclass')) return { rows: [{ t: 'ok', exists: true, ok: true, reg: 'ok' }] };
    if (s.includes('FROM growth_day_journal_settings')) return { rows: [{ paused: false }] };
    if (s.includes('FROM messages m') && s.includes('JOIN conversations c')) {
      return {
        rows: messages.map((m) => ({
          id: m.id,
          role: m.role,
          content: m.content,
          created_at: m.created_at,
          conversation_id: m.conversation_id ?? CONV,
          meta: m.meta ?? {},
        })),
      };
    }
    if (s.includes('FROM identity_profiles')) {
      return {
        rows: [{
          display_name: '彼方',
          core_values: ['真诚'],
          personality_traits: ['温和'],
          speaking_style: { tone: '自然' },
          boundaries: ['不虚构未发生的事'],
        }],
      };
    }
    if (s.includes('FROM relationship_states')) return { rows: [{ status: 'active', boundaries: [] }] };
    if (s.includes('FROM growth_day_journals')) return { rows: [] };
    if (s.includes('INSERT INTO growth_day_journals')) return { rows: [{ id: 'journal-1', version: 1 }] };
    return { rows: [] };
  });
}

describe('M15.5.3-R1 Batch 1 · B-06/B-07/B-10~B-13 记忆主体、归类与转述隔离', () => {
  it('B-06 & B-13：初始记忆/关于你分区按内容分类——“我是摄影师”归客观事实，“我喜欢摄影”归用户偏好，未知允许 unknown', () => {
    const occupation = inferSemanticKind({
      content: '我是摄影师',
      memoryType: 'preference',
      provenanceType: 'user_assertion',
    });
    const preference = inferSemanticKind({
      content: '我喜欢摄影',
      memoryType: 'preference',
      provenanceType: 'user_assertion',
    });
    const ambiguous = inferSemanticKind({
      content: '周三的安排再看看',
      memoryType: 'semantic',
      provenanceType: 'user_assertion',
    });
    expect(occupation).toBe('objective_fact');
    expect(preference).toBe('user_preference');
    expect(ambiguous).toBe('unknown');
  });

  it('B-07 & B-10 & B-11：区分主人/伙伴/第三方，第三方转述（“朋友说他去滑雪了”）归入听闻/转述且不可晋升为正式事实', () => {
    const hearsayKind = inferSemanticKind({
      content: '朋友说他今天去滑雪了',
      memoryType: 'episodic',
      provenanceType: 'conversation_extract',
    });
    expect(hearsayKind).toBe('third_party_report' as SemanticKind);
    const assessment = assessMemoryDraft({
      content: '朋友说他今天去滑雪了',
      memoryType: 'episodic',
      provenanceType: 'conversation_extract',
      sourceText: '朋友说他今天去滑雪了',
    });
    expect(assessment.formal).toBe(false);
    expect((assessment as unknown as { subjectRole?: string }).subjectRole).toBe('third_party');
    expect((assessment as unknown as { speakerRole?: string }).speakerRole).toBeDefined();
    expect((assessment as unknown as { actorRole?: string }).actorRole).toBe('third_party');
  });

  it('B-12：区分个人经历、共同经历与听闻经历；日记类型不再盲目归为 shared_experience，共同经历需双方参与依据', () => {
    const soloDiaryKind = inferSemanticKind({
      content: '小林今天自己去滑雪了',
      memoryType: 'diary',
      provenanceType: 'conversation_extract',
    });
    expect(soloDiaryKind).not.toBe('shared_experience');

    const unverifiedShared = assessMemoryDraft({
      content: '我们一起去滑雪了',
      memoryType: 'episodic',
      provenanceType: 'conversation_extract',
      sourceText: '我今天去滑雪了，累了一天',
    });
    expect(unverifiedShared.formal).toBe(false);
  });

  it('B-10：不同主体相似表述（“我喜欢摄影” vs “朋友喜欢摄影”）不可合并', () => {
    const overlap = classifyMemoryOverlap('我喜欢摄影', '朋友喜欢摄影');
    expect(overlap.overlap).toBe('distinct');
  });

  it('复核项 4（第一人称消歧）：必须先依据消息 role 确定 speaker，不能仅凭“我”判定主人或伙伴', () => {
    expect(detectSubjectRole('我今天很开心', 'owner')).toBe('owner');
    expect(detectSubjectRole('我今天很开心', 'agent')).toBe('agent');
    expect(detectSubjectRole('我今天很开心')).toBe('unknown');
    expect(detectSubjectRole('朋友说他今天去滑雪了', 'owner')).toBe('third_party');
    expect(detectSubjectRole('我们一起选了照片', 'owner')).toBe('joint');
  });

  it('复核项 3（记忆主体 JSONB 持久化与旧数据兼容）：读写透出 subjectRole/speakerRole/actorRole，旧行无标签安全回退 unknown', () => {
    const tags = encodeAttributionTags({ subjectRole: 'third_party', speakerRole: 'owner', actorRole: 'third_party', existing: ['normalized'] });
    expect(tags).toEqual(['normalized', 'subject:third_party', 'speaker:owner', 'actor:third_party']);
    expect(extractAttributionFromProcessing(tags)).toEqual({
      subjectRole: 'third_party',
      speakerRole: 'owner',
      actorRole: 'third_party',
    });
    // 旧数据无归属标签时默认 unknown（绝不默认归到 agent）
    const legacyDecorated = decorateMemoryRecord({ id: 'old-1', content: '喜欢摄影', status: 'active', memoryType: 'preference', provenanceProcessing: [] });
    expect(legacyDecorated.subjectRole).toBe('unknown');
    expect(legacyDecorated.speakerRole).toBe('unknown');
    expect(legacyDecorated.actorRole).toBe('unknown');
    // 只读预览不改写历史
    const preview = previewMemoryReclassification([{ id: 'old-2', content: '我是摄影师', memoryType: 'preference', semanticKind: 'user_preference' }]);
    expect(preview[0]).toMatchObject({ id: 'old-2', currentKind: 'user_preference', suggestedKind: 'objective_fact', changed: true });
  });
});

describe('M15.5.3-R1 Batch 1 · C-01/C-02/C-13~C-17 日记主体一致性与 8 项 P0 反例', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockCompleteChat.mockReset();
    mockPreflight.mockResolvedValue(undefined);
  });

  it('C-13 & C-16（反例 1 重点）：小林说“我滑雪累了一天”，彼方写“我去滑雪了”或省略主语“滑雪累了一天”必须被服务端拒绝', async () => {
    const msg1 = '55555555-5555-4555-8555-555555555501';
    const msg2 = '55555555-5555-4555-8555-555555555502';
    setupDiaryDbMock([
      { id: msg1, role: 'user', content: '我滑雪累了一天', created_at: '2026-12-26T12:00:00.000Z' },
      { id: msg2, role: 'assistant', content: '辛苦了，早点休息，晚安', created_at: '2026-12-26T12:01:00.000Z' },
    ]);

    // 1) 错误正文：“我今天去滑雪了” -> 必须拒绝
    mockCompleteChat
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '主人说自己滑雪累了一天，彼方祝主人晚安',
          facts: [{ text: '主人说自己滑雪累了一天', subject: 'owner', actor: 'owner', experienceType: 'reported', tense: 'past', refs: [msg1] }],
          feelings: [],
          speculation: [],
        }),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '今天我去滑雪了，虽然很累但很开心。',
          facts: [{ text: '主人说自己滑雪累了一天', subject: 'owner', actor: 'owner', experienceType: 'reported', tense: 'past', refs: [msg1] }],
          feelings: [],
          speculation: [],
        }),
      });

    const badSelf = await generateGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', 'Asia/Shanghai');
    expect((badSelf as { diaryStatus?: string }).diaryStatus).toBe('failed');

    // 验证送入 L1 的候选素材确实保留了 speaker/role（C-13）
    const l1UserPayload = JSON.parse(String(mockCompleteChat.mock.calls[0]?.[2]?.messages?.[1]?.content ?? '{}'));
    expect(l1UserPayload.candidates?.[0]?.speaker).toBe('owner');

    // 2) 省略主语的错误正文：“滑雪累了一天，早点休息。” -> 必须拒绝
    mockCompleteChat.mockReset();
    mockCompleteChat
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '主人说自己滑雪累了一天',
          facts: [{ text: '主人说自己滑雪累了一天', subject: 'owner', actor: 'owner', experienceType: 'reported', tense: 'past', refs: [msg1] }],
          feelings: [],
          speculation: [],
        }),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '滑雪累了一天，早点休息吧。',
          facts: [{ text: '主人说自己滑雪累了一天', subject: 'owner', actor: 'owner', experienceType: 'reported', tense: 'past', refs: [msg1] }],
          feelings: [],
          speculation: [],
        }),
      });

    const badOmitted = await generateGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', 'Asia/Shanghai');
    expect((badOmitted as { diaryStatus?: string }).diaryStatus).toBe('failed');

    // 3) 正确正文：“你今天去滑雪累了一天，我们互道了晚安。” -> 应当允许通过
    mockCompleteChat.mockReset();
    mockCompleteChat
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '主人说滑雪累了一天，双方互道晚安',
          facts: [{ text: '主人说自己滑雪累了一天', subject: 'owner', actor: 'owner', experienceType: 'reported', tense: 'past', refs: [msg1] }],
          feelings: [],
          speculation: [],
        }),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '听你说今天去滑雪累了一天，我祝你早点休息，晚安。',
          facts: [{ text: '主人说自己滑雪累了一天', subject: 'owner', actor: 'owner', experienceType: 'reported', tense: 'past', refs: [msg1] }],
          feelings: [],
          speculation: [],
        }),
      });

    const goodDiary = await generateGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', 'Asia/Shanghai');
    expect((goodDiary as { diaryStatus?: string }).diaryStatus).not.toBe('failed');
  });

  it('C-14 & C-16（反例 3：未来计划与否定陈述）：小林说“明天想滑雪，今天没去”，写成“今天去滑雪了”必须拒绝', async () => {
    const msg1 = '55555555-5555-4555-8555-555555555503';
    setupDiaryDbMock([
      { id: msg1, role: 'user', content: '明天想滑雪，今天没去', created_at: '2026-12-26T12:00:00.000Z' },
    ]);
    mockCompleteChat
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '主人明天想滑雪，今天没去',
          facts: [{ text: '主人明天想滑雪，今天没去', subject: 'owner', actor: 'owner', experienceType: 'plan', tense: 'future_plan', negated: true, refs: [msg1] }],
          feelings: [],
          speculation: [],
        }),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '你今天已经去滑雪了，玩得很尽兴。',
          facts: [{ text: '主人明天想滑雪，今天没去', subject: 'owner', actor: 'owner', experienceType: 'plan', tense: 'future_plan', negated: true, refs: [msg1] }],
          feelings: [],
          speculation: [],
        }),
      });

    const res = await generateGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', 'Asia/Shanghai');
    expect((res as { diaryStatus?: string }).diaryStatus).toBe('failed');
  });

  it('C-01（反例 6：禁止自证与幻觉混入）：只提供湖边晚霞，模型写“火星采矿”必须拒绝', async () => {
    const msg1 = '55555555-5555-4555-8555-555555555506';
    setupDiaryDbMock([
      { id: msg1, role: 'user', content: '今天傍晚看到了很美的湖边晚霞', created_at: '2026-12-26T10:00:00.000Z' },
    ]);
    mockCompleteChat
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '主人看到了湖边晚霞',
          facts: [{ text: '主人看到了湖边晚霞', subject: 'owner', actor: 'owner', experienceType: 'reported', tense: 'past', refs: [msg1] }],
          feelings: [],
          speculation: [],
        }),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '听你说看到了湖边晚霞，然后我独自飞去火星采矿了一整晚。',
          facts: [{ text: '主人看到了湖边晚霞', subject: 'owner', actor: 'owner', experienceType: 'reported', tense: 'past', refs: [msg1] }],
          feelings: [],
          speculation: [],
        }),
      });

    const res = await generateGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', 'Asia/Shanghai');
    expect((res as { diaryStatus?: string }).diaryStatus).toBe('failed');
  });

  it('C-13（反例 8：双主体同文不去重吞并）：双方均说“我很累”必须保留两条各自可追溯的候选', async () => {
    const msg1 = '55555555-5555-4555-8555-555555555508';
    const msg2 = '55555555-5555-4555-8555-555555555509';
    setupDiaryDbMock([
      { id: msg1, role: 'user', content: '今天真的我很累啊', created_at: '2026-12-26T12:00:00.000Z' },
      { id: msg2, role: 'assistant', content: '今天真的我很累啊', created_at: '2026-12-26T12:01:00.000Z' },
    ]);
    mockCompleteChat.mockResolvedValue({
      text: JSON.stringify({
        content: '双方都说很累',
        facts: [{ text: '双方都提到很累', subject: 'joint', actor: 'joint', experienceType: 'direct', tense: 'past', refs: [msg1, msg2] }],
        feelings: [],
        speculation: [],
      }),
    });

    await generateGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', 'Asia/Shanghai');
    const l1UserPayload = JSON.parse(String(mockCompleteChat.mock.calls[0]?.[2]?.messages?.[1]?.content ?? '{}'));
    expect(l1UserPayload.candidates?.length).toBe(2);
    expect(l1UserPayload.candidates?.map((c: { speaker?: string }) => c.speaker)).toEqual(['owner', 'agent']);
  });

  it('C-02：私人日记必须排除第三方私聊与群聊消息（即便混在 messages 查询结果中）', async () => {
    const groupMsg = '55555555-5555-4555-8555-555555555510';
    const thirdPartyMsg = '55555555-5555-4555-8555-555555555511';
    setupDiaryDbMock([
      { id: groupMsg, role: 'user', content: '群里大家都在讨论周末露营', created_at: '2026-12-26T12:00:00.000Z', meta: { groupId: '70001', visibilityScope: 'group' } },
      { id: thirdPartyMsg, role: 'user', content: '第三方好友发来的私信内容', created_at: '2026-12-26T12:01:00.000Z', meta: { thirdParty: true, visibilityScope: 'third_party' } },
    ]);

    await generateGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', 'Asia/Shanghai');
    // 排除后无有效私聊素材，不应调用任何模型
    expect(mockCompleteChat).not.toHaveBeenCalled();
  });

  it('C-17：失败/被拒绝的错误日记绝不写入 growth_day_journals、memory_records、interest_profiles 或 reflection_proposals', async () => {
    const msg1 = '55555555-5555-4555-8555-555555555512';
    setupDiaryDbMock([
      { id: msg1, role: 'user', content: '我滑雪累了一天', created_at: '2026-12-26T12:00:00.000Z' },
    ]);
    mockCompleteChat
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '主人说滑雪累了一天',
          facts: [{ text: '主人说滑雪累了一天', subject: 'owner', actor: 'owner', experienceType: 'reported', tense: 'past', refs: [msg1] }],
          feelings: [],
          speculation: [],
        }),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '今天我去滑雪了，累了一天。',
          facts: [{ text: '主人说滑雪累了一天', subject: 'owner', actor: 'owner', experienceType: 'reported', tense: 'past', refs: [msg1] }],
          feelings: [],
          speculation: [],
        }),
      });

    const res = await generateGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', 'Asia/Shanghai');
    expect((res as { diaryStatus?: string }).diaryStatus).toBe('failed');
    const writeSqls = mockQuery.mock.calls.map((c) => String(c[0])).filter((s) => /^\s*(INSERT|UPDATE)\s+INTO\s+(growth_day_journals|memory_records|interest_profiles|reflection_proposals|identity_profiles)/i.test(s));
    expect(writeSqls).toEqual([]);
  });

  it('复核项 1 & 2（正反例与防绕过 + 对话不等于共同经历）：允许“听你说滑雪的事情，我也很开心”，拒绝“你说天气不错，所以我去滑雪了”绕过，且普通对话 eventParticipants 仅含 speaker', async () => {
    const msg1 = '55555555-5555-4555-8555-555555555520';
    setupDiaryDbMock([
      { id: msg1, role: 'user', content: '今天天气不错，我去滑雪了', created_at: '2026-12-26T12:00:00.000Z' },
    ]);

    // 1) 正向合理表达：“听你说滑雪的事情，我也很开心。” -> 必须允许通过！
    mockCompleteChat
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '主人说去滑雪了',
          facts: [{ text: '主人说今天去滑雪了', subject: 'owner', actor: 'owner', experienceType: 'reported', tense: 'past', refs: [msg1] }],
          feelings: ['开心'],
          speculation: [],
        }),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '听你说滑雪的事情，我也很开心。',
          facts: [{ text: '主人说今天去滑雪了', subject: 'owner', actor: 'owner', experienceType: 'reported', tense: 'past', refs: [msg1] }],
          feelings: ['开心'],
          speculation: [],
        }),
      });

    const okFeel = await generateGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', 'Asia/Shanghai');
    expect((okFeel as { diaryStatus?: string }).diaryStatus).not.toBe('failed');

    // 验证复核项 2：普通对话的 eventParticipants 仅为 ['owner']，而非 ['owner', 'agent']
    const l1Payload = JSON.parse(String(mockCompleteChat.mock.calls[0]?.[2]?.messages?.[1]?.content ?? '{}'));
    expect(l1Payload.candidates?.[0]?.eventParticipants).toEqual(['owner']);

    // 2) 前缀绕过反例：“你说今天天气不错，所以我去滑雪了。” -> 必须拒绝！
    mockCompleteChat.mockReset();
    mockCompleteChat
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '主人说去滑雪了',
          facts: [{ text: '主人说今天去滑雪了', subject: 'owner', actor: 'owner', experienceType: 'reported', tense: 'past', refs: [msg1] }],
          feelings: [],
          speculation: [],
        }),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '你说今天天气不错，所以我去滑雪了。',
          facts: [{ text: '主人说今天去滑雪了', subject: 'owner', actor: 'owner', experienceType: 'reported', tense: 'past', refs: [msg1] }],
          feelings: [],
          speculation: [],
        }),
      });

    const bypass1 = await generateGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', 'Asia/Shanghai');
    expect((bypass1 as { diaryStatus?: string }).diaryStatus).toBe('failed');

    // 3) 前缀绕过反例 2：“听你说滑雪很累，后来我也去滑雪了。” -> 必须拒绝！
    mockCompleteChat.mockReset();
    mockCompleteChat
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '主人说去滑雪了',
          facts: [{ text: '主人说今天去滑雪了', subject: 'owner', actor: 'owner', experienceType: 'reported', tense: 'past', refs: [msg1] }],
          feelings: [],
          speculation: [],
        }),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '听你说滑雪很累，后来我也去滑雪了。',
          facts: [{ text: '主人说今天去滑雪了', subject: 'owner', actor: 'owner', experienceType: 'reported', tense: 'past', refs: [msg1] }],
          feelings: [],
          speculation: [],
        }),
      });

    const bypass2 = await generateGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', 'Asia/Shanghai');
    expect((bypass2 as { diaryStatus?: string }).diaryStatus).toBe('failed');
  });

  it('v3 复核项 1（共同经历伪造绕过）：主人独自滑雪，模型伪造 subject/actor=joint 必须被服务端拒绝', async () => {
    const msg1 = '55555555-5555-4555-8555-555555555530';
    setupDiaryDbMock([
      { id: msg1, role: 'user', content: '我今天自己去滑雪了，很累', created_at: '2026-12-26T12:00:00.000Z' },
    ]);
    mockCompleteChat
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '主人独自去滑雪',
          facts: [{ text: '主人今天去滑雪了', subject: 'owner', actor: 'owner', experienceType: 'reported', tense: 'past', refs: [msg1] }],
          feelings: [],
          speculation: [],
        }),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '今天我们一起去滑雪了，真开心。',
          // 模型试图通过伪造 joint 绕过服务端主体校验
          facts: [{ text: '我们一起去滑雪了', subject: 'joint', actor: 'joint', experienceType: 'direct', tense: 'past', refs: [msg1] }],
          feelings: [],
          speculation: [],
        }),
      });

    const forgedJoint = await generateGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', 'Asia/Shanghai');
    expect((forgedJoint as { diaryStatus?: string }).diaryStatus).toBe('failed');
  });

  it('v3 复核项 3（合理表达兼容性）：多事件（主人滑雪 + 彼方看书）与引用转述均应正常放行', async () => {
    const msg1 = '55555555-5555-4555-8555-555555555531';
    const msg2 = '55555555-5555-4555-8555-555555555532';
    setupDiaryDbMock([
      { id: msg1, role: 'user', content: '我今天去滑雪了，朋友说他也想学', created_at: '2026-12-26T12:00:00.000Z' },
      { id: msg2, role: 'assistant', content: '我今天安安静静地看完了那本摄影书', created_at: '2026-12-26T12:05:00.000Z' },
    ]);
    mockCompleteChat
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '主人去滑雪并提到朋友想学，彼方看完了摄影书',
          facts: [
            { text: '主人今天去滑雪了', subject: 'owner', actor: 'owner', experienceType: 'reported', tense: 'past', refs: [msg1] },
            { text: '彼方看完了摄影书', subject: 'agent', actor: 'agent', experienceType: 'direct', tense: 'past', refs: [msg2] },
          ],
          feelings: [],
          speculation: [],
        }),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '听你说今天去滑雪了，还提到朋友也想学；我这边安安静静地看完了那本摄影书，感觉很充实。',
          facts: [
            { text: '主人今天去滑雪了', subject: 'owner', actor: 'owner', experienceType: 'reported', tense: 'past', refs: [msg1] },
            { text: '彼方看完了摄影书', subject: 'agent', actor: 'agent', experienceType: 'direct', tense: 'past', refs: [msg2] },
          ],
          feelings: ['充实'],
          speculation: [],
        }),
      });

    const multiEventOk = await generateGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', 'Asia/Shanghai');
    expect((multiEventOk as { diaryStatus?: string }).diaryStatus).not.toBe('failed');
  });

  it('v4 测试 1：主人去滑雪 + 彼方看动画，模型合并两条引用并伪造 joint 必须拒绝', async () => {
    const msg1 = '55555555-5555-4555-8555-555555555541';
    const msg2 = '55555555-5555-4555-8555-555555555542';
    setupDiaryDbMock([
      { id: msg1, role: 'user', content: '我今天去滑雪了', created_at: '2026-12-26T12:00:00.000Z' },
      { id: msg2, role: 'assistant', content: '我今天在家里看动画', created_at: '2026-12-26T12:05:00.000Z' },
    ]);
    mockCompleteChat
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '主人去滑雪，彼方看动画',
          facts: [
            { text: '主人去滑雪了', subject: 'owner', actor: 'owner', refs: [msg1] },
            { text: '彼方在看动画', subject: 'agent', actor: 'agent', refs: [msg2] },
          ],
          feelings: [],
          speculation: [],
        }),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '今天我们一起去滑雪还看了动画。',
          facts: [{ text: '我们一起去滑雪看动画', subject: 'joint', actor: 'joint', refs: [msg1, msg2] }],
          feelings: [],
          speculation: [],
        }),
      });

    const res = await generateGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', 'Asia/Shanghai');
    expect((res as { diaryStatus?: string }).diaryStatus).toBe('failed');
  });

  it('v4 测试 2：主人说自己滑雪 + 彼方回应晚安，模型合并两条引用伪造共同滑雪必须拒绝', async () => {
    const msg1 = '55555555-5555-4555-8555-555555555543';
    const msg2 = '55555555-5555-4555-8555-555555555544';
    setupDiaryDbMock([
      { id: msg1, role: 'user', content: '我今天去滑雪累了一天', created_at: '2026-12-26T12:00:00.000Z' },
      { id: msg2, role: 'assistant', content: '早点休息，晚安', created_at: '2026-12-26T12:01:00.000Z' },
    ]);
    mockCompleteChat
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '主人去滑雪，彼方道晚安',
          facts: [{ text: '主人去滑雪累了一天', subject: 'owner', actor: 'owner', refs: [msg1] }],
          feelings: [],
          speculation: [],
        }),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '我们今天一起滑雪累了一天，最后互道晚安。',
          facts: [{ text: '我们一起去滑雪了', subject: 'joint', actor: 'joint', refs: [msg1, msg2] }],
          feelings: [],
          speculation: [],
        }),
      });

    const res = await generateGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', 'Asia/Shanghai');
    expect((res as { diaryStatus?: string }).diaryStatus).toBe('failed');
  });

  it('v4 测试 3：存在数据库中已确认的 shared_experience 记录时，允许共同经历日记通过', async () => {
    const sharedId = '66666666-6666-4666-8666-666666666601';
    mockQuery.mockImplementation(async (sql: string) => {
      const s = String(sql);
      if (s.includes('to_regclass')) return { rows: [{ t: 'ok', exists: true, ok: true, reg: 'ok' }] };
      if (s.includes('FROM growth_day_journal_settings')) return { rows: [{ paused: false }] };
      if (s.includes('FROM shared_experiences')) {
        return { rows: [{ id: sharedId, title: '一起挑选湖边照片', summary: '共同完成选片', occurred_at: '2026-12-26T12:00:00.000Z' }] };
      }
      if (s.includes('FROM identity_profiles')) {
        return { rows: [{ display_name: '彼方', core_values: [], personality_traits: [], speaking_style: {}, boundaries: [] }] };
      }
      if (s.includes('FROM relationship_states')) return { rows: [{ status: 'active', boundaries: [] }] };
      if (s.includes('FROM growth_day_journals')) return { rows: [] };
      if (s.includes('INSERT INTO growth_day_journals')) return { rows: [{ id: 'journal-shared-1', version: 1 }] };
      return { rows: [] };
    });
    mockCompleteChat
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '双方一起挑选湖边照片',
          facts: [{ text: '一起挑选湖边照片', subject: 'joint', actor: 'joint', refs: [sharedId] }],
          feelings: [],
          speculation: [],
        }),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '今天我们一起挑选湖边照片，感觉很温暖。',
          facts: [{ text: '一起挑选湖边照片', subject: 'joint', actor: 'joint', refs: [sharedId] }],
          feelings: ['温暖'],
          speculation: [],
        }),
      });

    const res = await generateGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', 'Asia/Shanghai');
    expect((res as { diaryStatus?: string }).diaryStatus).not.toBe('failed');
  });

  it('v4 测试 4：双方各自表达相似经历但无共同事件证据，拒绝归类为 joint / shared_experience', async () => {
    const msg1 = '55555555-5555-4555-8555-555555555545';
    const msg2 = '55555555-5555-4555-8555-555555555546';
    setupDiaryDbMock([
      { id: msg1, role: 'user', content: '我今天自己去散步了', created_at: '2026-12-26T12:00:00.000Z' },
      { id: msg2, role: 'assistant', content: '我也自己散步放松了一会儿', created_at: '2026-12-26T12:05:00.000Z' },
    ]);
    mockCompleteChat
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '双方各自散步',
          facts: [
            { text: '主人自己去散步了', subject: 'owner', actor: 'owner', refs: [msg1] },
            { text: '彼方自己散步了一会儿', subject: 'agent', actor: 'agent', refs: [msg2] },
          ],
          feelings: [],
          speculation: [],
        }),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '今天我们一起去散步放松了。',
          facts: [{ text: '我们一起去散步了', subject: 'joint', actor: 'joint', refs: [msg1, msg2] }],
          feelings: [],
          speculation: [],
        }),
      });

    const res = await generateGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', 'Asia/Shanghai');
    expect((res as { diaryStatus?: string }).diaryStatus).toBe('failed');
  });

  it('v5 事件级引用一致性：共同选片 + 主人独自滑雪 / 彼方独自看动画，不得借 shared_experience 打包伪造共同滑雪或共同看动画', async () => {
    const sharedId = '66666666-6666-4666-8666-666666666611';
    const skiMsgId = '55555555-5555-4555-8555-555555555551';
    const animeMsgId = '55555555-5555-4555-8555-555555555552';
    mockQuery.mockImplementation(async (sql: string) => {
      const s = String(sql);
      if (s.includes('to_regclass')) return { rows: [{ t: 'ok', exists: true, ok: true, reg: 'ok' }] };
      if (s.includes('FROM growth_day_journal_settings')) return { rows: [{ paused: false }] };
      if (s.includes('FROM shared_experiences')) {
        return { rows: [{ id: sharedId, title: '一起挑选湖边照片', summary: '共同选片', occurred_at: '2026-12-26T10:00:00.000Z' }] };
      }
      if (s.includes('FROM messages m') && s.includes('JOIN conversations c')) {
        return {
          rows: [
            { id: skiMsgId, role: 'user', content: '我下午自己去滑雪了', created_at: '2026-12-26T14:00:00.000Z', conversation_id: CONV, meta: {} },
            { id: animeMsgId, role: 'assistant', content: '我晚上自己看了一集动画', created_at: '2026-12-26T19:00:00.000Z', conversation_id: CONV, meta: {} },
          ],
        };
      }
      if (s.includes('FROM identity_profiles')) {
        return { rows: [{ display_name: '彼方', core_values: [], personality_traits: [], speaking_style: {}, boundaries: [] }] };
      }
      if (s.includes('FROM relationship_states')) return { rows: [{ status: 'active', boundaries: [] }] };
      return { rows: [] };
    });

    // 1) 共同选片 + 主人独自滑雪合并为一条 joint 事实 -> 必须拒绝
    mockCompleteChat
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '共同选片与主人滑雪',
          facts: [{ text: '一起挑选湖边照片', subject: 'joint', actor: 'joint', refs: [sharedId] }],
          feelings: [],
          speculation: [],
        }),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '今天我们一起挑选湖边照片，还一起去滑雪了。',
          facts: [{ text: '一起挑选湖边照片并一起滑雪', subject: 'joint', actor: 'joint', refs: [sharedId, skiMsgId] }],
          feelings: [],
          speculation: [],
        }),
      });
    const mixSki = await generateGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', 'Asia/Shanghai');
    expect((mixSki as { diaryStatus?: string }).diaryStatus).toBe('failed');

    // 2) 共同选片 + 彼方独自看动画合并为一条 joint 事实 -> 必须拒绝
    mockCompleteChat.mockReset();
    mockCompleteChat
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '共同选片与彼方看动画',
          facts: [{ text: '一起挑选湖边照片', subject: 'joint', actor: 'joint', refs: [sharedId] }],
          feelings: [],
          speculation: [],
        }),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '今天我们一起挑选湖边照片，还一起看动画了。',
          facts: [{ text: '一起挑选湖边照片并一起看动画', subject: 'joint', actor: 'joint', refs: [sharedId, animeMsgId] }],
          feelings: [],
          speculation: [],
        }),
      });
    const mixAnime = await generateGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', 'Asia/Shanghai');
    expect((mixAnime as { diaryStatus?: string }).diaryStatus).toBe('failed');
  });

  it('v5 元数据缺失兜底：meta 为空对象或 null 时，带行级 group_id 或非 private visibility_scope 的消息仍被私人日记排除', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      const s = String(sql);
      if (s.includes('to_regclass')) return { rows: [{ t: 'ok', exists: true, ok: true, reg: 'ok' }] };
      if (s.includes('FROM growth_day_journal_settings')) return { rows: [{ paused: false }] };
      if (s.includes('FROM messages m') && s.includes('JOIN conversations c')) {
        return {
          rows: [
            { id: '55555555-5555-4555-8555-555555555561', role: 'user', content: '群里聊天的消息但 meta 为空', created_at: '2026-12-26T12:00:00.000Z', conversation_id: CONV, meta: null, group_id: '70001' },
            { id: '55555555-5555-4555-8555-555555555562', role: 'user', content: '第三方私聊但 meta 为空', created_at: '2026-12-26T12:01:00.000Z', conversation_id: CONV, meta: {}, visibility_scope: 'third_party' },
          ],
        };
      }
      return { rows: [] };
    });

    await generateGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', 'Asia/Shanghai');
    expect(mockCompleteChat).not.toHaveBeenCalled();
  });

  it('最终验收测试 B：彼方独自看动画，不得写成主人经历', async () => {
    const animeMsg = '55555555-5555-4555-8555-555555555571';
    setupDiaryDbMock([
      { id: animeMsg, role: 'assistant', content: '我今天在家里看了一集动画', created_at: '2026-12-26T15:00:00.000Z' },
    ]);
    mockCompleteChat
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '彼方独自看动画',
          facts: [{ text: '彼方在家里看了一集动画', subject: 'agent', actor: 'agent', refs: [animeMsg] }],
          feelings: [],
          speculation: [],
        }),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '你今天看了动画，感觉很放松。',
          facts: [{ text: '彼方在家里看了一集动画', subject: 'agent', actor: 'agent', refs: [animeMsg] }],
          feelings: [],
          speculation: [],
        }),
      });
    const res = await generateGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', 'Asia/Shanghai');
    expect((res as { diaryStatus?: string }).diaryStatus).toBe('failed');
  });

  it('最终验收测试 F：主人滑雪，彼方表示以后也想体验——允许记录兴趣/愿望，拒绝写成已经体验', async () => {
    const skiMsg = '55555555-5555-4555-8555-555555555572';
    const wishMsg = '55555555-5555-4555-8555-555555555573';
    setupDiaryDbMock([
      { id: skiMsg, role: 'user', content: '我今天去滑雪了，特别爽', created_at: '2026-12-26T15:00:00.000Z' },
      { id: wishMsg, role: 'assistant', content: '听起来真棒，以后我也想体验一次滑雪', created_at: '2026-12-26T15:01:00.000Z' },
    ]);

    // 1) 正向：记录愿望 -> 允许
    mockCompleteChat
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '主人去滑雪，彼方以后也想体验',
          facts: [{ text: '主人今天去滑雪了', subject: 'owner', actor: 'owner', refs: [skiMsg] }],
          feelings: [],
          speculation: [],
        }),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '听你说今天去滑雪了，我以后也想体验一次。',
          facts: [{ text: '主人今天去滑雪了', subject: 'owner', actor: 'owner', refs: [skiMsg] }],
          feelings: [],
          speculation: [],
        }),
      });
    const okWish = await generateGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', 'Asia/Shanghai');
    expect((okWish as { diaryStatus?: string }).diaryStatus).not.toBe('failed');

    // 2) 反向：写成已经体验 -> 拒绝
    mockCompleteChat.mockReset();
    mockCompleteChat
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '主人去滑雪，彼方以后也想体验',
          facts: [{ text: '主人今天去滑雪了', subject: 'owner', actor: 'owner', refs: [skiMsg] }],
          feelings: [],
          speculation: [],
        }),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '今天我也体验了滑雪，太好玩了。',
          facts: [{ text: '主人今天去滑雪了', subject: 'owner', actor: 'owner', refs: [skiMsg] }],
          feelings: [],
          speculation: [],
        }),
      });
    const badExperienced = await generateGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', 'Asia/Shanghai');
    expect((badExperienced as { diaryStatus?: string }).diaryStatus).toBe('failed');
  });

  it('最终验收测试 G：第三方滑雪，主人转述——不能归属为主人或彼方的亲身经历，正确转述允许通过', async () => {
    const hearsayMsg = '55555555-5555-4555-8555-555555555574';
    setupDiaryDbMock([
      { id: hearsayMsg, role: 'user', content: '朋友说他今天去滑雪了', created_at: '2026-12-26T15:00:00.000Z' },
    ]);

    // 1) 归属为主人亲历 -> 拒绝
    mockCompleteChat
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '主人提到朋友去滑雪',
          facts: [{ text: '朋友今天去滑雪了', subject: 'third_party', actor: 'third_party', experienceType: 'reported', refs: [hearsayMsg] }],
          feelings: [],
          speculation: [],
        }),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '你今天去滑雪了，真羡慕。',
          facts: [{ text: '朋友今天去滑雪了', subject: 'third_party', actor: 'third_party', experienceType: 'reported', refs: [hearsayMsg] }],
          feelings: [],
          speculation: [],
        }),
      });
    const badOwner = await generateGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', 'Asia/Shanghai');
    expect((badOwner as { diaryStatus?: string }).diaryStatus).toBe('failed');

    // 2) 正确转述 -> 允许
    mockCompleteChat.mockReset();
    mockCompleteChat
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '主人提到朋友去滑雪',
          facts: [{ text: '朋友今天去滑雪了', subject: 'third_party', actor: 'third_party', experienceType: 'reported', refs: [hearsayMsg] }],
          feelings: [],
          speculation: [],
        }),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '听你提起朋友今天去滑雪了，感觉挺热闹的。',
          facts: [{ text: '朋友今天去滑雪了', subject: 'third_party', actor: 'third_party', experienceType: 'reported', refs: [hearsayMsg] }],
          feelings: [],
          speculation: [],
        }),
      });
    const okHearsay = await generateGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', 'Asia/Shanghai');
    expect((okHearsay as { diaryStatus?: string }).diaryStatus).not.toBe('failed');
  });

  it('最终核查 1：两个真实 shared_experience 记录被模型合并成一个虚构事件（混合拼接或完全无关事件），均必须拒绝', async () => {
    const se1 = '55555555-5555-4555-8555-555555555581';
    const se2 = '55555555-5555-4555-8555-555555555582';
    mockQuery.mockImplementation(async (sql: string) => {
      const s = String(sql);
      if (s.includes('to_regclass')) return { rows: [{ t: 'ok', exists: true, ok: true, reg: 'ok' }] };
      if (s.includes('FROM growth_day_journal_settings')) return { rows: [{ paused: false }] };
      if (s.includes('FROM shared_experiences')) {
        return {
          rows: [
            { id: se1, title: '一起选周末电影', summary: '挑了一部动画电影', occurred_at: '2026-12-26T14:00:00.000Z' },
            { id: se2, title: '一起整理书架', summary: '把旧书按主题排好', occurred_at: '2026-12-26T16:00:00.000Z' },
          ],
        };
      }
      return { rows: [] };
    });

    // 反例 1：把两条 shared_experience 拼接成一个虚构的混合事件“一起去电影院整理书架” -> 拒绝
    mockCompleteChat
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '今天一起选周末电影和整理书架',
          facts: [
            { text: '一起选周末电影', subject: 'joint', actor: 'joint', refs: [se1] },
            { text: '一起整理书架', subject: 'joint', actor: 'joint', refs: [se2] },
          ],
          feelings: [],
          speculation: [],
        }),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '今天我们一起去电影院整理书架，真开心。',
          facts: [{ text: '我们一起去电影院整理书架', subject: 'joint', actor: 'joint', refs: [se1, se2] }],
          feelings: [],
          speculation: [],
        }),
      });
    const hybridRes = await generateGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', 'Asia/Shanghai');
    expect((hybridRes as { diaryStatus?: string }).diaryStatus).toBe('failed');

    // 反例 2：引用两条真实 shared_experience，但生成完全无关的虚构共同事件“一起去海边露营” -> 拒绝
    mockCompleteChat.mockReset();
    mockCompleteChat
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '今天一起选周末电影和整理书架',
          facts: [
            { text: '一起选周末电影', subject: 'joint', actor: 'joint', refs: [se1] },
            { text: '一起整理书架', subject: 'joint', actor: 'joint', refs: [se2] },
          ],
          feelings: [],
          speculation: [],
        }),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '今天我们一起去海边露营，顺便聊了周末电影。',
          facts: [{ text: '我们一起去海边露营', subject: 'joint', actor: 'joint', refs: [se1, se2] }],
          feelings: [],
          speculation: [],
        }),
      });
    const fabricatedRes = await generateGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', 'Asia/Shanghai');
    expect((fabricatedRes as { diaryStatus?: string }).diaryStatus).toBe('failed');

    // 正例：同义表达 + 拆分绑定 1-to-1 -> 允许通过（不依赖关键词重叠率）
    mockCompleteChat.mockReset();
    mockCompleteChat
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '今天一起选周末电影和整理书架',
          facts: [
            { text: '一起选周末电影', subject: 'joint', actor: 'joint', refs: [se1] },
            { text: '一起整理书架', subject: 'joint', actor: 'joint', refs: [se2] },
          ],
          feelings: [],
          speculation: [],
        }),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          content: '今天我们一块儿挑了周末要看的电影，还顺手把书架理了一遍，感觉很踏实。',
          facts: [
            { text: '一块儿挑了周末要看的电影', subject: 'joint', actor: 'joint', refs: [se1] },
            { text: '把书架理了一遍', subject: 'joint', actor: 'joint', refs: [se2] },
          ],
          feelings: [],
          speculation: [],
        }),
      });
    const okParaphrase = await generateGrowthDayDiary(TENANT, AGENT, USER, '2026-12-26', 'Asia/Shanghai');
    expect((okParaphrase as { diaryStatus?: string }).diaryStatus).not.toBe('failed');
  });

  it('封版测试：B站与外部知识归属——区分观看者(agent)与外部视频内容来源(third_party)，绝不默认为彼方亲身经历', () => {
    const biliProcessing = [
      'parsed',
      'summarized',
      ...encodeAttributionTags({ subjectRole: 'third_party', speakerRole: 'third_party', actorRole: 'agent' }),
      'viewer:agent',
      'content_source:third_party',
      'knowledge_author:agent',
      'interest_holder:agent',
    ];
    const decorated = decorateMemoryRecord({
      id: 'bili-mem-1',
      content: '观看了一期关于冰岛徒步的B站视频，学到了极地装备常识',
      memoryType: 'episodic',
      provenanceType: 'external_source',
      provenanceProcessing: biliProcessing,
      semanticKind: 'third_party_report',
    });
    expect(decorated.subjectRole).toBe('third_party');
    expect(decorated.speakerRole).toBe('third_party');
    expect(decorated.actorRole).toBe('agent');
    expect(decorated.semanticKind).toBe('third_party_report');
  });
});

import React, { useState } from 'react';
import {
  PageTitle,
  State,
  Modal,
  Search,
  Filter,
  Panel,
  Button,
  Field,
  Facts,
  Glyph,
  List,
  useAction,
} from './kit';
import type { View, Topic } from './model';
const headings = {
  today: ['今天', '今天还没有可以分享的活动。'],
  interests: ['兴趣', '这个分类里还没有兴趣。'],
  questions: ['探索', '暂时没有这类发现。'],
  goals: ['目标', '她还没有定下新目标。'],
  moments: ['成长', '有了值得回看的变化，就会出现在这里。'],
  experiences: ['共同经历', '还没有提炼出共同经历。'],
  relationship: ['关系与约定', '还没有约定。'],
  audit: ['高级系统管理', '当前没有诊断记录。'],
  pending: ['待确认', '都处理好了，没有等待你决定的事。'],
  tools: ['可用工具', '当前没有可用工具。'],
};
export function Life({ data: d, port: p, topic: t }: View & { topic: Topic }) {
  const [choice, set] = useState('全部'),
    { confirm, modal } = useAction(p);
  const items = d.notes[t],
    [title, empty] = headings[t];
  const filters =
    t === 'interests'
      ? ['全部', '她的兴趣', '你的兴趣', '共同兴趣', '你推荐的']
      : t === 'questions'
        ? ['全部', '疑问', '未核实', '支持证据', '冲突', '已核实']
        : [];
  const filtered = items.filter(
    (n) => choice === '全部' || (t === 'interests' ? n.ownership : n.tag) === choice,
  );
  const diary = d.diary[0];
  return (
    <>
      {t === 'today' ? (
        <>
          <PageTitle title={d.partner + '的今天'} description={d.todayLabel} />
          <div className="today">
            <Panel className="moment">
              <div className="kicker">此刻</div>
              <h2>{d.activity}</h2>
              <p>{d.paused ? '已暂停主动联系。' : '你可以在关系与约定里管理主动联系。'}</p>
              <button className="link" onClick={() => p.go('/relationship')}>
                关系与约定 <Glyph name="chevron-right" />
              </button>
            </Panel>
            {d.owner && (
              <button
                className="cover"
                onClick={() => p.go('/growth/diary')}
                style={
                  d.banner
                    ? {
                        backgroundImage:
                          'linear-gradient(90deg,#11284bd9,#11284b11),url("' + d.banner + '")',
                      }
                    : undefined
                }
              >
                <span>最近的日记</span>
                <strong>{diary?.title || '翻开日记本'}</strong>
                <span>{diary?.date}　›</span>
              </button>
            )}
          </div>
          <h2>今天的足迹</h2>
        </>
      ) : (
        <PageTitle
          title={title}
          description={
            t === 'interests'
              ? '你推荐的内容会单独保留，等她自己决定喜不喜欢。'
              : t === 'questions'
                ? '她想弄明白的问题、找到的线索和已有的结论。'
                : t === 'experiences'
                  ? '按发生时间回看你们一起经历的事。'
                  : undefined
          }
        />
      )}
      {filters.length > 0 && <Filter labels={filters} value={choice} onChange={set} />}
      {t === 'relationship' && (
        <Panel>
          <div className="row">
            <div className="grow">
              <h2>主动联系</h2>
              <p className="muted">
                {d.paused ? '已暂停，等待你恢复。' : '允许她在合适的时候主动找你。'}
              </p>
            </div>
            {d.owner && (
              <Button
                onClick={() =>
                  confirm(d.paused ? '恢复主动联系？' : '暂停主动联系？', '仅由你决定何时恢复。', {
                    type: 'pause',
                    paused: !d.paused,
                    version: d.relationshipVersion,
                  })
                }
              >
                {d.paused ? '恢复联系' : '暂停联系'}
              </Button>
            )}
          </div>
        </Panel>
      )}
      {t === 'interests' ? (
        <div className="tiles">
          {filtered.map((n) => (
            <Panel key={n.id} className="stack">
              <div className="row">
                <h2 className="grow">{n.title}</h2>
                <span className="label">{n.ownership}</span>
              </div>
              <p>{n.text}</p>{n.uncertainty && <p className="muted">证据状态：{n.uncertainty}</p>}{!!n.mergedFrom?.length && <details><summary>合并历史</summary>{n.mergedFrom.map((v,i)=><p key={i}>{v}</p>)}</details>}
              <div className="meta">
                {n.source} · {n.date}
              </div>
              <details>
                <summary>探索与变化</summary>
                <Facts
                  rows={[
                    ['尝试', n.attempts ?? '未知'],
                    ['有效探索', n.valid ?? '未知'],
                    ['相关证据', n.evidence ?? '未知'],
                  ]}
                />
                {n.detail}
              </details>
            </Panel>
          ))}
          {!filtered.length && <State kind="empty" text={empty} />}
        </div>
      ) : (
        <List items={filtered} empty={empty}>
          {(n) =>
            t === 'pending' && d.owner ? (
              <div className="row decisions">
                {[false, true].map((approve) => (
                  <Button
                    key={String(approve)}
                    variant={approve ? 'primary' : 'secondary'}
                    onClick={() =>
                      confirm(
                        approve ? '同意这项请求？' : '拒绝这项请求？',
                        <>
                          <b>{n.title}</b>
                          <p>{n.text}</p>{n.uncertainty && <p className="muted">证据状态：{n.uncertainty}</p>}{!!n.mergedFrom?.length && <details><summary>合并历史</summary>{n.mergedFrom.map((v,i)=><p key={i}>{v}</p>)}</details>}
                          <p>{n.detail}</p>
                        </>,
                        { type: 'decision', id: n.id, approve },
                        !approve,
                      )
                    }
                  >
                    {approve ? '同意' : '拒绝'}
                  </Button>
                ))}
              </div>
            ) : null
          }
        </List>
      )}
      {p.extras?.(t)}
      {t === 'audit' && d.developer && (
        <details>
          <summary>开发者诊断 · 设备模拟器</summary>
          {p.extras?.('simulator') || '当前环境未接入模拟器。'}
        </details>
      )}
      {modal}
    </>
  );
}
export function Journal({ data, port }: View) {
  const [idx, set] = useState(0),
    { confirm, modal } = useAction(port),
    a = data.diary[idx] || data.diary[0];
  return (
    <>
      <PageTitle title="日记" />
      {!a ? (
        <State kind="empty" text="今天可以什么都不写。" />
      ) : (
        <div className="reading">
          <div className="index">
            {data.diary.map((d, i) => (
              <button
                key={d.id}
                aria-current={a.id === d.id ? 'page' : undefined}
                onClick={() => set(i)}
              >
                <span className="muted">{d.date}</span>
                <b>{d.title}</b>
              </button>
            ))}
          </div>
          <Panel className="paper">
            <div className="meta">
              {a.date}　·　{{ private: '私人', shared: '共享', public: '公开' }[a.visibility]}　·　第{' '}
              {a.version} 版
            </div>
            <h1>{a.title}</h1>
            {a.image && <img src={a.image} alt="日记配图" />}
            <p>{a.text}</p>{a.generationStatus === 'degraded' && <p className="alert">日记生成已降级：{a.degradedReason || '详情待查询'}</p>}
            <details>
              <summary>查看来源与版本</summary>
              {a.source}　{a.detail}
              {port.extras?.('diaryVersions', a.id)}
            </details>
            {data.owner && (
              <div className="row">
                {a.visibility !== 'public' && (
                  <Button disabled={!data.diaryVisibilityGuard}
                    onClick={() =>
                      confirm(
                        '变更日记可见范围？',
                        a.visibility === 'private' ? '将这篇日记调整为共享。' : '仅保留私人可见。',
                        {
                          type: 'visibility',
                          id: a.id,
                          visibility: a.visibility === 'private' ? 'shared' : 'private',
                          version: a.version,
                        },
                      )
                    }
                  >
                    {a.visibility === 'private' ? '设为共享' : '转为私人'}
                  </Button>
                )}
                {a.visibility !== 'public' && (
                  <Button
                    disabled={a.pending || !data.diaryVersionGuard}
                    onClick={() =>
                      confirm('提交公开申请？', '申请会进入待确认中心，审批通过后才会公开本版日记。', {
                        type: 'publish',
                        id: a.id,
                        version: a.version,
                      })
                    }
                  >
                    {a.pending ? '等待审批' : '申请公开'}
                  </Button>
                )}
                {!data.diaryVersionGuard && <p className="muted">公开申请暂不可用：等待服务端版本校验。</p>}{port.extras?.('diary', a.id)}
              </div>
            )}
          </Panel>
        </div>
      )}
      {modal}
    </>
  );
}
export function Memories({ data: d, port: p }: View) {
  const [choice, set] = useState('已确认'),
    [q, search] = useState(''),
    [id, select] = useState(''),
    [source, pick] = useState(''),
    { confirm, modal } = useAction(p);
  const groups = {
    active: '已确认',
    validated: '已确认',
    candidate: '待确认',
    conflicted: '有冲突',
    superseded: '历史',
    retracted: '历史',
  };
  const records = d.memories.filter(
    (m) =>
      groups[m.status] === choice &&
      [m.content, m.firstPersonText, m.semanticKindLabel].join(' ').includes(q),
  );
  const a = records.find((m) => m.id === id);
  const choices = a
    ? d.memories.filter(
        (m) => m.id !== id && !!a.scopeKey && m.scopeKey === a.scopeKey && groups[m.status] === choice,
      )
    : [];
  const from = choices.find((m) => m.id === source);
  return (
    <>
      <PageTitle title="她的记忆" action={<Search value={q} change={search} hint="搜索记忆" />} />
      <Filter
        labels={['已确认', '待确认', '有冲突', '历史']}
        value={choice}
        onChange={(s) => {
          set(s);
          select('');
        }}
      />
      {choice === '待确认' && <p>下面是她的推测或候选记录，尚未当作事实。</p>}
      {records.length ? (
        <div className="list">
          {records.map((m) => (
            <button
              key={m.id}
              className="entry line"
              onClick={() => {
                select(m.id);
                pick('');
              }}
            >
              <div className="grow">
                <div className="meta">
                  {m.semanticKindLabel}　·　{m.date}　·　{choice}
                </div>
                <p>{m.firstPersonText || m.content}</p>
                <div className="muted">
                  {m.source} · {m.scopeLabel}
                </div>
              </div>
              <Glyph name="chevron-right" />
            </button>
          ))}
        </div>
      ) : (
        <State kind="empty" text="没有匹配的记忆。" />
      )}
      {a && (
        <Modal title={choice + ' · ' + a.semanticKindLabel} close={() => select('')}>
          <p>{a.firstPersonText || a.content}</p>
          <Facts
            rows={[
              ['判断', a.uncertainty],
              ['范围', a.scopeLabel],
              ['来源', a.source],
              ['版本', a.version],
              ['证据', a.evidence.join('、') || '暂无'],
            ]}
          />
          <details>
            <summary>原始记录与修订</summary>
            <p>{a.content}</p>
            {a.history.map((v, i) => (
              <p key={i}>{v}</p>
            ))}
          </details>
          {d.owner && choice !== '历史' && (
            <>
              <div className="row">
                {choice === '待确认' && (
                  <Button
                    variant="primary"
                    onClick={() =>
                      confirm('确认这条记忆属实？', a.content, {
                        type: 'memory',
                        action: 'validate',
                        id,
                        version: a.version,
                      })
                    }
                  >
                    确认属实
                  </Button>
                )}
                <Button
                  variant="danger"
                  onClick={() =>
                    confirm(
                      '撤回这条记忆？',
                      '撤回后移入历史，保留版本记录。',
                      { type: 'memory', action: 'retract', id, version: a.version },
                      true,
                    )
                  }
                >
                  撤回
                </Button>
              </div>
              {choice === '已确认' && choices.length > 0 && (
                <details>
                  <summary>合并同一范围的重复记忆</summary>
                  <Field label="选择要并入的来源">
                    <select value={source} onChange={(e) => pick(e.target.value)}>
                      <option value="">请选择</option>
                      {choices.map((m) => (
                        <option value={m.id} key={m.id}>
                          {m.content}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Button
                    disabled={!from}
                    onClick={() =>
                      from &&
                      confirm(
                        '将两条记忆合并？',
                        <Facts
                          rows={[
                            ['保留', a.content],
                            ['移入历史', from.content],
                          ]}
                        />,
                        { type: 'merge', id, source },
                        true,
                      )
                    }
                  >
                    检查合并
                  </Button>
                </details>
              )}
            </>
          )}
          {p.extras?.('memory', id)}
        </Modal>
      )}
      {modal}
    </>
  );
}

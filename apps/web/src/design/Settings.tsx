import React, { useState } from 'react';
import {
  PageTitle,
  State,
  Button,
  Modal,
  Panel,
  Field,
  Filter,
  Status,
  Facts,
  Glyph,
  useAction,
} from './kit';
import type { View, Plugin, FriendField, Group } from './model';
export function PluginIcon({ kind }: { kind: Plugin['kind'] }) {
  return (
    <span className={'brandmark ' + kind}>
      {kind === 'bili' ? (
        <svg
          width="30"
          viewBox="0 0 32 32"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
        >
          <rect x="3" y="8" width="26" height="20" rx="6" />
          <path d="M10 3l5 5m7-5-5 5M10 16v4m12-4v4" />
        </svg>
      ) : (
        <Glyph name={kind === 'qq' ? 'chat' : 'plugin'} />
      )}
    </span>
  );
}
function Running({ item: a }: { item: Plugin }) {
  if (a.desiredEnabled === false) return <Status label={a.running ? '正在停用' : '已停用'} />;
  if (a.running === true) return <Status tone="ok" label="运行中" />;
  if (a.reason) return <Status tone="error" label="需要处理" />;
  return <Status label={a.desiredEnabled ? '等待恢复' : '状态未知'} />;
}
const modes = {
  close: '不参与群聊',
  listen: '只旁听，不回复',
  mention: '只回应 @ 或引用',
  natural: '平时旁听，合适时插话',
  active: '更积极地参与讨论',
};
export function Plugins({ data, port }: View) {
  const [id, select] = useState(''),
    [group, set] = useState('全部'),
    [pluginTab, setPluginTab] = useState('功能权限'),
    { confirm, modal } = useAction(port);
  const active = data.plugins.find((a) => a.id === id),
    list = data.plugins.filter(
      (a) =>
        group === '全部' ||
        (group === '已启用' ? a.desiredEnabled === true : a.desiredEnabled === false),
    );
  if (active) {
    const a = active;
    return (
      <>
        <div>
          <button className="link" onClick={() => select('')}>
            <Glyph name="arrow-left" />
            插件中心
          </button>
        </div>
        <div className="line">
          <PluginIcon kind={a.kind} />
          <div className="grow">
            <h1>{a.name}</h1>
            <Running item={a} />
          </div>
        </div>
        <Panel>
          <div className="row">
            <div className="grow">
              <h2>启用插件</h2>
              <p className="muted">
                {a.desiredEnabled === undefined
                  ? '尚未取得启用设置。'
                  : a.desiredEnabled
                    ? '服务重启后会尝试恢复，仍需有效授权。'
                    : '停用后，重启服务也不会自动打开。'}
              </p>
            </div>
            <Button
              disabled={!data.owner || !a.canToggle || a.desiredEnabled === undefined}
              onClick={() =>
                confirm(
                  a.desiredEnabled ? '停用插件？' : '启用插件？',
                  a.name + ' · 不会改变已有授权范围。',
                  { type: 'plugin', id, expectedVersion: a.version, enabled: !a.desiredEnabled },
                  !!a.desiredEnabled,
                )
              }
            >
              {a.desiredEnabled === undefined ? '未知' : a.desiredEnabled ? '停用' : '启用'}
            </Button>
          </div>
          {a.reason && <p className="alert">{a.reason}</p>}
        </Panel>
        <Filter labels={['账户连接','功能权限',...(a.kind==='qq'?['联系人','群聊']:a.kind==='bili'?['探索偏好']:['对象管理']),'自主策略','运行记录']} value={pluginTab} onChange={setPluginTab}/>
        {pluginTab==='功能权限' && <Panel className="stack"><h2>功能权限</h2><p className="muted">当前有效权限是交互场景查询结果，不代表后台自主行动授权。</p>{!a.capabilityViews?.length && <p>能力目录尚未读取。</p>}{a.capabilityViews?.map(c=><div key={c.key} className="stack"><strong>{c.title}</strong><p>{c.description}</p><p className="muted">{({implemented:'已实现',partial:'部分实现',draft_only:'仅草稿',unsupported:'未实现'} as Record<string,string>)[c.implementationStatus] || '状态未知'} · {c.verificationStatus==='verified_real'?'真实验证通过':'未确认真实平台验证'} · {c.userConfigured?'存在配置':'未确认配置'} · {c.effectiveAllowed?'当前允许':c.requiresApproval?'需要审批':'当前不允许'}</p>{c.reason && <p>{c.reason}</p>}{c.verificationNote && <p className="muted">{c.verificationNote}</p>}</div>)}<p className="muted">通用策略编辑等待明确的策略值及版本读取接口。</p>{port.extras?.('pluginCapabilityEditor',id)}</Panel>}
        {pluginTab==='联系人' && <Panel className="stack"><h2>逐好友权限</h2><Button disabled={!data.owner} onClick={()=>confirm('同步好友？','从已连接的 QQ 账户读取好友目录。',{type:'friendSync',id})}>同步好友</Button>{!a.friends && <p>尚未读取好友列表。</p>}{a.friends?.map(f=><div key={f.externalUserId} className="stack"><h3>{f.displayName || f.externalUserId}</h3><p className="muted">{f.relationship==='owner'?'主人':'第三方联系人'} · {f.isFriend?'好友':'非好友'}</p>{([['receivePrivate','接收私聊'],['replyPrivate','回复私聊'],['initiatePrivate','主动联系（仅草稿）']] as [FriendField,string][]).map(([field,label])=><Field key={field} label={label}><select disabled={!data.owner || !f.isFriend} value={f[field]===null?'inherit':String(f[field])} onChange={e=>confirm('修改好友权限？',label+' · '+(e.target.value==='true'?'允许':'禁止'),{type:'friend',id,friend:f,field,value:e.target.value==='true'})}><option value="inherit" disabled>继承（当前接口不支持恢复）</option><option value="true">允许</option><option value="false">禁止</option></select></Field>)}<p className="muted">QQ空间读取、评论及回复尚未实现。</p></div>)}{port.extras?.('pluginContacts',id)}</Panel>}
        {pluginTab==='探索偏好' && <Panel><h2>探索偏好</h2>{port.extras?.('pluginExplore',id) ?? <p>等待能力目录与探索策略接口。</p>}</Panel>}
        {pluginTab==='对象管理' && <Panel>{port.extras?.('pluginObjects',id) ?? <p>此插件未提供对象管理组件。</p>}</Panel>}
        {pluginTab==='自主策略' && <Panel><h2>自主行动与审批（全局）</h2><p>此策略影响所有插件，不是当前插件独立设置。</p>{port.extras?.('pluginPolicy',id) ?? <p>等待策略接口；不扩大现有授权。</p>}</Panel>}
        {pluginTab==='运行记录' && <Panel>{port.extras?.('pluginRuns',id) ?? <p>尚未取得运行记录。</p>}</Panel>}
        {(pluginTab==='账户连接'||pluginTab==='群聊') && <Panel className="stack">
          <div className="row">
            <div className="grow">
              <h2>账号连接</h2>
              <p className="muted">{a.login}</p>
            </div>
            {port.extras?.('connect', id)}
          </div>
          {a.kind === 'bili' && <p>读取热门列表不代表已经登录。扫码只在你主动发起登录时显示。</p>}
          {pluginTab==='群聊' && a.kind === 'qq' &&
            a.groups?.map((g) => (
              <Field
                key={g.groupId}
                label={'群聊 · ' + g.displayName}
                hint="未被 @ 或引用的消息不视为对她的提问。群聊与私聊分开。"
              >
                <select
                  disabled={!data.owner} value={g.enabled ? g.mode : 'close'}
                  onChange={(e) => {
                    const mode = e.target.value as keyof typeof modes;
                    confirm(
                      '调整这个群的参与方式？',
                      <Facts
                        rows={[
                          [g.displayName, modes[mode]],
                          ['接续话题', mode === 'natural' || mode === 'active' ? '允许' : '关闭'],
                          [
                            '另开话题',
                            g.allowProactiveTopic && (mode === 'natural' || mode === 'active')
                              ? '保留原授权'
                              : '关闭',
                          ],
                          [
                            '语音',
                            g.allowVoice && mode !== 'close' && mode !== 'listen'
                              ? '保留原授权'
                              : '关闭',
                          ],
                        ]}
                      />,
                      { type: 'group', id, group: g, mode },
                    );
                  }}
                >
                  {Object.entries(modes).map(([k, v]) => (
                    <option value={k} key={k}>
                      {v}
                    </option>
                  ))}
                </select>
              </Field>
            ))}
        {pluginTab==='群聊' && a.groups?.map(g=><div key={g.groupId} className="stack"><h3>{g.displayName} · 感知与预算</h3>{(['allowText','allowImage','allowAudio'] as const).map((field,i)=><Field key={field} label={['文字','图片','语音'][i]}><input type="checkbox" checked={g[field]===true} disabled={!data.owner || g[field]===undefined} onChange={e=>confirm('修改群感知权限？',g.displayName,{type:'groupLimits',id,group:g,patch:{[field]:e.target.checked}})}/></Field>)}{(['proactiveMaxPerHour','proactiveMaxPerDay','proactiveCooldownSeconds','dailyTokenBudget'] as const).map((field,i)=><Field key={field} label={['每小时主动发言上限','每日主动发言上限','冷却秒数','每日 Token 预算（当前实例共享统计）'][i]}><GroupNumber key={g.version+field} value={g[field]} max={[120,1000,86400,100000000][i]} nullable={field==='dailyTokenBudget'} disabled={!data.owner || g[field]===undefined} save={v=>confirm('修改群预算？',g.displayName,{type:'groupLimits',id,group:g,patch:{[field]:v}})}/></Field>)}</div>)}
        {pluginTab==='群聊' && port.extras?.('pluginGroupPolicy',id)}</Panel>}
        <Panel>
          <h2>能做什么</h2>
          <Facts rows={a.facts} />
          {a.kind === 'bili' && (
            <p className="muted">只获取标题或简介时，不计为看过视频。公开互动仍受审批限制。</p>
          )}
        </Panel>
        {port.extras?.('plugin', id)}
        <details className="panel">
          <summary>高级配置与诊断</summary>
          {a.diagnostics.map((v, i) => (
            <p key={i}>{v}</p>
          ))}
          {port.extras?.('pluginAdvanced', id)}
        </details>
        {modal}
      </>
    );
  }
  return (
    <>
      <PageTitle
        title="插件中心"
        description="管理她能连接的服务，以及在这些地方可以做的事。"
        action={port.extras?.('install')}
      />
      <Filter labels={['全部', '已启用', '已停用']} value={group} onChange={set} />
      <div className="tiles pluggrid">
        {list.map((a) => (
          <Panel className="plugin" key={a.id}>
            <div className="line">
              <PluginIcon kind={a.kind} />
              <h2 className="grow">{a.name}</h2>
              <Running item={a} />
            </div>
            <p className="grow">{a.summary}</p>
            <div className="row footer">
              <span className="muted grow">{a.login}</span>
              <Button onClick={() => {select(a.id);setPluginTab('功能权限')}} aria-label={'管理' + a.name}>
                管理
                <Glyph name="chevron-right" />
              </Button>
            </div>
          </Panel>
        ))}
      </div>
      {!list.length && <State kind="empty" text="没有符合条件的插件。" />}
      <details>
        <summary>不同场合下可用的工具</summary>
        {data.notes.tools.map((n) => (
          <p key={n.id}>
            {n.title} · {n.text}
          </p>
        ))}
        {port.extras?.('tools')}
      </details>
    </>
  );
}
export function Privacy({ data, port }: View) {
  const [id, select] = useState(''),
    { confirm, modal } = useAction(port),
    s = data.scopes.find((x) => x.id === id);
  return (
    <>
      <PageTitle
        title="权限与隐私"
        description="逐项决定哪些数据可以使用。打开详情，先看数据会发给谁。"
      />
      <div className="list">
        {data.scopes.map((a) => (
          <button className="entry line" key={a.id} onClick={() => select(a.id)}>
            <div className="grow">
              <h2>{a.title}</h2>
              <p>{a.purpose}</p>
              <div className="muted">{a.provider}</div>
            </div>
            <Status tone={a.granted ? 'ok' : 'neutral'} label={a.granted ? '已允许' : '未授权'} />
            <Glyph name="chevron-right" />
          </button>
        ))}
      </div>
      {!data.scopes.length && <State kind="empty" text="暂无可申请的权限。" />}
      {s && (
        <Modal title={s.title} close={() => select('')}>
          <Facts
            rows={[
              ['用途', s.purpose],
              ['数据', s.data],
              ['服务商', s.provider],
              ['期限', s.term],
              ['数据保留', s.retention],
              ['撤销', s.revocable ? s.revokeEffect || '可在此处撤销' : '不支持在此处撤销'],
            ]}
          />
          {s.blocked && <p className="alert">{s.blocked}</p>}
          <Button
            variant={s.granted ? 'danger' : 'primary'}
            disabled={!!s.blocked || (s.granted && !s.revocable)}
            onClick={() =>
              confirm(
                s.granted ? '撤销这项授权？' : '只授权这一项？',
                <>
                  <h2>{s.title}</h2>
                  <p>
                    {s.data} · {s.provider}
                  </p>
                  <p>
                    {s.term} · {s.retention}
                  </p>
                  {s.granted && <p>{s.revokeEffect}</p>}
                </>,
                { type: 'consent', id, allow: !s.granted },
                s.granted,
              )
            }
          >
            {s.granted ? '撤销授权' : '允许此功能'}
          </Button>
        </Modal>
      )}
      {modal}
      {port.extras?.('privacy')}
    </>
  );
}
export function Preferences({ data: d, port: p, path }: View & { path: string }) {
  const account = path === '/system',
    persona = path === '/partners';
  return (
    <>
      <PageTitle title={account ? '账户与安全' : persona ? '伙伴与人格' : '模型与能力'} />
      {account ? (
        <Panel className="stack">
          <h2>{d.account}</h2>
          <p>{d.owner ? '所有者' : '成员'}</p>
          {d.accountActions}
        </Panel>
      ) : persona ? (
        <Panel className="stack">
          <h2>{d.partner}</h2>
          <p>{d.activity}</p>
          {d.partnerSwitch}
        </Panel>
      ) : (
        <ModelSettings data={d} port={p} />
      )}
      {(account || persona) && p.extras?.(path)}
    </>
  );
}


function ModelSettings({data, port}: View) {
  const [tab, setTab] = useState('模型分配');
  const m = data.models;
  const slots = [
    ['conversation','主体认知 · L2','日常陪伴、自主判断与交流'],
    ['summarization','摘要任务路由','任务类型独立于 L1 认知层级'],
    ['planning','规划任务路由','任务类型独立于 L3 认知层级'],
    ['vision.analyze','视觉理解','图片与视频关键帧'],
    ['audio.transcribe','听觉理解','语音转写'],
    ['audio.synthesize','语音表达','文字转语音'],
    ['embedding','记忆向量','语义检索与匹配'],
  ];
  return <div className="stack model-settings">
    <p className="muted">管理她的认知引擎与感知能力。L0 由程序执行，不需要模型。</p>
    <Filter labels={['模型分配','模型服务','调用策略']} value={tab} onChange={setTab}/>
    {!m && <Panel><p>模型配置尚未加载，请使用现有管理面板查看实际配置。</p>{port.extras?.('modelLegacy')}</Panel>}
    {tab === '模型分配' && <>
      <h2>认知与任务路由</h2>{port.extras?.('cognitivePolicy')}
      {slots.map(([key,title,desc],i)=>{const slot=m?.slots.find(x=>x.key===key); return <React.Fragment key={key}>
        {i===3 && <h2>感知与基础能力</h2>}
        <Panel className="stack model-slot"><h3>{title}</h3><p className="muted">{desc}</p>
          <div className="model-row"><div><strong>{slot?.model ?? (m?'未配置':'尚未读取')}</strong><p className="muted">{slot?.provider ?? ''}{slot?.network ? ' · '+slot.network : ''}</p></div>{port.extras?.('modelSlot',key)}</div>
          {key==='summarization' && port.extras?.('modelTasks')}
        </Panel></React.Fragment>})}
    </>}
    {tab === '模型服务' && <><div className="model-row"><h2>已添加服务</h2>{port.extras?.('modelAdd')}</div>
      {m?.services.map(s=><Panel key={s.id} className="stack model-slot"><div className="model-row"><h3>{s.name}</h3><span className="muted">{s.status}</span></div><p>{s.model}</p><p className="muted">{s.network}</p><div className="model-row">{port.extras?.('modelService',s.id)}</div></Panel>)}
      {m && !m.services.length && <Panel>尚未添加模型服务。</Panel>}
    </>}
    {tab === '调用策略' && <><Panel className="stack"><h2>任务分配</h2><p className="muted">按任务类型选择专业模型；认知层级不等于模型数量。</p>{m?.tasks.map(t=><div key={t.key} className="model-row"><div><strong>{t.title}</strong><p className="muted">{t.model}</p></div>{port.extras?.('modelTask',t.key)}</div>)}{port.extras?.('modelTasks')}</Panel><Panel className="stack"><h2>预算与降级</h2><p className="muted">沿用现有预算、并发、权限和降级规则，不自动绕过网络或隐私限制。</p>{port.extras?.('modelPolicy')}</Panel></>}
    <div><Button onClick={()=>port.go('/settings/network')}>管理网络与代理 <Glyph name="chevron-right"/></Button></div>
  </div>;
}

function GroupNumber({value,max,nullable,disabled,save}:{value:number|null|undefined;max:number;nullable:boolean;disabled:boolean;save:(v:number|null)=>void}) {const [v,set]=useState(value==null?'':String(value)); const valid=v===''?nullable:Number.isInteger(Number(v))&&Number(v)>=0&&Number(v)<=max; return <div className="row"><input type="number" min={0} max={max} value={v} disabled={disabled} onChange={e=>set(e.target.value)}/><Button disabled={disabled||!valid} onClick={()=>save(v===''?null:Number(v))}>保存</Button></div>;}

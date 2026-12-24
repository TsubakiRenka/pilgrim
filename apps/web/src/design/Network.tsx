import React, { useState } from 'react';
import { PageTitle, Button, Modal, Field, Filter, Facts, Panel, State, Status, useAction } from './kit';
import type { View, Change } from './model';
export function NetworkPage({ data, port }: View) {
  const n = data.network,
    c = n.controller,
    [page, tab] = useState('概览'),
    [edit, set] = useState(''),
    [error, fail] = useState(''),
    [busy, lock] = useState(false),
    { confirm, modal } = useAction(port);
  const sub = edit === '订阅',
    control = edit === '控制器';
  const add = (s: string) => {
    set(s);
    fail('');
  };
  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget),
      get = (k: string) => String(form.get(k) ?? '').trim();
    const url = get('url'),
      name = get('name'),
      protocol = get('protocol') === 'socks5' ? 'socks5' : 'http';
    try {
      const u = new URL(url);
      if (
        control
          ? !['https:', 'http:'].includes(u.protocol)
          : sub
            ? u.protocol !== 'https:'
            : u.protocol !== protocol + ':'
      )
        throw Error();
      if ((sub || control) && (u.username || u.password)) throw Error();
      if (!control && !name) throw Error();
    } catch {
      fail('请检查名称、完整地址和协议。');
      return;
    }
    let action: Change;
    if (control) {
      const groups = get('groups')
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (!groups.length) {
        fail('至少指定一个允许管理的代理组。');
        return;
      }
      action = {
        type: 'mihomo',
        enabled: true,
        controllerUrl: url,
        secret: get('secret') || undefined,
        allowedGroups: groups,
      };
    } else action = sub ? { type: 'subscription', name, url } : { type: 'node', name, protocol, url };
    lock(true);
    fail('');
    try {
      await port.save(action);
      add('');
    } catch {
      fail('未能保存，请检查服务是否可用、地址和凭据是否正确。');
    } finally {
      lock(false);
    }
  }
  return (
    <>
      <PageTitle
        title="网络与代理"
        description="未指定路线时沿用上级配置。指定的代理不可用时，请求会停止。"
      />
      <Filter labels={['概览', '节点', '模型分配', '订阅', '高级设置']} value={page} onChange={tab} />
      {page === '概览' && (
        <>
          <Panel>
            <h2>当前连接方式</h2>
            <Facts rows={n.targets.map((t) => [t.title, t.route])} />
            <Button onClick={() => tab('模型分配')}>调整分配</Button>
          </Panel>
          <Panel>
            <h2>代理服务</h2>
            <Facts
              rows={[
                ['可选节点', n.nodes.filter((a) => a.enabled).length],
                ['订阅', n.subscriptions.length],
                ['Mihomo', c.status],
              ]}
            />
            <p className="muted">节点测试、控制器可达和目标模型可用需要分别验证。</p>
          </Panel>
        </>
      )}
      {page === '模型分配' && (
        <>
          <p>单个模型的设置优先于连接设置。选“继承”会移除本级规则。</p>
          {n.targets.map((t) => (
            <Panel key={t.type + t.id}>
              <Field label={t.title} hint={t.locked || t.purpose + ' · 当前 ' + t.route}>
                <select
                  disabled={!!t.locked}
                  value={t.mode === 'proxy' ? 'node:' + t.proxyId : t.mode}
                  onChange={(e) => {
                    const value = e.target.value,
                      mode = value === 'direct' ? 'direct' : value === 'inherit' ? 'inherit' : 'proxy';
                    confirm('更改网络路线？', t.title + ' → ' + e.target.selectedOptions[0].text, {
                      type: 'assign',
                      targetId: t.id,
                      targetType: t.type,
                      mode,
                      proxyId: mode === 'proxy' ? value.slice(5) : undefined,
                    });
                  }}
                >
                  <option value="inherit">继承</option>
                  <option value="direct">直连</option>
                  {t.mode === 'proxy' && !n.nodes.some((a) => a.id === t.proxyId) && (
                    <option disabled value={'node:' + t.proxyId}>
                      原代理不可用
                    </option>
                  )}
                  {n.nodes.map((a) => (
                    <option key={a.id} value={'node:' + a.id} disabled={!a.enabled}>
                      {a.name}
                      {a.enabled ? '' : '（停用）'}
                    </option>
                  ))}
                </select>
              </Field>
            </Panel>
          ))}
          {!n.targets.length && <State kind="empty" text="请先在模型与能力里添加连接。" />}
        </>
      )}
      {page === '节点' && (
        <>
          <div>
            <Button variant="primary" onClick={() => add('节点')}>
              添加节点
            </Button>
          </div>
          {!n.nodes.length && <State kind="empty" text="可添加 HTTP 或 SOCKS5 代理。" />}
          {n.nodes.map((a) => (
            <Panel className="row" key={a.id}>
              <div className="grow">
                <h2>{a.name}</h2>
                <p className="muted">
                  {a.protocol} · {a.enabled ? a.test : '已停用'}
                </p>
              </div>
              <Button
                disabled={!a.enabled}
                onClick={() =>
                  confirm('测试节点连接？', '仅测试代理连通性，模型可用性需要单独验证。', {
                    type: 'test',
                    id: a.id,
                  })
                }
              >
                测试
              </Button>
              <Button
                variant="danger"
                onClick={() =>
                  confirm(
                    '移除节点？',
                    '使用此节点的路线可能中断，请先核对分配。',
                    { type: 'removeNode', id: a.id },
                    true,
                  )
                }
              >
                移除
              </Button>
            </Panel>
          ))}
          {c.enabled &&
            c.groups.map((g) => (
              <Panel key={g.name}>
                <div className="stack">{g.nodes.map(node=>{const h=g.health?.find(x=>x.node===node);return <div className="row" key={node}><span className="grow">{node}</span><span>{h?.status==='healthy'?'可用':h?.status==='unhealthy'?'不可用':'待检测'} {h?.latencyMs != null ? h.latencyMs+' ms':''}</span></div>})}</div>
                <Button disabled={!data.owner} onClick={()=>confirm('检测节点延迟？','仅检测授权组，不切换节点。',{type:'latency',group:g.name})}>检测延迟</Button>
                <Field label={'受控组 · ' + g.name} hint="切换会影响使用该代理组的其他连接。">
                  <select
                    value={g.current}
                    onChange={(e) =>
                      confirm('切换受控组的节点？', g.name + ' → ' + e.target.value, {
                        type: 'select',
                        group: g.name,
                        node: e.target.value,
                      })
                    }
                  >
                    {g.nodes.map((a) => (
                      <option key={a}>{a}</option>
                    ))}
                  </select>
                </Field>
              </Panel>
            ))}
        </>
      )}
      {page === '订阅' && (
        <>
          <p>
            可导入兼容的 Clash 配置。部分协议仅显示摘要，不能作为可执行节点。更新失败时保留上次配置。
          </p>
          <div>
            <Button variant="primary" onClick={() => add('订阅')}>
              添加订阅
            </Button>
          </div>
          {!n.subscriptions.length && <State kind="empty" text="还没有订阅。" />}
          {n.subscriptions.map((s) => (
            <Panel className="row" key={s.id}>
              <div className="grow">
                <h2>{s.name}</h2>
                <p className="muted">{s.summary}</p><Facts rows={[[ '直接导入',s.directImportableNodeCount ?? '未知'],['Mihomo 托管',s.mihomoManagedNodeCount ?? '未知'],['刷新周期',s.refreshIntervalMinutes == null?'未知':s.refreshIntervalMinutes+' 分钟'],['下次更新',s.nextRefreshAt ?? '未知'],['连续失败',s.consecutiveFailures ?? '未知']]}/>{port.extras?.('subscriptionPolicy',s.id)}
              </div>
              <Button
                onClick={() =>
                  confirm('更新订阅？', '将由服务器请求已保存的地址。', { type: 'refresh', id: s.id })
                }
              >
                更新
              </Button>
              <Button
                variant="danger"
                onClick={() =>
                  confirm(
                    '移除订阅？',
                    '同时移除派生节点及修订记录。',
                    { type: 'removeSubscription', id: s.id },
                    true,
                  )
                }
              >
                移除
              </Button>
            </Panel>
          ))}
        </>
      )}
      {page === '高级设置' && (
        <>
          <Panel className="stack">
            <h2>Mihomo 控制器</h2><p>控制器、节点及目标模型 API 的检测结果独立。</p>{port.extras?.('mihomoPolicy')}<Button disabled={!data.owner || !c.enabled} onClick={()=>confirm('执行故障转移？','仅在授权组内切换健康节点，不回退直连。',{type:'failover'})}>执行故障转移</Button>
            <Status label={c.status} />
            <p>仅连接已有的内网服务，单独授权指定代理组。不会在此安装或启动容器。</p>
            <div className="row">
              <Button onClick={() => add('控制器')}>{c.enabled ? '重新配置' : '连接控制器'}</Button>
              {c.enabled && (
                <Button
                  onClick={() =>
                    confirm(
                      '关闭控制器连接？',
                      '不再控制外部服务。',
                      { type: 'mihomo', enabled: false },
                      true,
                    )
                  }
                >
                  关闭连接
                </Button>
              )}
            </div>
          </Panel>
          {port.extras?.('networkAdvanced')}
        </>
      )}
      {edit && (
        <Modal title={control ? '连接 Mihomo' : '添加' + edit} busy={busy} close={() => add('')}>
          <form className="stack" autoComplete="off" onSubmit={submit}>
            {!control && (
              <Field label="名称">
                <input name="name" required maxLength={80} />
              </Field>
            )}
            {!control && !sub && (
              <Field label="协议">
                <select name="protocol">
                  <option value="http">HTTP</option>
                  <option value="socks5">SOCKS5</option>
                </select>
              </Field>
            )}
            <Field
              label={control ? '内网控制地址' : sub ? 'HTTPS 订阅地址' : '完整代理地址'}
              hint="只在提交时使用，不回显已保存的地址或密钥。"
            >
              <input
                type="password"
                required
                name="url"
                autoComplete="new-password"
                placeholder={sub ? 'https://…' : control ? 'http://…' : '协议://主机:端口'}
              />
            </Field>
            {control && (
              <>
                <Field label="控制密钥">
                  <input type="password" name="secret" autoComplete="new-password" />
                </Field>
                <Field label="允许控制的组" hint="多组用逗号分开">
                  <input name="groups" required />
                </Field>
              </>
            )}
            {error && <State kind="error" text={error} />}
            <Button type="submit" busy={busy} variant="primary">
              {control ? '验证并启用' : '保存'}
            </Button>
          </form>
        </Modal>
      )}
      {modal}
    </>
  );
}

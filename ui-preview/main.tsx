import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Pilgrim, Boundary, type ScreenState } from '../apps/web/src/design/Pilgrim';
import {
  Panel,
  PageTitle,
  Button,
  Modal,
  Field,
  PluginCard,
  Status,
  Glyph,
} from '../apps/web/src/design/kit';
import type { Port, PageData, Asset } from '../apps/web/src/design/model';
import { initial } from './fixtures';
const getPath = () => location.hash.slice(1) || '/chat';
const states: ScreenState[] = ['loading', 'empty', 'error', 'unauthorized', 'disabled'];
function Guide() {
  const [test, set] = useState(false);
  return (
    <>
      <PageTitle title="组件与页面样板" description="供开发时核对字号、间距、状态和交互。" />
      <div className="tiles">
        <PluginCard
          name="天气插件"
          description="按指定城市查看天气。此处只用于演示扩展卡片。"
          status="未连接"
          tone="neutral"
          onManage={() => set(true)}
        />
        <Panel className="stack">
          <Field label="城市" hint="表单与帮助文字">
            <input placeholder="输入所在城市" />
          </Field>
          <div className="row">
            <Button variant="primary" onClick={() => set(true)}>
              预览弹窗
            </Button>
            <Button disabled>不可用</Button>
            <Button busy>保存</Button>
          </div>
          <div className="row">
            <Status label="运行中" tone="ok" />
            <Status label="连接失败" tone="error" />
          </div>
        </Panel>
      </div>
      {states.map((s) => (
        <Panel key={s}>
          <Boundary state={s} retry={() => set(true)} />
        </Panel>
      ))}
      {test && (
        <Modal title="扩展示例" close={() => set(false)}>
          这个示例复用了卡片、表单、状态与对话框。<Button onClick={() => set(false)}>知道了</Button>
        </Modal>
      )}
    </>
  );
}
function Demo() {
  const [path, route] = useState(getPath),
    [dark, theme] = useState(false),
    [d, update] = useState(initial),
    [menu, open] = useState(false),
    [state, set] = useState<ScreenState>(),
    [toast, show] = useState(''),
    [info, see] = useState('');
  useEffect(() => {
    const nav = () => {
      route(getPath());
      set(undefined);
      open(false);
    };
    addEventListener('hashchange', nav);
    return () => removeEventListener('hashchange', nav);
  }, []);
  useEffect(() => {
    if (toast) {
      const h = setTimeout(() => show(''), 2800);
      return () => clearTimeout(h);
    }
  }, [toast]);
  const go = (s: string) => {
    location.hash = s;
    open(false);
    set(undefined);
  };
  const demo = (label: string, desc: string) => <Button onClick={() => see(desc)}>{label}</Button>;
  const port: Port = {
    go,
    retry: () => set(undefined),
    extras: (k, id) => {
      if (k === 'connect' && id === 'bili')
        return demo('扫码登录', '正式接入后，点击此处才会申请二维码。预览不发起登录，也不下载应用。');
      if (k === 'connect' && id === 'qq')
        return demo('连接设置', '这里接入现有 OneBot 连接表单。离线样板不收集令牌。');
      if (k === '/partners')
        return (
          <Panel className="stack">
            <h2>说话与相处</h2>
            <p>平时话不多，偶尔会很想和你待在一起。</p>
            {demo('管理人设版本', '合并时接入伙伴页原有的形象、人设版本与删除确认。')}
          </Panel>
        );
      if (k === 'install')
        return demo('安装插件', '正式版调用现有安装与权限核对面板。离线样板不读取插件包。');
      if (k === 'audit')
        return (
          <Panel>
            <h2>高级工具</h2>
            <p>事件记录、知识证据、记忆质量与修复工具在集成时接回原管理面板。</p>
          </Panel>
        );
      if (k === 'model')
        return demo('选择服务', '模型凭据仍由原连接表单处理。网络分配请进入网络与代理。');
      if (k === 'simulator') return <p>开发模式样例。没有接入物理设备。</p>;
    },
    impact: async (id) => ({
      confirmationFingerprint: 'demo-only',
      mediaId: id,
      lines: [
        ['引用消息', String(d.messages.filter((m) => m.assets?.some((a) => a.id === id)).length)],
        ['关联记忆', '0'],
        ['相册', '共享同一个原件'],
      ],
    }),
    send: async (text, files) => {
      const assets: Asset[] = files.map((f) => ({
        kind: f.type.startsWith('image/')
          ? 'image'
          : f.type.startsWith('audio/')
            ? 'audio'
            : f.type.startsWith('video/')
              ? 'video'
              : 'file',
        title: f.name,
        size: f.size,
        source: '本地预览',
        understanding: '未上传或分析',
        id: crypto.randomUUID(),
        url: URL.createObjectURL(f),
        links: ['本地草稿演示'],
      }));
      update((v) => ({
        ...v,
        messages: [
          ...v.messages,
          {
            id: crypto.randomUUID(),
            text,
            assets,
            source: 'Web',
            scope: '仅本页可见',
            mine: true,
            time: '本地预览',
          },
        ],
        assets: [...assets, ...v.assets],
      }));
    },
    save: async (a) => {
      const v = structuredClone(d),
        n = v.network;
      let status = '已更改离线样例';
      switch (a.type) {
        case 'friend': {const f=v.plugins.find(t=>t.id===a.id)!.friends!.find(f=>f.externalUserId===a.friend.externalUserId)!;f[a.field]=a.value;f.version++;break;}
        case 'friendSync': throw {code:'PREVIEW'};
        case 'groupLimits': {const g=v.plugins.find(t=>t.id===a.id)!.groups!.find(g=>g.groupId===a.group.groupId)!;Object.assign(g,a.patch);g.version++;break;}
        case 'plugin': {
          const t = v.plugins.find((t) => t.id === a.id)!;
          t.desiredEnabled = a.enabled;
          t.running = a.enabled;
          t.version++;
          break;
        }
        case 'group': {
          const g = v.plugins
            .find((t) => t.id === a.id)!
            .groups!.find((g) => g.groupId === a.group.groupId)!;
          g.mode = a.mode;
          g.version++;
          g.enabled = a.mode !== 'close';
          g.allowNaturalContinuation = ['natural', 'active'].includes(a.mode);
          break;
        }
        case 'consent':
          v.scopes.find((s) => s.id === a.id)!.granted = a.allow;
          break;
        case 'memory': {
          const m = v.memories.find((t) => t.id === a.id)!;
          m.status = a.action === 'retract' ? 'retracted' : 'validated';
          m.uncertainty = a.action === 'retract' ? '已撤回' : '用户已确认';
          if (m.status === 'validated') m.semanticKindLabel = '用户确认';
          m.version++;
          break;
        }
        case 'merge':
          v.memories.find((t) => t.id === a.source)!.status = 'superseded';
          v.memories.find((t) => t.id === a.id)!.history.push('已并入来源记录');
          break;
        case 'pause':
          v.paused = a.paused;
          v.relationshipVersion++;
          break;
        case 'visibility':
          v.diary.find((t) => t.id === a.id)!.visibility = a.visibility;
          break;
        case 'publish': {
          const t = v.diary.find((t) => t.id === a.id)!;
          t.pending = true;
          v.notes.pending.push({
            id: t.id,
            title: '申请公开 · ' + t.title,
            text: t.text,
            detail: '通过后其他人也能看到此版本。',
            date: t.date,
            source: '第 ' + t.version + ' 版',
          });
          break;
        }
        case 'decision': {
          v.notes.pending = v.notes.pending.filter((t) => t.id !== a.id);
          const entry = v.diary.find(
            (i) => i.id === a.id || (a.id === '公开一篇日记' && i.title === '站台的风'),
          );
          if (entry) {
            entry.pending = false;
            if (a.approve) entry.visibility = 'public';
          }
          break;
        }
        case 'description':
          v.assets.find((t) => t.id === a.id)!.description = a.description;
          break;
        case 'delete': {
          const id = a.impact.mediaId;
          const url = v.assets.find((t) => t.id === id)?.url;
          if (url?.startsWith('blob:')) URL.revokeObjectURL(url);
          v.assets = v.assets.filter((t) => t.id !== id);
          v.albumIds = v.albumIds.filter((i) => i !== id);
          v.messages.forEach((m) => {
            m.assets = m.assets?.filter((t) => t.id !== id);
          });
          if (v.banner === url) v.banner = undefined;
          v.diary.forEach((t) => {
            if (t.image === url) t.image = undefined;
          });
          break;
        }
        case 'assign': {
          const t = n.targets.find((t) => t.id === a.targetId)!;
          t.mode = a.mode;
          t.proxyId = a.proxyId;
          t.route =
            a.mode === 'direct'
              ? '直连'
              : a.mode === 'inherit'
                ? '继承 · 直连'
                : n.nodes.find((x) => x.id === a.proxyId)!.name;
          break;
        }
        case 'node':
          n.nodes.push({
            id: crypto.randomUUID(),
            name: a.name,
            protocol: a.protocol,
            enabled: true,
            test: '未测试',
          });
          break;
        case 'removeNode':
          n.nodes = n.nodes.filter((t) => t.id !== a.id);
          n.targets.forEach((t) => {
            if (t.proxyId === a.id) t.route = '原代理不可用，已阻断';
          });
          break;
        case 'subscription':
          n.subscriptions.push({ id: crypto.randomUUID(), name: a.name, summary: '离线样例 · 未下载' });
          break;
        case 'removeSubscription':
          n.subscriptions = n.subscriptions.filter((t) => t.id !== a.id);
          break;
        case 'refresh':
        case 'test':
        case 'mihomo':
        case 'select':
          throw { code: 'PREVIEW' };
      }
      v.pendingCount = v.notes.pending.length;
      update(v);
      show(status);
    },
  };
  const data: PageData = {
    ...d,
    accountActions: (
      <div className="row">
        {demo('修改密码', '正式接入原账户表单。')}
        {demo('退出登录', '离线预览没有登录会话。')}
      </div>
    ),
    chatTools: demo('拍照、录音与屏幕截图', '真实采集需在原应用逐次授权。这里可直接粘贴系统截图。'),
  };
  return (
    <Pilgrim
      data={data}
      port={port}
      pathname={path}
      theme={dark ? 'dark' : 'light'}
      toggle={() => theme(!dark)}
      state={state}
      extension={path === '/guide' ? <Guide /> : undefined}
      utility={
        <>
          <button onClick={() => open(true)}>
            <Glyph name="grid" />
            离线预览
          </button>
          {menu && (
            <Modal title="离线预览" close={() => open(false)}>
              <p>所有内容都是样例。操作只在当前页面生效，刷新还原。请勿输入真实密码或订阅地址。</p>
              <Button onClick={() => go('/guide')}>组件与页面样板</Button>
              <Button
                onClick={() => {
                  theme(!dark);
                  open(false);
                }}
              >
                {dark ? '浅色模式' : '深色模式'}
              </Button>
              <Field label="预览页面状态">
                <select
                  value={state || ''}
                  onChange={(e) => {
                    set((e.target.value as ScreenState) || undefined);
                    open(false);
                  }}
                >
                  <option value="">正常</option>
                  {states.map((s, i) => (
                    <option key={s} value={s}>
                      {['加载中', '空白', '失败', '无权限', '未启用'][i]}
                    </option>
                  ))}
                </select>
              </Field>
              <Button
                onClick={() => {
                  update({ ...d, developer: !d.developer });
                  go('/audit');
                }}
              >
                {d.developer ? '关闭' : '打开'}开发者样例
              </Button>
              <Button onClick={() => location.reload()}>重置演示</Button>
            </Modal>
          )}
          {info && (
            <Modal title="接入说明" close={() => see('')}>
              {info}
            </Modal>
          )}
          {toast && (
            <span role="status" className="toast">
              {toast}
            </span>
          )}
        </>
      }
    />
  );
}
createRoot(document.querySelector('#app')!).render(<Demo />);

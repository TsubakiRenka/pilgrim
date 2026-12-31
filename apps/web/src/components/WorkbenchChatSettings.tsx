import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { WorkbenchChatPreferences } from '@pilgrim/contracts';
import { api, getActiveAgentId } from '../api/client';
import { Button, ErrorText, Field, Select } from './ui';

const path = '/workbench/chat';
export function WorkbenchChatSettings({ scope, agentId }: { scope: string; agentId: string }) {
  const { data, error, refetch, isFetching } = useQuery({
    queryKey: ['workbench-chat', scope],
    queryFn: () => api.get<WorkbenchChatPreferences>(path),
    gcTime: 0,
    retry: false,
  });
  const [draft, setDraft] = useState<WorkbenchChatPreferences>();
  const [problem, warn] = useState<unknown>();
  const [message, say] = useState('');
  const [busy, setBusy] = useState(false);
  const selected = data?.peers.some((p) => p.key === data.qqBinding);
  const status = !data
    ? error
      ? '读取失败'
      : '读取中…'
    : data.qqBinding
      ? selected
        ? '已允许 QQ 私聊'
        : '请重新选择 QQ'
      : data.natural
        ? '已开启自然语言'
        : '仅 Web 指令';
  const current = draft ?? data;
  const unavailable = !!current?.qqBinding && !data?.peers.some((p) => p.key === current.qqBinding);
  function change(value: Partial<WorkbenchChatPreferences>) {
    if (current) setDraft({ ...current, ...value });
    say('');
    warn(null);
  }
  async function save() {
    if (!draft || busy || getActiveAgentId() !== agentId) return;
    setBusy(true);
    warn(null);
    say('');
    try {
      const { natural, qqBinding, version } = draft;
      await api.post(path, { natural, qqBinding, version });
      if (getActiveAgentId() === agentId) {
        const result = await refetch();
        if (!result.error) say('已保存私聊设置。');
      }
    } catch (e) {
      warn(e);
      if (getActiveAgentId() === agentId) await refetch();
    } finally {
      setDraft(undefined);
      setBusy(false);
    }
  }
  return (
    <details className="sub-card wb-access wb-chat-settings">
      <summary className="details-summary">私聊记账与台账 · {status}</summary>
      <div className="stack-sm">
        <ErrorText error={problem ?? error} />
        {current && (
          <>
            <label className="check-row">
              <input
                type="checkbox"
                disabled={busy}
                checked={current.natural}
                onChange={(e) => change({ natural: e.target.checked })}
              />
              允许自然语言记账
            </label>
            <p>
              开启后，「午饭花了 28 元」「昨天在日本收了台 RB67，花了 12000
              日元」等明确说法会直接入账。五分钟内可用「这台」「这批」接着说。
            </p>
            <Field
              label="允许操作的主人 QQ"
              hint="只用选中的私聊，同一伙伴的 Web 和 QQ 各自记住最近的机器。群聊和其他好友无权操作。"
            >
              <Select
                aria-label="允许操作的主人 QQ"
                value={current.qqBinding ?? ''}
                disabled={busy}
                onChange={(e) => change({ qqBinding: e.target.value || null })}
              >
                <option value="">关闭，仅 Web</option>
                {unavailable && (
                  <option disabled value={current.qqBinding!}>
                    绑定已变化，请重选
                  </option>
                )}
                {data?.peers.map((p) => (
                  <option key={p.key} value={p.key}>
                    {p.label}
                  </option>
                ))}
              </Select>
            </Field>
            {!data?.peers.length && (
              <p className="muted">先到 QQ 插件里核对机器人 QQ 号，绑定当前伙伴和主人 QQ 并启用插件，再刷新绑定。</p>
            )}
            <p className="muted">
              沿用下方连接和直记权限。选中 QQ 后，账务回执会发送到该 QQ
              私聊。关闭自然语言仍可用「记账」「台账」指令。
            </p>
            <div className="cluster">
              <Button disabled={busy || isFetching || !draft || unavailable} onClick={() => void save()}>
                保存私聊设置
              </Button>
              <Button
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  setDraft(undefined);
                  say('');
                  warn(null);
                  void refetch();
                }}
              >
                刷新绑定
              </Button>
            </div>
            {message && <p role="status">{message}</p>}
          </>
        )}
      </div>
    </details>
  );
}

import { InfoBanner, PageHeader } from '../components/ui';
import { ChannelConnectionPanel } from '../components/ChannelConnectionPanel';

/**
 * 旧 /channels 深链兼容入口：复用插件详情中的同一渠道连接组件，不形成第二套写入逻辑。
 */
export default function Channels() {
  return (
    <div className="space-y-4">
      <PageHeader
        eyebrow="设置 · 插件中心"
        title="渠道兼容入口（实验性）"
        description="渠道为实验性兼容入口：连接、身份绑定与测试发送已归并到插件中心的 QQ 插件 / B站 插件详情；此处保留旧深链，使用同一个唯一写入组件。"
      />
      <InfoBanner tone="amber">
        渠道连接、QQ 首次连接向导与 B站扫码登录已归并到插件中心对应插件详情；真实平台外发、发帖、评论和私信仍需项目负责人明确授权并完成平台实测，本页仅保留旧深链兼容。
      </InfoBanner>
      <ChannelConnectionPanel />
    </div>
  );
}
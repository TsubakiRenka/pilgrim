import { Link } from 'react-router-dom';
import { Card, PageHeader } from '../components/ui';

const ENTRIES = [
  { to: '/ops', title: '运维与用量', desc: '队列/死信、健康摘要、保留期演练与删除对账、用量成本。' },
  { to: '/audit', title: '审计日志', desc: '按动作类型查看最小化审计记录。' },
  { to: '/settings', title: '账户与模型设置', desc: '账户安全、改密码、Provider 与模型能力。' },
  { to: '/privacy', title: '隐私与数据', desc: '导出/删除任务与回执、同意管理。' },
];

export default function SystemHub() {
  return (
    <div className="space-y-5">
      <PageHeader title="系统与账户" description="运维、审计、账户与隐私入口；写入操作仅 owner 可见并由后端强制校验。" />
      <div className="grid gap-3 sm:grid-cols-2">
        {ENTRIES.map((e) => (
          <Link key={e.to} to={e.to} className="block rounded-xl border border-slate-200 bg-white p-4 hover:border-indigo-200 hover:bg-indigo-50/30">
            <div className="text-sm font-semibold text-slate-800">{e.title}</div>
            <p className="mt-1 text-xs leading-relaxed text-slate-600">{e.desc}</p>
          </Link>
        ))}
      </div>
      <Card>
        <div className="text-sm font-semibold text-slate-800">关于与版本</div>
        <p className="mt-1 text-xs text-slate-600">
          陪伴型 AI v0.3 本地实现（Phase 6 产品壳）。单用户 owner 模式；非 owner 前端隐藏写操作，后端仍强制授权与 CSRF 校验。
        </p>
      </Card>
    </div>
  );
}
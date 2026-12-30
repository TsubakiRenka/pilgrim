import { Tabs } from './ui';

interface SettingsTabsProps {
  label: string;
  advanced: boolean;
  onChange: (advanced: boolean) => void;
}

/** 仅切换当前设置的可见范围。表单、权限和提交动作由各设置页管理。 */
export function SettingsTabs({ label, advanced, onChange }: SettingsTabsProps) {
  return (
    <Tabs
      ariaLabel={label}
      className="settings-levels"
      tabs={[{ key: 'general', label: '常规设置' }, { key: 'advanced', label: '高级设置' }]}
      value={advanced ? 'advanced' : 'general'}
      onChange={(key) => onChange(key === 'advanced')}
    />
  );
}

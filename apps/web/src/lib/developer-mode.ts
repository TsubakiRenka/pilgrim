import { useSyncExternalStore } from 'react';

const STORAGE_KEY = 'pilgrim:developer-mode';
const EVENT = 'pilgrim:developer-mode-change';
let memoryValue: boolean | null = null;
const listeners = new Set<() => void>();

function readStorage(): boolean {
  if (memoryValue !== null) return memoryValue;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    memoryValue = raw === '1';
  } catch {
    memoryValue = false;
  }
  return memoryValue;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY) {
      memoryValue = null;
      listeners.forEach((fn) => fn());
    }
  };
  const onLocal = () => listeners.forEach((fn) => fn());
  window.addEventListener('storage', onStorage);
  window.addEventListener(EVENT, onLocal);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(EVENT, onLocal);
  };
}

export function setDeveloperMode(enabled: boolean): void {
  memoryValue = enabled;
  try {
    window.localStorage.setItem(STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    // 浏览器禁用本地存储时仍可在当前页面内切换，不伪造服务端开关。
  }
  window.dispatchEvent(new Event(EVENT));
  listeners.forEach((fn) => fn());
}

/**
 * 全局开发者模式仅控制当前浏览器是否显示 manifest、实例 ID、原始配置与维护操作，
 * 不改变任何服务端权限、白名单或对外发送策略。
 */
export function useDeveloperMode(): [boolean, (enabled: boolean) => void] {
  const enabled = useSyncExternalStore(subscribe, readStorage, () => false);
  return [enabled, setDeveloperMode];
}
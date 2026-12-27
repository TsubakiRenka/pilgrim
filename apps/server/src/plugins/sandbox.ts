import type { PluginManifest } from '@pilgrim/contracts';

export interface SandboxStatus {
  thirdPartyRunnable: boolean;
  mode: 'container' | 'unconfigured';
  runtime: string | null;
  reason: string | null;
}

export function getSandboxStatus(env: NodeJS.ProcessEnv = process.env): SandboxStatus {
  const runtime = env.PLUGIN_CONTAINER_RUNTIME?.trim() || '';
  if (env.PLUGIN_SANDBOX === 'container' && runtime) {
    return { thirdPartyRunnable: true, mode: 'container', runtime, reason: null };
  }
  return {
    thirdPartyRunnable: false,
    mode: 'unconfigured',
    runtime: runtime || null,
    reason: '第三方插件仅允许容器沙箱运行：需设置 PLUGIN_SANDBOX=container 与 PLUGIN_CONTAINER_RUNTIME（docker/podman）',
  };
}

export interface SandboxCommand {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export const SANDBOX_IMAGE = 'companion-plugin-sandbox:latest';

/**
 * 第三方插件容器沙箱参数：无网络、只读根、drop ALL、PID/内存/CPU 限额，
 * 只挂载插件目录只读与插件数据目录，环境变量仅实例 token。
 */
export function buildSandboxCommand(params: {
  runtime: string;
  pluginDir: string;
  dataDir: string;
  token: string;
  entryArgs: string[];
  image?: string;
}): SandboxCommand {
  return {
    command: params.runtime,
    args: [
      'run',
      '--rm',
      '-i',
      '--pull=never',
      '--workdir', '/plugin',
      '--network',
      'none',
      '--read-only',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--pids-limit',
      '128',
      '--memory',
      '256m',
      '--cpus',
      '0.5',
      '-v',
      `${params.pluginDir}:/plugin:ro`,
      '--tmpfs',
      '/tmp:rw,noexec,nosuid,size=16m',
      '-e',
      'NODE_ENV=production',
      '-e',
      `PLUGIN_DATA_DIR=/data`,
      '-e',
      `PLUGIN_CONTAINER_MODE=1`,
      '-v',
      `${params.dataDir}:/data:rw`,
      params.image ?? SANDBOX_IMAGE,
      'node',
      ...params.entryArgs,
    ],
    env: {
      PLUGIN_INSTANCE_TOKEN: params.token,
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    },
  };
}

export function assertPluginRunnable(manifest: PluginManifest, trustLevel: 'first_party' | 'third_party'): SandboxStatus {
  if (trustLevel === 'first_party') {
    return { thirdPartyRunnable: true, mode: 'container', runtime: null, reason: null };
  }
  const status = getSandboxStatus();
  if (!status.thirdPartyRunnable) {
    // 保持错误码在既有集合内，同时给出可操作原因。
    const err = new Error(status.reason ?? '未配置插件容器沙箱');
    (err as Error & { code?: string }).code = 'PLUGIN_INSTALL_INVALID';
    throw err;
  }
  if (manifest.entry.type !== 'process') {
    const err = new Error('第三方插件仅支持 process 入口并运行于容器沙箱');
    (err as Error & { code?: string }).code = 'PLUGIN_INSTALL_INVALID';
    throw err;
  }
  return status;
}
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AppError } from '../lib/errors.js';
export async function verifySandbox(runtime:string) {
  try {
    if (!/(^|[/\\])(docker|podman)(\.exe)?$/i.test(runtime)) throw new Error();
    await promisify(execFile)(runtime,['image','inspect',SANDBOX_IMAGE],{
      timeout:4000,maxBuffer:512*1024,env:{PATH:process.env.PATH}
    });
  } catch {
    throw new AppError('PLUGIN_INSTALL_INVALID','容器沙箱不可用，请检查 Docker / Podman 服务及本地镜像 '+SANDBOX_IMAGE);
  }
}

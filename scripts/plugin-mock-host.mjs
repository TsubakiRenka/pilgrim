#!/usr/bin/env node
/**
 * 插件模拟宿主（仅 stdio 协议模拟，不是真实容器沙箱，不提供网络/文件隔离）。
 * 用法：node scripts/plugin-mock-host.mjs <pluginDir> [--timeout-ms 8000]
 */
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline';

const args = process.argv.slice(2);
const dirArg = args.find((a) => !a.startsWith('--'));
if (!dirArg) {
  console.error('用法：node scripts/plugin-mock-host.mjs <pluginDir>');
  process.exit(2);
}
const pluginDir = resolve(process.cwd(), dirArg);
const manifestPath = resolve(pluginDir, 'plugin.json');
if (!existsSync(manifestPath)) {
  console.error(`找不到 ${manifestPath}`);
  process.exit(2);
}
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const timeoutIdx = args.indexOf('--timeout-ms');
const timeoutMs = timeoutIdx >= 0 ? Number(args[timeoutIdx + 1]) : 8000;

const hostCallbacks = [];
let modelCallCount = 0;
let stdoutProtocolErrors = 0;
let stderr = '';
const child = spawn(manifest.entry?.command === 'node' ? process.execPath : String(manifest.entry?.command), manifest.entry?.args ?? [], {
  cwd: pluginDir,
  env: {
    PATH: process.env.PATH,
    NODE_ENV: 'test',
    PLUGIN_MOCK_HOST: '1',
    PLUGIN_PACKAGE_DIR: pluginDir,
  },
  stdio: ['pipe', 'pipe', 'pipe'],
});
const pending = new Map();
let nextId = 1;
let exited = false;
child.stderr.on('data', (d) => {
  stderr += d.toString('utf8');
});

function send(method, params, id = nextId++) {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`宿主请求超时：${method}`));
    }, timeoutMs);
    pending.set(id, {
      resolve: (v) => {
        clearTimeout(timer);
        resolvePromise(v);
      },
      reject: (e) => {
        clearTimeout(timer);
        reject(e);
      },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
}

function sendHostCallback(id, method, params) {
  hostCallbacks.push({ method, params });
  const mockMedia = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgQIAH2nWAAAAAElFTkSuQmCC',
    'base64',
  );
  if (method === 'capabilities.call') {
    const key = params?.capabilityKey;
    if (key === 'vision.analyze') {
      modelCallCount++;
      return {
        ok: true,
        result: {
          content: '画面可见：暮色天空下的街道与暖色灯光。',
          observationType: 'image_description',
          model: 'mock-vision-v1',
          provenance: 'inference',
          usage: { estimatedUsd: 0.0012, attemptId: 'mock-attempt-1', pluginInstanceId: 'mock-instance' },
        },
      };
    }
    return { error: { code: 'CAPABILITY_NOT_BOUND', message: `模拟宿主未绑定能力：${key}` } };
  }
  if (method === 'media.get') {
    return { result: { mediaId: params?.mediaId ?? 'mock-media', mimeType: 'image/png', dataBase64: mockMedia.toString('base64'), sha256: 'mock-sha256' } };
  }
  if (method === 'media.put') return { result: { mediaId: 'mock-put-media', derived: true } };
  if (method === 'log') return { result: { ok: true } };
  if (method === 'healthReport') return { result: { ok: true } };
  if (method === 'config.get') return { result: { language: 'zh-CN', mock: true } };
  if (method === 'ingest') return { result: { accepted: true, receiptId: 'mock-receipt', dedupKey: params?.externalMessageId ?? 'mock-ext' } };
  if (method === 'capabilities.stream') return { error: { code: 'UNSUPPORTED', message: 'capabilities.stream 在本版不可用' } };
  return { error: { code: 'UNKNOWN_HOST_CALL', message: `未知宿主回调：${method}` } };
}

readline.createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    stdoutProtocolErrors++;
    return;
  }
  if (msg.id !== undefined && msg.method === undefined) {
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.reject(Object.assign(new Error(msg.error.message ?? 'plugin error'), { code: msg.error.code, data: msg.error.data }));
    else p.resolve(msg.result);
    return;
  }
  if (msg.id !== undefined && typeof msg.method === 'string') {
    const reply = sendHostCallback(msg.id, msg.method, msg.params ?? {});
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...reply })}\n`);
    return;
  }
  if (msg.method === 'log') {
    hostCallbacks.push({ method: 'log-notification', params: msg.params });
  }
});
child.on('exit', (code, signal) => {
  exited = true;
  for (const p of pending.values()) p.reject(new Error(`插件进程提前退出 code=${code} signal=${signal}`));
  pending.clear();
});

function inputForKind() {
  if (manifest.kind === 'input_processor') {
    return {
      method: 'process',
      params: {
        input: {
          text: '请观察这张图片的画面。',
          media: [{ mediaId: '11111111-1111-4111-8111-111111111111', mimeType: 'image/png', role: 'input' }],
        },
        config: { language: 'zh-CN' },
        binding: { tenantId: 'mock-tenant', userId: 'mock-user', agentId: 'mock-agent', pluginInstanceId: 'mock-instance', audience: 'private' },
      },
    };
  }
  if (manifest.kind === 'output_executor') {
    return {
      method: 'execute',
      params: {
        action: manifest.provides?.actions?.[0] ?? 'expression',
        payload: { expression: 'calm', intensity: 0.8, durationMs: 1200 },
        binding: { tenantId: 'mock-tenant', userId: 'mock-user', agentId: 'mock-agent', pluginInstanceId: 'mock-instance' },
      },
    };
  }
  if (manifest.kind === 'tool') {
    return {
      method: 'execute',
      params: {
        toolName: manifest.provides?.tools?.[0]?.name ?? 'tool',
        arguments: { text: '模拟宿主示例笔记' },
        binding: { tenantId: 'mock-tenant', userId: 'mock-user', agentId: 'mock-agent', pluginInstanceId: 'mock-instance' },
      },
    };
  }
  return {
    method: 'deliver',
    params: {
      source: 'mock-channel',
      externalMessageId: 'mock-ext-1',
      envelope: { text: '模拟入站消息', sender: { externalId: 'external-user-1' }, simulated: true },
      binding: { tenantId: 'mock-tenant', agentId: 'mock-agent', pluginInstanceId: 'mock-instance' },
    },
  };
}

async function main() {
  const results = { initialize: null, health: null, main: null, shutdown: null };
  const init = await send('initialize', {
    protocolVersion: 1,
    apiVersion: '1',
    pluginId: manifest.id,
    pluginVersion: manifest.version,
    manifestVersion: manifest.manifestVersion,
    hostVersion: 'm15.2-mock-host',
    limits: { timeoutMs, maxLineBytes: 1024 * 1024, maxConcurrentCalls: manifest.permissions.maxConcurrentCalls },
  });
  results.initialize = init;
  await send('configure', { config: { language: 'zh-CN' } });
  results.health = await send('health', {});
  const kindInput = inputForKind();
  results.main = await send(kindInput.method, kindInput.params);
  results.shutdown = await send('shutdown', {});
  await new Promise((r) => setTimeout(r, 60));
  if (!exited) child.kill('SIGKILL');
  const ok = stdoutProtocolErrors === 0 && !stderr.trim();
  console.log(
    JSON.stringify(
      {
        ok,
        boundary: 'mock-host（stdio 协议模拟，非真实容器沙箱；无真实网络/文件系统隔离）',
        pluginId: manifest.id,
        version: manifest.version,
        kind: manifest.kind,
        methodResults: results,
        hostCallbacks,
        modelCallCount,
        stdoutProtocolErrors,
        stderr: stderr.trim(),
        exitObserved: exited,
      },
      null,
      2,
    ),
  );
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  if (!exited) child.kill('SIGKILL');
  console.error(JSON.stringify({ ok: false, error: err.message, code: err.code ?? null, stderr: stderr.trim(), hostCallbacks, stdoutProtocolErrors }, null, 2));
  process.exit(1);
});
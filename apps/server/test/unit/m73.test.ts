import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync, mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { pluginManifestSchema, sendMessageSchema, mediaRefSchema } from '@companion/contracts';
import { sniffMedia, estimateWavDurationMs, MEDIA_LIMITS } from '../../src/media/media-service.js';
import { parseMultipartSingle } from '../../src/http/multipart.js';
import { readZipEntries, extractZipSafely } from '../../src/plugins/zip.js';
import { getSandboxStatus, buildSandboxCommand, assertPluginRunnable } from '../../src/plugins/sandbox.js';
import { PluginProcess } from '../../src/plugins/host.js';
import { createSilenceWav } from '../../src/voice/voice-service.js';
import { evaluatePolicy } from '../../src/policy/engine.js';
import { loadConfig } from '../../src/config.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const tempDirs: string[] = [];
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function mkTemp(): string {
  const d = mkdtempSync(join(tmpdir(), 'companion-m73-'));
  tempDirs.push(d);
  return d;
}

/** 构造 stored (method=0) zip。 */
function buildStoredZip(entries: Array<{ name: string; data: Buffer; unixMode?: number }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const data = e.data;
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    name.copy(local, 30);
    locals.push(local, data);
    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt32LE((((e.unixMode ?? 0o100644) & 0xffff) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centrals.push(central);
    offset += local.length + data.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

describe('Phase3：第一方插件 manifest 与沙箱契约', () => {
  it('三个第一方插件 manifest 均通过 v0 严格校验，无网络权限、无敏感配置', () => {
    for (const id of ['vision-analyze', 'audio-transcribe', 'voice-output']) {
      const raw = JSON.parse(readFileSync(join(root, 'plugins/first-party', id, 'plugin.json'), 'utf8'));
      const parsed = pluginManifestSchema.safeParse(raw);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.permissions.network).toBe(false);
        expect(parsed.data.permissions.storage).toBe('plugin');
        expect(parsed.data.id).toBe(id);
      }
    }
    const bad = JSON.parse(readFileSync(join(root, 'plugins/first-party/vision-analyze/plugin.json'), 'utf8'));
    bad.configSchema.properties.apiKey = { type: 'string' };
    expect(pluginManifestSchema.safeParse(bad).success).toBe(false);
  });

  it('第三方默认不可运行；仅 PLUGIN_SANDBOX=container + runtime 才放行且只生成容器参数', () => {
    const manifest = pluginManifestSchema.parse(
      JSON.parse(readFileSync(join(root, 'plugins/first-party/vision-analyze/plugin.json'), 'utf8')),
    );
    const orig = { ...process.env };
    try {
      delete process.env.PLUGIN_SANDBOX;
      delete process.env.PLUGIN_CONTAINER_RUNTIME;
      expect(getSandboxStatus().thirdPartyRunnable).toBe(false);
      expect(() => assertPluginRunnable(manifest, 'third_party')).toThrow(/容器沙箱/);
      expect(() => assertPluginRunnable(manifest, 'first_party')).not.toThrow();

      process.env.PLUGIN_SANDBOX = 'container';
      process.env.PLUGIN_CONTAINER_RUNTIME = 'docker';
      expect(getSandboxStatus().thirdPartyRunnable).toBe(true);
      const cmd = buildSandboxCommand({
        runtime: 'docker',
        pluginDir: '/p',
        dataDir: '/d',
        token: 'tok',
        entryArgs: ['dist/index.js'],
      });
      expect(cmd.args).toContain('--network');
      expect(cmd.args[cmd.args.indexOf('--network') + 1]).toBe('none');
      expect(cmd.args).toContain('--read-only');
      expect(cmd.args).toContain('--cap-drop');
      expect(cmd.args).toContain('ALL');
      expect(cmd.args).toContain('--pids-limit');
      expect(cmd.args).toContain('--memory');
      expect(cmd.args).toContain('--cpus');
      expect(cmd.args.join(' ')).toContain('/p:/plugin:ro');
      expect(cmd.env.PLUGIN_INSTANCE_TOKEN).toBe('tok');
      expect(cmd.env.DATABASE_URL).toBeUndefined();
      expect(cmd.env.APP_MASTER_KEY).toBeUndefined();
    } finally {
      process.env = orig;
    }
  });
});

describe('Phase3：媒体 magic / 大小 / 时长 / multipart', () => {
  it('真实 magic 识别图片/音频/文档，伪装与可执行文件拒绝', () => {
    expect(sniffMedia(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]))).toMatchObject({ kind: 'image', mimeType: 'image/jpeg' });
    expect(sniffMedia(Buffer.from('89504e470d0a1a0a0000', 'hex'))).toMatchObject({ kind: 'image', mimeType: 'image/png' });
    expect(sniffMedia(Buffer.from('GIF89a....', 'ascii'))).toMatchObject({ kind: 'image', mimeType: 'image/gif' });
    const wav = createSilenceWav(80);
    expect(sniffMedia(wav)).toMatchObject({ kind: 'audio', mimeType: 'audio/wav' });
    expect(estimateWavDurationMs(wav)).toBe(80);
    expect(sniffMedia(Buffer.from('ID3xxxx', 'ascii'))).toMatchObject({ kind: 'audio', mimeType: 'audio/mpeg' });
    expect(sniffMedia(Buffer.from('OggS....', 'ascii'))).toMatchObject({ kind: 'audio', mimeType: 'audio/ogg' });
    const m4a = Buffer.alloc(16);
    m4a.writeUInt32BE(16, 0);
    m4a.write('ftypM4A ', 4, 'ascii');
    expect(sniffMedia(m4a)).toMatchObject({ kind: 'audio', mimeType: 'audio/mp4' });
    expect(sniffMedia(Buffer.from('%PDF-1.7\n'))).toMatchObject({ kind: 'file', mimeType: 'application/pdf' });
    expect(sniffMedia(Buffer.from('hello markdown', 'utf8'), 'note.md')).toMatchObject({ kind: 'file', mimeType: 'text/markdown' });
    // 伪装：扩展名 jpg 但内容为可执行 MZ / 普通 zip
    expect(sniffMedia(Buffer.from('MZ\x90\x00', 'latin1'), 'evil.jpg')).toBeNull();
    expect(sniffMedia(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]), 'x.docx')).toBeNull();
    // 文本伪装二进制
    expect(sniffMedia(Buffer.from([0x61, 0x00, 0x62]), 'a.txt')).toBeNull();
    expect(MEDIA_LIMITS.audioMaxDurationMs).toBe(60_000);
    expect(mediaRefSchema.safeParse({ mediaId: '11111111-1111-4111-8111-111111111111', mimeType: 'image/png', sizeBytes: 10, kind: 'image', sha256: 'a'.repeat(64) }).success).toBe(true);
  });

  it('multipart 单文件解析（含中文文件名）与格式错误拒绝', () => {
    const boundary = '----testboundary123';
    const data = Buffer.from([0xff, 0xd8, 0xff, 0x01, 0x02]);
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="测试.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`),
      data,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const parsed = parseMultipartSingle(body, `multipart/form-data; boundary=${boundary}`);
    expect(parsed.filename).toBe('测试.jpg');
    expect(parsed.contentType).toBe('image/jpeg');
    expect(parsed.data.equals(data)).toBe(true);
    expect(() => parseMultipartSingle(body, 'application/json')).toThrow();
  });
});

describe('Phase3：zip 解压安全与插件主机 RPC', () => {
  it('合法 zip 可解压；路径穿越、符号链接与加密包被拒绝', async () => {
    const zip = buildStoredZip([{ name: 'plugin.json', data: Buffer.from('{"ok":true}') }]);
    const entries = readZipEntries(zip);
    expect(entries.map((e) => e.name)).toEqual(['plugin.json']);
    const dest = mkTemp();
    await extractZipSafely(zip, dest);
    expect(existsSync(join(dest, 'plugin.json'))).toBe(true);

    const traversal = buildStoredZip([{ name: '../evil.txt', data: Buffer.from('x') }]);
    expect(() => readZipEntries(traversal)).toThrow(/非法路径/);
    const symlink = buildStoredZip([{ name: 'link', data: Buffer.from('x'), unixMode: 0o120777 }]);
    expect(() => readZipEntries(symlink)).toThrow(/符号链接/);
    const encrypted = buildStoredZip([{ name: 'a.txt', data: Buffer.from('x') }]);
    encrypted.writeUInt16LE(1, 6); // local flags
    const cd = encrypted.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    encrypted.writeUInt16LE(1, cd + 8);
    expect(() => readZipEntries(encrypted)).toThrow(/加密/);
  });

  it('PluginProcess 环境变量白名单 + 双向 RPC + 第一方 vision 插件真实子进程', async () => {
    const dir = mkTemp();
    const childPath = join(dir, 'child.mjs');
    writeFileSync(
      childPath,
      `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o)+'\\n');
rl.on('line', async (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    send({ jsonrpc: '2.0', id: 'host-1', method: 'capabilities.call', params: { capabilityKey: 'vision.analyze', input: {} } });
    pendingInit = m.id;
  } else if (m.id === 'host-1') {
    send({ jsonrpc: '2.0', id: pendingInit, result: { hostResult: m.result, hasToken: !!process.env.PLUGIN_INSTANCE_TOKEN, hasDb: !!process.env.DATABASE_URL, hasKey: !!process.env.APP_MASTER_KEY } });
  } else if (m.method === 'health') {
    send({ jsonrpc: '2.0', id: m.id, result: { status: 'ok' } });
  } else if (m.method === 'shutdown') {
    send({ jsonrpc: '2.0', id: m.id, result: { ok: true } });
    setTimeout(() => process.exit(0), 5);
  }
});
let pendingInit = null;`,
    );
    const calls: string[] = [];
    const proc = new PluginProcess({
      command: process.execPath,
      args: [childPath],
      cwd: dir,
      dataDir: join(dir, 'data'),
      token: 'secret-token',
      onHostRequest: async (req) => {
        calls.push(req.method);
        return { allowed: true };
      },
    });
    try {
      const init = (await proc.start({ instanceId: 'i1', pluginId: 'test', kind: 'input_processor', config: {}, apiVersion: '1' }, 5000)) as Record<string, unknown>;
      expect(calls).toEqual(['capabilities.call']);
      expect(init.hostResult).toEqual({ allowed: true });
      expect(init.hasToken).toBe(true);
      expect(init.hasDb).toBe(false);
      expect(init.hasKey).toBe(false);
      expect((await proc.request('health', {}, 2000)) as Record<string, unknown>).toMatchObject({ status: 'ok' });
    } finally {
      await proc.stop();
    }

    // 真实第一方 vision 插件：插件→宿主 media.get + capabilities.call
    const visionDir = join(root, 'plugins/first-party/vision-analyze');
    const hostCalls: string[] = [];
    const visionProc = new PluginProcess({
      command: process.execPath,
      args: ['dist/index.js'],
      cwd: visionDir,
      dataDir: join(dir, 'vdata'),
      onHostRequest: async ({ method, params }) => {
        hostCalls.push(method);
        if (method === 'media.get') {
          expect(params.mediaId).toBe('11111111-1111-4111-8111-111111111111');
          return { mimeType: 'image/png', dataBase64: Buffer.from('89504e470d0a1a0a', 'hex').toString('base64') };
        }
        if (method === 'capabilities.call') {
          expect(params.capabilityKey).toBe('vision.analyze');
          return { output: { text: '画面中有一只猫', model: 'fake-vision' } };
        }
        throw new Error(`unexpected ${method}`);
      },
    });
    try {
      await visionProc.start({ instanceId: 'i2', pluginId: 'vision-analyze', kind: 'input_processor', config: { prompt: '描述' }, apiVersion: '1' }, 5000);
      const out = (await visionProc.request(
        'process',
        {
          mediaRef: { mediaId: '11111111-1111-4111-8111-111111111111', mimeType: 'image/png', kind: 'image' },
          modality: 'image',
          hints: {},
        },
        5000,
      )) as Record<string, unknown>;
      expect(out.observationType).toBe('vision_description');
      expect(out.content).toContain('猫');
      expect(out.provenanceType).toBe('inference');
      expect(hostCalls).toEqual(['media.get', 'capabilities.call']);
    } finally {
      await visionProc.stop();
    }
  });
});

describe('Phase3：多模态消息契约、策略与静态边界', () => {
  it('sendMessageSchema 支持纯文本/媒体，拒绝空消息、>4 附件与重复附件', () => {
    expect(sendMessageSchema.safeParse({ clientMessageId: 'a', content: 'hi' }).success).toBe(true);
    const id = '11111111-1111-4111-8111-111111111111';
    expect(sendMessageSchema.safeParse({ clientMessageId: 'a', content: '', mediaIds: [id] }).success).toBe(true);
    expect(sendMessageSchema.safeParse({ clientMessageId: 'a', content: '' }).success).toBe(false);
    expect(sendMessageSchema.safeParse({ clientMessageId: 'a', mediaIds: [id, id] }).success).toBe(false);
    expect(sendMessageSchema.safeParse({ clientMessageId: 'a', mediaIds: [id, id, id, id, id], content: 'x' }).success).toBe(false);
  });

  it('voice 工具为 local_reversible（显式点击可直接授权，模型主动仍需策略约束）', () => {
    loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgres://localhost/test',
      APP_MASTER_KEY: Buffer.alloc(32, 7).toString('base64'),
    });
    const res = evaluatePolicy({ toolName: 'voice.speak', arguments: { text: '你好' } });
    expect(res.decision).toBe('allow_with_constraints');
    const bad = evaluatePolicy({ toolName: 'voice.speak', arguments: { text: '' } });
    expect(bad.decision).toBe('deny');
  });

  it('静态断言：插件宿主不继承密钥环境变量；多模态观察固定 inferred；路由接入媒体/插件', () => {
    const managerSrc = readFileSync(join(root, 'apps/server/src/plugins/manager.ts'), 'utf8');
    expect(managerSrc).not.toMatch(/DATABASE_URL\s*:/);
    expect(managerSrc).not.toMatch(/APP_MASTER_KEY\s*:/);
    expect(managerSrc).toContain('plugin_route_bindings');
    expect(managerSrc).toContain("epistemicStatus: 'inferred'");
    expect(managerSrc).toContain('第三方插件只能读取本次调用传入的媒体');
    const multiSrc = readFileSync(join(root, 'apps/server/src/media/multimodal-service.ts'), 'utf8');
    expect(multiSrc).toContain("'system_generated'");
    expect(multiSrc).toContain("'inferred'");
    expect(multiSrc).not.toMatch(/\bfetch\s*\(/);
    const chatSrc = readFileSync(join(root, 'apps/server/src/http/routes-chat.ts'), 'utf8');
    expect(chatSrc).toContain('processChatMedia');
    expect(chatSrc).toContain("'media_observation'");
    const builderSrc = readFileSync(join(root, 'apps/server/src/context/builder.ts'), 'utf8');
    expect(builderSrc).toContain('current_observations');
    expect(builderSrc).toContain('模型推断');
    const pluginFiles = ['vision-analyze', 'audio-transcribe', 'voice-output'];
    for (const p of pluginFiles) {
      const s = readFileSync(join(root, 'plugins/first-party', p, 'dist/index.js'), 'utf8');
      expect(s).not.toMatch(/\bfetch\s*\(/);
      expect(s).not.toContain('DATABASE_URL');
      expect(s).toContain('capabilitiesCall');
    }
  });
});
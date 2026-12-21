#!/usr/bin/env node
/** 生成 D 批次的合成角色包示例与错误夹具（纯色 PNG，自制品，无私人素材）。 */
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { writeZip, crc32 } from './lib/zip-util.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outRoot = join(root, 'characters');

function png(width, height, rgb) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const off = y * (width * 3 + 1) + 1 + x * 3;
      const shade = x < width / 2 ? 1 : 0.86;
      raw[off] = Math.min(255, Math.round(rgb[0] * shade));
      raw[off + 1] = Math.min(255, Math.round(rgb[1] * shade));
      raw[off + 2] = Math.min(255, Math.round(rgb[2] * shade));
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const typeBuf = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])));
    return Buffer.concat([len, typeBuf, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const colors = {
  calm: [92, 116, 158],
  happy: [236, 174, 92],
  smile: [232, 142, 138],
  thinking: [108, 126, 170],
  surprised: [232, 206, 110],
  sad: [88, 108, 150],
  apologetic: [176, 146, 170],
  excited: [236, 120, 100],
  speaking: [246, 184, 132],
  avatar: [120, 144, 168],
  preview: [70, 86, 120],
};

function buildPack(dir, manifest, extras = {}) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const files = [{ name: 'character.json', data: Buffer.from(JSON.stringify(manifest, null, 2) + '\n') }];
  for (const [k, rgb] of Object.entries(extras.images ?? {})) {
    files.push({ name: k, data: png(64, 64, rgb) });
  }
  for (const [k, v] of Object.entries(extras.text ?? {})) {
    files.push({ name: k, data: Buffer.from(v) });
  }
  for (const f of files) {
    const dest = join(dir, f.name);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, f.data);
  }
  const distDir = join(dir, 'dist');
  mkdirSync(distDir, { recursive: true });
  const zipPath = join(distDir, `${manifest.id}-${manifest.version}.zip`);
  writeFileSync(zipPath, writeZip(files));
  return zipPath;
}

const baseCanvas = { width: 64, height: 64, anchorX: 0.5, anchorY: 1 };

const staticManifest = {
  schemaVersion: 1,
  id: 'static-demo',
  version: '1.0.0',
  name: '静态示例',
  renderer: 'static',
  avatar: 'avatar.png',
  preview: 'preview.png',
  base: 'illustrations/calm.png',
  canvas: baseCanvas,
  license: 'LICENSE.txt',
};
buildPack(join(outRoot, 'examples', 'static-demo'), staticManifest, {
  images: { 'illustrations/calm.png': colors.calm, 'avatar.png': colors.avatar, 'preview.png': colors.preview },
  text: { 'LICENSE.txt': '合成色块示例素材，CC0，可自由用于测试。\n' },
});

const expressions = Object.fromEntries(
  Object.entries(colors)
    .filter(([k]) => !['speaking', 'avatar', 'preview'].includes(k))
    .map(([k]) => [k, `expressions/${k}.png`]),
);
const spriteManifest = {
  schemaVersion: 1,
  id: 'sprite-demo',
  version: '1.0.0',
  name: '八表情示例',
  renderer: 'sprite',
  preview: 'preview.png',
  avatar: 'avatar.png',
  base: 'illustrations/calm.png',
  canvas: baseCanvas,
  expressions,
  speaking: { active: 'expressions/speaking.png' },
  fallback: 'calm',
  license: 'LICENSE.txt',
  mappingFile: 'mapping.json',
  voiceFile: 'voice.json',
};
buildPack(join(outRoot, 'examples', 'sprites-demo'), spriteManifest, {
  images: {
    'illustrations/calm.png': colors.calm,
    ...Object.fromEntries(Object.entries(colors).filter(([k]) => k !== 'avatar' && k !== 'preview').map(([k, rgb]) => [`expressions/${k}.png`, rgb])),
    'avatar.png': colors.avatar,
    'preview.png': colors.preview,
  },
  text: {
    'LICENSE.txt': '合成色块示例素材，CC0，可自由用于测试。\n',
    'mapping.json': JSON.stringify({ happy: 'happy', smile: 'smile', thinking: 'thinking', calm: 'calm' }, null, 2),
    'voice.json': JSON.stringify({ voiceAlias: 'local-calm', rate: 1, language: 'zh-CN' }, null, 2),
  },
});

const missingManifest = {
  schemaVersion: 1,
  id: 'missing-option-demo',
  version: '1.0.0',
  name: '缺可选项示例',
  renderer: 'sprite',
  base: 'illustrations/calm.png',
  canvas: baseCanvas,
};
buildPack(join(outRoot, 'tests', 'missing-option'), missingManifest, {
  images: { 'illustrations/calm.png': colors.calm },
  text: { 'LICENSE.txt': '合成色块示例素材，CC0。\n' },
});

// 错误资源包：危险路径、脚本文件、缺失 base、尺寸不符由验证器逐字段报告。
const badManifest = {
  schemaVersion: 1,
  id: 'bad-path-demo',
  version: '1.0.0',
  name: '错误资源示例',
  renderer: 'sprite',
  base: '../outside.png',
  canvas: baseCanvas,
};
buildPack(join(outRoot, 'tests', 'bad-path'), badManifest, {
  text: { 'evil.js': 'console.log("should never run");\n' },
});
console.log(JSON.stringify({ ok: true, root: outRoot }));
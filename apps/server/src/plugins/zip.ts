import { inflateRawSync } from 'node:zlib';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, normalize, sep } from 'node:path';
import { AppError } from '../lib/errors.js';

export interface ZipEntry {
  name: string;
  data: Buffer;
  mode: number;
}

const MAX_ZIP_BYTES = 20 * 1024 * 1024;
const MAX_UNCOMPRESSED = 60 * 1024 * 1024;
const MAX_FILES = 500;

/** 解析 zip（仅 stored/deflate），拒绝路径穿越、符号链接、加密、超大包。 */
export function readZipEntries(buf: Buffer): ZipEntry[] {
  if (buf.length > MAX_ZIP_BYTES) throw new AppError('MEDIA_TOO_LARGE', '插件包超过 20MB 限制');
  if (buf.length < 22 || buf.readUInt32LE(0) !== 0x04034b50) {
    throw new AppError('PLUGIN_INSTALL_INVALID', '不是有效的 zip 插件包');
  }
  // 找 EOCD
  let eocd = -1;
  const min = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new AppError('PLUGIN_INSTALL_INVALID', 'zip 缺少目录结尾标记');
  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count > MAX_FILES) throw new AppError('PLUGIN_INSTALL_INVALID', '插件包文件数过多');
  if (cdOffset >= buf.length) throw new AppError('PLUGIN_INSTALL_INVALID', 'zip 中央目录损坏');

  const entries: ZipEntry[] = [];
  let totalDeclared = 0;
  let totalActual = 0;
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) {
      throw new AppError('PLUGIN_INSTALL_INVALID', 'zip 中央目录条目损坏');
    }
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const uncompSize = buf.readUInt32LE(p + 24);
    const fnLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const extAttr = buf.readUInt32LE(p + 38);
    const localOffset = buf.readUInt32LE(p + 42);
    if (p + 46 + fnLen > buf.length) throw new AppError('PLUGIN_INSTALL_INVALID', 'zip 文件名越界');
    const rawName = buf.subarray(p + 46, p + 46 + fnLen).toString('utf8');
    const name = rawName.replace(/\\/g, '/');
    p += 46 + fnLen + extraLen + commentLen;

    if (flags & 0x1) throw new AppError('PLUGIN_INSTALL_INVALID', '不支持加密的插件包');
    if (!name || name.startsWith('/') || /^[a-zA-Z]:/.test(name) || name.split('/').includes('..')) {
      throw new AppError('PLUGIN_INSTALL_INVALID', `插件包含非法路径：${name.slice(0, 120)}`);
    }
    // Windows 尾随空格/点、控制字符与保留设备名可能导致路径归一化逃逸或写错文件，一律拒绝。
    const segs = name.split('/');
    for (const seg of segs) {
      if (!seg) continue;
      if (/[ .]$/.test(seg) || /[\x00-\x1f<>:"|?*]/.test(seg) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(seg)) {
        throw new AppError('PLUGIN_INSTALL_INVALID', `插件包含非法路径段：${seg.slice(0, 80)}`);
      }
    }
    // 拒绝符号链接（unix mode S_IFLNK 0120000）
    if (((extAttr >>> 16) & 0o170000) === 0o120000) {
      throw new AppError('PLUGIN_INSTALL_INVALID', '插件包不允许包含符号链接');
    }
    if (name.endsWith('/')) continue;
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new AppError('PLUGIN_INSTALL_INVALID', 'zip 本地文件头损坏');
    }
    const lfn = buf.readUInt16LE(localOffset + 26);
    const lex = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lfn + lex;
    if (dataStart + compSize > buf.length) throw new AppError('PLUGIN_INSTALL_INVALID', 'zip 文件数据损坏');
    if (uncompSize > MAX_UNCOMPRESSED) throw new AppError('PLUGIN_INSTALL_INVALID', '插件解压后文件过大');
    totalDeclared += uncompSize;
    if (totalDeclared > MAX_UNCOMPRESSED) throw new AppError('PLUGIN_INSTALL_INVALID', '插件解压总大小过大');
    const remainingBudget = MAX_UNCOMPRESSED - totalActual;
    if (remainingBudget < 0) throw new AppError('PLUGIN_INSTALL_INVALID', '插件解压总大小过大');
    const compressed = buf.subarray(dataStart, dataStart + compSize);
    let data: Buffer;
    if (method === 0) data = Buffer.from(compressed);
    else if (method === 8) {
      try {
        data = inflateRawSync(compressed, { maxOutputLength: Math.max(1, remainingBudget) });
      } catch {
        throw new AppError('PLUGIN_INSTALL_INVALID', 'zip 解压失败（可能为 zip bomb 或损坏包）');
      }
    } else {
      throw new AppError('PLUGIN_INSTALL_INVALID', `不支持的 zip 压缩方式：${method}`);
    }
    totalActual += data.length;
    if (data.length > MAX_UNCOMPRESSED || totalActual > MAX_UNCOMPRESSED || data.length !== uncompSize) {
      throw new AppError('PLUGIN_INSTALL_INVALID', 'zip 文件长度校验失败');
    }
    entries.push({ name, data, mode: (extAttr >>> 16) & 0o777 });
  }
  return entries;
}

/** 安全写到目标目录：逐段校验仍在 destRoot 内。 */
export async function extractZipSafely(buf: Buffer, destRoot: string): Promise<string[]> {
  const entries = readZipEntries(buf);
  const root = normalize(destRoot + sep);
  const written: string[] = [];
  for (const e of entries) {
    const target = normalize(join(destRoot, e.name));
    if (!target.startsWith(root)) throw new AppError('PLUGIN_INSTALL_INVALID', '插件路径越界');
    await mkdir(join(target, '..'), { recursive: true });
    await writeFile(target, e.data);
    written.push(e.name);
  }
  return written;
}
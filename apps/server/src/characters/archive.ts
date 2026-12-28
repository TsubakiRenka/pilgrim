import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { crc32 } from 'node:zlib';
import busboy from 'busboy';
import { openPromise, fromBufferPromise, type Entry, type ZipFile } from 'yauzl';
import { AppError } from '../lib/errors.js';

// Only an authenticated owner reaches this function. Never use the client's filename on disk.
export async function withUpload<T>(input: unknown, contentType: string, use: (path: string) => Promise<T>) {
  if (!(input instanceof Readable)) throw AppError.validation('请上传一个 ZIP');
  const dir = await mkdtemp(join(tmpdir(), 'pilgrim-character-'));
  const path = join(dir, 'upload.zip');
  try {
    let write: Promise<void> | undefined;
    let invalid = false;
    let failure: unknown;
    async function* available(source: AsyncIterable<Buffer>) {
      let remaining = 0;
      for await (const part of source) {
        if (remaining < part.length) {
          const { bavail, bsize } = await statfs(dir);
          remaining = Math.min(Math.max(part.length, 16 * 1024 ** 2), (bavail * bsize) - 64 * 1024 ** 2);
          if (remaining < part.length) throw AppError.validation('临时磁盘空间不足，请清理后重试');
        }
        remaining -= part.length;
        yield part;
      }
    }
    try {
      const parser = busboy({ headers: { 'content-type': contentType }, limits: { files: 1, fields: 0 } });
      parser.on('filesLimit', () => { invalid = true; });
      parser.on('fieldsLimit', () => { invalid = true; });
      parser.on('file', (_key, stream) => {
        write = pipeline(stream, available, createWriteStream(path, { flags: 'wx', mode: 0o600 }))
          .catch(err => { failure = err; parser.destroy(err); });
      });
      await pipeline(input, parser);
    } catch (err) {
      failure ??= err;
    } finally {
      await write;
    }
    if (failure instanceof AppError) throw failure;
    if (!write || invalid || failure) throw AppError.validation('形象包上传不完整，请选择单个 ZIP 后重试');
    return await use(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const credential = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{30,}|(?:api[_-]?key|secret|password)\s*[:=]\s*["'][^"']{16,}["']/i;
export interface ArchiveItem {
  name: string;
  size: number;
  sha256: string;
  header: Buffer;
  secret: boolean;
  open: () => Promise<Readable>;
}

async function inspect(zip: ZipFile, entry: Entry): Promise<ArchiveItem> {
  const name = entry.fileName;
  const open = () => zip.openReadStreamPromise(entry);
  const hash = createHash('sha256');
  let size = 0, crc = 0;
  let secret = false, tail = '';
  const parts: Buffer[] = [];
  const text = /(?:^|\/)character\.json$|\.model3\.json$/i.test(name);
  // Only descriptors are retained in full. Media and motion files are streamed.
  const keep = text ? entry.uncompressedSize : 64;
  for await (const data of await open()) {
    const part = data as Buffer;
    if (size < keep) parts.push(part.subarray(0, keep - size));
    size += part.length;
    if (size > entry.uncompressedSize) throw Error('解压长度异常 ' + name);
    hash.update(part);
    crc = crc32(part, crc);
    const segment = tail + part.toString('latin1');
    secret ||= credential.test(segment);
    tail = segment.slice(-512);
  }
  if (size !== entry.uncompressedSize || crc !== entry.crc32) throw Error('ZIP 长度或 CRC 校验失败 ' + name);
  const header = Buffer.concat(parts);
  return { name, size, sha256: hash.digest('hex'), header, secret, open };
}

export async function withArchive<T>(input: string | Buffer, use: (items: ArchiveItem[], sha: string) => Promise<T>) {
  const options = { autoClose: false, strictFileNames: true };
  const zip = typeof input === 'string' ? await openPromise(input, options) : await fromBufferPromise(input, options);
  try {
    if (zip.entryCount > 2048) throw Error('条目过多，请仅打包运行资源（最多 2048 项）');
    const hash = createHash('sha256');
    if (typeof input === 'string') for await (const chunk of createReadStream(input)) hash.update(chunk);
    else hash.update(input);
    const items: ArchiveItem[] = [];
    const names = new Set<string>();
    let descriptorBytes = 0;
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName;
      const kind = (entry.externalFileAttributes >>> 16) & 0o170000;
      if (kind && kind !== 0o100000 && kind !== 0o040000) throw Error('禁止链接和特殊文件');
      if (entry.isEncrypted()) throw Error('不支持加密 ZIP');
      if (name.length > 260 || /[\\:%?#\x00-\x1f]/.test(name) ||
          name.replace(/\/$/, '').split('/').some(s => !s || s === '.' || s === '..')) throw Error('非法资源路径 ' + name.slice(0, 120));
      if (name.endsWith('/')) continue;
      if (names.has(name)) throw Error('ZIP 重复条目 ' + name);
      names.add(name);
      if (entry.uncompressedSize > 1024 * Math.max(1, entry.compressedSize)) throw Error('解压比例异常 ' + name);
      if (/(?:^|\/)character\.json$|\.model3\.json$/i.test(name)) {
        descriptorBytes += entry.uncompressedSize;
        if (entry.uncompressedSize > 512 * 1024 || descriptorBytes > 1024 ** 2) throw Error('请保留单套模型，每份清单最多 512 KiB');
      }
      const item = await inspect(zip, entry);
      items.push(item);
    }
    // Common desktop ZIP tools include a single enclosing folder.
    const folder = items[0]?.name.split('/')[0] + '/';
    if (items.every(i => i.name.startsWith(folder))) for (const i of items) i.name = i.name.slice(folder.length);
    return await use(items, hash.digest('hex'));
  } finally {
    zip.close();
  }
}

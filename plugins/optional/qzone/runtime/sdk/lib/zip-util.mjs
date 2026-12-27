/** 零依赖 ZIP 读写（仅 store/deflate 读取；写入使用 store），供插件和角色包验证/打包脚本复用。 */
import { deflateRawSync, inflateRawSync } from 'node:zlib';

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

export function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * 读取 ZIP 中央目录并校验 CRC；返回条目元数据与延迟解压函数。
 * @param {Buffer} buf
 * @param {{maxEntries?: number, maxTotalUncompressed?: number, maxEntrySize?: number}} [limits]
 */
export function readZip(buf, limits = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('不是有效 ZIP：文件过短');
  const maxEntries = limits.maxEntries ?? 256;
  const maxTotal = limits.maxTotalUncompressed ?? 20 * 1024 * 1024;
  const maxEntry = limits.maxEntrySize ?? 5 * 1024 * 1024;
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('不是有效 ZIP：找不到中央目录结尾');
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count > maxEntries) throw new Error(`ZIP 条目数超限：${count} > ${maxEntries}`);
  if (count === 0xffff || cdOffset === 0xffffffff) throw new Error('不支持 ZIP64');
  if (cdOffset + cdSize > buf.length) throw new Error('ZIP 中央目录越界');
  const entries = [];
  let p = cdOffset;
  let totalUncompressed = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error('ZIP 中央目录损坏');
    const madeBy = buf.readUInt16LE(p + 4);
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compressedSize = buf.readUInt32LE(p + 20);
    const uncompressedSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const externalAttrs = buf.readUInt32LE(p + 38);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
    if (uncompressedSize > maxEntry) throw new Error(`ZIP 单文件超过上限：${name} (${uncompressedSize} > ${maxEntry})`);
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > maxTotal) throw new Error(`ZIP 解压总大小超限：${totalUncompressed} > ${maxTotal}`);
    if (flags & 0x1) throw new Error(`不支持加密 ZIP 条目：${name}`);
    const mode = (externalAttrs >>> 16) & 0xffff;
    const unixFileType = mode & 0o170000;
    const symlink = (madeBy >> 8) === 3 && unixFileType === 0o120000;
    const directory = name.endsWith('/');
    const entry = {
      name,
      method,
      crc,
      compressedSize,
      uncompressedSize,
      directory,
      symlink,
      externalAttrs,
      localOffset,
      read() {
        if (directory) return Buffer.alloc(0);
        if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
          throw new Error(`ZIP 本地文件头损坏：${name}`);
        }
        const lNameLen = buf.readUInt16LE(localOffset + 26);
        const lExtraLen = buf.readUInt16LE(localOffset + 28);
        const start = localOffset + 30 + lNameLen + lExtraLen;
        const end = start + compressedSize;
        if (end > buf.length) throw new Error(`ZIP 数据越界：${name}`);
        const raw = buf.subarray(start, end);
        let data;
        if (method === 0) data = Buffer.from(raw);
        else if (method === 8) {
          if (uncompressedSize > 0 && compressedSize / uncompressedSize > 0.02 && compressedSize > 1024 * 1024 && compressedSize / uncompressedSize > 100) {
            throw new Error(`ZIP 压缩比异常：${name}`);
          }
          data = inflateRawSync(raw, { maxOutputLength: Math.max(1, Math.min(maxEntry, uncompressedSize + 1)) });
        } else throw new Error(`不支持的 ZIP 压缩方法 ${method}：${name}`);
        if (data.length !== uncompressedSize) throw new Error(`ZIP 解压大小不符：${name}`);
        if (crc32(data) !== crc) throw new Error(`ZIP CRC 校验失败：${name}`);
        return data;
      },
    };
    entries.push(entry);
  }
  return entries;
}

/**
 * 写入 store 模式 ZIP（确定性时间戳）。items: Array<{name:string, data:Buffer, executable?:boolean}>
 * @param {Array<{name:string,data:Buffer,executable?:boolean}>} items
 */
export function writeZip(items) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  // 2026-01-01 00:00:00 UTC，保证重复打包字节稳定
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;
  for (const item of items) {
    const nameBuf = Buffer.from(item.name, 'utf8');
    const data = item.data;
    const crc = crc32(data);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(((item.executable ? 0o100755 : 0o100644) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    locals.push(local, data);
    centrals.push(central);
    offset += local.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(items.length, 8);
  eocd.writeUInt16LE(items.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}
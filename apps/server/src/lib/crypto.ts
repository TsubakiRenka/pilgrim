import crypto from 'node:crypto';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEYLEN = 64;

/** 密码哈希，存储格式：scrypt$N$r$p$saltBase64$hashBase64。 */
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

/** 常量时间校验密码；格式非法或不匹配均返回 false。 */
export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!N || !r || !p) return false;
  let salt: Buffer;
  let expected: Buffer;
  try {
    salt = Buffer.from(parts[4]!, 'base64');
    expected = Buffer.from(parts[5]!, 'base64');
  } catch {
    return false;
  }
  try {
    const actual = crypto.scryptSync(password, salt, expected.length || KEYLEN, { N, r, p });
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

/** 生成随机会话 token（默认 32 字节），返回 url-safe base64。 */
export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

/** 会话 token 入库前做 SHA-256 哈希（数据库不存明文 token）。 */
export function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

/** 由主密钥字符串得到 32 字节 AES 密钥：优先 base64 解码，否则 SHA-256 派生。 */
export function deriveMasterKey(masterKey: string): Buffer {
  const decoded = Buffer.from(masterKey, 'base64');
  if (decoded.length === 32 && /^[A-Za-z0-9+/=\r\n]+$/.test(masterKey)) {
    return decoded;
  }
  return crypto.createHash('sha256').update(masterKey).digest();
}

/** AES-256-GCM 加密，输出 base64(iv | authTag | ciphertext)。aad 绑定记录上下文（FIX-28）。 */
export function encryptSecret(masterKey: string, plaintext: string, aad?: string): string {
  const key = deriveMasterKey(masterKey);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ciphertext]).toString('base64');
}

/** 解密 encryptSecret 产生的密文；AAD 不匹配或密文损坏时抛错。 */
export function decryptSecret(masterKey: string, encoded: string, aad?: string): string {
  const key = deriveMasterKey(masterKey);
  const buf = Buffer.from(encoded, 'base64');
  if (buf.length < 28) throw new Error('密文格式不正确');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const ciphertext = buf.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  if (aad) decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

/** 稳定 JSON 序列化（对象键排序），用于参数哈希/幂等。 */
export function stableStringify(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((k) => [k, sortKeys((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

/** 计算动作参数哈希（绑定确认）。 */
export function hashArguments(args: unknown): string {
  return sha256Hex(stableStringify(args));
}

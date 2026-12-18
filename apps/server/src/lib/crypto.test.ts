import { describe, it, expect } from 'vitest';
import {
  hashPassword,
  verifyPassword,
  randomToken,
  sha256Hex,
  encryptSecret,
  decryptSecret,
  hashArguments,
} from './crypto.js';

describe('密码哈希 scrypt', () => {
  it('哈希为规定格式且可验证', () => {
    const h = hashPassword('correct horse battery');
    expect(h.startsWith('scrypt$16384$8$1$')).toBe(true);
    expect(verifyPassword('correct horse battery', h)).toBe(true);
    expect(verifyPassword('wrong password', h)).toBe(false);
  });

  it('相同密码每次哈希不同（随机 salt）', () => {
    expect(hashPassword('same-password')).not.toBe(hashPassword('same-password'));
  });

  it('非法存储格式返回 false 而非抛错', () => {
    expect(verifyPassword('x', 'not-a-hash')).toBe(false);
    expect(verifyPassword('x', 'scrypt$1$2$3$bad$bad')).toBe(false);
  });
});

describe('token 与哈希', () => {
  it('随机 token 长度足够且 sha256 稳定', () => {
    const t1 = randomToken();
    const t2 = randomToken();
    expect(t1).not.toBe(t2);
    expect(t1.length).toBeGreaterThan(32);
    expect(sha256Hex('abc')).toBe(sha256Hex('abc'));
    expect(sha256Hex('abc')).not.toBe(sha256Hex('abd'));
  });
});

describe('密钥加密', () => {
  const key = 'test-master-key-please-change-32b';
  it('AES-GCM 加解密往返', () => {
    const cipher = encryptSecret(key, 'sk-secret-1234');
    expect(cipher).not.toContain('sk-secret');
    expect(decryptSecret(key, cipher)).toBe('sk-secret-1234');
  });
  it('AAD 绑定：相同 AAD 可解密，不同 AAD 解密失败（FIX-28）', () => {
    const aad = 'tenant-1:openai_compatible:https://api.openai.com/v1';
    const cipher = encryptSecret(key, 'sk-bound-secret', aad);
    expect(cipher).not.toContain('sk-bound-secret');
    expect(decryptSecret(key, cipher, aad)).toBe('sk-bound-secret');
    expect(() => decryptSecret(key, cipher, `${aad}-other`)).toThrow();
    expect(() => decryptSecret(key, cipher)).toThrow();
  });
  it('参数哈希对键顺序不敏感', () => {
    expect(hashArguments({ a: 1, b: 2 })).toBe(hashArguments({ b: 2, a: 1 }));
    expect(hashArguments({ a: 1 })).not.toBe(hashArguments({ a: 2 }));
  });
});

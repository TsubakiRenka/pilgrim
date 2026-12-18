import { describe, it, expect } from 'vitest';
import {
  isBlockedIp,
  classifyBlockedIp,
  normalizeIp,
  validateFetchUrl,
  sanitizeUrlForAudit,
} from './ssrf.js';

describe('SSRF 内网地址判定（GS-008 / FIX-04）', () => {
  it('拒绝 IPv4 环回/私网/链路本地/元数据/保留段', () => {
    const blocked = [
      '0.0.0.0',
      '10.0.0.5',
      '100.64.0.1',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.0.0.1',
      '192.0.2.1',
      '192.88.99.1',
      '192.168.1.10',
      '198.18.0.1',
      '198.19.255.254',
      '198.51.100.1',
      '203.0.113.1',
      '224.0.0.1',
      '240.0.0.1',
      '255.255.255.255',
    ];
    for (const ip of blocked) {
      expect(isBlockedIp(ip), ip).toBe(true);
    }
  });

  it('放行公网 IPv4/IPv6', () => {
    expect(isBlockedIp('8.8.8.8')).toBe(false);
    expect(isBlockedIp('1.1.1.1')).toBe(false);
    expect(isBlockedIp('93.184.216.34')).toBe(false);
    expect(isBlockedIp('2606:4700:4700::1111')).toBe(false);
  });

  it('拒绝所有 IPv6 特殊/映射/过渡/本地段', () => {
    const blocked = [
      '::',
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:192.168.0.1',
      '::ffff:7f00:1',
      '::ffff:8.8.8.8',
      '::127.0.0.1',
      '::ffff:0:127.0.0.1',
      '64:ff9b::7f00:1',
      '64:ff9b::a00:1',
      '64:ff9b:1::1',
      '100::1',
      '2001::1',
      '2001:db8::1',
      '2002:7f00:1::',
      '2002:0808:0808::1',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'febf::1',
      'ff02::1',
    ];
    for (const ip of blocked) {
      expect(isBlockedIp(ip), ip).toBe(true);
    }
  });

  it('normalizeIp 正确解析 IPv4-mapped 十六进制形式', () => {
    expect(normalizeIp('::ffff:7f00:1')).toEqual({ family: 6, value: 0xffff7f000001n });
    expect(normalizeIp('127.0.0.1')).toEqual({ family: 4, value: 0x7f000001n });
    expect(normalizeIp('not-an-ip')).toBeNull();
  });

  it('classifyBlockedIp 返回非空原因码', () => {
    expect(classifyBlockedIp('169.254.169.254')).toBeTruthy();
    expect(classifyBlockedIp('::ffff:7f00:1')).toBeTruthy();
    expect(classifyBlockedIp('8.8.8.8')).toBeNull();
  });

  it('非法字面量（含整数/十六进制主机名）一律拒绝', () => {
    expect(isBlockedIp('not-an-ip')).toBe(true);
    expect(isBlockedIp('')).toBe(true);
    expect(isBlockedIp('0x7f000001')).toBe(true);
    expect(isBlockedIp('2130706433')).toBe(true);
    expect(isBlockedIp('localhost')).toBe(true);
  });
});

describe('validateFetchUrl（FIX-04 / FIX-30）', () => {
  it('拒绝 IPv6 绕过、数值主机名、内网与内部域名', async () => {
    const rejected = [
      'http://[::ffff:127.0.0.1]/',
      'http://[::ffff:7f00:1]/',
      'http://[::1]/',
      'http://[::127.0.0.1]/',
      'http://[64:ff9b::7f00:1]/',
      'http://[2002:7f00:1::]/',
      'http://0x7f000001/',
      'http://2130706433/',
      'http://169.254.169.254/latest/meta-data/',
      'http://localhost/',
      'http://foo.localhost/',
      'http://metadata.google.internal/',
      'http://192.0.2.1/',
      'http://198.18.0.1/',
      'http://[fe80::1]/',
      'ftp://example.com/file',
      'http://user:pass@example.com/',
      'file:///etc/passwd',
    ];
    for (const url of rejected) {
      await expect(validateFetchUrl(url), url).rejects.toThrow();
    }
  });

  it('公网 IPv4/IPv6 字面量通过并返回校验后的地址', async () => {
    const v4 = await validateFetchUrl('https://8.8.8.8/path#frag');
    expect(v4.chosenIp).toBe('8.8.8.8');
    expect(v4.url.hash).toBe('');
    const v6 = await validateFetchUrl('https://[2606:4700:4700::1111]/');
    expect(v6.chosenIp).toBe('2606:4700:4700::1111');
  });

  it('sanitizeUrlForAudit 去除查询串与凭据片段', () => {
    expect(sanitizeUrlForAudit('https://example.com/a?token=secret#x')).toBe('https://example.com/a');
  });
});
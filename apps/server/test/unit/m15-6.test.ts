import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { writeZip } from '../../../../scripts/lib/zip-util.mjs';
import { validateCharacterPackZip } from '../../src/characters/character-pack-service.js';
import { describe, expect, it } from 'vitest';
import {
  characterPackManifestSchema,
  live2dAssets,
} from '@pilgrim/contracts';
import { replyExpression, resolveExpressionAsset } from '../../../web/src/characters/renderer.js';
import { spaceSuggestion } from '../../src/connections/qzone-watch.js';


describe('M15.6 appearance', () => {
  const manifest = characterPackManifestSchema.parse({
    schemaVersion: 1,
    id: 'model-fixture',
    version: '1.0.0',
    name: '检查用',
    renderer: 'live2d',
    base: 'poster.png',
    canvas: { width: 64, height: 64, anchorX: 0.5, anchorY: 1 },
    model: 'demo/model.model3.json',
    live2d: { expressions: { happy: 'Smile' }, motions: { calm: 'Idle' } },
  });
  const refs = {
    Moc: 'demo.moc3',
    Textures: ['img/tex.png'],
    Expressions: [{ Name: 'Smile', File: 'smile.exp3.json' }],
    Motions: { Idle: [{ File: 'idle.motion3.json' }] },
  };
  function assets(changes: object = {}) {
    return new Map<string, Uint8Array>([
      [
        'demo/model.model3.json',
        Buffer.from(JSON.stringify({ Version: 3, FileReferences: { ...refs, ...changes } })),
      ],
      ['demo/demo.moc3', Buffer.concat([Buffer.from('MOC3'), Buffer.alloc(60)])],
      ['demo/img/tex.png', Buffer.alloc(1)],
      ['demo/smile.exp3.json', Buffer.from('{}')],
      ['demo/idle.motion3.json', Buffer.from('{}')],
      ['ignored.json', Buffer.from('{}')],
    ]);
  }
  it('validates explicit ZIP directories consistently in CLI and Web imports', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'm156-model-'));
    try {
      const path = join(dir, 'model.zip');
      const png = readFileSync('characters/examples/sprites-demo/expressions/calm.png');
      const files = assets();
      files.set('character.json', Buffer.from(JSON.stringify(manifest)));
      files.set(manifest.base, png);
      files.set('demo/img/tex.png', png);
      files.set('demo/', Buffer.alloc(0));
      files.set('demo/img/', Buffer.alloc(0));
      async function verify(ok: boolean) {
        const zip = writeZip([...files].map(([name, data]) => ({ name, data: Buffer.from(data) })));
        writeFileSync(path, zip);
        const result = spawnSync(process.execPath, ['scripts/validate-character-pack.mjs', path, '--json'], {
          encoding: 'utf8',
        });
        expect(result.status === 0, result.stderr).toBe(ok);
        expect(JSON.parse(result.stdout).ok).toBe(ok);
        expect((await validateCharacterPackZip(zip)).ok).toBe(ok);
      }
      await verify(true);
      files.set('demo/../', Buffer.alloc(0));
      await verify(false);
      files.delete('demo/../');
      files.delete('demo/img/tex.png');
      await verify(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('resolves only referenced files, relative to the model', () => {
    expect(live2dAssets(manifest, assets())).toEqual([...assets().keys()].slice(0, -1));
    const bad = assets();
    bad.set('demo/demo.moc3', Buffer.alloc(64));
    expect(() => live2dAssets(manifest, bad)).toThrow();
    expect(() => live2dAssets({ ...manifest, renderer: 'static' }, bad)).not.toThrow();
  });
  it('resolves the same model paths with the actual browser library inspector', async () => {
    const { inspectModelSource } = await import('live2d-web/inspect');
    const files = assets();
    const report = await inspectModelSource({
      src: manifest.model!,
      resolveAsset: async (path) => {
        const value = files.get(path);
        return value && new Uint8Array(value).buffer;
      },
    });
    expect(report.findings.filter((f) => f.severity === 'error')).toEqual([]);
    expect(report.expressions).toContain('Smile');
    expect(report.motions.Idle).toBe(1);
  });
  it.each([
    { Moc: '../demo.moc3' },
    { Moc: 'https://example.invalid/a.moc3' },
    { Moc: '%2e%2e/demo.moc3' },
    { Textures: ['absent.png'] },
    { Expressions: [] },
    { Expressions: [...refs.Expressions, ...refs.Expressions] },
    { Motions: { Idle: [] } },
    { Motions: { Idle: [{ File: 'idle.motion3.json', Sound: 'hidden.wav' }] } },
    { Script: 'extra.js' },
  ])('rejects unsafe or missing dependencies %#', (change) => {
    expect(() => live2dAssets(manifest, assets(change))).toThrow();
  });
  it.each([
    ['对不起，下次会记得', 'apologetic'],
    ['不开心', 'sad'],
    ['好耶！', 'excited'],
    ['诶？', 'surprised'],
    ['哈哈', 'happy'],
    ['我想想', 'thinking'],
    ['晚安', 'smile'],
    ['> 生日好开心\n普通文本', 'calm'],
    ['\x60\x60\x60js\n// 抱歉\n\x60\x60\x60', 'calm'],
  ])('uses local conversational cues in %s', (text, tone) => expect(replyExpression(text)).toBe(tone));
  it('falls through broken speaking and expression images', () => {
    const data = {
      expression: 'happy' as const,
      speaking: true,
      manifest: {
        base: 'base',
        avatar: 'face',
        expressions: { happy: 'gone', calm: 'ok' },
        fallback: 'calm' as const,
        speaking: { active: 'gone' },
      },
    };
    expect(resolveExpressionAsset({ ...data, assets: { ok: { url: 'fallback' } } }).url).toBe('fallback');
    expect(resolveExpressionAsset({ ...data, assets: { base: { url: 'poster' } } }).url).toBe('poster');
    expect(resolveExpressionAsset({ ...data, assets: { face: { url: 'avatar' } } }).url).toBe('avatar');
    expect(resolveExpressionAsset({ ...data, assets: {} }).url).toBeNull();
  });
});
describe('M15.6 permission boundaries', () => {
  const post = {
    author: '20001',
    postId: 'next',
    text: '今天拍到日落',
    nickname: 'A',
    images: 1,
    liked: false,
  };
  it('skips unknown likes, negative, empty and outbound content', () => {
    expect(spaceSuggestion(post, 'like')).toEqual({ author: '20001', postId: 'next' });
    for (const liked of [true, null]) expect(spaceSuggestion({ ...post, liked }, 'like')).toBeNull();
    for (const text of [
      '',
      '拍到日落，受伤了',
      '拍到星空 https://example.invalid',
      '拍到的 @朋友',
      '生日快乐 [CQ:at]',
    ])
      expect(spaceSuggestion({ ...post, text }, 'comment')).toBeNull();
    expect(spaceSuggestion(post, 'comment')?.text).not.toContain(post.text);
  });
});

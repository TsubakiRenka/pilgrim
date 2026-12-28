import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { characterPackManifestSchema, live2dCue } from '@pilgrim/contracts';
import { writeZip } from '../../../../scripts/lib/zip-util.mjs';
import { validateCharacterPackZip } from '../../src/characters/character-pack-service.js';
import characterRoutes from '../../src/http/routes-characters.js';
import { matchDeterministicSubjectToolIntent } from '../../src/domain/subject-tool-service.js';
import { replyExpression } from '../../../web/src/characters/renderer.js';
import { readZipEntries } from '../../src/plugins/zip.js';

vi.mock('../../src/auth/middleware.js', () => ({
  requireAuth: async (req: any) => { req.auth = { role: req.headers.role }; },
  requireCsrf: async () => {},
}));
const png = readFileSync('characters/examples/sprites-demo/expressions/calm.png');
function pack(size = 64, extra: Record<string, Buffer> = {}) {
  const moc = Buffer.alloc(size);
  moc.write('MOC3');
  const files = {
    'Kanata/character.model3.json': Buffer.from(JSON.stringify({
      Version: 3, FileReferences: { Moc: 'test.moc3', Textures: ['texture.png'] },
    })),
    'Kanata/test.moc3': moc,
    'Kanata/texture.png': png,
    'Kanata/poster.png': png,
    ...extra,
  };
  return writeZip(Object.entries(files).map(([name, data]) => ({ name, data })));
}

describe('Live2D runtime ZIP', () => {
  it('streams a multipart upload beyond former ZIP and per-file limits without relaxing plugins', async () => {
    const server = Fastify({ bodyLimit: 1024 });
    server.addContentTypeParser('multipart/form-data', { parseAs: 'buffer' }, (_, body, done) => done(null, body));
    await server.register(characterRoutes);
    try {
      const zip = pack(23 * 1024 ** 2);
      expect(() => readZipEntries(zip)).toThrow();
      const res = await server.inject({
        method: 'POST', url: '/characters/packs/preview',
        headers: { role: 'owner', 'content-type': 'multipart/form-data; boundary=demo' },
        payload: Buffer.concat([Buffer.from('--demo\r\nContent-Disposition: form-data; name="file"; filename="large.zip"\r\n\r\n'),
          zip, Buffer.from('\r\n--demo--\r\n')]),
      });
      expect(res.statusCode, res.body).toEqual(200);
      expect(res.json()).toMatchObject({ ok: true, manifest: {
        model: 'character.model3.json', renderer: 'live2d', base: 'poster.png', canvas: { width: 64, height: 64 },
      }});
    } finally {
      await server.close();
    }
  }, 20000);
  it('rejects corruption, ambiguity, traversal and scripts', async () => {
    const damaged = pack();
    damaged[damaged.indexOf('MOC3') + 10] ^= 1;
    for (const zip of [damaged, pack(64, {'Kanata/other.model3.json': Buffer.from('{}')}),
      pack(64, {'../a.png': png}), pack(64, {'Kanata/core.js': png})]) {
      expect((await validateCharacterPackZip(zip)).ok).toBe(false);
    }
  });
  it.each([
    ['害羞', 'shy', '别这样夸我'], ['卖萌', 'cute', '喵～'], ['无语', 'annoyed', '我无语了'],
    ['黑脸', 'angry', '我生气了'], ['困倦', 'sleepy', '好困啊'], ['好奇', 'curious', '有点好奇'],
    ['得意', 'smug', '我就知道'],
  ])('shares the %s cue between replies and explicit Web commands', (label, key, reply) => {
    expect(matchDeterministicSubjectToolIntent('展示表情 ' + label, 'web')?.args.expression).toBe(key);
    expect(replyExpression(reply)).toBe(key);
    expect(replyExpression('> ' + reply)).toBe('calm');
  });
  it('prefers explicit mappings, discovers model presets, and never plays absent actions', async () => {
    const manifest = characterPackManifestSchema.parse((await validateCharacterPackZip(pack())).manifest);
    const names = ['Neutral', 'Happy', 'Shy', 'Cute', 'Annoyed', 'Angry', 'Surprised', 'Sad', 'Sleepy', 'Curious', 'Smug'];
    expect(live2dCue(manifest, 'calm', names, {}).expression).toBe('Neutral');
    expect(live2dCue(manifest, 'shy', names, {Embarrassed: 1})).toEqual({expression:'Shy', group:'Embarrassed'});
    expect(live2dCue(manifest, 'thinking', names, {Thinking: 0})).toEqual({expression:'Curious', group:undefined});
    expect(live2dCue({...manifest, live2d: {expressions: {shy:'Blush'}}}, 'shy', names, {}).expression).toBe('Blush');
  });
});

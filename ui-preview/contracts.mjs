// No external HTTP. Run from the repository root.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { readFileSync, readdirSync } from 'node:fs';
const src = 'apps/web/src/design/';
for (const filename of readdirSync(src)) {
  const source = readFileSync(src + filename, 'utf8');
  assert.doesNotMatch(
    source,
    /ui-preview|fixtures|localhost|example\.invalid|久远彼方|test\.png/,
    'sample data in production',
  );
  if (filename.endsWith('tsx'))
    assert.doesNotMatch(
      source,
      /\bfetch\(|dangerouslySetInnerHTML|localStorage|sessionStorage|window\.confirm\(/,
    );
}
const bundle = await build({
  entryPoints: [src + 'api.ts'],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
});
const { read, inspectMedia, uploadOne, persist } = await import(
  'data:text/javascript;base64,' +
    Buffer.from(bundle.outputFiles[0].contents).toString('base64')
);
const calls = [];
let respond = {};
globalThis.fetch = async (url, options) => {
  calls.push([
    url,
    options.method,
    options.body instanceof FormData
      ? 'file'
      : JSON.parse(options.body || '{}'),
  ]);
  return new Response(JSON.stringify(respond));
};
const host = async () => {
  throw Error('host required');
};
const run = (a) => persist(a, host);
const last = () => calls.at(-1);
await read.memoryView('historical');
assert.equal(last()[0], '/api/memories?view=historical');
await read.memoryCard('id');
assert.equal(last()[0], '/api/agents/id/memory-card?includePending=true');
await run({ type: 'memory', action: 'validate', id: 'm', version: 7 });
assert.deepEqual(last(), ['/api/memories/m/validate', 'POST', { version: 7 }]);
await run({ type: 'merge', id: 'm', source: 'src' });
assert.deepEqual(last()[2], { sourceMemoryIds: ['src'], confirm: true });
await run({ type: 'publish', id: 'd', version: 4 });
assert.equal(last()[0], '/api/life/diary/d/publish-request');
await run({
  type: 'assign',
  mode: 'proxy',
  targetType: 'model_route',
  targetId: 'r',
  proxyId: 'p',
});
assert.deepEqual(last(), [
  '/api/network/assignments',
  'PUT',
  { targetType: 'model_route', targetId: 'r', mode: 'proxy', proxyId: 'p' },
]);
await run({
  type: 'assign',
  mode: 'inherit',
  targetType: 'connection',
  targetId: 'x',
});
assert.equal(last()[1], 'DELETE');
await run({
  type: 'group',
  id: 'i',
  group: {
    groupId: 'g',
    version: 9,
    allowProactiveTopic: false,
    allowVoice: false,
  },
  mode: 'natural',
});
assert.deepEqual(last(), [
  '/api/plugins/instances/i/qq/groups/g',
  'PUT',
  {
    enabled: true,
    mode: 'natural',
    expectedVersion: 9,
    allowVoice: false,
    allowProactiveTopic: false,
    allowNaturalContinuation: true,
  },
]);
await assert.rejects(
  run({ type: 'plugin', id: 'i', enabled: true, expectedVersion: 2 }),
);
assert.equal(last()[0], '/api/plugins/instances/i/preflight');
respond = { canEnable: true };
await run({ type: 'plugin', id: 'i', enabled: true, expectedVersion: 2 });
assert.equal(last()[2].expectedVersion, 2);
await assert.rejects(inspectMedia('id'));
respond = {
  mediaId: 'id',
  confirmationFingerprint: 'a'.repeat(64),
  observations: 2,
  worldEntries: 0,
  memoriesRetracted: 0,
  memoriesUpdated: 0,
  memoryEmbeddings: 0,
  externalSources: 0,
  knowledgeEvidence: 0,
  knowledgeRecomputed: 0,
  knowledgeRetracted: 0,
  knowledgeEmbeddings: 0,
  contextPackages: 0,
  mediaClaims: 0,
  researchCitations: 0,
  researchQuestionsStaled: 0,
  messagesRedacted: 1,
};
const impact = await inspectMedia('id');
await run({ type: 'delete', impact });
assert.deepEqual(last(), [
  '/api/media/id/delete',
  'POST',
  { confirm: true, confirmationFingerprint: 'a'.repeat(64) },
]);
respond = { media: { mediaId: 'f1' } };
const m = await uploadOne(
  new File(['test'], 'test.txt'),
  'c',
  new AbortController().signal,
);
assert.equal(m.mediaId, 'f1');
assert.equal(last()[2], 'file');
await assert.rejects(
  run({ type: 'consent', allow: true, id: 'scope' }),
  /host required/,
);
console.log(
  'Design isolation and adapter checks passed. Intercepted requests:',
  calls.length,
);

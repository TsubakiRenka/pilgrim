import { expect, test, vi } from 'vitest';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { pluginManifestSchema } from '@pilgrim/contracts';
import { postSimulation } from '../../src/connections/qzone-simulator.js';
import { PluginProcess } from '../../src/plugins/host.js';
import { buildSandboxCommand } from '../../src/plugins/sandbox.js';
import { checkArgs, selectTools } from '../../src/plugins/private-tools.js';
import { operationDigest } from '../../src/plugins/private-ledger.js';
import { checkEnvelope, routeFor, type PrivateCall } from '../../src/plugins/controlled-bridge.js';

const manifest = pluginManifestSchema.parse(
  JSON.parse(readFileSync('plugins/optional/qzone/runtime/plugin.json', 'utf8')),
);
const instance = {
  instanceId: 'i',
  installationId: 'p',
  enabled: true,
  manifest,
  runtimeRunning: true,
  trustLevel: 'third_party' as const,
};
test('one unambiguous provider only', () => {
  expect(selectTools([instance])).toHaveLength(5);
  expect(selectTools([instance, { ...instance, instanceId: 'b' }])).toHaveLength(0);
  expect(selectTools([{ ...instance, enabled: false }])).toHaveLength(0);
});
test('strict private args and control fields', () => {
  const { schema } = selectTools([instance]).find((x) => x.t.name === 'qzone.post.create')!;
  const args = { text: 'demo', audience: 'private' };
  expect(() => checkArgs(schema, args)).not.toThrow();
  for (const key of ['confirm', 'operationId', 'url', 'approvalConfirmed', 'unknown', 'constructor'])
    expect(() => checkArgs(schema, { ...args, [key]: true })).toThrow();
});
const action = 'qzone.post.create';
const args = { text: 'hello', mediaIds: ['b', 'a'], audience: 'private' };
const call = (): PrivateCall => ({
  tenantId: 't',
  agentId: 'a',
  userId: 'u',
  id: 'id',
  action,
  args,
  digest: operationDigest(action, args),
  binding: 'hash',
  instanceId: 'i',
  installationId: 'p',
  until: Date.now() + 3000,
  write: true,
  used: new Set(),
});
const msg = {
  operation: action,
  input: args,
  schemaVersion: '1',
  operationId: 'id',
  operationDigest: call().digest,
  deadlineMs: 1000,
};
test('bridge strictly binds operation, media order, audience, id and deadline', () => {
  for (const change of [
    { operation: 'qzone.feed.list' },
    { operationId: 'other' },
    { operationDigest: 'xx' },
    { deadlineMs: 0 },
    { input: { ...args, mediaIds: ['a', 'b'] } },
    { input: { ...args, audience: 'public' } },
  ])
    expect(() => checkEnvelope(call(), { ...msg, ...change }, {})).toThrow();
  const c = call();
  expect(checkEnvelope(c, msg, {}).write).toBe(true);
  expect(() => checkEnvelope(c, msg, {})).toThrow();
  expect(() => checkEnvelope({ ...call(), write: false, action: 'qzone.feed.list' }, msg, {})).toThrow();
});
test('never use a plugin-provided endpoint or fallback to public networks', () => {
  vi.stubEnv('PILGRIM_Q_TEST_TOKEN_A', 'fixture-only');
  try {
    for (const url of ['http://192.168.1.5/', 'https://example.com/', 'https://169.254.169.254/']) {
      vi.stubEnv('PILGRIM_Q_SIMULATORS', JSON.stringify([{ ...call(), url, tokenEnv: 'PILGRIM_Q_TEST_TOKEN_A' }]));
      expect(() => routeFor(call())).toThrow();
    }
  } finally {
    vi.unstubAllEnvs();
  }
});
test('template speaks host actionKind and rejects ambiguous names', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'pilgrim-template-'));
  const proc = new PluginProcess({
    command: process.execPath,
    args: ['index.js'],
    cwd: resolve('plugins/templates/tool'),
    dataDir,
  });
  try {
    await proc.start({});
    const params = { actionKind: 'local.note', payload: { args: { text: 'hi' } } };
    expect(await proc.request('execute', params)).toMatchObject({
      status: 'succeeded',
      outputSummary: { note: 'hi' },
    });
    expect(await proc.request('execute', { ...params, name: 'other' })).toMatchObject({ status: 'failed' });
  } finally {
    await proc.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
test('sandbox cwd, mounts and no network', () => {
  const cmd = buildSandboxCommand({
    runtime: 'docker',
    pluginDir: '/src',
    dataDir: '/db',
    token: 'internal',
    entryArgs: ['index.js'],
  });
  expect(cmd.args.join(' ')).toContain('--workdir /plugin --network none');
  expect(cmd.args).toEqual(expect.arrayContaining(['/src:/plugin:ro', '/db:/data:rw', '--pull=never']));
});

test('host refuses simulator route changes between approval and transport', async () => {
  const op = call();
  const tokenEnv = 'PILGRIM_Q_TEST_TOKEN_A';
  const fixture = { ...op, url: 'https://192.168.1.5/simulator', tokenEnv };
  vi.stubEnv(tokenEnv, 'fixture-only');
  try {
    vi.stubEnv('PILGRIM_Q_SIMULATORS', JSON.stringify([fixture]));
    const binding = routeFor(op)!;
    expect(binding).toEqual({ url: fixture.url, tokenEnv });
    expect(routeFor({ ...op, tenantId: 'other' })).toBeNull();
    vi.stubEnv('PILGRIM_Q_SIMULATORS', '[]');
    await expect(postSimulation(op, binding, {
      operation: op.action, operationId: op.id, input: args, write: true, deadlineMs: 500,
    })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  } finally {
    vi.unstubAllEnvs();
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { processPhotoNote } from '../lib/handler.js';

const mediaId = '11111111-1111-4111-8111-111111111111';
const baseHost = {
  async configGet() {
    return { language: 'zh-CN' };
  },
  async mediaGet(id) {
    assert.equal(id, mediaId);
    return { mimeType: 'image/png', dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgQIAH2nWAAAAAElFTkSuQmCC' };
  },
  async capabilitiesCall(key, input) {
    assert.equal(key, 'vision.analyze');
    assert.ok(input.imageBase64 && input.prompt.includes('只描述画面可见内容'));
    return { result: { content: '画面可见暮色天空、街灯和湿润路面。', model: 'mock-vision-v1' } };
  },
};

test('获准图片：读取媒体一次，调用视觉能力一次，返回推断来源中文观察', async () => {
  let mediaCalls = 0;
  let capabilityCalls = 0;
  const out = await processPhotoNote(
    { mediaRef: { mediaId, mimeType: 'image/png', kind: 'image' }, deadlineMs: 1000 },
    {
      ...baseHost,
      async mediaGet(id) {
        mediaCalls++;
        return baseHost.mediaGet(id);
      },
      async capabilitiesCall(key, input) {
        capabilityCalls++;
        return baseHost.capabilitiesCall(key, input);
      },
    },
  );
  assert.equal(out.error, undefined);
  assert.match(out.content, /暮色天空/);
  assert.equal(out.provenance, 'inference');
  assert.equal(out.epistemicStatus, 'inferred');
  assert.equal(out.sourceRef, mediaId);
  assert.equal(mediaCalls, 1);
  assert.equal(capabilityCalls, 1);
});

test('缺授权：明确返回 CONSENT_REQUIRED 且不产生观察', async () => {
  const out = await processPhotoNote(
    { mediaRef: { mediaId, mimeType: 'image/png' } },
    { ...baseHost, async capabilitiesCall() { throw Object.assign(new Error('denied'), { code: 'CONSENT_REQUIRED' }); } },
  );
  assert.equal(out.error.code, 'CONSENT_REQUIRED');
  assert.equal(out.content, undefined);
});

test('媒体失效：明确返回 MEDIA_UNAVAILABLE', async () => {
  const out = await processPhotoNote(
    { mediaRef: { mediaId, mimeType: 'image/png' } },
    { ...baseHost, async mediaGet() { throw Object.assign(new Error('gone'), { code: 'MEDIA_NOT_FOUND' }); } },
  );
  assert.equal(out.error.code, 'MEDIA_UNAVAILABLE');
});

test('额度不足与超时：明确错误，不返回半截观察', async () => {
  const quota = await processPhotoNote(
    { mediaRef: { mediaId, mimeType: 'image/png' } },
    { ...baseHost, async capabilitiesCall() { throw Object.assign(new Error('limit'), { code: 'BUDGET_EXCEEDED' }); } },
  );
  assert.equal(quota.error.code, 'QUOTA_EXCEEDED');
  const timeout = await processPhotoNote(
    { mediaRef: { mediaId, mimeType: 'image/png' } },
    { ...baseHost, async capabilitiesCall() { throw Object.assign(new Error('timeout'), { code: 'CAPABILITY_TIMEOUT' }); } },
  );
  assert.equal(timeout.error.code, 'TIMEOUT');
});
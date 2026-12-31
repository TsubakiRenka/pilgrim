import { chooseSegments, parseSidx, prepareDash } from '../../src/media/bilibili-segments.js';
import { describe, expect, it } from 'vitest';
import { classifyBilibiliFailureDiagnostic as diagnose, splitSubtitleSegments } from '../../src/domain/bilibili-activity-pipeline.js';
import { normalizeAutonomyPolicy } from '../../src/settings/cognitive-policy-service.js';

describe('B站观看 · 12 月 29 日超时复现', () => {
  it('默认十分钟，保留用户已保存的时限', () => {
    expect(normalizeAutonomyPolicy({}).backgroundMaxDurationMs).toBe(600000);
    expect(normalizeAutonomyPolicy({backgroundMaxDurationMs: 180000}).backgroundMaxDurationMs).toBe(180000);
  });
  it.each(['ACTIVITY_DURATION_LIMIT','ACTIVITY_MODEL_CALL_LIMIT','ACTIVITY_TOKEN_LIMIT','DAILY_ACTIVITY_LIMIT_REACHED'])('%s 不提示网络错误', code => {
    expect(diagnose(code,'unsupported').failureStage).toBe('budget');
  });
  it('无可核验内容与实际网络错误分开', () => {
    expect(diagnose('NO_VERIFIED_PERCEPTION','unsupported').failureStage).toBe('material');
    expect(diagnose('NETWORK_ERROR','acquiring').failureStage).toBe('network');
  });
});

describe('B站模型诊断', () => {
  it('按具体步骤区分字幕模型、视觉模型与平台读取', () => {
    expect(diagnose('PROVIDER_UNAVAILABLE', '理解字幕（1/3）').recoveryAction).toContain('文字对话');
    expect(diagnose('PROVIDER_TIMEOUT', '分析画面（1/2）').recoveryAction).toContain('图像理解');
    expect(diagnose('PROVIDER_UNAVAILABLE', '整理观看结果').failureStage).toBe('model');
    expect(diagnose('PROVIDER_UNAVAILABLE', '获取视频信息').failureStage).not.toBe('model');
    expect(diagnose('CONSENT_REQUIRED', '理解字幕（1/3）').failureStage).toBe('permission');
  });

  it.each(['l1-0', 'vision-1200', 'l2'])('把旧版 %s 编号异常识别为可重试的本地问题，不回显日志', phase => {
    const log = 'invalid input syntax for type uuid: "act-00000000-0000-4000-8000-000000000000-' + phase + '-g1"';
    const result = diagnose('PROVIDER_UNAVAILABLE', 'failed', log);
    expect(result.summary).toContain('调用编号');
    expect(result.recoveryAction).toContain('重试此活动');
    expect(JSON.stringify(result)).not.toContain('act-');
    expect(diagnose('PROVIDER_UNAVAILABLE', '理解字幕（1/3）', 'ordinary upstream error').summary).toBeUndefined();
  });
});

describe('长视频受限取样', () => {
  it('在有限调用下覆盖片头、中段和片尾，不重复发送前几段', () => {
    const lines = Array.from({ length: 7 }, (_, i) => ({fromMs: i * 1000, toMs: (i+1)*1000, content: String(i)}));
    expect(splitSubtitleSegments(lines, 1, 3).map(s => s[0]?.content)).toEqual(['0', '3', '6']);
    expect(splitSubtitleSegments(lines, 10, 3)).toEqual([lines]);
  });

  it('不接受截断索引、嵌套索引、无效时标或超额读取', () => {
    const box = Buffer.alloc(44);
    box.writeUInt32BE(44);
    box.write('sidx', 4);
    box.writeUInt16BE(1, 30);
    box.writeUInt32BE(16, 32);
    box.writeUInt32BE(1000, 36);
    expect(() => parseSidx(box, 100)).toThrow('MEDIA_INDEX_INVALID');
    box.writeUInt32BE(1000, 16);
    expect(() => parseSidx(box.subarray(0, 43), 100)).toThrow('MEDIA_INDEX_INVALID');
    const segments = parseSidx(box, 100);
    expect(segments).toEqual([{start: 144, end: 159, timestampMs: 0}]);
    expect(() => chooseSegments(segments, 6, 15)).toThrow('MEDIA_TOO_LARGE');
    box.writeUInt32BE(0x80000010, 32);
    expect(() => parseSidx(box, 100)).toThrow('MEDIA_INDEX_INVALID');
  });

  it('上游忽略字节范围时终止，不下载整片', async () => {
    let requests = 0;
    await expect(prepareDash({segment_base:{initialization:'0-31', index_range:'32-75'}}, {
      request: async () => { requests++; return new Response('unexpected', {status:200}); },
      charge: async () => { throw new Error('不应继续消费'); },
      maxBytes: 1000, maxFrames: 4, durationMs: 5000,
    })).rejects.toThrow('MEDIA_RANGE_UNSUPPORTED');
    expect(requests).toBe(1);
  });
});

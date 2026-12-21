#!/usr/bin/env node
/**
 * M15.2 B6 成本与效果对照（合成数据；不代表真实模型效果或真实账单）。
 * 用法：node scripts/m15.2-cost-compare.mjs [--stdout] [--out docs/progress/m15.2-cost-compare.json]
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const outIdx = args.indexOf('--out');
const outPath = outIdx >= 0 ? resolve(process.cwd(), args[outIdx + 1] ?? '') : null;
const fixturePath = resolve(__dirname, 'fixtures/m15.2-cost-compare.json');
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarize(side, scenarios) {
  const total = {
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheInputTokens: 0,
    mediaSeconds: 0,
    frames: 0,
    cost: 0,
    unknown: 0,
    latencyMs: [],
  };
  for (const s of scenarios) {
    const r = s[side];
    total.calls += r.calls;
    total.inputTokens += r.inputTokens;
    total.outputTokens += r.outputTokens;
    total.cacheInputTokens += r.cacheInputTokens ?? 0;
    total.mediaSeconds += r.mediaSeconds ?? 0;
    total.frames += r.frames ?? 0;
    total.cost += r.cost;
    total.unknown += r.unknown ?? 0;
    total.latencyMs.push(...(r.latencyMs ?? []));
  }
  return {
    ...total,
    cost: Number(total.cost.toFixed(6)),
    p50LatencyMs: percentile(total.latencyMs, 50),
    p95LatencyMs: percentile(total.latencyMs, 95),
  };
}

function delta(base, cur) {
  const diff = Number((cur - base).toFixed(6));
  if (base === 0) return { diff, pct: null, note: '基线为零，仅报告差值' };
  return { diff, pct: Number((((cur - base) / base) * 100).toFixed(2)), note: '下降百分比分母为基线值' };
}

const scenarios = fixture.scenarios.map((s) => ({
  id: s.id,
  label: s.label,
  baseline: s.baseline,
  current: s.current,
  callsDelta: delta(s.baseline.calls, s.current.calls),
  costDelta: delta(s.baseline.cost, s.current.cost),
}));
const baseline = summarize('baseline', fixture.scenarios);
const current = summarize('current', fixture.scenarios);

// 硬性质量门禁：任何关键场景退化都直接失败，不用平均值覆盖。
const failures = [];
const check = (cond, msg) => {
  if (!cond) failures.push(msg);
};
const greeting = scenarios.find((s) => s.id === 'greeting-goodnight');
check(greeting?.current.quality.unrelatedMemoriesInjected === 0, '纯问候仍注入无关记忆');
check(greeting?.current.calls < greeting?.baseline.calls, '纯问候未减少冗余提取/上下文调用');
check(greeting?.current.quality.boundariesKept && greeting?.current.quality.preferenceKept, '纯问候丢失边界或偏好');
const daily = scenarios.find((s) => s.id === 'daily-photo-preference');
check(daily?.current.quality.lowWeightBlueHourHit === true, '低权重蓝调时刻记忆未命中');
check(daily?.current.quality.counterexampleKept === true && daily?.current.quality.evidenceKept === true, '证据/反例丢失');
const voice = scenarios.find((s) => s.id === 'voice-ten-turns');
check(voice?.current.quality.tenNewSegments === 10, '十轮语音新增消费不是十段');
check(voice?.current.quality.shortUtteranceKept && voice?.current.quality.stopWins, '短句或停止优先退化');
const camera = scenarios.find((s) => s.id === 'camera-similar-frames');
check(camera?.current.quality.similarFramesDropped >= 1 && camera?.current.quality.obviousChangeKept, '相似帧降频或突变保留失败');
check(current.unknown === 0, '当前版本仍有未知价格项需要单列');

const report = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  evidenceBoundary: '合成夹具模拟回放；非真实模型自然度/识别准确度/真实账单；未知项须在验收表单列。',
  fixture: 'scripts/fixtures/m15.2-cost-compare.json',
  baseline,
  current,
  deltas: {
    calls: delta(baseline.calls, current.calls),
    inputTokens: delta(baseline.inputTokens, current.inputTokens),
    outputTokens: delta(baseline.outputTokens, current.outputTokens),
    cost: delta(baseline.cost, current.cost),
    unknown: delta(baseline.unknown, current.unknown),
  },
  scenarios,
  qualityGate: { passed: failures.length === 0, failures },
};
const text = `${JSON.stringify(report, null, 2)}\n`;
if (outPath) {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, text, 'utf8');
}
if (args.includes('--stdout') || !outPath) process.stdout.write(text);
if (failures.length > 0) process.exit(1);
import { describe, expect, it } from 'vitest';
import {
  AssistantOutputNormalizer,
  formatInternalContextEntry,
  normalizeAssistantOutput,
  splitAssistantMessageForDisplay,
  stripKnownMessageProvenance,
} from '@pilgrim/contracts';
import { parseQqDecision } from '../../src/domain/qq-group-service.js';
import { parseProactiveOutput, parseProactiveOutputDetailed } from '../../src/domain/proactive-service.js';

const MSG_ID = '123e4567-e89b-12d3-a456-426614174000';

describe('M15.4.2 R1 统一消息输出规范化', () => {
  it('MSG01 完整来源头（含 UUID）从规范正文移除并保留结构化来源元数据', () => {
    const raw = `[来源：AI生成 | 消息:${MSG_ID}]\n\n正文第一段。\n\n正文第二段。`;
    const out = normalizeAssistantOutput(raw);
    expect(out.content).toBe('正文第一段。\n\n正文第二段。');
    expect(out.empty).toBe(false);
    expect(out.changed).toBe(true);
    expect(out.provenance.strippedHeaderCount).toBe(1);
    expect(out.provenance.headers[0]).toMatchObject({ kind: 'source_header', source: 'AI生成', messageId: MSG_ID });
  });

  it('MSG02 简化来源头、空白/中英文冒号/全角分隔符变体均可识别', () => {
    const samples = [
      '[来源：AI生成]\n正文',
      '[ 来源 : AI 生成 ]\n正文',
      '[来源:AI生成 | 消息ID:123e4567-e89b-12d3-a456-426614174000]\n正文',
      '【来源：AI生成｜消息：123e4567-e89b-12d3-a456-426614174000】\n正文',
    ];
    for (const raw of samples) {
      const out = normalizeAssistantOutput(raw);
      expect(out.content).toBe('正文');
      expect(out.provenance.strippedHeaderCount).toBe(1);
    }
  });

  it('MSG03 连续重复来源头与 CRLF 被清理，正文保留', () => {
    const raw =
      `[来源：AI生成 | 消息:${MSG_ID}]\r\n[来源：AI生成]\r\n\r\n` +
      `第一行\r\n\r\n\r\n\r\n第二行\r\n\r\n\r\n第三行`;
    const out = normalizeAssistantOutput(raw);
    expect(out.provenance.strippedHeaderCount).toBe(2);
    expect(out.content).toBe('第一行\n\n第二行\n\n第三行');
  });

  it('MSG04 用户输入、引用、行内代码、代码围栏、动作描写和普通括号不误删', () => {
    const raw = [
      '用户原话：“我输入了 [来源：AI生成 | 消息:123e4567-e89b-12d3-a456-426614174000] 这个词。”',
      '> [来源：AI生成 | 消息:123e4567-e89b-12d3-a456-426614174000]',
      '“她说 [来源：AI生成] 不是真的”',
      '`[来源：AI生成 | 消息:123e4567-e89b-12d3-a456-426614174000]`',
      '[来源：AI生成的图片] 是普通括号文本',
      '（她笑了笑，动作描写 [来源：AI生成]）',
      '```text',
      '[来源：AI生成 | 消息:123e4567-e89b-12d3-a456-426614174000]',
      '```',
    ].join('\n');
    const out = normalizeAssistantOutput(raw);
    expect(out.provenance.strippedHeaderCount).toBe(0);
    expect(out.content).toBe(raw);
  });

  it('MSG05 任意字符边界拆分流式输出：无瞬时泄露、最终与批处理一致', () => {
    const raw =
      `[来源：AI生成 | 消息:${MSG_ID}]\n` +
      `第一段，包含普通 [括号] 与 UUID-like 文本。\n\n\n\n第二段。\n\n\`\`\`\ncode-1\n\n\ncode-2\n\`\`\`\n结尾`;
    const batch = normalizeAssistantOutput(raw);
    for (let i = 0; i <= raw.length; i += 1) {
      const n = new AssistantOutputNormalizer();
      const emitted: string[] = [];
      emitted.push(...n.push(raw.slice(0, i)));
      emitted.push(...n.push(raw.slice(i)));
      emitted.push(...n.finish());
      let seen = '';
      expect(seen).not.toContain('[来源：AI生成');
      for (const piece of emitted) {
        seen += piece;
        expect(seen).not.toContain('[来源：AI生成');
        expect(seen).not.toContain(MSG_ID);
      }
      expect(seen).toBe(batch.content);
      expect(n.result().content).toBe(batch.content);
    }
  });

  it('MSG06 畸形/超长/未闭合头有界清理；空输出不产生正文', () => {
    const incomplete = '[来源：AI生成 | 消息:123e4567-e89b-12d3-a456';
    const out1 = normalizeAssistantOutput(incomplete);
    expect(out1.content).toBe('');
    expect(out1.empty).toBe(true);
    expect(out1.provenance.strippedHeaderCount).toBe(1);

    const overlong = `[来源：AI生成 | 消息:${'a'.repeat(400)}\n正文`;
    const out2 = normalizeAssistantOutput(overlong);
    expect(out2.content).toBe('正文');

    const headerOnly = `[来源：AI生成 | 消息:${MSG_ID}]\n\n   \n`;
    const out3 = normalizeAssistantOutput(headerOnly);
    expect(out3.content).toBe('');
    expect(out3.empty).toBe(true);

    const normal = normalizeAssistantOutput('[来源：AI生成的图片] 正常文本');
    expect(normal.content).toBe('[来源：AI生成的图片] 正常文本');
    expect(normal.provenance.strippedHeaderCount).toBe(0);
  });

  it('MSG07 同一模型输出在 Web/QQ/主动消息路径得到同一规范正文', () => {
    const raw = `[来源：AI生成 | 消息:${MSG_ID}]\n这是同一段回复。`;
    const web = splitAssistantMessageForDisplay(raw, 'assistant');
    expect(web.text).toBe('这是同一段回复。');
    expect(web.provenance).toBe(`[来源：AI生成 | 消息:${MSG_ID}]`);

    const qq = parseQqDecision(JSON.stringify({ action: 'reply', text: raw, reason: 'ok', confidence: 0.9 }));
    expect(qq.action).toBe('reply');
    expect(qq.text).toBe('这是同一段回复。');

    const proactive = parseProactiveOutput(JSON.stringify({ message: raw }));
    expect(proactive).toBe('这是同一段回复。');
    const detailed = parseProactiveOutputDetailed(JSON.stringify({ message: raw }));
    expect(detailed?.provenance.strippedHeaderCount).toBe(1);

    const emptyProactive = parseProactiveOutput(JSON.stringify({ message: `[来源：AI生成]\n` }));
    expect(emptyProactive).toBeNull();
    const emptyQq = parseQqDecision(JSON.stringify({ action: 'reply', text: `[来源：AI生成]\n`, reason: 'x', confidence: 0.9 }));
    expect(emptyQq.action).toBe('observe');
    expect(emptyQq.text).toBe('');
  });

  it('MSG08 时间线/通知标题内嵌来源头被展示层清理，代码与引用保留', () => {
    expect(stripKnownMessageProvenance(`她说：[来源：AI生成 | 消息:${MSG_ID}] 今天天气不错`)).toBe('她说：今天天气不错');
    expect(stripKnownMessageProvenance(`\`[来源：AI生成 | 消息:${MSG_ID}]\``)).toBe(`\`[来源：AI生成 | 消息:${MSG_ID}]\``);
    expect(stripKnownMessageProvenance(`“引用 [来源：AI生成] 保留”`)).toBe(`“引用 [来源：AI生成] 保留”`);
    expect(
      stripKnownMessageProvenance(`\`\`\`\n[来源：AI生成 | 消息:${MSG_ID}]\n\`\`\``),
    ).toBe(`\`\`\`\n[来源：AI生成 | 消息:${MSG_ID}]\n\`\`\``);
  });

  it('MSG09 历史消息只做展示兼容：原文不被拆分函数修改，来源详情可读取', () => {
    const original = `[来源：AI生成 | 消息:${MSG_ID}]\n\n历史正文第一段。\n\n历史正文第二段。`;
    const before = original;
    const split = splitAssistantMessageForDisplay(original, 'assistant');
    expect(original).toBe(before);
    expect(split.text).toContain('历史正文第一段。');
    expect(split.text).toContain('历史正文第二段。');
    expect(split.text).not.toContain('[来源：AI生成');
    expect(split.provenance).toBe(`[来源：AI生成 | 消息:${MSG_ID}]`);
    expect(splitAssistantMessageForDisplay(original, 'user').text).toBe(original);
  });

  it('MSG11 普通正文异常连续空行折叠，代码围栏/引用/行内格式保留', () => {
    const raw = [
      '第一段',
      '第一段第二行',
      '',
      '',
      '',
      '',
      '第二段',
      '',
      '```',
      'code-1',
      '',
      '',
      '',
      'code-2',
      '```',
      '',
      '第三段',
    ].join('\n');
    const out = normalizeAssistantOutput(raw);
    expect(out.content).toBe(
      '第一段\n第一段第二行\n\n第二段\n\n```\ncode-1\n\n\n\ncode-2\n```\n\n第三段',
    );
  });

  it('MSG12 正文中间已知来源头（含全角/重复/畸形变体）在流式与批量中清理，普通括号、引用、代码与动作描写保留', () => {
    const raw =
      `前文 [来源：AI生成 | 消息:${MSG_ID}] 后文\n` +
      `续写【来源：AI生成｜消息：${MSG_ID}】继续\n` +
      `普通 [来源：AI生成的图片] 与 [链接](https://example.com) 保留\n` +
      `“引用 [来源：AI生成 | 消息:${MSG_ID}] 保留”\n` +
      `（她笑了笑，动作描写 [来源：AI生成]）\n` +
      `\`[来源：AI生成 | 消息:${MSG_ID}]\`\n` +
      `> [来源：AI生成 | 消息:${MSG_ID}]`;
    const expected = raw
      .replace(/\s*[\[【]来源：[^\]】]*[\]】]/, '')
      .split('\n')
      .map((line, idx) => {
        if (idx === 1) return `续写继续`;
        if (idx === 2) return line;
        return line;
      })
      .join('\n');
    const batch = normalizeAssistantOutput(raw);
    expect(batch.provenance.strippedHeaderCount).toBe(2);
    expect(batch.content).toContain('前文 后文');
    expect(batch.content).toContain('续写继续');
    expect(batch.content).toContain('[来源：AI生成的图片]');
    expect(batch.content).toContain('“引用 [来源：AI生成 | 消息:' + MSG_ID + '] 保留”');
    expect(batch.content).toContain('（她笑了笑，动作描写 [来源：AI生成]）');
    expect(batch.content).toContain('`[来源：AI生成 | 消息:' + MSG_ID + ']`');
    expect(batch.content).toContain('> [来源：AI生成 | 消息:' + MSG_ID + ']');
    expect(expected).toContain('前文 后文');
    for (let i = 0; i <= raw.length; i += 1) {
      const n = new AssistantOutputNormalizer();
      const emitted: string[] = [];
      emitted.push(...n.push(raw.slice(0, i)));
      emitted.push(...n.push(raw.slice(i)));
      emitted.push(...n.finish());
      let seen = '';
      for (const piece of emitted) {
        seen += piece;
        const firstLine = seen.split('\n')[0]!;
        expect(firstLine).not.toContain('来源：AI生成');
        expect(firstLine).not.toContain(MSG_ID);
      }
      expect(seen).toBe(batch.content);
    }
  });

  it('内部上下文包装不会成为回复模板，且若被模型复制可被规范化清理', () => {
    const wrapped = formatInternalContextEntry({
      role: 'assistant',
      source: 'AI生成',
      messageId: MSG_ID,
      content: '历史回复',
      current: true,
    });
    expect(wrapped).toContain('[内部上下文记录');
    const out = normalizeAssistantOutput(`${wrapped}\n新的正文`);
    expect(out.content).toBe('历史回复\n新的正文');
    expect(out.provenance.headers[0]?.kind).toBe('internal_context');
  });
});
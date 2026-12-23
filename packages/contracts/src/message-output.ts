/**
 * Unified assistant-output normalization (M15.4.2 R1).
 *
 * The server context layer historically wrapped conversation messages with internal
 * provenance headers such as `[来源：AI生成 | 消息:<uuid>]`. Models sometimes copied
 * those headers into their visible reply. This module is the single source of truth
 * for removing only *known internal headers* at safe positions, while preserving
 * normal brackets, UUIDs, quoted text, inline code and fenced code blocks.
 *
 * It is shared by server persistence/streaming/channel boundaries and by the web
 * display layer for conservative historical compatibility without rewriting data.
 */

const MAX_INTERNAL_HEADER_LENGTH = 256;
const MAX_LINE_PREFIX_LENGTH = 8;
const MAX_FENCE_LINE_LENGTH = 128;

const SOURCE_HEADER_RE =
  /^来源\s*[:：]\s*(AI\s*生成|模型生成)\s*(?:[|｜]\s*消息(?:\s*ID)?\s*[:：]\s*([0-9a-fA-F-]{8,128}))?\s*$/i;
const INTERNAL_CONTEXT_RE = /^内部上下文(?:记录)?(?:\s*[:：|｜][\s\S]*)?$/;

export type StrippedHeaderKind = 'source_header' | 'internal_context' | 'malformed_header';

export interface StrippedHeaderInfo {
  kind: StrippedHeaderKind;
  source?: string;
  messageId?: string;
  malformed?: boolean;
}

export interface MessageOutputProvenance {
  version: 1;
  origin: 'assistant_generated';
  strippedHeaderCount: number;
  headers: StrippedHeaderInfo[];
  rawLength: number;
  canonicalLength: number;
}

export interface NormalizedAssistantOutput {
  raw: string;
  content: string;
  changed: boolean;
  empty: boolean;
  provenance: MessageOutputProvenance;
}

interface HeaderParseResult {
  matched: boolean;
  candidate: boolean;
  info?: StrippedHeaderInfo;
}

function compactHeaderText(text: string): string {
  return text.replace(/[ \t\r\n]+/g, '');
}

function headerCandidateInner(inner: string): boolean {
  const compact = compactHeaderText(inner);
  if (!compact) return false;
  if (compact.startsWith('内部上下文')) return true;
  if (!compact.startsWith('来源')) return false;
  const rest = compact.slice(2);
  if (rest === '') return true;
  if (!rest.startsWith(':') && !rest.startsWith('：')) return false;
  const target = rest.slice(1);
  if (target === '') return true;
  if ('AI生成'.startsWith(target) || '模型生成'.startsWith(target)) return true;
  if (target.startsWith('AI生成') || target.startsWith('模型生成')) {
    const suffix = target.replace(/^(?:AI生成|模型生成)/, '');
    // Only a pipe/message-ID tail is a known internal header shape. A phrase such as
    // `[来源：AI生成的图片]` is ordinary prose and must be preserved.
    return suffix === '' || suffix.startsWith('|') || suffix.startsWith('｜') || suffix.startsWith('消息');
  }
  return false;
}

/** 流式探测期间判断前缀是否仍可能构成已知内部头，避免过早吐出 '[来源...' 的字符造成瞬时泄漏。 */
function isPossibleHeaderPrefix(rawProbe: string): boolean {
  const token = rawProbe.replace(/^[ \t]+/, '');
  if (!token || (token[0] !== '[' && token[0] !== '【')) return false;
  const compact = compactHeaderText(token.slice(1));
  if (!compact) return true;
  if (compact.startsWith('内部上下文')) return true;
  if ('内部上下文'.startsWith(compact)) return true;
  if ('来源'.startsWith(compact)) return true;
  if (!compact.startsWith('来源')) return false;
  return headerCandidateInner(compact);
}

function parseHeaderToken(rawToken: string): HeaderParseResult {
  const token = rawToken.replace(/^[ \t]+/, '');
  const open = token[0];
  const close = open === '[' ? ']' : open === '【' ? '】' : '';
  if (!open || !close || token[token.length - 1] !== close) {
    const inner = open === '[' || open === '【' ? token.slice(1) : '';
    return { matched: false, candidate: headerCandidateInner(inner) };
  }
  const inner = token.slice(1, -1);
  if (open === '[' || open === '【') {
    // also tolerate mixed bracket pairs only for candidate detection, not stripping;
    // stripping requires a matching bracket pair.
  }
  if (INTERNAL_CONTEXT_RE.test(inner)) {
    const source = inner.match(/来源\s*[:：=]\s*([^|｜\s]+)/)?.[1];
    const messageId = inner.match(/消息(?:\s*ID)?\s*[:：=]\s*([0-9a-fA-F-]{8,128})/i)?.[1];
    return {
      matched: true,
      candidate: true,
      info: {
        kind: 'internal_context',
        ...(source ? { source } : {}),
        ...(messageId ? { messageId } : {}),
      },
    };
  }
  const sourceMatch = SOURCE_HEADER_RE.exec(inner);
  if (sourceMatch) {
    const source = sourceMatch[1]!.replace(/\s+/g, '');
    const messageId = sourceMatch[2];
    return {
      matched: true,
      candidate: true,
      info: {
        kind: 'source_header',
        source,
        ...(messageId ? { messageId } : {}),
      },
    };
  }
  if (headerCandidateInner(inner)) {
    const source = inner.match(/来源\s*[:：]\s*(AI\s*生成|模型生成)/i)?.[1]?.replace(/\s+/g, '');
    const messageId = inner.match(/消息(?:\s*ID)?\s*[:：]\s*([0-9a-fA-F-]{8,128})/i)?.[1];
    return {
      matched: false,
      candidate: true,
      info: {
        kind: 'malformed_header',
        malformed: true,
        ...(source ? { source } : {}),
        ...(messageId ? { messageId } : {}),
      },
    };
  }
  return { matched: false, candidate: false };
}

function looksLikeInternalHeaderPrefix(rawProbe: string): boolean {
  const token = rawProbe.replace(/^[ \t]+/, '');
  if (!token || (token[0] !== '[' && token[0] !== '【')) return false;
  const inner = token.slice(1);
  return headerCandidateInner(inner);
}

/**
 * Draw the boundary that separates known internal source headers from ordinary text.
 * Bracket pairs, message IDs and code/quoted text are intentionally conservative.
 */
export function formatInternalContextEntry(input: {
  role: string;
  source: string;
  messageId?: string;
  content: string;
  current?: boolean;
}): string {
  const cleanSource = input.source.replace(/[|\]】\r\n]/g, '').slice(0, 40);
  const parts = [
    '内部上下文记录',
    '非回复模板，禁止复制本标记、来源或消息ID',
    `角色=${input.role}`,
    `来源=${cleanSource}`,
  ];
  if (input.messageId) parts.push(`消息ID=${input.messageId}`);
  if (input.current) parts.push('当前输入');
  return `[${parts.join(' | ')}]\n${input.content}`;
}

type NormalizerState =
  | 'lineStart'
  | 'lineBody'
  | 'headerProbe'
  | 'afterHeader'
  | 'inlineProbe'
  | 'afterInlineHeader'
  | 'malformedHeaderLine'
  | 'fenceProbe'
  | 'codeLineStart'
  | 'codeBody';

/**
 * Incremental normalizer. `push()` releases ordinary text immediately and holds only
 * a bounded prefix when a line could be a known internal header or code fence.
 * `finish()` is bounded and never waits for an unterminated header indefinitely.
 */
export class AssistantOutputNormalizer {
  private rawParts: string[] = [];
  private outParts: string[] = [];
  private emitted: string[] = [];
  private hasOutput = false;
  private pendingNewlines = 0;
  private pendingCR = false;
  private state: NormalizerState = 'lineStart';
  private lineProbe = '';
  private headerProbe = '';
  private fenceProbe = '';
  private codeLineProbe = '';
  private inlineProbe = '';
  private inBlockquoteLine = false;
  private inlineQuoteDepth = 0;
  private inlineCodeTicks = 0;
  private inlineTickRun = 0;
  private skipInlineSpace = false;
  private lastEmittedChar = '';
  private inCode = false;
  private fenceChar = '`';
  private fenceLen = 3;
  private headers: StrippedHeaderInfo[] = [];
  private finished = false;

  push(chunk: string): string[] {
    if (this.finished) return [];
    this.emitted = [];
    if (!chunk) return [];
    this.rawParts.push(chunk);
    for (let i = 0; i < chunk.length; i += 1) {
      let ch = chunk[i]!;
      if (this.pendingCR) {
        this.pendingCR = false;
        if (ch === '\n') {
          this.processNewline();
          continue;
        }
        this.processNewline();
      }
      if (ch === '\r') {
        this.pendingCR = true;
        continue;
      }
      if (ch === '\n') {
        this.processNewline();
        continue;
      }
      this.processChar(ch);
    }
    return this.emitted;
  }

  finish(): string[] {
    if (this.finished) return [];
    this.finished = true;
    this.emitted = [];
    if (this.pendingCR) {
      this.pendingCR = false;
      this.processNewline();
    }
    switch (this.state) {
      case 'headerProbe': {
        if (this.headerProbe) {
          if (looksLikeInternalHeaderPrefix(this.headerProbe)) {
            this.recordHeader({ kind: 'malformed_header', malformed: true });
          } else {
            this.beginLine();
            this.emit(this.headerProbe);
          }
          this.headerProbe = '';
        }
        this.state = 'lineStart';
        break;
      }
      case 'inlineProbe': {
        if (this.inlineProbe) {
          if (looksLikeInternalHeaderPrefix(this.inlineProbe)) {
            this.recordHeader({ kind: 'malformed_header', malformed: true });
          } else {
            this.emit(this.inlineProbe);
          }
          this.inlineProbe = '';
        }
        this.state = 'lineBody';
        break;
      }
      case 'afterInlineHeader': {
        this.skipInlineSpace = false;
        this.state = 'lineBody';
        break;
      }
      case 'fenceProbe': {
        if (this.fenceProbe) this.handleFenceLine(false);
        this.state = 'lineBody';
        break;
      }
      case 'codeLineStart': {
        if (this.codeLineProbe) {
          this.emit(this.codeLineProbe);
          this.codeLineProbe = '';
        }
        this.state = 'codeBody';
        break;
      }
      case 'lineStart': {
        // Trailing blank lines and line-leading indentation are trimmed.
        this.lineProbe = '';
        this.pendingNewlines = 0;
        break;
      }
      case 'afterHeader':
      case 'malformedHeaderLine':
        this.state = 'lineStart';
        break;
      default:
        break;
    }
    return this.emitted;
  }

  result(): NormalizedAssistantOutput {
    const raw = this.rawParts.join('');
    const joined = this.outParts.join('');
    const content = joined.trim() === '' ? '' : joined;
    return {
      raw,
      content,
      changed: content !== raw,
      empty: content.trim().length === 0,
      provenance: {
        version: 1,
        origin: 'assistant_generated',
        strippedHeaderCount: this.headers.length,
        headers: this.headers.map((h) => ({ ...h })),
        rawLength: raw.length,
        canonicalLength: content.length,
      },
    };
  }

  private emit(text: string): void {
    if (!text) return;
    this.outParts.push(text);
    this.emitted.push(text);
    const last = text[text.length - 1];
    if (last) this.lastEmittedChar = last;
    if (/[^\r\n]/.test(text)) this.hasOutput = true;
  }

  private beginLine(): void {
    if (this.pendingNewlines <= 0) return;
    const count = this.pendingNewlines;
    this.pendingNewlines = 0;
    if (!this.hasOutput) return;
    this.emit(count >= 2 ? '\n\n' : '\n');
  }

  private recordHeader(info: StrippedHeaderInfo): void {
    this.headers.push(info);
  }

  private resetLineLocalState(): void {
    this.inBlockquoteLine = false;
    this.inlineQuoteDepth = 0;
    this.inlineCodeTicks = 0;
    this.inlineTickRun = 0;
    this.inlineProbe = '';
    this.skipInlineSpace = false;
  }

  private processNewline(): void {
    switch (this.state) {
      case 'lineStart':
        this.lineProbe = '';
        this.pendingNewlines += 1;
        return;
      case 'lineBody':
        this.pendingNewlines += 1;
        this.lineProbe = '';
        this.resetLineLocalState();
        this.state = 'lineStart';
        return;
      case 'inlineProbe': {
        if (this.inlineProbe) {
          if (looksLikeInternalHeaderPrefix(this.inlineProbe)) {
            this.recordHeader({ kind: 'malformed_header', malformed: true });
          } else {
            this.emit(this.inlineProbe);
          }
          this.inlineProbe = '';
        }
        this.pendingNewlines += 1;
        this.lineProbe = '';
        this.resetLineLocalState();
        this.state = 'lineStart';
        return;
      }
      case 'afterInlineHeader':
        this.pendingNewlines += 1;
        this.lineProbe = '';
        this.resetLineLocalState();
        this.state = 'lineStart';
        return;
      case 'headerProbe': {
        if (this.headerProbe && looksLikeInternalHeaderPrefix(this.headerProbe)) {
          const parsed = parseHeaderToken(this.headerProbe);
          if (parsed.info) this.recordHeader(parsed.info);
          else this.recordHeader({ kind: 'malformed_header', malformed: true });
          this.headerProbe = '';
          // The header line's trailing newline is consumed with the header.
          this.state = 'lineStart';
        } else {
          const probe = this.headerProbe;
          this.headerProbe = '';
          this.beginLine();
          if (probe) this.emit(probe);
          this.pendingNewlines = 1;
          this.state = 'lineStart';
        }
        return;
      }
      case 'afterHeader':
        // Consume exactly the line break that terminated the header line.
        this.state = 'lineStart';
        return;
      case 'malformedHeaderLine':
        this.state = 'lineStart';
        return;
      case 'fenceProbe':
        this.handleFenceLine(true);
        return;
      case 'codeLineStart':
        this.handleCodeLine(true);
        return;
      case 'codeBody':
        this.emit('\n');
        this.codeLineProbe = '';
        this.state = 'codeLineStart';
        return;
    }
  }

  private processChar(ch: string): void {
    switch (this.state) {
      case 'lineStart':
        this.processLineStartChar(ch);
        return;
      case 'lineBody':
        this.processLineBodyChar(ch);
        return;
      case 'inlineProbe':
        this.inlineProbe += ch;
        if (ch === ']' || ch === '】') {
          this.finishInlineProbe();
          return;
        }
        if (!isPossibleHeaderPrefix(this.inlineProbe)) {
          const probe = this.inlineProbe;
          this.inlineProbe = '';
          this.emit(probe);
          this.state = 'lineBody';
          return;
        }
        if (this.inlineProbe.length > MAX_INTERNAL_HEADER_LENGTH) {
          this.recordHeader({ kind: 'malformed_header', malformed: true });
          this.inlineProbe = '';
          this.state = 'malformedHeaderLine';
        }
        return;
      case 'afterInlineHeader':
        if (this.skipInlineSpace && (ch === ' ' || ch === '	')) {
          this.skipInlineSpace = false;
          return;
        }
        this.skipInlineSpace = false;
        this.state = 'lineBody';
        this.processLineBodyChar(ch);
        return;
      case 'headerProbe':
        this.headerProbe += ch;
        if (ch === ']' || ch === '】') {
          this.finishHeaderProbe();
          return;
        }
        if (this.headerProbe.length > MAX_INTERNAL_HEADER_LENGTH) {
          if (looksLikeInternalHeaderPrefix(this.headerProbe)) {
            this.recordHeader({ kind: 'malformed_header', malformed: true });
            this.headerProbe = '';
            this.state = 'malformedHeaderLine';
          } else {
            const probe = this.headerProbe;
            this.headerProbe = '';
            this.beginLine();
            this.emit(probe);
            this.state = 'lineBody';
          }
        }
        return;
      case 'afterHeader':
        if (ch === ' ' || ch === '\t') return;
        if (ch === '[' || ch === '【') {
          this.headerProbe = ch;
          this.state = 'headerProbe';
          return;
        }
        this.beginLine();
        this.state = 'lineBody';
        this.processLineBodyChar(ch);
        return;
      case 'malformedHeaderLine':
        return;
      case 'fenceProbe': {
        this.fenceProbe += ch;
        // 行首单个/两个反引号不是围栏，而是行内代码起点：立即交给行内保护状态，
        // 避免把同一行的行内代码内容当作普通正文清理。
        const lead = /^[ \t]*/.exec(this.fenceProbe)?.[0] ?? '';
        const afterLead = this.fenceProbe.slice(lead.length);
        const runChar = afterLead[0];
        if ((runChar === '`' || runChar === '~') && afterLead.length > 1) {
          let run = 0;
          while (run < afterLead.length && afterLead[run] === runChar) run += 1;
          const nonFence = run < 3 && afterLead.length > run;
          const tooIndented = lead.length > 3;
          if (nonFence || tooIndented) {
            const buffered = this.fenceProbe;
            this.fenceProbe = '';
            this.beginLine();
            if (lead) this.emit(lead);
            this.state = 'lineBody';
            for (const c of afterLead) this.processLineBodyChar(c);
            void buffered;
            return;
          }
        }
        if (this.fenceProbe.length > MAX_FENCE_LINE_LENGTH) {
          const probe = this.fenceProbe;
          this.fenceProbe = '';
          this.beginLine();
          this.emit(probe);
          this.state = 'lineBody';
        }
        return;
      }
      case 'codeLineStart':
        this.codeLineProbe += ch;
        if (this.codeLineProbe.length > MAX_FENCE_LINE_LENGTH) {
          const probe = this.codeLineProbe;
          this.codeLineProbe = '';
          this.emit(probe);
          this.state = 'codeBody';
        }
        return;
      case 'codeBody':
        this.emit(ch);
        return;
    }
  }

  private processLineStartChar(ch: string): void {
    if ((ch === ' ' || ch === '\t') && this.lineProbe.length < MAX_LINE_PREFIX_LENGTH) {
      this.lineProbe += ch;
      return;
    }
    if (ch === '[' || ch === '【') {
      this.headerProbe = this.lineProbe + ch;
      this.lineProbe = '';
      this.state = 'headerProbe';
      return;
    }
    if (ch === '`' || ch === '~') {
      this.fenceProbe = this.lineProbe + ch;
      this.lineProbe = '';
      this.state = 'fenceProbe';
      return;
    }
    const prefix = this.lineProbe;
    this.lineProbe = '';
    const isQuoteLine = prefix.trim() === '' && ch === '>';
    this.beginLine();
    if (prefix) this.emit(prefix);
    this.state = 'lineBody';
    if (isQuoteLine && !this.inBlockquoteLine) {
      // 行首引用块（> ...）保持原文，不清理其中引用的内部标记。
      this.inBlockquoteLine = true;
      this.emit(ch);
      return;
    }
    this.processLineBodyChar(ch);
  }

  private processLineBodyChar(ch: string): void {
    if (this.inBlockquoteLine) {
      this.emit(ch);
      return;
    }
    if (this.inlineCodeTicks > 0) {
      this.emit(ch);
      if (ch === '`') {
        this.inlineTickRun += 1;
      } else {
        if (this.inlineTickRun === this.inlineCodeTicks) this.inlineCodeTicks = 0;
        this.inlineTickRun = 0;
      }
      return;
    }
    if (this.inlineTickRun > 0) {
      if (ch === '`') {
        this.emit(ch);
        this.inlineTickRun += 1;
        return;
      }
      this.inlineCodeTicks = this.inlineTickRun;
      this.inlineTickRun = 0;
      this.emit(ch);
      return;
    }
    if (ch === '`') {
      this.emit(ch);
      this.inlineTickRun = 1;
      return;
    }
    if (ch === '“' || ch === '「' || ch === '（') {
      this.inlineQuoteDepth += 1;
      this.emit(ch);
      return;
    }
    if (ch === '”' || ch === '」' || ch === '）') {
      if (this.inlineQuoteDepth > 0) this.inlineQuoteDepth -= 1;
      this.emit(ch);
      return;
    }
    if ((ch === '[' || ch === '【') && this.inlineQuoteDepth === 0) {
      this.inlineProbe = ch;
      this.state = 'inlineProbe';
      return;
    }
    this.emit(ch);
  }

  private finishInlineProbe(): void {
    const probe = this.inlineProbe;
    this.inlineProbe = '';
    const parsed = parseHeaderToken(probe);
    if (parsed.matched || parsed.candidate) {
      if (parsed.info) this.recordHeader(parsed.info);
      else this.recordHeader({ kind: 'malformed_header', malformed: true });
      const prev = this.lastEmittedChar;
      this.skipInlineSpace = !prev || /[\s：:，,。.!?！？；;（(【\[]/.test(prev);
      this.state = 'afterInlineHeader';
      return;
    }
    this.emit(probe);
    this.state = 'lineBody';
  }

  private finishHeaderProbe(): void {
    const probe = this.headerProbe;
    this.headerProbe = '';
    const parsed = parseHeaderToken(probe);
    if (parsed.matched) {
      if (parsed.info) this.recordHeader(parsed.info);
      this.state = 'afterHeader';
      return;
    }
    if (parsed.candidate) {
      this.recordHeader(parsed.info ?? { kind: 'malformed_header', malformed: true });
      // Known-looking but malformed headers are still internal; drop them and the
      // trailing newline rather than letting a broken variant leak to users.
      this.state = 'afterHeader';
      return;
    }
    this.beginLine();
    this.emit(probe);
    this.state = 'lineBody';
  }

  private handleFenceLine(hadNewline: boolean): void {
    const text = this.fenceProbe;
    this.fenceProbe = '';
    const match = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(text);
    this.beginLine();
    this.emit(text);
    if (match) {
      if (hadNewline) this.emit('\n');
      this.inCode = true;
      this.fenceChar = match[1]![0]!;
      this.fenceLen = match[1]!.length;
      this.codeLineProbe = '';
      this.state = hadNewline ? 'codeLineStart' : 'codeBody';
      return;
    }
    if (hadNewline) {
      this.pendingNewlines = 1;
      this.state = 'lineStart';
    } else {
      this.state = 'lineBody';
    }
  }

  private handleCodeLine(hadNewline: boolean): void {
    const text = this.codeLineProbe;
    this.codeLineProbe = '';
    const match = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(text);
    const closing = !!match && match[1]![0] === this.fenceChar && match[1]!.length >= this.fenceLen;
    this.emit(text);
    if (hadNewline) this.emit('\n');
    if (closing) {
      this.inCode = false;
      this.pendingNewlines = 0;
      this.state = hadNewline ? 'lineStart' : 'lineBody';
      return;
    }
    this.state = hadNewline ? 'codeLineStart' : 'codeBody';
  }
}

/** Batch helper; identical to pushing the entire string and calling finish()/result(). */
export function normalizeAssistantOutput(raw: string): NormalizedAssistantOutput {
  const normalizer = new AssistantOutputNormalizer();
  normalizer.push(raw);
  normalizer.finish();
  return normalizer.result();
}

function extractLeadingHeaderToken(raw: string): string | undefined {
  const text = raw.replace(/^[ \t\r\n]+/, '');
  const open = text[0];
  const close = open === '[' ? ']' : open === '【' ? '】' : '';
  if (!open || !close) return undefined;
  const end = text.indexOf(close);
  if (end < 0 || end > MAX_INTERNAL_HEADER_LENGTH) return undefined;
  const token = text.slice(0, end + 1);
  const parsed = parseHeaderToken(token);
  return parsed.matched || parsed.candidate ? token : undefined;
}

function insideCurlyQuote(text: string, index: number): boolean {
  let depth = 0;
  for (let i = 0; i < index; i += 1) {
    const ch = text[i];
    if (ch === '“' || ch === '「' || ch === '（') depth += 1;
    else if ((ch === '”' || ch === '」' || ch === '）') && depth > 0) depth -= 1;
  }
  return depth > 0;
}

function stripHeadersFromPlainSegment(segment: string): { text: string; changed: boolean } {
  let out = '';
  let cursor = 0;
  let changed = false;
  while (cursor < segment.length) {
    const ch = segment[cursor];
    if (ch !== '[' && ch !== '【') {
      out += ch;
      cursor += 1;
      continue;
    }
    const close = ch === '[' ? ']' : '】';
    const end = segment.indexOf(close, cursor + 1);
    if (end < 0 || end - cursor > MAX_INTERNAL_HEADER_LENGTH) {
      out += ch;
      cursor += 1;
      continue;
    }
    const token = segment.slice(cursor, end + 1);
    const parsed = parseHeaderToken(token);
    if ((parsed.matched || parsed.candidate) && !insideCurlyQuote(segment, cursor)) {
      changed = true;
      cursor = end + 1;
      if (segment[cursor] === ' ') {
        const prev = out[out.length - 1] ?? '';
        if (!prev || /[\s：:，,。.!?！？；;（(【\[]/.test(prev)) cursor += 1;
      }
      continue;
    }
    out += token;
    cursor = end + 1;
  }
  if (changed) out = out.replace(/[ \t]{2,}/g, ' ');
  return { text: out, changed };
}

/**
 * Conservative display-only cleanup for historical titles/labels that may embed a known
 * header mid-sentence (e.g. "她说：[来源：AI生成 | 消息:...] 正文"). Protected fenced code,
 * inline code spans, blockquotes and explicitly quoted (“…”) spans are left untouched.
 * Never rewrites persisted data.
 */
export function stripKnownMessageProvenance(content: string): string {
  if (!content) return '';
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let inCode = false;
  let fenceChar = '`';
  let fenceLen = 3;
  for (const line of lines) {
    if (inCode) {
      out.push(line);
      const closeMatch = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (closeMatch && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLen) {
        inCode = false;
      }
      continue;
    }
    const openMatch = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
    if (openMatch) {
      inCode = true;
      fenceChar = openMatch[1]![0]!;
      fenceLen = openMatch[1]!.length;
      out.push(line);
      continue;
    }
    if (/^[ \t]*>/.test(line)) {
      out.push(line);
      continue;
    }
    // Protect inline code spans while allowing cleanup of the text around them.
    let resultLine = '';
    let buffer = '';
    let inlineTicks = 0;
    const flushBuffer = () => {
      if (!buffer) return;
      resultLine += stripHeadersFromPlainSegment(buffer).text;
      buffer = '';
    };
    let i = 0;
    while (i < line.length) {
      const ch = line[i]!;
      if (ch === '`') {
        let run = 1;
        while (line[i + run] === '`') run += 1;
        if (inlineTicks === 0) {
          flushBuffer();
          inlineTicks = run;
          resultLine += line.slice(i, i + run);
        } else if (inlineTicks === run) {
          inlineTicks = 0;
          resultLine += line.slice(i, i + run);
        } else {
          resultLine += line.slice(i, i + run);
        }
        i += run;
        continue;
      }
      if (inlineTicks > 0) resultLine += ch;
      else buffer += ch;
      i += 1;
    }
    flushBuffer();
    if (inlineTicks > 0) {
      // Unmatched backtick: keep everything after it as literal code text.
    }
    out.push(resultLine);
  }
  const cleaned = out.join('\n').replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
  return cleaned;
}

export interface DisplayAssistantMessage {
  text: string;
  provenance?: string;
  provenanceMeta?: MessageOutputProvenance;
}

/**
 * Display-facing adapter: returns canonical text and keeps the original leading header
 * only for the message-detail view of historical records.
 */
export function splitAssistantMessageForDisplay(content: string, role: string): DisplayAssistantMessage {
  if (role !== 'assistant') return { text: content };
  const normalized = normalizeAssistantOutput(content);
  const leading = extractLeadingHeaderToken(content);
  const text = stripKnownMessageProvenance(normalized.content);
  return {
    text,
    ...(leading ? { provenance: leading } : {}),
    provenanceMeta: normalized.provenance,
  };
}
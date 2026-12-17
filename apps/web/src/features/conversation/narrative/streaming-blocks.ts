import { stripPlanFences } from "@/lib/plan-fences";

/** One display-ready slice of streamed response text. */
export type StreamingBlockPart =
  | { kind: "text"; text: string }
  | { kind: "fence"; lang: string; code: string; closed: boolean }
  | { kind: "table"; header: string[]; rows: string[][]; closed: boolean };

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
// A GFM separator row: only pipes, dashes, colons and whitespace, and it must
// contain both a pipe and a dash so a bare "---" horizontal rule is not one.
const TABLE_SEPARATOR_RE = /^\s*\|?[\s:|-]*-[\s:|-]*\|[\s:|-]*$/;
// The marker must be followed by whitespace, so a "---" setext underline or "**bold**" is not one.
const LIST_ITEM_START_RE = /^\s*(?:[-*+]|\d{1,9}[.)])[ \t]+\S/;

interface Line {
  text: string;
  start: number;
  end: number;
}

interface OpenFence {
  char: string;
  length: number;
  lang: string;
}

/**
 * Matches a CommonMark fence opener: up to three leading spaces plus a run of
 * backticks or tildes and an info string. A backtick fence whose info string
 * contains a backtick is not a fence at all; tilde fences have no such rule.
 */
function matchFenceOpen(line: string): OpenFence | null {
  const open = FENCE_OPEN_RE.exec(line);
  if (!open) return null;
  const marker = open[1]!;
  const info = open[2]!.trim();
  if (marker[0] === "`" && info.includes("`")) return null;
  return { char: marker[0]!, length: marker.length, lang: info.split(/\s+/)[0] ?? "" };
}

/** A closer repeats the opener's character at least as many times, with no info string. */
function isFenceClose(line: string, fence: OpenFence): boolean {
  const close = FENCE_CLOSE_RE.exec(line);
  return close !== null && close[1]![0] === fence.char && close[1]!.length >= fence.length;
}

/** Pipe rows indented four spaces or a tab are code blocks, not table rows. */
function isTableRow(line: string): boolean {
  return /^ {0,3}\|/.test(line);
}

/** A table starts at a pipe row whose next line is a separator row. */
function isTableStart(lines: Line[], index: number): boolean {
  return index + 1 < lines.length
    && isTableRow(lines[index]!.text)
    && TABLE_SEPARATOR_RE.test(lines[index + 1]!.text);
}

function tableCells(line: string): string[] {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
}

function toLines(text: string): Line[] {
  const lines: Line[] = [];
  let pos = 0;
  while (pos < text.length) {
    const newline = text.indexOf("\n", pos);
    const end = newline === -1 ? text.length : newline;
    lines.push({ text: text.slice(pos, end).replace(/\r$/, ""), start: pos, end });
    pos = end + 1;
  }
  return lines;
}

/** Emits the pending text run plus a fence part; returns where scanning resumes. */
function emitFence(lines: Line[], index: number, open: OpenFence, text: string, parts: StreamingBlockPart[], textStart: number) {
  const opener = lines[index]!;
  if (opener.start > textStart) parts.push({ kind: "text", text: text.slice(textStart, opener.start) });
  let cursor = index + 1;
  while (cursor < lines.length && !isFenceClose(lines[cursor]!.text, open)) cursor += 1;
  const closed = cursor < lines.length;
  const code = text
    .slice(opener.end + 1, closed ? lines[cursor]!.start : text.length)
    .replace(/\r\n/g, "\n")
    .replace(/\n$/, "");
  parts.push({ kind: "fence", lang: open.lang, code, closed });
  return { index: closed ? cursor + 1 : lines.length, textStart: closed ? lines[cursor]!.end + 1 : text.length };
}

/** Emits the pending text run plus a table part; returns where scanning resumes. */
function emitTable(lines: Line[], index: number, parts: StreamingBlockPart[], text: string, textStart: number) {
  const header = lines[index]!;
  if (header.start > textStart) parts.push({ kind: "text", text: text.slice(textStart, header.start) });
  let cursor = index + 2;
  while (cursor < lines.length && isTableRow(lines[cursor]!.text)) cursor += 1;
  const closed = cursor < lines.length;
  parts.push({
    kind: "table",
    header: tableCells(header.text),
    rows: lines.slice(index + 2, cursor).map((line) => tableCells(line.text)),
    closed,
  });
  return { index: cursor, textStart: closed ? lines[cursor]!.start : text.length };
}

/**
 * Splits streamed markdown into plain-text runs, fenced blocks, and tables so
 * completed constructs can render before the turn settles.
 *
 * A fence whose closing marker has not arrived yet is emitted with
 * `closed: false`, and a table still receiving rows (no following non-table
 * line) likewise, so callers can show assembling placeholders instead of
 * rendering partial structure. A fence-looking or table-looking line nested
 * inside an open fence is consumed as fence source, never promoted.
 */
export function splitStreamingBlocks(text: string): StreamingBlockPart[] {
  const lines = toLines(text);
  const parts: StreamingBlockPart[] = [];
  let textStart = 0;
  let index = 0;
  while (index < lines.length) {
    const open = matchFenceOpen(lines[index]!.text);
    if (open) {
      ({ index, textStart } = emitFence(lines, index, open, text, parts, textStart));
      continue;
    }
    if (isTableStart(lines, index)) {
      ({ index, textStart } = emitTable(lines, index, parts, text, textStart));
      continue;
    }
    index += 1;
  }
  if (textStart < text.length) {
    parts.push({ kind: "text", text: text.slice(textStart) });
  }
  return parts;
}

/** Where a block ends once a line outside a fence has been read, if it ends one. */
function blockBoundaryAfter(line: Line, terminated: boolean): number | undefined {
  if (terminated && line.text.trim() === "") return line.end + 1;
  if (line.start > 0 && LIST_ITEM_START_RE.test(line.text)) return line.start;
  return undefined;
}

interface SentenceScanState {
  ticks: number;
  brackets: number;
  linkDestination: number;
  emphasis: Set<string>;
}

function markerEnd(text: string, index: number): number {
  let end = index + 1;
  while (text[end] === text[index]) end += 1;
  return end;
}

function skipCodeMarker(text: string, index: number, state: SentenceScanState): number {
  const end = markerEnd(text, index);
  const count = end - index;
  if (!state.ticks) state.ticks = count;
  else if (state.ticks === count) state.ticks = 0;
  return end;
}

function skipEmphasisMarker(text: string, index: number, state: SentenceScanState): number {
  const end = markerEnd(text, index);
  const marker = text.slice(index, end);
  if (state.emphasis.has(marker)) state.emphasis.delete(marker);
  else state.emphasis.add(marker);
  return end;
}

function trackLinkDelimiter(text: string, index: number, state: SentenceScanState): void {
  const char = text[index];
  if (char === "[") state.brackets += 1;
  if (char === "]") state.brackets = Math.max(0, state.brackets - 1);
  if (char === "(" && (text[index - 1] === "]" || state.linkDestination)) state.linkDestination += 1;
  if (char === ")" && state.linkDestination) state.linkDestination -= 1;
}

function skipInlineConstruct(text: string, index: number, state: SentenceScanState): number {
  const char = text[index];
  if (char === "\\") return index + 2;
  if (char === "`") return skipCodeMarker(text, index, state);
  if (state.ticks) return index + 1;
  trackLinkDelimiter(text, index, state);
  if (char === "*" || char === "_" || char === "~") return skipEmphasisMarker(text, index, state);
  return index;
}

function closesEmphasis(ending: string, emphasis: ReadonlySet<string>): boolean {
  const unclosed = new Set(emphasis);
  let balanced = true;
  for (const marker of ending.matchAll(/\*+|_+|~+/g)) {
    if (!unclosed.delete(marker[0])) balanced = false;
  }
  return balanced && unclosed.size === 0;
}

function sentenceEnd(text: string, index: number, state: SentenceScanState): number | undefined {
  const char = text[index];
  if (state.brackets || state.linkDestination || !char || !/[.!?]/.test(char)) return undefined;
  const ending = /^[.!?](?:["'’”\])}]|\*+|_+|~+)*\s+/.exec(text.slice(index));
  if (!ending || !closesEmphasis(ending[0], state.emphasis)) return undefined;
  state.emphasis.clear();
  return index + ending[0].length;
}

function scanSentenceLine(text: string, line: Line, state: SentenceScanState, ends: number[]): void {
  for (let index = line.start; index < line.end; index += 1) {
    const next = skipInlineConstruct(text, index, state);
    if (next > index) {
      index = next - 1;
      continue;
    }
    const end = sentenceEnd(text, index, state);
    if (end !== undefined) {
      ends.push(end);
      index = end - 1;
    }
  }
}

function startsNonParagraph(line: string): boolean {
  return /^\s*(?:[-*+]|\d{1,9}[.)])[ \t]+/.test(line) || /^\s*(?:\||#{1,6}\s|>| {4}|\t)/.test(line);
}

/** Source offsets after complete sentences in plain Markdown paragraphs. */
export function completedSentenceEnds(text: string): number[] {
  const ends: number[] = [];
  const state: SentenceScanState = { ticks: 0, brackets: 0, linkDestination: 0, emphasis: new Set() };
  let fence: OpenFence | null = null;
  let plain = true;
  for (const line of toLines(text)) {
    if (fence) {
      if (isFenceClose(line.text, fence)) fence = null;
      continue;
    }
    fence = matchFenceOpen(line.text);
    if (fence) continue;
    if (!line.text.trim()) {
      plain = true;
      continue;
    }
    if (startsNonParagraph(line.text)) plain = false;
    if (plain) scanSentenceLine(text, line, state, ends);
  }
  return ends;
}

/**
 * Offsets, ascending, where a block of streamed markdown can no longer change shape: the end of a
 * newline-terminated whitespace-only line outside a fence, the start of a list item line outside a
 * fence, or the end of a newline-terminated fence closing line.
 *
 * List items count because answers often write a long list with no blank
 * lines, which would otherwise stay hidden until the turn ends.
 */
export function blockBoundaries(text: string): number[] {
  const boundaries: number[] = [];
  const mark = (offset: number | undefined) => {
    if (offset !== undefined && offset > (boundaries.at(-1) ?? 0)) boundaries.push(offset);
  };
  let fence: OpenFence | null = null;
  for (const line of toLines(text)) {
    const terminated = line.end < text.length;
    if (fence) {
      if (isFenceClose(line.text, fence)) {
        fence = null;
        if (terminated) mark(line.end + 1);
      }
      continue;
    }
    fence = matchFenceOpen(line.text);
    if (!fence) mark(blockBoundaryAfter(line, terminated));
  }
  return boundaries;
}

/**
 * Where each visible block of `text` after `from` ends. A whitespace-only run joins the block after it, so a
 * run of blank lines never makes a block of its own.
 */
export function blockEnds(text: string, from = 0): number[] {
  const ends: number[] = [];
  let start = from;
  for (const end of [...blockBoundaries(text), text.length]) {
    if (end <= from || text.slice(start, end).trim() === "") continue;
    ends.push(end);
    start = end;
  }
  return ends;
}

/**
 * The prefix of streamed markdown that can no longer change shape: everything
 * up to the last safe sentence or block boundary outside an open fence.
 * `committed + tail === text` always.
 */
export function committedStreamingText(text: string): { committed: string; tail: string } {
  const boundary = Math.max(blockBoundaries(text).at(-1) ?? 0, completedSentenceEnds(text).at(-1) ?? 0);
  return { committed: text.slice(0, boundary), tail: text.slice(boundary) };
}

/**
 * Whether a streaming answer paints anything yet: a committed sentence or block, or the placeholder of a
 * fence or table still open. Before that its row is empty, and nothing should say the answer has started.
 * `isStreaming` and `textMayContinue` are the flags `DeltaBlock` renders the same text with.
 */
export function streamingAnswerShows(text: string, isStreaming: boolean, textMayContinue: boolean): boolean {
  const visible = stripPlanFences(text, textMayContinue);
  if (!isStreaming) return visible.trim() !== "";
  const { committed, tail } = committedStreamingText(visible);
  return committed.trim() !== "" || splitStreamingBlocks(tail).some((part) => part.kind !== "text" && !part.closed);
}

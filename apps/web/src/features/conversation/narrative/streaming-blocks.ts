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

/** An ATX heading line. Its text is a block of its own, however the next line starts. */
const HEADING_RE = /^ {0,3}#{1,6}(?:[ \t]|$)/;
/** A thematic break, which `---` only is when no paragraph sits above it (there it underlines a heading). */
const THEMATIC_BREAK_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE_START_RE = /^ {0,3}>/;
/** Four spaces or a tab: code when it starts a block, an ordinary continuation inside a paragraph, quote, table or list. */
const INDENTED_RE = /^(?: {4}|\t)/;
/** The columns a list item's continuation lines are indented by at least; a lesser indent after a blank line leaves the list. */
const LIST_CONTINUATION_INDENT = 2;

/**
 * The kind of block the scan is inside, outside fences. It decides what a blank line or an indented line means:
 * a blank line ends a paragraph, quote or table but not a list or an indented code block, which can go on past it.
 */
type BlockContext = "none" | "text" | "quote" | "list" | "table" | "code";

/** A line that opens a block, which closes the one above it. */
interface BlockStart {
  context: BlockContext;
  /** Set when the line opens a fence. */
  fence?: OpenFence;
  /** Whether the line is a whole block by itself, as a heading is. */
  ownLine?: boolean;
}

function indentOf(line: string): number {
  return /^[ \t]*/.exec(line)![0].replace(/\t/g, "    ").length;
}

/** A table starts at a pipe row whose separator row has arrived whole, so a partial separator is not taken for one. */
function startsTable(lines: Line[], index: number, context: BlockContext, textLength: number): boolean {
  return context !== "table" && isTableStart(lines, index) && lines[index + 1]!.end < textLength;
}

/** The block a line opens, if it opens one. Lines that only continue the block above return undefined. */
function blockStartAt(lines: Line[], index: number, context: BlockContext, textLength: number): BlockStart | undefined {
  const text = lines[index]!.text;
  const fence = matchFenceOpen(text);
  if (fence) return { context: "none", fence };
  if (HEADING_RE.test(text) || (context === "none" && THEMATIC_BREAK_RE.test(text))) return { context: "none", ownLine: true };
  if (LIST_ITEM_START_RE.test(text)) return { context: "list" };
  if (startsTable(lines, index, context, textLength)) return { context: "table" };
  if (context !== "quote" && QUOTE_START_RE.test(text)) return { context: "quote" };
  return undefined;
}

/** Where the scan of a text has got to. */
interface Scan {
  boundaries: number[];
  fence: OpenFence | null;
  context: BlockContext;
  afterBlank: boolean;
}

function mark(scan: Scan, offset: number): void {
  if (offset > (scan.boundaries.at(-1) ?? 0)) scan.boundaries.push(offset);
}

function scanFenceLine(scan: Scan, line: Line, terminated: boolean): void {
  if (!scan.fence || !isFenceClose(line.text, scan.fence)) return;
  scan.fence = null;
  if (terminated) mark(scan, line.end + 1);
}

function scanBlankLine(scan: Scan, line: Line, terminated: boolean): void {
  // Blank lines inside indented code belong to it, and a list goes on if an indented line follows.
  if (scan.context !== "code" && terminated) mark(scan, line.end + 1);
  if (scan.context !== "code" && scan.context !== "list") scan.context = "none";
  scan.afterBlank = true;
}

/** Whether an unindented line after a blank line ends the list it follows. */
function endsList(scan: Scan, text: string): boolean {
  return scan.context === "list" && scan.afterBlank && indentOf(text) < LIST_CONTINUATION_INDENT && !LIST_ITEM_START_RE.test(text);
}

function scanContentLine(scan: Scan, lines: Line[], index: number, textLength: number): void {
  const line = lines[index]!;
  const indented = INDENTED_RE.test(line.text);
  if (scan.context === "code") {
    if (indented) return;
    mark(scan, line.start);
    scan.context = "none";
  } else if (endsList(scan, line.text)) {
    scan.context = "none";
  }
  scan.afterBlank = false;
  const start = blockStartAt(lines, index, scan.context, textLength);
  if (!start) {
    if (scan.context === "none") scan.context = indented ? "code" : "text";
    return;
  }
  mark(scan, line.start);
  if (start.ownLine && line.end < textLength) mark(scan, line.end + 1);
  scan.context = start.context;
  scan.fence = start.fence ?? null;
}

/**
 * Offsets, ascending, where a block of streamed markdown can no longer change shape. They follow the structure
 * Markdown gives the text, so each block the renderer makes is released by itself:
 *
 * - the end of a blank line, which closes a paragraph, quote or table (not a list, nor indented code, which a
 *   blank line cannot end because more of them may follow it);
 * - the start of a line that opens another block, which closes the one above it: a list item, fence, table
 *   (header and separator row both arrived), heading, quote, or thematic break;
 * - the end of a heading line and of a fence's closing line, which are blocks by themselves;
 * - the start of the first line after an indented code block that is not indented.
 *
 * List items count because answers often write a long list with no blank lines, which would otherwise stay
 * hidden until the turn ends. A line that has not been terminated by a newline never ends a block, so no
 * partial heading, fence line or separator row is mistaken for a finished one.
 */
export function blockBoundaries(text: string): number[] {
  const scan: Scan = { boundaries: [], fence: null, context: "none", afterBlank: false };
  const lines = toLines(text);
  for (const [index, line] of lines.entries()) {
    if (scan.fence) scanFenceLine(scan, line, line.end < text.length);
    else if (line.text.trim() === "") scanBlankLine(scan, line, line.end < text.length);
    else scanContentLine(scan, lines, index, text.length);
  }
  return scan.boundaries;
}

/**
 * Where each visible block of `text` ends. A whitespace-only run joins the block after it, so a
 * run of blank lines never makes a block of its own.
 */
export function blockEnds(text: string): number[] {
  const ends: number[] = [];
  let start = 0;
  for (const end of [...blockBoundaries(text), text.length]) {
    if (text.slice(start, end).trim() === "") continue;
    ends.push(end);
    start = end;
  }
  return ends;
}

/**
 * The prefix of streamed markdown that can no longer change shape: everything
 * up to the last block boundary outside an open fence. A block still being
 * written stays in the tail, even if it already holds a whole sentence.
 * `committed + tail === text` always.
 */
export function committedStreamingText(text: string): { committed: string; tail: string } {
  const boundary = blockBoundaries(text).at(-1) ?? 0;
  return { committed: text.slice(0, boundary), tail: text.slice(boundary) };
}

/**
 * Whether a streaming answer paints anything yet: a committed block, or the placeholder of a
 * fence or table still open. Before that its row is empty, and nothing should say the answer has started.
 * `isStreaming` and `textMayContinue` are the flags `DeltaBlock` renders the same text with.
 */
export function streamingAnswerShows(text: string, isStreaming: boolean, textMayContinue: boolean): boolean {
  const visible = stripPlanFences(text, textMayContinue);
  if (!isStreaming) return visible.trim() !== "";
  const { committed, tail } = committedStreamingText(visible);
  return committed.trim() !== "" || splitStreamingBlocks(tail).some((part) => part.kind !== "text" && !part.closed);
}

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
// Group 1 is the number of an ordered item.
const LIST_ITEM_START_RE = /^\s*(?:[-*+]|(\d{1,9})[.)])[ \t]+\S/;
const LIST_MARKER_RE = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]*)/;

interface Line {
  text: string;
  start: number;
  end: number;
}

interface OpenFence {
  char: string;
  length: number;
  lang: string;
  /**
   * Columns of the enclosing list item's content, which the fence's indentation is counted from: a fence
   * indented four spaces under "1. Step" is indented one column, so it is a fence and not code. 0 outside a list.
   */
  offset: number;
}

/** Drops up to `columns` leading spaces, the part of a line's indentation that belongs to its container. */
function dedent(line: string, columns: number): string {
  let cut = 0;
  while (cut < columns && line[cut] === " ") cut += 1;
  return line.slice(cut);
}

/**
 * Matches a CommonMark fence opener: up to three leading spaces (counted from `offset`, the content column
 * of the list item it sits in) plus a run of backticks or tildes and an info string. A backtick fence whose
 * info string contains a backtick is not a fence at all; tilde fences have no such rule.
 */
function matchFenceOpen(line: string, offset = 0): OpenFence | null {
  const open = FENCE_OPEN_RE.exec(dedent(line, offset));
  if (!open) return null;
  const marker = open[1]!;
  const info = open[2]!.trim();
  if (marker[0] === "`" && info.includes("`")) return null;
  return { char: marker[0]!, length: marker.length, lang: info.split(/\s+/)[0] ?? "", offset };
}

/** A closer repeats the opener's character at least as many times, with no info string. */
function isFenceClose(line: string, fence: OpenFence): boolean {
  const close = FENCE_CLOSE_RE.exec(dedent(line, fence.offset));
  return close !== null && close[1]![0] === fence.char && close[1]!.length >= fence.length;
}

/** Pipe rows indented four spaces or a tab are code blocks, not table rows. */
function isTableRow(line: string): boolean {
  return /^ {0,3}\|/.test(line);
}

/** One cell of a delimiter row: dashes, with a colon at either end for alignment. */
const DELIMITER_CELL_RE = /^:?-+:?$/;

function tableCells(line: string): string[] {
  // An escaped pipe belongs to its cell.
  return line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map((cell) => cell.trim());
}

/** A delimiter row has one dashed cell for each cell of the header, or Markdown renders both lines as paragraph text. */
function isDelimiterRow(line: string, header: string): boolean {
  if (!TABLE_SEPARATOR_RE.test(line)) return false;
  const cells = tableCells(line);
  return cells.length === tableCells(header).length && cells.every((cell) => DELIMITER_CELL_RE.test(cell));
}

/** A table starts at a pipe row whose next line is a delimiter row of the same width. */
function isTableStart(lines: Line[], index: number): boolean {
  return index + 1 < lines.length
    && isTableRow(lines[index]!.text)
    && isDelimiterRow(lines[index + 1]!.text, lines[index]!.text);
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
 *
 * `fenceOffset` is the content column of the list item that holds a fence at the start of `text`, as
 * `assemblingParts` passes it for a tail that begins inside a list item.
 */
export function splitStreamingBlocks(text: string, fenceOffset = 0): StreamingBlockPart[] {
  const lines = toLines(text);
  const parts: StreamingBlockPart[] = [];
  let textStart = 0;
  let index = 0;
  while (index < lines.length) {
    const open = matchFenceOpen(lines[index]!.text, fenceOffset);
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
/** A thematic break. A paragraph above turns a `---` (but not `***`) into a setext underline instead. */
const THEMATIC_BREAK_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
/** A setext heading underline: it turns the paragraph above it into a heading, and ends it. */
const SETEXT_UNDERLINE_RE = /^ {0,3}(?:=+|-+)[ \t]*$/;
const QUOTE_START_RE = /^ {0,3}>/;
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
  /** Set when the line starts a list item: the column its content starts at. */
  itemOffset?: number;
}

function indentOf(line: string): number {
  return /^[ \t]*/.exec(line)![0].replace(/\t/g, "    ").length;
}

/** The column a list item's content starts at, which a fence or paragraph inside the item is indented from. */
function listContentOffset(line: string): number {
  const [, indent = "", marker = "", gap = ""] = LIST_MARKER_RE.exec(line) ?? [];
  const gapWidth = indentOf(gap);
  // Five or more spaces after the marker make the content indented code, which starts one column after it.
  return indentOf(indent) + marker.length + (gapWidth >= 5 ? 1 : gapWidth);
}

/**
 * An ATX marker alone at the end of the text may still grow into "#tag", which is not a heading, so it opens one
 * only once its line is terminated or a space follows it. Releasing the paragraph above sooner could be undone.
 */
function startsHeading(line: Line, textLength: number): boolean {
  return HEADING_RE.test(line.text) && !(line.end >= textLength && /^ {0,3}#{1,6}$/.test(line.text));
}

/**
 * Whether a list item starts here. A line that would otherwise continue a paragraph or quote starts one only when
 * a bullet, or an ordered item numbered 1, and not indented as code: "2. foo" under "Intro:" is part of Intro.
 */
function startsListItem(text: string, context: BlockContext): boolean {
  const item = LIST_ITEM_START_RE.exec(text);
  if (!item) return false;
  if (context !== "text" && context !== "quote") return true;
  return indentOf(text) < 4 && (item[1] === undefined || Number.parseInt(item[1], 10) === 1);
}

/** Whether a newline ended the line, so nothing more can be appended to it. */
function isTerminated(line: Line, textLength: number): boolean {
  return line.end < textLength;
}

/**
 * A thematic break only counts once its line is terminated: "***" or "___" may still grow into "***bold***", which
 * is an ordinary line of the paragraph above, and releasing that paragraph sooner could be undone.
 */
function startsThematicBreak(line: Line, textLength: number): boolean {
  return isTerminated(line, textLength) && THEMATIC_BREAK_RE.test(line.text);
}

/** A fence opener only counts once its line is terminated: its info string can still grow a backtick, which un-fences it. */
function settledFenceOpen(line: Line, textLength: number, itemOffset: number): OpenFence | null {
  return isTerminated(line, textLength) ? matchFenceOpen(line.text, itemOffset) : null;
}

/** A table starts at a pipe row whose separator row has arrived whole, so a partial separator is not taken for one. */
function startsTable(lines: Line[], index: number, context: BlockContext, textLength: number): boolean {
  return context !== "table" && isTableStart(lines, index) && isTerminated(lines[index + 1]!, textLength);
}

/**
 * The block a line opens, if it opens one. Lines that only continue the block above return undefined.
 * `itemOffset` is where the content of the list item the line sits in starts, or 0 outside a list.
 */
function blockStartAt(lines: Line[], index: number, context: BlockContext, textLength: number, itemOffset: number): BlockStart | undefined {
  const text = lines[index]!.text;
  const fence = settledFenceOpen(lines[index]!, textLength, itemOffset);
  // A fence inside a list item leaves the item open around it.
  if (fence) return { context: itemOffset > 0 ? "list" : "none", fence };
  if (startsHeading(lines[index]!, textLength) || startsThematicBreak(lines[index]!, textLength)) return { context: "none", ownLine: true };
  if (startsListItem(text, context)) return { context: "list", itemOffset: listContentOffset(text) };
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
  /** The content column of each list item the scan is inside, outermost first. */
  items: number[];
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

/**
 * Whether the line is indented as code: four columns past the content of the list item it sits in, or past the
 * margin outside one. Inside a paragraph, quote, table or list item that indentation is an ordinary continuation.
 */
function isIndentedCode(scan: Scan, text: string): boolean {
  return indentOf(text) >= (scan.items.at(-1) ?? 0) + 4;
}

/** Ends the blocks the line leaves. Returns true when the line only continues an indented code block. */
function leaveBlocks(scan: Scan, line: Line, indented: boolean): boolean {
  if (scan.context === "code") {
    if (indented) return true;
    mark(scan, line.start);
    // Code that sat in a list item leaves the item open around it.
    scan.context = scan.items.length > 0 ? "list" : "none";
  } else if (endsList(scan, line.text)) {
    scan.context = "none";
  }
  return false;
}

/**
 * An underline under a paragraph makes it a heading that ends with the underline. One that has not been
 * terminated by a newline may still grow into text, so it ends nothing yet. Returns true when the line is one.
 */
function underlinesParagraph(scan: Scan, line: Line, textLength: number): boolean {
  if (scan.context !== "text" || !SETEXT_UNDERLINE_RE.test(line.text)) return false;
  if (isTerminated(line, textLength)) {
    mark(scan, line.end + 1);
    scan.context = "none";
  }
  return true;
}

function scanContentLine(scan: Scan, lines: Line[], index: number, textLength: number): void {
  const line = lines[index]!;
  const afterBlank = scan.afterBlank;
  leaveItems(scan, line.text);
  const indented = isIndentedCode(scan, line.text);
  if (leaveBlocks(scan, line, indented)) return;
  scan.afterBlank = false;
  if (underlinesParagraph(scan, line, textLength)) return;
  const start = blockStartAt(lines, index, scan.context, textLength, scan.items.at(-1) ?? 0);
  if (!start) {
    if (scan.context === "none") scan.context = indented ? "code" : "text";
    // Indented code can start in a list item only after a blank line; right under a paragraph it is part of it.
    else if (scan.context === "list" && afterBlank && indented) scan.context = "code";
    return;
  }
  openBlock(scan, line, start, textLength);
}

/** A line indented less than an item's content is not inside that item. */
function leaveItems(scan: Scan, text: string): void {
  const indent = indentOf(text);
  while (scan.items.length > 0 && scan.items.at(-1)! > indent) scan.items.pop();
}

function openBlock(scan: Scan, line: Line, start: BlockStart, textLength: number): void {
  mark(scan, line.start);
  if (start.ownLine && line.end < textLength) mark(scan, line.end + 1);
  scan.context = start.context;
  scan.fence = start.fence ?? null;
  if (start.itemOffset !== undefined) scan.items.push(start.itemOffset);
}

/**
 * Offsets, ascending, where a block of streamed markdown can no longer change shape. They follow the structure
 * Markdown gives the text, so each block the renderer makes is released by itself:
 *
 * - the end of a blank line, which closes a paragraph, quote or table (not a list, nor indented code, which a
 *   blank line cannot end because more of them may follow it);
 * - the start of a line that opens another block, which closes the one above it: a list item, fence, table
 *   (header and separator row both arrived), heading, quote, or thematic break;
 * - the end of a heading line (an underline ends a setext one) and of a fence's closing line, which are blocks
 *   by themselves;
 * - the start of the first line after an indented code block that is not indented (counting from the content
 *   column of the list item that holds it).
 *
 * List items count because answers often write a long list with no blank lines, which would otherwise stay
 * hidden until the turn ends. A line that has not been terminated by a newline never ends a block, so no
 * partial heading, fence line or separator row is mistaken for a finished one.
 */
export function blockBoundaries(text: string): number[] {
  return scanBlocks(text).boundaries;
}

function scanBlocks(text: string): Scan {
  const scan: Scan = { boundaries: [], fence: null, context: "none", afterBlank: false, items: [] };
  const lines = toLines(text);
  for (const [index, line] of lines.entries()) {
    if (scan.fence) scanFenceLine(scan, line, line.end < text.length);
    else if (line.text.trim() === "") scanBlankLine(scan, line, line.end < text.length);
    else scanContentLine(scan, lines, index, text.length);
  }
  return scan;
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

/** A fence or table whose end has not arrived. */
export type AssemblingPart = Extract<StreamingBlockPart, { closed: boolean }>;

/**
 * The fences and tables the uncommitted tail of `text` is still assembling, which show a placeholder in place of
 * the block. A fence inside a list item is counted from the item's content column, as the scan counts it.
 */
export function assemblingParts(text: string): AssemblingPart[] {
  const { boundaries, fence, items } = scanBlocks(text);
  // An open fence is the tail's first line: nothing after it marks a boundary until it closes.
  let tail = text.slice(boundaries.at(-1) ?? 0);
  // A fence opener whose line is not terminated is not a fence yet (see `blockStartAt`), so it has no placeholder either.
  const lastLine = tail.slice(tail.lastIndexOf("\n") + 1);
  if (fence === null && matchFenceOpen(lastLine, items.at(-1) ?? 0)) tail = tail.slice(0, tail.length - lastLine.length);
  return splitStreamingBlocks(tail, fence?.offset).filter((part): part is AssemblingPart => part.kind !== "text" && !part.closed);
}

/**
 * Whether a streaming answer paints anything yet: a committed block, or the placeholder of a
 * fence or table still open. Before that its row is empty, and nothing should say the answer has started.
 * `isStreaming` and `textMayContinue` are the flags `DeltaBlock` renders the same text with.
 */
export function streamingAnswerShows(text: string, isStreaming: boolean, textMayContinue: boolean): boolean {
  const visible = stripPlanFences(text, textMayContinue);
  if (!isStreaming) return visible.trim() !== "";
  return committedStreamingText(visible).committed.trim() !== "" || assemblingParts(visible).length > 0;
}

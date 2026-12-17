/**
 * Fuzzy matching for the composer menus ("/", "@" and "#"). Case and separators ("- _ : . / \", spaces and any other
 * punctuation) never matter, so "potetomode", "Poteto-Mode" and "poteto_mode" are one query. Word boundaries still
 * count: they are the separators and the humps of camelCase, read from the text as typed.
 *
 * A field is matched in tiers, strongest first, and a match is scored by its tier, then by how short the field is:
 * the whole field is the query, the query is whole words of the field, the field starts with it, a word of the field
 * starts with it, it appears inside the field, or its letters fall on word starts and run on from them ("vmw" for
 * verify-mcode-web, "wkflw" for workflows). Scattered letters are not a match.
 *
 * A typo is the last resort: a query of 4 or more letters that is one edit away (two for 7 or more) from a whole
 * field, a word of it, or the start of it ("poteot" for poteto-mode). It ranks below every tier above, except that
 * one edit from a whole field or word ranks above initials.
 */

/** A match: how well it scored (higher is better) and the indices in the original text of the letters that matched. */
export interface FuzzyMatch {
  readonly score: number;
  readonly positions: readonly number[];
}

/** A query with case and separators removed, ready to match many texts. */
export interface FuzzyQuery {
  readonly codes: Uint16Array;
  /** The edits a typo may take: 0 for a short query, which then has no typo matches. */
  readonly edits: number;
  /** One bit per letter code (modulo 32) in the query, so a text that lacks too many of them can skip the typo search. */
  readonly letters: number;
  /** The same for the letters the query has twice or more. */
  readonly repeated: number;
}

/** What {@link fuzzyScore} and its siblings return for a text that does not match. */
export const NO_MATCH = -1;

/**
 * What a secondary field's score loses (half a tier), so the same tier of the primary field ranks first and a
 * secondary field still beats the next tier down.
 */
export const FUZZY_FIELD_PENALTY = 500;


/** The score of a description that contains the query: below every match on a name. */
const DESCRIPTION_SCORE = 500;
const PATH_PENALTY = 1500;
const TIER_STEP = 1000;
// Shorter fields win inside a tier. Capped under half a tier so a length difference never outweighs the penalties.
const LENGTH_CAP = 399;

const TIER_EQUAL = 9;
const TIER_WORD = 8;
const TIER_PREFIX = 7;
const TIER_WORD_PREFIX = 6;
const TIER_SUBSTRING = 5;
// Typo tiers: one edit from a whole field or word sits above initials; every other typo sits below them.
const TIER_TYPO_WORD = 4;
const TIER_INITIALS = 3;
const TIER_TYPO_NEAR = 2;
const TIER_TYPO_FAR = 1;

/**
 * A path score at which the file names and folders of a workspace already answer the query: a substring of a folder
 * name (the lowest of those) or better. Initials and typos score below it.
 */
export const FUZZY_STRONG_PATH_SCORE = TIER_SUBSTRING * TIER_STEP - PATH_PENALTY;

const MIN_TYPO_LENGTH = 4;
const TWO_EDITS_LENGTH = 7;
const OVER = 1 << 20;

// Letters of an initials match may skip at most this many letters before the next one, unless the next one starts a word.
const MAX_SKIP = 2;
const NEG = -(1 << 30);
const MATCH_POINTS = 1;
const START_POINTS = 3;
const ADJACENT_POINTS = 2;
const JUMP_COST = 2;

// Scratch for the text being matched, reused so scoring thousands of paths allocates nothing.
let folded = new Uint16Array(256);
let origin = new Int32Array(256);
let wordStart = new Uint8Array(256);
let dpScore = new Int32Array(1024);
let dpPrev = new Int32Array(1024);
// The rows of the typo search, three at a time, where the row being filled and the two above it start, and what the last search found: the edits to the whole text and to its
// best proper prefix (OVER for none), the length of that prefix, and the span of the best typo match in the last range.
let editRows = new Int32Array(96);
let rowNow = 0;
let rowAbove = 0;
let rowTwoAbove = 0;
let wholeEdits = OVER;
let prefixEdits = OVER;
let prefixLength = 0;
let typoFrom = 0;
let typoTo = 0;
// Where the last tier search found its match, and where the last initials match ended.
let foundAt = 0;
let initialsEnd = 0;
// What analyze noted after the last "/" and the last "." in it: the text index the file name starts at and the letter
// it starts at, and the text index of the last dot and the letter it comes before (-1 for no dot).
let nameStartAt = 0;
let nameFrom = 0;
let dotAt = -1;
let dotTo = 0;

const SEPARATOR = 0;
const LOWER = 1;
const UPPER = 2;
const DIGIT = 3;

// Character classes and folded codes for ASCII, so the per-character work of scoring every path is a table read.
const ASCII_CLASS = new Uint8Array(128);
const ASCII_FOLD = new Uint8Array(128);
for (let code = 0; code < 128; code += 1) {
  if (code >= 97 && code <= 122) ASCII_CLASS[code] = LOWER;
  else if (code >= 65 && code <= 90) ASCII_CLASS[code] = UPPER;
  else if (code >= 48 && code <= 57) ASCII_CLASS[code] = DIGIT;
  ASCII_FOLD[code] = ASCII_CLASS[code] === UPPER ? code + 32 : code;
}

function wideClass(code: number): number {
  if (code === 0xa0 || code === 0x3000 || (code >= 0x2000 && code <= 0x206f)) return SEPARATOR;
  const letter = String.fromCharCode(code);
  if (letter !== letter.toLowerCase()) return UPPER;
  return letter !== letter.toUpperCase() ? LOWER : DIGIT;
}

function classOf(code: number): number {
  return code < 128 ? ASCII_CLASS[code] : wideClass(code);
}

function fold(code: number): number {
  return code < 128 ? ASCII_FOLD[code] : String.fromCharCode(code).toLowerCase().charCodeAt(0);
}

/** Removes case and separators from `query`; null when nothing is left, which a menu treats as no filter. */
export function compileQuery(query: string): FuzzyQuery | null {
  const codes = new Uint16Array(query.length);
  let length = 0;
  let letters = 0;
  let repeated = 0;
  for (let index = 0; index < query.length; index += 1) {
    const code = query.charCodeAt(index);
    if (classOf(code) === SEPARATOR) continue;
    codes[length++] = fold(code);
    const bit = 1 << (codes[length - 1] & 31);
    repeated |= letters & bit;
    letters |= bit;
  }
  if (length === 0) return null;
  const edits = length < MIN_TYPO_LENGTH ? 0 : length < TWO_EDITS_LENGTH ? 1 : 2;
  return { codes: codes.subarray(0, length), edits, letters, repeated };
}

function reserve(length: number): void {
  if (length <= folded.length) return;
  let size = folded.length;
  while (size < length) size *= 2;
  folded = new Uint16Array(size);
  origin = new Int32Array(size);
  wordStart = new Uint8Array(size);
}

/** Whether an uppercase letter after one of class `previous` begins a camelCase word: "useFile" at F, "HTMLParser" at P. */
function isHump(kind: number, previous: number, text: string, index: number): boolean {
  if (kind !== UPPER) return false;
  if (previous === LOWER || previous === DIGIT) return true;
  return previous === UPPER && index + 1 < text.length && classOf(text.charCodeAt(index + 1)) === LOWER;
}

/**
 * Fills the scratch with `text` minus its separators: folded letters and word starts, and their original indices
 * when `withOrigin` (the hot scoring path does not need them), reading from index `start` on. Also notes where the
 * file name and its extension start, which scoring a path needs.
 */
function analyze(text: string, withOrigin: boolean, start = 0): number {
  const length = text.length;
  reserve(length);
  const letters = folded;
  const starts = wordStart;
  const origins = origin;
  let count = 0;
  let atStart = true;
  let previous = SEPARATOR;
  nameStartAt = start;
  nameFrom = 0;
  dotAt = -1;
  dotTo = 0;
  for (let index = start; index < length; index += 1) {
    const code = text.charCodeAt(index);
    const kind = classOf(code);
    if (kind === SEPARATOR) {
      if (code === 47) {
        nameStartAt = index + 1;
        nameFrom = count;
        dotAt = -1;
      } else if (code === 46) {
        dotAt = index;
        dotTo = count;
      }
      atStart = true;
      previous = SEPARATOR;
      continue;
    }
    letters[count] = fold(code);
    starts[count] = atStart || isHump(kind, previous, text, index) ? 1 : 0;
    if (withOrigin) origins[count] = index;
    count += 1;
    atStart = false;
    previous = kind;
  }
  return count;
}

/** The tier of an occurrence of the query at scratch letters [at, end) inside a field spanning [from, to). */
function occurrenceTier(at: number, end: number, from: number, to: number): number {
  if (at === from && end === to) return TIER_EQUAL;
  const startsWord = wordStart[at] === 1;
  if (startsWord && (end === to || wordStart[end] === 1)) return TIER_WORD;
  if (at === from) return TIER_PREFIX;
  return startsWord ? TIER_WORD_PREFIX : TIER_SUBSTRING;
}

function occursAt(codes: Uint16Array, at: number): boolean {
  for (let offset = 0; offset < codes.length; offset += 1) {
    if (folded[at + offset] !== codes[offset]) return false;
  }
  return true;
}

/** The strongest tier in which the query appears inside scratch letters [from, to), or 0; sets foundAt. */
function substringTier(codes: Uint16Array, from: number, to: number): number {
  const first = codes[0];
  let best = 0;
  for (let at = from; at + codes.length <= to && best < TIER_EQUAL; at += 1) {
    if (folded[at] !== first || !occursAt(codes, at)) continue;
    const tier = occurrenceTier(at, at + codes.length, from, to);
    if (tier > best) {
      best = tier;
      foundAt = at;
    }
  }
  return best;
}

/** Whether the query's letters follow each other in scratch letters [from, to), wherever they are. */
function lettersInOrder(codes: Uint16Array, from: number, to: number): boolean {
  let cursor = from;
  for (let index = 0; index < codes.length; index += 1) {
    while (cursor < to && folded[cursor] !== codes[index]) cursor += 1;
    if (cursor === to) return false;
    cursor += 1;
  }
  return true;
}

// The best way to reach a letter from the row above, found by bestStep.
let stepFrom = -1;

/**
 * The best score for a query letter at `column` given row `above`'s scores: run on from the letter just before,
 * skip up to {@link MAX_SKIP} letters, or, on a word start, jump from the best letter before it. NEG when none can.
 */
function bestStep(above: number, column: number, startPoints: number, jump: number, jumpFrom: number): number {
  let best = NEG;
  stepFrom = -1;
  for (let skipped = 0; skipped <= MAX_SKIP && column - 1 - skipped >= 0; skipped += 1) {
    const previous = dpScore[above + column - 1 - skipped];
    if (previous === NEG) continue;
    const value = previous + MATCH_POINTS + startPoints + (skipped === 0 ? ADJACENT_POINTS : -skipped);
    if (value > best) {
      best = value;
      stepFrom = column - 1 - skipped;
    }
  }
  if (startPoints > 0 && jumpFrom >= 0 && jump + MATCH_POINTS + startPoints - JUMP_COST > best) {
    best = jump + MATCH_POINTS + startPoints - JUMP_COST;
    stepFrom = jumpFrom;
  }
  return best;
}

/** Fills the first row: the first letter on any word start. False when it has none. */
function fillFirstRow(codes: Uint16Array, from: number, width: number): boolean {
  let reachable = false;
  for (let column = 0; column < width; column += 1) {
    const start = folded[from + column] === codes[0] && wordStart[from + column] === 1;
    dpScore[column] = start ? MATCH_POINTS + START_POINTS : NEG;
    dpPrev[column] = -1;
    reachable ||= start;
  }
  return reachable;
}

/** Fills row `row` from the one above it. False when no letter of the query can come here. */
function fillRow(codes: Uint16Array, row: number, from: number, width: number): boolean {
  const base = row * width;
  const above = base - width;
  let bestAbove = NEG;
  let bestAboveAt = -1;
  let reachable = false;
  for (let column = 0; column < width; column += 1) {
    let best = NEG;
    let via = -1;
    if (column >= row && folded[from + column] === codes[row]) {
      const startPoints = wordStart[from + column] === 1 ? START_POINTS : 0;
      best = bestStep(above, column, startPoints, bestAbove, bestAboveAt);
      via = stepFrom;
    }
    dpScore[base + column] = best;
    dpPrev[base + column] = via;
    reachable ||= best !== NEG;
    if (dpScore[above + column] > bestAbove) {
      bestAbove = dpScore[above + column];
      bestAboveAt = column;
    }
  }
  return reachable;
}

function reserveTable(size: number): void {
  if (size <= dpScore.length) return;
  dpScore = new Int32Array(Math.max(size, dpScore.length * 2));
  dpPrev = new Int32Array(dpScore.length);
}

/** The column with the best score in the last row, which starts at `last`, or -1 when no letter reached it. */
function bestLastColumn(last: number, width: number): number {
  let best = -1;
  for (let column = 0; column < width; column += 1) {
    if (dpScore[last + column] !== NEG && (best < 0 || dpScore[last + column] > dpScore[last + best])) best = column;
  }
  return best;
}

/**
 * Whether the query's letters, the first on a word start, follow each other in scratch letters [from, to) with at most
 * {@link MAX_SKIP} letters skipped between two, or any number before a letter that starts a word. Picks the letters
 * that run on and start words most, leaves them in the table and sets initialsEnd.
 */
function initialsMatch(codes: Uint16Array, from: number, to: number): boolean {
  const length = codes.length;
  const width = to - from;
  if (length < 2 || length > width || !lettersInOrder(codes, from, to)) return false;
  reserveTable(length * width);
  // Most texts fail on the first letter or the first step from it, so give up as soon as a row has no way in.
  if (!fillFirstRow(codes, from, width)) return false;
  for (let row = 1; row < length; row += 1) {
    if (!fillRow(codes, row, from, width)) return false;
  }
  initialsEnd = bestLastColumn((length - 1) * width, width);
  return initialsEnd >= 0;
}

function tierScore(tier: number, fieldLength: number): number {
  return tier * TIER_STEP + LENGTH_CAP - Math.min(fieldLength, LENGTH_CAP);
}

/** The edits for query letter `row` against text letter `column` of the typo table, from the rows it reads. */
function editCell(codes: Uint16Array, from: number, row: number, column: number): number {
  if (column === 0) return row;
  const code = codes[row - 1];
  const letter = folded[from + column - 1];
  const above = rowAbove;
  let value = Math.min(
    editRows[above + column - 1] + (letter === code ? 0 : 1),
    editRows[above + column] + 1,
    editRows[rowNow + column - 1] + 1,
  );
  if (row > 1 && column > 1 && letter === codes[row - 2] && folded[from + column - 2] === code) {
    value = Math.min(value, editRows[rowTwoAbove + column - 2] + 1);
  }
  return value;
}

/** Fills the band of typo table row `row` and returns its smallest entry. */
function fillEditRow(codes: Uint16Array, from: number, row: number, last: number, limit: number, stride: number): number {
  rowNow = (row % 3) * stride;
  rowAbove = ((row - 1) % 3) * stride;
  rowTwoAbove = ((row - 2) % 3) * stride;
  const low = Math.max(0, row - limit);
  const high = Math.min(last, row + limit);
  // Cells just outside the band are read by the next row, so they must say "too far".
  if (low > 0) editRows[rowNow + low - 1] = OVER;
  editRows[rowNow + high + 1] = OVER;
  let rowBest = OVER;
  for (let column = low; column <= high; column += 1) {
    const value = editCell(codes, from, row, column);
    editRows[rowNow + column] = value;
    if (value < rowBest) rowBest = value;
  }
  return rowBest;
}

/** Reads the last row of the typo table, which starts at `final`: the edits to the whole text and to its best prefix. */
function readEdits(rows: number, last: number, limit: number, length: number, final: number): void {
  for (let column = Math.max(1, rows - limit); column <= Math.min(last, rows + limit); column += 1) {
    const edits = editRows[final + column];
    if (edits > limit) continue;
    if (column === length) wholeEdits = edits;
    else if (edits < prefixEdits) {
      prefixEdits = edits;
      prefixLength = column;
    }
  }
}

/**
 * Measures the edits (optimal string alignment: swapping two neighbours is one) from the query to scratch letters
 * [from, from + length) whole and to its proper prefixes, and sets wholeEdits, prefixEdits and prefixLength. Only
 * edits up to `limit` count; the others stay OVER. The table is cut to a band of `limit` around its diagonal and a
 * row with nothing inside the limit ends the search, so a text that is not near the query costs a few cells.
 */
function measureEdits(codes: Uint16Array, from: number, length: number, limit: number): void {
  wholeEdits = OVER;
  prefixEdits = OVER;
  prefixLength = 0;
  const rows = codes.length;
  const last = Math.min(length, rows + limit);
  if (last < rows - limit) return;
  const stride = last + 2;
  if (editRows.length < stride * 3) editRows = new Int32Array(stride * 6);
  for (let column = 0; column <= last + 1; column += 1) editRows[column] = column <= limit ? column : OVER;
  for (let row = 1; row <= rows; row += 1) {
    if (fillEditRow(codes, from, row, last, limit, stride) > limit) return;
  }
  readEdits(rows, last, limit, length, (rows % 3) * stride);
}

/** `best` or `tier`, whichever is stronger; a stronger `tier` also records scratch letters [start, end) as its span. */
function strongerTypo(best: number, tier: number, start: number, end: number): number {
  if (tier <= best) return best;
  typoFrom = start;
  typoTo = end;
  return tier;
}

/** The best typo of the query among the words of scratch letters [from, to), beyond a field that is a single word. */
function typoWordTier(query: FuzzyQuery, from: number, to: number, found: number): number {
  const length = query.codes.length;
  let best = found;
  let end = from;
  while (end < to && best < TIER_TYPO_WORD) {
    const start = end;
    end += 1;
    while (end < to && wordStart[end] === 0) end += 1;
    const size = end - start;
    if (size === to - from || Math.abs(size - length) > query.edits) continue;
    measureEdits(query.codes, start, size, query.edits);
    if (wholeEdits <= query.edits) best = strongerTypo(best, wholeEdits === 1 ? TIER_TYPO_WORD : TIER_TYPO_NEAR, start, end);
  }
  return best;
}

/**
 * The tier of the best typo of the query in scratch letters [from, to) (the field's whole text, its start, each word
 * of it), or 0 for none; sets typoFrom and typoTo to the letters it spans. Stops at the strongest tier.
 */
function typoTier(query: FuzzyQuery, from: number, to: number): number {
  const limit = query.edits;
  if (limit === 0 || to - from < query.codes.length - limit) return 0;
  measureEdits(query.codes, from, to - from, limit);
  let best = 0;
  if (wholeEdits <= limit) best = strongerTypo(best, wholeEdits === 1 ? TIER_TYPO_WORD : TIER_TYPO_NEAR, from, to);
  if (prefixEdits <= limit) {
    best = strongerTypo(best, prefixEdits === 1 ? TIER_TYPO_NEAR : TIER_TYPO_FAR, from, from + prefixLength);
  }
  return typoWordTier(query, from, to, best);
}

/**
 * Scores scratch letters [from, to) of a field `fieldLength` characters long; NO_MATCH when it cannot beat `floor`.
 * `typos` lets a near miss match when nothing stronger does.
 */
function scoreRange(
  query: FuzzyQuery,
  from: number,
  to: number,
  fieldLength: number,
  penalty: number,
  floor: number,
  typos: boolean,
): number {
  const codes = query.codes;
  const roomy = to - from >= codes.length;
  if (roomy) {
    const tier = substringTier(codes, from, to);
    if (tier > 0) return tierScore(tier, fieldLength) - penalty;
  }
  let typo = 0;
  if (typos && tierScore(TIER_TYPO_WORD, 0) - penalty > floor) {
    typo = typoTier(query, from, to);
    if (typo === TIER_TYPO_WORD) return tierScore(typo, fieldLength) - penalty;
  }
  // Initials are the weakest tier but the typos below them: skip the search when it would not beat what is already found.
  if (roomy && tierScore(TIER_INITIALS, 0) - penalty > floor && initialsMatch(codes, from, to)) {
    return tierScore(TIER_INITIALS, fieldLength) - penalty;
  }
  return typo > 0 ? tierScore(typo, fieldLength) - penalty : NO_MATCH;
}

/**
 * The score of `text` for `query` (higher is better), minus `penalty`, or {@link NO_MATCH}. Allocates nothing, for
 * menus that score every row.
 */
export function fuzzyScore(query: FuzzyQuery, text: string, penalty = 0): number {
  const count = analyze(text, false);
  return scoreRange(query, 0, count, text.length, penalty, NO_MATCH, true);
}

/**
 * The score of a description that contains the query anywhere, or {@link NO_MATCH}. It is below every name match, so
 * a description only finds a row that no name does.
 */
export function fuzzyDescriptionScore(query: FuzzyQuery, description: string): number {
  const count = analyze(description, false);
  return count >= query.codes.length && substringTier(query.codes, 0, count) > 0 ? DESCRIPTION_SCORE : NO_MATCH;
}

/**
 * The score of a workspace path: the best of its file name without extension, its file name, and the whole path, in
 * that order of rank, so "usefileautocomplete" ranks useFileAutocomplete.ts before its test and before a path that
 * only has the letters in its folders. It never matches a typo: reading every path for one costs several times a plain
 * match, so a menu asks {@link typoPathCandidates} and {@link fuzzyTypoScorePath} once nothing else answered.
 * Allocates nothing.
 */
export function fuzzyScorePath(query: FuzzyQuery, path: string): number {
  const codes = query.codes;
  // Every field is part of the path, so a path without the letters in order has no match at all. Most paths fail here,
  // and this look is cheaper than reading the path's words.
  let cursor = 0;
  for (let index = 0; index < codes.length; index += 1) {
    while (cursor < path.length && fold(path.charCodeAt(cursor)) !== codes[index]) cursor += 1;
    if (cursor === path.length) return NO_MATCH;
    cursor += 1;
  }
  const count = analyze(path, false);
  const from = nameFrom;
  // A dot at the start of the name is part of it (".gitignore"), not an extension.
  const stemEnd = dotAt > nameStartAt ? dotAt : path.length;
  const stemTo = dotAt > nameStartAt ? dotTo : count;
  let best = scoreRange(query, from, stemTo, stemEnd - nameStartAt, 0, NO_MATCH, false);
  if (stemTo < count) best = Math.max(best, scoreRange(query, from, count, path.length - nameStartAt, 0, best, false));
  if (from > 0) best = Math.max(best, scoreRange(query, 0, count, path.length, PATH_PENALTY, best, false));
  return best;
}

// The letters of each file name of the last list of paths a menu asked about, so a keystroke does not read them again.
let maskedPaths: readonly string[] | null = null;
let nameLetters = new Uint32Array(0);
let nameRepeated = new Uint32Array(0);

function popCount(bits: number): number {
  let count = 0;
  for (let rest = bits; rest !== 0; rest &= rest - 1) count += 1;
  return count;
}

/**
 * The indices of the paths whose file name has the query's letters, bar the edits a typo may take: the only paths
 * that can hold a typo of it. Reads each name once per list of paths, then a query costs one table pass.
 */
export function typoPathCandidates(query: FuzzyQuery, paths: readonly string[]): number[] {
  if (maskedPaths !== paths || nameLetters.length !== paths.length) {
    nameLetters = new Uint32Array(paths.length);
    nameRepeated = new Uint32Array(paths.length);
    for (let at = 0; at < paths.length; at += 1) {
      const path = paths[at];
      let present = 0;
      let repeated = 0;
      for (let index = path.lastIndexOf("/") + 1; index < path.length; index += 1) {
        const bit = 1 << (fold(path.charCodeAt(index)) & 31);
        repeated |= present & bit;
        present |= bit;
      }
      nameLetters[at] = present;
      nameRepeated[at] = repeated;
    }
    maskedPaths = paths;
  }
  const candidates: number[] = [];
  if (query.edits === 0) return candidates;
  for (let at = 0; at < nameLetters.length; at += 1) {
    // A letter the query has and the name lacks, or has once where the query has it twice, takes an edit.
    const missing = popCount(query.letters & ~nameLetters[at]) + popCount(query.repeated & ~nameRepeated[at]);
    if (missing <= query.edits) candidates.push(at);
  }
  return candidates;
}

/** The score of a path's file name without extension as a typo of the query, or {@link NO_MATCH}; plain matches score no typo. */
export function fuzzyTypoScorePath(query: FuzzyQuery, path: string): number {
  // Only the file name is read: the letters of the folders are no part of a typo.
  const count = analyze(path, false, path.lastIndexOf("/") + 1);
  const stemEnd = dotAt > nameStartAt ? dotAt : path.length;
  const stemTo = dotAt > nameStartAt ? dotTo : count;
  const tier = typoTier(query, nameFrom, stemTo);
  return tier > 0 ? tierScore(tier, stemEnd - nameStartAt) : NO_MATCH;
}

/** The scratch letters [from, to) that line up with the query's letters, in order (the longest common subsequence). */
function alignedLetters(codes: Uint16Array, from: number, to: number): number[] {
  const width = to - from + 1;
  const common = new Int32Array((codes.length + 1) * width);
  for (let row = 1; row <= codes.length; row += 1) {
    for (let column = 1; column < width; column += 1) {
      common[row * width + column] =
        codes[row - 1] === folded[from + column - 1]
          ? common[(row - 1) * width + column - 1] + 1
          : Math.max(common[(row - 1) * width + column], common[row * width + column - 1]);
    }
  }
  const letters: number[] = [];
  let row = codes.length;
  let column = width - 1;
  while (row > 0 && column > 0) {
    if (codes[row - 1] === folded[from + column - 1]) {
      letters.push(from + column - 1);
      row -= 1;
      column -= 1;
    } else if (common[(row - 1) * width + column] >= common[row * width + column - 1]) row -= 1;
    else column -= 1;
  }
  return letters.reverse();
}

/**
 * The match of `query` in `text`, with the original indices of the letters it matched, or null. For a typo these are
 * the letters of the span it matched that the query has too.
 */
export function fuzzyMatch(query: FuzzyQuery, text: string): FuzzyMatch | null {
  const codes = query.codes;
  const count = analyze(text, true);
  const score = scoreRange(query, 0, count, text.length, 0, NO_MATCH, true);
  if (score === NO_MATCH) return null;
  const tier = Math.floor(score / TIER_STEP);
  const positions: number[] = [];
  if (tier >= TIER_SUBSTRING) {
    // Rerun the tier search: scoreRange has not kept where it found the query when an initials search came after.
    substringTier(codes, 0, count);
    for (let offset = 0; offset < codes.length; offset += 1) positions.push(origin[foundAt + offset]);
  } else if (tier === TIER_INITIALS) {
    initialsMatch(codes, 0, count);
    let column = initialsEnd;
    const width = count;
    for (let row = codes.length - 1; row >= 0; row -= 1) {
      positions[row] = origin[column];
      column = dpPrev[row * width + column];
    }
  } else {
    typoTier(query, 0, count);
    for (const letter of alignedLetters(codes, typoFrom, typoTo)) positions.push(origin[letter]);
  }
  return { score, positions };
}

/** A row and its score, in the order the menu received it. */
export interface Scored<T> {
  readonly item: T;
  readonly score: number;
}

/**
 * Flattens groups of scored rows for a typed query: rows inside a group by score, groups by their best row, so a
 * menu's dividers and headings never repeat. Equal scores keep the order the rows and groups arrived in.
 */
export function rankGroups<T>(groups: readonly (readonly Scored<T>[])[]): T[] {
  return groups
    .filter((group) => group.length > 0)
    .map((group) => [...group].sort((left, right) => right.score - left.score))
    .sort((left, right) => right[0].score - left[0].score)
    .flatMap((group) => group.map((row) => row.item));
}

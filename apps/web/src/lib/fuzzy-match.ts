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
  /** One bit per letter code (modulo 32) in the query, and in {@link repeated} per letter it has twice or more. */
  readonly letters: number;
  readonly repeated: number;
}

/** What {@link fuzzyScore} and its siblings return for a text that does not match. */
export const NO_MATCH = -1;

/** What a secondary field's score loses (half a tier): below the primary's tier, above the tier under it. */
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

/** A path score at which a workspace's names and folders already answer the query: a folder-name substring or more. */
export const FUZZY_STRONG_PATH_SCORE = TIER_SUBSTRING * TIER_STEP - PATH_PENALTY;

const MIN_TYPO_LENGTH = 4;
const TWO_EDITS_LENGTH = 7;
const OVER = 1 << 20;
// An initials match may skip at most this many letters before the next one, unless that one starts a word.
const MAX_SKIP = 2;
const NEG = -(1 << 30);
const MATCH_POINTS = 1;
const START_POINTS = 3;
const ADJACENT_POINTS = 2;
const JUMP_COST = 2;

// Scratch buffers, grown on demand and reused so that scoring thousands of paths allocates nothing.
let folded = new Uint16Array(256); // the letter codes of the text being matched, folded, separators removed
let origin = new Int32Array(256); // the index in the text of each of those letters
let wordStart = new Uint8Array(256); // 1 for the letters that start a word
let dpScore = new Int32Array(1024); // the initials table: the best score of each query letter at each text letter
let dpPrev = new Int32Array(1024); // and the text letter that score came from
let editRows = new Int32Array(96); // three rows of the typo table, which is all its recurrence reads

const SEPARATOR = 0;
const LOWER = 1;
const UPPER = 2;
const DIGIT = 3;

// Character classes and folded codes for ASCII, so the per-character work of scoring every path is a table read.
const ASCII_CLASS = new Uint8Array(128);
const ASCII_FOLD = new Uint8Array(128);
for (let code = 0; code < 128; code += 1) {
  let kind = SEPARATOR;
  if (code >= 97 && code <= 122) kind = LOWER;
  else if (code >= 65 && code <= 90) kind = UPPER;
  else if (code >= 48 && code <= 57) kind = DIGIT;
  ASCII_CLASS[code] = kind;
  ASCII_FOLD[code] = kind === UPPER ? code + 32 : code;
}

const UPPERCASE_LETTER = /\p{Lu}/u;
const LETTER = /\p{L}/u;
const NUMBER = /\p{N}/u;

// Beyond ASCII a character is a letter (by its case), a digit, or a separator: spaces, punctuation, symbols, marks.
function classOf(code: number): number {
  if (code < 128) return ASCII_CLASS[code];
  const char = String.fromCharCode(code);
  if (UPPERCASE_LETTER.test(char)) return UPPER;
  if (LETTER.test(char)) return LOWER;
  return NUMBER.test(char) ? DIGIT : SEPARATOR;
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
    const letter = fold(code);
    codes[length++] = letter;
    const bit = 1 << (letter & 31);
    repeated |= letters & bit;
    letters |= bit;
  }
  if (length === 0) return null;
  const edits = length < MIN_TYPO_LENGTH ? 0 : length < TWO_EDITS_LENGTH ? 1 : 2;
  return { codes: codes.subarray(0, length), edits, letters, repeated };
}

/** The index in `path` where its file name starts. */
export function fileNameStart(path: string): number {
  return path.lastIndexOf("/") + 1;
}

/** The index of the dot that starts the extension of the file name at `nameStart`, or the path's length. */
export function fileStemEnd(path: string, nameStart: number): number {
  const dot = path.lastIndexOf(".");
  return dot > nameStart ? dot : path.length;
}

/** Whether an uppercase letter after one of class `previous` starts a camelCase word: "useFile" at F, "HTMLParser" at P. */
function isHump(kind: number, previous: number, text: string, index: number): boolean {
  if (kind !== UPPER) return false;
  if (previous === LOWER || previous === DIGIT) return true;
  return previous === UPPER && index + 1 < text.length && classOf(text.charCodeAt(index + 1)) === LOWER;
}

/**
 * Appends the letters of `text` in [from, to) to the scratch, after the `count` it already holds from the same text:
 * folded, with word starts and original indices, separators left out. Returns the new count. A path is read in pieces
 * (folders, name, extension), which tells the caller where in the scratch each piece starts.
 */
function appendLetters(text: string, from: number, to: number, count: number): number {
  if (text.length > folded.length) {
    let size = folded.length;
    while (size < text.length) size *= 2;
    folded = new Uint16Array(size);
    origin = new Int32Array(size);
    wordStart = new Uint8Array(size);
  }
  const letters = folded;
  const starts = wordStart;
  const origins = origin;
  let previous = SEPARATOR;
  for (let index = from; index < to; index += 1) {
    const code = text.charCodeAt(index);
    const kind = classOf(code);
    if (kind !== SEPARATOR) {
      letters[count] = fold(code);
      starts[count] = previous === SEPARATOR || isHump(kind, previous, text, index) ? 1 : 0;
      origins[count] = index;
      count += 1;
    }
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

/** Where the query's strongest occurrence starts in scratch letters [from, to) (the first of equals), or -1. */
function findOccurrence(codes: Uint16Array, from: number, to: number): number {
  let bestAt = -1;
  let bestTier = 0;
  for (let at = from; at + codes.length <= to && bestTier < TIER_EQUAL; at += 1) {
    let offset = 0;
    while (offset < codes.length && folded[at + offset] === codes[offset]) offset += 1;
    if (offset < codes.length) continue;
    const tier = occurrenceTier(at, at + codes.length, from, to);
    if (tier > bestTier) {
      bestTier = tier;
      bestAt = at;
    }
  }
  return bestAt;
}

/**
 * The best score for a query letter at `column` of the row at `base`, given the row at `above`: run on from the letter
 * just before, skip up to {@link MAX_SKIP} letters, or, on a word start, jump from the best letter anywhere before it
 * (`jumpFrom`, scoring `jump`). Records the letter it came from in dpPrev. NEG when none can.
 */
function bestStep(base: number, above: number, column: number, startPoints: number, jump: number, jumpFrom: number): number {
  let best = NEG;
  let via = -1;
  for (let skipped = 0; skipped <= MAX_SKIP && column - 1 - skipped >= 0; skipped += 1) {
    const previous = dpScore[above + column - 1 - skipped];
    if (previous === NEG) continue;
    const value = previous + MATCH_POINTS + startPoints + (skipped === 0 ? ADJACENT_POINTS : -skipped);
    if (value > best) {
      best = value;
      via = column - 1 - skipped;
    }
  }
  if (startPoints > 0 && jumpFrom >= 0 && jump + MATCH_POINTS + startPoints - JUMP_COST > best) {
    best = jump + MATCH_POINTS + startPoints - JUMP_COST;
    via = jumpFrom;
  }
  dpPrev[base + column] = via;
  return best;
}

/** Fills the first row of the initials table: the first letter on any word start. False when it has none. */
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

/** Fills row `row` of the initials table from the one above it. False when no letter of the query can come here. */
function fillRow(codes: Uint16Array, row: number, from: number, width: number): boolean {
  const base = row * width;
  const above = base - width;
  let bestAbove = NEG;
  let bestAboveAt = -1;
  let reachable = false;
  for (let column = 0; column < width; column += 1) {
    let best = NEG;
    dpPrev[base + column] = -1;
    if (column >= row && folded[from + column] === codes[row]) {
      const startPoints = wordStart[from + column] === 1 ? START_POINTS : 0;
      best = bestStep(base, above, column, startPoints, bestAbove, bestAboveAt);
    }
    dpScore[base + column] = best;
    reachable ||= best !== NEG;
    if (dpScore[above + column] > bestAbove) {
      bestAbove = dpScore[above + column];
      bestAboveAt = column;
    }
  }
  return reachable;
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
 * Matches the query's letters, the first on a word start, against scratch letters [from, to), picking the letters that
 * run on and start words most. Returns the column of the last one, or -1 for no match. The table stays in the scratch,
 * so a caller can follow dpPrev back from that column to the other letters.
 */
function initialsMatch(codes: Uint16Array, from: number, to: number): number {
  const length = codes.length;
  const width = to - from;
  if (length < 2 || length > width) return -1;
  if (length * width > dpScore.length) {
    dpScore = new Int32Array(Math.max(length * width, dpScore.length * 2));
    dpPrev = new Int32Array(dpScore.length);
  }
  // Most texts fail on the first letter or the first step from it, so give up as soon as a row has no way in.
  if (!fillFirstRow(codes, from, width)) return -1;
  for (let row = 1; row < length; row += 1) {
    if (!fillRow(codes, row, from, width)) return -1;
  }
  return bestLastColumn((length - 1) * width, width);
}

function tierScore(tier: number, fieldLength: number): number {
  return tier * TIER_STEP + LENGTH_CAP - Math.min(fieldLength, LENGTH_CAP);
}

/** A typo match: its tier (0 for none) and the scratch letters [from, to) it spans. */
interface Typo {
  readonly tier: number;
  readonly from: number;
  readonly to: number;
}

const NO_TYPO: Typo = { tier: 0, from: 0, to: 0 };

/** The edits for query letter `row` against text letter `column` (not 0) of the typo table, from the rows it reads. */
function editCell(codes: Uint16Array, from: number, row: number, column: number, now: number, above: number, twoAbove: number): number {
  const code = codes[row - 1];
  const letter = folded[from + column - 1];
  const value = Math.min(
    editRows[above + column - 1] + (letter === code ? 0 : 1),
    editRows[above + column] + 1,
    editRows[now + column - 1] + 1,
  );
  if (row > 1 && column > 1 && letter === codes[row - 2] && folded[from + column - 2] === code) {
    return Math.min(value, editRows[twoAbove + column - 2] + 1);
  }
  return value;
}

/**
 * Fills the band of typo table row `row` and returns its smallest entry. The table keeps three rows, which rotate:
 * the one being filled and the two above it, the last only for swapped neighbours.
 */
function fillEditRow(codes: Uint16Array, from: number, row: number, last: number, limit: number, stride: number): number {
  const now = (row % 3) * stride;
  const above = ((row - 1) % 3) * stride;
  const twoAbove = ((row + 1) % 3) * stride; // row - 2, which row 1 never reads
  const low = Math.max(0, row - limit);
  const high = Math.min(last, row + limit);
  // Cells just outside the band are read by the next row, so they must say "too far".
  if (low > 0) editRows[now + low - 1] = OVER;
  editRows[now + high + 1] = OVER;
  let rowBest = OVER;
  for (let column = low; column <= high; column += 1) {
    const value = column === 0 ? row : editCell(codes, from, row, column, now, above, twoAbove);
    editRows[now + column] = value;
    rowBest = Math.min(rowBest, value);
  }
  return rowBest;
}

/** Reads the last row of the typo table: the edits to all the text, or with `withPrefix` to its best proper prefix. */
function readTypo(query: FuzzyQuery, from: number, length: number, withPrefix: boolean, last: number): Typo {
  const rows = query.codes.length;
  const limit = query.edits;
  const final = (rows % 3) * (last + 2);
  let prefixEdits = OVER;
  let prefixLength = 0;
  for (let column = Math.max(1, rows - limit); column <= Math.min(last, rows + limit); column += 1) {
    const edits = editRows[final + column];
    if (edits > limit) continue;
    if (column === length) return { tier: edits === 1 ? TIER_TYPO_WORD : TIER_TYPO_NEAR, from, to: from + length };
    if (edits < prefixEdits) {
      prefixEdits = edits;
      prefixLength = column;
    }
  }
  if (!withPrefix || prefixEdits > limit) return NO_TYPO;
  return { tier: prefixEdits === 1 ? TIER_TYPO_NEAR : TIER_TYPO_FAR, from, to: from + prefixLength };
}

/**
 * The typo of the query in scratch letters [from, from + length): all of them, or with `withPrefix` their best start,
 * if all of them has no typo. Measures the edits (optimal string alignment: swapping two neighbours is one), only
 * those up to the query's limit. The table is cut to a band of that limit around its diagonal and a row with nothing
 * inside the limit ends the search, so a text that is not near the query costs a few cells.
 */
function measureTypo(query: FuzzyQuery, from: number, length: number, withPrefix: boolean): Typo {
  const rows = query.codes.length;
  const limit = query.edits;
  const last = Math.min(length, rows + limit);
  if (last < rows - limit) return NO_TYPO;
  const stride = last + 2;
  if (editRows.length < stride * 3) editRows = new Int32Array(stride * 6);
  for (let column = 0; column <= last + 1; column += 1) editRows[column] = column <= limit ? column : OVER;
  for (let row = 1; row <= rows; row += 1) {
    if (fillEditRow(query.codes, from, row, last, limit, stride) > limit) return NO_TYPO;
  }
  return readTypo(query, from, length, withPrefix, last);
}

/** The strongest typo of the query in a word of scratch letters [from, to), if it beats `found`. */
function bestWordTypo(query: FuzzyQuery, from: number, to: number, found: Typo): Typo {
  let best = found;
  let end = from;
  while (end < to && best.tier < TIER_TYPO_WORD) {
    const start = end;
    end += 1;
    while (end < to && wordStart[end] === 0) end += 1;
    if (end - start === to - from || Math.abs(end - start - query.codes.length) > query.edits) continue;
    const word = measureTypo(query, start, end - start, false);
    if (word.tier > best.tier) best = word;
  }
  return best;
}

/**
 * The best typo of the query in scratch letters [from, to): all of the text, its start, then each word of it. The
 * words stop at the strongest tier.
 */
function typoTier(query: FuzzyQuery, from: number, to: number): Typo {
  if (query.edits === 0 || to - from < query.codes.length - query.edits) return NO_TYPO;
  return bestWordTypo(query, from, to, measureTypo(query, from, to - from, true));
}

/**
 * Scores scratch letters [from, to) of a field `fieldLength` characters long, or NO_MATCH. `floor` only lets the
 * initials and typo searches be skipped when they cannot beat it; callers still take the maximum.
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
    const at = findOccurrence(codes, from, to);
    if (at >= 0) return tierScore(occurrenceTier(at, at + codes.length, from, to), fieldLength) - penalty;
  }
  let typo = 0;
  if (typos && tierScore(TIER_TYPO_WORD, 0) - penalty > floor) {
    typo = typoTier(query, from, to).tier;
    if (typo === TIER_TYPO_WORD) return tierScore(typo, fieldLength) - penalty;
  }
  // Initials are the weakest tier but the typos below them: skip the search when it cannot beat what is found.
  if (roomy && tierScore(TIER_INITIALS, 0) - penalty > floor && initialsMatch(codes, from, to) >= 0) {
    return tierScore(TIER_INITIALS, fieldLength) - penalty;
  }
  return typo > 0 ? tierScore(typo, fieldLength) - penalty : NO_MATCH;
}

/** The score of `text` for `query` (higher is better), minus `penalty`, or {@link NO_MATCH}. */
export function fuzzyScore(query: FuzzyQuery, text: string, penalty = 0): number {
  const count = appendLetters(text, 0, text.length, 0);
  return scoreRange(query, 0, count, text.length, penalty, NO_MATCH, true);
}

/** The score of a description that contains the query, or {@link NO_MATCH}: below every name match. */
export function fuzzyDescriptionScore(query: FuzzyQuery, description: string): number {
  const count = appendLetters(description, 0, description.length, 0);
  return count >= query.codes.length && findOccurrence(query.codes, 0, count) >= 0 ? DESCRIPTION_SCORE : NO_MATCH;
}

/**
 * The score of a workspace path: the best of its file name without extension, its file name, and the whole path, in
 * that order of rank, so "usefileautocomplete" ranks useFileAutocomplete.ts before its test and before a path that
 * only has the letters in its folders. It never matches a typo, which costs several times a plain match for every
 * path: a menu asks {@link typoPathCandidates} and {@link fuzzyTypoScorePath} once nothing else answered.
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
  const nameStart = fileNameStart(path);
  const stemEnd = fileStemEnd(path, nameStart);
  const nameFrom = appendLetters(path, 0, nameStart, 0);
  const stemTo = appendLetters(path, nameStart, stemEnd, nameFrom);
  const count = appendLetters(path, stemEnd, path.length, stemTo);
  let best = scoreRange(query, nameFrom, stemTo, stemEnd - nameStart, 0, NO_MATCH, false);
  if (stemTo < count) best = Math.max(best, scoreRange(query, nameFrom, count, path.length - nameStart, 0, best, false));
  if (nameFrom > 0) best = Math.max(best, scoreRange(query, 0, count, path.length, PATH_PENALTY, best, false));
  return best;
}

function popCount(bits: number): number {
  let count = 0;
  for (let rest = bits; rest !== 0; rest &= rest - 1) count += 1;
  return count;
}

// The letters each file name of a list has, and has twice or more, as FuzzyQuery.letters bits. Keyed by the list, so a
// keystroke does not read every name again and a list nobody holds is not kept alive.
const nameMasks = new WeakMap<readonly string[], { present: Uint32Array; repeated: Uint32Array }>();

/**
 * The indices of the paths whose file name has the query's letters, bar the edits a typo may take: the only paths
 * that can hold a typo of it. Reads each name once per list of paths, then a query costs one table pass. The list is
 * remembered by identity, so the caller passes one it does not change afterwards and a new one for new paths.
 */
export function typoPathCandidates(query: FuzzyQuery, paths: readonly string[]): number[] {
  const candidates: number[] = [];
  if (query.edits === 0) return candidates;
  let masks = nameMasks.get(paths);
  if (!masks) {
    masks = { present: new Uint32Array(paths.length), repeated: new Uint32Array(paths.length) };
    for (let at = 0; at < paths.length; at += 1) {
      for (let index = fileNameStart(paths[at]); index < paths[at].length; index += 1) {
        const bit = 1 << (fold(paths[at].charCodeAt(index)) & 31);
        masks.repeated[at] |= masks.present[at] & bit;
        masks.present[at] |= bit;
      }
    }
    nameMasks.set(paths, masks);
  }
  for (let at = 0; at < paths.length; at += 1) {
    // A letter the query has and the name lacks, or has once where the query has it twice, takes an edit.
    const missing = popCount(query.letters & ~masks.present[at]) + popCount(query.repeated & ~masks.repeated[at]);
    if (missing <= query.edits) candidates.push(at);
  }
  return candidates;
}

/** The score of a path's file name without extension as a typo of the query, or {@link NO_MATCH}. */
export function fuzzyTypoScorePath(query: FuzzyQuery, path: string): number {
  // Only the file name is read: the letters of the folders are no part of a typo.
  const nameStart = fileNameStart(path);
  const stemEnd = fileStemEnd(path, nameStart);
  const typo = typoTier(query, 0, appendLetters(path, nameStart, stemEnd, 0));
  return typo.tier > 0 ? tierScore(typo.tier, stemEnd - nameStart) : NO_MATCH;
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

/** The match of `query` in `text` with the indices of its letters, or null; for a typo, the letters its span shares. */
export function fuzzyMatch(query: FuzzyQuery, text: string): FuzzyMatch | null {
  const codes = query.codes;
  const count = appendLetters(text, 0, text.length, 0);
  const score = scoreRange(query, 0, count, text.length, 0, NO_MATCH, true);
  if (score === NO_MATCH) return null;
  // The score names the tier that matched; the search for its letters runs again to say which they were.
  const tier = Math.floor(score / TIER_STEP);
  const positions: number[] = [];
  if (tier >= TIER_SUBSTRING) {
    const at = findOccurrence(codes, 0, count);
    for (let offset = 0; offset < codes.length; offset += 1) positions.push(origin[at + offset]);
  } else if (tier === TIER_INITIALS) {
    let column = initialsMatch(codes, 0, count);
    for (let row = codes.length - 1; row >= 0; row -= 1) {
      positions[row] = origin[column];
      column = dpPrev[row * count + column];
    }
  } else {
    const typo = typoTier(query, 0, count);
    for (const letter of alignedLetters(codes, typo.from, typo.to)) positions.push(origin[letter]);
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

/**
 * Fuzzy matching for the composer menus ("/", "@" and "#"). Case and separators ("- _ : . / \", spaces and any other
 * punctuation) never matter, so "potetomode", "Poteto-Mode" and "poteto_mode" are one query. Word boundaries still
 * count: they are the separators and the humps of camelCase, read from the text as typed.
 *
 * A field is matched in tiers, strongest first, and a match is scored by its tier, then by how short the field is:
 * the whole field is the query, the query is whole words of the field, the field starts with it, a word of the field
 * starts with it, it appears inside a word of the field, or its letters fall on word starts and run on from them
 * ("vmw" for verify-mcode-web, "wkflw" for workflows). Scattered letters are not a match. A word of 1 to 3 letters
 * matches only where a field or one of its words starts: it is never found inside a word, and its initials skip no
 * letters and all but the last fall on word starts.
 *
 * A typo is the last resort: a query of 4 or more letters that is one edit away (two for 7 or more) from a whole
 * field, a word of it, or the start of it ("poteot" for poteto-mode). It ranks below every tier above, except that
 * one edit from a whole field or word ranks above initials.
 *
 * A query of several words (split on whitespace, in any order) matches a row when every word matches it, and each
 * word may match a different field. Typos and initials apply to each word alone, by its own length. A row that needed
 * its description for a word ranks below every row whose names and paths held all the words; a description only ever
 * matches whole words or the start of a word, never a typo or initials.
 *
 * A row the user picked lately ranks above rows of its own tier, never above a stronger tier: a tier here is a word's
 * match kind and penalty without the shorter-field tie-break, which a recent pick outranks.
 */

/** A match: how well it scored (higher is better) and the indices in the original text of the letters that matched. */
export interface FuzzyMatch {
  readonly score: number;
  readonly positions: readonly number[];
}

/** One word of a query with case and separators removed, ready to match many texts. */
export interface FuzzyWord {
  readonly codes: Uint16Array;
  /** The edits a typo may take: 0 for a short word, which then has no typo matches. */
  readonly edits: number;
  /** One bit per letter code (modulo 32) in the word, and in {@link repeated} per letter it has twice or more. */
  readonly letters: number;
  readonly repeated: number;
}

/** A query ready to match many texts: its distinct words, which a row must all match, in any order. */
export interface FuzzyQuery {
  readonly words: readonly FuzzyWord[];
  /** Whether a word may match as a typo, which a menu only searches for once nothing else answered. */
  readonly typos: boolean;
}

/** A name a row can be matched by, and what matching it loses (see {@link FUZZY_FIELD_PENALTY}). */
export interface FuzzyField {
  readonly text: string;
  readonly penalty?: number;
}

/** What {@link fuzzyScore} and its siblings return for a text that does not match. */
export const NO_MATCH = -1;

/** What a secondary field's score loses (half a tier): below the primary's tier, above the tier under it. */
export const FUZZY_FIELD_PENALTY = 500;

// A description scores under every name match, which starts at half a tier, so a row that needed its description for a
// word always has a weaker word than a row whose names held them all. A word of the description ranks above the start
// of one.
const DESCRIPTION_WORD_SCORE = 200;
const DESCRIPTION_PREFIX_SCORE = 100;
// Shorter query words are common letters of ordinary prose: "a" or "of" would match nearly every description.
const MIN_DESCRIPTION_LETTERS = 3;
// A word's score is its tier, less a penalty, plus a shorter-field bonus under 400, so scores of one tier and penalty
// share the half-tier step below. A description scores under every name (100 or 200), so it forms the bands under them.
const BAND_STEP = 500;
// A row's score is one number that compares its parts in order, the most significant first: the weakest word's band,
// the sum of the words' bands, the recent-pick rank, the weakest word's bonus, the sum of the bonuses. The spans leave
// room for any query a person types (a few hundred words at most), so the parts never overlap, and the whole stays
// well under 2^53.
const BONUS_SUM_SPAN = 2 ** 16;
const BONUS_UNIT = BONUS_SUM_SPAN;
const RECENT_UNIT = BONUS_UNIT * BAND_STEP;
const RECENT_SPAN = 64;
const BAND_SUM_UNIT = RECENT_UNIT * RECENT_SPAN;
const BAND_SUM_SPAN = 2 ** 12;
const WEAKEST_BAND_UNIT = BAND_SUM_UNIT * BAND_SUM_SPAN;
const PATH_PENALTY = 1500;
const TIER_STEP = 1000;
// Shorter fields win inside a tier. Capped under half a tier so a length difference never outweighs the penalties.
const LENGTH_CAP = 399;
const TIER_EQUAL = 9;
const TIER_WORD = 8;
const TIER_PREFIX = 7;
const TIER_WORD_PREFIX = 6;
const TIER_SUBSTRING = 5;
// A word of fewer letters matches only where a word starts: "a" or "the" inside a word ("other"), or as the start of
// "thread" with its r skipped, are coincidences of common letters that would list nearly every name.
const MIN_MID_WORD_LETTERS = 4;
// Typo tiers: one edit from a whole field or word sits above initials; every other typo sits below them.
const TIER_TYPO_WORD = 4;
const TIER_INITIALS = 3;
const TIER_TYPO_NEAR = 2;
const TIER_TYPO_FAR = 1;

// A path score at which a workspace's names and folders already answer the query: a folder-name substring or more.
const STRONG_PATH_WORD_SCORE = TIER_SUBSTRING * TIER_STEP - PATH_PENALTY;

/** How many picks a menu remembers, and the most {@link recentRanks} ranks. */
export const RECENT_PICK_LIMIT = 40;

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

function compileWord(query: string): FuzzyWord | null {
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

function sameLetters(left: FuzzyWord, right: FuzzyWord): boolean {
  return left.codes.length === right.codes.length && left.codes.every((code, index) => code === right.codes[index]);
}

const WHITESPACE = /\s+/u;

/**
 * Splits `query` into words at whitespace and removes case and separators inside each, so "code-review" is one word.
 * A word that says what an earlier one did ("Code code") is dropped. Null when no letters are left, which a menu
 * treats as no filter.
 */
export function compileQuery(query: string): FuzzyQuery | null {
  const words: FuzzyWord[] = [];
  for (const token of query.split(WHITESPACE)) {
    const word = compileWord(token);
    if (word && !words.some((held) => sameLetters(held, word))) words.push(word);
  }
  // The longest word first: it is the likeliest to be missing from a text, and a text is dropped at its first miss.
  words.sort((left, right) => right.codes.length - left.codes.length);
  return words.length === 0 ? null : { words, typos: words.some((word) => word.edits > 0) };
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
 * just before, skip up to `maxSkip` letters, or, on a word start, jump from the best letter anywhere before it
 * (`jumpFrom`, scoring `jump`). Records the letter it came from in dpPrev. NEG when none can.
 */
function bestStep(
  base: number,
  above: number,
  column: number,
  startPoints: number,
  jump: number,
  jumpFrom: number,
  maxSkip: number,
): number {
  let best = NEG;
  let via = -1;
  for (let skipped = 0; skipped <= maxSkip && column - 1 - skipped >= 0; skipped += 1) {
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

/**
 * Whether query letter `row` may sit at `column`. Only the last letter of a short word may run on from a word start
 * ("bpr" for babysit-pr); "th" then "e" is no initials.
 */
function fitsAt(codes: Uint16Array, row: number, from: number, column: number): boolean {
  if (column < row || folded[from + column] !== codes[row]) return false;
  return wordStart[from + column] === 1 || codes.length >= MIN_MID_WORD_LETTERS || row === codes.length - 1;
}

/** Fills row `row` of the initials table from the one above it. False when no letter of the query can come here. */
function fillRow(codes: Uint16Array, row: number, from: number, width: number): boolean {
  const base = row * width;
  const above = base - width;
  let bestAbove = NEG;
  let bestAboveAt = -1;
  let reachable = false;
  // A short word skips no letters: "the" must not find "thread" by skipping its r.
  const maxSkip = codes.length < MIN_MID_WORD_LETTERS ? 0 : MAX_SKIP;
  for (let column = 0; column < width; column += 1) {
    let best = NEG;
    dpPrev[base + column] = -1;
    if (fitsAt(codes, row, from, column)) {
      const startPoints = wordStart[from + column] === 1 ? START_POINTS : 0;
      best = bestStep(base, above, column, startPoints, bestAbove, bestAboveAt, maxSkip);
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
function readTypo(query: FuzzyWord, from: number, length: number, withPrefix: boolean, last: number): Typo {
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
function measureTypo(query: FuzzyWord, from: number, length: number, withPrefix: boolean): Typo {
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
function bestWordTypo(query: FuzzyWord, from: number, to: number, found: Typo): Typo {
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
function typoTier(query: FuzzyWord, from: number, to: number): Typo {
  if (query.edits === 0 || to - from < query.codes.length - query.edits) return NO_TYPO;
  return bestWordTypo(query, from, to, measureTypo(query, from, to - from, true));
}

/** The score of the strongest occurrence of the query in scratch letters [from, to), or NO_MATCH. */
function occurrenceScore(codes: Uint16Array, from: number, to: number, fieldLength: number, penalty: number): number {
  const at = findOccurrence(codes, from, to);
  if (at < 0) return NO_MATCH;
  const tier = occurrenceTier(at, at + codes.length, from, to);
  // The strongest occurrence is mid-word, so a short word has none at a word start to fall back on.
  if (tier === TIER_SUBSTRING && codes.length < MIN_MID_WORD_LETTERS) return NO_MATCH;
  return tierScore(tier, fieldLength) - penalty;
}

/**
 * Scores scratch letters [from, to) of a field `fieldLength` characters long, or NO_MATCH. `floor` only lets the
 * initials and typo searches be skipped when they cannot beat it; callers still take the maximum.
 */
function scoreRange(
  query: FuzzyWord,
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
    const found = occurrenceScore(codes, from, to, fieldLength, penalty);
    if (found !== NO_MATCH) return found;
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

/** A word score's band: its tier and penalty, without the shorter-field bonus. A description's is 1 or 2, a name's 3 or more. */
function wordBand(score: number): number {
  return score < BAND_STEP ? score / 100 : Math.floor(score / BAND_STEP) + 2;
}

/** A word score's shorter-field bonus, which a description does not have. */
function wordBonus(score: number): number {
  return score < BAND_STEP ? 0 : score % BAND_STEP;
}

// What the words of the row being scored got so far. One shared record, because fuzzyScorePath runs for every file of a
// workspace and allocates nothing; no scoring call reaches another row's words while it is filled.
const tally = { weakest: Infinity, bands: 0, bonuses: 0 };

function startRow(): void {
  tally.weakest = Infinity;
  tally.bands = 0;
  tally.bonuses = 0;
}

function addWord(score: number): void {
  if (score < tally.weakest) tally.weakest = score;
  tally.bands += wordBand(score);
  tally.bonuses += wordBonus(score);
}

/** The score of the row whose words were added since {@link startRow}, without a recent-pick rank. */
function finishRow(): number {
  return wordBand(tally.weakest) * WEAKEST_BAND_UNIT + tally.bands * BAND_SUM_UNIT + wordBonus(tally.weakest) * BONUS_UNIT + tally.bonuses;
}

/**
 * Whether a path score says the file name or folders already hold every word, so a menu need not look for typos. The
 * weakest word counts, as it decides the row's rank.
 */
export function isStrongPathScore(score: number): boolean {
  return Math.floor(score / WEAKEST_BAND_UNIT) >= wordBand(STRONG_PATH_WORD_SCORE);
}

/**
 * The ranks of the picked ids, newest first: the newest has the highest rank and an id's first place counts. At most
 * {@link RECENT_PICK_LIMIT} are kept, and every rank is above 0, the rank of a row nobody picked.
 */
export function recentRanks(ids: readonly string[]): ReadonlyMap<string, number> {
  const ranks = new Map<string, number>();
  for (let index = 0; index < ids.length && index < RECENT_PICK_LIMIT; index += 1) {
    if (!ranks.has(ids[index])) ranks.set(ids[index], RECENT_PICK_LIMIT - index);
  }
  return ranks;
}

/**
 * `score` lifted above the rows of its tier that were picked less recently or not at all. It never passes a row of a
 * stronger tier, because the rank sits under the bands in the score. A rank of 0 or none leaves the score as it was.
 */
export function withRecentRank(score: number, rank: number | undefined): number {
  return rank === undefined ? score : score + rank * RECENT_UNIT;
}

/**
 * The score of `text` for `query` (higher is better), minus `penalty` per word, or {@link NO_MATCH}. Every word must
 * match the text. A score only compares with scores of the same query.
 */
export function fuzzyScore(query: FuzzyQuery, text: string, penalty = 0): number {
  const count = appendLetters(text, 0, text.length, 0);
  startRow();
  for (const word of query.words) {
    const score = scoreRange(word, 0, count, text.length, penalty, NO_MATCH, true);
    if (score === NO_MATCH) return NO_MATCH;
    addWord(score);
  }
  return finishRow();
}

/** Whether the query's letters are the scratch letters from `at`, side by side in the text with no separator between. */
function runsInOneWord(codes: Uint16Array, at: number): boolean {
  for (let offset = 0; offset < codes.length; offset += 1) {
    if (folded[at + offset] !== codes[offset]) return false;
    if (offset > 0 && origin[at + offset] !== origin[at + offset - 1] + 1) return false;
  }
  return true;
}

/**
 * Where the word sits in the description's scratch letters [0, count) as a whole word or the start of one, or -1. The
 * scratch has no separators, so an occurrence whose letters were not side by side in the text ("deploypro" in
 * "deploy production") is skipped, while a hump inside a word ("LogQL", "NuGet") does not split it. A whole word wins
 * over a start.
 */
function findDescriptionWord(codes: Uint16Array, count: number): number {
  let prefixAt = -1;
  for (let at = 0; at + codes.length <= count; at += 1) {
    if (wordStart[at] === 0 || !runsInOneWord(codes, at)) continue;
    const end = at + codes.length;
    if (end === count || wordStart[end] === 1) return at;
    if (prefixAt < 0) prefixAt = at;
  }
  return prefixAt;
}

/**
 * Whether the description holds the word as a whole word of its own or the start of one. Anything inside a word or
 * across two is no match, and neither is a typo or initials: prose has too many words for those to say anything. Reads
 * the description from the scratch letters [0, count).
 */
function descriptionWordScore(word: FuzzyWord, count: number): number {
  const length = word.codes.length;
  if (length < MIN_DESCRIPTION_LETTERS || length > count) return NO_MATCH;
  const at = findDescriptionWord(word.codes, count);
  if (at < 0) return NO_MATCH;
  const end = at + length;
  return end === count || wordStart[end] === 1 ? DESCRIPTION_WORD_SCORE : DESCRIPTION_PREFIX_SCORE;
}

/** The score of a description that holds every word of the query, or {@link NO_MATCH}: below every match on a name. */
export function fuzzyDescriptionScore(query: FuzzyQuery, description: string): number {
  const count = appendLetters(description, 0, description.length, 0);
  startRow();
  for (const word of query.words) {
    const score = descriptionWordScore(word, count);
    if (score === NO_MATCH) return NO_MATCH;
    addWord(score);
  }
  return finishRow();
}

/**
 * The indices in `description` of the letters of each word of `query` that it holds as a word or the start of one,
 * which is all {@link fuzzyDescriptionScore} counts. A word it does not hold adds none.
 */
export function descriptionPositions(query: FuzzyQuery, description: string): number[] {
  const count = appendLetters(description, 0, description.length, 0);
  const positions = new Set<number>();
  for (const word of query.words) {
    if (descriptionWordScore(word, count) === NO_MATCH) continue;
    const at = findDescriptionWord(word.codes, count);
    for (let offset = 0; offset < word.codes.length; offset += 1) positions.add(origin[at + offset]);
  }
  return [...positions].sort((left, right) => left - right);
}

/**
 * The score of a row that has `names` and maybe a description. Each word takes its best name, or else the description,
 * so words may match different fields. The row ranks below rows whose names held every word as soon as one word
 * needed the description.
 */
export function fuzzyRowScore(query: FuzzyQuery, names: readonly FuzzyField[], description?: string): number {
  startRow();
  for (const word of query.words) {
    let score = NO_MATCH;
    for (const name of names) {
      const count = appendLetters(name.text, 0, name.text.length, 0);
      score = Math.max(score, scoreRange(word, 0, count, name.text.length, name.penalty ?? 0, score, true));
    }
    if (score === NO_MATCH && description) {
      score = descriptionWordScore(word, appendLetters(description, 0, description.length, 0));
    }
    if (score === NO_MATCH) return NO_MATCH;
    addWord(score);
  }
  return finishRow();
}

/** Whether the word's letters are in `path` in order, with anything between them. */
function hasLettersInOrder(codes: Uint16Array, path: string): boolean {
  let cursor = 0;
  for (let index = 0; index < codes.length; index += 1) {
    while (cursor < path.length && fold(path.charCodeAt(cursor)) !== codes[index]) cursor += 1;
    if (cursor === path.length) return false;
    cursor += 1;
  }
  return true;
}

/** Where the pieces of a path sit in the scratch letters: folders [0, nameFrom), name [nameFrom, stemTo), extension. */
interface PathLetters {
  nameStart: number;
  stemEnd: number;
  nameFrom: number;
  stemTo: number;
  count: number;
}

const PATH_LETTERS: PathLetters = { nameStart: 0, stemEnd: 0, nameFrom: 0, stemTo: 0, count: 0 };

/** Reads a path into the scratch once for every word of the query, and says where its pieces are. */
function readPath(path: string): PathLetters {
  const nameStart = fileNameStart(path);
  const stemEnd = fileStemEnd(path, nameStart);
  const nameFrom = appendLetters(path, 0, nameStart, 0);
  const stemTo = appendLetters(path, nameStart, stemEnd, nameFrom);
  PATH_LETTERS.nameStart = nameStart;
  PATH_LETTERS.stemEnd = stemEnd;
  PATH_LETTERS.nameFrom = nameFrom;
  PATH_LETTERS.stemTo = stemTo;
  PATH_LETTERS.count = appendLetters(path, stemEnd, path.length, stemTo);
  return PATH_LETTERS;
}

/**
 * The best score of one word in the path read by {@link readPath}: its file name without extension, its name, its path.
 * A `floor` spares the initials search, which costs most, wherever it could not beat it.
 */
function scorePathWord(word: FuzzyWord, path: string, read: PathLetters, floor: number): number {
  const { nameStart, stemEnd, nameFrom, stemTo, count } = read;
  let best = scoreRange(word, nameFrom, stemTo, stemEnd - nameStart, 0, floor, false);
  if (stemTo < count) best = Math.max(best, scoreRange(word, nameFrom, count, path.length - nameStart, 0, Math.max(floor, best), false));
  if (nameFrom > 0) {
    // Folders answer a short word only where one of their words starts: its initials would otherwise pick a letter
    // from each of several folders, which a query of so few letters cannot tell from chance.
    const bar = word.codes.length < MIN_MID_WORD_LETTERS ? Math.max(floor, best, SKIP_INITIALS) : Math.max(floor, best);
    best = Math.max(best, scoreRange(word, 0, count, path.length, PATH_PENALTY, bar, false));
  }
  return best;
}

// A floor that lets a word's plain match in a path be found without its initials: they are what the first pass pays for.
const SKIP_INITIALS = tierScore(TIER_INITIALS, 0);

/**
 * The score of a workspace path: for each word the best of its file name without extension, its file name, and the
 * whole path, in that order of rank, so "usefileautocomplete" ranks useFileAutocomplete.ts before its test and before
 * a path that only has the letters in its folders. Words may match in different places, in any order. It never
 * matches a typo, which costs several times a plain match for every path: a menu asks {@link typoPathCandidates} and
 * {@link fuzzyTypoScorePath} once nothing else answered. `letters` is the path's entry in {@link pathLetterMasks}, which
 * rejects most paths before their letters are read.
 */
export function fuzzyScorePath(query: FuzzyQuery, path: string, letters = ALL_LETTERS): number {
  const words = query.words;
  // Every field is part of the path, so a path without a word's letters in order has no match at all. Most paths fail
  // here, and this look is cheaper than reading the path's words.
  for (let index = 0; index < words.length; index += 1) {
    if ((words[index].letters & ~letters) !== 0) return NO_MATCH;
  }
  for (let index = 0; index < words.length; index += 1) {
    if (!hasLettersInOrder(words[index].codes, path)) return NO_MATCH;
  }
  const read = readPath(path);
  startRow();
  for (let index = 0; index < words.length; index += 1) {
    const score = scorePathWord(words[index], path, read, NO_MATCH);
    if (score === NO_MATCH) return NO_MATCH;
    addWord(score);
  }
  return finishRow();
}

function popCount(bits: number): number {
  const pairs = bits - ((bits >>> 1) & 0x55555555);
  const nibbles = (pairs & 0x33333333) + ((pairs >>> 2) & 0x33333333);
  return Math.imul((nibbles + (nibbles >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

const ALL_LETTERS = -1;

const pathMasks = new WeakMap<readonly string[], Uint32Array>();

/**
 * The letters each path of a list has, as {@link FuzzyWord.letters} bits: a word whose letters the path lacks cannot
 * match it. Read once per list, which the caller passes unchanged until its paths change, as for {@link typoPathCandidates}.
 */
export function pathLetterMasks(paths: readonly string[]): Uint32Array {
  let masks = pathMasks.get(paths);
  if (masks) return masks;
  masks = new Uint32Array(paths.length);
  for (let at = 0; at < paths.length; at += 1) {
    const path = paths[at];
    let bits = 0;
    for (let index = 0; index < path.length; index += 1) bits |= 1 << (fold(path.charCodeAt(index)) & 31);
    masks[at] = bits;
  }
  pathMasks.set(paths, masks);
  return masks;
}

// The letters each file name of a list has, and has twice or more, as FuzzyWord.letters bits. Keyed by the list, so a
// keystroke does not read every name again and a list nobody holds is not kept alive.
type NameMasks = { present: Uint32Array; repeated: Uint32Array };
const nameMasks = new WeakMap<readonly string[], NameMasks>();

function nameMasksOf(paths: readonly string[]): NameMasks {
  let masks = nameMasks.get(paths);
  if (masks) return masks;
  masks = { present: new Uint32Array(paths.length), repeated: new Uint32Array(paths.length) };
  for (let at = 0; at < paths.length; at += 1) {
    for (let index = fileNameStart(paths[at]); index < paths[at].length; index += 1) {
      const bit = 1 << (fold(paths[at].charCodeAt(index)) & 31);
      masks.repeated[at] |= masks.present[at] & bit;
      masks.present[at] |= bit;
    }
  }
  nameMasks.set(paths, masks);
  return masks;
}

/** Whether the file name at `at` has the word's letters, bar the edits a typo may take. */
function mayBeTypo(word: FuzzyWord, masks: NameMasks, at: number): boolean {
  if (word.edits === 0) return false;
  // A letter the word has and the name lacks, or has once where the word has it twice, takes an edit.
  const missing = popCount(word.letters & ~masks.present[at]) + popCount(word.repeated & ~masks.repeated[at]);
  return missing <= word.edits;
}

/**
 * The indices of the paths that can hold the query once typos count: a file name has the letters of a word, bar the
 * edits a typo may take, and the other words are in the path somewhere. Reads each name once per list of paths, then a
 * query costs one table pass. The list is remembered by identity, so the caller passes one it does not change
 * afterwards and a new one for new paths.
 */
export function typoPathCandidates(query: FuzzyQuery, paths: readonly string[]): number[] {
  const candidates: number[] = [];
  if (!query.typos) return candidates;
  const masks = nameMasksOf(paths);
  const letters = pathLetterMasks(paths);
  for (let at = 0; at < paths.length; at += 1) {
    if (lettersFit(query.words, masks, letters[at], at) && inOrderOrTypo(query.words, masks, paths[at], at)) candidates.push(at);
  }
  return candidates;
}

/** Whether a word may be a typo of the file name at `at`, and the path has the letters of every other word. */
function lettersFit(words: readonly FuzzyWord[], masks: NameMasks, pathLetters: number, at: number): boolean {
  let typo = false;
  for (let index = 0; index < words.length; index += 1) {
    if (mayBeTypo(words[index], masks, at)) typo = true;
    else if ((words[index].letters & ~pathLetters) !== 0) return false;
  }
  return typo;
}

/** Whether every word is in the path in order, or may be a typo of its file name. */
function inOrderOrTypo(words: readonly FuzzyWord[], masks: NameMasks, path: string, at: number): boolean {
  for (let index = 0; index < words.length; index += 1) {
    if (!mayBeTypo(words[index], masks, at) && !hasLettersInOrder(words[index].codes, path)) return false;
  }
  return true;
}

/**
 * The score of a path when a word may also be a typo of its file name without extension, or {@link NO_MATCH}. Only
 * the file name is read for a typo: the letters of the folders are no part of it.
 */
export function fuzzyTypoScorePath(query: FuzzyQuery, path: string): number {
  if (query.words.length === 1) {
    // A lone word's plain matches were all scored by the first pass, so only its typo is new: read just the name.
    const nameStart = fileNameStart(path);
    const stemEnd = fileStemEnd(path, nameStart);
    const typo = typoTier(query.words[0], 0, appendLetters(path, nameStart, stemEnd, 0)).tier;
    if (typo === 0) return NO_MATCH;
    startRow();
    addWord(tierScore(typo, stemEnd - nameStart));
    return finishRow();
  }
  const words = query.words;
  // A word whose letters are not in the path in order can only be a typo of the name. Most candidates fail on one, and
  // the name alone says so, before the rest of the path is read.
  const nameStart = fileNameStart(path);
  const stemEnd = fileStemEnd(path, nameStart);
  const stemLetters = appendLetters(path, nameStart, stemEnd, 0);
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (!hasLettersInOrder(word.codes, path) && typoTier(word, 0, stemLetters).tier === 0) return NO_MATCH;
  }
  const read = readPath(path);
  startRow();
  for (let index = 0; index < words.length; index += 1) {
    const score = scoreWordOrTypo(words[index], path, read);
    if (score === NO_MATCH) return NO_MATCH;
    addWord(score);
  }
  return finishRow();
}

/** A word's score in a path where it may be a typo of the file name: its plain match, unless the typo is stronger. */
function scoreWordOrTypo(word: FuzzyWord, path: string, read: PathLetters): number {
  // A word whose letters are not in the path in order has no plain match to look for, which is most of the work.
  const plain = hasLettersInOrder(word.codes, path);
  let score = plain ? scorePathWord(word, path, read, SKIP_INITIALS) : NO_MATCH;
  if (word.edits > 0 && score < tierScore(TIER_TYPO_WORD, 0)) {
    const typo = typoTier(word, read.nameFrom, read.stemTo).tier;
    if (typo > 0) score = Math.max(score, tierScore(typo, read.stemEnd - read.nameStart));
  }
  // The first pass stopped at a word that failed, so a word that only has initials is still unscored.
  return score === NO_MATCH && plain ? scorePathWord(word, path, read, NO_MATCH) : score;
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

/** The indices in the text of the letters that scratch letters [0, count) matched for `word`, which scored `score`. */
function matchedLetters(word: FuzzyWord, count: number, score: number): number[] {
  const codes = word.codes;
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
    const typo = typoTier(word, 0, count);
    for (const letter of alignedLetters(codes, typo.from, typo.to)) positions.push(origin[letter]);
  }
  return positions;
}

/**
 * The match of `query` in `text` with the indices of its letters, or null; for a typo, the letters its span shares.
 * Of several words, those that match this text count, so a row's name is bold for the words it answered and its
 * description or folders answer the rest; null when none does.
 */
export function fuzzyMatch(query: FuzzyQuery, text: string): FuzzyMatch | null {
  const count = appendLetters(text, 0, text.length, 0);
  startRow();
  const positions: number[] = [];
  for (const word of query.words) {
    const score = scoreRange(word, 0, count, text.length, 0, NO_MATCH, true);
    if (score === NO_MATCH) continue;
    addWord(score);
    positions.push(...matchedLetters(word, count, score));
  }
  if (positions.length === 0) return null;
  const letters = query.words.length === 1 ? positions : [...new Set(positions)].sort((left, right) => left - right);
  return { score: finishRow(), positions: letters };
}

/** A row and its score, in the order the menu received it. */
export interface Scored<T> {
  readonly item: T;
  readonly score: number;
}

/**
 * The first `limit` rows of a menu with no query, the rows with a rank in `ranks` first, newest pick first, scored by
 * that rank so {@link rankGroups} puts the group holding the latest pick first. A picked row beyond the first `limit`
 * rows still shows, and takes one of the `limit` places. Without ranks it is the first `limit` rows.
 */
export function recentFirst<T>(
  rows: readonly T[],
  limit: number,
  ranks: ReadonlyMap<string, number>,
  keyOf: (row: T) => string,
): Scored<T>[] {
  if (ranks.size === 0) return rows.slice(0, limit).map((item) => ({ item, score: 0 }));
  const picked: Scored<T>[] = [];
  const others: Scored<T>[] = [];
  for (const item of rows) {
    const rank = ranks.get(keyOf(item));
    if (rank !== undefined) picked.push({ item, score: rank });
    else if (others.length < limit) others.push({ item, score: 0 });
  }
  picked.sort((left, right) => right.score - left.score);
  return [...picked, ...others].slice(0, limit);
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

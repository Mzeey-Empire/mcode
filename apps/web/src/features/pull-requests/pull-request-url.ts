/** The repository and number a GitHub pull request URL names. */
export interface PullRequestUrlTarget {
  /** `owner/name` as the URL spells it. */
  readonly repository: string;
  readonly number: number;
}

const PULL_REQUEST_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:[/?#]|$)/;

const PULL_REQUEST_URL_IN_TEXT = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+(?:[/?#]\S*)?/g;

/** Sentence punctuation that follows a pasted address without being part of it. */
const TRAILING_PUNCTUATION = /[.,;:!?)\]'"]+$/;

/** A run of plain text, or a pull request address found inside it. */
export type PullRequestUrlSegment = { readonly text: string } | { readonly url: string };

/**
 * Splits plain text around the pull request addresses in it, for text that is not Markdown, such as a message
 * with mentions. Punctuation that closes a sentence stays text. Text with no address comes back as one segment.
 */
export function splitPullRequestUrls(text: string): PullRequestUrlSegment[] {
  const segments: PullRequestUrlSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(PULL_REQUEST_URL_IN_TEXT)) {
    const url = match[0].replace(TRAILING_PUNCTUATION, "");
    if (pullRequestOfUrl(url) === null) continue;
    if (match.index > cursor) segments.push({ text: text.slice(cursor, match.index) });
    segments.push({ url });
    cursor = match.index + url.length;
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor) });
  return segments;
}

/**
 * The pull request an `https://github.com/<owner>/<name>/pull/<number>` URL names, or null for any other address.
 * Only https on github.com counts, so a lookalike host never reaches a pull request tab.
 */
export function pullRequestOfUrl(url: string): PullRequestUrlTarget | null {
  const match = PULL_REQUEST_URL.exec(url.trim());
  if (!match) return null;
  const number = Number(match[2]);
  return Number.isSafeInteger(number) && number > 0 ? { repository: match[1]!, number } : null;
}

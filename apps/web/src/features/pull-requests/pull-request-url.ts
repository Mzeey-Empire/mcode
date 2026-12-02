/** The repository and number a GitHub pull request URL names. */
export interface PullRequestUrlTarget {
  /** `owner/name` as the URL spells it. */
  readonly repository: string;
  readonly number: number;
}

const PULL_REQUEST_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:[/?#]|$)/;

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

/** The web address of one pull request. */
export function pullRequestWebUrl(repository: string, number: number): string {
  return `https://github.com/${repository}/pull/${number}`;
}

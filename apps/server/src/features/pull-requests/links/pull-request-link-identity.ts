/** Parse GitHub PR URLs into a canonical repository and number. */
export function parsePullRequestUrl(value: string): { repository: string; number: number } | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.host !== "github.com" || url.username || url.password) return null;
  const match = /^\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)(?:\/.*)?$/.exec(url.pathname);
  if (!match) return null;
  const number = Number(match[3]);
  if (!Number.isSafeInteger(number)) return null;
  return { repository: `${match[1]}/${match[2]}`.toLowerCase(), number };
}

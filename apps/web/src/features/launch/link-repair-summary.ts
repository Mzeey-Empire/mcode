import type { PullRequestLinkRepair } from "@mcode/contracts/launch";

const links = (count: number) => `${count} PR ${count === 1 ? "link" : "links"}`;

/** The launch card's one-line account of the startup repair; the server sends counts only when it changed a link. */
export function describePullRequestLinkRepair({ repaired, removed }: PullRequestLinkRepair): string {
  if (removed === 0) return `Repaired ${links(repaired)}`;
  if (repaired === 0) return `Removed ${links(removed)} with no GitHub remote`;
  return `Repaired ${links(repaired)}, removed ${removed} with no GitHub remote`;
}

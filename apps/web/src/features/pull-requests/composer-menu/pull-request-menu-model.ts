import type { PullRequestTarget } from "@mcode/contracts/github";
import { compileQuery, fuzzyScore, NO_MATCH, rankGroups, type Scored } from "@/lib/fuzzy-match";
import type { ThreadPullRequest } from "@mcode/contracts/models/thread-pull-request";
import { orderSuggestions, suggestionLinkUrl } from "../panel/pull-request-link-query";
import { sameRepository, type PullRequestTokenState } from "../tokens/pull-request-token-model";

/** Where a `#` was typed: the editor text node, the `#`'s offset in it, and the text typed after it. */
export interface PullRequestMenuTrigger {
  readonly nodeKey: string;
  readonly start: number;
  readonly query: string;
}

const PULL_REQUEST_TRIGGER_RE = /(^|\s)#/gu;

/**
 * Reads a `#` trigger from the text before the caret in the editor text node `nodeKey`. The query runs on across
 * spaces to the start of the line, since a pull request is often found by two words of its title, but not from a
 * space ("a # b" is no search). Of several `#` the nearest decides.
 */
export function readPullRequestMenuTrigger(nodeKey: string, textBeforeCaret: string): PullRequestMenuTrigger | null {
  let nearest: RegExpExecArray | null = null;
  for (const match of textBeforeCaret.matchAll(PULL_REQUEST_TRIGGER_RE)) nearest = match;
  if (!nearest) return null;
  const start = nearest.index + nearest[1]!.length;
  const query = textBeforeCaret.slice(start + 1);
  if (/^\s/u.test(query) || query.includes("\n")) return null;
  return { nodeKey, start, query };
}

/** One pull request the menu offers, with what its chip needs to draw itself once it is picked. */
export interface PullRequestMenuItem {
  readonly number: number;
  readonly state: PullRequestTokenState | null;
  readonly title: string | null;
  /** The address the draft carries, so every provider receives an exact reference. */
  readonly url: string;
}

/** Rows the menu shows at most, across both groups, so it stays a glance and a typed query narrows it. */
export const PULL_REQUEST_MENU_MAX_ROWS = 9;

const DIGITS = /^\d+$/;

function githubUrl(repository: string, number: number): string {
  return `https://github.com/${repository}/pull/${number}`;
}

function menuItem(link: ThreadPullRequest): PullRequestMenuItem {
  const state = link.state === "unresolved" ? null : link.state;
  return { number: link.number, state, title: link.title, url: githubUrl(link.repository, link.number) };
}

/**
 * The thread's links in the workspace repository that match the query. Digits match the start of a number, since
 * this list is short and local, and keep the thread's order. A word fuzzy-matches the title, best match first.
 */
export function linkedMenuItems(
  links: readonly ThreadPullRequest[],
  repository: string,
  query: string,
): PullRequestMenuItem[] {
  const inRepository = links.filter((link) => sameRepository(link.repository, repository));
  if (DIGITS.test(query)) {
    return inRepository.filter((link) => String(link.number).startsWith(query)).map(menuItem);
  }
  const compiled = compileQuery(query);
  if (compiled === null) return inRepository.map(menuItem);
  const rows: Scored<ThreadPullRequest>[] = [];
  for (const link of inRepository) {
    const score = link.title === null ? NO_MATCH : fuzzyScore(compiled, link.title);
    if (score !== NO_MATCH) rows.push({ item: link, score });
  }
  return rankGroups([rows]).map(menuItem);
}

/**
 * The repository search results the menu shows under Repository: every state, open first, minus the thread's own
 * links. Digits are one exact number, so the other pull requests whose titles merely mention it are dropped.
 */
export function repositoryMenuItems(
  targets: readonly PullRequestTarget[],
  linked: readonly PullRequestMenuItem[],
  query: string,
  limit: number,
): PullRequestMenuItem[] {
  const held = new Set(linked.map((item) => item.number));
  const candidates = targets.filter((target) => !held.has(target.number) && (!DIGITS.test(query) || String(target.number) === query));
  return orderSuggestions(candidates, limit).flatMap((target) => {
    const url = suggestionLinkUrl(target);
    return url === null ? [] : [{ number: target.number, state: target.state, title: target.title, url }];
  });
}

/** What the repository search is doing for the text typed so far. */
export type RepositorySearchPhase =
  | { readonly kind: "loading" }
  | { readonly kind: "failed" }
  | { readonly kind: "ready"; readonly targets: readonly PullRequestTarget[] };

/** What the menu shows. */
export type PullRequestMenuView =
  | { readonly kind: "no-repository" }
  | {
      readonly kind: "list";
      readonly linked: readonly PullRequestMenuItem[];
      readonly repository: readonly PullRequestMenuItem[];
      /** The one quiet row under the rows: the search is running, it failed, or nothing matched at all. */
      readonly tail: "none" | "loading" | "failed" | "no-match";
    };

/**
 * Shapes the menu: the thread's links first, then the repository's results, capped at
 * {@link PULL_REQUEST_MENU_MAX_ROWS} rows together. A search that is running or failed adds one row and never
 * hides the thread's links. `repository` is the workspace's GitHub repository; null when its origin is not on GitHub.
 */
export function pullRequestMenuView(input: {
  readonly repository: string | null;
  readonly links: readonly ThreadPullRequest[];
  readonly query: string;
  readonly search: RepositorySearchPhase;
}): PullRequestMenuView {
  const { repository, links, query, search } = input;
  if (repository === null) return { kind: "no-repository" };
  const linked = linkedMenuItems(links, repository, query).slice(0, PULL_REQUEST_MENU_MAX_ROWS);
  if (search.kind !== "ready") return { kind: "list", linked, repository: [], tail: search.kind };
  const found = repositoryMenuItems(search.targets, linked, query, PULL_REQUEST_MENU_MAX_ROWS - linked.length);
  const empty = linked.length === 0 && found.length === 0;
  return { kind: "list", linked, repository: found, tail: empty ? "no-match" : "none" };
}

/** Whether the menu is settled with nothing to offer: no GitHub repository, or the links and the search both came up empty. */
export function pullRequestMenuListsNothing(view: PullRequestMenuView): boolean {
  return view.kind === "no-repository" || view.tail === "no-match";
}

/** The rows the keyboard walks, in the order they show. */
export function pullRequestMenuRows(view: PullRequestMenuView): readonly PullRequestMenuItem[] {
  return view.kind === "list" ? [...view.linked, ...view.repository] : [];
}

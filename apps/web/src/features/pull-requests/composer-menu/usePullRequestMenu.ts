import { useCallback, useId, useMemo, useState } from "react";
import type { PullRequestTarget } from "@mcode/contracts/github";
import type { SlashMenuAria } from "@/components/chat/useSlashCommand";
import { slashOptionId } from "@/components/chat/useSlashCommand";
import { useDebouncedQuery } from "@/features/conversation/composer/execution/targets/useBranchTargets";
import { usePullRequestLinkTargets } from "@/features/conversation/composer/execution/targets/usePullRequestTargets";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useWorkspaceGithubRepository } from "../tokens/workspaceGithubRepositoryStore";
import {
  pullRequestMenuListsNothing,
  pullRequestMenuRows,
  pullRequestMenuView,
  readPullRequestMenuTrigger,
  type PullRequestMenuItem,
  type PullRequestMenuTrigger,
  type PullRequestMenuView,
  type RepositorySearchPhase,
} from "./pull-request-menu-model";

/** The menu while the workspace's repository is still being read: nothing to search yet, so it says it is busy. */
const WAITING_FOR_REPOSITORY: PullRequestMenuView = { kind: "list", linked: [], repository: [], tail: "loading" };

/** The menu is open on a `#`, or closed. Escape and a click outside remember the `#` they closed, so it stays closed. */
interface MenuState {
  readonly trigger: PullRequestMenuTrigger | null;
  readonly dismissedAt: string | null;
  /** The highlighted row; a new word starts at the top. */
  readonly highlight: number;
  /** Whether an arrow key moved the highlight since the query last changed. */
  readonly arrowed: boolean;
}

const CLOSED: MenuState = { trigger: null, dismissedAt: null, highlight: 0, arrowed: false };

function anchorId(trigger: PullRequestMenuTrigger): string {
  return `${trigger.nodeKey}:${trigger.start}`;
}

function sameTrigger(a: PullRequestMenuTrigger | null, b: PullRequestMenuTrigger | null): boolean {
  return a === b || (a !== null && b !== null && a.nodeKey === b.nodeKey && a.start === b.start && a.query === b.query);
}

/** Whether Enter picks the highlighted row: always for one word, after an arrow key once the query holds a space. */
function enterPicksFor(query: string, arrowed: boolean): boolean {
  return arrowed || !/\s/u.test(query);
}

/** Whether a space ended the search: the query ends in one and the settled menu has nothing to offer. */
function endsSearch(query: string, view: PullRequestMenuView | null): boolean {
  return view !== null && /\s$/u.test(query) && pullRequestMenuListsNothing(view);
}

function searchPhase(
  settled: boolean,
  status: "loading" | "ready" | "failed",
  targets: readonly PullRequestTarget[],
): RepositorySearchPhase {
  if (!settled || status === "loading") return { kind: "loading" };
  if (status === "failed") return { kind: "failed" };
  return { kind: "ready", targets };
}

/** What {@link usePullRequestMenu} gives the composer. */
export interface UsePullRequestMenuReturn {
  readonly isOpen: boolean;
  /** Null while the menu is closed. */
  readonly view: PullRequestMenuView | null;
  /** The rows the keyboard walks, in display order. */
  readonly rows: readonly PullRequestMenuItem[];
  /** The text typed after the `#`; empty while closed. */
  readonly query: string;
  readonly selectedIndex: number;
  /**
   * Whether Enter picks the highlighted row. A one-word query always does. Once the query holds a space, an arrow key
   * must have moved the highlight first, so Enter at the end of a typed sentence is not a pick.
   */
  readonly enterPicks: boolean;
  /** The workspace's GitHub repository (`owner/name`); null when its origin is not on GitHub; undefined while read. */
  readonly repository: string | null | undefined;
  readonly listboxId: string;
  /** What the focused editor announces about the menu it drives. */
  readonly menuAria: SlashMenuAria;
  /** The caret sits after `textBeforeCaret` in the text node `nodeKey`. */
  readonly onEditorTrigger: (textBeforeCaret: string, nodeKey: string) => void;
  /** The caret no longer sits on a `#` search. */
  readonly onTriggerLost: () => void;
  /** Moves the highlight by `step` rows, stopping at the first and last. */
  readonly moveSelection: (step: 1 | -1) => void;
  /** Moves the highlight to a row, for pointer movement over the list. */
  readonly onHighlight: (index: number) => void;
  /** Closes the menu and keeps it closed while the same `#` stays under the caret. */
  readonly onDismiss: () => void;
  /** Asks the repository search again after it failed; the thread's links stay usable meanwhile. */
  readonly onRetry: () => void;
}

function useMenuView({
  isOpen,
  workspaceId,
  threadId,
  query,
}: {
  readonly isOpen: boolean;
  readonly workspaceId: string | null | undefined;
  readonly threadId: string | undefined;
  readonly query: string;
}): { view: PullRequestMenuView | null; repository: string | null | undefined; retry: () => void } {
  const read = useWorkspaceGithubRepository(isOpen ? workspaceId : undefined);
  // A composer with no workspace has no repository to search, which reads the same as a folder not on GitHub.
  const repository = workspaceId ? read : null;
  const links = useWorkspaceStore((state) => (threadId ? state.threads.find((thread) => thread.id === threadId)?.pull_requests : undefined));
  const debounced = useDebouncedQuery(query);
  const search = usePullRequestLinkTargets(
    isOpen && workspaceId && typeof repository === "string" ? { workspaceId, query: debounced } : null,
  );

  const searchStatus = search.status.kind;
  // The debounced query is trimmed, so a query that ends in a space settles on its trimmed text.
  const searchSettled = debounced === query.trim();
  const view = useMemo<PullRequestMenuView | null>(() => {
    if (!isOpen) return null;
    if (repository === undefined) return WAITING_FOR_REPOSITORY;
    // A page for the text before this one may still be on screen while the new one loads, so it is not shown.
    const phase = searchPhase(searchSettled, searchStatus, search.items);
    return pullRequestMenuView({ repository, links: links ?? [], query, search: phase });
  }, [isOpen, repository, links, query, searchSettled, searchStatus, search.items]);

  return { view, repository, retry: search.retry };
}

/**
 * Drives the composer's `#` menu: the open or closed state, the thread's links filtered locally, a debounced
 * repository search with every state, and the highlighted row. The menu lists pull requests of the workspace's
 * repository only, so a pick never needs to name one.
 */
export function usePullRequestMenu({
  workspaceId,
  threadId,
}: {
  readonly workspaceId: string | null | undefined;
  readonly threadId: string | undefined;
}): UsePullRequestMenuReturn {
  const [menu, setMenu] = useState<MenuState>(CLOSED);
  const listboxId = useId();
  const trigger = menu.trigger !== null && anchorId(menu.trigger) !== menu.dismissedAt ? menu.trigger : null;
  const isOpen = trigger !== null;
  const query = trigger?.query ?? "";

  const { view, repository, retry } = useMenuView({ isOpen, workspaceId, threadId, query });

  const rows = useMemo(() => (view ? pullRequestMenuRows(view) : []), [view]);
  const selectedIndex = rows.length === 0 ? 0 : Math.min(menu.highlight, rows.length - 1);
  const listShown = rows.length > 0;
  const enterPicks = enterPicksFor(query, menu.arrowed);

  const onEditorTrigger = useCallback((textBeforeCaret: string, nodeKey: string) => {
    const next = readPullRequestMenuTrigger(nodeKey, textBeforeCaret);
    setMenu((current) => {
      if (next === null) return current === CLOSED ? current : CLOSED;
      if (sameTrigger(current.trigger, next)) return current;
      const dismissedAt = current.dismissedAt === anchorId(next) ? current.dismissedAt : null;
      return { trigger: next, dismissedAt, highlight: 0, arrowed: false };
    });
  }, []);

  const onTriggerLost = useCallback(() => setMenu((current) => (current === CLOSED ? current : CLOSED)), []);

  const onDismiss = useCallback(() => {
    setMenu((current) => (current.trigger ? { ...current, dismissedAt: anchorId(current.trigger) } : current));
  }, []);

  const highlightRow = useCallback((index: number) => setMenu((current) => (current.highlight === index ? current : { ...current, highlight: index })), []);
  const moveSelection = useCallback((step: 1 | -1) => {
    const index = Math.max(0, Math.min(selectedIndex + step, rows.length - 1));
    setMenu((current) => (current.highlight === index && current.arrowed ? current : { ...current, highlight: index, arrowed: true }));
  }, [rows.length, selectedIndex]);

  // A space after a word that nothing answers ends the search, and more words only narrow it, so the menu would only
  // sit there empty. It stays closed like after Escape until the `#` goes.
  if (trigger !== null && endsSearch(query, view) && menu.dismissedAt !== anchorId(trigger)) {
    setMenu({ ...menu, dismissedAt: anchorId(trigger) });
  }

  return {
    isOpen,
    view,
    rows,
    query,
    selectedIndex,
    enterPicks,
    repository,
    listboxId,
    menuAria: {
      expanded: listShown,
      listboxId,
      activeOptionId: listShown ? slashOptionId(listboxId, selectedIndex) : undefined,
    },
    onEditorTrigger,
    onTriggerLost,
    moveSelection,
    onHighlight: highlightRow,
    onDismiss,
    onRetry: retry,
  };
}

/**
 * Routes a navigation key from the editor to an open `#` menu. Tab picks the highlighted row, and Enter does only
 * while `enterPicks` says so; otherwise it closes the menu and is left for the composer, so a sentence that ran on
 * past the menu is sent, not swallowed by whichever row sits first. Escape dismisses, and the arrows move. Returns
 * whether the menu took the key; with no row to pick, Enter and Tab are left to the editor.
 */
export function handlePullRequestMenuKey(
  key: string,
  menu: Pick<UsePullRequestMenuReturn, "rows" | "selectedIndex" | "moveSelection" | "enterPicks" | "onDismiss">,
  onPick: (item: PullRequestMenuItem) => void,
  onEscape: () => void,
): boolean {
  if (key === "Enter" && !menu.enterPicks) {
    menu.onDismiss();
    return false;
  }
  switch (key) {
    case "Enter":
    case "Tab": {
      const item = menu.rows[menu.selectedIndex];
      if (!item) return false;
      onPick(item);
      return true;
    }
    case "Escape":
      onEscape();
      return true;
    case "ArrowDown":
      menu.moveSelection(1);
      return true;
    case "ArrowUp":
      menu.moveSelection(-1);
      return true;
    default:
      return false;
  }
}

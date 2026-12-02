import { useCallback, useId, useMemo, useState } from "react";
import type { PullRequestTarget } from "@mcode/contracts/github";
import type { SlashMenuAria } from "@/components/chat/useSlashCommand";
import { slashOptionId } from "@/components/chat/useSlashCommand";
import { useDebouncedQuery } from "@/features/conversation/composer/execution/targets/useBranchTargets";
import { usePullRequestLinkTargets } from "@/features/conversation/composer/execution/targets/usePullRequestTargets";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useWorkspaceGithubRepository } from "../tokens/workspaceGithubRepositoryStore";
import {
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
}

const CLOSED: MenuState = { trigger: null, dismissedAt: null, highlight: 0 };

function anchorId(trigger: PullRequestMenuTrigger): string {
  return `${trigger.nodeKey}:${trigger.start}`;
}

function sameTrigger(a: PullRequestMenuTrigger | null, b: PullRequestMenuTrigger | null): boolean {
  return a === b || (a !== null && b !== null && a.nodeKey === b.nodeKey && a.start === b.start && a.query === b.query);
}

/** Whether the repository search has rows to show: not while the typed text is ahead of the search or it is running. */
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
  /** The workspace's GitHub repository (`owner/name`); null when its origin is not on GitHub; undefined while read. */
  readonly repository: string | null | undefined;
  readonly listboxId: string;
  /** What the focused editor announces about the menu it drives. */
  readonly menuAria: SlashMenuAria;
  /** The caret sits after `textBeforeCaret` in the text node `nodeKey`. */
  readonly onEditorTrigger: (textBeforeCaret: string, nodeKey: string) => void;
  /** The caret no longer sits on a `#` word. */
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

/** What the menu shows for the typed text: the thread's links filtered locally plus the debounced repository search. */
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
  const searchSettled = debounced === query;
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

  const onEditorTrigger = useCallback((textBeforeCaret: string, nodeKey: string) => {
    const next = readPullRequestMenuTrigger(nodeKey, textBeforeCaret);
    setMenu((current) => {
      if (next === null) return current === CLOSED ? current : CLOSED;
      if (sameTrigger(current.trigger, next)) return current;
      // A `#` elsewhere forgets what Escape closed.
      const dismissedAt = current.dismissedAt === anchorId(next) ? current.dismissedAt : null;
      return { trigger: next, dismissedAt, highlight: 0 };
    });
  }, []);

  const onTriggerLost = useCallback(() => setMenu((current) => (current === CLOSED ? current : CLOSED)), []);

  const onDismiss = useCallback(() => {
    setMenu((current) => (current.trigger ? { ...current, dismissedAt: anchorId(current.trigger) } : current));
  }, []);

  const highlightRow = useCallback((index: number) => setMenu((current) => (current.highlight === index ? current : { ...current, highlight: index })), []);
  const moveSelection = useCallback((step: 1 | -1) => {
    highlightRow(Math.max(0, Math.min(selectedIndex + step, rows.length - 1)));
  }, [highlightRow, rows.length, selectedIndex]);

  return {
    isOpen,
    view,
    rows,
    query,
    selectedIndex,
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
 * Routes a navigation key from the editor to an open `#` menu. Enter and Tab pick the highlighted row, Escape
 * dismisses, and the arrows move. Returns whether the menu took the key; with no row to pick, Enter and Tab are
 * left to the editor.
 */
export function handlePullRequestMenuKey(
  key: string,
  menu: Pick<UsePullRequestMenuReturn, "rows" | "selectedIndex" | "moveSelection">,
  onPick: (item: PullRequestMenuItem) => void,
  onEscape: () => void,
): boolean {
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

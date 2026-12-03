import { Check, CircleDashed, CircleX, Link, Plus } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { PullRequestTarget } from "@mcode/contracts/github";
import type { ThreadPullRequest } from "@mcode/contracts/models/thread-pull-request";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useDebouncedQuery } from "@/features/conversation/composer/execution/targets/useBranchTargets";
import { usePullRequestLinkTargets } from "@/features/conversation/composer/execution/targets/usePullRequestTargets";
import { getPullRequestStateVisual } from "@/lib/pr-status";
import { cn } from "@/lib/utils";
import {
  isOtherRepository,
  linkOutcomeNotice,
  orderSuggestions,
  parseLinkQuery,
  searchTextFor,
  suggestionBlock,
  suggestionLinkUrl,
  type LinkQuery,
  type SuggestionBlock,
} from "./pull-request-link-query";
import { linkPullRequestToThread } from "./thread-link-actions";

/** One pull request the field offers, with why it cannot be picked when it cannot. */
interface Suggestion {
  readonly target: PullRequestTarget;
  readonly block: SuggestionBlock;
  readonly url: string | null;
}

/** What the suggestions area shows for the current text. */
type SuggestionView =
  | { readonly kind: "other-repository"; readonly query: Extract<LinkQuery, { kind: "url" }> }
  | { readonly kind: "loading" }
  | { readonly kind: "failed"; readonly message: string; readonly retry: () => void }
  | { readonly kind: "empty"; readonly query: LinkQuery }
  | { readonly kind: "items"; readonly items: readonly Suggestion[]; readonly settled: boolean };

function useSuggestionView(input: {
  workspaceId: string;
  text: string;
  links: readonly ThreadPullRequest[];
  ownRepository: string | null;
}): SuggestionView {
  const { workspaceId, text, links, ownRepository } = input;
  const other = isOtherRepository(parseLinkQuery(text), ownRepository);
  const searched = useDebouncedQuery(text);
  const targets = usePullRequestLinkTargets(other ? null : { workspaceId, query: searchTextFor(parseLinkQuery(searched)) });
  const { items, status, retry } = targets;
  return useMemo<SuggestionView>(() => {
    const query = parseLinkQuery(text);
    if (isOtherRepository(query, ownRepository)) return { kind: "other-repository", query };
    if (status.kind === "failed" && items.length === 0) {
      return { kind: "failed", message: status.error.message || "Couldn’t search pull requests", retry };
    }
    if (items.length === 0) return status.kind === "loading" ? { kind: "loading" } : { kind: "empty", query };
    const ordered = orderSuggestions(items).map((target) => ({
      target,
      block: suggestionBlock(target, links),
      url: suggestionLinkUrl(target),
    }));
    // While the typed text waits out its debounce, or its page is on the way, the rows still belong to the
    // text before it. They stay on screen so the list does not flash, but Enter and the arrows leave them alone.
    const settled = searched === text.trim() && status.kind !== "loading";
    return { kind: "items", items: ordered, settled };
  }, [text, searched, ownRepository, status, items, retry, links]);
}

function repositoryName(ownRepository: string | null): ReactNode {
  return ownRepository ? <span className="font-mono text-caption text-ink">{ownRepository}</span> : "this repository";
}

function EmptyMessage({ query, ownRepository }: { query: LinkQuery; ownRepository: string | null }) {
  const repository = repositoryName(ownRepository);
  if (query.kind === "number" || query.kind === "url") {
    return <>No pull request <span className="font-mono text-caption text-ink">#{query.number}</span> in {repository}</>;
  }
  if (query.kind === "text") return <>No pull request in {repository} matches “{query.text}”</>;
  return <>No pull requests in {repository}</>;
}

function Notice({ children, role = "status", busy = false }: { children: ReactNode; role?: "status" | "alert"; busy?: boolean }) {
  return (
    <div role={role} aria-busy={busy || undefined} className="flex min-h-9 items-center gap-2 px-2 text-compact text-muted">
      {busy ? <Spinner size={12} aria-hidden /> : <CircleX aria-hidden className="size-3.5 shrink-0" />}
      <span className="min-w-0">{children}</span>
    </div>
  );
}

function optionTail(block: SuggestionBlock, number: number): ReactNode {
  if (block === "linked") {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-caption text-muted">
        <Check aria-hidden className="size-3" />
        Linked
      </span>
    );
  }
  if (block === "number-only") {
    return <span className="shrink-0 whitespace-nowrap text-caption text-muted">Unlink the number-only #{number} first</span>;
  }
  return null;
}

function SuggestionOption({
  suggestion,
  id,
  active,
  onPick,
}: {
  suggestion: Suggestion;
  id: string;
  active: boolean;
  onPick: (suggestion: Suggestion) => void;
}) {
  const { target, block, url } = suggestion;
  const { Icon, color } = getPullRequestStateVisual(target.state);
  const blocked = block !== null || url === null;
  return (
    <button
      type="button"
      role="option"
      id={id}
      tabIndex={-1}
      aria-selected={active}
      aria-disabled={blocked || undefined}
      // The field keeps focus so arrow keys and typing continue after a pointer pick attempt.
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => {
        if (!blocked) onPick(suggestion);
      }}
      className={cn(
        "flex min-h-9 w-full items-center gap-2 rounded-sm px-2 text-left text-compact",
        blocked ? "cursor-default" : "hover:bg-hover",
        active && "bg-hover",
      )}
    >
      <Icon aria-hidden className={cn("size-4 shrink-0", color)} />
      <span className="shrink-0 font-mono text-caption text-muted">#{target.number}</span>
      <span className={cn("text-fade min-w-0 flex-1", blocked ? "text-muted" : "text-ink")}>{target.title}</span>
      {optionTail(block, target.number)}
    </button>
  );
}

function OtherRepositoryOption({ query }: { query: Extract<LinkQuery, { kind: "url" }> }) {
  return (
    <div role="option" aria-selected={false} aria-disabled className="flex min-h-9 w-full items-center gap-1.5 rounded-sm pl-0 pr-2 text-compact">
      <span role="img" aria-label="Unknown pull request state" className="grid w-7 shrink-0 place-items-center text-muted"><CircleDashed aria-hidden className="size-4" /></span>
      <span className="shrink-0 font-mono text-caption text-muted">
        {query.repository} #{query.number}
      </span>
      <span className="min-w-0 flex-1" />
      <span className="shrink-0 whitespace-nowrap text-caption text-muted">Another repository</span>
    </div>
  );
}

interface SuggestionListProps {
  view: SuggestionView;
  listId: string;
  highlighted: string | null;
  ownRepository: string | null;
  onPick: (suggestion: Suggestion) => void;
}

function SuggestionList({ view, listId, highlighted, ownRepository, onPick }: SuggestionListProps) {
  if (view.kind === "loading") return <Notice busy>Searching pull requests</Notice>;
  if (view.kind === "empty") return <Notice><EmptyMessage query={view.query} ownRepository={ownRepository} /></Notice>;
  if (view.kind === "failed") {
    return (
      <Notice role="alert">
        {view.message}{" "}
        <button type="button" className="text-ink underline underline-offset-2" onClick={view.retry}>
          Retry
        </button>
      </Notice>
    );
  }
  return (
    <div role="listbox" id={listId} aria-label="Pull requests">
      {view.kind === "other-repository" ? (
        <OtherRepositoryOption query={view.query} />
      ) : (
        view.items.map((suggestion) => {
          const id = `${listId}-${suggestion.target.number}`;
          return <SuggestionOption key={suggestion.target.number} suggestion={suggestion} id={id} active={id === highlighted} onPick={onPick} />;
        })
      )}
    </div>
  );
}

/** The suggestions the keyboard can pick, in the order the arrow keys walk them. */
function pickable(view: SuggestionView): Suggestion[] {
  if (view.kind !== "items" || !view.settled) return [];
  return view.items.filter((suggestion) => suggestion.block === null && suggestion.url !== null);
}

interface FieldState {
  readonly text: string;
  readonly highlight: number;
  readonly notice: string | null;
  readonly pending: boolean;
}

/** The text the field links when Enter finds nothing to pick: a pasted address goes to the server as it is. */
function pastedUrl(text: string): string | null {
  const query = parseLinkQuery(text);
  return query.kind === "url" ? `https://github.com/${query.repository}/pull/${query.number}` : null;
}

const ARROW_STEP: Readonly<Record<string, number>> = { ArrowDown: 1, ArrowUp: -1 };

function useLinkField(props: LinkFieldProps) {
  const { threadId, links, ownRepository, workspaceId, onClose } = props;
  const [state, setState] = useState<FieldState>({ text: "", highlight: 0, notice: null, pending: false });
  const view = useSuggestionView({ workspaceId, text: state.text, links, ownRepository });
  const choices = pickable(view);
  const active = choices[Math.min(state.highlight, choices.length - 1)] ?? null;

  const submit = async (url: string): Promise<void> => {
    setState((current) => ({ ...current, pending: true, notice: null }));
    try {
      const notice = linkOutcomeNotice(await linkPullRequestToThread(threadId, url));
      if (notice.done) onClose();
      else setState((current) => ({ ...current, pending: false, notice: notice.text }));
    } catch (error) {
      const reason = error instanceof Error && error.message ? error.message : "The server could not be reached.";
      setState((current) => ({ ...current, pending: false, notice: `Couldn’t link: ${reason}` }));
    }
  };

  const move = (step: number): void =>
    setState((current) => ({ ...current, highlight: (current.highlight + step + choices.length) % choices.length }));

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    const step = ARROW_STEP[event.key];
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    } else if (step !== undefined && choices.length > 0) {
      event.preventDefault();
      move(step);
    } else if (event.key === "Enter" && !state.pending) {
      event.preventDefault();
      const url = active?.url ?? pastedUrl(state.text);
      if (url) void submit(url);
    }
  };

  return {
    state,
    view,
    active,
    onKeyDown,
    setText: (text: string) => setState({ text, highlight: 0, notice: null, pending: false }),
    pick: (suggestion: Suggestion) => {
      if (suggestion.url && !state.pending) void submit(suggestion.url);
    },
  };
}

interface LinkFieldProps {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly links: readonly ThreadPullRequest[];
  readonly ownRepository: string | null;
  readonly onClose: () => void;
}

/**
 * The open link field: a combobox that takes `#number`, a title word, or a pasted address, with repository
 * suggestions of every state below it. A refused link says why under the field and leaves the text to edit.
 */
function LinkField(props: LinkFieldProps) {
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const { state, view, active, onKeyDown, setText, pick } = useLinkField(props);
  useEffect(() => inputRef.current?.focus(), []);
  const activeId = active ? `${listId}-${active.target.number}` : null;
  return (
    <>
      <li className="flex h-10 items-center gap-1.5 rounded-lg py-0 pr-2.5 pl-1 text-compact text-ink inset-ring-1 inset-ring-focus">
        <span className="grid w-7 shrink-0 place-items-center">
          <Link aria-hidden className="size-3.5" />
        </span>
        <input
          ref={inputRef}
          value={state.text}
          readOnly={state.pending}
          role="combobox"
          aria-label="Link pull request"
          aria-expanded
          aria-controls={listId}
          aria-activedescendant={activeId ?? undefined}
          aria-busy={state.pending || undefined}
          autoComplete="off"
          spellCheck={false}
          placeholder="#number or pull request link"
          onChange={(event) => setText(event.target.value)}
          onKeyDown={onKeyDown}
          className="h-full min-w-0 flex-1 bg-transparent font-mono text-caption text-ink outline-none placeholder:font-sans placeholder:text-compact placeholder:text-muted"
        />
      </li>
      <li>
        <div className="mt-0.5 rounded-menu bg-panel p-1 shadow-popover inset-ring-1 inset-ring-border">
          {state.notice ? <Notice role="alert">{state.notice}</Notice> : null}
          <SuggestionList view={view} listId={listId} highlighted={activeId} ownRepository={props.ownRepository} onPick={pick} />
        </div>
      </li>
    </>
  );
}

/**
 * The last row of the list: "Link pull request", which turns into the link field in place. Linking goes
 * through `thread.pullRequest.link` as a manual link; the new row appears when the thread's links update.
 */
export function PullRequestLinkRow(props: Omit<LinkFieldProps, "onClose">) {
  const [open, setOpen] = useState(false);
  const addRef = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open) addRef.current?.focus();
    wasOpen.current = open;
  }, [open]);
  if (open) return <LinkField {...props} onClose={() => setOpen(false)} />;
  return (
    <li>
      <Button
        ref={addRef}
        type="button"
        variant="ghost"
        onClick={() => setOpen(true)}
        className="h-10 w-full justify-start gap-1.5 rounded-lg border-0 py-0 pr-2.5 pl-1 text-compact font-normal text-muted hover:text-ink"
      >
        <span className="grid w-7 shrink-0 place-items-center">
          <Plus aria-hidden className="size-3.5" />
        </span>
        <span>Link pull request</span>
      </Button>
    </li>
  );
}

import { RefreshCw, Search, TriangleAlert } from "lucide-react";
import { Fragment, useEffect, useRef, type PointerEvent, type ReactNode } from "react";
import { CAPSULE_DOCK_CLASS, LIST_CLASS } from "@/components/chat/SlashCommandTray";
import { slashOptionId } from "@/components/chat/useSlashCommand";
import { Button } from "@/components/ui/button";
import { SlidingHighlight } from "@/components/ui/sliding-highlight";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { PullRequestStateIcon } from "../tokens/PullRequestStateIcon";
import { PULL_REQUEST_STATE_WORD } from "../tokens/pull-request-token-model";
import type { PullRequestMenuItem, PullRequestMenuView } from "./pull-request-menu-model";

const ROW_CLASS =
  "group/row relative flex h-8 w-full min-w-0 justify-start gap-2 overflow-hidden rounded-full border-0 pr-3 pl-2.5 text-left font-normal hover:bg-transparent [&_svg:not([class*='size-'])]:size-3.5";
const NOTE_CLASS = "flex h-8 items-center gap-2 pr-3 pl-2.5 text-compact text-muted";
const GROUP_LABEL_CLASS = "flex h-7 items-center pr-3 pl-2.5 text-caption leading-5 text-muted";

/** The query's first match in a title, in bold. Digits are a number prefix and highlight there instead. */
function highlightTitle(title: string, query: string): ReactNode {
  const at = query && !/^\d+$/.test(query) ? title.toLowerCase().indexOf(query.toLowerCase()) : -1;
  if (at < 0) return title;
  return (
    <>
      {title.slice(0, at)}
      <b className="font-bold">{title.slice(at, at + query.length)}</b>
      {title.slice(at + query.length)}
    </>
  );
}

function highlightNumber(number: number, query: string): ReactNode {
  const text = String(number);
  if (!query || !/^\d+$/.test(query) || !text.startsWith(query)) return text;
  return (
    <>
      <b className="font-bold">{query}</b>
      {text.slice(query.length)}
    </>
  );
}

function PullRequestRow({
  item,
  id,
  index,
  selected,
  query,
  onPick,
}: {
  item: PullRequestMenuItem;
  id: string;
  index: number;
  selected: boolean;
  query: string;
  onPick: (item: PullRequestMenuItem) => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="compact"
      id={id}
      role="option"
      aria-selected={selected}
      data-index={index}
      // Keep editor focus on press; pick on click, which assistive-tech activation sends without a mousedown.
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => onPick(item)}
      // The sliding highlight is the only fill; a hover fill would show a second highlighted row.
      className={ROW_CLASS}
    >
      <PullRequestStateIcon state={item.state} />
      <span className="w-12 shrink-0 font-mono text-compact text-ink">#{highlightNumber(item.number, query)}</span>
      <span className="min-w-0 flex-1 text-fade text-body-small text-ink">{item.title ? highlightTitle(item.title, query) : null}</span>
      {item.state ? <span className="sr-only">, {PULL_REQUEST_STATE_WORD[item.state]}</span> : null}
    </Button>
  );
}

function Separator() {
  return <div aria-hidden="true" className="mx-2.5 my-1 h-px bg-border" />;
}

function Note({ icon, role = "status", children }: { icon: ReactNode; role?: "status" | "alert"; children: ReactNode }) {
  return (
    <div role={role} aria-live={role === "status" ? "polite" : undefined} className={NOTE_CLASS}>
      {icon}
      {children}
    </div>
  );
}

function Repository({ name }: { name: string | null | undefined }) {
  return name ? <span className="font-mono">{name}</span> : <>this repository</>;
}

/** The one quiet row under the rows: the search is running, it failed, or nothing matched. */
function Tail({
  tail,
  repository,
  query,
  onRetry,
}: {
  tail: "loading" | "failed" | "no-match";
  repository: string | null | undefined;
  query: string;
  onRetry: () => void;
}) {
  if (tail === "loading") {
    return (
      <Note icon={<Spinner size={14} className="text-warning" />}>
        {repository ? <>Searching <Repository name={repository} /></> : "Searching pull requests"}
      </Note>
    );
  }
  if (tail === "failed") {
    return (
      <Note role="alert" icon={<TriangleAlert aria-hidden className="size-3.5 shrink-0" />}>
        <span className="min-w-0">Couldn't search <Repository name={repository} /></span>
        <Button
          type="button"
          variant="ghost"
          size="compact"
          // Same pattern as the slash menu's Retry: keep editor focus on press, act on click for keyboard access.
          onMouseDown={(event) => event.preventDefault()}
          onClick={onRetry}
          className="ml-auto h-6 shrink-0 gap-2 px-2 text-body-small font-medium text-ink hover:bg-selected"
        >
          <RefreshCw aria-hidden className="size-3.5" />
          Retry
        </Button>
      </Note>
    );
  }
  return (
    <Note icon={<Search aria-hidden className="size-3.5 shrink-0" />}>
      <span className="min-w-0">
        No pull requests in <Repository name={repository} />
        {query ? <> match “{query}”</> : null}
      </span>
    </Note>
  );
}

function Rows({
  view,
  listboxId,
  selectedIndex,
  query,
  onPick,
  onPointerMove,
  scrollRef,
}: {
  view: Extract<PullRequestMenuView, { kind: "list" }>;
  listboxId: string;
  selectedIndex: number;
  query: string;
  onPick: (item: PullRequestMenuItem) => void;
  onPointerMove: (event: PointerEvent<HTMLDivElement>) => void;
  scrollRef: React.RefObject<HTMLDivElement | null>;
}) {
  const groups = [
    { label: "This thread", items: view.linked, offset: 0 },
    { label: "Repository", items: view.repository, offset: view.linked.length },
  ].filter((group) => group.items.length > 0);
  return (
    <div ref={scrollRef} id={listboxId} role="listbox" aria-label="Pull requests" className={LIST_CLASS} onPointerMove={onPointerMove}>
      <SlidingHighlight follow="aria-selected" />
      {groups.map((group, groupIndex) => (
        <Fragment key={group.label}>
          {groupIndex > 0 ? <Separator /> : null}
          <div role="group" aria-label={group.label}>
            <div aria-hidden="true" className={GROUP_LABEL_CLASS}>{group.label}</div>
            {group.items.map((item, position) => {
              const index = group.offset + position;
              return (
                <PullRequestRow
                  key={item.number}
                  item={item}
                  id={slashOptionId(listboxId, index)}
                  index={index}
                  selected={index === selectedIndex}
                  query={query}
                  onPick={onPick}
                />
              );
            })}
          </div>
        </Fragment>
      ))}
    </div>
  );
}

/**
 * The composer's `#` menu. It takes the slash menu's place and look, docked above the capsule, and its rows are the
 * slash menu's rows: a state icon, the number, and the title. Under This thread come the thread's own links, then
 * Repository lists what the search found. A running or failed search adds one quiet row and never hides the links.
 */
export function PullRequestMenuTray({
  view,
  listboxId,
  selectedIndex,
  query,
  repository,
  onPick,
  onHighlight,
  onDismiss,
  onRetry,
}: {
  /** Null while the menu is closed. */
  view: PullRequestMenuView | null;
  listboxId: string;
  selectedIndex: number;
  query: string;
  repository: string | null | undefined;
  onPick: (item: PullRequestMenuItem) => void;
  onHighlight: (index: number) => void;
  onDismiss: () => void;
  onRetry: () => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const pointerSelectedIndexRef = useRef<number | null>(null);
  const isOpen = view !== null;

  useEffect(() => {
    if (!isOpen) return;
    // A row the pointer chose is already under the pointer; scrolling it would slide the list away.
    if (pointerSelectedIndexRef.current === selectedIndex) return;
    pointerSelectedIndexRef.current = null;
    scrollRef.current?.querySelector(`[data-index="${selectedIndex}"]`)?.scrollIntoView({ block: "nearest" });
  }, [selectedIndex, isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const handler = (event: MouseEvent) => {
      if (!(event.target as Element).closest("[data-pull-request-menu]")) onDismiss();
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [isOpen, onDismiss]);

  if (view === null) return null;

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    // Chromium can report pointer events when the list scrolls under a still cursor. Only a real move selects.
    const last = lastPointerRef.current;
    lastPointerRef.current = { x: event.clientX, y: event.clientY };
    if (last && last.x === event.clientX && last.y === event.clientY) return;
    const row = (event.target as Element).closest<HTMLElement>("[data-index]");
    const index = row ? Number(row.dataset.index) : Number.NaN;
    if (!Number.isInteger(index) || index === selectedIndex) return;
    pointerSelectedIndexRef.current = index;
    onHighlight(index);
  };

  const hasRows = view.kind === "list" && (view.linked.length > 0 || view.repository.length > 0);
  return (
    // The prototype rounds this menu's top corners at 16px; the slash menu keeps the tray's 14px.
    <div data-pull-request-menu className={cn(CAPSULE_DOCK_CLASS, "rounded-t-[16px] text-body-small")}>
      {view.kind === "no-repository" ? (
        <Note icon={<TriangleAlert aria-hidden className="size-3.5 shrink-0" />}>No GitHub repository in this folder</Note>
      ) : (
        <>
          {hasRows ? (
            <Rows
              view={view}
              listboxId={listboxId}
              selectedIndex={selectedIndex}
              query={query}
              onPick={onPick}
              onPointerMove={onPointerMove}
              scrollRef={scrollRef}
            />
          ) : null}
          {view.tail !== "none" ? (
            <>
              {hasRows ? <Separator /> : null}
              <Tail tail={view.tail} repository={repository} query={query} onRetry={onRetry} />
            </>
          ) : null}
        </>
      )}
    </div>
  );
}

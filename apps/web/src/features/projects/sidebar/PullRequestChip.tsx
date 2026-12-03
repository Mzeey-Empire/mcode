import { createContext, useContext, useRef, useState } from "react";
import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import type { BaseUIEvent } from "@base-ui/react/types";
import type { ThreadPullRequest } from "@mcode/contracts/models/thread-pull-request";
import { MENU_LIST_CLASS } from "@/components/ui/menu-row";
import { POPOVER_FADE_CLASS, POPOVER_SURFACE_CLASS } from "@/components/ui/overlay-surface";
import { openLink } from "@/features/links/open-link";
import { activateThread, openPullRequestListInPanel } from "@/features/pull-requests/panel/open-pull-request-panel";
import { getPullRequestStateVisual } from "@/lib/pr-status";
import { cn } from "@/lib/utils";
import { useHoldThreadMenuOpen } from "./thread-menu";

/** What a chip hands the shared PR list when it becomes the active trigger. */
export interface PullRequestListPayload {
  readonly threadId: string;
  /** The thread's PRs, highest-ranked first. */
  readonly ranked: readonly ThreadPullRequest[];
}

/** The handle that binds every row's chip to the list's one shared PR menu. */
export type PullRequestListHandle = MenuPrimitive.Handle<PullRequestListPayload>;

/** Creates a {@link PullRequestListHandle}. Keep one per list for the life of its chips. */
export const createPullRequestListHandle = (): PullRequestListHandle => MenuPrimitive.createHandle<PullRequestListPayload>();

/** The list's PR menu handle. Null outside a list, where the chip shows without a menu. */
export const PullRequestListHandleContext = createContext<PullRequestListHandle | null>(null);

function stopRowEvent(event: React.SyntheticEvent): void {
  event.stopPropagation();
}

function StateIcon({ pr }: { pr: ThreadPullRequest }) {
  const { Icon, color } = getPullRequestStateVisual(pr.state);
  return <Icon size={12} aria-hidden className={cn("shrink-0", color)} />;
}

const CHIP_BASE_CLASS = "flex h-5 font-mono shrink-0 items-center gap-1 rounded-md px-1 text-caption tabular-nums text-muted outline-none";
const CHIP_CLASS = `${CHIP_BASE_CLASS} transition-colors hover:bg-selected/60 hover:text-ink focus-visible:ring-2 focus-visible:ring-focus/70 data-popup-open:bg-selected/60 hover:underline underline-offset-2`;

function openPullRequest(pr: ThreadPullRequest, threadId: string, event: React.MouseEvent): void {
  event.preventDefault();
  event.stopPropagation();
  if (!pr.url) return;
  // A chip belongs to its own thread, which is not always the open one: select it first so the right panel
  // that opens, and the page the person sees, is that thread's.
  activateThread(threadId);
  openLink({ url: pr.url, threadId, event });
}

// Activating a chip opens a PR or the panel's list, but Base UI's hover rest timer started on the way
// in survives the activation and would open the hover list over what the person just opened. The
// list refuses hover opens from an activated chip until the pointer next enters or leaves it.
const activatedChips = new WeakSet<Element>();

function chipLabel(ranked: readonly ThreadPullRequest[], primary: ThreadPullRequest): string {
  if (ranked.length > 1) return `${ranked.length} pull requests, open list`;
  return primary.url ? `PR #${primary.number}, ${primary.state}` : `PR #${primary.number}, ${primary.state}, no link`;
}

/**
 * The row's PR chip: the top-ranked PR's state icon and number, then `+N` for the rest when
 * several are linked. Pointing at it opens the shared hover list of every PR, and Arrow Down on the
 * focused chip opens it from the keyboard. Activating it (click, Enter, Space) opens a lone PR
 * directly, and with several PRs opens the thread's pull request list in the right panel. A lone PR
 * with no link has nothing to open and no list worth showing, so it renders as the static chip and
 * its label says it has no link, instead of a button that does nothing.
 */
export function PullRequestChip({ threadId, ranked }: { threadId: string; ranked: readonly ThreadPullRequest[] }) {
  const handle = useContext(PullRequestListHandleContext);
  const [primary] = ranked;
  if (!primary) return null;
  const props = {
    "aria-label": chipLabel(ranked, primary),
    "data-testid": `thread-pr-indicator-${threadId}`,
    onPointerDown: stopRowEvent,
    onKeyDown: stopRowEvent,
    onClick: stopRowEvent,
    onDoubleClick: stopRowEvent,
    className: CHIP_CLASS,
  };
  // The top PR leads, then a count of the rest: "+2" beside a number reads as two more, not three.
  const label = <><StateIcon pr={primary} />{primary.number}{ranked.length > 1 ? <span>+{ranked.length - 1}</span> : null}</>;
  const isLone = ranked.length === 1;
  if (!handle) return <span role="img" {...props}>{label}</span>;
  // Nothing to open and no list worth showing, so it must not look or act like a button.
  if (isLone && !primary.url) return <span role="img" {...props} className={CHIP_BASE_CLASS}>{label}</span>;
  const activate = (event: React.MouseEvent) => {
    if (isLone) openPullRequest(primary, threadId, event);
    else {
      event.stopPropagation();
      openPullRequestListInPanel(threadId);
    }
  };
  return (
    // Base UI's safe triangle gives up as soon as the pointer moves slower than 0.1px/ms or pauses
    // 40ms short of the list, even inside the cone, and a steep path to a tall list does both. The
    // close delay lets the pointer finish the trip: entering the list cancels it, and a pointer that
    // settles on another row still closes the list, then the thread card opens.
    <MenuPrimitive.Trigger
      handle={handle}
      payload={{ threadId, ranked }}
      openOnHover
      delay={150}
      closeDelay={PULL_REQUEST_LIST_CLOSE_DELAY_MS}
      {...props}
      // Base UI toggles the list on mousedown, before the click, so the chip skips its handler on both
      // and only the hover (and Arrow Down) open the list.
      onMouseDown={(event: BaseUIEvent<React.MouseEvent>) => event.preventBaseUIHandler()}
      onMouseEnter={(event: React.MouseEvent) => activatedChips.delete(event.currentTarget)}
      onMouseLeave={(event: React.MouseEvent) => activatedChips.delete(event.currentTarget)}
      onClick={(event: BaseUIEvent<React.MouseEvent>) => {
        event.preventBaseUIHandler();
        activatedChips.add(event.currentTarget);
        handle.close();
        activate(event);
      }}
    >
      {label}
    </MenuPrimitive.Trigger>
  );
}

/** The width of the widest `#number` in a list, so every title in it starts on one x. */
export function pullRequestNumberWidth(ranked: readonly ThreadPullRequest[]): string {
  const digits = Math.max(0, ...ranked.map((pr) => String(pr.number).length));
  return `${digits + 1}ch`;
}

/** One PR line: state icon, `#number` in ink, then the title fading at the edge. Shared with the hover card. */
export function PullRequestLine({ pr, numberWidth }: { pr: ThreadPullRequest; numberWidth: string }) {
  return (
    <>
      <StateIcon pr={pr} />
      <span style={{ minWidth: numberWidth }} className="shrink-0 font-mono tabular-nums text-ink">#{pr.number}</span>
      <span className="text-fade min-w-0 flex-1 text-muted">{pr.title ?? ""}</span>
    </>
  );
}

// 300ms still dropped QA's steep path 4 times in 6 in the desktop app; 700ms kept it 12 of 12.
const PULL_REQUEST_LIST_CLOSE_DELAY_MS = 700;

/** The classes of one 24px PR line, in the chip's list and in the hover card alike. */
export const PULL_REQUEST_LINE_CLASS = "flex h-6 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-caption outline-none data-highlighted:bg-selected hover:bg-selected focus-visible:bg-selected";

function PullRequestMenuItem({ pr, threadId, numberWidth }: { pr: ThreadPullRequest; threadId: string; numberWidth: string }) {
  if (!pr.url) {
    return <MenuPrimitive.Item disabled className={cn(PULL_REQUEST_LINE_CLASS, "data-disabled:cursor-default")}><PullRequestLine pr={pr} numberWidth={numberWidth} /></MenuPrimitive.Item>;
  }
  return (
    <MenuPrimitive.LinkItem href={pr.url} closeOnClick onClick={(event) => openPullRequest(pr, threadId, event)} className={PULL_REQUEST_LINE_CLASS}>
      <PullRequestLine pr={pr} numberWidth={numberWidth} />
    </MenuPrimitive.LinkItem>
  );
}

/**
 * The one PR list the sidebar renders. Chips only mount a trigger bound to `handle`, so a row
 * never mounts a menu root. Base UI's hover menu keeps a safe triangle between chip and list,
 * and while the list is open the thread card stays shut so crossing the row does not swap them.
 */
export function PullRequestListMenu({ handle }: { handle: PullRequestListHandle }) {
  const [open, setOpen] = useState(false);
  // A list the pointer opened must not pull focus back to its chip when it closes, or the chip
  // draws a stray focus ring while the pointer is elsewhere. A keyboard-opened list returns focus.
  const openedByHover = useRef(false);
  useHoldThreadMenuOpen(open);
  return (
    <MenuPrimitive.Root
      handle={handle}
      modal={false}
      onOpenChange={(next, details) => {
        if (next && details.reason === "trigger-hover" && details.trigger && activatedChips.has(details.trigger)) {
          details.cancel();
          return;
        }
        if (next) openedByHover.current = details.reason === "trigger-hover";
        setOpen(next);
      }}
    >
      {({ payload }) => <PullRequestListPopup payload={payload} returnFocus={() => !openedByHover.current} />}
    </MenuPrimitive.Root>
  );
}

function PullRequestListPopup({ payload, returnFocus }: { payload: PullRequestListPayload | undefined; returnFocus: () => boolean }) {
  if (!payload) return null;
  const numberWidth = pullRequestNumberWidth(payload.ranked);
  return (
    <MenuPrimitive.Portal>
      <MenuPrimitive.Positioner side="right" align="start" sideOffset={8} className="pointer-events-none isolate z-(--layer-modal) data-anchor-hidden:invisible">
        {/* A hover open focuses the popup itself, which Chromium can match as :focus-visible after typing;
            its PR lines carry the visible focus, so the surface draws no ring. */}
        {/* The list grows to fit its titles from the thread card's width (w-80) up to w-112, never
            past the space beside the sidebar; a title longer than that keeps its line's right-edge fade. */}
        <MenuPrimitive.Popup
          finalFocus={returnFocus}
          className={cn("pointer-events-auto w-max min-w-[min(--spacing(80),var(--available-width))] max-w-[min(--spacing(112),var(--available-width))] max-h-[min(var(--available-height),24rem)] overflow-hidden outline-none", MENU_LIST_CLASS, POPOVER_SURFACE_CLASS, POPOVER_FADE_CLASS)}
        >
          {/* The fade masks only this inner scroller, so the surface and its border stay whole. It
              stays block layout: as a flex column, a long list squeezed its 24px lines instead of scrolling. */}
          <div data-testid="pull-request-list-scroller" className="scroll-fade-y">
            {payload.ranked.map((pr) => <PullRequestMenuItem key={pr.number} pr={pr} threadId={payload.threadId} numberWidth={numberWidth} />)}
          </div>
        </MenuPrimitive.Popup>
      </MenuPrimitive.Positioner>
    </MenuPrimitive.Portal>
  );
}

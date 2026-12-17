import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { isLiveSubagentStatus, type SubagentRosterEntry } from "@mcode/contracts/models/subagent-roster";
import { useNow } from "@/features/subagents/live-duration";
import { useSubagentRoster } from "@/features/subagents/state/subagentRosterStore";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import { cn } from "@/lib/utils";
import { AnimatedCollapsible } from "@/components/ui/animated-collapsible";
import { BackgroundCommandTile } from "./BackgroundCommandTile";
import { memberKey, type StillRunningMember } from "./outlived-work";
import { useSubagentThreadId } from "./subagent-provider";
import { SubagentMoreTile } from "./SubagentMoreTile";
import { SubagentTile } from "./SubagentTile";
import { SubagentGroupHeader } from "./SubagentGroupHeader";
import { hiddenWorkSummary, layoutStillRunning } from "./still-running-layout";
import type { SubagentRosterTarget } from "./types";

/** Props for {@link StillRunning}. */
export interface StillRunningProps {
  /** The turn's outlived work in arrival order; the owner keeps a finished member listed while its tile leaves. */
  readonly members: readonly StillRunningMember[];
  /** The assistant message whose fold header takes focus when no tile can. */
  readonly turnId: string;
  /** Opens the subagent, the same way the log's tiles do. */
  readonly onSubagentSelect?: (id: string, target: SubagentRosterTarget) => void;
}

interface Tile {
  readonly member: StillRunningMember;
  /** Set for an agent; an agent the roster does not hold yet has no tile to draw. */
  readonly entry?: SubagentRosterEntry;
}

function tilesOf(members: readonly StillRunningMember[], entries: readonly SubagentRosterEntry[]): Tile[] {
  return members.flatMap((member): Tile[] => {
    if (member.kind === "command") return [{ member }];
    const entry = entries.find((candidate) => candidate.id === member.id);
    return entry ? [{ member, entry }] : [];
  });
}

const needsYou = (tile: Tile): boolean => tile.entry?.status === "needs-you";

function isRunning(tile: Tile): boolean {
  return tile.member.finishedAt === undefined && (tile.entry === undefined || isLiveSubagentStatus(tile.entry.status));
}

/**
 * Running tiles before finished ones, each keeping its arrival order. A finished tile waits out its hold, and where
 * the view shows only the top of the block (a small window, 200% zoom) a Finished row above a running one hides the work.
 */
function runningFirst(tiles: readonly Tile[]): Tile[] {
  return [...tiles].sort((a, b) => Number(isRunning(b)) - Number(isRunning(a)));
}

/**
 * The agent and command blocks, each running-first. Commands go above agents only when that puts running work first.
 * That is CSS order, not a DOM move: moving the node that holds focus would drop it, and the swap lasts only until the
 * finished agent leaves.
 */
function blocksOf(tiles: readonly Tile[]) {
  const agents = runningFirst(tiles.filter((tile) => tile.member.kind === "agent"));
  const commands = runningFirst(tiles.filter((tile) => tile.member.kind === "command"));
  return { agents, commands, commandsFirst: !agents.some(isRunning) && commands.some(isRunning) };
}

function exitOf(tiles: readonly Tile[]): StillRunningMember["exit"] {
  if (tiles.some((tile) => tile.member.exit === undefined)) return undefined;
  if (tiles.some((tile) => tile.member.exit === "fade")) return "fade";
  return tiles.every((tile) => tile.member.exit === "cut") ? "cut" : "close";
}

/** Whether a row or the section has shut by now: its close beat, a cut, or any exit at all under reduced motion. */
function isClosed(exit: StillRunningMember["exit"], instant: boolean): boolean {
  return exit === "close" || exit === "cut" || (exit !== undefined && instant);
}

function firstButton(tile: HTMLElement): HTMLElement | undefined {
  return tile.querySelector<HTMLElement>("button:not(:disabled)") ?? undefined;
}

function foldHeaderOf(turnId: string): HTMLElement | undefined {
  return [...document.querySelectorAll<HTMLElement>("[data-turn-id]")].find((header) => header.dataset.turnId === turnId);
}

function transcriptViewportOf(tile: HTMLElement): HTMLElement | undefined {
  const viewport = tile.closest<HTMLElement>('[data-testid="transcript-viewport"]');
  if (!viewport) return undefined;
  if (!viewport.hasAttribute("tabindex")) viewport.tabIndex = -1;
  return viewport;
}

/** Keeps focus in the transcript even when virtualization has removed the turn's fold header. */
function moveFocusOff(tiles: readonly HTMLElement[], leaving: HTMLElement, turnId: string): void {
  const at = tiles.indexOf(leaving);
  const stays = (tile: HTMLElement) => tile.dataset.exit === undefined;
  const focusable = (candidates: readonly HTMLElement[]) => candidates.filter(stays).map(firstButton).find((button) => button !== undefined);
  const target = focusable(tiles.slice(at + 1)) ?? focusable(tiles.slice(0, at).reverse()) ?? foldHeaderOf(turnId) ?? transcriptViewportOf(leaving);
  target?.focus();
}

/** Hands focus on before a leaving tile goes inert, because an inert element drops it and the reader would lose their place. */
function leaveFocusBehind(list: HTMLElement, turnId: string): void {
  const tiles = [...list.querySelectorAll<HTMLElement>("[data-tile]")];
  for (const leaving of tiles.filter((tile) => tile.dataset.exit !== undefined && !tile.inert)) {
    if (leaving.contains(document.activeElement)) moveFocusOff(tiles, leaving, turnId);
    leaving.inert = true;
  }
}

const GAP = "pb-1.5";

/**
 * Rows stay a moment after they finish, and each names its own status ("Running" or "Finished"), so the heading
 * speaks for the section and never changes: it is the group of work the answer outlived, up to the moment the group
 * closes. Renaming it once the last row finished showed a new word for the second the section had left.
 */
const HEADING = "Still running";

/**
 * One tile's row. Leaving takes two beats: the tile fades, then its row closes up with its gap, so the tiles
 * below move once. Under reduced motion both happen at the start of the exit, and a cut skips both beats.
 */
function TileRow({ exit, instant, children }: {
  readonly exit: StillRunningMember["exit"];
  readonly instant: boolean;
  readonly children: ReactNode;
}) {
  const closed = isClosed(exit, instant);
  return (
    <div data-tile data-exit={exit}
      className={cn(
        "grid",
        closed ? "grid-rows-[0fr]" : "grid-rows-[1fr]",
        exit !== undefined && "pointer-events-none opacity-0",
        !instant && exit === "fade" && "transition-opacity duration-(--duration-standard) ease-(--ease-standard)",
        !instant && exit === "close" && "transition-[grid-template-rows] duration-(--glide-dur) ease-(--ease-standard)",
      )}>
      <div className="min-h-0 overflow-hidden"><div className={GAP}>{children}</div></div>
    </div>
  );
}

function TileBody({ tile, now, onSelect }: { readonly tile: Tile; readonly now: number; readonly onSelect: StillRunningProps["onSubagentSelect"] }) {
  const { member, entry } = tile;
  if (member.kind === "command") return <BackgroundCommandTile command={member} now={now} />;
  return entry ? <SubagentTile view={{ kind: "resolved", title: entry.title, entry }} now={now} onSelect={onSelect} labelStatus /> : null;
}

function WorkTiles({ tiles, now, instant, onSelect, grouped = false, className }: {
  readonly tiles: readonly Tile[];
  readonly className?: string;
  readonly now: number;
  readonly instant: boolean;
  readonly onSelect: StillRunningProps["onSubagentSelect"];
  readonly grouped?: boolean;
}) {
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const [keyboard, setKeyboard] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const focused = useRef(false);
  const wasGrouped = useRef(grouped);
  useLayoutEffect(() => {
    // Changing between a tile and a group removes the focused control; keep its place in the transcript.
    if (wasGrouped.current !== grouped && focused.current && root.current) firstButton(root.current)?.focus();
    wasGrouped.current = grouped;
  }, [grouped]);
  const { visible, hidden } = layoutStillRunning(tiles, needsYou);
  const expanded = moreOpen && hidden.length > 0;
  const entries = tiles.flatMap((tile) => tile.entry ? [tile.entry] : []);
  const exit = exitOf(tiles);
  return (
    <div ref={root} className={className} onFocusCapture={() => { focused.current = true; }}
      onBlurCapture={(event) => { focused.current = event.currentTarget.contains(event.relatedTarget); }}>
      {grouped && <TileRow exit={exit} instant={instant}>
        <SubagentGroupHeader entries={entries} open={open} now={now} instant={keyboard || instant} panelId={panelId}
          onToggle={(next, fromKeyboard) => { setOpen(next); setKeyboard(fromKeyboard); }} />
      </TileRow>}
      <AnimatedCollapsible open={!grouped || open} instant={!grouped || keyboard || instant}>
        <div id={panelId}>
          {(expanded ? tiles : visible).map((tile) => (
            <TileRow key={memberKey(tile.member)} exit={tile.member.exit} instant={instant}>
              <TileBody tile={tile} now={now} onSelect={onSelect} />
            </TileRow>
          ))}
          {hidden.length > 0 && <div data-tile className={GAP}>
            <SubagentMoreTile summary={hiddenWorkSummary(hidden.map((tile) => tile.member))} open={expanded}
              onToggle={() => setMoreOpen((previous) => !previous)} />
          </div>}
        </div>
      </AnimatedCollapsible>
    </div>
  );
}

/**
 * Work that outlived a settled answer: one agent stays a tile; multiple agents share the stream's collapsed header.
 * Commands keep their tiles. Ended members retain their status until their rows leave and the section closes.
 */
export function StillRunning({ members, turnId, onSubagentSelect }: StillRunningProps) {
  const entries = useSubagentRoster(useSubagentThreadId())?.entries ?? [];
  const instant = usePrefersReducedMotion();
  const tiles = tilesOf(members, entries);
  const now = useNow(tiles.some(isRunning));
  const list = useRef<HTMLDivElement>(null);
  const leaving = tiles.filter((tile) => tile.member.exit !== undefined).map((tile) => memberKey(tile.member)).join(",");
  useLayoutEffect(() => {
    if (list.current) leaveFocusBehind(list.current, turnId);
  }, [leaving, turnId]);
  if (tiles.length === 0) return null;

  const { agents, commands, commandsFirst } = blocksOf(tiles);
  const exit = exitOf(tiles);
  const closing = isClosed(exit, instant);
  return (
    <section aria-label={HEADING}
      className={cn(
        "grid",
        closing ? "mt-0 grid-rows-[0fr]" : "mt-5 grid-rows-[1fr]",
        !instant && exit !== "cut" && "transition-[grid-template-rows,margin-top] duration-(--glide-dur) ease-(--ease-standard)",
      )}>
      <div className="min-h-0 overflow-hidden">
        {/* The block's trailing space sits inside the clipped box. Padding on the clipped box itself would stay
            when the section closes to 0fr, and the transcript would drop that space in one step when it removes the row. */}
        <div className="pb-2">
          <div className="h-6 text-sm leading-6 font-medium text-muted">{HEADING}</div>
          <div ref={list} className="-mb-1.5 flex flex-col items-stretch">
            <WorkTiles tiles={agents} grouped={agents.length > 1} now={now} instant={instant} onSelect={onSubagentSelect} />
            <WorkTiles tiles={commands} now={now} instant={instant} onSelect={onSubagentSelect} className={commandsFirst ? "order-first" : undefined} />
          </div>
        </div>
      </div>
    </section>
  );
}

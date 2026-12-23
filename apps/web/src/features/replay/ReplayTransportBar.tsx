import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Pause, Play, Repeat2, RotateCcw, SkipBack, SkipForward, MoreHorizontal } from "lucide-react";
import type { ReplayCommand, ReplayStatus } from "@mcode/contracts/models/replay";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ContinuousSlider } from "./ContinuousSlider";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuGroupLabel, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useElementWidth } from "@/hooks/useElementWidth";
import { formatReplayTime } from "./replay-state";

type Boundary = NonNullable<ReplayStatus["loop"]>["a"];
const SPEEDS = [0.5, 1, 1.5, 2, 4, 8];

// The bar's padding, four icon buttons, the longest time label, the speed select, the menu button and the gaps
// between them. The bar is measured, not the window, because the sidebar and panels decide how wide it is.
const TRANSPORT_FIXED_PX = 376;
/** The shortest scrubber that is still worth dragging. */
const SCRUBBER_MIN_PX = 80;

/**
 * Whether the scrubber shares the controls' row. It drops to its own row only when it would be squeezed below
 * {@link SCRUBBER_MIN_PX}. A width of 0 is an unmeasured bar and keeps the scrubber inline.
 */
export function scrubberInlineFor(barWidth: number): boolean {
  return barWidth === 0 || barWidth >= TRANSPORT_FIXED_PX + SCRUBBER_MIN_PX;
}

// What Restart and the speed select take off the row, with their gaps, when the menu holds them instead.
const COMPACT_SAVED_PX = 108;

/**
 * Whether Restart and the speed move into the menu. A short window (or 200% zoom) leaves the main column too
 * narrow for the full row plus a scrubber, and a second row for the scrubber costs more height than two small
 * controls are worth. This applies only where it lets the scrubber stay inline; a bar too narrow even then
 * keeps every control and wraps. An unmeasured bar is not compact.
 */
export function compactTransportFor(barWidth: number): boolean {
  return barWidth > 0 && !scrubberInlineFor(barWidth) && barWidth >= TRANSPORT_FIXED_PX - COMPACT_SAVED_PX + SCRUBBER_MIN_PX;
}

function useLoopControls(status: ReplayStatus, send: (command: ReplayCommand) => void) {
  const [markers, setMarkers] = useState<{ a: Boundary | null; b: Boundary | null }>({ a: null, b: null });
  const { a, b } = status.loop ?? markers;
  const validLoop = a !== null && b !== null && a.cursor < b.cursor && a.offsetMs <= b.offsetMs;
  const canMarkB = a !== null && status.cursor > a.cursor && status.offsetMs >= a.offsetMs;
  const markA = () => {
    const next = { cursor: status.cursor, offsetMs: status.offsetMs };
    setMarkers({ a: next, b: b && next.cursor < b.cursor ? b : null });
    if (status.loop) send({ type: "clearLoop" });
  };
  const markB = () => {
    if (!canMarkB) return;
    setMarkers({ a, b: { cursor: status.cursor, offsetMs: status.offsetMs } });
    if (status.loop) send({ type: "clearLoop" });
  };
  const loop = () => {
    if (status.loop) {
      setMarkers(status.loop);
      send({ type: "clearLoop" });
    } else if (validLoop && a && b) {
      send({ type: "setLoop", a, b });
    }
  };
  const range = a ? { a: a.offsetMs, b: b?.offsetMs ?? null } : undefined;
  return { a, b, range, validLoop, canMarkB, markA, markB, loop };
}

/** The dragged-to offset while its preview still applies, otherwise null. */
function previewOffset(preview: { offsetMs: number; generation: number; committedAt: ReplayStatus | null } | null, status: ReplayStatus): number | null {
  if (preview === null || preview.generation !== status.generation) return null;
  return preview.committedAt === null || preview.committedAt === status ? preview.offsetMs : null;
}

function stepCommand(status: ReplayStatus, direction: -1 | 1): ReplayCommand | null {
  if (direction === -1 && (status.cursor === 0 || status.offsetMs === 0)) return null;
  if (direction === 1 && status.cursor >= status.eventCount) return null;
  return { type: "step", direction };
}

function shortcutCommand(key: string, shift: boolean, status: ReplayStatus, offset: number): ReplayCommand | null {
  switch (key) {
    case " ": return { type: status.playing ? "pause" : "play" };
    case "Home": return { type: "restart" };
    case "ArrowLeft":
    case "ArrowRight": {
      const direction = key === "ArrowLeft" ? -1 : 1;
      if (!shift) return stepCommand(status, direction);
      return { type: "seek", offsetMs: Math.max(0, Math.min(status.durationMs, offset + direction * 5_000)) };
    }
    default: return null;
  }
}

function SpeedSelect({ speed, send, pushRight }: { speed: number; send: (command: ReplayCommand) => void; pushRight: boolean }) {
  return <Tooltip><TooltipTrigger render={<span className={pushRight ? "ml-auto" : undefined} />}>
    <Select value={speed} onValueChange={(next) => { if (next !== null) send({ type: "setSpeed", speed: next }); }}>
      <SelectTrigger size="compact" aria-label="Playback speed" className="border-transparent bg-transparent px-2"><SelectValue>{speed}x</SelectValue></SelectTrigger>
      <SelectContent>{SPEEDS.map((option) => <SelectItem key={option} value={option}>{option}x</SelectItem>)}</SelectContent>
    </Select>
  </TooltipTrigger><TooltipContent>Playback speed. Only 1x preserves recorded timing.</TooltipContent></Tooltip>;
}

function Control({ label, children, onClick, disabled, primary = false, pressed }: {
  label: string; children: ReactNode; onClick: () => void; disabled?: boolean; primary?: boolean; pressed?: boolean;
}) {
  return <Tooltip>
    <TooltipTrigger render={<Button type="button" size="icon-compact" variant={primary ? "default" : "ghost"}
      aria-label={label} aria-pressed={pressed} disabled={disabled} onClick={onClick}>{children}</Button>} />
    <TooltipContent>{label}</TooltipContent>
  </Tooltip>;
}

/** What the menu takes over from the row when the bar is {@link compactTransportFor compact}. */
interface CompactControls {
  readonly speed: number;
  readonly restart: () => void;
  readonly setSpeed: (speed: number) => void;
}

/**
 * The compact bar's menu: the loop controls its row has no room for, Restart and the speed when the row is
 * tighter still, and the way back to the recording picker when that is folded away.
 */
function MoreMenu({ loopOn, canMarkB, validLoop, markA, markB, loop, recordingPicker, compact }: {
  loopOn: boolean; canMarkB: boolean; validLoop: boolean; markA: () => void; markB: () => void; loop: () => void;
  recordingPicker: { readonly shown: boolean; readonly toggle: () => void } | undefined;
  compact: CompactControls | null;
}) {
  return (
    <div className="@min-[56rem]/replay:hidden">
      <DropdownMenu><Tooltip><TooltipTrigger render={<DropdownMenuTrigger render={<Button variant="ghost" size="icon-compact" aria-label="More replay controls"><MoreHorizontal aria-hidden /></Button>} />} /><TooltipContent>More replay controls</TooltipContent></Tooltip>
        <DropdownMenuContent align="end">
          {compact && <>
            <DropdownMenuItem label="Restart" shortcut={["Home"]} onClick={compact.restart} />
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuGroupLabel>Playback speed</DropdownMenuGroupLabel>
              {SPEEDS.map((speed) => <DropdownMenuItem key={speed} label={`${speed}x`} description={speed === 1 ? "Recorded timing" : undefined}
                checked={compact.speed === speed} onClick={() => compact.setSpeed(speed)} />)}
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
          </>}
          <DropdownMenuItem label="Set loop start" onClick={markA} />
          <DropdownMenuItem label="Set loop end" disabledReason={canMarkB ? null : "Set A before the current event"} onClick={markB} />
          <DropdownMenuItem label="Toggle loop" disabledReason={validLoop ? null : "Set A and B first"} checked={loopOn} onClick={loop} />
          {recordingPicker && <DropdownMenuItem label={recordingPicker.shown ? "Hide recording picker" : "Switch recording"} onClick={recordingPicker.toggle} />}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/**
 * Playback controls shared by a recording's root and child conversations. `recordingPicker` is offered in the
 * menu while the picker row is folded away, so a narrow window does not lose the way to another recording.
 */
export function ReplayTransportBar({ status, command, recordingPicker }: {
  readonly status: ReplayStatus;
  readonly command: (command: ReplayCommand) => void;
  readonly recordingPicker?: { readonly shown: boolean; readonly toggle: () => void };
}) {
  const barRef = useRef<HTMLDivElement>(null);
  const barWidth = useElementWidth(barRef);
  const compact = compactTransportFor(barWidth);
  const scrubberInline = compact || scrubberInlineFor(barWidth);
  const [preview, setPreview] = useState<{ offsetMs: number; generation: number; committedAt: ReplayStatus | null } | null>(null);
  // A committed seek holds its preview only while the status it was committed against is current,
  // so a failed rebuild (same generation, error status) falls back to the authoritative position.
  const offset = previewOffset(preview, status) ?? status.offsetMs;
  const atStart = stepCommand(status, -1) === null;
  const atEnd = status.cursor >= status.eventCount;
  const deferred = useRef(new Set<() => void>());
  // A command still waiting for its frame has no reader once the bar is gone.
  useEffect(() => {
    const pending = deferred.current;
    return () => {
      for (const cancel of pending) cancel();
      pending.clear();
    };
  }, []);
  const send = (next: ReplayCommand) => {
    // Defer server work until the control's own pressed feedback has painted.
    let timer: number | undefined;
    const cancel = () => {
      cancelAnimationFrame(frame);
      if (timer !== undefined) window.clearTimeout(timer);
      deferred.current.delete(cancel);
    };
    const frame = requestAnimationFrame(() => {
      timer = window.setTimeout(() => {
        deferred.current.delete(cancel);
        command(next);
      }, 0);
    });
    deferred.current.add(cancel);
  };
  const toggle = () => send({ type: status.playing ? "pause" : "play" });
  const step = (direction: -1 | 1) => {
    const next = stepCommand(status, direction);
    if (next) send(next);
  };
  const { a, b, range, validLoop, canMarkB, markA, markB, loop } = useLoopControls(status, send);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target instanceof Element && event.target.closest('[role="slider"], [role="combobox"], [role="menu"]')) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const next = shortcutCommand(event.key, event.shiftKey, status, offset);
    if (!next) return;
    send(next);
    event.preventDefault();
    event.stopPropagation();
  };
  return (
    <div ref={barRef} className="@container/replay border-b border-border bg-background px-3 py-1">
      <div role="toolbar" aria-label="Replay controls" tabIndex={0} onKeyDown={onKeyDown}
        className="flex flex-wrap items-center gap-1 rounded-control text-body-small outline-none focus-visible:outline-2 focus-visible:outline-focus">
        {!compact && <Control label="Restart" onClick={() => send({ type: "restart" })}><RotateCcw aria-hidden /></Control>}
        <Control label="Step back" disabled={atStart} onClick={() => step(-1)}><SkipBack aria-hidden /></Control>
        <Control label={status.playing ? "Pause" : "Play"} primary onClick={toggle}>{status.playing ? <Pause aria-hidden /> : <Play aria-hidden />}</Control>
        <Control label="Step forward" disabled={atEnd} onClick={() => step(1)}><SkipForward aria-hidden /></Control>
        <span className="shrink-0 px-2 font-mono text-caption tabular-nums">{formatReplayTime(offset)} / {formatReplayTime(status.durationMs)}</span>
        <div data-scrubber={scrubberInline ? "inline" : "below"}
          className={cn("px-1", scrubberInline ? "min-w-20 flex-1" : "order-last w-full")}>
          <ContinuousSlider label="Seek replay" value={offset} max={status.durationMs} formatValue={formatReplayTime}
            range={range}
            onValueChange={(value) => setPreview({ offsetMs: value, generation: status.generation, committedAt: null })}
            onValueCommitted={(value) => {
              setPreview({ offsetMs: value, generation: status.generation, committedAt: status });
              send({ type: "seek", offsetMs: value });
            }} />
        </div>
        {!compact && <SpeedSelect speed={status.speed} send={send} pushRight={!scrubberInline} />}
        <div className="hidden items-center @min-[56rem]/replay:flex">
          <Control label="Set loop start" pressed={a !== null} onClick={markA}>A</Control>
          <Control label="Set loop end" pressed={b !== null} disabled={!canMarkB} onClick={markB}>B</Control>
          <Control label="Toggle loop" pressed={status.loop !== null} disabled={!validLoop} onClick={loop}><Repeat2 aria-hidden /></Control>
        </div>
        <MoreMenu loopOn={status.loop !== null} canMarkB={canMarkB} validLoop={validLoop} markA={markA} markB={markB} loop={loop} recordingPicker={recordingPicker}
          compact={compact ? { speed: status.speed, restart: () => send({ type: "restart" }), setSpeed: (speed) => send({ type: "setSpeed", speed }) } : null} />
      </div>
    </div>
  );
}

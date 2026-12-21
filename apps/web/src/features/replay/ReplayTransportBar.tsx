import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Pause, Play, Repeat2, RotateCcw, SkipBack, SkipForward, MoreHorizontal } from "lucide-react";
import type { ReplayCommand, ReplayStatus } from "@mcode/contracts/models/replay";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ContinuousSlider } from "@/components/ui/slider";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { formatReplayTime } from "./replay-state";

type Boundary = NonNullable<ReplayStatus["loop"]>["a"];
const SPEEDS = [0.5, 1, 1.5, 2, 4, 8];

function usePlaybackOffset(status: ReplayStatus): number {
  const [clock, setClock] = useState({ status, offsetMs: status.offsetMs });
  useEffect(() => {
    if (!status.playing) return;
    const receivedAt = performance.now();
    const tick = window.setInterval(() => {
      const end = status.loop?.b.offsetMs ?? status.durationMs;
      const offsetMs = Math.min(end, status.offsetMs + (performance.now() - receivedAt) * status.speed);
      setClock({ status, offsetMs });
    }, 100);
    return () => window.clearInterval(tick);
  }, [status]);
  return clock.status === status ? clock.offsetMs : status.offsetMs;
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

function Control({ label, children, onClick, disabled, primary = false, pressed }: {
  label: string; children: ReactNode; onClick: () => void; disabled?: boolean; primary?: boolean; pressed?: boolean;
}) {
  return <Tooltip>
    <TooltipTrigger render={<Button type="button" size="icon-compact" variant={primary ? "default" : "ghost"}
      aria-label={label} aria-pressed={pressed} disabled={disabled} onClick={onClick}>{children}</Button>} />
    <TooltipContent>{label}</TooltipContent>
  </Tooltip>;
}

/** Playback controls shared by a recording's root and child conversations. */
export function ReplayTransportBar({ status, command }: {
  readonly status: ReplayStatus;
  readonly command: (command: ReplayCommand) => void;
}) {
  const [preview, setPreview] = useState<{ offsetMs: number; generation: number; committedAt: ReplayStatus | null } | null>(null);
  const elapsed = usePlaybackOffset(status);
  // A committed seek holds its preview only while the status it was committed against is current,
  // so a failed rebuild (same generation, error status) falls back to the authoritative position.
  const previewActive = preview !== null && preview.generation === status.generation
    && (preview.committedAt === null || preview.committedAt === status);
  const offset = previewActive ? preview.offsetMs : elapsed;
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
    <div className="@container/replay border-b border-border bg-background px-3 py-1">
      <div role="toolbar" aria-label="Replay controls" tabIndex={0} onKeyDown={onKeyDown}
        className="flex flex-wrap items-center gap-1 rounded-control text-body-small outline-none focus-visible:outline-2 focus-visible:outline-focus">
        <Control label="Restart" onClick={() => send({ type: "restart" })}><RotateCcw aria-hidden /></Control>
        <Control label="Step back" disabled={atStart} onClick={() => step(-1)}><SkipBack aria-hidden /></Control>
        <Control label={status.playing ? "Pause" : "Play"} primary onClick={toggle}>{status.playing ? <Pause aria-hidden /> : <Play aria-hidden />}</Control>
        <Control label="Step forward" disabled={atEnd} onClick={() => step(1)}><SkipForward aria-hidden /></Control>
        {status.error
          ? <span role="alert" className="text-fade min-w-0 flex-1 px-2 text-error">{status.error}</span>
          : <span className="shrink-0 px-2 font-mono text-caption tabular-nums">{formatReplayTime(offset)} / {formatReplayTime(status.durationMs)}</span>}
        <div className="order-last w-full px-1 @min-[56rem]/replay:order-none @min-[56rem]/replay:w-auto @min-[56rem]/replay:min-w-24 @min-[56rem]/replay:flex-1">
          <ContinuousSlider label="Seek replay" value={offset} max={status.durationMs} formatValue={formatReplayTime}
            range={range}
            onValueChange={(value) => setPreview({ offsetMs: value, generation: status.generation, committedAt: null })}
            onValueCommitted={(value) => {
              setPreview({ offsetMs: value, generation: status.generation, committedAt: status });
              send({ type: "seek", offsetMs: value });
            }} />
        </div>
        <Tooltip><TooltipTrigger render={<span className="ml-auto @min-[56rem]/replay:ml-0" />}>
          <Select value={status.speed} onValueChange={(speed) => { if (speed !== null) send({ type: "setSpeed", speed }); }}>
            <SelectTrigger size="compact" aria-label="Playback speed" className="border-transparent bg-transparent px-2"><SelectValue>{status.speed}x</SelectValue></SelectTrigger>
            <SelectContent>{SPEEDS.map((speed) => <SelectItem key={speed} value={speed}>{speed}x</SelectItem>)}</SelectContent>
          </Select>
        </TooltipTrigger><TooltipContent>Playback speed. Only 1x preserves recorded timing.</TooltipContent></Tooltip>
        <div className="hidden items-center @min-[56rem]/replay:flex">
          <Control label="Set loop start" pressed={a !== null} onClick={markA}>A</Control>
          <Control label="Set loop end" pressed={b !== null} disabled={!canMarkB} onClick={markB}>B</Control>
          <Control label="Toggle loop" pressed={status.loop !== null} disabled={!validLoop} onClick={loop}><Repeat2 aria-hidden /></Control>
        </div>
        <div className="@min-[56rem]/replay:hidden">
          <DropdownMenu><Tooltip><TooltipTrigger render={<DropdownMenuTrigger render={<Button variant="ghost" size="icon-compact" aria-label="Loop controls"><MoreHorizontal aria-hidden /></Button>} />} /><TooltipContent>Loop controls</TooltipContent></Tooltip>
            <DropdownMenuContent align="end">
              <DropdownMenuItem label="Set loop start" onClick={markA} />
              <DropdownMenuItem label="Set loop end" disabledReason={canMarkB ? null : "Set A before the current event"} onClick={markB} />
              <DropdownMenuItem label="Toggle loop" disabledReason={validLoop ? null : "Set A and B first"} checked={status.loop !== null} onClick={loop} />
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
    </div>
  );
}

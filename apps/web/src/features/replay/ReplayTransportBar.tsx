import { useEffect, useState, type KeyboardEvent, type ReactNode } from "react";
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
  const [preview, setPreview] = useState<{ offsetMs: number; generation: number } | null>(null);
  const [boundaries, setBoundaries] = useState<{ a: Boundary | null; b: Boundary | null }>(() => ({ a: status.loop?.a ?? null, b: status.loop?.b ?? null }));
  const [elapsed, setElapsed] = useState(status.offsetMs);
  useEffect(() => {
    setElapsed(status.offsetMs);
    if (!status.playing) return;
    const receivedAt = performance.now();
    const tick = window.setInterval(() => {
      const end = status.loop?.b.offsetMs ?? status.durationMs;
      setElapsed(Math.min(end, status.offsetMs + (performance.now() - receivedAt) * status.speed));
    }, 100);
    return () => window.clearInterval(tick);
  }, [status]);
  useEffect(() => {
    if (status.loop) setBoundaries({ a: status.loop.a, b: status.loop.b });
  }, [status.loop]);

  const offset = preview?.generation === status.generation ? preview.offsetMs : elapsed;
  const atStart = status.cursor === 0;
  const atEnd = status.cursor >= status.eventCount;
  const { a, b } = boundaries;
  const validLoop = a !== null && b !== null && a.cursor < b.cursor && a.offsetMs <= b.offsetMs;
  const send = (next: ReplayCommand) => {
    // Defer server work until the control's own pressed feedback has painted.
    requestAnimationFrame(() => window.setTimeout(() => command(next), 0));
  };
  const toggle = () => send({ type: status.playing ? "pause" : "play" });
  const step = (direction: -1 | 1) => {
    if (direction === -1 ? !atStart : !atEnd) send({ type: "step", direction });
  };
  const markA = () => {
    const next = { cursor: status.cursor, offsetMs: status.offsetMs };
    setBoundaries({ a: next, b: b && next.cursor < b.cursor ? b : null });
    if (status.loop) send({ type: "clearLoop" });
  };
  const markB = () => {
    if (!a || status.cursor <= a.cursor || status.offsetMs < a.offsetMs) return;
    setBoundaries({ a, b: { cursor: status.cursor, offsetMs: status.offsetMs } });
    if (status.loop) send({ type: "clearLoop" });
  };
  const loop = () => {
    if (status.loop) send({ type: "clearLoop" });
    else if (validLoop && a && b) send({ type: "setLoop", a, b });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target instanceof Element && event.target.closest('[role="slider"], [role="combobox"], [role="menu"]')) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    switch (event.key) {
      case " ": toggle(); break;
      case "ArrowLeft":
      case "ArrowRight": {
        const direction = event.key === "ArrowLeft" ? -1 : 1;
        if (event.shiftKey) send({ type: "seek", offsetMs: Math.max(0, Math.min(status.durationMs, offset + direction * 5_000)) });
        else step(direction);
        break;
      }
      case "Home": send({ type: "restart" }); break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
  };
  const canMarkB = a !== null && status.cursor > a.cursor && status.offsetMs >= a.offsetMs;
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
            range={a ? { a: a.offsetMs, b: b?.offsetMs ?? null } : undefined}
            onValueChange={(value) => setPreview({ offsetMs: value, generation: status.generation })}
            onValueCommitted={(value) => { send({ type: "seek", offsetMs: value }); }} />
        </div>
        <Tooltip><TooltipTrigger render={<span className="ml-auto @min-[56rem]/replay:ml-0" />}>
          <Select value={status.speed} onValueChange={(speed) => { if (speed !== null) send({ type: "setSpeed", speed }); }}>
            <SelectTrigger size="compact" aria-label="Playback speed" className="border-transparent bg-transparent px-2"><SelectValue>{status.speed}x</SelectValue></SelectTrigger>
            <SelectContent>{SPEEDS.map((speed) => <SelectItem key={speed} value={speed}>{speed}x</SelectItem>)}</SelectContent>
          </Select>
        </TooltipTrigger><TooltipContent>Playback speed</TooltipContent></Tooltip>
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

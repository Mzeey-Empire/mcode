import { type TransitionEvent, useId, useRef, useState } from "react";
import { Terminal } from "lucide-react";
import { AnimatedCollapsible } from "@/components/ui/animated-collapsible";
import { CopyButton } from "@/components/ui/copy-button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { formatDuration } from "@/lib/time";
import { cn } from "@/lib/utils";
import type { ToolCall } from "@/transport/types";
import {
  FailedWord,
  NarrativeToolRow,
  NarrativeToolRowDetail,
  NarrativeToolRowMeta,
  ToolClock,
  type NarrativeToolRowDisclosure,
  type RowExpansion,
  useRowExpansion,
} from "./NarrativeToolRow";
import { ToolOutputTruncationNotice } from "./ToolOutputTruncationNotice";
import { extractNarrativeCommand } from "./extract-narrative-command";

interface ShellToolCallRowProps {
  /** Shell invocation rendered as a nested narrative row. */
  toolCall: ToolCall;
  /** Transcript-owned open state, so the transcript survives row unmounts. */
  expansion?: RowExpansion;
  /** A child row of a step: it fills the rail and keeps its result in the right column. */
  child?: boolean;
}

/** Formats a completed tool duration in words, such as `1m 5s`; sub-second runs show none. */
function formatToolDuration(durationMs: number | undefined): string | null {
  if (durationMs == null || !Number.isFinite(durationMs) || durationMs < 1000) return null;
  return formatDuration(Math.round(durationMs / 1000));
}

interface ShellToolCallStatus {
  label: string;
  running: boolean;
  duration: string | null;
  /** How a call that did not succeed ended; the row shows "failed" in the error colour. */
  outcome: "failed" | "cancelled" | null;
}

function isShellCallCancelled(toolCall: ToolCall): boolean {
  return toolCall.isCancelled === true || (!toolCall.isComplete && toolCall.isError);
}

function isShellCallRunning(toolCall: ToolCall, isCancelled: boolean): boolean {
  return !toolCall.isComplete && !toolCall.isError && !isCancelled;
}

/** The exit code only when the record holds one; nothing stands in for a missing one. */
function shellExitCode(toolCall: ToolCall): number | null {
  return typeof toolCall.exitCode === "number" && Number.isInteger(toolCall.exitCode) ? toolCall.exitCode : null;
}

function unstartedCommandStatus(toolCall: ToolCall): ShellToolCallStatus | null {
  if (toolCall.status === "denied") {
    return { label: "Denied command", running: false, duration: null, outcome: null };
  }
  if (!toolCall.isComplete && (toolCall.status === "queued" || toolCall.status === "waiting")) {
    return {
      label: toolCall.status === "waiting" ? "Waiting for approval" : "Queued command",
      running: false, duration: null, outcome: null,
    };
  }
  return null;
}

function shellToolCallStatus(toolCall: ToolCall): ShellToolCallStatus {
  const unstarted = unstartedCommandStatus(toolCall);
  if (unstarted) return unstarted;
  const isCancelled = isShellCallCancelled(toolCall);
  const running = isShellCallRunning(toolCall, isCancelled);
  return {
    label: running ? "Running command" : "Ran command",
    running,
    duration: toolCall.isComplete ? formatToolDuration(toolCall.durationMs) : null,
    outcome: isCancelled ? "cancelled" : toolCall.isError ? "failed" : null,
  };
}

/** Result and time: the clock while it runs, then "failed" or "cancelled" and the duration the record holds. */
function ShellMeta({ toolCall, status }: { toolCall: ToolCall; status: ShellToolCallStatus }) {
  if (status.running) return <ToolClock startedAt={toolCall.startedAt} />;
  return (
    <>
      {status.outcome === "failed" ? <FailedWord /> : status.outcome ? <NarrativeToolRowMeta>{status.outcome}</NarrativeToolRowMeta> : null}
      {status.duration ? <NarrativeToolRowMeta>{status.duration}</NarrativeToolRowMeta> : null}
    </>
  );
}

function ShellToolCallHeader({ toolCall, command, detail, status, disclosure, child }: {
  toolCall: ToolCall;
  command: string;
  detail: string;
  status: ShellToolCallStatus;
  disclosure: NarrativeToolRowDisclosure;
  child: boolean;
}) {
  const meta = <ShellMeta toolCall={toolCall} status={status} />;
  return (
    <NarrativeToolRow
      icon={Terminal}
      label={status.label}
      running={status.running}
      disclosure={disclosure}
      child={child}
      trailing={child ? meta : undefined}
    >
      <NarrativeToolRowDetail kind="command" fullText={command || undefined}>{detail}</NarrativeToolRowDetail>
      {child ? null : meta}
    </NarrativeToolRow>
  );
}

/** Command, output and, only when the record holds one, the exit code, in one tinted mono block. */
function ShellToolCallTranscript({ command, toolCall, panelId }: {
  command: string;
  toolCall: ToolCall;
  panelId: string;
}) {
  const exitCode = shellExitCode(toolCall);
  return (
    <section
      id={panelId}
      aria-label="Shell output"
      className="mt-1 min-w-0 max-w-full overflow-hidden rounded-lg bg-hover/25"
    >
      {command && (
        <div className="group/copy relative flex min-w-0 items-start gap-2 px-3 py-2 pr-12 font-mono text-xs leading-5">
          <span aria-hidden="true" className="select-none text-muted/70">$</span>
          <code className="min-w-0 flex-1 whitespace-pre-wrap break-words font-mono text-xs leading-5 text-ink [overflow-wrap:anywhere]">
            {command}
          </code>
          <CopyButton text={command} label="Copy command" className="absolute right-2 top-1 text-muted opacity-0 group-hover/copy:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100" />
        </div>
      )}

      {toolCall.outputTruncated === true && (
        <div className="px-3 py-2">
          <ToolOutputTruncationNotice toolCall={toolCall} />
        </div>
      )}

      {toolCall.output && (
        <div className="group/copy relative min-w-0">
          <ScrollArea horizontalScrollbar className="max-h-64 min-w-0" viewportClassName="max-h-64" viewportProps={{ "aria-label": "Command output", tabIndex: 0 }}>
            <pre className="w-max min-w-full whitespace-pre px-3 py-2 pr-12 font-mono text-xs leading-5 text-muted">
              {toolCall.output}
            </pre>
          </ScrollArea>
          <CopyButton text={toolCall.output} label="Copy output" className="absolute right-3 top-1 bg-hover-solid text-muted opacity-0 group-hover/copy:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100" />
        </div>
      )}

      {exitCode !== null && (
        <footer className={cn("px-3 py-2 text-right font-mono text-xs", exitCode === 0 ? "text-muted" : "text-status-label-error")}>
          exit code {exitCode}
        </footer>
      )}
    </section>
  );
}

/** Defers unmounting an open transcript until its collapse animation completes. */
function useCollapsibleTranscriptPresence(open: boolean, instant: boolean) {
  const mounted = useRef(open);
  const [, rerender] = useState(0);
  const reducedMotion = typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (open) mounted.current = true;
  else if (reducedMotion || instant) mounted.current = false;

  return {
    present: mounted.current,
    onTransitionEnd(event: TransitionEvent<HTMLDivElement>) {
      if (open || event.target !== event.currentTarget || event.propertyName !== "grid-template-rows") return;
      mounted.current = false;
      rerender((generation) => generation + 1);
    },
  };
}

/** Renders a shell call that reveals a terminal-style command transcript on click. */
export function ShellToolCallRow({ toolCall, expansion, child = false }: ShellToolCallRowProps) {
  const { open, onToggle } = useRowExpansion(expansion);
  const [instant, setInstant] = useState(false);
  const panelId = useId();
  const command = extractNarrativeCommand(toolCall);
  const detail = command.replace(/\s+/g, " ").trim() || "Output";
  const status = shellToolCallStatus(toolCall);
  const transcript = useCollapsibleTranscriptPresence(open, instant);

  return (
    <div className="min-w-0 max-w-full">
      <ShellToolCallHeader
        toolCall={toolCall}
        command={command}
        detail={detail}
        status={status}
        child={child}
        disclosure={{
          open,
          onToggle: (keyboard) => {
            setInstant(keyboard === true);
            onToggle(keyboard);
          },
          controlsId: transcript.present ? panelId : undefined,
        }}
      />

      <AnimatedCollapsible open={open} instant={instant} onTransitionEnd={transcript.onTransitionEnd}>
        {transcript.present && <ShellToolCallTranscript command={command} toolCall={toolCall} panelId={panelId} />}
      </AnimatedCollapsible>
    </div>
  );
}

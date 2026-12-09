import { useEffect, useRef, type ReactNode } from "react";
import { Pencil, SquareTerminal } from "lucide-react";
import type { ThreadStartup } from "@mcode/contracts/thread-startup";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

/** Props for the 04b setup output card under the live setup step. */
export interface StartupSetupOutputProps {
  /** First script line of each launched startup action, echoed as `$` commands. */
  readonly commands: readonly string[];
  /** Startup transcript; only setup-phase output feeds the tail. */
  readonly transcript: ThreadStartup["transcript"];
  /** Start of the current setup attempt. Retry keeps the transcript, so earlier attempts' output is dropped. */
  readonly since?: string;
  readonly onOpenTerminal?: () => void;
  readonly onEditScript?: () => void;
}

const LINE_CLASS = "font-mono text-caption leading-5";

/** Splits streamed setup chunks into display lines, dropping the trailing partial newline. */
function setupOutputLines(transcript: ThreadStartup["transcript"], since: string): string[] {
  const text = transcript.filter((entry) => entry.phase === "setup" && entry.createdAt >= since).map((entry) => entry.content).join("");
  return text.split(/\r?\n/).filter((line, index, lines) => line.length > 0 || index < lines.length - 1);
}

function CardIconButton({ label, onClick, children }: { readonly label: string; readonly onClick: () => void; readonly children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={(
          <button
            type="button"
            aria-label={label}
            onClick={onClick}
            className="flex size-6 items-center justify-center rounded-sm text-muted transition-colors hover:bg-hover hover:text-ink focus-visible:bg-hover focus-visible:text-ink"
          >
            {children}
          </button>
        )}
      />
      <TooltipContent side="top" className="text-caption">{label}</TooltipContent>
    </Tooltip>
  );
}

/** Renders the startup commands and a bounded, following tail of their output. */
export function StartupSetupOutput({ commands, transcript, since = "", onOpenTerminal, onEditScript }: StartupSetupOutputProps) {
  const output = setupOutputLines(transcript, since);
  const logRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const log = logRef.current;
    if (log) log.scrollTop = log.scrollHeight;
  }, [transcript, since]);
  return (
    <div data-testid="startup-setup-output" className="w-full max-w-[56rem] overflow-clip rounded-md border border-border bg-panel">
      <div className="flex h-10 items-center gap-0.5 border-b border-border pl-3 pr-2">
        <div className="min-w-0 flex-1">
          {commands.map((line, index) => <div key={index} className={cn(LINE_CLASS, "text-fade text-ink")}>$ {line}</div>)}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {onOpenTerminal ? <CardIconButton label="Open terminal" onClick={onOpenTerminal}><SquareTerminal size={14} aria-hidden /></CardIconButton> : null}
          {onEditScript ? <CardIconButton label="Edit script" onClick={onEditScript}><Pencil size={14} aria-hidden /></CardIconButton> : null}
        </div>
      </div>
      <div ref={logRef} role="log" aria-label="Setup output" className="max-h-[16rem] overflow-y-auto px-3 py-2.5">
        {output.map((line, index) => (
          <div key={index} className={cn(LINE_CLASS, "shrink-0 whitespace-pre-wrap break-words", line.startsWith("$ ") ? "text-ink" : "text-muted")}>
            {line || " "}
          </div>
        ))}
      </div>
    </div>
  );
}

import { Children, useId, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { IconComponent } from "@/components/chat/tool-renderers/constants";
import { useNow, useStamp } from "@/features/subagents/live-duration";
import { formatDuration } from "@/lib/time";
import { cn } from "@/lib/utils";

/** Open state for a row whose owner keeps it across unmounts. */
export interface RowExpansion {
  readonly open: boolean;
  /** `instant` is true for a keyboard toggle, which skips the open motion. */
  readonly onToggle: (instant?: boolean) => void;
}

/** Uses the owner's expansion when given, otherwise row-local state. */
export function useRowExpansion(owned?: RowExpansion): RowExpansion {
  const [localOpen, setLocalOpen] = useState(false);
  return owned ?? { open: localOpen, onToggle: () => setLocalOpen((current) => !current) };
}

/** Click target for a row that discloses more below it. */
export interface NarrativeToolRowDisclosure {
  readonly open: boolean;
  /** `instant` is true for a keyboard toggle, which skips the open motion. */
  readonly onToggle: (instant?: boolean) => void;
  readonly controlsId?: string;
}

interface NarrativeToolRowProps {
  icon: IconComponent;
  label: ReactNode;
  /** Detail and meta segments, in reading order, after the label. */
  children?: ReactNode;
  /** Omitted for rows that have nothing to disclose. */
  disclosure?: NarrativeToolRowDisclosure;
  /** Ink and a spinner while the call runs; muted with its kind icon once settled. */
  running?: boolean;
  /** Result, diff and time of a child row, kept in one right-hand column. */
  trailing?: ReactNode;
  /** A child row fills the line and reserves the chevron's slot, so the right column lines up. */
  child?: boolean;
  /** A row that annotates the work, such as a thought or a continuation, reads in the work fold's muted small type so it never outranks the fold above it. */
  quiet?: boolean;
}

// min-h, not h: a label alone wraps at a narrow width, and a fixed height would clip both its lines at the row's edges.
const ROW_CLASS = "-mx-2 flex min-h-6 min-w-0 max-w-full items-center gap-2 overflow-hidden rounded-sm px-2 text-left";
const SUMMARY_ROW_CLASS = `${ROW_CLASS} w-fit`;
const CHILD_ROW_CLASS = `${ROW_CLASS} w-full`;

/**
 * A label alone may wrap, and its mark then belongs beside the first line, not centred between two. The label's 2px of
 * vertical padding makes one line 24px, the row's minimum, and the mark's 5px puts its middle on that line's middle.
 */
const FIRST_LINE_MARK_CLASS = "self-start mt-[5px]";

/** Icon or spinner, label, detail and the right-hand column of one row. */
function RowContent({ icon: Icon, label, children, running, trailing, quiet }: Pick<NarrativeToolRowProps, "icon" | "label" | "children" | "running" | "trailing" | "quiet">) {
  const tone = running ? "text-ink" : "text-muted";
  // Null and false children count as none, so a row with nothing after its label keeps the label unclipped.
  const hasDetail = Children.toArray(children).length > 0;
  return (
    <>
      {running
        ? <Spinner size={14} className={cn("text-ink", !hasDetail && FIRST_LINE_MARK_CLASS)} />
        : <Icon className={cn("size-3.5 shrink-0 text-muted", !hasDetail && FIRST_LINE_MARK_CLASS)} aria-hidden="true" />}
      {/* A detail after the label gives way first, but a long tool name still fades so the chevron stays in the row. A label alone may shrink so its parts can fade. */}
      <span className={cn(hasDetail ? "max-w-[60%] shrink-0 text-fade" : "flex min-w-0 py-0.5", "text-body-small", quiet ? "text-muted" : tone)}>{label}</span>
      {children}
      {trailing ? <span className="ml-auto flex shrink-0 items-baseline gap-2 pl-3 font-mono text-xs tabular-nums text-muted">{trailing}</span> : null}
    </>
  );
}

function DisclosureRow({ disclosure, rowClass, children }: {
  disclosure: NarrativeToolRowDisclosure;
  rowClass: string;
  children: ReactNode;
}) {
  const [instant, setInstant] = useState(false);
  return (
    <button
      type="button"
      onClick={(event) => {
        const keyboard = event.detail === 0;
        setInstant(keyboard);
        disclosure.onToggle(keyboard);
      }}
      aria-expanded={disclosure.open}
      aria-controls={disclosure.controlsId}
      className={cn(rowClass, "transition-colors duration-(--duration-fast) ease-(--ease-standard) hover:bg-hover motion-reduce:transition-none")}
    >
      {children}
      <ChevronRight
        className={cn(
          "size-3.5 shrink-0 text-muted transition-transform duration-(--duration-standard) ease-(--ease-standard) motion-reduce:transition-none",
          instant && "transition-none",
          disclosure.open && "rotate-90",
        )}
        aria-hidden="true"
      />
    </button>
  );
}

/**
 * One collapsed narrative row: icon, label, optional detail and meta, and a
 * chevron when the row discloses more. Rows never open themselves; only the
 * user's click toggles them. A click opens with the shared 180ms motion; a
 * keyboard activation (`detail === 0`) and reduced motion open instantly.
 */
export function NarrativeToolRow({ icon, label, children, disclosure, running = false, trailing, child = false, quiet = false }: NarrativeToolRowProps) {
  const rowClass = child ? CHILD_ROW_CLASS : SUMMARY_ROW_CLASS;
  const content = <RowContent icon={icon} label={label} running={running} trailing={trailing} quiet={quiet}>{children}</RowContent>;
  if (disclosure) return <DisclosureRow disclosure={disclosure} rowClass={rowClass}>{content}</DisclosureRow>;
  return (
    <div className={rowClass}>
      {content}
      {child ? <span className="size-3.5 shrink-0" aria-hidden="true" /> : null}
    </div>
  );
}

type TooltipState = "unmounted" | "open" | "closed";

/**
 * A file path, command, or short prose description after the row label. It
 * fades out at the row edge, and hovering reveals `fullText` in a tooltip that
 * mounts on first hover so long transcripts do not pay for one tooltip per row.
 */
export function NarrativeToolRowDetail({ kind, children, fullText }: {
  kind: "file" | "command" | "prose";
  children: string;
  fullText?: string;
}) {
  const tooltipId = useId();
  const [tooltipState, setTooltipState] = useState<TooltipState>("unmounted");
  const tone = kind === "command" ? "font-mono text-code text-ink" : kind === "file" ? "font-mono text-xs text-muted" : "text-xs text-muted";
  const trigger = (
    <span
      className={`min-w-0 text-fade whitespace-nowrap ${tone}`}
      onPointerEnter={() => setTooltipState("open")}
      onPointerLeave={() => setTooltipState("closed")}
    >
      {children}
    </span>
  );
  const tooltipText = fullText ?? children;
  if (!tooltipText || tooltipState === "unmounted") return trigger;
  return (
    <Tooltip
      open={tooltipState === "open"}
      onOpenChange={(open) => setTooltipState(open ? "open" : "closed")}
      triggerId={tooltipId}
    >
      <TooltipTrigger id={tooltipId} render={trigger} />
      <TooltipContent>{tooltipText}</TooltipContent>
    </Tooltip>
  );
}

/** Duration or outcome, such as `2s` or `3s`. */
export function NarrativeToolRowMeta({ children }: { children: ReactNode }) {
  return <span className="shrink-0 font-mono text-xs tabular-nums text-muted">{children}</span>;
}

/**
 * The ticking clock of a running call. It stays blank until the first whole
 * second, so a quick call never flashes "0s", and it is blank without a start
 * time, because the record is the only source of one.
 */
export function ToolClock({ startedAt }: { startedAt: number | undefined }) {
  const now = useNow(startedAt !== undefined);
  const stamp = useStamp();
  const seconds = startedAt === undefined ? 0 : Math.floor((now - stamp(startedAt)) / 1000);
  return seconds >= 1 ? <NarrativeToolRowMeta>{formatDuration(seconds)}</NarrativeToolRowMeta> : null;
}

/** The word "failed" in the error colour, the only mark a failure gets. */
export function FailedWord({ children = "failed" }: { children?: ReactNode }) {
  return <span className="font-semibold text-status-label-error">{children}</span>;
}

import { useId } from "react";
import { cn } from "@/lib/utils";
import { FOOTER_ROW_CLASS, MovingStatus } from "./MoveDialogFooter";
import type { CopyProgress } from "./new-project-run";

/** Whole percent copied. It rounds down, so 100 means every byte is across and not only nearly all of them. */
function copiedPercent({ copiedBytes, totalBytes }: CopyProgress): number {
  if (totalBytes === 0 || copiedBytes >= totalBytes) return 100;
  return Math.floor((copiedBytes / totalBytes) * 100);
}

interface CopyProgressStatusProps {
  readonly progress: CopyProgress;
  /** The drive the files are going to, such as "D:", or null when the destination does not name one. */
  readonly drive: string | null;
}

/**
 * What the dialog footer says while files are copied to another drive: where they are going, a bar that fills the
 * space between, and the whole percentage. At 100% the files are across and only the thread is left to move, so it
 * hands over to the same status every move ends with. It draws exactly the progress it is given and nothing between
 * two frames, so a long copy repaints only when the server reports more bytes.
 */
export function CopyProgressStatus({ progress, drive }: CopyProgressStatusProps) {
  const labelId = useId();
  const percent = copiedPercent(progress);
  if (percent === 100) return <MovingStatus />;
  return (
    <div className={cn(FOOTER_ROW_CLASS, "gap-2")}>
      <span id={labelId} className="shrink-0 text-body-small text-muted">{drive === null ? "Copying files" : `Copying to ${drive}`}</span>
      {/* The control border, not the hairline: the hairline is within 1.1:1 of the footer in both themes. */}
      <div
        role="progressbar"
        aria-labelledby={labelId}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-valuetext={`${percent}%`}
        className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-control-border"
      >
        <div className="h-full rounded-full bg-ink" style={{ width: `${percent}%` }} />
      </div>
      <span aria-hidden className="shrink-0 text-body-small text-ink tabular-nums">{percent}%</span>
    </div>
  );
}

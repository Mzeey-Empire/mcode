import { DialogFooter } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import type { CopyProgress } from "./new-project-run";

/** Whole percent copied. It rounds down, so 100 means every byte is across and not only nearly all of them. */
function copiedPercent({ copiedBytes, totalBytes }: CopyProgress): number {
  if (totalBytes === 0 || copiedBytes >= totalBytes) return 100;
  return Math.floor((copiedBytes / totalBytes) * 100);
}

interface CopyProgressFooterProps {
  readonly progress: CopyProgress;
  /** The drive the files are going to, such as "D:", or null when the destination does not name one. */
  readonly drive: string | null;
}

/**
 * The dialog footer while files are copied to another drive: a 2px line along its top edge shows how far the copy
 * has got, and the note says where it is going and the percentage. At 100% the files are across and only the
 * thread is left to move, so the note says that instead of repeating a full line. It draws exactly the progress it
 * is given and nothing between two frames, so a long copy repaints only when the server reports more bytes.
 */
export function CopyProgressFooter({ progress, drive }: CopyProgressFooterProps) {
  const percent = copiedPercent(progress);
  return (
    <DialogFooter className="relative sm:justify-start">
      <div
        role="progressbar"
        aria-label="Copying files"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-valuetext={`${percent}%`}
        className="absolute inset-x-0 -top-px h-0.5"
      >
        <div className="h-full bg-ink" style={{ width: `${percent}%` }} />
      </div>
      {percent === 100 ? (
        <p className="flex items-center gap-2 text-body-small text-ink">
          <Spinner size={12} className="text-muted" />
          Moving the thread
        </p>
      ) : (
        <p className="text-body-small text-ink">
          {drive === null ? "Copying files" : `Copying to ${drive}`} <span className="font-code tabular-nums text-muted">{percent}%</span>
        </p>
      )}
    </DialogFooter>
  );
}

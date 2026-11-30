import { DialogFooter } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";

/** The step every move ends with, whether or not files were copied first: the thread itself is being moved. */
export function MovingStatus() {
  return (
    <p className="flex items-center gap-2 text-body-small text-ink">
      <Spinner size={16} className="text-muted" />
      Moving the thread
    </p>
  );
}

/**
 * The dialog footer while a move runs. It offers no buttons, because the dialog cannot be dismissed mid-move and a
 * button that only looks pressable is worse than none.
 */
export function MovingStatusFooter() {
  return (
    <DialogFooter className="sm:justify-start">
      <MovingStatus />
    </DialogFooter>
  );
}

import { useRef, type KeyboardEvent, type PointerEvent } from "react";

/** Pixels one arrow-key press on a focused seam moves the edge. */
export const RESIZE_SEAM_STEP = 8;

const KEY_DIRECTIONS: Partial<Record<string, -1 | 1>> = { ArrowLeft: -1, ArrowRight: 1 };

/** Props for {@link ResizeSeam}. */
export interface ResizeSeamProps {
  /** Accessible name, such as "Resize sidebar". */
  label: string;
  /** Current width in px of the pane the seam sits on the right edge of. */
  width: number;
  min: number;
  /** Widest the pane may be. */
  max: number;
  /** Receives the width the drag or key asks for. The owner clamps it, so the seam never decides the limits. */
  onWidthChange: (width: number) => void;
  /** Called on a double-click, to return the pane to its default width. */
  onReset?: () => void;
  testId?: string;
}

/**
 * The right edge of a pane the user can resize: drag it or use Left and Right arrows. Sits inside the pane's
 * positioned frame. The sidebar and the pull request file tree share it so both resize the same way.
 */
export function ResizeSeam({ label, width, min, max, onWidthChange, onReset, testId }: ResizeSeamProps) {
  const dragOriginRef = useRef<{ pointerX: number; width: number } | null>(null);

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragOriginRef.current = { pointerX: event.clientX, width };
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const origin = dragOriginRef.current;
    if (!origin) return;
    onWidthChange(origin.width + event.clientX - origin.pointerX);
  };

  const endDrag = () => {
    dragOriginRef.current = null;
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const direction = KEY_DIRECTIONS[event.key];
    if (direction === undefined) return;
    event.preventDefault();
    onWidthChange(width + direction * RESIZE_SEAM_STEP);
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={width}
      tabIndex={0}
      data-testid={testId}
      className="group absolute inset-y-0 right-0 z-(--layer-sticky) flex w-2 cursor-col-resize touch-none justify-end focus:outline-none"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={onReset}
      onKeyDown={handleKeyDown}
    >
      <span
        aria-hidden
        className="pointer-events-none w-px bg-border/45 transition-colors group-hover:w-0.5 group-hover:bg-focus group-focus-visible:w-0.5 group-focus-visible:bg-focus dark:bg-border dark:group-hover:bg-focus dark:group-focus-visible:bg-focus"
      />
    </div>
  );
}

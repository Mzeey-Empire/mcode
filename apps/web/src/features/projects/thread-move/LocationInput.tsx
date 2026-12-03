import { useCallback, useEffect, useLayoutEffect, useRef, type ComponentProps } from "react";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

/** Whether the input's text is wider than its box, so part of it is scrolled out of sight. */
export function overflowsInline({ scrollWidth, clientWidth }: Pick<HTMLElement, "scrollWidth" | "clientWidth">): boolean {
  return scrollWidth > clientWidth;
}

/**
 * A path field that shows the end of a long path, the folder name, while it is not being edited. A fade on the left
 * edge shows that more path is hidden there. The fade is toggled on the DOM, not through state, because it depends
 * on layout that only exists after paint and a render per resize would repaint the dialog for it.
 */
export function LocationInput({ className, value, onFocus, onBlur, ...props }: ComponentProps<typeof Input>) {
  const inputRef = useRef<HTMLInputElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);

  const showEnd = useCallback(() => {
    const input = inputRef.current;
    const frame = frameRef.current;
    // While the user edits, the browser keeps the caret in view and a scroll to the end would fight it.
    if (!input || !frame || document.activeElement === input) return;
    input.scrollLeft = input.scrollWidth;
    frame.toggleAttribute("data-clipped", overflowsInline(input));
  }, []);

  useLayoutEffect(showEnd, [value, showEnd]);
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const observer = new ResizeObserver(showEnd);
    observer.observe(frame);
    return () => observer.disconnect();
  }, [showEnd]);

  return (
    <div ref={frameRef} className="relative min-w-0 flex-1">
      <Input
        {...props}
        ref={inputRef}
        value={value}
        className={cn("font-code text-caption", className)}
        onFocus={(event) => {
          onFocus?.(event);
          frameRef.current?.removeAttribute("data-clipped");
        }}
        onBlur={(event) => {
          onBlur?.(event);
          showEnd();
        }}
      />
      {/* 24px, as every fade in the app. It sits inside the border and shows only while the path is clipped and unfocused. */}
      <span
        aria-hidden
        data-testid="location-fade"
        className="pointer-events-none absolute inset-y-px left-px hidden w-6 rounded-l-control bg-linear-to-r from-field to-transparent [[data-clipped]>&]:block"
      />
    </div>
  );
}

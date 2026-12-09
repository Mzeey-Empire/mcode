import { Slider as SliderPrimitive } from "@base-ui/react/slider";
import { useState } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";

import { cn } from "@/lib/utils";

/** A continuous value with local preview and a single committed pointer or keyboard change. */
export function ContinuousSlider({ value, max, label, formatValue, onValueChange, onValueCommitted, range }: {
  readonly value: number;
  readonly max: number;
  readonly label: string;
  readonly formatValue: (value: number) => string;
  readonly onValueChange: (value: number) => void;
  readonly onValueCommitted: (value: number) => void;
  readonly range?: { readonly a: number; readonly b: number | null };
}) {
  const [hover, setHover] = useState<number | null>(null);
  const percent = (offset: number) => `${max > 0 ? offset / max * 100 : 0}%`;
  return (
    <SliderPrimitive.Root value={value} min={0} max={Math.max(1, max)} step={1} disabled={max === 0}
      onValueChange={(next) => { if (typeof next === "number") onValueChange(next); }}
      onValueCommitted={(next) => { if (typeof next === "number") onValueCommitted(next); }}
      className="w-full touch-none select-none">
      <Tooltip open={hover !== null}>
        <TooltipTrigger render={<div onPointerLeave={() => setHover(null)} onPointerMove={(event) => {
          const bounds = event.currentTarget.getBoundingClientRect();
          if (bounds.width > 0) setHover(Math.max(0, Math.min(max, (event.clientX - bounds.left) / bounds.width * max)));
        }} />}>
          <SliderPrimitive.Control data-slot="slider-control" className="flex h-8 w-full cursor-pointer items-center">
            <SliderPrimitive.Track className="relative h-1.5 w-full rounded-full bg-selected">
              <SliderPrimitive.Indicator className="absolute h-full rounded-full bg-muted" />
              {range && <>
                {range.b !== null && <span aria-hidden className="pointer-events-none absolute inset-y-0 bg-primary/25" style={{ left: percent(range.a), width: percent(range.b - range.a) }} />}
                <span aria-hidden className="pointer-events-none absolute -inset-y-1 w-px bg-ink" style={{ left: percent(range.a) }} />
                {range.b !== null && <span aria-hidden className="pointer-events-none absolute -inset-y-1 w-px bg-ink" style={{ left: percent(range.b) }} />}
              </>}
              <SliderPrimitive.Thumb aria-label={label} getAriaValueText={(_formatted, next) => formatValue(next)}
                className="size-3 rounded-full bg-ink outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus" />
            </SliderPrimitive.Track>
          </SliderPrimitive.Control>
        </TooltipTrigger>
        <TooltipContent className="font-mono tabular-nums">{formatValue(hover ?? value)}</TooltipContent>
      </Tooltip>
    </SliderPrimitive.Root>
  );
}

/** Props for {@link SteppedSlider}. */
export interface SteppedSliderProps {
  /** Index of the selected stop, from 0 to `stops - 1`, or -1 when no stop matches. */
  readonly value: number;
  /** Number of stops on the ladder, at least 2; one dot is drawn per stop. */
  readonly stops: number;
  readonly "aria-label": string;
  /** Spoken name of a stop, such as "High", in place of its index. */
  readonly getStopLabel: (index: number) => string;
  readonly onValueChange: (index: number) => void;
  readonly className?: string;
}

// Base UI places the thumb with `inset-inline-start` and the fill is sized with `width`, so
// transitioning both makes the thumb glide onto a stop instead of teleporting there.
const SNAP_MOTION_CLASS =
  "transition-[inset-inline-start,width] duration-(--duration-fast) ease-(--ease-standard) motion-reduce:transition-none";

function stopPercent(index: number, stops: number): number {
  return stops > 1 ? (index / (stops - 1)) * 100 : 0;
}

/**
 * A discrete slider for ordered levels such as reasoning effort. The thumb is edge-aligned so it
 * never overhangs the track, and the stop dots sit in a rail inset by half a thumb so each dot
 * lands under the thumb's centre at that stop.
 */
export function SteppedSlider({
  value,
  stops,
  "aria-label": ariaLabel,
  getStopLabel,
  onValueChange,
  className,
}: SteppedSliderProps) {
  const thumbStartFraction = Math.max(0, stopPercent(value, stops)) / 100;

  return (
    <SliderPrimitive.Root
      value={value}
      min={0}
      max={stops - 1}
      step={1}
      thumbAlignment="edge"
      onValueChange={(next) => {
        if (typeof next === "number" && next !== value) onValueChange(next);
      }}
      className={cn(
        "group/slider flex w-full touch-none select-none items-center [--slider-thumb-size:2rem]",
        className,
      )}
      data-slot="slider"
    >
      <SliderPrimitive.Control className="flex w-full cursor-pointer items-center py-[3px]">
        <SliderPrimitive.Track className="relative h-5 w-full rounded-full bg-selected dark:bg-control-border/30">
          {/* Base UI's Indicator ends at the thumb's centre, leaving the knob's right half outside the tint. This fill
              ends at the thumb's right edge instead, so the tint wraps the knob with the same 3px it is inset by. */}
          <span
            aria-hidden="true"
            className={cn("absolute inset-y-0 left-0 rounded-full bg-primary/26", SNAP_MOTION_CLASS)}
            style={{
              width: `calc((100% - var(--slider-thumb-size)) * ${thumbStartFraction} + var(--slider-thumb-size))`,
            }}
          />
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 left-[calc(var(--slider-thumb-size)/2)] right-[calc(var(--slider-thumb-size)/2)]"
          >
            {Array.from({ length: stops }, (_, index) => (
              <span
                key={index}
                className={cn(
                  "absolute top-1/2 size-1 -translate-x-1/2 -translate-y-1/2 rounded-full",
                  index <= value ? "bg-primary/70" : "bg-muted/55",
                )}
                style={{ left: `${stopPercent(index, stops)}%` }}
              />
            ))}
          </span>
          <SliderPrimitive.Thumb
            aria-label={ariaLabel}
            // Base UI clamps an unmatched -1 to the first stop; the controlled value keeps the real label.
            getAriaValueText={() => getStopLabel(value)}
            className={cn("group/thumb size-(--slider-thumb-size) rounded-full outline-none", SNAP_MOTION_CLASS)}
          >
            {/* The Thumb spans the track's height so it stays edge-aligned; the visible knob is a smaller disc
                inset 3px inside it. Press feedback scales this disc, not the Thumb: Base UI measures the Thumb's
                box to place it, so scaling the Thumb would shift it off its stop. The focus ring goes on the disc
                too, because `outline-none` on the Thumb sets the outline style every later outline width reads. */}
            <span
              aria-hidden="true"
              className="m-[3px] block size-3.5 rounded-full bg-primary transition-transform duration-(--duration-fast) ease-(--ease-standard) group-active/slider:scale-105 group-has-focus-visible/thumb:outline-2 group-has-focus-visible/thumb:outline-offset-2 group-has-focus-visible/thumb:outline-focus motion-reduce:transition-none"
            />
          </SliderPrimitive.Thumb>
        </SliderPrimitive.Track>
      </SliderPrimitive.Control>
    </SliderPrimitive.Root>
  );
}

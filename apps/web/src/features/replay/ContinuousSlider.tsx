import { Slider as SliderPrimitive } from "@base-ui/react/slider";
import { useState } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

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

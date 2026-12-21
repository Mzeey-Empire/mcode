import { useCallback, useId, useMemo, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";

import { tokenizeSearch, matchesAllTokens } from "@/lib/searchTokens";
import { Button } from "@/components/ui/button";
import { PICKER_PANEL_CLASS, Picker, type PickerRow } from "@/components/ui/picker";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

/** One choice in a {@link SettingsSelectPicker}. */
export interface SettingsPickOption {
  /** Saved value. The empty string is a real choice, such as "Auto" or "Off". */
  readonly value: string;
  readonly label: string;
  /** What the option stands for right now, such as the app "Auto" resolves to; muted after the label as "· detail". */
  readonly detail?: string;
  /** Shown as the row's muted tag when the options span more than one group, e.g. the model family. */
  readonly group?: string;
  readonly disabled?: boolean;
  /** Drawn before the label on its row, and on the trigger when chosen. */
  readonly icon?: ReactNode;
  /** Why a disabled option is unavailable. Ignored on enabled options. */
  readonly title?: string;
}

interface SettingsSelectPickerProps {
  readonly value: string;
  readonly onChange: (next: string) => void;
  readonly options: readonly SettingsPickOption[];
  /** Trigger text when no option carries the current value. */
  readonly emptyTriggerLabel?: string;
  readonly searchPlaceholder?: string;
  readonly disabled?: boolean;
  /** Shows "Loading…" on the trigger and blocks opening while the catalog loads. */
  readonly loading?: boolean;
  readonly align?: "start" | "center" | "end";
  readonly "data-testid"?: string;
  /** Names the trigger when its text is only the value, such as a profile picker in a search result. */
  readonly "aria-label"?: string;
}

/** A tag that repeats on every row says nothing, so groups show only when there are at least two. */
function hasSeveralGroups(options: readonly SettingsPickOption[]): boolean {
  return new Set(options.map((o) => o.group)).size > 1;
}

function toRow(option: SettingsPickOption, showGroup: boolean): PickerRow {
  return {
    key: option.value,
    name: option.label,
    icon: option.icon,
    tag: option.detail ?? (showGroup ? option.group : undefined),
    disabled: option.disabled,
    disabledReason: option.disabled ? option.title : undefined,
  };
}

/** Prefers an enabled match so a value listed twice (catalog and stale saved row) shows the live label. */
function findSelected(options: readonly SettingsPickOption[], value: string): SettingsPickOption | undefined {
  return options.find((o) => o.value === value && !o.disabled) ?? options.find((o) => o.value === value);
}

function TriggerLabel({ selected, text, ready }: { readonly selected?: SettingsPickOption; readonly text: string; readonly ready: boolean }) {
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2">
      {ready && selected?.icon != null ? (
        <span aria-hidden className="flex size-4 shrink-0 items-center justify-center text-muted [&_svg]:size-[1.4rem]">
          {selected.icon}
        </span>
      ) : null}
      <span className="min-w-0 flex-1 text-fade text-left">
        {text}
        {ready && selected?.detail ? <span className="text-muted"> · {selected.detail}</span> : null}
      </span>
    </span>
  );
}

/**
 * Lists up to this long fit on screen at once, so a search field would take more room than the list it filters.
 * The count is of all options, never of the filtered ones, so a search that narrows a long list keeps its field.
 */
const SEARCH_MIN_OPTIONS = 8;

/** The borderless pill both triggers wear, so a short list and a searchable one look alike in a row. */
const PILL_TRIGGER_CLASS =
  // At 900px and narrower a picker may wrap under its label; the negative margin lines its text up with the label's.
  "max-w-[28rem] justify-between gap-1.5 rounded-full pr-2 pl-3 font-normal hover:bg-hover data-popup-open:bg-hover max-[901px]:-ml-3";

/**
 * Settings select for a fixed option set. A short list opens as a plain menu; a longer one opens a
 * searchable {@link Picker}, matching every whitespace-separated token against the label, value and group.
 */
export function SettingsSelectPicker(props: SettingsSelectPickerProps) {
  return props.options.length < SEARCH_MIN_OPTIONS ? <MenuSelect {...props} /> : <SearchableSelect {...props} />;
}

/** The label, and the detail the choice stands for, drawn on a trigger and on a menu row. */
function OptionText({ option }: { readonly option: SettingsPickOption }) {
  return (
    <>
      {option.label}
      {option.detail ? <span className="text-muted"> · {option.detail}</span> : null}
    </>
  );
}

function MenuSelect({
  value,
  onChange,
  options,
  emptyTriggerLabel = "Choose…",
  disabled,
  loading,
  align = "end",
  "data-testid": testId,
  "aria-label": ariaLabel,
}: SettingsSelectPickerProps) {
  const selected = findSelected(options, value);
  const showGroup = hasSeveralGroups(options);
  return (
    <Select
      value={value}
      onValueChange={(next) => {
        if (typeof next === "string") onChange(next);
      }}
      disabled={disabled || loading}
    >
      <SelectTrigger
        size="compact"
        data-testid={testId}
        aria-label={ariaLabel}
        // Base UI marks the empty-string choice, such as Auto, as a placeholder; here it is a real value, so it keeps ink.
        className={cn(PILL_TRIGGER_CLASS, "w-auto border-0 bg-transparent shadow-none data-placeholder:text-ink disabled:bg-transparent")}
      >
        <TriggerLabel
          selected={selected}
          text={loading ? "Loading…" : (selected?.label ?? (value || emptyTriggerLabel))}
          ready={!loading}
        />
      </SelectTrigger>
      {/* Opens below the trigger instead of over it, so the row's own value never peeks out from behind the menu. */}
      <SelectContent
        side="bottom"
        align={align}
        alignItemWithTrigger={false}
        className="w-max min-w-(--anchor-width) max-w-[min(92vw,28rem)]"
      >
        {options.map((option) => (
          <MenuSelectItem key={option.value} option={option} showGroup={showGroup} />
        ))}
      </SelectContent>
    </Select>
  );
}

/** One row of a {@link MenuSelect}; a disabled one stays listed and says why on hover. */
function MenuSelectItem({ option, showGroup }: { readonly option: SettingsPickOption; readonly showGroup: boolean }) {
  const reasonId = useId();
  const reason = option.disabled ? option.title : undefined;
  const tag = option.detail ? undefined : showGroup ? option.group : undefined;
  const item = (
    <SelectItem
      value={option.value}
      disabled={option.disabled}
      aria-describedby={reason ? reasonId : undefined}
      // A disabled row keeps pointer events so hovering it still shows why it is unavailable.
      className="data-disabled:pointer-events-auto data-disabled:cursor-default"
    >
      {option.icon != null ? (
        <span aria-hidden className="flex size-4 shrink-0 items-center justify-center text-muted [&_svg]:size-[1.4rem]">
          {option.icon}
        </span>
      ) : null}
      <span className="min-w-0">
        <OptionText option={option} />
      </span>
      {tag ? <span className="text-caption text-muted">{tag}</span> : null}
      {reason ? <span id={reasonId} hidden>{reason}</span> : null}
    </SelectItem>
  );
  if (!reason) return item;
  return (
    <Tooltip>
      <TooltipTrigger render={item} />
      <TooltipContent side="right">{reason}</TooltipContent>
    </Tooltip>
  );
}

function SearchableSelect({
  value,
  onChange,
  options,
  emptyTriggerLabel = "Choose…",
  searchPlaceholder = "Search",
  disabled,
  loading,
  align = "end",
  "data-testid": testId,
  "aria-label": ariaLabel,
}: SettingsSelectPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const selected = findSelected(options, value);
  const showGroup = hasSeveralGroups(options);
  const renderRow = useCallback((option: SettingsPickOption) => toRow(option, showGroup), [showGroup]);

  const filtered = useMemo(() => {
    const tokens = tokenizeSearch(query);
    return options.filter((o) => matchesAllTokens([o.label, o.value, o.group ?? "", o.detail ?? ""], tokens));
  }, [options, query]);

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) setQuery("");
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="compact"
            disabled={disabled || loading}
            data-testid={testId}
            aria-label={ariaLabel}
            className={PILL_TRIGGER_CLASS}
          >
            <TriggerLabel
              selected={selected}
              text={loading ? "Loading…" : (selected?.label ?? (value || emptyTriggerLabel))}
              ready={!loading}
            />
            <ChevronDown aria-hidden className="size-4 shrink-0 text-muted" />
          </Button>
        }
      />
      <PopoverContent align={align} side="bottom" sideOffset={4} className={PICKER_PANEL_CLASS}>
        <Picker
          query={query}
          onQueryChange={setQuery}
          searchPlaceholder={searchPlaceholder}
          items={filtered}
          total={null}
          status="ready"
          selectedKey={value}
          renderItem={renderRow}
          onSelect={(option) => {
            onChange(option.value);
            handleOpenChange(false);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

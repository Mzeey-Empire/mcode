// apps/web/src/components/chat/FileTagPopup.tsx
import { useRef, useEffect, useCallback, useMemo, useState, memo } from "react";
import { compileQuery } from "@/lib/fuzzy-match";
import { cn } from "@/lib/utils";
import type { MentionSuggestion } from "./useFileAutocomplete";
import { ComposerOverlaySurface } from "./ComposerOverlaySurface";
import { EntityIcon } from "./EntityToken";
import { HighlightedText, mentionPositions, type RowPositions } from "./match-highlight";
import { Button } from "@/components/ui/button";

const ITEM_HEIGHT = 36;
const VISIBLE_ITEMS = 8;

/** Options for the useFileTagPopup keyboard-navigation hook. */
interface FileTagPopupOptions {
  items: MentionSuggestion[];
  query: string;
  isOpen: boolean;
  onSelect: (item: MentionSuggestion) => void;
  onDismiss: () => void;
}

/** Props for the FileTagPopup display component. */
interface FileTagPopupProps {
  items: MentionSuggestion[];
  isOpen: boolean;
  onSelect: (item: MentionSuggestion) => void;
  /** Ref forwarded from useFileTagPopup, used by the parent for focus management. */
  listRef: React.RefObject<HTMLDivElement | null>;
  /** Controlled selection index driven by useFileTagPopup state. */
  selectedIndex: number;
  /** The text typed after "@"; the letters of each row's name, path or description that matched it are set in semibold. */
  query?: string;
  /** Viewport rect the popup opens above. The popup renders nothing until it is known. */
  anchorRect?: DOMRect | null;
  /** Compact annotation treatment; colours follow the app theme. */
  tone?: "default" | "dark";
  /** Extra class names for border/positioning overrides that don't belong in tone. */
  className?: string;
  /** Whether the popup occupies the full composer width or a compact preview-bubble width. */
  presentation?: "composer" | "compact";
}

/** Split a file path into directory + filename for styled rendering. */
function splitPath(path: string): { dir: string; name: string } {
  const lastSlash = path.lastIndexOf("/");
  if (lastSlash === -1) return { dir: "", name: path };
  return { dir: path.slice(0, lastSlash + 1), name: path.slice(lastSlash + 1) };
}

function getSuggestionRowClass(isDark: boolean, selected: boolean): string {
  const selectionClass = isDark
    ? selected ? "bg-selected text-ink" : "hover:bg-hover hover:text-ink"
    : selected ? "bg-selected text-ink" : "hover:bg-selected hover:text-ink focus-visible:bg-selected focus-visible:text-ink focus-visible:outline-none";
  return cn("group h-auto w-full justify-start gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors duration-100", isDark && "focus-visible:outline-none", selectionClass);
}

function SuggestionRowIcon({ item, isFile, isDark }: { item: MentionSuggestion; isFile: boolean; isDark: boolean }) {
  return <span className={cn("flex size-6 shrink-0 items-center justify-center rounded-md ring-1 ring-inset", isDark ? "bg-hover text-muted ring-border" : "bg-hover/65 text-muted ring-border/60")}><EntityIcon kind={item.kind} filePath={isFile ? item.path : undefined} size={14} className="flex items-center justify-center" /></span>;
}

function AgentSuggestionRowText({ item, name, matchedLetters, isDark }: { item: Extract<MentionSuggestion, { kind: "agent" }>; name: string; matchedLetters: RowPositions; isDark: boolean }) {
  return <span className="flex min-w-0 flex-1 items-baseline gap-1 overflow-hidden"><span className={cn("min-w-0 shrink text-fade font-medium", isDark ? "text-ink" : "")}><HighlightedText text={name} positions={matchedLetters.name} /></span>{item.description ? <span className={cn("min-w-12 flex-1 text-fade", isDark ? "text-muted group-hover:text-muted group-aria-selected:text-muted" : "text-muted group-hover:text-ink/70 group-focus-visible:text-ink/70 group-aria-selected:text-ink/70")}><HighlightedText text={item.description} positions={matchedLetters.description} /></span> : null}</span>;
}

/** `matchedLetters` index the whole shown text, `dir` then `name`. */
function FileSuggestionRowText({ dir, name, matchedLetters, isDark }: { dir: string; name: string; matchedLetters: readonly number[]; isDark: boolean }) {
  return <span className="min-w-0 flex-1 text-fade"><span className={cn(isDark ? "text-muted group-hover:text-muted group-aria-selected:text-muted" : "text-muted group-hover:text-ink/70 group-focus-visible:text-ink/70 group-aria-selected:text-ink/70")}><HighlightedText text={dir} positions={matchedLetters} /></span><span className={cn("font-medium", isDark ? "text-ink" : "")}><HighlightedText text={name} positions={matchedLetters} offset={dir.length} /></span></span>;
}

/** Hook for keyboard navigation within the file tag popup. */
export function useFileTagPopup({
  items,
  query,
  isOpen,
  onSelect,
  onDismiss,
}: FileTagPopupOptions) {
  const listRef = useRef<HTMLDivElement>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);
  // Mirror of selectedIndex read by event handlers to avoid stale closure
  // when Enter/Tab fires in the same synchronous batch as a preceding Arrow key.
  const selectedIndexRef = useRef(0);
  const selectedItemIdRef = useRef(items[0]?.id);
  const previousQueryRef = useRef(query);
  // The query an arrow key last moved the highlight for; Enter only picks a spaced query's row once it is this one.
  const arrowQueryRef = useRef<string | null>(null);

  // Preserve the active item while an open picker reconciles catalog changes.
  useEffect(() => {
    const queryChanged = previousQueryRef.current !== query;
    previousQueryRef.current = query;
    if (queryChanged) arrowQueryRef.current = null;
    const retainedIndex = queryChanged
      ? -1
      : items.findIndex((item) => item.id === selectedItemIdRef.current);
    const nextIndex = retainedIndex >= 0 ? retainedIndex : 0;
    setSelectedIndex(nextIndex);
    selectedIndexRef.current = nextIndex;
    selectedItemIdRef.current = items[nextIndex]?.id;
  }, [items, query]);

  const moveHighlight = useCallback(
    (key: "ArrowDown" | "ArrowUp") => {
      arrowQueryRef.current = query;
      setSelectedIndex((prev) => {
        const next = key === "ArrowDown" ? Math.min(prev + 1, items.length - 1) : Math.max(prev - 1, 0);
        selectedIndexRef.current = next;
        selectedItemIdRef.current = items[next]?.id;
        return next;
      });
    },
    [items, query],
  );

  /** Picks the highlighted row for Enter or Tab; false when Enter is left to the composer. */
  const pickHighlighted = useCallback(
    (key: "Enter" | "Tab"): boolean => {
      // Once the query holds a space, a sentence may have run on past the menu: Enter then closes it and goes to the
      // composer, unless the user chose a row with the arrow keys.
      if (key === "Enter" && /\s/.test(query) && arrowQueryRef.current !== query) {
        onDismiss();
        return false;
      }
      // Read from ref so we get the value set by a preceding Arrow key in
      // the same synchronous event batch, not the stale closure snapshot.
      const selected = items[selectedIndexRef.current];
      if (selected) onSelect(selected);
      return true;
    },
    [items, onDismiss, onSelect, query],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent): boolean => {
      if (!isOpen) return false;
      // With no row showing, Escape is still the way out: the popup is open and holds the keys until it is closed.
      if (e.key === "Escape") {
        e.preventDefault();
        onDismiss();
        return true;
      }
      if (items.length === 0) return false;

      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        moveHighlight(e.key);
        return true;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        const picked = pickHighlighted(e.key);
        if (picked) e.preventDefault();
        return picked;
      }
      return false;
    },
    [isOpen, items.length, moveHighlight, onDismiss, pickHighlighted],
  );

  return { handleKeyDown, listRef, selectedIndex };
}

/**
 * Single file row rendered in both the virtual and non-virtual list paths.
 * Memoized so only the two rows whose `selected` prop flips re-render on
 * each navigation keypress.
 */
const SuggestionRow = memo(function SuggestionRow({
  item,
  selected,
  matchedLetters,
  onSelect,
  tone = "default",
}: {
  item: MentionSuggestion;
  selected: boolean;
  matchedLetters: RowPositions;
  onSelect: (item: MentionSuggestion) => void;
  tone?: "default" | "dark";
}) {
  const isFile = item.kind === "file";
  const { dir, name } = isFile ? splitPath(item.path) : { dir: "", name: item.label };
  const isDark = tone === "dark";
  return (
    <Button
      type="button"
      variant="ghost"
      size="compact"
      role="option"
      aria-selected={selected}
      data-file-item
      onClick={() => onSelect(item)}
      className={getSuggestionRowClass(isDark, selected)}
    >
      <SuggestionRowIcon item={item} isFile={isFile} isDark={isDark} />
      {item.kind === "agent" ? <AgentSuggestionRowText item={item} name={name} matchedLetters={matchedLetters} isDark={isDark} /> : <FileSuggestionRowText dir={dir} name={name} matchedLetters={matchedLetters.name} isDark={isDark} />}
    </Button>
  );
});

/** Dropdown popup displaying file suggestions for @ tagging. */
export function FileTagPopup({
  items,
  isOpen,
  onSelect,
  listRef,
  selectedIndex,
  query = "",
  anchorRect,
  tone = "default",
  className,
  presentation = "compact",
}: FileTagPopupProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  // Matched once per query and list, so moving the selection does not match every row again.
  const matchedLetters = useMemo(() => {
    const compiled = compileQuery(query);
    return items.map((item) => mentionPositions(compiled, item));
  }, [items, query]);

  useEffect(() => {
    if (!isOpen) return;
    const el = scrollRef.current?.querySelector(
      `[data-index="${selectedIndex}"]`,
    );
    if (el && typeof (el as HTMLElement).scrollIntoView === "function") {
      (el as HTMLElement).scrollIntoView({ block: "nearest" });
    }
  }, [selectedIndex, isOpen, items]);

  if (!isOpen || items.length === 0 || !anchorRect) return null;

  const maxHeight = Math.min(
    VISIBLE_ITEMS * ITEM_HEIGHT,
    items.length * ITEM_HEIGHT + 48,
  );
  let renderedIndex = 0;
  let currentGroup: MentionSuggestion["group"] | null = null;

  const list = (
    <div
      ref={scrollRef}
      className="p-1"
      style={{ maxHeight, overflowY: "auto" }}
    >
      {items.map((item, at) => {
        const index = renderedIndex++;
        const showGroup = item.group !== currentGroup;
        currentGroup = item.group;
        return (
          <div key={item.id} role="presentation">
            {showGroup ? (
              <div
                data-group-header
                className={cn(
                  "sticky top-0 z-(--layer-sticky) bg-inherit px-2 py-1 text-xs font-medium",
                  tone === "dark" ? "text-muted" : "text-muted/70",
                )}
              >
                {item.group}
              </div>
            ) : null}
            <div role="presentation" data-index={index}>
              <SuggestionRow
                item={item}
                selected={index === selectedIndex}
                matchedLetters={matchedLetters[at]}
                onSelect={onSelect}
                tone={tone}
              />
            </div>
          </div>
        );
      })}
    </div>
  );

  return (
    <ComposerOverlaySurface
      data-file-popup
      ref={listRef}
      role="listbox"
      aria-label="Mention suggestions"
      anchorRect={anchorRect}
      minWidth={presentation === "composer" ? 0 : 260}
      maxWidth={presentation === "composer" ? undefined : 360}
      attached={presentation === "composer"}
      tone={tone}
      className={className}
    >
      {list}
    </ComposerOverlaySurface>
  );
}

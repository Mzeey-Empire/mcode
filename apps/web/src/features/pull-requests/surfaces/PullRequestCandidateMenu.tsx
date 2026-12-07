import { useMemo, useState, type ReactNode } from "react";
import { IconButton } from "@/components/ui/button";
import { PICKER_PANEL_CLASS, Picker, type PickerRow, type PickerStatus } from "@/components/ui/picker";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { matchesAllTokens, tokenizeSearch } from "@/lib/searchTokens";
import { cn } from "@/lib/utils";
import { PullRequestMutationError } from "./PullRequestMutationError";
import { useCandidateLoad, type CandidateResult } from "./useCandidateLoad";
import type { TargetMutations } from "./useTargetMutations";

/** What one Summary menu needs: how to read its candidates, draw each, and act on a pick. */
export interface PullRequestCandidateMenuProps<T> {
  /** The trigger's accessible name and tooltip, such as "Request review". */
  label: string;
  icon: ReactNode;
  searchPlaceholder: string;
  /** Names what failed to load, such as "reviewers". */
  noun: string;
  /** Why the menu cannot open, or null when it can. */
  disabledReason: string | null;
  load: () => Promise<CandidateResult<T>>;
  rowOf: (item: T) => PickerRow;
  /** The text the search field matches against. */
  searchText: (item: T) => string[];
  onPick: (item: T) => void;
  mutations: TargetMutations;
  onRefresh: (() => Promise<boolean> | boolean) | undefined;
}

/**
 * A button that opens a searchable, multi-pick list of candidates, such as who can review or which labels exist.
 * The list reads on open, filters as the user types, and stays open across picks so several can be made in a row.
 * A failed write shows under the list and never marks the row done.
 */
export function PullRequestCandidateMenu<T>({
  label,
  icon,
  searchPlaceholder,
  noun,
  disabledReason,
  load,
  rowOf,
  searchText,
  onPick,
  mutations,
  onRefresh,
}: PullRequestCandidateMenuProps<T>) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const { state, retry } = useCandidateLoad(open, load);

  const items = useMemo(() => {
    if (state.status !== "ready") return [];
    const tokens = tokenizeSearch(query);
    return state.items.filter((item) => matchesAllTokens(searchText(item), tokens));
  }, [query, searchText, state]);
  const status: PickerStatus =
    state.status === "failed"
      ? { failed: `Could not load ${noun}`, detail: state.message }
      : state.status === "loading"
        ? "loading"
        : "ready";

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) setQuery("");
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        render={
          <IconButton
            type="button"
            size="inline-sm"
            aria-label={label}
            aria-haspopup="dialog"
            tooltip={disabledReason ?? label}
            disabled={disabledReason !== null}
            focusableWhenDisabled
          >
            {icon}
          </IconButton>
        }
      />
      <PopoverContent align="start" side="bottom" sideOffset={4} className={cn(PICKER_PANEL_CLASS, "p-1")}>
        <Picker
          query={query}
          onQueryChange={setQuery}
          searchPlaceholder={searchPlaceholder}
          items={items}
          total={null}
          status={status}
          onRetry={retry}
          renderItem={rowOf}
          notice={state.status === "ready" ? state.notice : null}
          footer={
            mutations.error ? (
              <PullRequestMutationError
                error={mutations.error}
                onRetry={() => void mutations.retry()}
                onRefresh={onRefresh ? () => void mutations.refresh() : undefined}
              />
            ) : null
          }
          tall
          selectedFill={false}
          ruledSearch
          onSelect={onPick}
        />
      </PopoverContent>
    </Popover>
  );
}

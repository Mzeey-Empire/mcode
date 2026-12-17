import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import { RECENT_PICK_LIMIT } from "@/lib/fuzzy-match";

/** The rows a user accepted in the composer menus, newest first, kept on this device only. */
interface RecentPicksState {
  /** Names of the "/" commands and skills picked lately. */
  commands: string[];
  /** Ids of the "@" rows picked lately: `file:<path>`, `agent:<providerId>:<nativeId>` or `plugin:<providerId>:<nativeId>`. */
  mentions: string[];
  /** Moves `name` to the front of {@link commands}; the oldest pick drops past the cap. */
  recordCommand: (name: string) => void;
  /** Moves `id` to the front of {@link mentions}; the oldest pick drops past the cap. */
  recordMention: (id: string) => void;
}

function withPick(picks: readonly string[], pick: string): string[] {
  return [pick, ...picks.filter((held) => held !== pick)].slice(0, RECENT_PICK_LIMIT);
}

// A hand-edited or older value must not break the menus: keep only the strings of a list.
function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string").slice(0, RECENT_PICK_LIMIT)
    : [];
}

/** Zustand store persisted to localStorage for the rows picked in the composer menus, which rank first next time. */
export const useRecentPicksStore = create<RecentPicksState>()(
  persist(
    (set) => ({
      commands: [],
      mentions: [],
      recordCommand: (name) => set((state) => ({ commands: withPick(state.commands, name) })),
      recordMention: (id) => set((state) => ({ mentions: withPick(state.mentions, id) })),
    }),
    {
      name: "mcode-composer-recent-picks",
      storage: createJSONStorage(() => localStorage),
      partialize: (state) => ({ commands: state.commands, mentions: state.mentions }),
      merge: (persisted, current) => {
        const saved = (persisted ?? {}) as Partial<Record<"commands" | "mentions", unknown>>;
        return { ...current, commands: stringList(saved.commands), mentions: stringList(saved.mentions) };
      },
    },
  ),
);

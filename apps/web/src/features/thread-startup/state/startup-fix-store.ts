import { create } from "zustand";
import type { StartupFix } from "@mcode/contracts/startup-fix";
import { getTransport } from "@/transport";

interface StartupFixState {
  readonly fixesById: Readonly<Record<string, StartupFix>>;
  /** Keeps the higher revision, so a late push or a slow list cannot undo a newer outcome. */
  apply: (fix: StartupFix) => void;
  /** Reads a thread's fixes as a parent and as a fix thread, and applies each. */
  load: (threadId: string) => Promise<void>;
}

/** Holds the server's fix relationships by fix id, ordered by revision. */
export const useStartupFixStore = create<StartupFixState>((set, get) => ({
  fixesById: {},
  apply: (fix) => {
    const current = get().fixesById[fix.fixId];
    if (current && current.revision >= fix.revision) return;
    set((state) => ({ fixesById: { ...state.fixesById, [fix.fixId]: fix } }));
  },
  load: async (threadId) => {
    const { asParent, asFix } = await getTransport().listStartupFixes(threadId);
    const { apply } = get();
    for (const fix of asParent) apply(fix);
    if (asFix) apply(asFix);
  },
}));

/** The newest running Setup fix of a parent thread; the server runs one at a time, so a running fix belongs to the current failed attempt. */
export function runningSetupFix(fixesById: Readonly<Record<string, StartupFix>>, parentThreadId: string | undefined): StartupFix | undefined {
  if (!parentThreadId) return undefined;
  let latest: StartupFix | undefined;
  for (const fix of Object.values(fixesById)) {
    if (fix.parentThreadId !== parentThreadId || fix.state !== "running" || fix.target.kind !== "setup") continue;
    if (!latest || fix.createdAt > latest.createdAt) latest = fix;
  }
  return latest;
}

/** A fix with a recorded outcome, so its duration is known. */
export type EndedStartupFix = StartupFix & { readonly state: "completed" | "failed" | "stopped"; readonly endedAt: string };

/**
 * The Setup fix whose outcome the parent's trail reports: the newest one, unless it is still running.
 * A fix record does not carry which Setup failure it answered (a rerun that fails again has a new attempt),
 * so the trail cannot match them and instead reports the newest outcome for as long as the trail shows.
 */
export function endedSetupFix(fixesById: Readonly<Record<string, StartupFix>>, parentThreadId: string | undefined): EndedStartupFix | undefined {
  if (!parentThreadId) return undefined;
  let latest: StartupFix | undefined;
  for (const fix of Object.values(fixesById)) {
    if (fix.parentThreadId !== parentThreadId || fix.target.kind !== "setup") continue;
    if (!latest || fix.createdAt > latest.createdAt) latest = fix;
  }
  return latest && latest.state !== "running" && latest.endedAt !== null ? (latest as EndedStartupFix) : undefined;
}

/** The fix that made this thread, when it is a fix thread. */
export function fixForThread(fixesById: Readonly<Record<string, StartupFix>>, fixThreadId: string): StartupFix | undefined {
  return Object.values(fixesById).find((fix) => fix.fixThreadId === fixThreadId);
}

import { create } from "zustand";
import type { DesktopAppBridge } from "@/features/updates/use-install-update";
import { readLaunchFacts, readSeenVersion, writeSeenVersion } from "./whats-new";

interface WhatsNewState {
  /** The version that launched before this one: undefined until the desktop answers, null on a fresh install. */
  previousVersion: string | null | undefined;
  /** Release notes the desktop kept for the running version; null when it kept none (a manual install). */
  notes: string | null;
  /**
   * The last version whose notes were seen, as localStorage held it when this window loaded. Opening the card records
   * the running version in storage but not here, so the card stays up until it closes and a reload finds it seen.
   */
  seenVersion: string | null;
  /** True once the card was opened and closed in this session. */
  acknowledged: boolean;
  /** Loads launch facts; ignores overlapping calls and calls after a successful load. Failed loads may be retried. */
  load: (app: DesktopAppBridge) => Promise<void>;
  /** Records the version whose notes the card is showing. */
  recordSeen: (version: string) => void;
  /** Ends the pill for this session; the next render after the card closes drops it. */
  acknowledge: () => void;
}

let loading = false;

/** The "Updated to" pill's session state. The desktop's answers do not change while the app runs. */
export const useWhatsNewStore = create<WhatsNewState>((set, get) => ({
  previousVersion: undefined,
  notes: null,
  seenVersion: readSeenVersion(),
  acknowledged: false,
  load: async (app) => {
    if (loading || get().previousVersion !== undefined) return;
    loading = true;
    try {
      const { previousVersion, notes } = await readLaunchFacts(app);
      set({ previousVersion, notes });
    } catch (error) {
      console.error("[updates] could not read the launch facts", error);
    } finally {
      loading = false;
    }
  },
  recordSeen: (version) => writeSeenVersion(version),
  acknowledge: () => set({ acknowledged: true }),
}));

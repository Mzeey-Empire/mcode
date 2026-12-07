import type { DesktopAppBridge } from "@/features/updates/use-install-update";

const SEEN_VERSION_KEY = "mcode-whats-new-seen-version";

/** Facts the pill's rules need once the desktop and the build stage have answered. */
export interface WhatsNewFacts {
  /** The last version whose notes were seen; null when none was recorded. */
  readonly seen: string | null;
  /** True when the desktop classified this launch as a fresh install (no recorded version and no database). */
  readonly freshInstall: boolean;
  /** The running version. */
  readonly current: string;
  /** True once the card was opened and closed in this session. */
  readonly acknowledged: boolean;
}

/** Whether the "Updated to" pill shows, and whether this launch should record its version without showing it. */
export interface WhatsNewDecision {
  readonly show: boolean;
  readonly record: boolean;
}

const HIDDEN: WhatsNewDecision = { show: false, record: false };

/**
 * Decides the "Updated to" pill for a release build. With nothing recorded, a fresh install records its version
 * silently and any other launch shows the pill, because an existing user's first update has nothing to compare with.
 * Once a version is recorded the pill shows exactly while it differs from the running one, so reloading the window
 * after opening the card does not bring it back.
 */
export function decideWhatsNew({ seen, freshInstall, current, acknowledged }: WhatsNewFacts): WhatsNewDecision {
  if (acknowledged) return HIDDEN;
  if (seen === null) return freshInstall ? { show: false, record: true } : { show: true, record: false };
  return { show: seen !== current, record: false };
}

/** Reads the last seen version; storage that is missing or blocked reads as none. */
export function readSeenVersion(): string | null {
  try {
    return localStorage.getItem(SEEN_VERSION_KEY);
  } catch {
    return null;
  }
}

/** Attempts to persist the last seen version; logs storage failures. */
export function writeSeenVersion(version: string): void {
  try {
    localStorage.setItem(SEEN_VERSION_KEY, version);
  } catch (error) {
    console.warn("[updates] could not record the seen version", error);
  }
}

/** What the desktop tells the sidebar about this launch. */
export type LaunchFacts = Readonly<{ freshInstall: boolean; notes: string | null }>;

/** Asks the desktop whether this launch is a fresh install and for the notes saved for the running version. */
export async function readLaunchFacts(app: Pick<DesktopAppBridge, "isFreshInstall" | "getInstalledReleaseNotes">): Promise<LaunchFacts> {
  const [freshInstall, notes] = await Promise.all([app.isFreshInstall(), app.getInstalledReleaseNotes()]);
  return { freshInstall, notes };
}

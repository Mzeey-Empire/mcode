import type { DesktopAppBridge } from "@/features/updates/use-install-update";

/** localStorage key holding the last version whose "What's new" notes the user has seen. */
const SEEN_VERSION_KEY = "mcode-whats-new-seen-version";

/** Facts the pill's rules need once the desktop and the build stage have answered. */
export interface WhatsNewFacts {
  /** The last version whose notes were seen; null when none was recorded. */
  readonly seen: string | null;
  /** The version that launched before this one; null on a fresh install. */
  readonly previous: string | null;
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
 * Decides the "Updated to" pill for a release build. With nothing recorded, a fresh install or a relaunch of the same
 * version records its version silently, so only a real update shows the pill. Otherwise the pill shows while the
 * recorded version or the previous launch's version differs from the running one. A missing previous version is
 * unknown, not different, so it never shows the pill on its own.
 */
export function decideWhatsNew({ seen, previous, current, acknowledged }: WhatsNewFacts): WhatsNewDecision {
  if (acknowledged) return HIDDEN;
  const previousDiffers = previous !== null && previous !== current;
  if (seen === null && !previousDiffers) return { show: false, record: true };
  return { show: seen !== current || previousDiffers, record: false };
}

/** Reads the last seen version; storage that is missing or blocked reads as none. */
export function readSeenVersion(): string | null {
  try {
    return localStorage.getItem(SEEN_VERSION_KEY);
  } catch {
    return null;
  }
}

/** Records the last seen version. A blocked store only means the pill shows again next launch. */
export function writeSeenVersion(version: string): void {
  try {
    localStorage.setItem(SEEN_VERSION_KEY, version);
  } catch (error) {
    console.warn("[updates] could not record the seen version", error);
  }
}

/** What the desktop tells the sidebar about this launch. */
export type LaunchFacts = Readonly<{ previousVersion: string | null; notes: string | null }>;

/** Asks the desktop for the previous launch version and the notes saved for the running version. */
export async function readLaunchFacts(app: Pick<DesktopAppBridge, "getPreviousLaunchVersion" | "getInstalledReleaseNotes">): Promise<LaunchFacts> {
  const [previousVersion, notes] = await Promise.all([app.getPreviousLaunchVersion(), app.getInstalledReleaseNotes()]);
  return { previousVersion, notes };
}

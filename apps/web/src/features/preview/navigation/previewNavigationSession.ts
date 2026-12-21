import { BrowserSurfaceScope } from "@/transport/browserSurfaceHostLayer";

const sessions = new Map<string, { workspaceId: string; threadId: string; session: PreviewNavigationSession }>();

/** Owns deferred navigation and the DOM subscriptions of one visible Preview. */
export class PreviewNavigationSession {
  private readonly scope = new BrowserSurfaceScope();

  /** Whether navigation can still send work to this Preview. */
  public get isClosed(): boolean {
    return this.scope.isClosed;
  }

  /** Defers opening until the panel has mounted and reported its bounds. */
  public defer(open: () => void): void {
    this.scope.deadline(0, open);
  }

  /** Acquires layout feedback while keeping synchronization on its later frame. */
  public synchronize(surface: HTMLElement, pushSync: (visible: boolean) => Promise<void>): void {
    let animationFrame = 0;
    const scheduleSync = (): void => {
      if (this.isClosed) return;
      if (animationFrame) cancelAnimationFrame(animationFrame);
      animationFrame = requestAnimationFrame(() => {
        animationFrame = 0;
        if (!this.isClosed) void pushSync(true);
      });
    };
    this.scope.acquire(() => {
      const observer = new ResizeObserver(scheduleSync);
      observer.observe(surface);
      window.addEventListener("resize", scheduleSync);
      scheduleSync();
      return observer;
    }, (observer) => {
      observer.disconnect();
      window.removeEventListener("resize", scheduleSync);
      if (animationFrame) cancelAnimationFrame(animationFrame);
      void pushSync(false);
    });
  }

  /** Closes admission before releasing timers, frames and listeners. */
  public close(): void {
    this.scope.close();
    for (const [key, entry] of sessions) {
      if (entry.session === this) sessions.delete(key);
    }
  }
}

/** Reuses a pending open when its panel mounts, with a fresh scope after cleanup. */
export function previewNavigationSession(workspaceId: string, threadId: string): PreviewNavigationSession {
  const key = JSON.stringify([workspaceId, threadId]);
  const existing = sessions.get(key);
  if (existing && !existing.session.isClosed) return existing.session;
  const session = new PreviewNavigationSession();
  sessions.set(key, { workspaceId, threadId, session });
  return session;
}

/** Cancels pending navigation even when the surface closes before its panel mounts. */
export function closePreviewNavigationSessions(workspaceId?: string, threadId?: string): void {
  for (const [key, entry] of sessions) {
    if (workspaceId !== undefined && entry.workspaceId !== workspaceId) continue;
    if (threadId !== undefined && entry.threadId !== threadId) continue;
    entry.session.close();
    sessions.delete(key);
  }
}

import { launchFixInstallable, type LaunchFailure, type LaunchFix, type LaunchState } from "@mcode/contracts/launch";
import type { ApplicationUpdates, UpdateStatus } from "../application-updates/index.js";
import type { LaunchController } from "./launch-controller.js";

type LaunchUpdates = Pick<ApplicationUpdates, "initialize" | "subscribe" | "getUpdateStatus" | "checkForUpdatesNow" | "downloadUpdate" | "installUpdate">;

/** Connect updater results to the failure card without needing a running server. */
export class LaunchFixDriver {
  private initialized = false;
  private failure: LaunchFailure | null = null;
  constructor(private readonly launch: Pick<LaunchController, "getState" | "dispatch">, private readonly updates: LaunchUpdates) {}

  /** Initialize on the first failure or connection, and check each new migration failure once. */
  observe(state: LaunchState): void {
    if (state.kind !== "failed" && state.kind !== "ready") {
      this.failure = null;
      return;
    }
    if (!this.initialized) {
      this.initialized = true;
      this.updates.initialize();
      this.updates.subscribe((status) => this.observeStatus(status));
    }
    if (state.kind !== "failed" || state.failure === this.failure) return;
    this.failure = state.failure;
    if (state.fix?.kind === "checking") void this.check(state.failure);
  }

  private setFix(fix: LaunchFix): void {
    this.launch.dispatch({ type: "fix", fix });
  }

  private observeStatus(status: UpdateStatus): void {
    const state = this.launch.getState();
    if (state.kind !== "failed" || !state.fix || !["checking", "none", "check-failed"].includes(state.fix.kind)) return;
    if (status.state === "available" || status.state === "downloaded") this.setFix({ kind: "found", version: status.version });
    else if (state.fix.kind === "checking") {
      if (status.state === "not-available") this.setFix({ kind: "none" });
      if (status.state === "error" && status.failedOperation === "check") this.setFix({ kind: "check-failed" });
    }
  }

  private async check(failure: LaunchFailure): Promise<void> {
    try {
      const status = await this.bounded(this.updates.checkForUpdatesNow());
      if (this.failure !== failure) return;
      this.observeStatus(status);
    } catch (error) {
      // A rejected check shows as check-failed, like a quiet network failure.
      console.error("Launch fix: checking for a newer version failed", error);
    } finally {
      const state = this.launch.getState();
      if (state.kind === "failed" && state.failure === failure && state.fix?.kind === "checking") this.setFix({ kind: "check-failed" });
    }
  }

  /** Ignore duplicate presses; download if necessary, then install with explicit confirmation. */
  async installUpdate(): Promise<void> {
    const state = this.launch.getState();
    if (state.kind !== "failed" || !launchFixInstallable(state.fix)) return;
    const failure = state.failure;
    this.setFix({ kind: "installing", version: state.fix?.kind === "found" ? state.fix.version : null });
    try {
      if (await this.installDownloadedUpdate()) return;
    } catch (error) {
      console.error("Launch fix: installing a newer version failed", error);
    }
    const current = this.launch.getState();
    if (current.kind === "failed" && current.failure === failure) this.setFix({ kind: "install-failed" });
  }

  private async installDownloadedUpdate(): Promise<boolean> {
    let status = this.updates.getUpdateStatus();
    if (!["downloaded", "available", "downloading"].includes(status.state)) {
      status = await this.bounded(this.updates.checkForUpdatesNow());
    }
    if (status.state === "available" || status.state === "downloaded") {
      this.setFix({ kind: "installing", version: status.version });
    }
    if (status.state === "available" || status.state === "downloading") {
      status = await this.download(status.state === "available");
    }
    if (status.state !== "downloaded") return false;
    this.setFix({ kind: "installing", version: status.version });
    const result = await this.bounded(this.updates.installUpdate({ confirmed: true }));
    return result.kind === "started";
  }

  private async download(start: boolean): Promise<UpdateStatus> {
    let unsubscribe = () => {};
    const completed = new Promise<UpdateStatus>((resolve, reject) => {
      unsubscribe = this.updates.subscribe((status) => {
        if (status.state === "downloaded" || status.state === "error" || status.state === "not-available") resolve(status);
      });
      if (start) void this.updates.downloadUpdate().catch(reject);
      const current = this.updates.getUpdateStatus();
      if (current.state === "downloaded" || current.state === "error") resolve(current);
    });
    try {
      return await this.bounded(completed, 15 * 60_000);
    } finally {
      unsubscribe();
    }
  }

  // A broken updater or lost download event must leave Quit available with an explained failure.
  private async bounded<T>(operation: Promise<T>, milliseconds = 120_000): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([operation, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Update operation timed out")), milliseconds);
      })]);
    } finally {
      clearTimeout(timer);
    }
  }
}

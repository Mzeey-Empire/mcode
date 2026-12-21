import { launchFailureClipboardText, launchFailureRetryable, launchFixInstallable, type LaunchState } from "@mcode/contracts/launch";
import * as NodePath from "node:path";

/** Register launch channels with the card as their sole authorized sender. */
export function registerLaunchIpc(options: {
  ipc: {
    handle(channel: string, listener: (event: { sender: unknown }, value: unknown) => unknown): void;
    on(channel: string, listener: (event: { sender: unknown }, value: unknown) => void): unknown;
    removeHandler?(channel: string): void;
    removeListener?(channel: string, listener: (event: { sender: unknown }, value: unknown) => void): unknown;
  };
  getContents(): unknown;
  getState(): LaunchState;
  resize(height: number): void;
  quit(): void;
  retry(): void;
  installUpdate(): void;
  dataDir: string;
  writeClipboard(text: string): void;
  openPath(path: string): Promise<string>;
}): () => void {
  const authorize = (event: { sender: unknown }) => {
    if (!options.getContents() || event.sender !== options.getContents()) throw new Error("Launch IPC requires the launch renderer");
  };
  options.ipc.handle("launch:get-state", (event) => { authorize(event); return options.getState(); });
  options.ipc.handle("launch:quit", (event) => { authorize(event); options.quit(); });
  options.ipc.handle("launch:retry", (event) => {
    authorize(event);
    const state = options.getState();
    if (state.kind === "failed" && launchFailureRetryable(state.failure)) options.retry();
  });
  options.ipc.handle("launch:install-update", (event) => {
    authorize(event);
    const state = options.getState();
    if (state.kind === "failed" && launchFixInstallable(state.fix)) options.installUpdate();
  });
  options.ipc.handle("launch:copy-details", (event) => {
    authorize(event);
    const state = options.getState();
    if (state.kind === "failed") options.writeClipboard(launchFailureClipboardText(state.failure));
  });
  options.ipc.handle("launch:open-data-folder", async (event) => {
    authorize(event);
    const state = options.getState();
    if (state.kind !== "failed") return;
    const path = state.failure.kind === "refused" ? NodePath.dirname(state.failure.refusal.databasePath) : options.dataDir;
    const error = await options.openPath(path);
    if (error) console.error("Could not open Mcode data folder", error);
  });
  const contentSize = (event: { sender: unknown }, value: unknown) => {
    authorize(event);
    if (typeof value !== "object" || value === null || !("height" in value)) return;
    const height = value.height;
    if (typeof height === "number" && Number.isFinite(height) && height >= 80) options.resize(Math.ceil(height));
  };
  options.ipc.on("launch:content-size", contentSize);
  return () => {
    for (const channel of ["launch:get-state", "launch:quit", "launch:retry", "launch:install-update", "launch:copy-details", "launch:open-data-folder"]) options.ipc.removeHandler?.(channel);
    options.ipc.removeListener?.("launch:content-size", contentSize);
  };
}

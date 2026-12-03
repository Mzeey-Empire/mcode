import type { LaunchState } from "@mcode/contracts/launch";

/** Register launch channels with the card as their sole authorized sender. */
export function registerLaunchIpc(options: {
  ipc: {
    handle(channel: string, listener: (event: { sender: unknown }, value: unknown) => unknown): void;
    on(channel: string, listener: (event: { sender: unknown }, value: unknown) => void): unknown;
  };
  getContents(): unknown;
  getState(): LaunchState;
  resize(height: number): void;
  quit(): void;
}): void {
  const authorize = (event: { sender: unknown }) => {
    if (!options.getContents() || event.sender !== options.getContents()) throw new Error("Launch IPC requires the launch renderer");
  };
  options.ipc.handle("launch:get-state", (event) => { authorize(event); return options.getState(); });
  options.ipc.handle("launch:quit", (event) => { authorize(event); options.quit(); });
  options.ipc.on("launch:content-size", (event, value: unknown) => {
    authorize(event);
    if (typeof value !== "object" || value === null || !("height" in value)) return;
    const height = value.height;
    if (typeof height === "number" && Number.isFinite(height) && height >= 80 && height <= 900) options.resize(Math.ceil(height));
  });
}

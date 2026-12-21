/**
 * Listens to the main process's IPC push relay for one transport lifetime.
 * Seen channels suppress duplicate WebSocket pushes until IPC disconnects.
 */
export class IpcPushClient {
  private _active = false;
  private channels = new Set<string>();
  private release: (() => void) | null = null;

  constructor(private readonly deliver: (channel: string, data: unknown) => void) {}

  /** Whether the IPC connection is active. */
  get isActive(): boolean {
    return this._active;
  }

  /** Whether IPC currently owns delivery for this channel. */
  suppresses(channel: string): boolean {
    return this.channels.has(channel);
  }

  /** Listen to the existing main-owned connection without changing its protocol. */
  connect(): void {
    if (typeof window === "undefined" || !window.desktopBridge?.ipc) return;
    this.disconnect();
    const ipc = window.desktopBridge.ipc;
    this._active = true;
    this.release = () => ipc.off();
    ipc.onPush((data) => {
      if (!this.release || !data || typeof data !== "object") return;
      if (!("channel" in data) || typeof data.channel !== "string" || !data.channel) return;
      this._active = true;
      this.channels.add(data.channel);
      this.deliver(data.channel, "data" in data ? data.data : undefined);
    });
    ipc.onDisconnect(() => {
      this.channels.clear();
      this._active = false;
    });
  }

  /** Release the bridge listeners and restore WebSocket delivery. */
  disconnect(): void {
    this._active = false;
    const release = this.release;
    this.release = null;
    release?.();
    this.channels.clear();
  }
}

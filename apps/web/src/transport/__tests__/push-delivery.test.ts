import { encodeTerminalDataFrame } from "@mcode/contracts/ws/terminal-legacy-binary";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createWsTransport, subscribePush, type WsTransportFacade } from "../ws-transport";

class DeliverySocket {
  static readonly OPEN = 1;
  static instances: DeliverySocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor() {
    DeliverySocket.instances.push(this);
  }

  close(): void {
    this.readyState = 3;
  }

  send(): void {}
}

const transports: WsTransportFacade[] = [];
const unsubs: Array<() => void> = [];

function setup(ipcPush = false) {
  const transport = createWsTransport("ws://fixture.invalid", { ipcPush });
  transports.push(transport);
  const socket = DeliverySocket.instances.at(-1);
  if (!socket) throw new Error("Expected a transport socket");
  return { transport, socket };
}

beforeEach(() => {
  DeliverySocket.instances = [];
  vi.stubGlobal("WebSocket", DeliverySocket);
});

afterEach(async () => {
  await Promise.all(transports.splice(0).map((transport) => transport.dispose()));
  for (const unsub of unsubs.splice(0)) unsub();
  vi.unstubAllGlobals();
});

it("delivers binary terminal output and JSON pushes in arrival order and rejects truncated frames", async () => {
  const seen: unknown[] = [];
  unsubs.push(subscribePush("terminal.data", (data) => seen.push(data)));
  unsubs.push(subscribePush("terminal.exit", (data) => seen.push(data)));
  const { transport, socket } = setup();
  const receive = socket.onmessage;
  const first = encodeTerminalDataFrame("pty-order", 1, new Uint8Array([65]));
  const second = encodeTerminalDataFrame("pty-order", 2, new Uint8Array([66]));
  receive?.({ data: first.buffer });
  receive?.({ data: new Uint8Array([1]).buffer });
  receive?.({ data: JSON.stringify({ type: "push", channel: "terminal.exit", data: { ptyId: "pty-order", code: 7 } }) });
  receive?.({ data: second.buffer });

  expect(seen).toEqual([
    { ptyId: "pty-order", seq: 1, payload: new Uint8Array([65]) },
    { ptyId: "pty-order", code: 7 },
    { ptyId: "pty-order", seq: 2, payload: new Uint8Array([66]) },
  ]);
  await transport.dispose();
  receive?.({ data: first.buffer });
  expect(seen).toHaveLength(3);
  expect(socket.readyState).toBe(3);
});

it("releases IPC listeners and duplicate suppression with their owning transport", async () => {
  let push: (data: unknown) => void = () => {};
  let disconnect = () => {};
  let listening = false;
  vi.stubGlobal("window", {
    desktopBridge: {
      ipc: {
        onPush: (listener: (data: unknown) => void) => { push = listener; listening = true; },
        onDisconnect: (listener: () => void) => { disconnect = listener; },
        off: () => { listening = false; },
      },
    },
  });
  const seen: unknown[] = [];
  unsubs.push(subscribePush("thread.status", (data) => seen.push(data)));
  const { transport, socket } = setup(true);
  const message = { channel: "thread.status", data: { threadId: "thread-ipc", status: "active" } };
  push(message);
  socket.onmessage?.({ data: JSON.stringify({ type: "push", ...message }) });
  expect(seen).toEqual([message.data]);

  disconnect();
  socket.onmessage?.({ data: JSON.stringify({ type: "push", ...message, data: { threadId: "thread-ipc", status: "paused" } }) });
  expect(seen).toEqual([message.data, { threadId: "thread-ipc", status: "paused" }]);
  push(message);
  await transport.dispose();
  expect(listening).toBe(false);
  push(message);
  const replacement = setup();
  replacement.socket.onmessage?.({ data: JSON.stringify({ type: "push", ...message }) });
  expect(seen).toEqual([message.data, { threadId: "thread-ipc", status: "paused" }, message.data, message.data]);
});

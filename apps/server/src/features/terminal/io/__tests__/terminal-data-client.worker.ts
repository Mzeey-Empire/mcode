/**
 * Test client for the terminal data socket. It runs on its own thread so it
 * keeps typing and reading while the test's main thread is blocked.
 */

import { decodeTerminalDataFrame } from "@mcode/contracts/ws/terminal-legacy-binary";

type ClientCommand = { readonly kind: "connect"; readonly url: string; readonly ptyId: string; readonly marker: string };

const decoder = new TextDecoder();

globalThis.onmessage = (event: MessageEvent<ClientCommand>): void => {
  const { url, ptyId, marker } = event.data;
  const socket = new WebSocket(url);
  socket.binaryType = "arraybuffer";
  let typedAt: number | null = null;
  let echoed = "";
  socket.onopen = () => {
    globalThis.postMessage({ kind: "open", at: Date.now() });
    socket.send(JSON.stringify({ t: "reattach", id: 1, ptyId, lastSeq: -1 }));
    // Every terminal starts paused for its client, as a mounting view does.
    socket.send(JSON.stringify({ t: "resume", ptyId }));
    typedAt = Date.now();
    socket.send(JSON.stringify({ t: "write", ptyId, data: marker }));
  };
  socket.onmessage = (message: MessageEvent<unknown>) => {
    if (!(message.data instanceof ArrayBuffer)) return;
    const frame = decodeTerminalDataFrame(new Uint8Array(message.data));
    echoed += decoder.decode(frame.payload);
    if (typedAt !== null && echoed.includes(marker)) {
      globalThis.postMessage({ kind: "echo", typedAt, echoedAt: Date.now() });
      socket.close();
    }
  };
  socket.onclose = (close: CloseEvent) => globalThis.postMessage({ kind: "closed", code: close.code });
};

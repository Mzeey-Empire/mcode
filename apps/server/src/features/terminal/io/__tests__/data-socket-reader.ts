/**
 * A terminal data socket client for tests that read real output off the I/O
 * worker. Every terminal starts paused for its client, so a test resumes the
 * terminals it reads, as a mounting view does.
 */

import { decodeTerminalDataFrame } from "@mcode/contracts/ws/terminal-legacy-binary";

/** The client's side of one data socket. */
export interface DataSocketReader {
  /** Asks the worker to release a terminal's held output. */
  resume(ptyId: string): void;
  /** Types into a terminal, as a view does. */
  write(ptyId: string, data: string): void;
  close(): void;
}

/** Connects to a data socket and passes each output frame to `onOutput`, resolving once it opens. */
export function connectDataSocket(
  url: string,
  onOutput: (ptyId: string, seq: number, bytes: Uint8Array) => void,
): Promise<DataSocketReader> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";
    socket.onmessage = (message: MessageEvent<unknown>) => {
      if (!(message.data instanceof ArrayBuffer)) return;
      const frame = decodeTerminalDataFrame(new Uint8Array(message.data));
      onOutput(frame.ptyId, frame.seq, frame.payload);
    };
    socket.onerror = () => reject(new Error("Terminal data socket refused the connection"));
    socket.onopen = () => resolve({
      resume: (ptyId) => {
        socket.send(JSON.stringify({ t: "reattach", id: 1, ptyId, lastSeq: -1 }));
        socket.send(JSON.stringify({ t: "resume", ptyId }));
      },
      write: (ptyId, data) => socket.send(JSON.stringify({ t: "write", ptyId, data })),
      close: () => socket.close(),
    });
  });
}

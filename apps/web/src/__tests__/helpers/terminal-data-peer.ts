import type { TerminalDataServerFrame } from "@mcode/contracts/ws/terminal-data-channel";
import { encodeTerminalDataFrame } from "@mcode/contracts/ws/terminal-legacy-binary";

/** Sends test-driven worker frames through the terminal data socket's wire protocol. */
export class TerminalDataPeer {
  constructor(private readonly deliver: (data: string | ArrayBuffer) => void) {}

  /** Sends a worker control frame. */
  send(frame: TerminalDataServerFrame): void {
    this.deliver(JSON.stringify(frame));
  }

  /** Sends output with the sequence chosen by the test. */
  output(ptyId: string, seq: number, text: string): void {
    const frame = encodeTerminalDataFrame(ptyId, seq, new TextEncoder().encode(text));
    this.deliver(Uint8Array.from(frame).buffer);
  }
}

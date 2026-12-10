import { parsePtyHostServerMessage } from "../../host/pty-host-protocol.js";

// Exercise the production host parser on an actual child-process IPC pipe.
process.on("message", (raw: unknown) => {
  const message = parsePtyHostServerMessage(raw, "1");
  if (message.kind !== "command.input") return;
  const data = Buffer.from(message.dataBase64, "base64").toString("utf8");
  process.send?.({ kind: "received", data });
  if (data === "stall") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_000);
});
process.send?.({ kind: "ready" });

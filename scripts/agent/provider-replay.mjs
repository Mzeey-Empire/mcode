#!/usr/bin/env bun
/** Creates a fresh thread through normal RPC handlers for a local provider recording. */
import { readPortsFile } from "./runtime-contract.mjs";
import { resolveRepoRoot } from "./runtime-contract.mjs";

const root = resolveRepoRoot();
const ports = readPortsFile(root);
const url = new URL(`ws://127.0.0.1:${ports.serverPort}/`);
url.searchParams.set("token", ports.seedLogin.token);
url.searchParams.set("instanceToken", ports.instanceToken);
url.searchParams.set("worktree", ports.worktreeIdentity);
const socket = new WebSocket(url);
await new Promise((resolve, reject) => { socket.addEventListener("open", resolve, { once: true }); socket.addEventListener("error", () => reject(new Error("Replay runtime connection failed")), { once: true }); });

async function rpc(method, params) {
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { socket.removeEventListener("message", receive); reject(new Error(`${method} timed out`)); }, 60_000);
    function receive(event) {
      const response = JSON.parse(String(event.data));
      if (response.id !== id) return;
      clearTimeout(timeout);
      socket.removeEventListener("message", receive);
      if (response.error) reject(new Error(response.error.message)); else resolve(response.result);
    }
    socket.addEventListener("message", receive);
    socket.send(JSON.stringify({ id, method, params }));
  });
}

try {
  const recordings = await rpc("replay.list", {});
  const id = process.argv[2];
  if (!id) console.log(JSON.stringify(recordings));
  else {
    const status = await rpc("replay.command", { fixtureId: id, command: { type: "play" } });
    console.log(JSON.stringify({ threadId: status.rootThreadId, generation: status.generation }));
  }
} finally { socket.close(); }

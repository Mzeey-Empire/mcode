#!/usr/bin/env bun
/** Controls recorded playback in the current worktree's running development server. */
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { ReplayMethods } from "../../packages/contracts/src/ws/methods.ts";
import { ReplayLoopSchema } from "../../packages/contracts/src/models/replay.ts";
import { WebSocketResponseSchema } from "../../packages/contracts/src/ws/protocol.ts";
import { readPortsFile, resolveRepoRoot } from "./runtime-contract.mjs";

const usage = "Usage: agent:replay list | status|play|pause|restart|unloop <fixtureId> | seek <fixtureId> <ms|m:ss> | step <fixtureId> <+1|-1> | speed <fixtureId> <0.5..8> | loop <fixtureId> <aCursor:aMs> <bCursor:bMs>";

function integer(value) {
  if (!/^\d+$/.test(value ?? "") || !Number.isSafeInteger(Number(value))) throw new Error(usage);
  return Number(value);
}

function seekTime(value) {
  if (!value?.includes(":")) return integer(value);
  const match = /^(\d+):([0-5]\d)$/.exec(value);
  if (!match) throw new Error(usage);
  const milliseconds = integer(match[1]) * 60_000 + Number(match[2]) * 1000;
  if (!Number.isSafeInteger(milliseconds)) throw new Error(usage);
  return milliseconds;
}

function boundary(value) {
  const parts = value?.split(":");
  if (parts?.length !== 2) throw new Error(usage);
  return { cursor: integer(parts[0]), offsetMs: integer(parts[1]) };
}

function replayCommand(action, value, end) {
  switch (action) {
    case "play": case "pause": case "restart":
      return { type: action };
    case "unloop":
      return { type: "clearLoop" };
    case "seek":
      return { type: "seek", offsetMs: seekTime(value) };
    case "step":
      return stepCommand(value);
    case "speed":
      return speedCommand(value);
    case "loop": {
      const loop = ReplayLoopSchema().safeParse({ a: boundary(value), b: boundary(end) });
      if (!loop.success) throw new Error(usage);
      return { type: "setLoop", ...loop.data };
    }
  }
  throw new Error(usage);
}

function stepCommand(value) {
  if (value !== "+1" && value !== "-1") throw new Error(usage);
  return { type: "step", direction: Number(value) };
}

function speedCommand(value) {
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(value)) throw new Error(usage);
  return { type: "setSpeed", speed: Number(value) };
}

/** Parses and validates CLI arguments before reading credentials or connecting. */
export function parseReplayArguments(args) {
  const [action, fixtureId, value, end] = args;
  const arities = { list: 1, status: 2, play: 2, pause: 2, restart: 2, unloop: 2, seek: 3, step: 3, speed: 3, loop: 4 };
  if (args.length !== arities[action]) throw new Error(usage);
  if (action === "list") return { method: "replay.list", params: {} };
  if (!fixtureId?.trim() || fixtureId !== fixtureId.trim()) throw new Error(usage);
  const method = action === "status" ? "replay.status" : "replay.command";
  const input = action === "status" ? { fixtureId } : { fixtureId, command: replayCommand(action, value, end) };
  const params = ReplayMethods()[method].params.safeParse(input);
  if (!params.success) throw new Error(usage);
  return { method, params: params.data };
}

async function requestReplay(request) {
  let ports;
  try {
    const root = resolveRepoRoot();
    ports = readPortsFile(root);
    if (!ports || ports.serverPort === null || NodePath.relative(root, ports.worktreeIdentity) !== "") {
      throw new Error();
    }
  } catch {
    throw new Error("Replay app is not running in this worktree or its runtime contract is invalid");
  }
  return new Promise((resolve, reject) => {
    const url = new URL(`ws://127.0.0.1:${ports.serverPort}/`);
    url.searchParams.set("token", ports.seedLogin.token);
    url.searchParams.set("instanceToken", ports.instanceToken);
    url.searchParams.set("worktree", ports.worktreeIdentity);
    const socket = new WebSocket(url);
    const timeout = setTimeout(() => finish(new Error("Replay server timed out")), 10_000);
    let settled = false;
    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.close();
      if (error) reject(error);
      else resolve(result);
    }
    socket.addEventListener("open", () => socket.send(JSON.stringify({ id: "agent-replay", ...request })));
    socket.addEventListener("error", () => finish(new Error("Replay app is not running or authentication failed")));
    socket.addEventListener("close", () => finish(new Error("Replay server disconnected before replying")));
    socket.addEventListener("message", (event) => {
      try {
        const message = JSON.parse(String(event.data));
        if (message.id !== "agent-replay") return;
        const response = WebSocketResponseSchema().parse(message);
        if (response.error) {
          finish(new Error("Replay server rejected the command"));
          return;
        }
        finish(null, ReplayMethods()[request.method].result.parse(response.result));
      } catch {
        finish(new Error("Replay server returned an invalid response"));
      }
    });
  });
}

if (process.argv[1] && NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url)) {
  try {
    const request = parseReplayArguments(process.argv.slice(2));
    console.log(JSON.stringify(await requestReplay(request)));
  } catch (error) {
    console.error(error instanceof Error ? error.message.replace(/[\r\n]+/g, " ") : "Replay command failed");
    process.exitCode = 1;
  }
}

import { runBoundary, startBoundary } from "@mcode/shared/effect";
import sdkMetadata from "../../../../node_modules/@anthropic-ai/claude-agent-sdk/package.json" with { type: "json" };
import * as NodeChildProcess from "node:child_process";
import type { ProviderHostPorts } from "../../../host-ports.js";
import { ProviderRuntimeEventSchema, type ProviderRuntimeEvent } from "@mcode/contracts/events/provider-runtime-event";

/** Supplies the complete provider host contract without external processes or credentials. */
export function mockShutdownHost(
  onEvent: (event: ProviderRuntimeEvent) => void,
  turns: ProviderHostPorts["turns"] = {
    open: async () => ({ kind: "declined", reason: "unavailable" }),
    settleBackgroundTool: async () => {},
  },
): ProviderHostPorts {
  return {
    occupancy: { read: () => ({ held: false, lastActivityAt: null, lastUserTurnAt: null }), openSession: () => 1, closeSession: () => {}, nativeChanged: () => {} },
    runtime: { platform: "linux", architecture: "x64", nodeAbi: "127" },
    effect: { runner: { run: runBoundary, start: startBoundary } },
    environment: { snapshot: () => ({}) },
    // Shutdown tests drive a real child through the production spawn hook, so the port launches it as the server host would.
    processes: { spawnStdio: (request) => NodeChildProcess.spawn(request.command, [...request.args], {
      cwd: request.cwd, env: request.env, signal: request.signal, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    }), open: () => { throw new Error("mock-shutdown-host.ts fixture does not support process sessions"); }, run: async ({ args }) => { if (args?.[0] === "--version") return { stdout: `${sdkMetadata.claudeCodeVersion} (Claude Code)`, stderr: "" }; throw new Error("mock-shutdown-host.ts fixture does not support process runs"); }, attach: () => {}, terminateTree: async () => {} },
    browser: {
      stage: () => ({ leaseId: "shutdown-test", expiresAt: Date.now() + 60_000 }),
      releaseSession: () => 0, isConfigured: () => false, issue: () => null,
      refresh: (leaseId) => ({ ok: false, leaseId, reason: "unconfigured" }),
      release: (leaseId) => ({ leaseId, released: false }), revokeCredential: () => false,
    },
    mcode: { attach: async () => null, close: async () => {} },
    grants: { consume: () => false },
    turns,
    events: {
      submit: async (batch) => {
        for (const draft of batch.events) {
          if (draft.payload.type !== "item.recorded" || draft.payload.item.payload.projection !== "providerRuntimeEvent") continue;
          onEvent(ProviderRuntimeEventSchema().parse(draft.payload.item.payload.runtimeEvent));
        }
        return {
          commit: {
            outcome: "committed", conversationRevision: 0, rosterRevision: 0,
            acceptedThrough: 0, durableThrough: 0, eventCount: batch.events.length,
          },
          delivery: { ingress: "queued" },
        };
      },
    },
  };
}

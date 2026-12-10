import { describe, expect, it, vi } from "vitest";
import type { NativeAgentProvider } from "@mcode/providers";
import type { Settings } from "@mcode/contracts/models/settings";
import type { ProviderFactoryInput, ProviderHostPorts } from "@mcode/providers";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { registerClaudeProvider } from "../claude-provider-registration.js";
import { registerCodexProvider } from "../codex-provider-registration.js";
import { registerCursorProvider } from "../cursor-provider-registration.js";

function inertHost(platform: NodeJS.Platform) {
  const io = vi.fn(() => { throw new Error("Construction must stay inert"); });
  const host: ProviderHostPorts = {
    occupancy: { read: () => ({ held: false, lastActivityAt: null, lastUserTurnAt: null }), openSession: () => 1, closeSession: () => {}, nativeChanged: () => {} },
    runtime: { platform, architecture: "x64", nodeAbi: "127" },
    environment: { snapshot: io },
    processes: { open: () => { throw new Error("provider-registration.test.ts fixture does not support process sessions"); }, run: async () => { throw new Error("provider-registration.test.ts fixture does not support process runs"); }, attach: io, terminateTree: io },
    browser: {
      stage: io, releaseSession: io, isConfigured: io, issue: io,
      refresh: io, release: io, revokeCredential: io,
    },
    mcode: { attach: io, close: io },
    grants: { consume: io },
    events: { submit: io },
    turns: { open: io, settleBackgroundTool: io },
    effect: { runner: { run: runBoundary, start: startBoundary } },
  };
  return { host, io };
}

type Register = (registry: { registerInstance: (token: string, provider: NativeAgentProvider) => unknown }, input: ProviderFactoryInput) => NativeAgentProvider;

const cases: ReadonlyArray<{
  id: string;
  platform: NodeJS.Platform;
  register: Register;
  input: (host: ProviderHostPorts) => ProviderFactoryInput;
  tokens: readonly string[];
}> = [
  {
    id: "claude",
    platform: "win32",
    register: registerClaudeProvider,
    input: (host) => ({
      configuration: { cliPath: "claude", idleSessionTtlMs: 600_000 },
      host,
      claude: { skills: { list: async () => [] } },
    }),
    tokens: ["NativeAgentProvider", "ClaudeProvider"],
  },
  {
    id: "codex",
    platform: "linux",
    register: registerCodexProvider,
    input: (host) => ({
      configuration: { cliPath: "codex", idleSessionTtlMs: 600_000 },
      host,
      codex: {
        settings: { get: vi.fn(async () => ({ cliPath: "codex" })) },
        attachments: { persistGeneratedImageFromPath: vi.fn() },
        catalog: {
          currentSkills: vi.fn(() => []),
          listModels: vi.fn(async () => []),
          currentPrompts: vi.fn(() => []),
          refreshCustomPrompts: vi.fn(async () => ({ prompts: [] })),
          shutdown: vi.fn(async () => undefined),
        },
      },
    }) as unknown as ProviderFactoryInput,
    tokens: ["NativeAgentProvider"],
  },
  {
    id: "cursor",
    platform: "linux",
    register: registerCursorProvider,
    input: (host) => ({
      configuration: { cliPath: "cursor-agent", idleSessionTtlMs: 600_000 },
      host,
      cursor: {
        settings: { get: () => ({} as Settings) },
        skills: { list: async () => [] },
      },
    }),
    tokens: ["NativeAgentProvider"],
  },
];

describe("provider registration", () => {
  it.each(cases)("registers one usable $id lifecycle owner under its server tokens without host I/O", ({ id, platform, register, input, tokens }) => {
    const { host, io } = inertHost(platform);
    const registerInstance = vi.fn();

    const provider = register({ registerInstance, resolve: () => host.effect.runner }, input(host));

    expect(registerInstance.mock.calls).toEqual(tokens.map((token) => [token, provider]));
    expect(provider.id).toBe(id);
    expect(provider.sendTurn).toBeTypeOf("function");
    expect(io).not.toHaveBeenCalled();
  });
});

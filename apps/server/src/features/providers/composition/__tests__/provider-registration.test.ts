import { describe, expect, it, vi } from "vitest";
import type { NativeAgentProvider } from "@mcode/providers";
import { SettingsSchema } from "@mcode/contracts/models/settings";
import type { ProviderFactoryInput, ProviderHostPorts } from "@mcode/providers";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { registerClaudeProvider } from "../claude-provider-registration.js";
import { registerCodexProvider } from "../codex-provider-registration.js";
import { registerCursorProvider } from "../cursor-provider-registration.js";
import { registerCopilotProvider } from "../copilot-provider-registration.js";
import { registerDevinProvider } from "../devin-provider-registration.js";
import { registerOpenCodeProvider } from "../opencode-provider-registration.js";
import { ProviderResources } from "../provider-resources.js";
import { createProviderAdapters } from "../register-providers.js";

const { startProcess } = vi.hoisted(() => ({ startProcess: vi.fn(() => { throw new Error("Provider construction must not start a process"); }) }));
vi.mock("../../../../runtime/process/process-start-worker-client.js", () => ({ sharedProcessStartWorkerClient: () => ({ run: startProcess }) }));

function inertHost(platform: NodeJS.Platform) {
  const io = vi.fn(() => { throw new Error("Construction must stay inert"); });
  const host: ProviderHostPorts = {
    occupancy: { read: () => ({ held: false, lastActivityAt: null, lastUserTurnAt: null }), openSession: () => 1, closeSession: () => {}, nativeChanged: () => {} },
    runtime: { platform, architecture: "x64", nodeAbi: "127" },
    environment: { snapshot: io },
    processes: { open: io, run: io, attach: io, terminateTree: io },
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

type Register = (input: () => ProviderFactoryInput, resources: Pick<typeof ProviderResources.Service, "register">) => NativeAgentProvider;

const cases: ReadonlyArray<{
  id: string;
  platform: NodeJS.Platform;
  register: Register;
  input: (host: ProviderHostPorts) => ProviderFactoryInput;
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
        attachments: { persistGeneratedImageFromPath: () => { throw new Error("Attachments are unused during construction"); } },
        catalog: {
          currentSkills: vi.fn(() => []),
          listModels: vi.fn(async () => []),
          currentPrompts: vi.fn(() => []),
          refreshCustomPrompts: vi.fn(async () => ({ prompts: [] })),
          shutdown: vi.fn(async () => undefined),
        },
      },
    }),
  },
  {
    id: "cursor",
    platform: "linux",
    register: registerCursorProvider,
    input: (host) => ({
      configuration: { cliPath: "cursor-agent", idleSessionTtlMs: 600_000 },
      host,
      cursor: {
        settings: { get: () => SettingsSchema().parse({}) },
        skills: { list: async () => [] },
      },
    }),
  },
  {
    id: "copilot",
    platform: "linux",
    register: registerCopilotProvider,
    input: (host) => ({
      configuration: { cliPath: "copilot", idleSessionTtlMs: 600_000 }, host,
      copilot: { launch: { resolve: () => { host.environment.snapshot(); throw new Error("Launch resolution is unused during construction"); } } },
    }),
  },
  {
    id: "devin",
    platform: "linux",
    register: registerDevinProvider,
    input: (host) => ({
      configuration: { cliPath: "devin", idleSessionTtlMs: 600_000 }, host,
      devin: { settings: { get: () => SettingsSchema().parse({}) } },
    }),
  },
  {
    id: "opencode",
    platform: "linux",
    register: registerOpenCodeProvider,
    input: (host) => ({
      configuration: { cliPath: "opencode", idleSessionTtlMs: 600_000 }, host,
      opencode: {
        settings: { get: () => SettingsSchema().parse({}) },
        processScope: { create: () => { throw new Error("Process scopes are unused during construction"); } },
      },
    }),
  },
];

describe("provider registration", () => {
  function buildAdapters() {
    const { host, io } = inertHost("win32");
    const resources = ProviderResources.make();
    const adapters = createProviderAdapters({
      host, resources, settings: { get: () => SettingsSchema().parse({}) },
      skills: { list: async () => [] },
      attachments: { persistGeneratedImageFromPath: io },
      catalog: {
        currentSkills: () => [], listModels: async () => [], currentPrompts: () => [],
        refreshCustomPrompts: async () => ({ prompts: [] }), shutdown: async () => {},
      },
      processScopes: { create: io },
    });
    return { adapters, resources, io };
  }

  it("shares every explicitly built adapter with the registry", async () => {
    const { adapters, resources } = buildAdapters();
    try {
      const ordered = [adapters.claude, adapters.codex, adapters.copilot, adapters.cursor, adapters.devin, adapters.opencode];
      expect(resources.nativeRegistry.resolveAll().map((provider) => provider.id)).toEqual(["claude", "codex", "copilot", "cursor", "devin", "opencode"]);
      for (const provider of ordered) {
        expect(resources.nativeRegistry.resolve(provider.id)).toBe(provider);
      }
      expect(resources.nativeRegistry.resolve("claude")).toBe(adapters.claude);
      expect(resources.nativeRegistry.resolve("cursor")).toBe(adapters.cursor);
      expect(resources.nativeRegistry.resolve("claude")).toBe(adapters.claude);
      expect(resources.nativeRegistry.resolve("cursor")).toBe(adapters.cursor);
      expect(() => resources.nativeRegistry.resolve("gemini")).toThrow();
    } finally {
      await runBoundary(resources.nativeRegistry.shutdown());
    }
  });

  it("constructs the complete adapter graph without process or host I/O", async () => {
    startProcess.mockClear();
    const { resources, io } = buildAdapters();
    try {
      expect(io).not.toHaveBeenCalled();
      expect(startProcess).not.toHaveBeenCalled();
    } finally {
      await runBoundary(resources.nativeRegistry.shutdown());
    }
  });

  it.each(cases)("registers one usable $id lifecycle owner without host I/O", async ({ id, platform, register, input }) => {
    const { host, io } = inertHost(platform);
    const resources = ProviderResources.make();
    try {
      const provider = register(() => input(host), resources);

      expect(resources.nativeRegistry.resolve(provider.id)).toBe(provider);
      expect(resources.nativeRegistry.resolveAll()).toEqual([provider]);
      expect(provider.id).toBe(id);
      expect(provider.sendTurn).toBeTypeOf("function");
      expect(io).not.toHaveBeenCalled();
      expect(() => resources.nativeRegistry.resolve("gemini")).toThrow();
    } finally {
      await runBoundary(resources.nativeRegistry.shutdown());
    }
  });
});

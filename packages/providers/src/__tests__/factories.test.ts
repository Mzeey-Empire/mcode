import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { describe, expect, it, vi } from "vitest";
import { getDefaultSettings, type Settings } from "@mcode/contracts/models/settings";
import {
  createClaudeProvider,
  createCodexProvider,
  createCopilotProvider,
  createCursorProvider,
  createOpenCodeProvider,
  type ProviderFactoryInput,
  type ProviderHostPorts,
} from "../index.js";
import { providerProtocolBinding } from "../private/factory.js";

function createHostPorts(): ProviderHostPorts {
  return {
    occupancy: { read: vi.fn(() => ({ held: false, lastActivityAt: null, lastUserTurnAt: null })), openSession: vi.fn(() => 1), closeSession: vi.fn(), nativeChanged: vi.fn() },
    runtime: { platform: "linux", architecture: "x64", nodeAbi: "127" },
    effect: { runner: { run: vi.fn(runBoundary), start: startBoundary } },
    environment: { snapshot: vi.fn(() => ({})) },
    processes: {
      run: vi.fn(async () => { throw new Error("factories.test.ts fixture does not support process runs"); }),
      attach: vi.fn(),
      terminateTree: vi.fn(async () => undefined),
    },
    browser: {
      stage: vi.fn(() => ({ leaseId: "lease-1", expiresAt: Date.now() + 1_000 })),
      releaseSession: vi.fn(() => 0),
      isConfigured: vi.fn(() => false),
      issue: vi.fn(() => null),
      refresh: vi.fn((leaseId: string) => ({ ok: false as const, leaseId, reason: "not-found" as const })),
      release: vi.fn((leaseId: string) => ({ leaseId, released: false })),
      revokeCredential: vi.fn(() => false),
    },
    mcode: { attach: vi.fn(async () => null), close: vi.fn(async () => undefined) },
    grants: { consume: vi.fn(() => false) },
    events: { submit: vi.fn(async () => undefined) },
  };
}

function createInput(): ProviderFactoryInput {
  return {
    configuration: {
      cliPath: "provider-cli",
      idleSessionTtlMs: 600_000,
    },
    host: createHostPorts(),
    claude: { skills: { list: async () => [] } },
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
    copilot: { launch: { resolve: vi.fn(async () => ({ cliPath: "copilot", env: {} })) } },
    opencode: { settings: { get: vi.fn(getDefaultSettings) }, processScope: { create: vi.fn(() => null) } },
    cursor: {
      settings: { get: vi.fn(() => ({} as Settings)) },
      skills: { list: vi.fn(async () => []) },
    },
  };
}

describe("Provider factories", () => {
  it.each([
    ["claude", createClaudeProvider],
    ["codex", createCodexProvider],
    ["copilot", createCopilotProvider],
    ["cursor", createCursorProvider],
    ["opencode", createOpenCodeProvider],
  ] as const)("creates an inert %s Provider boundary", (id, createProvider) => {
    const input = createInput();

    const provider = createProvider(input);

    expect(provider.id).toBe(id);
    expect(provider.descriptor.id).toBe(id);
    if (id === "codex") {
      expect(provider.sendTurn).toBeTypeOf("function");
      expect(provider.descriptor.capabilities).toEqual([
        { name: "build", support: "supported" },
        { name: "plan", support: "supported" },
        { name: "goals", support: "supported" },
        { name: "permissions", support: "supported" },
        { name: "usage", support: "supported" },
        { name: "session-eviction", support: "supported" },
        { name: "orchestration", support: "supported" },
        { name: "browser-access", support: "supported" },
        { name: "thread-control", support: "supported" },
        { name: "child-cancellation", support: "supported" },
        { name: "turn-diff", support: "supported" },
        { name: "approval-review", support: "supported" },
        { name: "session-resume", support: "supported" },
        // No CLI version is cached yet, and steering needs one.
        { name: "turn-steer", support: "unsupported" },
      ]);
      expect(provider.descriptor.capabilities).not.toContainEqual(
        { name: "provider-continuation", support: "supported" },
      );
    }
    if (id === "cursor") {
      expect(provider.sendTurn).toBeTypeOf("function");
      expect(provider.descriptor.capabilities).toContainEqual(
        { name: "provider-continuation", support: "unsupported" },
      );
      expect(provider.descriptor.capabilities).toContainEqual(
        { name: "child-cancellation", support: "unsupported" },
      );
    }
    if (id === "opencode") {
      expect(provider.sendTurn).toBeTypeOf("function");
      expect(provider.descriptor.capabilities).toEqual([
        { name: "build", support: "supported" },
        { name: "plan", support: "supported" },
        { name: "permissions", support: "supported" },
        { name: "session-eviction", support: "supported" },
        { name: "turn-diff", support: "supported" },
        { name: "session-resume", support: "supported" },
        { name: "turn-steer", support: "unsupported" },
      ]);
      expect(input.opencode?.settings.get).not.toHaveBeenCalled();
      expect(input.opencode?.processScope.create).not.toHaveBeenCalled();
    }
    const hostPortMethods = Object.entries(input.host)
      .filter(([name]) => name !== "runtime")
      .flatMap(([name, port]) => name === "effect" ? [input.host.effect.runner.run] : Object.values(port));
    const hostPortCalls = hostPortMethods.flatMap(
      (method) => (method as { mock: { calls: unknown[][] } }).mock.calls,
    );
    expect(hostPortCalls).toEqual([]);
  });

  it("rejects invalid configuration before it creates a Provider", () => {
    const input = createInput();
    input.configuration.idleSessionTtlMs = 0;

    expect(() => createCodexProvider(input)).toThrow("idleSessionTtlMs");
  });

  it("rejects an incomplete host-port bundle", () => {
    const input = createInput();
    const incompleteHost = { ...input.host, events: undefined };

    expect(() => createCodexProvider({ ...input, host: incompleteHost as never })).toThrow(
      "events.submit",
    );
  });

  it("does not expose private runtime or protocol machinery", async () => {
    const publicApi = await import("../index.js");

    expect(publicApi).not.toHaveProperty("SessionRuntime");
    expect(publicApi).not.toHaveProperty("ProtocolAdapter");
    expect(publicApi).not.toHaveProperty("AcpSessionRuntime");
  });

  it("composes Cursor with bounded private ACP protocol machinery", () => {
    const cursor = createCursorProvider(createInput());
    const protocol = providerProtocolBinding(cursor);

    expect(protocol?.kind).toBe("acp");
    expect(protocol?.encodeRequest("session/new", { cwd: "/repo" })).toBe(
      '{"jsonrpc":"2.0","method":"session/new","params":{"cwd":"/repo"}}',
    );
    expect(() => protocol?.encodeRequest("session/prompt", "x".repeat(1_048_576))).toThrow(
      "maximum encoded size",
    );
  });

  it("rejects incomplete Cursor-specific ports", () => {
    const input = createInput();
    input.cursor = { settings: { get: vi.fn(() => ({} as Settings)) } } as never;

    expect(() => createCursorProvider(input)).toThrow("skills.list");
  });

  it("rejects missing OpenCode-specific ports", () => {
    const input = createInput();
    delete input.opencode;

    expect(() => createOpenCodeProvider(input)).toThrow(TypeError);
  });
});

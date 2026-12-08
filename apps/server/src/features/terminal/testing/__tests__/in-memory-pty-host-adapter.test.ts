import { describe, expect, it } from "vitest";
import { InMemoryPtyHostAdapter } from "../in-memory-pty-host-adapter.js";

const UUID = "abcdef12-abcd-4abc-8abc-abcdefabcdef";
const SECOND_UUID = "12345678-abcd-4abc-8abc-abcdefabcdef";

const createRequest = (sessionId = UUID) => ({
  sessionId,
  hostGeneration: "7",
  launch: {
    requestedProfileId: "automatic" as const,
    resolvedProfile: {
      id: "certified:windows-powershell-7" as const,
      name: "PowerShell 7",
      executable: "pwsh.exe",
      arguments: [],
      source: "certified" as const,
      platform: "windows" as const,
    },
    scope: { kind: "workspace" as const, workspaceId: UUID },
    arguments: [],
  },
  cwd: "C:\\repo",
  protectedEnv: [],
  cols: 80,
  rows: 24,
});

describe("InMemoryPtyHostAdapter", () => {
  it("runs create, command, output, inspection, and close through the strict host seam", async () => {
    const adapter = new InMemoryPtyHostAdapter("7");
    const events: string[] = [];
    adapter.subscribe((event) => events.push(event.kind));
    // Output stays in the data plane, as it stays in the IO worker.
    adapter.terminalData.subscribeTerminalData((event) => {
      if (event.kind === "legacyData") events.push(`data:${event.seq}:${new TextDecoder().decode(event.bytes)}`);
    });
    await expect(adapter.start()).resolves.toEqual({ hostGeneration: "7", state: "healthy" });
    await expect(
      adapter.create(createRequest()),
    ).resolves.toMatchObject({ state: "running", containment: "job-object" });
    adapter.route({ ptyId: "terminal", hostSessionId: UUID, hostGeneration: "7", phase: "shell" });
    adapter.terminalData.legacyResume("terminal");
    await adapter.write("terminal", "echo ok");
    adapter.emitOutput(UUID, new TextEncoder().encode("ok\r\n"));
    await expect(adapter.inspectChildren(UUID, "7")).resolves.toEqual({ hasChildren: false });
    await adapter.close({ ptyId: "terminal", sessionId: UUID, hostGeneration: "7", reason: "user" });
    expect(events).toEqual([
      "ready",
      "containment",
      "running",
      "commandAck",
      "data:1:ok\r\n",
      "exit",
    ]);
  });

  it("rejects stale generation before child inspection", async () => {
    const adapter = new InMemoryPtyHostAdapter("7");
    await adapter.start();
    await adapter.create(createRequest());
    await expect(adapter.inspectChildren(UUID, "8")).rejects.toThrow(/generation/i);
  });

  it("reuses a started host and rejects duplicate sessions and unrouted commands", async () => {
    const adapter = new InMemoryPtyHostAdapter("7");
    await adapter.start();
    await expect(adapter.start()).resolves.toEqual({ hostGeneration: "7", state: "healthy" });
    await adapter.create(createRequest());
    await expect(adapter.create(createRequest())).rejects.toThrow(/already exists/i);
    await expect(adapter.write("unrouted", "a")).rejects.toThrow(/PTY not found/);
  });

  it("emits exits for open sessions and releases listeners during shutdown", async () => {
    const adapter = new InMemoryPtyHostAdapter("7");
    const events: string[] = [];
    adapter.subscribe((event) => events.push(`${event.kind}:${"sessionId" in event ? event.sessionId : "host"}`));
    await adapter.start();
    await adapter.create(createRequest());
    await adapter.create(createRequest(SECOND_UUID));

    await adapter.shutdown();
    expect(events.slice(-2)).toEqual([`exit:${UUID}`, `exit:${SECOND_UUID}`]);

    await adapter.start();
    expect(events.slice(-1)).toEqual([`exit:${SECOND_UUID}`]);
  });
});

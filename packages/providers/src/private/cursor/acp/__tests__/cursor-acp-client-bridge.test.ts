import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import { getDefaultSettings } from "@mcode/contracts/models/settings";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CursorAcpClientBridge } from "../cursor-acp-client-bridge.js";
import type { CursorAcpSessionEntry } from "../../cursor-session-state.js";

describe("Cursor ACP workspace file callbacks", () => {
  let directory: string;
  const bridge = new CursorAcpClientBridge({
    settings: { get: getDefaultSettings },
    publishEvent: () => {},
    publishNativeTurnDiff: () => {},
    emitApprovalRequest: () => {},
    emitApprovalResolved: () => {},
    emitPlanCaptured: () => {},
  });

  beforeEach(async () => {
    directory = await NodeFSPromises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cursor-bridge-"));
  });

  afterEach(async () => {
    await NodeFSPromises.rm(directory, { recursive: true, force: true });
  });

  it("acknowledges nested writes only after complete UTF-8 contents are readable", async () => {
    const client = bridge.createClient({ cwd: directory } as CursorAcpSessionEntry);
    await client.writeTextFile!({ sessionId: "session", path: "nested/日本語.txt", content: "Café\n日本語" });
    expect(await NodeFSPromises.readFile(NodePath.join(directory, "nested/日本語.txt"), "utf8")).toBe("Café\n日本語");
    expect(await client.readTextFile!({ sessionId: "session", path: "nested/日本語.txt" })).toEqual({ content: "Café\n日本語" });
  });

  it("keeps missing and unreadable reads empty and rejects escaped paths", async () => {
    expect(await bridge.readWorkspaceFile(directory, "missing")).toBe("");
    expect(await bridge.readWorkspaceFile(directory, ".")).toBe("");
    await expect(bridge.readWorkspaceFile(directory, "../outside")).rejects.toThrow("Path outside workspace");
    await expect(bridge.writeWorkspaceFile(directory, "../outside", "content")).rejects.toThrow("Path outside workspace root");
  });

  it("propagates write failures without acknowledging success or replacing prior bytes", async () => {
    await NodeFSPromises.writeFile(NodePath.join(directory, "parent"), "original");
    const client = bridge.createClient({ cwd: directory } as CursorAcpSessionEntry);
    await expect(client.writeTextFile!({ sessionId: "session", path: "parent/child", content: "replacement" })).rejects.toHaveProperty("code");
    expect(await NodeFSPromises.readFile(NodePath.join(directory, "parent"), "utf8")).toBe("original");
  });
});

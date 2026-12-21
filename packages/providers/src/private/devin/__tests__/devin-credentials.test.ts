import * as NodeFSPromises from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { describeDevinAuth, resolveDevinAcpCredentials } from "../devin-credentials.js";

describe("Devin credential files", () => {
  let root: string;
  beforeEach(async () => {
    root = await NodeFSPromises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "devin-credentials-"));
  });
  afterEach(async () => {
    await NodeFSPromises.rm(root, { recursive: true, force: true });
  });

  it.each(["linux", "win32"] as const)("preserves environment and file precedence on %s", async (platform) => {
    const preferred = NodePath.join(root, "preferred");
    const fallback = platform === "win32"
      ? NodePath.join(root, "AppData", "Roaming")
      : NodePath.join(root, ".local", "share");
    for (const directory of [preferred, fallback]) {
      await NodeFSPromises.mkdir(NodePath.join(directory, "devin"), { recursive: true });
    }
    const preferredFile = NodePath.join(preferred, "devin", "credentials.toml");
    await NodeFSPromises.writeFile(preferredFile, 'windsurf_api_key = "preferred-key"\napi_server_url = "https://example.com"');
    await NodeFSPromises.writeFile(NodePath.join(fallback, "devin", "credentials.toml"), '[account]\nwindsurf_api_key = "fallback-key"');
    const env = { HOME: root, USERPROFILE: root, APPDATA: preferred, XDG_DATA_HOME: preferred };
    expect(await resolveDevinAcpCredentials({ ...env, WINDSURF_API_KEY: " first ", DEVIN_API_KEY: "second", windsurf_api_key: "third" }, platform))
      .toEqual({ apiKey: "first", apiServerUrl: undefined });
    expect(await resolveDevinAcpCredentials({ ...env, DEVIN_API_KEY: "second", windsurf_api_key: "third" }, platform))
      .toEqual({ apiKey: "second", apiServerUrl: undefined });
    expect(await resolveDevinAcpCredentials({ ...env, windsurf_api_key: "third" }, platform))
      .toEqual({ apiKey: "third", apiServerUrl: undefined });
    expect(await resolveDevinAcpCredentials(env, platform))
      .toEqual({ apiKey: "preferred-key", apiServerUrl: "https://example.com/" });
    await NodeFSPromises.writeFile(preferredFile, "invalid = [");
    expect(await resolveDevinAcpCredentials(env, platform)).toEqual({ apiKey: "fallback-key" });
    await NodeFSPromises.rm(preferredFile);
    expect(await resolveDevinAcpCredentials(env, platform)).toEqual({ apiKey: "fallback-key" });
    expect(await describeDevinAuth(env, platform)).toEqual({ auth: { state: "signed_in" } });
  });

  it("preserves the missing credential failure and signed-out action", async () => {
    const env = { HOME: root, XDG_DATA_HOME: root };
    await expect(async () => resolveDevinAcpCredentials(env, "linux")).rejects.toMatchObject({
      message: "Devin credentials not found. Run `devin auth login` or set WINDSURF_API_KEY.",
      failure: { kind: "auth", code: "missing_credentials" },
    });
    expect(await describeDevinAuth(env, "linux")).toEqual({
      auth: { state: "signed_out", signIn: { kind: "terminal", argv: ["devin", "auth", "login"] } },
    });
  });
});

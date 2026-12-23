import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ProviderProcessRunner } from "../../host-ports.js";
import { checkCodexVersion, clearVersionCache, currentCodexVersion, warmCodexVersionCache } from "../../private/codex/codex-version.js";

const run = vi.fn<ProviderProcessRunner>();

describe("checkCodexVersion", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("uses the replay probe cache and forbids an uncached provider launch", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("MCODE_PROVIDER_REPLAY_MODE", "replay");
    expect((await checkCodexVersion("codex", run)).ok).toBe(false);
    expect(run).not.toHaveBeenCalled();
    await warmCodexVersionCache("codex", async () => ({ stdout: "codex-cli 0.118.0", stderr: "" }));
    expect(await checkCodexVersion("codex", run)).toEqual({ ok: true, version: "0.118.0" });
    expect(run).not.toHaveBeenCalled();
  });

  it("replaces the selected recording version for every CLI path and fails closed on a missing version", async () => {
    await warmCodexVersionCache("/custom/codex", async () => ({ stdout: "codex-cli 0.99.0", stderr: "" }));
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("MCODE_PROVIDER_REPLAY_MODE", "replay");
    for (const version of ["0.118.0", "0.178.0"]) {
      await warmCodexVersionCache("codex", async () => ({ stdout: `codex-cli ${version}`, stderr: "" }));
      expect(await checkCodexVersion("codex", run)).toEqual({ ok: true, version });
      expect(await checkCodexVersion("/custom/codex", run)).toEqual({ ok: true, version });
      expect(currentCodexVersion("/custom/codex")).toBe(version);
    }
    for (const probe of [async () => ({ stdout: "missing", stderr: "" }), async () => { throw new Error("missing probe"); }]) {
      await warmCodexVersionCache("codex", probe);
      expect((await checkCodexVersion("codex", run)).ok).toBe(false);
      expect((await checkCodexVersion("/custom/codex", run)).ok).toBe(false);
      expect(currentCodexVersion("/custom/codex")).toBeNull();
    }
    expect(run).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
    expect(await checkCodexVersion("/custom/codex", run)).toEqual({ ok: true, version: "0.99.0" });
  });


  beforeEach(() => {
    run.mockReset();
    clearVersionCache();
  });

  it.each(["codex", "/custom/path/codex"])("preserves missing-install guidance for %s", async path => {
    run.mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" }));
    const expected = path === "codex"
      ? "Codex CLI not found. Install it with: npm install -g @openai/codex\n\nOr set a custom path in Settings > Providers > Codex CLI path."
      : 'Codex CLI not found at "/custom/path/codex". Check the path in Settings > Providers > Codex CLI path.';
    expect(await checkCodexVersion(path, run)).toEqual({ ok: false, error: expected });
  });

  it.each([
    { code: "ETIMEDOUT" },
    { code: null, killed: true, signal: "SIGTERM" },
  ])("preserves timeout guidance for runner failure %j", async fields => {
    run.mockRejectedValue(Object.assign(new Error("timeout"), fields));
    expect(await checkCodexVersion("codex", run)).toEqual({
      ok: false,
      error: "Codex CLI timed out (5s). The CLI may be slow to start. Check your network or set a custom path in Settings > Providers > Codex CLI path.",
    });
  });

  it("awaits a pending probe before publishing the installed version", async () => {
    let release!: (output: { stdout: string; stderr: string }) => void;
    run.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const pending = checkCodexVersion("codex", run);
    expect(currentCodexVersion()).toBeNull();
    release({ stdout: "", stderr: "codex-cli 0.118.0 (build xyz)" });
    expect(await pending).toEqual({ ok: true, version: "0.118.0" });
    expect(currentCodexVersion()).toBe("0.118.0");
    expect(run.mock.calls).toEqual([[{ command: "codex", args: ["--version"], shell: true, timeout: 5000 }]]);
  });

  it("rejects shell metacharacters without starting a process", async () => {
    for (const path of ["codex; bad", "`$(bad)`", "codex'--bad", "path with spaces/codex"]) {
      expect(await checkCodexVersion(path, run)).toEqual({ ok: false, error: `Codex CLI path contains invalid characters: "${path}"` });
    }
    expect(run).not.toHaveBeenCalled();
  });

  it("caches prereleases until invalidated and keeps paths independent", async () => {
    run.mockResolvedValueOnce({ stdout: "codex-cli 1.0.0-beta.2", stderr: "" })
      .mockResolvedValueOnce({ stdout: "codex-cli 1.1.0", stderr: "" })
      .mockResolvedValueOnce({ stdout: "codex-cli 1.0.0", stderr: "" });
    expect(await checkCodexVersion("codex", run)).toEqual({ ok: true, version: "1.0.0-beta.2" });
    expect(await checkCodexVersion("codex", run)).toEqual({ ok: true, version: "1.0.0-beta.2" });
    expect(await checkCodexVersion("/other/codex", run)).toEqual({ ok: true, version: "1.1.0" });
    clearVersionCache();
    expect(await checkCodexVersion("codex", run)).toEqual({ ok: true, version: "1.0.0" });
  });

  it.each(["nonzero exit", "malformed output", "output limit"])("retries after %s instead of caching failure", async failure => {
    if (failure === "malformed output") run.mockResolvedValueOnce({ stdout: "not a version", stderr: "" });
    else run.mockRejectedValueOnce(Object.assign(new Error("failed"), {
      code: failure === "nonzero exit" ? 1 : "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", killed: true,
    }));
    run.mockResolvedValueOnce({ stdout: "codex-cli 0.119.0", stderr: "" });
    expect(await checkCodexVersion("codex", run)).toMatchObject({ ok: false, error: expect.stringContaining("CLI not found") });
    expect(await checkCodexVersion("codex", run)).toEqual({ ok: true, version: "0.119.0" });
  });
});

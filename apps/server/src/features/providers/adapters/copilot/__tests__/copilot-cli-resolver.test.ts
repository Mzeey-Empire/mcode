import { describe, it, expect, beforeEach } from "vitest";
import * as NodePath from "node:path";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import {
  resolveCopilotCli,
  createNodeResolverIO,
  clearResolutionCache,
  formatCopilotNotFoundMessage,
  type CopilotCliResolverIO,
} from "../copilot-cli-resolver.js";

/** Builds a seeded ResolverIO. `exec` keys are `[command, ...args].join(" ")`. */
function fakeIO(opts: {
  platform?: NodeJS.Platform;
  files?: Record<string, string>;
  existsExtra?: string[];
  exec?: Record<string, string | null>;
}): CopilotCliResolverIO {
  const files = opts.files ?? {};
  const existsSet = new Set([...Object.keys(files), ...(opts.existsExtra ?? [])]);
  const execMap = opts.exec ?? {};
  return {
    platform: opts.platform ?? "linux",
    exists: async (p) => existsSet.has(p),
    readFile: async (p) => (p in files ? files[p]! : null),
    exec: async (command, args) => {
      const key = [command, ...args].join(" ");
      return key in execMap ? execMap[key]! : null;
    },
  };
}

const COPILOT_PKG = (version: string) =>
  JSON.stringify({ name: "@github/copilot", version });

const NOT_FOUND_MESSAGE = "GitHub Copilot CLI not found. Install it with: npm install -g @github/copilot\n\n" +
  "Or set a custom path in Settings > Providers > Copilot CLI path.";

/** Help text that satisfies the SDK capability probe via documented flags. */
const SDK_COMPAT_HELP = "  --headless  Run the CLI as a headless server";

/** Help text for 1.x CLIs that document `--acp` instead of `--headless`. */
const SDK_ACP_HELP = "  --acp  Start as Agent Client Protocol server";

/** Adds `--help` entries for CLI paths that should pass the SDK capability check. */
function withSdkHelp(exec: Record<string, string | null>, entries: string[]): Record<string, string | null> {
  const out = { ...exec };
  for (const entry of entries) {
    out[`${entry} --help`] = SDK_COMPAT_HELP;
  }
  return out;
}

describe("createNodeResolverIO", () => {
  it("trims successful probe output", async () => {
    const io = createNodeResolverIO({}, "win32", async () => ({ stdout: "  1.0.57\n", stderr: "" }));
    expect(await io.exec("copilot", ["--version"])).toBe("1.0.57");
  });

  it("returns null for empty output", async () => {
    const io = createNodeResolverIO({}, "linux", async () => ({ stdout: " \n", stderr: "" }));
    expect(await io.exec("copilot", ["--version"])).toBeNull();
  });

  it("discards output when the probe fails", async () => {
    const io = createNodeResolverIO({}, "win32", async () => {
      throw Object.assign(new Error("exit"), { code: 1, stdout: "partial" });
    });
    expect(await io.exec("copilot", ["--version"])).toBeNull();
  });
});

describe("resolveCopilotCli", () => {
  beforeEach(() => {
    clearResolutionCache();
  });

  it("waits for a missing configured path before falling through to discovery", async () => {
    const existence = Promise.withResolvers<boolean>();
    const commands: string[] = [];
    const io: CopilotCliResolverIO = {
      ...fakeIO({}),
      exists: () => existence.promise,
      exec: async (command) => { commands.push(command); return null; },
    };
    const resolution = resolveCopilotCli({ configuredPath: "/missing/copilot" }, io);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(commands).toEqual([]);
    existence.resolve(false);
    await expect(resolution).resolves.toEqual({
      source: "not-found", entry: null, version: null, message: NOT_FOUND_MESSAGE,
    });
    expect(commands).toEqual(["npm", "which", "gh"]);
  });

  it.each([
    ["current", "1.0.57", "npm-global"],
    ["old", "1.0.24", "not-found"],
    ["unreadable", null, "not-found"],
    ["missing", undefined, "not-found"],
  ] as const)("discovers a %s package through real filesystem probes", async (_name, version, source) => {
    const root = await NodeFS.promises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "copilot-discovery-"));
    try {
      const pkg = NodePath.join(root, "@github", "copilot");
      if (version !== undefined) {
        await NodeFS.promises.mkdir(pkg, { recursive: true });
        await NodeFS.promises.writeFile(NodePath.join(pkg, "index.js"), "fixture");
        const manifest = NodePath.join(pkg, "package.json");
        if (version === null) await NodeFS.promises.mkdir(manifest);
        else await NodeFS.promises.writeFile(manifest, COPILOT_PKG(version));
      }
      const io = createNodeResolverIO({}, "linux", async ({ command }) => ({
        stdout: command === "npm" ? root : "", stderr: "",
      }));
      const result = await resolveCopilotCli({}, io);
      if (source === "npm-global") {
        expect(result).toEqual({ source, entry: NodePath.join(pkg, "index.js"), version: "1.0.57" });
      } else {
        expect(result).toMatchObject({ source: "not-found", entry: null, version: null });
        if (version === "1.0.24") expect("message" in result && result.message).toContain("1.0.24 is too old");
        else expect("message" in result && result.message).toBe(NOT_FOUND_MESSAGE);
      }
    } finally {
      await NodeFS.promises.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves the Copilot CLI without blocking the event loop", async () => {
    const configured = "/tools/copilot";
    const probe = Promise.withResolvers<string | null>();
    const io: CopilotCliResolverIO = {
      ...fakeIO({ existsExtra: [configured] }),
      exec: () => probe.promise,
    };
    let settled = false;
    const resolution = resolveCopilotCli({ configuredPath: configured }, io).then((result) => {
      settled = true;
      return result;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    probe.resolve("GitHub Copilot CLI 1.0.57.");
    await expect(resolution).resolves.toEqual({ source: "configured", entry: configured, version: "1.0.57" });
  });

  it("shares each probe between concurrent resolutions with the same input", async () => {
    const configured = "/tools/copilot";
    const probe = Promise.withResolvers<string | null>();
    let calls = 0;
    const io: CopilotCliResolverIO = {
      ...fakeIO({ existsExtra: [configured] }),
      exec: () => {
        calls += 1;
        return probe.promise;
      },
    };
    const first = resolveCopilotCli({ configuredPath: configured }, io);
    const second = resolveCopilotCli({ configuredPath: ` ${configured} ` }, io);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(calls).toBe(1);
    probe.resolve("GitHub Copilot CLI 1.0.57.");
    const expected = { source: "configured", entry: configured, version: "1.0.57" };
    expect(await first).toEqual(expected);
    expect(await second).toEqual(expected);
    expect(calls).toBe(1);
  });

  it("does not cache a discovery that finishes after the cache was cleared", async () => {
    const configured = "/tools/copilot";
    const staleProbe = Promise.withResolvers<string | null>();
    const staleIO: CopilotCliResolverIO = {
      ...fakeIO({ existsExtra: [configured] }),
      exec: () => staleProbe.promise,
    };
    const stale = resolveCopilotCli({ configuredPath: configured }, staleIO);
    clearResolutionCache();
    staleProbe.resolve("GitHub Copilot CLI 1.0.57.");
    await stale;

    const updatedIO = fakeIO({
      existsExtra: [configured],
      exec: { [`${configured} --version`]: "GitHub Copilot CLI 1.0.60." },
    });
    expect(await resolveCopilotCli({ configuredPath: configured }, updatedIO)).toEqual({
      source: "configured",
      entry: configured,
      version: "1.0.60",
    });
  });

  it("returns not-found with the @github/copilot install command when nothing resolves", async () => {
    const res = await resolveCopilotCli({}, fakeIO({ platform: "linux" }));
    expect(res.source).toBe("not-found");
    expect(res.entry).toBeNull();
    expect(res.version).toBeNull();
    if (res.source === "not-found") {
      expect(res.message).toContain("npm install -g @github/copilot");
    }
  });

  it("uses the configured path verbatim and probes its version", async () => {
    const configured = "C:/tools/copilot.cmd";
    const io = fakeIO({
      platform: "win32",
      existsExtra: [configured],
      exec: withSdkHelp(
        { [`${configured} --version`]: "GitHub Copilot CLI 1.0.25." },
        [configured],
      ),
    });
    const res = await resolveCopilotCli({ configuredPath: configured }, io);
    expect(res).toMatchObject({ source: "configured", entry: configured, version: "1.0.25" });
  });

  it("rejects configured versions that cannot substantiate the supported native contract", async () => {
    const configured = "/usr/bin/copilot";
    const io = fakeIO({
      platform: "linux",
      existsExtra: [configured],
      exec: withSdkHelp(
        { [`${configured} --version`]: "weird output" },
        [configured],
      ),
    });
    const res = await resolveCopilotCli({ configuredPath: configured }, io);
    expect(res.source).toBe("not-found");
  });

  it("rejects configured paths with shell metacharacters", async () => {
    const res = await resolveCopilotCli({ configuredPath: "copilot.cmd & calc.exe" }, fakeIO({}));
    expect(res.source).toBe("not-found");
    if (res.source === "not-found") {
      expect(res.message).toContain("invalid characters");
    }
  });

  it("accepts configured paths with spaces and parentheses", async () => {
    const configured = "C:\\Program Files (x86)\\GitHub\\copilot\\index.js";
    const io = fakeIO({
      platform: "win32",
      exec: { [`${configured} --version`]: "GitHub Copilot CLI 1.0.57." },
      existsExtra: [configured],
    });
    const res = await resolveCopilotCli({ configuredPath: configured }, io);
    expect(res).toMatchObject({ source: "configured", entry: configured, version: "1.0.57" });
  });

  it("falls through when the configured path is missing and npm-global resolves", async () => {
    const pkgDir = NodePath.join("/global", "@github", "copilot");
    const entry = NodePath.join(pkgDir, "index.js");
    const io = fakeIO({
      platform: "linux",
      exec: withSdkHelp({ "npm root -g": "/global" }, [entry]),
      files: { [NodePath.join(pkgDir, "package.json")]: COPILOT_PKG("1.0.25") },
      existsExtra: [entry],
    });
    const res = await resolveCopilotCli({ configuredPath: "/missing/copilot" }, io);
    expect(res).toMatchObject({ source: "npm-global", entry, version: "1.0.25" });
  });

  it("falls through when the configured path does not respond to --version", async () => {
    const configured = "/usr/bin/copilot";
    const pkgDir = NodePath.join("/global", "@github", "copilot");
    const entry = NodePath.join(pkgDir, "index.js");
    const io = fakeIO({
      platform: "linux",
      existsExtra: [configured, entry],
      exec: withSdkHelp({ "npm root -g": "/global" }, [entry]),
      files: { [NodePath.join(pkgDir, "package.json")]: COPILOT_PKG("1.0.25") },
    });
    const res = await resolveCopilotCli({ configuredPath: configured }, io);
    expect(res).toMatchObject({ source: "npm-global", entry, version: "1.0.25" });
  });

  it("ignores a blank configured path and falls through", async () => {
    const res = await resolveCopilotCli({ configuredPath: "   " }, fakeIO({}));
    expect(res.source).toBe("not-found");
  });

  it("resolves @github/copilot via npm root -g to index.js, version from package.json", async () => {
    const pkgDir = NodePath.join("/global", "@github", "copilot");
    const entry = NodePath.join(pkgDir, "index.js");
    const io = fakeIO({
      platform: "linux",
      exec: withSdkHelp({ "npm root -g": "/global" }, [entry]),
      files: { [NodePath.join(pkgDir, "package.json")]: COPILOT_PKG("1.0.25") },
      existsExtra: [entry],
    });
    const res = await resolveCopilotCli({}, io);
    expect(res).toMatchObject({ source: "npm-global", entry, version: "1.0.25" });
  });

  it("accepts 1.x when version qualifies even if --help only lists --acp", async () => {
    const pkgDir = NodePath.join("/global", "@github", "copilot");
    const entry = NodePath.join(pkgDir, "index.js");
    const io = fakeIO({
      platform: "linux",
      exec: {
        "npm root -g": "/global",
        [`${entry} --help`]: SDK_ACP_HELP,
      },
      files: { [NodePath.join(pkgDir, "package.json")]: COPILOT_PKG("1.0.56") },
      existsExtra: [entry],
    });
    const res = await resolveCopilotCli({}, io);
    expect(res).toMatchObject({ source: "npm-global", entry, version: "1.0.56" });
  });

  it("rejects an SDK-incompatible CLI below the minimum 0.0.x build", async () => {
    const pkgDir = NodePath.join("/global", "@github", "copilot");
    const entry = NodePath.join(pkgDir, "index.js");
    const io = fakeIO({
      platform: "linux",
      exec: {
        "npm root -g": "/global",
        [`${entry} --help`]: "Usage: copilot [options] [command]",
      },
      files: { [NodePath.join(pkgDir, "package.json")]: COPILOT_PKG("0.0.330") },
      existsExtra: [entry],
    });
    const res = await resolveCopilotCli({}, io);
    expect(res.source).toBe("not-found");
    if (res.source === "not-found") {
      expect(res.message).toContain("0.0.330");
      expect(res.message).toContain("npm install -g @github/copilot@latest");
    }
  });

  it("falls through when npm root -g resolves but index.js is absent", async () => {
    const pkgDir = NodePath.join("/global", "@github", "copilot");
    const io = fakeIO({
      platform: "linux",
      exec: { "npm root -g": "/global" },
      files: { [NodePath.join(pkgDir, "package.json")]: COPILOT_PKG("1.0.25") },
    });
    expect((await resolveCopilotCli({}, io)).source).toBe("not-found");
  });

  it("falls through when package.json name is not @github/copilot", async () => {
    const pkgDir = NodePath.join("/global", "@github", "copilot");
    const entry = NodePath.join(pkgDir, "index.js");
    const io = fakeIO({
      platform: "linux",
      exec: { "npm root -g": "/global" },
      files: { [NodePath.join(pkgDir, "package.json")]: JSON.stringify({ name: "evil-pkg", version: "1.0.0" }) },
      existsExtra: [entry],
    });
    expect((await resolveCopilotCli({}, io)).source).toBe("not-found");
  });

  it("falls through when npm is unavailable", async () => {
    expect((await resolveCopilotCli({}, fakeIO({ platform: "linux" }))).source).toBe("not-found");
  });

  it("follows a win32 .ps1 shim to the adjacent package index.js (PowerShell-aware)", async () => {
    const binDir = NodePath.join("C:/scoop/bin");
    const shim = NodePath.join(binDir, "copilot.ps1");
    const pkgDir = NodePath.join(binDir, "node_modules", "@github", "copilot");
    const entry = NodePath.join(pkgDir, "index.js");
    const io = fakeIO({
      platform: "win32",
      exec: withSdkHelp(
        { "powershell -NoProfile -Command (Get-Command copilot).Source": shim },
        [entry],
      ),
      files: { [NodePath.join(pkgDir, "package.json")]: COPILOT_PKG("1.0.25") },
      existsExtra: [entry],
    });
    const res = await resolveCopilotCli({}, io);
    expect(res).toMatchObject({ source: "path-shim", entry, version: "1.0.25" });
  });

  it("falls back to where.exe on win32 when PowerShell does not resolve copilot", async () => {
    const binDir = NodePath.join("C:/tools/bin");
    const shim = NodePath.join(binDir, "copilot.cmd");
    const pkgDir = NodePath.join(binDir, "node_modules", "@github", "copilot");
    const entry = NodePath.join(pkgDir, "index.js");
    const io = fakeIO({
      platform: "win32",
      exec: withSdkHelp({ "where copilot": shim }, [entry]),
      files: { [NodePath.join(pkgDir, "package.json")]: COPILOT_PKG("1.0.25") },
      existsExtra: [entry],
    });
    const res = await resolveCopilotCli({}, io);
    expect(res).toMatchObject({ source: "path-shim", entry, version: "1.0.25" });
  });

  it("resolves via posix which, following to the adjacent package index.js", async () => {
    const binDir = "/usr/local/bin";
    const shim = NodePath.join(binDir, "copilot");
    const pkgDir = NodePath.join(binDir, "node_modules", "@github", "copilot");
    const entry = NodePath.join(pkgDir, "index.js");
    const io = fakeIO({
      platform: "linux",
      exec: withSdkHelp({ "which copilot": shim }, [entry]),
      files: { [NodePath.join(pkgDir, "package.json")]: COPILOT_PKG("1.0.25") },
      existsExtra: [entry],
    });
    const res = await resolveCopilotCli({}, io);
    expect(res).toMatchObject({ source: "path-shim", entry, version: "1.0.25" });
  });

  it("falls through when the shim has no adjacent package", async () => {
    const io = fakeIO({ platform: "linux", exec: { "which copilot": "/usr/local/bin/copilot" } });
    expect((await resolveCopilotCli({}, io)).source).toBe("not-found");
  });

  it("disambiguates gh copilot when only the gh extension is present", async () => {
    const io = fakeIO({ platform: "linux", exec: { "gh extension list": "github/gh-copilot  v1.0.0" } });
    const res = await resolveCopilotCli({}, io);
    expect(res.source).toBe("not-found");
    if (res.source === "not-found") {
      expect(res.message).toContain("gh copilot");
      expect(res.message).toContain("@github/copilot");
    }
  });

  it("omits the gh-copilot note when the extension is absent", async () => {
    const res = await resolveCopilotCli({}, fakeIO({ platform: "linux" }));
    if (res.source === "not-found") {
      expect(res.message).not.toContain("gh copilot");
    }
  });

  it("reuses cached resolution within the TTL", async () => {
    const io = fakeIO({ platform: "linux" });
    const first = await resolveCopilotCli({}, io);
    const second = await resolveCopilotCli({}, io);
    expect(first).toEqual(second);
  });
});

describe("formatCopilotNotFoundMessage", () => {
  it("includes gh copilot disambiguation when requested", async () => {
    expect(await formatCopilotNotFoundMessage(true)).toContain("gh copilot");
  });

  it("omits gh copilot disambiguation when absent", async () => {
    expect(await formatCopilotNotFoundMessage(false)).not.toContain("gh copilot");
  });
});

export { fakeIO };

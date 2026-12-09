import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as NodeFSPromises from "node:fs/promises";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import {
  resolveCopilotTargetPackagePlan,
} from "../desktop-packaging/target-inventory/target-inventory.mjs";
import {
  buildServerRuntimeBundles,
  electronArchToNpm,
  electronPlatformToNpm,
  resolvePackagedServerDir,
  copilotSdkPlatformPackageName,
  copyCopilotSdkNextTo,
  copyCopilotSdkToDir,
  findCopilotSdkPath,
  resolveCopilotSdkSources,
} from "../../../../scripts/build-server-dev-bundle.mjs";

const repoRoot = NodePath.resolve(import.meta.dirname, "../../../..");
const serverRoot = NodePath.join(repoRoot, "apps/server");

describe("buildServerRuntimeBundles", () => {
  let tmpDir;
  let bundleFiles;

  beforeEach(async () => {
    tmpDir = await NodeFSPromises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "server-runtime-bundles-"));
    const fixtureServerRoot = NodePath.join(tmpDir, "server");
    const entryFiles = [
      "index.js",
      "features/terminal/host/pty-host-entry.js",
      "features/agents/canonical/canonical-agent-writer.worker.js",
      "features/agents/execution/execution.worker.js",
      "runtime/process/process-start.worker.js",
      "features/terminal/io/terminal-io.worker.js",
    ];
    for (const entryFile of entryFiles) {
      const entryPath = NodePath.join(fixtureServerRoot, "dist-tsc", entryFile);
      await NodeFSPromises.mkdir(NodePath.dirname(entryPath), { recursive: true });
      await NodeFSPromises.writeFile(entryPath, "process.stdout.write(import.meta.url);\n");
    }

    const outDir = NodePath.join(tmpDir, "out");
    const serverOutFile = NodePath.join(outDir, "server.cjs");
    const ptyHostOutFile = NodePath.join(outDir, "pty-host.cjs");
    bundleFiles = [
      serverOutFile,
      ptyHostOutFile,
      NodePath.join(outDir, "canonical-agent-writer.worker.cjs"),
      NodePath.join(outDir, "execution.worker.cjs"),
      NodePath.join(outDir, "process-start.worker.cjs"),
      NodePath.join(outDir, "terminal-io.worker.cjs"),
    ];
    await buildServerRuntimeBundles({
      serverRoot: fixtureServerRoot,
      serverOutFile,
      ptyHostOutFile,
    });
  });

  afterEach(async () => {
    if (tmpDir) {
      await NodeFSPromises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("names each bundle under the packaged resources root", () => {
    const resourcesRoot = NodePath.join(tmpDir, "resources");
    const env = { ...process.env, MCODE_PACKAGED_RESOURCES_ROOT: resourcesRoot };
    const bundleUrls = bundleFiles.map((file) =>
      NodeChildProcess.execFileSync(process.execPath, [file], { env, encoding: "utf8" }),
    );
    const expectedUrls = [
      "server.cjs",
      "pty-host.cjs",
      "canonical-agent-writer.worker.cjs",
      "execution.worker.cjs",
      "process-start.worker.cjs",
      "terminal-io.worker.cjs",
    ].map((fileName) =>
      NodeURL.pathToFileURL(
        NodePath.join(resourcesRoot, "app.asar.unpacked", "dist", "server", fileName),
      ).href,
    );

    expect(bundleUrls).toEqual(expectedUrls);
  });

  it("keeps the bundle's own path outside packaged builds", () => {
    const env = { ...process.env };
    delete env.MCODE_PACKAGED_RESOURCES_ROOT;
    const bundleUrls = bundleFiles.map((file) =>
      NodeChildProcess.execFileSync(process.execPath, [file], { env, encoding: "utf8" }),
    );

    expect(bundleUrls).toEqual(bundleFiles.map((file) => NodeURL.pathToFileURL(file).href));
  });
});

describe("electronPlatformToNpm", () => {
  it("maps electron-builder platform names to npm values", () => {
    expect(electronPlatformToNpm("win32")).toBe("win32");
    expect(electronPlatformToNpm("darwin")).toBe("darwin");
    expect(electronPlatformToNpm("mas")).toBe("darwin");
    expect(electronPlatformToNpm("linux")).toBe("linux");
  });
});

describe("electronArchToNpm", () => {
  it("maps electron-builder Arch enum values to npm arch strings", () => {
    expect(electronArchToNpm(1)).toBe("x64");
    expect(electronArchToNpm(3)).toBe("arm64");
    expect(electronArchToNpm("x64")).toBe("x64");
    expect(electronArchToNpm("arm64")).toBe("arm64");
  });
});

describe("resolvePackagedServerDir", () => {
  it("resolves Windows and Linux paths under resources/", () => {
    // Resolve to a host-absolute appOutDir so the assertion holds on every OS:
    // a bare "C:/..." is absolute on Windows but relative on POSIX, which would
    // make resolve() prepend the cwd and diverge from join().
    const appOutDir = NodePath.resolve("/dist/win-unpacked");
    expect(
      resolvePackagedServerDir({
        appOutDir,
        electronPlatformName: "win32",
        productFilename: "Mcode",
      }),
    ).toBe(NodePath.join(appOutDir, "resources", "app.asar.unpacked", "dist", "server"));
  });

  it("resolves macOS paths under Contents/Resources/", () => {
    const result = resolvePackagedServerDir({
      appOutDir: "/dist/mac",
      electronPlatformName: "darwin",
      productFilename: "Mcode",
    });
    expect(result.replace(/\\/g, "/")).toMatch(
      /\/Mcode\.app\/Contents\/Resources\/app\.asar\.unpacked\/dist\/server$/,
    );
  });
});

describe("resolveCopilotSdkSources", () => {
  it("resolves the provider-owned SDK and target store when the target export is unavailable", async () => {
    const fixtureRoot = await NodeFSPromises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "copilot-sdk-store-"));
    const fixtureServerRoot = NodePath.join(fixtureRoot, "apps", "server");
    const providerRoot = NodePath.join(fixtureServerRoot, "node_modules", "@mcode", "providers");
    const packageRoot = NodePath.join(providerRoot, "node_modules", "@github");
    const sdkRoot = NodePath.join(packageRoot, "copilot-sdk");
    const targetRoot = NodePath.join(packageRoot, "copilot-darwin-x64");
    const copilotRoot = NodePath.join(packageRoot, "copilot");
    try {
      await NodeFSPromises.mkdir(NodePath.join(sdkRoot, "dist", "cjs"), { recursive: true });
      await NodeFSPromises.mkdir(targetRoot, { recursive: true });
      await NodeFSPromises.mkdir(copilotRoot, { recursive: true });
      await NodeFSPromises.writeFile(NodePath.join(fixtureServerRoot, "package.json"), "{}\n");
      await NodeFSPromises.writeFile(NodePath.join(providerRoot, "package.json"), '{"main":"index.js"}\n');
      await NodeFSPromises.writeFile(NodePath.join(providerRoot, "index.js"), "");
      await NodeFSPromises.writeFile(
        NodePath.join(sdkRoot, "package.json"),
        '{"main":"dist/cjs/index.js"}\n',
      );
      await NodeFSPromises.writeFile(NodePath.join(sdkRoot, "dist", "cjs", "index.js"), "");
      await NodeFSPromises.writeFile(NodePath.join(copilotRoot, "package.json"), '{"version":"1.0.25"}\n');
      await NodeFSPromises.writeFile(NodePath.join(targetRoot, "package.json"), '{"exports":{}}\n');
      await NodeFSPromises.writeFile(NodePath.join(targetRoot, "copilot"), "");
      await NodeFSPromises.writeFile(
        NodePath.join(fixtureRoot, "bun.lock"),
        '"@github/copilot-darwin-x64": ["@github/copilot-darwin-x64@1.0.25", "", {}, "sha512-fixture"],\n',
      );

      expect(resolveCopilotSdkSources(fixtureServerRoot, "darwin", "x64")).toEqual({
        platformPkg: "@github/copilot-darwin-x64",
        copilotPackageDir: copilotRoot,
        platformPackageDir: targetRoot,
      });
      expect(resolveCopilotTargetPackagePlan(fixtureServerRoot, "darwin", "x64")).toMatchObject({
        packageName: "@github/copilot-darwin-x64",
        version: "1.0.25",
        destination: targetRoot,
        integrity: "sha512-fixture",
      });
    } finally {
      await NodeFSPromises.rm(fixtureRoot, { recursive: true, force: true });
    }
  });
});

describe("Copilot SDK staging", () => {
  it("resolves the SDK package and target platform dependency from the SDK graph", () => {
    const sources = resolveCopilotSdkSources(serverRoot, process.platform, process.arch);
    expect(sources.copilotPackageDir).toMatch(/[\\/]@github[\\/]copilot$/);
    expect(sources.platformPackageDir.endsWith(`copilot-${process.platform}-${process.arch}`)).toBe(true);
    expect(sources.platformPkg).toBe(copilotSdkPlatformPackageName(process.platform, process.arch));
  });

  // Stages and hashes the installed SDK several times, including its platform binary.
  it("stages both complete package trees for dev and packaged destinations", async () => {
    const tmpDir = await NodeFSPromises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "copilot-sdk-stage-"));
    try {
      const serverCjs = NodePath.join(tmpDir, "server.cjs");
      const dev = copyCopilotSdkNextTo(serverCjs, serverRoot);
      // Bun may list unavailable optional native links while traversing this package.
      // Reaching these assertions proves they did not abort staging.
      expect(findCopilotSdkPath(serverCjs, process.platform, process.arch)).toBe(dev.copilotDst + NodePath.sep + "index.js");
      expect((await NodeFSPromises.lstat(dev.copilotDst)).isSymbolicLink()).toBe(false);
      expect((await NodeFSPromises.lstat(dev.platformDst)).isSymbolicLink()).toBe(false);
      await NodeFSPromises.access(NodePath.join(dev.copilotDst, "package.json"), NodeFS.constants.R_OK);
      await NodeFSPromises.access(NodePath.join(dev.platformDst, "package.json"), NodeFS.constants.R_OK);
      await NodeFSPromises.access(
        NodePath.join(dev.platformDst, process.platform === "win32" ? "copilot.exe" : "copilot"),
        NodeFS.constants.R_OK,
      );

      const stagedIndex = NodePath.join(dev.copilotDst, "index.js");
      const originalIndex = await NodeFSPromises.readFile(stagedIndex);
      const preservedMtime = new Date("2001-01-01T00:00:00.000Z");
      await NodeFSPromises.utimes(stagedIndex, preservedMtime, preservedMtime);
      const preservedMtimeMs = (await NodeFSPromises.stat(stagedIndex)).mtimeMs;
      await new Promise((resolve) => setTimeout(resolve, 20));
      copyCopilotSdkNextTo(serverCjs, serverRoot);
      expect((await NodeFSPromises.stat(stagedIndex)).mtimeMs).toBe(preservedMtimeMs);

      const changedIndex = Buffer.from(originalIndex);
      changedIndex[0] ^= 1;
      await NodeFSPromises.writeFile(stagedIndex, changedIndex);
      await NodeFSPromises.utimes(stagedIndex, preservedMtime, preservedMtime);
      copyCopilotSdkNextTo(serverCjs, serverRoot);
      expect(await NodeFSPromises.readFile(stagedIndex)).toEqual(originalIndex);

      const packagedDir = NodePath.join(tmpDir, "resources", "app.asar.unpacked", "dist", "server");
      const packaged = copyCopilotSdkToDir({
        destServerDir: packagedDir,
        serverPackageRoot: serverRoot,
        platform: process.platform,
        arch: process.arch,
      });
      expect(packaged.copilotDst).toContain(NodePath.join("node_modules", "@github", "copilot"));
      expect(findCopilotSdkPath(NodePath.join(packagedDir, "server.cjs"), process.platform, process.arch)).toBe(
        NodePath.join(packaged.copilotDst, "index.js"),
      );
      expect((await NodeFSPromises.lstat(packaged.copilotDst)).isSymbolicLink()).toBe(false);
      expect((await NodeFSPromises.lstat(packaged.platformDst)).isSymbolicLink()).toBe(false);
      await NodeFSPromises.access(NodePath.join(packaged.platformDst, process.platform === "win32" ? "copilot.exe" : "copilot"), NodeFS.constants.R_OK);
    } finally {
      await NodeFSPromises.rm(tmpDir, { recursive: true, force: true });
    }
  }, 60_000);
});

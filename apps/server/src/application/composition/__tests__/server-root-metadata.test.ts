import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";

const runtimeDirectory = NodeURL.fileURLToPath(new URL("../../../../../../.dev/", import.meta.url));
let bundleDirectory: string | undefined;

beforeAll(async () => {
  NodeFS.mkdirSync(runtimeDirectory, { recursive: true });
  bundleDirectory = NodeFS.mkdtempSync(NodePath.join(runtimeDirectory, "root-metadata-bundle-"));
  const entrypoint = NodePath.join(bundleDirectory, "root-proof.ts");
  NodeFS.writeFileSync(entrypoint, `
    import ${JSON.stringify(NodeURL.fileURLToPath(new URL("../../bootstrap/server-bootstrap.ts", import.meta.url)))};
    export { createServerRoot } from ${JSON.stringify(NodeURL.fileURLToPath(new URL("../server-root.ts", import.meta.url)))};
  `);
  // The shipped bootstrap and workers are bundled. Keep the fresh-process proof on that same boundary.
  const result = await Bun.build({
    entrypoints: [
      entrypoint,
      NodeURL.fileURLToPath(new URL("../../../features/agents/canonical/canonical-agent-writer.worker.ts", import.meta.url)),
      NodeURL.fileURLToPath(new URL("../../../features/terminal/io/terminal-io.worker.ts", import.meta.url)),
    ],
    target: "bun",
    outdir: bundleDirectory,
    // Companion workers resolve .ts beside an ESM server entry, even when their contents are bundled.
    naming: "[name].ts",
  });
  if (!result.success) throw new AggregateError(result.logs, "Could not bundle the metadata proof's server root");
});

afterAll(() => {
  if (bundleDirectory) NodeFS.rmSync(bundleDirectory, { recursive: true, force: true });
});

it("builds the bootstrap root and persists a project without reflect metadata", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(runtimeDirectory, "root-metadata-"));
  try {
    // A fresh process cannot inherit the legacy test setup's metadata polyfill.
    const result = NodeChildProcess.spawnSync(process.execPath, ["--eval", `
      import { strict as assert } from "node:assert";
      assert.equal(Reflect.getMetadata, undefined);
      const { createServerRoot } = await import(process.env.MCODE_ROOT_METADATA_URL);
      const unavailable = () => { throw new Error("Bootstrap callbacks must stay lazy during construction"); };
      const root = await createServerRoot(process.env.MCODE_DATA_DIR, {
        // Native Windows job creation is covered separately from metadata-independent composition.
        hostRuntime: { platform: "linux", architecture: "x64", nodeAbi: "metadata-proof" },
        createDatabaseWriterWorker: () => new Worker(new URL(process.env.MCODE_ROOT_METADATA_WRITER_URL), { type: "module", smol: true }),
        terminalDataChannel: {
          authToken: "", singleInstance: false, instanceToken: null, worktreeIdentity: null,
          hostname: "127.0.0.1", port: 0,
        },
      }, {
        mcodeServer: unavailable, ciWatcher: unavailable, pullRequestLinks: unavailable, moves: unavailable,
      });
      assert.equal(Reflect.getMetadata, undefined);
      const project = await root.repositories.projects.workspaces.create("Root metadata proof", process.env.MCODE_DATA_DIR);
      assert.equal(root.repositories.projects.workspaces.findById(project.id)?.name, "Root metadata proof");
      await root.terminals.host.shutdown();
      await root.agents.workers.close();
      await root.settingsService.dispose();
      await root.persistenceScope.close();
      await root.databaseWriter.close();
      root.db.close(true);
      process.stdout.write("root built without metadata");
      process.exit(0);
    `], {
      cwd: NodeURL.fileURLToPath(new URL("../../../../", import.meta.url)),
      env: {
        ...process.env, MCODE_DATA_DIR: directory, MCODE_DB_PATH: NodePath.join(directory, "mcode.db"),
        MCODE_ROOT_METADATA_URL: NodeURL.pathToFileURL(NodePath.join(bundleDirectory!, "root-proof.ts")).href,
        MCODE_ROOT_METADATA_WRITER_URL: NodeURL.pathToFileURL(NodePath.join(bundleDirectory!, "canonical-agent-writer.worker.ts")).href,
      },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
    expect(result.stdout).toContain("root built without metadata");
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

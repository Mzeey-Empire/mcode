import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vitest";

const REPOSITORY_ROOT = NodePath.resolve(import.meta.dirname, "../../../../../");
const SOURCE_ROOTS = [
  "apps/server/src",
  "apps/web/src",
  "packages/contracts/src",
] as const;
const ALLOWED_LEGACY_IMPORTERS = new Set([
  // Replaces the removed container as the construction seam for the legacy terminal owner and backend.
  "apps/server/src/features/terminal/composition/legacy-terminal-services.ts",
  "apps/server/src/features/terminal/backends/terminal-backend.ts",
  "apps/web/src/features/terminal/adapters/terminal-client.ts",
  "apps/web/src/features/terminal/state/terminalStore.ts",
  "apps/web/src/transport/types.ts",
  // Test-only wiring that mirrors application composition so service tests reach the backend through its seam.
  "apps/server/src/features/terminal/testing/action-terminal-test-fixture.ts",
  "apps/web/src/features/terminal/adapters/__tests__/legacy-terminal-client.test.ts",
  // Constructs the only Terminal client now that the backend selector is gone.
  "apps/web/src/transport/ws-transport.ts",
  // The data socket's output frame is the legacy binary frame, and the worker's replay buffer is the legacy one.
  "apps/server/src/features/terminal/io/terminal-data-plane.ts",
  "apps/server/src/features/terminal/io/__tests__/terminal-data-plane.test.ts",
  "apps/server/src/features/terminal/testing/in-memory-terminal-data-channel.ts",
  "apps/server/src/features/projects/environment/__tests__/project-action-service.test.ts",
  "apps/server/src/features/terminal/io/terminal-io.worker.ts",
  "apps/server/src/features/terminal/io/__tests__/data-socket-reader.ts",
  "apps/server/src/features/terminal/io/__tests__/worker-pty-host-child.real.test.ts",
  "apps/server/src/features/terminal/io/__tests__/terminal-data-client.worker.ts",
  "apps/web/src/features/terminal/adapters/terminal-data-socket.ts",
  // This test peer encodes the same legacy output frames consumed by the data socket adapter.
  "apps/web/src/__tests__/helpers/terminal-data-peer.ts",
  "apps/web/src/transport/__tests__/terminal-data-socket.test.ts",
  "apps/web/src/features/terminal/surfaces/__tests__/TerminalView.focus.test.tsx",
  // Encodes binary terminal frames to prove push delivery keeps their order.
  "apps/web/src/transport/__tests__/push-delivery.test.ts",
  "packages/contracts/src/ws/__tests__/terminal-legacy-binary.test.ts",
  "packages/contracts/src/ws/channels.ts",
  "packages/contracts/src/ws/methods.ts",
]);

function listLegacyImportCandidates(): string[] {
  try {
    return NodeChildProcess.execFileSync(
      "git",
      [
        "grep",
        "--no-index",
        "-l",
        "-e",
        "/legacy/",
        "-e",
        "terminal-legacy",
        "--",
        ...SOURCE_ROOTS,
      ],
      { cwd: REPOSITORY_ROOT, encoding: "utf8" },
    )
      .split(/\r?\n/)
      .filter((path) => /\.(?:ts|tsx)$/.test(path));
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === 1) return [];
    const detail = error instanceof Error ? `: ${error.message}` : "";
    throw new Error(`Legacy import boundary check requires a working Git checkout${detail}`);
  }
}

describe("Terminal legacy import boundary", () => {
  it("rejects new dependencies on legacy Terminal modules outside approved adapters", () => {
    const unexpectedImporters = listLegacyImportCandidates()
      .filter((path) => {
        const source = NodeFS.readFileSync(NodePath.resolve(REPOSITORY_ROOT, path), "utf8");
        return /(?:from\s+|import\()["'][^"']*(?:\/legacy\/|terminal-legacy)/.test(source);
      })
      .map((path) => path.replaceAll("\\", "/"))
      .filter((path) => !path.includes("/legacy/") && !ALLOWED_LEGACY_IMPORTERS.has(path));

    expect(unexpectedImporters).toEqual([]);
  });
});

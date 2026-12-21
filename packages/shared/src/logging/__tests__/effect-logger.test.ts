import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { Effect } from "effect";
import { expect, it, vi } from "vitest";
import { runWithLayer } from "../../effect/testing.js";

it("writes Effect warnings through Winston at warn", async () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-effect-logger-"));
  vi.stubEnv("MCODE_DATA_DIR", dir);
  vi.resetModules();
  const { WinstonLoggerLive, logger, getLogPath } = await import("../index.js");
  try {
    await runWithLayer(Effect.logWarning("Effect warning"), WinstonLoggerLive);
    await vi.waitFor(() => {
      const logDir = getLogPath();
      const file = NodeFS.readdirSync(logDir).find((name) => name.startsWith("mcode.log."));
      const lines = NodeFS.readFileSync(NodePath.join(logDir, file ?? ""), "utf8").trim().split("\n");
      expect(lines.map((line) => JSON.parse(line))).toContainEqual(expect.objectContaining({ level: "warn", message: "Effect warning" }));
    });
  } finally {
    logger.close();
    vi.unstubAllEnvs();
    vi.resetModules();
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

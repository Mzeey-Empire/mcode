import type { HostRuntime } from "@mcode/shared/node/host-runtime";
import { describe, expect, it } from "vitest";
import { applicationComposition } from "./application-composition-test-support.js";

const SENTINEL_HOST_RUNTIME: HostRuntime = Object.freeze({
  platform: "linux", architecture: "ia32", nodeAbi: "test-abi",
});

describe("server terminal composition", () => {
  const composition = applicationComposition({ hostRuntime: SENTINEL_HOST_RUNTIME });
  it("passes registered host facts to the terminal process-scope factory", async () => {
    const scope = composition().processScopes.create();
    try {
      expect(scope.ready).toBe(false);
    } finally {
      scope.close();
    }
    expect((await composition().terminals.backend.capabilities()).backend).toBe("legacy");
  });
});

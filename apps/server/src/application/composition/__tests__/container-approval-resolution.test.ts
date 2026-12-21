import { describe, expect, it } from "vitest";
import { ThreadControlService } from "../../../features/thread-control/authority/thread-control-service.js";
import { projectRootTestFixture } from "../../../features/projects/composition/project-root-test-support.js";

describe("server approval composition", () => {
  it("resolves thread control and the provider registry behind one approval service", async () => {
    const { root, construction } = await projectRootTestFixture();
    const threadControl = root.threadControl.control;
    const approvals = root.agents.approvals;
    expect(threadControl).toBeInstanceOf(ThreadControlService);
    expect(construction.control.mock.calls[0]?.[0].approvals).toBe(approvals);
  });
});

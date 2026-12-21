import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { afterEach, beforeEach } from "vitest";
import { createAgentTestComposition, closeAgentTestComposition } from "../../../features/agents/__tests__/agent-composition-fixture.js";

/** Own a server graph with the existing provider, process and tool-server fakes. */
export function applicationComposition(options: Parameters<typeof createAgentTestComposition>[1] = {}): () => Awaited<ReturnType<typeof createAgentTestComposition>> {
  let composition: Awaited<ReturnType<typeof createAgentTestComposition>>;
  let directory: string;
  const previousDatabase = process.env.MCODE_DB_PATH;
  beforeEach(async () => {
    NodeFS.mkdirSync(".dev", { recursive: true });
    directory = NodeFS.mkdtempSync(NodePath.resolve(".dev/application-composition-"));
    process.env.MCODE_DB_PATH = NodePath.join(directory, "mcode.db");
    const unavailable = (): never => { throw new Error("Application composition cannot start network work"); };
    composition = await createAgentTestComposition(directory, {
      pullRequestRunner: { run: unavailable, start: unavailable }, ...options,
    });
    await composition.agents.workers.whenReady();
  });
  afterEach(async () => {
    if (composition) {
      await composition.threadCompletion.shutdown();
      await composition.threadControl.delegatedTasks.dispose();
      await closeAgentTestComposition(composition);
      composition.jobObject.close();
    }
    if (previousDatabase === undefined) delete process.env.MCODE_DB_PATH;
    else process.env.MCODE_DB_PATH = previousDatabase;
    if (directory) NodeFS.rmSync(directory, { recursive: true, force: true });
  });
  return () => composition;
}

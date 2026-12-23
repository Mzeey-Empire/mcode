import * as NodeAssertStrict from "node:assert/strict";
import * as NodeTest from "node:test";
import * as NodeFSPromises from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { approveScenarioRequests, prepareScenarioRepository, assertRecordedApproval } from "../../provider-recording-recorder.mjs";

const request = { requestId: "approval", choices: [
  { id: "reject", intent: "deny" }, { id: "accept", intent: "allow_once" },
] };

NodeTest.test("recorder uses the advertised choice and accepts the RPC resolved response", async () => {
  const calls = [];
  await approveScenarioRequests(async (method, params) => {
    calls.push({ method, params });
    return method === "approval.listPending" ? [request] : { status: "resolved" };
  }, "thread");
  NodeAssertStrict.deepEqual(calls, [
    { method: "approval.listPending", params: { threadId: "thread" } },
    { method: "approval.respond", params: { requestId: "approval", choiceId: "accept" } },
  ]);
});

NodeTest.test("recorder removes stale approval targets while preserving other fixture files", async () => {
  const repo = await NodeFSPromises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "recording-scenario-"));
  try {
    for (const name of ["replay-approval.txt", "codex-replay.txt", "keep.txt"]) {
      await NodeFSPromises.writeFile(NodePath.join(repo, name), "previous capture");
    }
    await prepareScenarioRepository(repo, "claude-approval");
    NodeAssertStrict.deepEqual((await NodeFSPromises.readdir(repo)).sort(), ["codex-replay.txt", "keep.txt"]);
    await prepareScenarioRepository(repo, "codex-approval");
    await prepareScenarioRepository(repo, "codex-approval");
    NodeAssertStrict.deepEqual(await NodeFSPromises.readdir(repo), ["keep.txt"]);
  } finally {
    await NodeFSPromises.rm(repo, { recursive: true });
  }
});

for (const [name, payload] of [["claude-approval", { request: { subtype: "can_use_tool" } }],
  ["codex-approval", { method: "item/commandExecution/requestApproval" }]]) {
  NodeTest.test(`recorder requires both the native request and recorded decision for ${name}`, () => {
    const incoming = { kind: "out", line: JSON.stringify(payload) };
    const decision = { kind: "action", action: "approval" };
    NodeAssertStrict.throws(() => assertRecordedApproval([], name));
    NodeAssertStrict.throws(() => assertRecordedApproval([incoming], name));
    NodeAssertStrict.throws(() => assertRecordedApproval([decision], name));
    NodeAssertStrict.doesNotThrow(() => assertRecordedApproval([incoming, decision], name));
  });
}

for (const status of ["failed", "not_pending"]) {
  NodeTest.test(`recorder refuses an unacknowledged ${status} approval response`, async () => {
    await NodeAssertStrict.rejects(approveScenarioRequests(async (method) =>
      method === "approval.listPending" ? [request] : { status }, "thread"));
  });
}

NodeTest.test("recorder refuses a request without an allow-once choice", async () => {
  const calls = [];
  await NodeAssertStrict.rejects(approveScenarioRequests(async (method) => {
    calls.push(method);
    return [{ requestId: "approval", choices: [{ id: "reject", intent: "deny" }] }];
  }, "thread"));
  NodeAssertStrict.deepEqual(calls, ["approval.listPending"]);
});

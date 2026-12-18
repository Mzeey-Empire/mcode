import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import { sanitizeProviderRecording, sanitizeProviderRecordingExpected } from "../packages/providers/src/conformance/recording-sanitizer.js";
import { validateProviderRecordingFixture, validateProviderRecordingExpected } from "../packages/providers/src/conformance/fixture-safety.js";

const [command, source, destination] = process.argv.slice(2);
if (command === "record" && source && destination) {
  const { recordScenario } = await import("./provider-recording-recorder.mjs");
  await recordScenario(source, destination);
  console.log("Hermetic scenario captured; run sanitize and expect next");
} else if (command === "sanitize" && source && destination) {
  const rows = (await NodeFSPromises.readFile(source, "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line) as unknown);
  const sanitized = sanitizeProviderRecording(rows);
  validateProviderRecordingFixture(sanitized);
  await NodeFSPromises.mkdir(NodePath.dirname(destination), { recursive: true });
  await NodeFSPromises.writeFile(destination, sanitized.map((row) => JSON.stringify(row)).join("\n") + "\n", { flag: "wx" });
  console.log("Sanitized recording; fixture-safety and secret scan passed");
} else if (command === "expect" && source && destination) {
  const family = JSON.parse(await NodeFSPromises.readFile(source, "utf8")) as { thread: { provider: string; model: string }; canonical_agent_turns: { status: string }[]; canonical_agent_items: { kind: string; payload_json: string }[] }[];
  const expected = family.map((live) => ({ ...live.thread, turns: live.canonical_agent_turns.map((turn) => turn.status),
    items: live.canonical_agent_items.filter((row) => row.kind !== "system").map((row) => {
      const p = JSON.parse(row.payload_json);
      if (p.projection === "message") return { kind: row.kind, role: p.message.role, text: p.message.content };
      if (p.projection === "assistantText") return { kind: row.kind, text: p.content };
      if (p.projection === "narrationSegment") return { kind: row.kind, text: p.record.text };
      if (p.projection === "toolCall") return { kind: row.kind, name: p.record.tool_name, toolKind: p.record.kind ?? null, subject: p.record.subject ?? null,
        phase: p.record.phase ?? null, background: p.record.background ?? false, backgroundKind: p.record.background_kind ?? null,
        status: p.record.status, input: p.record.input_summary, output: p.record.output_summary, exitCode: p.record.exit_code };
      throw new TypeError("Unexpected visible canonical row in live oracle");
    }),
    usage: live.canonical_agent_items.map((row) => JSON.parse(row.payload_json)).filter((p) => p.runtimeEvent?.event?.type === "turnComplete")
      .map((p) => { const { threadId: _thread, turnExecutionId: _execution, ...usage } = p.runtimeEvent.event; return usage; }),
  }));
  const sanitized = sanitizeProviderRecordingExpected(expected, NodePath.resolve(".dev/fixture-repo"));
  const normalized = JSON.stringify(sanitized, null, 2).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>");
  validateProviderRecordingExpected(JSON.parse(normalized));
  await NodeFSPromises.writeFile(destination, normalized + "\n", { flag: "wx" });
  console.log("Independent live-row expectations sanitized and validated");
} else if (command === "check" && source) {
  for (const name of (await NodeFSPromises.readdir(source)).filter((name) => name.endsWith(".mcrec.jsonl"))) {
    const rows = (await NodeFSPromises.readFile(NodePath.join(source, name), "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line) as unknown);
    validateProviderRecordingFixture(rows);
    const expected = await NodeFSPromises.readFile(NodePath.join(source, name.replace(".mcrec.jsonl", ".expected.json")), "utf8");
    validateProviderRecordingExpected(JSON.parse(expected));
    console.log(name + " and expected rows: fixture-safety and secret scan passed");
  }
} else throw new TypeError("Usage: bun scripts/provider-recording-fixtures.ts record SCENARIO OUTPUT_DIRECTORY | sanitize SOURCE DESTINATION | expect LIVE_ROWS DESTINATION | check DIRECTORY");

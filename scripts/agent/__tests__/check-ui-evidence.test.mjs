import * as NodeAssertStrict from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeTest from "node:test";

import { checkUiEvidence, fetchPullRequest, hasUiEvidence } from "../check-ui-evidence.mjs";

const asset = "https://github.com/user-attachments/assets/12345678-abcd-1234-abcd-123456789abc";

for (const [name, body] of [
  ["bare uploaded video after UI Changes", `## UI Changes\nBefore and after\n## Review Notes\n\n${asset}`],
  ["uploaded video in a table cell", `| Before | After |\n| --- | --- |\n| still | ${asset} |`],
  ["HTML video", `<video src="${asset}"></video>`],
  ["mp4 link", "[Watch the transition](https://example.com/transition.mp4)"],
  ["mov link", "https://example.com/transition.mov"],
  ["webm link", "<https://example.com/transition.webm>"],
  ["no-motion reason", "No motion: Only the button label changes."],
  ["bold no-motion reason in a list", "- **NO MOTION:** Only the static layout changes."],
  ["bold no-motion label with an outside colon", "**No motion**: Only the label text changes."],
  ["underscore-bold no-motion label with an outside colon", "__No motion__: Only the label text changes."],
  ["numbered no-motion reason", "1. No motion: Corrects a spelling error."],
  ["no-motion reason with CRLF line endings", "## UI Changes\r\n\r\nNo motion: Only the label changes.\r\n\r\n## Review Notes\r\n"],
  ["no-motion reason in inline code", "No motion: `Only the label text changes.`"],
  ["uploaded video after an inline comment marker", `Strips \`<!--\` markers.\n${asset}\n<!-- Env vars ... -->`],
  ["uploaded video after a fenced comment marker", `\`\`\`html\n<!-- start\n\`\`\`\n${asset}\n<!-- Env vars ... -->`],
  ["uploaded video after a triple-backtick inline span", `\`\`\`foo\`\`\` is renamed\n${asset}`],
  ["uploaded video after a fence inside a comment", `<!--\n\`\`\`html\n-->\n${asset}`],
]) {
  NodeTest.test(`accepts ${name}`, () => {
    NodeAssertStrict.default.equal(hasUiEvidence(body), true);
  });
}

for (const [name, body] of [
  ["image using an uploaded asset", `![Video of the change](${asset})`],
  ["image with a video extension", "![video](https://example.com/still.mp4)"],
  ["image with nested alt text", "![Watch [video]](https://example.com/still.mp4)"],
  ["reference image mentioning video", "![<video>][still]\n[still]: https://example.com/still.png"],
  ["HTML image mentioning video", `<img alt="<video" src="${asset}">`],
  ["HTML image with quoted angle brackets", '<img alt="<video>" src="https://example.com/still.mp4">'],
  ["asset link embedded in prose", `See ${asset} for evidence.`],
  ["video tag in inline code", "The `<video>` preview now fades in."],
  ["video link in inline code", "The `https://example.com/transition.mp4` preview now fades in."],
  ["empty no-motion reason", "No motion:   "],
  ["reason on the next line", "No motion:\nOnly the label changes."],
  ["unfilled no-motion placeholder", "- **No motion:** <reason>"],
  ["unfilled why placeholder", "No motion: <why>"],
  ["formatted no-motion placeholder", "No motion: **<reason>**"],
  ["formatting without a reason", "No motion: ** **"],
  ["commented evidence", `<!-- ${asset}\nNo motion: Only a label. -->`],
  ["backtick-fenced evidence", `\`\`\`md\n${asset}\nNo motion: Only a label.\n\`\`\``],
  ["tilde-fenced evidence", `~~~~md\n<video>\n~~~\n${asset}\n~~~~`],
  ["missing body", null],
]) {
  NodeTest.test(`rejects ${name}`, () => {
    NodeAssertStrict.default.equal(hasUiEvidence(body), false);
  });
}

NodeTest.test("the untouched PR template is not evidence", () => {
  const template = NodeFS.readFileSync(new URL("../../../.github/pull_request_template.md", import.meta.url), "utf8");
  NodeAssertStrict.default.equal(hasUiEvidence(template), false);
});

for (const status of ["added", "modified", "removed", "renamed"]) {
  NodeTest.test(`requires evidence for a ${status} UI file with content changes`, () => {
    const result = checkUiEvidence({
      body: "", files: [{ filename: "apps/web/src/Button.tsx", status, changes: 2 }], changedFiles: 1,
    });
    NodeAssertStrict.default.equal(result.passes, false);
    NodeAssertStrict.default.deepEqual(result.uiFiles, ["apps/web/src/Button.tsx"]);
  });
}

for (const [name, file] of [
  ["test directory", { filename: "apps/web/src/__tests__/Button.tsx" }],
  ["test filename", { filename: "apps/web/src/Button.test.tsx" }],
  ["spec filename", { filename: "apps/web/src/Button.spec.tsx" }],
  ["server file", { filename: "apps/server/src/server.ts" }],
  ["non-UI web file", { filename: "apps/web/src/store.ts" }],
  ["pure rename", { filename: "apps/web/src/Button.tsx", status: "renamed", changes: 0 }],
]) {
  NodeTest.test(`passes a ${name} without evidence`, () => {
    NodeAssertStrict.default.equal(checkUiEvidence({ body: "", files: [file], changedFiles: 1 }).passes, true);
  });
}

NodeTest.test("UI changes pass with video or a no-motion reason", () => {
  for (const body of [asset, "No motion: Changes static spacing."]) {
    NodeAssertStrict.default.equal(checkUiEvidence({
      body, files: [{ filename: "apps/web/src/style.css", status: "modified", changes: 1 }], changedFiles: 1,
    }).passes, true);
  }
});

NodeTest.test("a short file list requires evidence even when all listed files are server files", () => {
  const files = [{ filename: "apps/server/src/server.ts" }];
  NodeAssertStrict.default.equal(checkUiEvidence({ body: "", files, changedFiles: 3001 }).passes, false);
  NodeAssertStrict.default.equal(checkUiEvidence({ body: asset, files, changedFiles: 3001 }).passes, true);
});

NodeTest.test("pagination finds a UI file after the first full page and reads the live body", async () => {
  const firstPage = Array.from({ length: 100 }, (_, index) => ({ filename: `apps/server/src/file-${index}.ts` }));
  const responses = new Map([
    ["/repos/team/project/pulls/42", { body: "No motion: Changes static spacing.", changed_files: 101 }],
    ["/repos/team/project/pulls/42/files?per_page=100&page=1", firstPage],
    ["/repos/team/project/pulls/42/files?per_page=100&page=2", [{ filename: "apps/web/src/style.css", status: "modified", changes: 1 }]],
  ]);
  const result = await fetchPullRequest("team/project", 42, "test-token", async (url) => {
    const parsed = new URL(url);
    const value = responses.get(parsed.pathname + parsed.search);
    NodeAssertStrict.default.notEqual(value, undefined);
    return Response.json(value);
  });
  NodeAssertStrict.default.deepEqual(checkUiEvidence(result), {
    passes: true, uiFiles: ["apps/web/src/style.css"], incompleteFileList: false,
  });
});

NodeTest.test("pagination stops at GitHub's limit and the truncated list still requires evidence", async () => {
  const result = await fetchPullRequest("team/project", 42, "test-token", async (url) => {
    const parsed = new URL(url);
    if (!parsed.pathname.endsWith("/files")) return Response.json({ body: "", changed_files: 3001 });
    if (Number(parsed.searchParams.get("page")) > 30) throw new Error("Exceeded GitHub's file limit");
    return Response.json(Array.from({ length: 100 }, (_, index) => ({ filename: `apps/server/src/file-${index}.ts` })));
  });
  NodeAssertStrict.default.equal(checkUiEvidence(result).passes, false);
  NodeAssertStrict.default.equal(result.files.length, 3000);
});

NodeTest.test("failed API requests report the status and path without the token", async () => {
  await NodeAssertStrict.default.rejects(
    fetchPullRequest("team/project", 42, "test-token", async () => new Response(null, { status: 403 })),
    (error) => {
      NodeAssertStrict.default.match(error.message, /403/);
      NodeAssertStrict.default.match(error.message, /\/repos\/team\/project\/pulls\/42/);
      NodeAssertStrict.default.doesNotMatch(error.message, /test-token/);
      return true;
    },
  );
});

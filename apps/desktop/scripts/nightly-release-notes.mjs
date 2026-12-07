/**
 * Writes a nightly's release notes in the changelog format release-please uses
 * for stable releases. The desktop app reads a release's body as its notes, so
 * the update card and What's new list a nightly's changes the same way they
 * list a stable release's.
 *
 * Usage: bun nightly-release-notes.mjs --repo <owner/name> --from <tag> --to <sha> --tag <nightly tag>
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";

const CONVENTIONAL_SUBJECT = /^(?<type>[a-z]+)(?:\((?<scope>[^)]+)\))?!?: (?<description>.+)$/;
const PULL_REQUEST_SUFFIX = / \(#(?<number>\d+)\)$/;

/**
 * Formats commits as release-please changelog sections. Commits whose type has
 * no visible section, or whose subject is not a conventional commit, are left out.
 *
 * @param {{
 *   commits: ReadonlyArray<{ sha: string, subject: string }>,
 *   sections: ReadonlyArray<{ type: string, section: string, hidden?: boolean }>,
 *   repoUrl: string,
 *   previousTag: string,
 *   tag: string,
 *   date: Date,
 * }} args
 * @returns {string}
 */
export function formatNightlyReleaseNotes({ commits, sections, repoUrl, previousTag, tag, date }) {
  const version = tag.replace(/^v/, "");
  const day = date.toISOString().slice(0, 10);
  const heading = `## [${version}](${repoUrl}/compare/${previousTag}...${tag}) (${day})`;

  const entriesByType = new Map(sections.filter((section) => !section.hidden).map((section) => [section.type, []]));
  for (const { sha, subject } of commits) {
    const match = CONVENTIONAL_SUBJECT.exec(subject);
    const entries = match && entriesByType.get(match.groups.type);
    if (entries) entries.push(formatEntry(match.groups, sha, repoUrl));
  }

  const blocks = sections
    .filter((section) => entriesByType.get(section.type)?.length)
    .map((section) => `### ${section.section}\n\n${entriesByType.get(section.type).join("\n")}`);
  if (blocks.length === 0) blocks.push(`No user-facing changes since ${previousTag}.`);
  return `${[heading, ...blocks].join("\n\n")}\n`;
}

function formatEntry({ scope, description }, sha, repoUrl) {
  const pullRequest = PULL_REQUEST_SUFFIX.exec(description)?.groups.number;
  const text = pullRequest ? description.replace(PULL_REQUEST_SUFFIX, "") : description;
  const scopeLabel = scope ? `**${scope}:** ` : "";
  const pullRequestLink = pullRequest ? ` ([#${pullRequest}](${repoUrl}/issues/${pullRequest}))` : "";
  return `* ${scopeLabel}${text}${pullRequestLink} ([${sha.slice(0, 7)}](${repoUrl}/commit/${sha}))`;
}

function readCommits(from, to) {
  // Pull requests land on main as squash commits, so the first-parent history holds one commit per pull request.
  const log = NodeChildProcess.execFileSync("git", ["log", "--first-parent", "--format=%H%x1f%s", `${from}..${to}`], { encoding: "utf8" });
  return log
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, subject] = line.split("\x1f");
      return { sha, subject };
    });
}

if (import.meta.main) {
  const { values } = NodeUtil.parseArgs({
    options: { repo: { type: "string" }, from: { type: "string" }, to: { type: "string" }, tag: { type: "string" } },
  });
  const { repo, from, to, tag } = values;
  if (!repo || !from || !to || !tag) throw new Error("--repo, --from, --to and --tag are required");
  const config = JSON.parse(NodeFS.readFileSync("release-please-config.json", "utf8"));
  process.stdout.write(
    formatNightlyReleaseNotes({
      commits: readCommits(from, to),
      sections: config["changelog-sections"],
      repoUrl: `https://github.com/${repo}`,
      previousTag: from,
      tag,
      date: new Date(),
    }),
  );
}

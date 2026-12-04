import { describe, expect, it } from "vitest";
import { formatNightlyReleaseNotes } from "../nightly-release-notes.mjs";

const REPO_URL = "https://github.com/acme/mcode";
const SECTIONS = [
  { type: "feat", section: "Features" },
  { type: "fix", section: "Bug Fixes" },
  { type: "chore", section: "Miscellaneous", hidden: true },
];

function notes(commits: Array<{ sha: string; subject: string }>): string {
  return formatNightlyReleaseNotes({
    commits,
    sections: SECTIONS,
    repoUrl: REPO_URL,
    previousTag: "v0.14.0-nightly.20261203.270",
    tag: "v0.14.0-nightly.20261204.271",
    date: new Date("2026-12-04T06:00:00Z"),
  });
}

describe("formatNightlyReleaseNotes", () => {
  it("groups visible commit types into release-please sections, in config order", () => {
    expect(
      notes([
        { sha: "1111111aaaa", subject: "fix(updates): keep the pill gone after a reload (#12)" },
        { sha: "2222222bbbb", subject: "feat: add a What's new card (#11)" },
        { sha: "3333333cccc", subject: "chore: bump deps (#10)" },
      ]),
    ).toBe(
      [
        "## [0.14.0-nightly.20261204.271](https://github.com/acme/mcode/compare/v0.14.0-nightly.20261203.270...v0.14.0-nightly.20261204.271) (2026-12-04)",
        "",
        "### Features",
        "",
        "* add a What's new card ([#11](https://github.com/acme/mcode/issues/11)) ([2222222](https://github.com/acme/mcode/commit/2222222bbbb))",
        "",
        "### Bug Fixes",
        "",
        "* **updates:** keep the pill gone after a reload ([#12](https://github.com/acme/mcode/issues/12)) ([1111111](https://github.com/acme/mcode/commit/1111111aaaa))",
        "",
      ].join("\n"),
    );
  });

  it("keeps breaking changes and commits without a pull request number", () => {
    expect(notes([{ sha: "4444444dddd", subject: "feat(server)!: drop the v1 socket" }])).toContain(
      "* **server:** drop the v1 socket ([4444444](https://github.com/acme/mcode/commit/4444444dddd))",
    );
  });

  it("says so when no commit belongs to a visible section", () => {
    expect(
      notes([
        { sha: "5555555eeee", subject: "chore: bump deps (#10)" },
        { sha: "6666666ffff", subject: "Merge branch main" },
      ]),
    ).toContain("No user-facing changes since v0.14.0-nightly.20261203.270.");
  });
});

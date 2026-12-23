import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

/** Whether a changed file needs UI evidence, excluding tests and pure renames. */
export function isUiFile(file) {
  const path = file.filename;
  return path.startsWith("apps/web/src/") && /\.(?:tsx|css)$/.test(path) &&
    !path.split("/").includes("__tests__") && !/\.(?:test|spec)\./.test(NodePath.posix.basename(path)) &&
    !(file.status === "renamed" && file.changes === 0);
}

function fencedBlockEnd(body, index) {
  if (index !== 0 && body[index - 1] !== "\n") return null;
  const marker = body.slice(index).match(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)(?:\r?\n|$)/);
  if (!marker || (marker[1][0] === "`" && marker[2].includes("`"))) return null;

  const closingFence = new RegExp(`^ {0,3}${marker[1][0]}{${marker[1].length},}[ \\t]*\\r?$`, "gm");
  closingFence.lastIndex = index + marker[0].length;
  const closing = closingFence.exec(body);
  return closing ? closing.index + closing[0].length : body.length;
}

function visibleBody(body) {
  const visible = [];
  const codeSpan = /(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/y;
  let index = 0;
  while (index < body.length) {
    const fenceEnd = fencedBlockEnd(body, index);
    if (fenceEnd !== null) {
      index = fenceEnd;
      continue;
    }

    if (body.startsWith("<!--", index)) {
      const commentEnd = body.indexOf("-->", index + 4);
      index = commentEnd === -1 ? body.length : commentEnd + 3;
      continue;
    }
    if (body[index] === "`") {
      codeSpan.lastIndex = index;
      const span = codeSpan.exec(body);
      const code = span ? span[0] : body.slice(index).match(/^`+/)[0];
      visible.push(code);
      index += code.length;
      continue;
    }
    visible.push(body[index]);
    index++;
  }
  return visible.join("")
    .replace(/!\[(?:\\.|[^[\]\\]|\[[^\]]*\])*\](?:\((?:\\.|[^)\\])*\)|\[[^\]]*\])?/g, "")
    .replace(/<img\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi, "");
}

function hasNoMotionReason(line) {
  const noMotion = line.match(/^\s*(?:(?:[-+*]|\d+[.)])\s+)?(?:\*\*No motion:\*\*|__No motion:__|\*\*No motion\*\*:|__No motion__:|No motion:)\s*(.*)$/i);
  if (!noMotion) return false;
  const reason = noMotion[1].trim().replace(/[*_`]/g, "").trim();
  return reason.length > 0 && !/^(?:<[^>]*>|\[[^\]]*\]|todo|tbd)[.!]?$/i.test(reason);
}

/** Whether the whole description contains a video or a filled-in no-motion reason. */
export function hasUiEvidence(body) {
  // GitHub's web editor saves CRLF, and a trailing \r would hide a valid no-motion reason.
  const source = visibleBody((body ?? "").replace(/\r\n/g, "\n"));
  const videoSource = source.replace(/(`+)[^\n]*?\1/g, "");
  if (/<video\b/i.test(videoSource)) return true;
  if (/\bhttps?:\/\/[^\s<>"')\]]+\.(?:mp4|mov|webm)(?=$|[\s<>"')\]])/im.test(videoSource)) return true;

  const assetUrl = /^https:\/\/github\.com\/user-attachments\/assets\/[a-z\d-]+$/i;
  for (const line of source.split("\n")) {
    if (assetUrl.test(line.trim())) return true;
    if (line.includes("|") && line.split("|").some((cell) => assetUrl.test(cell.trim()))) return true;
    if (hasNoMotionReason(line)) return true;
  }
  return false;
}

/** Evaluate the changed files conservatively when GitHub truncates its file list. */
export function checkUiEvidence({ body, files, changedFiles }) {
  const uiFiles = files.filter(isUiFile).map((file) => file.filename);
  const incompleteFileList = files.length < changedFiles;
  return {
    passes: (uiFiles.length === 0 && !incompleteFileList) || hasUiEvidence(body),
    uiFiles,
    incompleteFileList,
  };
}

/** Fetch the current description and up to GitHub's 3000-file limit, page by page. */
export async function fetchPullRequest(repo, pr, token, fetchRequest = fetch) {
  async function get(path) {
    const response = await fetchRequest(`https://api.github.com${path}`, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    if (!response.ok) throw new Error(`GitHub request failed: ${response.status} ${path}`);
    return response.json();
  }

  const path = `/repos/${repo}/pulls/${pr}`;
  const pullRequest = await get(path);
  const files = [];
  for (let page = 1; page <= 30; page++) {
    const batch = await get(`${path}/files?per_page=100&page=${page}`);
    files.push(...batch);
    if (batch.length < 100) break;
  }
  return { body: pullRequest.body, files, changedFiles: pullRequest.changed_files };
}

if (process.argv[1] && NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url)) {
  const { values } = NodeUtil.parseArgs({
    options: { repo: { type: "string" }, pr: { type: "string" } },
  });
  if (!/^[\w.-]+\/[\w.-]+$/.test(values.repo ?? "") || !/^[1-9]\d*$/.test(values.pr ?? "")) {
    throw new Error("Usage: bun scripts/agent/check-ui-evidence.mjs --repo <owner/name> --pr <number>");
  }
  if (!process.env.GH_TOKEN) throw new Error("GH_TOKEN is required");
  const result = checkUiEvidence(await fetchPullRequest(values.repo, values.pr, process.env.GH_TOKEN));
  if (!result.passes) {
    console.error("UI changes need a video or a no-motion reason. UI files:");
    for (const path of result.uiFiles.slice(0, 10)) console.error(`- ${path.replace(/[\r\n]/g, " ")}`);
    if (result.incompleteFileList) console.error("The file list is incomplete; treating this pull request as a UI change.");
    console.error(`Attach a video with gh pr edit ${values.pr} --attach <clip.mp4>, or add a "No motion: <why>" line to UI Changes.`);
    console.error("Editing the description reruns this check.");
    process.exitCode = 1;
  }
}

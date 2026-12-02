import type { PullRequestWake } from "@mcode/contracts/models/message";
import { TimelineNote } from "../narrative/TimelineNote";
import { CircleCheck, CircleX, GitPullRequest } from "lucide-react";
import { openGitHubUrl } from "@/features/preview/navigation/open-url-in-preview";

function failedChecksText(entry: PullRequestWake[number]): string {
  if (entry.failedCheckCount < 1 || entry.failedCheckCount > 2 || entry.failedCheckNames.length < entry.failedCheckCount) {
    return `${entry.failedCheckCount} checks failed on #${entry.number}`;
  }
  return `${entry.failedCheckNames.slice(0, entry.failedCheckCount).join(" and ")} failed on #${entry.number}`;
}

function stoppedWatchingText(entry: PullRequestWake[number]): string {
  return `Stopped watching #${entry.number}: ${entry.endReason?.replace(/-/g, " ") ?? "watch ended"}`;
}

function wakeText(entry: PullRequestWake[number]): string {
  const pr = `#${entry.number}`;
  switch (entry.changeKind) {
    case "checks-failed": return failedChecksText(entry);
    case "checks-passed": return `Checks passed on ${pr}`;
    case "changes-requested": return `Changes requested on ${pr}`;
    case "review": return `New review on ${pr}`;
    case "comment": return `New comment on ${pr}`;
    case "conflicted": return `${pr} has conflicts`;
    case "closed": return `${pr} closed`;
    case "watch-ended": return stoppedWatchingText(entry);
  }
}

/** Render only bounded wake evidence; the agent prompt never reaches this component. */
export function PullRequestWakeNotes({ entries, threadId }: { entries: PullRequestWake; threadId: string }) {
  return entries.map((entry, index) => {
    const text = wakeText(entry);
    const token = `#${entry.number}`;
    const position = text.indexOf(token);
    const url = `https://github.com/${entry.repository}/pull/${entry.number}`;
    return <TimelineNote key={`${entry.watchInstance}-${index}`}
      icon={entry.changeKind === "checks-failed" ? CircleX : entry.changeKind === "checks-passed" ? CircleCheck : undefined}
      text={<>{text.slice(0, position)}<a href={url} className="inline-flex items-center gap-1 align-baseline text-inherit" onClick={(event) => { event.preventDefault(); openGitHubUrl(url, threadId, event); }}><GitPullRequest size={12} aria-hidden="true" />{token}</a>{text.slice(position + token.length)}</>}
      tone={entry.changeKind === "checks-failed" ? "error" : "neutral"} />;
  });
}

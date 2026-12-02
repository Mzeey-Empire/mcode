import type { KeyboardEvent, ReactNode } from "react";
import type { Message } from "@/transport";
import { EntityToken } from "@/components/chat/EntityToken";
import { basename } from "@/lib/path";
import { openFileInFiles } from "@/features/files/open-file-command";
import { splitPullRequestUrls } from "@/features/pull-requests/pull-request-url";
import { PullRequestToken } from "@/features/pull-requests/tokens/PullRequestToken";

/** Props for {@link MentionedText}. */
export interface MentionedTextProps {
  /** Message text the mention ranges index into. */
  text: string;
  /** Mentions recorded when the user sent the message. */
  mentions: NonNullable<Message["mentions"]>;
  /**
   * Draws each pull request address in the text as a token. Off where the text is a preview inside a control,
   * since a token is a link and a link cannot sit inside a button.
   */
  pullRequestTokens?: boolean;
}

/**
 * Renders user text with each still-valid mention replaced by an entity token.
 * Returns inline nodes only, so callers choose the wrapping element.
 */
export function MentionedText({ text, mentions, pullRequestTokens = false }: MentionedTextProps) {
  const nodes: ReactNode[] = [];
  let cursor = 0;
  const sorted = [...mentions].sort((a, b) => a.range.start - b.range.start);

  for (const mention of sorted) {
    const rawMention = getRawMention(mention);
    if (!isVisibleMention(text, cursor, mention.range, rawMention)) continue;
    addPlainText(nodes, text.slice(cursor, mention.range.start), pullRequestTokens, `${mention.id}-${mention.range.start}-before`);
    nodes.push(createMentionToken(mention, rawMention));
    cursor = mention.range.end;
  }

  addPlainText(nodes, text.slice(cursor), pullRequestTokens, "tail");
  return <>{nodes}</>;
}

/** Gets the unmodified transcript text for a mention. */
function getRawMention(mention: NonNullable<Message["mentions"]>[number]): string {
  return mention.kind === "command" ? `/${mention.label}` : `@${mention.label}`;
}

/** Checks that a mention range still points at the user-entered mention text. */
function isVisibleMention(
  text: string,
  cursor: number,
  range: { start: number; end: number },
  rawMention: string,
): boolean {
  return range.start >= cursor
    && range.end <= text.length
    && text.slice(range.start, range.end) === rawMention;
}

/** Appends a run of text between mentions, drawing the pull request addresses in it as tokens when asked to. */
function addPlainText(nodes: ReactNode[], run: string, pullRequestTokens: boolean, key: string): void {
  if (run === "") return;
  if (!pullRequestTokens) {
    nodes.push(run);
    return;
  }
  splitPullRequestUrls(run).forEach((segment, index) => {
    if ("url" in segment) nodes.push(<PullRequestToken key={`${key}-${index}`} url={segment.url} tone="user" />);
    else nodes.push(segment.text);
  });
}

/** Creates the user-tone entity token for one valid mention. */
function createMentionToken(mention: NonNullable<Message["mentions"]>[number], rawMention: string): ReactNode {
  const label = mention.kind === "file" ? basename(mention.path) : rawMention;
  return (
    <EntityToken
      key={`${mention.id}-${mention.range.start}`}
      kind={mention.kind === "command" ? mention.namespace : mention.kind}
      label={label}
      filePath={mention.kind === "file" ? mention.path : undefined}
      title={rawMention}
      tone="user"
      invocation={mention.kind === "command"}
      {...(mention.kind === "file" ? fileLinkProps(mention.path) : {})}
    />
  );
}

/** Makes a file token act as a link that opens its file in the Files tool. */
function fileLinkProps(path: string) {
  return {
    role: "link",
    tabIndex: 0,
    className: "cursor-pointer hover:underline focus-visible:outline-none focus-visible:ring-focus",
    onClick: () => openFileInFiles(path),
    onKeyDown: (event: KeyboardEvent<HTMLSpanElement>) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      openFileInFiles(path);
    },
  };
}

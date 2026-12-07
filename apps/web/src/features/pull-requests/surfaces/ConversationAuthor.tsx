import type { PullRequestActor } from "@mcode/contracts/pull-requests";
import { UserRound } from "lucide-react";
import { safePullRequestHttpUrl } from "./safePullRequestHttpUrl";

/** Avatar and login of the person who wrote a comment, with a fallback glyph when GitHub gave none. */
export function ConversationAuthor({
  author,
  className = "font-medium text-ink/90",
}: {
  author: PullRequestActor | null;
  className?: string;
}) {
  const label = author?.login ?? "Unknown actor";
  const avatarUrl = author?.avatarUrl
    ? safePullRequestHttpUrl(author.avatarUrl)
    : null;

  return (
    <span className={`flex min-w-0 items-center gap-2 ${className}`}>
      {avatarUrl ? (
        <img
          src={avatarUrl}
          alt=""
          className="size-5 shrink-0 rounded-full object-cover"
        />
      ) : (
        <UserRound
          size={16}
          aria-hidden
          className="shrink-0 text-muted"
        />
      )}
      <span className="text-fade">{label}</span>
    </span>
  );
}

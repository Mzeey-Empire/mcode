import { useState } from "react";
import { Globe } from "lucide-react";
import { toolKindOf } from "@mcode/contracts/compat/tool-kind";
import type { ToolRendererProps } from "./types";
import { ToolCallWrapper } from "./ToolCallWrapper";
import { ShowMoreButton } from "./ShowMoreButton";

const MAX_LINES = 15;

function webBadge({ subject, toolInput }: ToolRendererProps["toolCall"]): string {
  return subject?.pattern ?? subject?.url ?? String(toolInput.query ?? toolInput.url ?? "");
}

export function WebRenderer({ toolCall, isActive }: ToolRendererProps) {
  const [showAll, setShowAll] = useState(false);
  const isSearch = toolKindOf(toolCall) === "web-search";
  const badge = webBadge(toolCall);
  const lines = (toolCall.output ?? "").split("\n");
  const visible = showAll ? lines : lines.slice(0, MAX_LINES);

  return (
    <ToolCallWrapper
      icon={Globe}
      label={isSearch ? "Searched web" : "Fetched page"}
      badge={badge}
      isActive={isActive}
    >
      {lines.length > 0 && lines[0].trim() && (
        <div>
          <pre className="max-h-64 overflow-auto rounded bg-hover/30 p-2 text-xs leading-relaxed text-muted font-mono whitespace-pre-wrap">
            {visible.join("\n")}
          </pre>
          <ShowMoreButton
            totalCount={lines.length}
            visibleCount={MAX_LINES}
            expanded={showAll}
            onToggle={() => setShowAll((p) => !p)}
          />
        </div>
      )}
    </ToolCallWrapper>
  );
}

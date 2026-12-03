import { CodeBlock } from "@/components/chat/CodeBlock";
import { resolveCodeBlockLanguage } from "@/lib/resolve-code-block-language";

/** Props for {@link RemoteCodeBlock}. */
export interface RemoteCodeBlockProps {
  /** The block's text, without the newline that ends its last line. */
  code: string;
  /** The fence language. Empty when the sender gave none, in which case a leading path line may still name one. */
  fenceLanguage: string;
}

/**
 * A fenced code block from remote pull request content, shown through the chat's code block so it gets the
 * same syntax colours and copy button. It wraps instead of scrolling sideways, so a long line never widens
 * the pane.
 */
export function RemoteCodeBlock({ code, fenceLanguage }: RemoteCodeBlockProps) {
  const { language, label } = resolveCodeBlockLanguage(fenceLanguage, code);
  return (
    <div
      data-remote-code-block
      className={[
        "min-w-0",
        "[&_[data-code-block]>div]:overflow-x-hidden",
        "[&_[data-code-block]_pre]:!min-w-0",
        "[&_[data-code-block]_pre]:!w-full",
        "[&_[data-code-block]_pre]:!whitespace-pre-wrap",
        "[&_[data-code-block]_code]:break-words",
        "[&_[data-code-block]_code]:whitespace-pre-wrap",
      ].join(" ")}
    >
      <CodeBlock code={code} language={language} languageLabel={label} isStreaming={false} />
    </div>
  );
}

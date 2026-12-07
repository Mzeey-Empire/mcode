/** Width and flattened alert and disclosure boxes for a comment inside the Summary conversation. */
export const CONVERSATION_MARKDOWN_CLASS = [
  "max-w-[72ch]",
  "[&_[data-github-alert]]:rounded-none",
  "[&_[data-github-alert]]:border-0",
  "[&_details[data-github-disclosure]]:rounded-none",
  "[&_details[data-github-disclosure]]:border-0",
  "[&_details[data-github-disclosure]]:border-t",
  "[&_details[data-github-disclosure]]:bg-transparent",
  "[&_details[data-github-disclosure]>summary]:px-0",
].join(" ");

/**
 * Typography for remote pull request content. It lives apart from the lazy Markdown renderer so the
 * HTML renderer can share it without importing react-markdown.
 */
export const REMOTE_PROSE_CLASS = [
  "space-y-4",
  "[&_h1]:mt-5 [&_h1]:border-b [&_h1]:border-border/50 [&_h1]:pb-2 [&_h1]:text-base [&_h1]:font-semibold",
  "[&_h2]:mt-5 [&_h2]:border-b [&_h2]:border-border/50 [&_h2]:pb-2 [&_h2]:text-base [&_h2]:font-semibold",
  "[&_h3]:mt-3 [&_h3]:text-sm [&_h3]:font-medium",
  "[&_ul]:space-y-1 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:space-y-1 [&_ol]:list-decimal [&_ol]:pl-5",
  "[&_li]:my-1",
  "[&_a]:text-link [&_a]:underline [&_a]:underline-offset-2",
  "[&_hr]:my-5 [&_hr]:border-border/50",
  "[&_code]:rounded-sm [&_code]:bg-hover/35 [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-xs",
  "[&_[data-code-block]_code]:rounded-none [&_[data-code-block]_code]:bg-transparent [&_[data-code-block]_code]:p-0",
  "[&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto [&_table]:border-collapse",
  "[&_th]:border [&_th]:border-border/40 [&_th]:px-2 [&_th]:py-1 [&_th]:text-left",
  "[&_td]:border [&_td]:border-border/40 [&_td]:px-2 [&_td]:py-1",
].join(" ");

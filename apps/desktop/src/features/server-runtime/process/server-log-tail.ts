const LOG_TAIL_LINES = 40;
/** Terminal colour and cursor codes, which the server's logger writes and the failure card would show as text. */
const TERMINAL_CODES = /\u001B\[[0-9;?]*[A-Za-z]/g;

/** The last lines of the server's log as plain text, for a startup failure's details. */
export function serverLogTail(content: string): string {
  return content.replace(TERMINAL_CODES, "").split("\n").slice(-LOG_TAIL_LINES).join("\n").trim();
}

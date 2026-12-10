/** Rejects secret-shaped output without including any matched input in diagnostics. */
export function scanReplay(value: unknown, privateStrings: readonly string[] = []): void {
  const serialized = JSON.stringify(value);
  const forbidden = [
    /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i,
    /\b[a-z]:[\\/]/i,
    /\/(?:home|Users|usr|var|tmp|etc)\//,
    /(?:^|[\s"'(])\/[a-z0-9_.-]+(?:\/|$)/i,
    /\\\\\\\\[a-z0-9]/i,
    /https?:\/\/(?!example\.test\/[a-z]+(?:[\\"\s)\]>'`*_]|$))/i,
    /\b(?:sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9]{12,}|AKIA[A-Z0-9]{16})/i,
    /\b[A-Z][A-Z0-9_]*(?:=|\\u003d)[^\s"}]+/,
    /\b(?:bearer|password|api[_-]?key|secret)\s*[:=]\s*[^\s"}]+/i,
  ];
  const rule = forbidden.findIndex((pattern) => pattern.test(serialized));
  if (rule !== -1) throw new Error(`Unsafe replay output (rule ${rule})`);
  if (privateStrings.some((text) => text.length >= 12 && /[\p{L}\p{N}]/u.test(text) && serialized.includes(JSON.stringify(text).slice(1, -1)))) {
    throw new Error("Unsafe replay output (source match)");
  }
}

/** The file or pattern a call acted on: muted directory, ink file name, in mono. */
export function ToolObject({ path }: { path: string }) {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1;
  return (
    <span className="min-w-0 text-fade whitespace-nowrap font-mono text-code">
      <span className="text-muted">{path.slice(0, cut)}</span>
      <span className="text-ink">{path.slice(cut)}</span>
    </span>
  );
}

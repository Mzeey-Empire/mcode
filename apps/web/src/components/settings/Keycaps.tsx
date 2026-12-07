/** One keycap per key, in the monospace face so a column of shortcuts lines up. */
export function Keycaps({ keys }: { readonly keys: readonly string[] }) {
  return (
    <span className="flex shrink-0 gap-1">
      {keys.map((key, index) => (
        <kbd
          key={`${index}-${key}`}
          className="inline-grid h-6 min-w-6 place-items-center rounded-sm bg-ink/9 px-[0.7rem] font-mono text-compact leading-[1.6rem] text-ink/88 [font-variant-ligatures:none]"
        >
          {key}
        </kbd>
      ))}
    </span>
  );
}

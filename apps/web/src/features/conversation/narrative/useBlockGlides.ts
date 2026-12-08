import { useEffect, useRef, useState } from "react";

/** Records only blocks first observed after this owner mounted. */
export function useBlockGlides(keys: readonly string[], enabled: boolean): Map<string, number> {
  const seen = useRef(new Set(keys));
  const pending = useRef(new Map<string, number>());
  for (const key of keys) {
    if (seen.current.has(key)) continue;
    seen.current.add(key);
    if (enabled) pending.current.set(key, Date.now());
  }
  return pending.current;
}

/** Consumes one entrance and preserves its original deadline across rerenders. */
export function useBlockGlide(key: string, pending: Map<string, number>) {
  const [startedAt] = useState(() => pending.get(key));
  const [gliding, setGliding] = useState(() => startedAt !== undefined && Date.now() - startedAt < 200);
  useEffect(() => {
    pending.delete(key);
    if (!gliding) return;
    const timer = window.setTimeout(() => setGliding(false), Math.max(0, 200 - (Date.now() - (startedAt ?? 0))));
    return () => window.clearTimeout(timer);
  }, [gliding, pending, key, startedAt]);
  return { gliding, startedAt };
}

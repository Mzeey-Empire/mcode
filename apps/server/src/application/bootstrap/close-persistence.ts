/** Releases persistence tasks before closing the writer they borrow, even after a cleanup failure. */
export async function closePersistence(options: {
  readonly closeScope: () => Promise<void>;
  readonly closeWriter: () => Promise<void>;
}): Promise<void> {
  try { await options.closeScope(); }
  finally { await options.closeWriter(); }
}

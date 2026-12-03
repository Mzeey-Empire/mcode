/** Widths, in pixels, that decide whether this repository's name still fits beside the title. */
export interface RepositoryFitMeasure {
  /** Whether the name is hidden right now. */
  readonly hidden: boolean;
  /** The title's full width, as if it never faded. */
  readonly titleNaturalWidth: number;
  /** The width the title has now. */
  readonly titleVisibleWidth: number;
  /** The name's width when it was last shown. */
  readonly repositoryWidth: number;
}

/**
 * Whether this thread's own repository name should give way to the title. The name hides when the title
 * would be cut, and returns only when the title would still fit with the name beside it, so a width that
 * sits on the edge does not flicker. Another repository's name never goes through this: it must stay visible.
 */
export function shouldHideOwnRepository(measure: RepositoryFitMeasure): boolean {
  const { hidden, titleNaturalWidth, titleVisibleWidth, repositoryWidth } = measure;
  if (!hidden) return titleNaturalWidth > titleVisibleWidth;
  return titleNaturalWidth > titleVisibleWidth - repositoryWidth;
}

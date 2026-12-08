/**
 * `bun test` options whose value may follow as a separate argument, so the bun test guard
 * does not count the value as a test path. Mirrors `bun test --help`; a test fails when Bun
 * adds a value-taking option that is missing here.
 */
export const BUN_TEST_VALUE_OPTIONS = new Set([
  "--timeout", "--rerun-each", "--retry", "--seed", "--coverage-reporter", "--coverage-dir",
  "-t", "--test-name-pattern", "--reporter", "--reporter-outfile", "--max-concurrency",
  "--path-ignore-patterns", "--parallel-delay", "--shard", "--timings", "--preload",
]);

/**
 * Options whose value is optional. Only a numeric next argument is their value; `--changed`
 * takes a ref that cannot be told apart from a path, so the guard treats its next word as a path.
 */
export const BUN_TEST_OPTIONAL_NUMERIC_OPTIONS = new Set(["--bail", "--parallel"]);
export const BUN_TEST_OPTIONAL_REF_OPTIONS = new Set(["--changed"]);

/**
 * `bun test` and global `bun` options whose value may follow as a separate argument, so the
 * bun test guard does not count the value as a test path. Mirrors `bun test --help` and
 * `bun --help`; a test fails when Bun lists a value-taking option that is missing here.
 */
export const BUN_TEST_VALUE_OPTIONS = new Set([
  // bun test --help
  "--timeout", "--rerun-each", "--retry", "--seed", "--coverage-reporter", "--coverage-dir",
  "-t", "--test-name-pattern", "--reporter", "--reporter-outfile", "--max-concurrency",
  "--path-ignore-patterns", "--parallel-delay", "--shard", "--timings",
  // bun --help
  "--elide-lines", "-F", "--filter", "--shell", "--watch-kill-signal", "-r", "--preload", "--require",
  "--import", "--cpu-prof-name", "--cpu-prof-dir", "--cpu-prof-interval", "--heap-prof-name",
  "--heap-prof-dir", "--heap-prof-interval", "--install", "-e", "--eval", "-p", "--print", "--port",
  "--conditions", "--fetch-preconnect", "--max-http-header-size", "--dns-result-order",
  "--redirect-warnings", "--disable-warning", "--title", "--unhandled-rejections", "--console-depth",
  "--user-agent", "--cron-title", "--cron-period", "--main-fields", "--extension-order",
  "--tsconfig-override", "-d", "--define", "--drop", "--feature", "-l", "--loader", "--jsx-factory",
  "--jsx-fragment", "--jsx-import-source", "--jsx-runtime", "--env-file", "--cwd", "-c", "--config",
]);

/**
 * Options whose value is optional. Only a numeric next argument is their value; `--changed`
 * takes a ref that cannot be told apart from a path, so the guard treats its next word as a path.
 */
export const BUN_TEST_OPTIONAL_NUMERIC_OPTIONS = new Set(["--bail", "--parallel"]);
export const BUN_TEST_OPTIONAL_REF_OPTIONS = new Set(["--changed"]);

/** Debugger options take an optional port or URL; a next argument with a digit-only or host:port shape is theirs. */
export const BUN_OPTIONAL_INSPECT_OPTIONS = new Set(["--inspect", "--inspect-wait", "--inspect-brk"]);

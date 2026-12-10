const sqliteModules = [
  "bun:sqlite", "node:sqlite", "better-sqlite3", "sqlite3", "drizzle-orm/bun-sqlite",
  "drizzle-orm/sqlite-core", "drizzle-orm/better-sqlite3", "drizzle-orm/sqlite-proxy",
];

/** Blocking families, module operation prefixes and unshadowed global objects. */
export const FAMILIES = {
  filesystem: {
    modules: { fs: "", "node:fs": "" },
    globals: {},
    operations: [
      "accessSync", "appendFileSync", "chmodSync", "chownSync", "closeSync", "copyFileSync", "cpSync",
      "existsSync", "fchmodSync", "fchownSync", "fdatasyncSync", "fstatSync", "fsyncSync", "ftruncateSync",
      "futimesSync", "globSync", "lchmodSync", "lchownSync", "linkSync", "lstatSync", "lutimesSync",
      "mkdirSync", "mkdtempSync", "mkdtempDisposableSync", "openSync", "opendirSync", "readFileSync",
      "readdirSync", "readlinkSync", "readSync", "readvSync", "realpathSync", "realpathSync.native",
      "renameSync", "rmdirSync", "rmSync", "statSync", "statfsSync", "symlinkSync", "truncateSync",
      "unlinkSync", "utimesSync", "writeFileSync", "writeSync", "writevSync",
    ],
  },
  process: {
    modules: { child_process: "", "node:child_process": "", bun: "Bun", process: "process", "node:process": "process" },
    globals: { Bun: "Bun", process: "process", Atomics: "Atomics" },
    operations: ["execSync", "execFileSync", "spawnSync", "Bun.spawnSync", "Bun.sleepSync", "process.kill", "Atomics.wait"],
  },
  helper: { modules: {}, globals: {}, operations: [] },
  sqliteImport: {
    modules: Object.fromEntries(sqliteModules.map((specifier) => [specifier, ""])),
    globals: {},
    operations: sqliteModules.flatMap((specifier) => [`${specifier}:value`, `${specifier}:type-only`]),
  },
};

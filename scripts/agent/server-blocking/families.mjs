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
};

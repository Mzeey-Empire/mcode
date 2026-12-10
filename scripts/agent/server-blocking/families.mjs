/** Blocking families supported by this layer, with explicit Node filesystem exports. */
export const FAMILIES = {
  filesystem: {
    modules: ["fs", "node:fs"],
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
};

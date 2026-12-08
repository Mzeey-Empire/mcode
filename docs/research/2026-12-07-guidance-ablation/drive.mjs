#!/usr/bin/env bun
/** Snapshots replicates one at a time (key.json has one writer), installs them one at a time, and runs agents in a pool. */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";

const HARNESS = NodePath.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const config = JSON.parse(NodeFS.readFileSync(NodePath.join(HARNESS, "config.json"), "utf8"));
const [concurrency = "6", repFrom = "1", repTo = repFrom] = process.argv.slice(2);
const cells = ["W", "S"].flatMap((t) => ["A", "B", "C"].map((c) => [t, c]));
const shuffle = (xs) => xs.map((x) => [NodeCrypto.randomInt(1e9), x]).sort((a, b) => a[0] - b[0]).map(([, x]) => x);
const log = (...a) => NodeFS.appendFileSync(NodePath.join(HARNESS, "drive.log"), new Date().toISOString() + " " + a.join(" ") + "\n");
const bun = (args, env = {}) => new Promise((resolve) => {
  const child = NodeChildProcess.spawn("bun", args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { out += d; });
  child.on("exit", (code) => resolve({ code, out }));
});
const evalCmd = (args, env) => bun([NodePath.join(HARNESS, "eval.mjs"), ...args], env);

const order = [];
// CELLS="W:C:2,S:B:3" resumes a partial set; the order stays shuffled within each replicate number.
if (process.env.CELLS) {
  const listed = process.env.CELLS.split(",").map((c) => c.split(":")).map(([t, c, r]) => [t, c, Number(r)]);
  for (const rep of [...new Set(listed.map((c) => c[2]))].sort()) order.push(...shuffle(listed.filter((c) => c[2] === rep)));
} else {
  for (let rep = Number(repFrom); rep <= Number(repTo); rep++) for (const cell of shuffle(cells)) order.push([...cell, rep]);
}

const ready = [];
let producing = true;
const wakers = [];
const wake = () => { for (const w of wakers.splice(0)) w(); };
const producer = (async () => {
  for (const [task, cond, rep] of order) {
    const snap = await evalCmd(["snapshot", task, cond, String(rep)]);
    if (snap.code !== 0) { log("snapshot failed", task, cond, rep, snap.out.slice(-500)); continue; }
    const id = snap.out.trim().split("\n").pop();
    const repo = NodePath.join(config.evalRoot, "runs", id, "repo");
    const install = await bun(["install", "--frozen-lockfile", "--cwd", repo]);
    NodeFS.writeFileSync(NodePath.join(config.evalRoot, "runs", id, "install.log"), install.out);
    log("ready", id, task + cond, rep, "install", install.code);
    ready.push(id);
    wake();
  }
  producing = false;
  wake();
})();

async function next() {
  while (!ready.length && producing) await new Promise((r) => wakers.push(r));
  return ready.shift();
}

const workers = Array.from({ length: Number(concurrency) }, async () => {
  for (let id = await next(); id; id = await next()) {
    log("start", id);
    const run = await evalCmd(["run", id], { SKIP_INSTALL: "1" });
    const audit = await evalCmd(["audit", id]);
    log("done", id, "exit", run.code, "audit", audit.code);
  }
});
await producer;
await Promise.all(workers);
log("all done");

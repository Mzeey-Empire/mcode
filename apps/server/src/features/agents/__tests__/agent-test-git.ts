import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

type Checkout = { repository: string; branch: string | null; head: string; index: Map<string, Buffer>; locked?: string };
type Repository = { refs: Map<string, string>; remotes: Map<string, string> };
type GitContext = { cwd: string; checkout: Checkout; repository: Repository; args: string[]; resolve: (ref: string) => string };

/** Deterministic Git boundary for agent tests; unsupported commands fail without starting a process. */
export class AgentTestGit {
  private readonly repositories = new Map<string, Repository>();
  private readonly checkouts = new Map<string, Checkout>();
  private readonly commits = new Map<string, Map<string, Buffer>>();
  private nextCommit = 1;

  constructor(readonly root: string) {}

  run(command: string, input: readonly string[], cwd = this.root): string {
    if (command !== "git") throw new Error(`Unexpected process: ${command}`);
    const parsed = this.commandArguments(input, cwd);
    const args = parsed.args;
    cwd = parsed.cwd;
    cwd = this.path(cwd);
    const operation = args.shift();
    if (operation === "init") {
      const branchFlag = args.indexOf("-b");
      this.repositories.set(cwd, { refs: new Map(), remotes: new Map() });
      this.checkouts.set(cwd, { repository: cwd, branch: args[branchFlag + 1] ?? "main", head: "", index: new Map() });
      NodeFS.mkdirSync(NodePath.join(cwd, ".git"), { recursive: true });
      return "";
    }
    const checkout = this.checkouts.get(cwd);
    if (!checkout) throw new Error(`Not a fixture Git repository: ${cwd}`);
    const repository = this.repositories.get(checkout.repository);
    if (!repository) throw new Error("Missing fixture repository");
    const context = { cwd, checkout, repository, args, resolve: (ref: string) => this.resolve(checkout, repository, ref) };
    const operations: Record<string, (context: GitContext) => string> = {
      config: ({ args, repository }) => {
        if (args.includes("--get")) {
          const remote = repository.remotes.get("origin");
          if (!remote) throw new Error("No fixture origin");
          return remote;
        }
        return "";
      },
      add: ({ cwd, checkout, args }) => {
        const paths = args.includes("-A") || args.includes("--all") ? ["."] : args.filter(arg => !arg.startsWith("-"));
        this.stage(cwd, checkout, paths);
        return "";
      },
      commit: ({ cwd, checkout, repository, args }) => {
        if (args.includes("-a") || args.includes("-am") || args.includes("--all")) this.stage(cwd, checkout, [...checkout.index.keys()]);
        checkout.head = this.save(new Map(checkout.index));
        if (checkout.branch) repository.refs.set(checkout.branch, checkout.head);
        return checkout.head;
      },
      "rev-parse": ({ cwd, checkout, args, resolve }) => {
        if (args.includes("--show-toplevel")) return cwd;
        if (args.includes("--is-inside-work-tree")) return "true";
        if (args.some(arg => ["--git-common-dir", "--git-dir", "--git-path"].includes(arg))) return this.gitPath(checkout, cwd, args);
        if (args.includes("--abbrev-ref")) return checkout.branch ?? "HEAD";
        const commit = resolve(args.at(-1) ?? "HEAD");
        return args.includes("--short") ? commit.slice(0, 7) : commit;
      },
      "symbolic-ref": ({ checkout, args }) => {
        if (args.at(-1) === "refs/remotes/origin/HEAD") throw new Error("No fixture origin HEAD");
        if (!checkout.branch) throw new Error("Detached fixture HEAD");
        return checkout.branch;
      },
      "show-ref": ({ args, resolve }) => resolve(args.at(-1) ?? "HEAD"),
      branch: ({ checkout, repository, args, resolve }) => {
        if (args.includes("--show-current")) return checkout.branch ?? "";
        if (!args.length || args.some(arg => arg === "--list" || arg.startsWith("--format="))) {
          return [...repository.refs.keys()].filter(ref => !ref.startsWith("refs/") && !ref.startsWith("origin/")).sort().join("\n");
        }
        const name = args.find(arg => !arg.startsWith("-"));
        if (!name) throw new Error("Missing fixture branch");
        if (args.includes("-D") || args.includes("-d")) repository.refs.delete(name);
        else repository.refs.set(name, resolve(args.at(-1) === name ? "HEAD" : args.at(-1) ?? "HEAD"));
        return "";
      },
      remote: ({ args, repository }) => {
        if (args[0] === "add") repository.remotes.set(args[1] ?? "origin", this.path(args[2] ?? ""));
        else if (args[0] === "get-url") {
          const remote = repository.remotes.get(args[1] ?? "origin");
          if (!remote) throw new Error("No fixture remote");
          return remote;
        } else if (args[0] !== "set-head" && args.length) throw new Error(`Unsupported fixture remote: ${args.join(" ")}`);
        return "";
      },
      fetch: ({ args, repository }) => {
        const origin = repository.remotes.get("origin");
        const remote = origin && this.repositories.get(origin);
        if (!remote) throw new Error("No fixture origin");
        const spec = args.at(-1)?.replace(/^\+/, "") ?? "main";
        const [source = "main", destination] = spec.split(":");
        const commit = remote.refs.get(source.replace(/^refs\/heads\//, ""));
        if (!commit) throw new Error(`Unknown fixture remote ref: ${source}`);
        repository.refs.set(destination ?? `origin/${source}`, commit);
        repository.refs.set("FETCH_HEAD", commit);
        return "";
      },
      "update-ref": ({ args, repository, resolve }) => { repository.refs.set(args[0] ?? "", resolve(args[1] ?? "HEAD")); return ""; },
      worktree: ({ cwd, checkout, repository, args, resolve }) => this.worktree(cwd, checkout, repository, args, resolve),
      status: ({ cwd, checkout, args }) => {
        const committed = this.commits.get(checkout.head) ?? new Map<string, Buffer>();
        const files = this.files(cwd);
        const ignoredNames = (files.get(".gitignore")?.toString() ?? "").split(/\r?\n/)
          .map(rule => rule.trim()).filter(rule => rule && !rule.startsWith("#"));
        // Fail explicitly if a fixture needs more than the literal names modelled here.
        if (ignoredNames.some(rule => /[/*?![\]\\]/.test(rule))) throw new Error("Fixture Git supports only literal ignore names");
        const entries = [...new Set([...committed.keys(), ...files.keys()])].sort().flatMap(name => {
          const current = files.get(name);
          const previous = committed.get(name);
          if (!current) return [` D ${name}`];
          if (!previous) {
            if (name.split("/").some(part => ignoredNames.includes(part))) {
              return args.includes("--ignored=matching") || args.includes("--ignored") ? [`!! ${name}`] : [];
            }
            return args.includes("--untracked-files=no") ? [] : [`?? ${name}`];
          }
          return current.equals(previous) ? [] : [` M ${name}`];
        });
        const separator = args.includes("-z") ? "\0" : "\n";
        return entries.length ? entries.join(separator) + separator : "";
      },
      "ls-files": ({ cwd, args }) => [...this.files(cwd).keys()].join(args.includes("-z") ? "\0" : "\n"),
      "read-tree": () => "",
      "write-tree": ({ cwd }) => this.save(this.files(cwd)),
      "commit-tree": ({ args, resolve }) => resolve(args[0] ?? "HEAD"),
      diff: () => "",
      "rev-list": () => "0",
      log: () => "",
    };
    const execute = operation && operations[operation];
    if (!execute) throw new Error(`Unsupported fixture Git: ${operation} ${args.join(" ")}`);
    return execute(context);
  }

  private commandArguments(input: readonly string[], cwd: string) {
    const args = [...input];
    while (args[0] === "-C" || args[0] === "-c") {
      if (args.shift() === "-C") cwd = args.shift() ?? cwd;
      else args.shift();
    }
    return { args, cwd };
  }

  private gitPath(checkout: Checkout, cwd: string, args: string[]): string {
    if (args.includes("--git-common-dir")) return NodePath.join(checkout.repository, ".git");
    if (args.includes("--git-path")) return NodePath.join(cwd, ".git", args.at(-1) ?? "index");
    return NodePath.join(cwd, ".git");
  }

  private resolve(checkout: Checkout, repository: Repository, ref: string): string {
    const name = ref.replace(/\^\{commit\}$/, "").replace(/^refs\/heads\//, "");
    const commit = name === "HEAD" ? checkout.head : repository.refs.get(name) ?? (this.commits.has(name) ? name : "");
    if (!commit) throw new Error(`Unknown fixture Git ref: ${ref}`);
    return commit;
  }

  private worktree(cwd: string, checkout: Checkout, repository: Repository, args: string[], resolve: (ref: string) => string): string {
    const operation = args.shift();
    if (operation === "list") return this.listWorktrees(checkout, args);
    if (operation === "prune") return "";
    if (operation === "add") return this.addWorktree(cwd, checkout, repository, args, resolve);
    const parsed = this.worktreeArguments(args);
    const path = this.path(NodePath.resolve(cwd, parsed.values[0] ?? ""));
    const target = this.checkouts.get(path);
    if (!target) throw new Error("Unknown fixture worktree");
    if (operation === "lock") target.locked = parsed.lock ?? "";
    else if (operation === "unlock") delete target.locked;
    else if (operation === "remove") {
      this.checkouts.delete(path);
      NodeFS.rmSync(path, { recursive: true, force: true });
    } else throw new Error(`Unsupported fixture worktree: ${operation}`);
    return "";
  }

  private listWorktrees(checkout: Checkout, args: string[]): string {
    const separator = args.includes("-z") ? "\0" : "\n";
    return [...this.checkouts].filter(([, item]) => item.repository === checkout.repository).map(([path, item]) => [
      `worktree ${path.replaceAll("\\", "/")}`, `HEAD ${item.head}`,
      item.branch ? `branch refs/heads/${item.branch}` : "detached",
      ...(item.locked === undefined ? [] : [item.locked ? `locked ${item.locked}` : "locked"]), "",
    ].join(separator)).join(separator) + separator;
  }

  private worktreeArguments(args: string[]) {
    const values: string[] = [];
    let branch: string | null = null;
    let lock: string | undefined;
    for (let index = 0; index < args.length; index++) {
      const argument = args[index];
      if (argument === "-b") branch = args[++index] ?? null;
      else if (argument === "--reason") lock = args[++index] ?? "";
      else if (argument && !argument.startsWith("-")) values.push(argument);
    }
    return { values, branch, lock };
  }

  private addWorktree(cwd: string, checkout: Checkout, repository: Repository, args: string[], resolve: (ref: string) => string): string {
    const { values, branch: requestedBranch, lock } = this.worktreeArguments(args);
    const path = this.path(NodePath.resolve(cwd, values[0] ?? ""));
    this.requireEmptyWorktree(path);
    const head = resolve(values[1] ?? "HEAD");
    const branch = requestedBranch ?? (args.includes("--detach") ? null : values[1] ?? null);
    if (branch) repository.refs.set(branch, head);
    NodeFS.mkdirSync(path, { recursive: true });
    this.writeCheckout(path, head);
    NodeFS.writeFileSync(NodePath.join(path, ".git"), `gitdir: ${NodePath.join(checkout.repository, ".git")}\n`);
    this.checkouts.set(path, { repository: checkout.repository, branch, head, index: new Map(this.commits.get(head)), locked: args.includes("--lock") ? lock ?? "" : undefined });
    return "";
  }

  private requireEmptyWorktree(path: string): void {
    if (this.checkouts.has(path) || (NodeFS.existsSync(path) && NodeFS.readdirSync(path).length)) throw new Error("Fixture worktree path occupied");
  }

  private writeCheckout(path: string, head: string): void {
    for (const [name, content] of this.commits.get(head) ?? []) {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(path, name)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(path, name), content);
    }
  }

  private path(path: string): string {
    const absolute = NodeFS.existsSync(path) ? NodeFS.realpathSync.native(path)
      : NodePath.join(NodeFS.realpathSync.native(NodePath.dirname(path)), NodePath.basename(path));
    const relative = NodePath.relative(this.root, absolute);
    if (relative === ".." || relative.startsWith(`..${NodePath.sep}`) || NodePath.isAbsolute(relative)) throw new Error(`Git path outside fixture: ${absolute} (root ${this.root})`);
    return absolute;
  }

  private files(directory: string, prefix = ""): Map<string, Buffer> {
    const files = new Map<string, Buffer>();
    for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const name = prefix + entry.name;
      if (entry.isDirectory()) for (const item of this.files(NodePath.join(directory, entry.name), `${name}/`)) files.set(...item);
      else files.set(name, NodeFS.readFileSync(NodePath.join(directory, entry.name)));
    }
    return files;
  }

  private stage(cwd: string, checkout: Checkout, paths: string[]): void {
    const files = this.files(cwd);
    for (const name of new Set([...checkout.index.keys(), ...files.keys()])) {
      if (!paths.some(path => path === "." || name === path || name.startsWith(`${path}/`))) continue;
      const content = files.get(name);
      if (content) checkout.index.set(name, content);
      else checkout.index.delete(name);
    }
  }

  private save(files: Map<string, Buffer>): string {
    const id = (this.nextCommit++).toString(16).padStart(40, "0");
    this.commits.set(id, files);
    return id;
  }
}

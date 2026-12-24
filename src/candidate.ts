/**
 * The files the check and the reviewer see: exactly one commit, checked out
 * from the host clone. The implementing agent's workspace is never used for
 * this, because its working files and its .git can differ from the commit that
 * gets published, by accident or on purpose.
 *
 * Three directories sit next to the agent's workspace. `.source` holds the
 * commit and nothing ever runs in it; the reviewer's read and search tools use
 * it, and the list tool reads the commit itself. `.deps` holds the node_modules directories the install made, copied
 * before any of the project's code ran. `.run` is where commands run. It is made
 * equal to the other two before every command, so what one command changes
 * cannot mislead the next.
 */
import { lstatSync, type Dirent } from "node:fs";
import { chmod, constants, copyFile, mkdir, readdir, readlink, symlink } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import type { ExecutorCleanupGuard } from "./executors/cleanup-guard.ts";
import { createWorkspaceExecutor, releaseWorkspace, type WorkspaceExecutorProfile } from "./executors/factory.ts";
import { bindExecutorDeadline, type Executor } from "./executors/index.ts";
import { checkOutCommit, listCommit, removeTree } from "./git.ts";
import type { DeadlineOptions } from "./deadline.ts";

/**
 * The documented offline install (docker/executor/README.md), without the
 * commit's own bunfig.toml: that can name a "security scanner", which Bun runs
 * during the install even with --ignore-scripts. TMPDIR may be inside
 * node_modules, which a new checkout does not have.
 */
export const INSTALL_COMMAND = 'mkdir -p "${TMPDIR:-/tmp}" && bun install --config=/dev/null --offline --ignore-scripts --frozen-lockfile';

export interface CandidateOptions extends DeadlineOptions {
  bareDir: string;
  /** The agent's workspace; the candidate's directories are named after it. */
  worktreePath: string;
  branch: string;
  baseBranch: string;
  authorName: string;
  authorEmail: string;
  cleanupGuard: ExecutorCleanupGuard;
  profile?: WorkspaceExecutorProfile;
}

export interface Candidate {
  readonly commit: string;
  readonly executor: Executor;
  /** Run this once, before anything that needs dependencies. Null if the commit has no lockfile. */
  readonly installCommand: string | null;
  /** Give every later command the node_modules directories the last one left. Call this right after the install. */
  keepDependencies(): Promise<void>;
}

const directories = (worktreePath: string) => ({ source: `${worktreePath}.source`, deps: `${worktreePath}.deps`, run: `${worktreePath}.run` });

/** Replaces the previous candidate of the same workspace. */
export async function openCandidate(options: CandidateOptions, commit: string): Promise<Candidate> {
  const { cleanupGuard, profile } = options;
  const { source, deps, run } = directories(options.worktreePath);
  for (const path of [source, run]) await releaseWorkspace(path, options);
  await checkOutCommit({ ...options, worktreePath: source, commit });
  const paths = await listCommit(options.bareDir, commit, options);
  for (const path of [deps, run]) { await removeTree(path); await mkdir(path); }
  const written: Written = new Map();
  // A fixed profile has no read-only form. Reading runs only `cat` and `rg`, never the project's code.
  const reader = bindExecutorDeadline(createWorkspaceExecutor(source, { cleanupGuard, searchAll: true, ...(profile ? { profile } : { readOnly: true }) }), options);
  const runner = bindExecutorDeadline(createWorkspaceExecutor(run, { cleanupGuard, ...(profile ? { profile } : {}) }), options);
  return {
    commit,
    // A link would make this depend on what exists on the host.
    installCommand: ["bun.lock", "bun.lockb"].some(name => paths.includes(name) && lstatSync(join(source, name)).isFile()) ? INSTALL_COMMAND : null,
    keepDependencies: async () => {
      cleanupGuard.assertSafe();
      await removeTree(deps);
      await mkdir(deps);
      await copyDependencies(run, deps, written);
    },
    executor: {
      workspaceRoot: run,
      readFile: (path, opts) => reader.readFile(relative(run, resolve(run, path)), opts),
      listFiles: async (pattern) => {
        // Like ripgrep, which the agent's tool uses: a pattern without a slash matches at any depth.
        const glob = new Bun.Glob(pattern.includes("/") ? pattern.replace(/^\.?\/+/, "") : `**/${pattern}`);
        return paths.filter(path => glob.match(path)).sort();
      },
      grep: reader.grep,
      writeFile: async () => { throw new Error("candidate_is_read_only"); },
      run: async (command, opts) => {
        // The host must not write where a container may still be running.
        cleanupGuard.assertSafe();
        await restore([source, deps], run, written);
        return await runner.run(command, opts);
      },
    },
  };
}

/**
 * Delete the candidate's directories. If a container may still be using them, the
 * next run does it. They can be from an earlier run whose container is still
 * there: while the host deletes, it could swap a directory for a link to
 * somewhere else, so it goes first.
 */
export async function discardCandidate(worktreePath: string, cleanupGuard: ExecutorCleanupGuard): Promise<void> {
  cleanupGuard.assertSafe();
  const { source, deps, run } = directories(worktreePath);
  for (const path of [source, run]) await releaseWorkspace(path);
  for (const path of [source, deps, run]) await removeTree(path);
}

/** What each file in `.run` looked like right after the host wrote it or accepted it from the install. */
type Written = Map<string, string>;

/**
 * Differs after any change to a file. A program can set a file's size and
 * modification time back, but not its change time (ctime), and a file moved here
 * from elsewhere has another inode.
 */
function stampOf(path: string): string {
  const { ino, ctimeNs, size, mode } = lstatSync(path, { bigint: true });
  return `${ino}:${ctimeNs}:${size}:${mode}`;
}

/**
 * Make `target` hold exactly what the `sources` hold together; the first wins
 * where two have the same name. Everything in `target` is untrusted: an entry
 * is kept only if nothing touched it, and deleted before it is replaced, so no
 * link left there is ever followed. Where the disk ignores case, two names from
 * different sources can mean the same file; that fails, see copyEntry.
 */
async function restore(sources: readonly string[], target: string, written: Written): Promise<void> {
  await chmod(target, 0o755);
  const wanted = new Map<string, { entry: Dirent; from: string[] }>();
  for (const source of sources) {
    for (const entry of await readdir(source, { withFileTypes: true })) {
      const known = wanted.get(entry.name);
      if (!known) wanted.set(entry.name, { entry, from: [join(source, entry.name)] });
      else if (known.entry.isDirectory() && entry.isDirectory()) known.from.push(join(source, entry.name));
    }
  }
  const kept = new Set<string>();
  for (const entry of await readdir(target, { withFileTypes: true })) {
    const path = join(target, entry.name), match = wanted.get(entry.name);
    if (match && (match.entry.isDirectory() ? entry.isDirectory() : written.get(path) === stampOf(path))) kept.add(entry.name);
    else await removeTree(path);
  }
  for (const [name, { entry, from }] of wanted) {
    const path = join(target, name);
    if (entry.isDirectory()) {
      if (!kept.has(name)) await create(mkdir(path));
      await restore(from, path, written);
    } else if (!kept.has(name)) {
      await copyEntry(entry, from[0]!, path);
      written.set(path, stampOf(path));
    }
  }
}

/** Copy the node_modules directories in `from` to the same places in `to`. No project code has run in `from`. */
async function copyDependencies(from: string, to: string, written: Written, inside = false): Promise<void> {
  const entries = await readdir(from, { withFileTypes: true });
  // Tens of thousands of small files, so not one at a time.
  if (inside) await Promise.all(entries.filter(entry => !entry.isDirectory()).map(async entry => {
    const path = join(from, entry.name);
    await copyEntry(entry, path, join(to, entry.name));
    written.set(path, stampOf(path));
  }));
  for (const entry of entries.filter(entry => entry.isDirectory())) {
    const found = inside || entry.name === "node_modules", copy = join(to, entry.name);
    if (found) await mkdir(copy, { recursive: true });
    await copyDependencies(join(from, entry.name), copy, written, found);
  }
}

/** Only ever creates `to`. Writing to something that exists could follow a link to anywhere on the host. */
async function copyEntry(entry: Dirent, from: string, to: string): Promise<void> {
  if (entry.isSymbolicLink()) await create(symlink(await readlink(from), to));
  else if (entry.isFile()) await create(copyFile(from, to, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL));
  else throw new Error("candidate_unsafe_entry");
}

async function create(creation: Promise<void>): Promise<void> {
  try { await creation; } catch (cause) {
    throw (cause as NodeJS.ErrnoException).code === "EEXIST" ? new Error("candidate_unsafe_entry", { cause }) : cause;
  }
}

/**
 * Prints changed and new files in the agent's workspace that are not in its last
 * commit, one per line. A new index and only the commit's own .gitignore files, because
 * `git update-index --skip-worktree` or .git/info/exclude would hide some.
 */
const UNCOMMITTED_COMMAND = [
  "export GIT_INDEX_FILE=\"$(git rev-parse --absolute-git-dir)/gary-index\"",
  "rm -f \"$GIT_INDEX_FILE\"",
  "git read-tree HEAD",
  "git -c core.quotePath=false status --porcelain --untracked-files=no --ignore-submodules=dirty",
  "git -c core.quotePath=false ls-files --others --exclude-per-directory=.gitignore",
  "rm -f \"$GIT_INDEX_FILE\"",
].join(" && ");

/**
 * Files with work the agent left out of its commit. Runs in the agent's own
 * container, so a hostile one can lie. That only means nobody is told: the
 * check and the reviewer never see these files either way.
 */
export async function listUncommitted(executor: Executor): Promise<string[]> {
  const result = await executor.run(UNCOMMITTED_COMMAND);
  if (result.exitCode !== 0 || result.timedOut) return [`(could not list them: ${(result.stderr || result.stdout).trim().slice(0, 500)})`];
  return result.stdout.split("\n").filter(Boolean);
}

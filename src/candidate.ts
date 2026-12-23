/**
 * The files the check and the reviewer see: exactly one commit, checked out
 * from the host clone. The implementing agent's workspace is never used for
 * this, because its working files and its .git can differ from the commit that
 * gets published, by accident or on purpose.
 *
 * Two directories sit next to the agent's workspace. `.source` holds the commit
 * and nothing ever runs in it; the reviewer's read, search and list tools use
 * it. `.run` is where commands run. It is made equal to `.source` before every
 * command, so what one command changes cannot mislead the next. Installed
 * dependencies are the one thing that stays, since they are not in the commit.
 */
import { existsSync } from "node:fs";
import { chmod, constants, copyFile, mkdir, readdir, readlink, symlink } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import type { ExecutorCleanupGuard } from "./executors/cleanup-guard.ts";
import { createWorkspaceExecutor, releaseWorkspace, type WorkspaceExecutorProfile } from "./executors/factory.ts";
import { bindExecutorDeadline, type Executor } from "./executors/index.ts";
import { checkOutCommit, removeTree } from "./git.ts";
import type { DeadlineOptions } from "./deadline.ts";

/** The documented offline install (docker/executor/README.md). TMPDIR may be inside node_modules, which a new checkout does not have. */
export const INSTALL_COMMAND = 'mkdir -p "${TMPDIR:-/tmp}" && bun install --offline --ignore-scripts --frozen-lockfile';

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
  /** Run this once before anything that needs dependencies. Null if the commit has no lockfile. */
  readonly installCommand: string | null;
}

const directories = (worktreePath: string) => ({ source: `${worktreePath}.source`, run: `${worktreePath}.run` });

/** Replaces the previous candidate of the same workspace. */
export async function openCandidate(options: CandidateOptions, commit: string): Promise<Candidate> {
  const { cleanupGuard, profile } = options;
  const { source, run } = directories(options.worktreePath);
  for (const path of [source, run]) await releaseWorkspace(path, options);
  await checkOutCommit({ ...options, worktreePath: source, commit });
  await removeTree(run);
  await mkdir(run);
  // A fixed profile has no read-only form. Reading runs only `cat` and `rg`, never the project's code.
  const reader = bindExecutorDeadline(createWorkspaceExecutor(source, { cleanupGuard, ...(profile ? { profile } : { readOnly: true }) }), options);
  const runner = bindExecutorDeadline(createWorkspaceExecutor(run, { cleanupGuard, ...(profile ? { profile } : {}) }), options);
  return {
    commit,
    installCommand: ["bun.lock", "bun.lockb"].some(name => existsSync(join(source, name))) ? INSTALL_COMMAND : null,
    executor: {
      workspaceRoot: run,
      readFile: (path, opts) => reader.readFile(relative(run, resolve(run, path)), opts),
      listFiles: reader.listFiles,
      grep: reader.grep,
      writeFile: async () => { throw new Error("candidate_is_read_only"); },
      run: async (command, opts) => {
        // The host must not write where a container may still be running.
        cleanupGuard.assertSafe();
        await removeTree(join(run, ".git"));
        await restore(source, run);
        return await runner.run(command, opts);
      },
    },
  };
}

/** Delete the candidate's directories. If a container may still be using them, the next run does it. */
export async function discardCandidate(worktreePath: string, cleanupGuard: ExecutorCleanupGuard): Promise<void> {
  cleanupGuard.assertSafe();
  for (const path of Object.values(directories(worktreePath))) await removeTree(path);
}

/**
 * Make `target` hold what `source` holds, plus any node_modules directory the
 * commit does not have. Everything else in `target` is untrusted: an entry is
 * deleted before it is replaced, so no link left there is ever followed.
 */
async function restore(source: string, target: string): Promise<void> {
  await chmod(target, 0o755);
  const wanted = new Map((await readdir(source, { withFileTypes: true })).map(entry => [entry.name, entry]));
  for (const entry of await readdir(target, { withFileTypes: true })) {
    const match = wanted.get(entry.name);
    if (entry.isDirectory() && (match ? match.isDirectory() : entry.name === "node_modules")) continue;
    await removeTree(join(target, entry.name));
  }
  for (const [name, entry] of wanted) {
    const from = join(source, name), to = join(target, name);
    if (entry.isDirectory()) { await mkdir(to, { recursive: true }); await restore(from, to); }
    else if (entry.isSymbolicLink()) await symlink(await readlink(from), to);
    else await copyFile(from, to, constants.COPYFILE_FICLONE);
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

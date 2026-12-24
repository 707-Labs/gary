import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { copyCommit, handOver, hostGitEnv, takeBack } from "./host-git.ts";
import { redactGitHubTokens } from "./redact.ts";
import { createDeadline, throwIfExpired, type DeadlineOptions } from "./deadline.ts";

export interface GitResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/**
 * Per-bare-repo serializer. Concurrent `git fetch` or `git worktree add`
 * calls against the same bare repo race on internal locks (refs, HEAD,
 * worktree metadata) — git emits "another git process is running" or
 * silently corrupts state. The loop now dispatches multiple handlers
 * concurrently, each of which prepares a worktree off the same bare clone,
 * so we serialize bare-repo writes per path.
 *
 * Worktree-local operations (commits, push from the worktree) don't touch
 * the bare repo's lock-protected files and don't go through here.
 */
const bareRepoLocks = new Map<string, Promise<unknown>>();

export async function withBareLock<T>(
  bareDir: string,
  fn: () => Promise<T>,
  opts: DeadlineOptions = {},
): Promise<T> {
  const deadline = createDeadline(opts);
  try {
    deadline.throwIfExpired();
    const prev = bareRepoLocks.get(bareDir);
    // Keep an expired queue entry behind its predecessor. Removing it early
    // would let a later caller overlap a still-running bare-repo mutation.
    const ready = prev ? prev.catch(() => undefined) : Promise.resolve();
    let started = false;
    const next = ready.then(() => {
      deadline.throwIfExpired();
      started = true;
      return fn();
    });
    bareRepoLocks.set(bareDir, next);
    return await new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        // Running work owns its cleanup; retain the lock until it settles.
        if (!started) reject(deadline.signal.reason);
      };
      deadline.signal.addEventListener("abort", onAbort, { once: true });
      next.then(
        (value) => {
          deadline.signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error) => {
          deadline.signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
      if (deadline.signal.aborted) onAbort();
    });
  } finally {
    deadline.dispose();
  }
}

export interface GitRunOptions extends DeadlineOptions {
  cwd?: string;
  env?: Record<string, string>;
}

/**
 * Run git with explicit argv (no shell). Token URLs may appear in argv but
 * not in shell-interpolated strings, so we don't risk shell injection from
 * voice-generated input.
 *
 * Every command ignores hooks and the operator's Git config, and none runs in
 * a workspace a container has had; see host-git.ts.
 */
export async function gitRun(
  args: readonly string[],
  opts: GitRunOptions = {},
): Promise<GitResult> {
  const deadline = createDeadline(opts);
  try {
    deadline.throwIfExpired();
    const env = { ...process.env, ...opts.env, ...hostGitEnv(opts.cwd) };
    return await new Promise<GitResult>((resolve, reject) => {
      const child = spawn("git", [...args], {
        cwd: opts.cwd,
        env,
        // No command here takes input. With an empty message, commit-tree would wait for it.
        stdio: ["ignore", "pipe", "pipe"],
        // Git may start ssh, credential helpers, or hooks. A separate process
        // group lets cancellation terminate those children along with git.
        detached: process.platform !== "win32",
      });
      const stdout: Buffer[] = [];
      let stderr = "";
      let aborted = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const kill = (signal: NodeJS.Signals) => {
        try {
          if (process.platform !== "win32" && child.pid) process.kill(-child.pid, signal);
          else child.kill(signal);
        } catch {
          // The process may already have exited between abort and close.
        }
      };
      const onAbort = () => {
        if (aborted) return;
        aborted = true;
        kill("SIGTERM");
        killTimer = setTimeout(() => kill("SIGKILL"), 250);
      };
      deadline.signal.addEventListener("abort", onAbort, { once: true });
      if (deadline.signal.aborted) onAbort();
      child.stdout.on("data", (d) => {
        stdout.push(d);
      });
      child.stderr.on("data", (d) => {
        stderr += d.toString();
      });
      child.on("close", (code) => {
        deadline.signal.removeEventListener("abort", onAbort);
        if (killTimer !== undefined) clearTimeout(killTimer);
        if (aborted) {
          // A helper may have closed its inherited pipes before git exited.
          // Reap the rest of the process group before releasing the caller.
          kill("SIGKILL");
          reject(deadline.signal.reason);
        } else {
          // Decoded once: a character can be split across chunks.
          resolve({ stdout: Buffer.concat(stdout).toString(), stderr, exitCode: code ?? -1 });
        }
      });
      child.on("error", (err) => {
        // Spawn failures also emit close. Settle there so cancellation never
        // releases the bare-repo lock while a process is still shutting down.
        stderr += err.message;
      });
    });
  } finally {
    deadline.dispose();
  }
}

export async function gitMust(
  args: readonly string[],
  opts: GitRunOptions = {},
): Promise<GitResult> {
  const r = await gitRun(args, opts);
  if (r.exitCode !== 0) {
    // Redact token URLs from both argv (we pass them on the command line)
    // and git's own stderr (it sometimes echoes the URL on push errors).
    const cmd = redactGitHubTokens(args.join(" "));
    const out = redactGitHubTokens(r.stderr || r.stdout);
    throw new Error(`git ${cmd} failed (exit ${r.exitCode}): ${out}`);
  }
  return r;
}

/** Host-owned branch and immutable commit for an explicitly selected coding base. */
export interface PinnedGitBase {
  readonly branch: string;
  readonly commit: string;
}

/** Conservative literal branch names only: no revision syntax, refspecs or options. */
export function isSafeGitBranch(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 200
    && value !== "HEAD" && !value.startsWith("refs/") && !value.includes("..")
    && value.split("/").every(part => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part)
      && !part.endsWith(".") && !part.endsWith(".lock"));
}

export function validatePinnedGitBase(base: PinnedGitBase): void {
  if (!base || !isSafeGitBranch(base.branch) || typeof base.commit !== "string" || !/^[a-f0-9]{40}$/.test(base.commit)) {
    throw new Error("invalid_pinned_git_base");
  }
}

async function verifyLocalBase(base: PinnedGitBase, cwd: string, opts: DeadlineOptions): Promise<void> {
  const result = await gitMust(["rev-parse", "--verify", `refs/heads/${base.branch}^{commit}`], { ...opts, cwd });
  if (result.stdout.trim() !== base.commit) throw new Error("pinned_git_base_changed");
}

/** Point-in-time remote check before each publication boundary. Never follows a moved base. */
export async function assertRemoteBase(args: {
  base: PinnedGitBase;
  freshTokenUrl: string;
  bareDir: string;
} & DeadlineOptions): Promise<void> {
  validatePinnedGitBase(args.base);
  const ref = `refs/heads/${args.base.branch}`;
  const result = await gitMust(["ls-remote", "--exit-code", "--heads", args.freshTokenUrl, ref], {
    ...args, cwd: args.bareDir,
  });
  if (result.stdout.trim() !== `${args.base.commit}\t${ref}`) throw new Error("pinned_remote_base_changed");
}

export interface EnsureBareCloneArgs extends DeadlineOptions {
  owner: string;
  repo: string;
  reposDir: string;
  /** Explicit trial base; omitted refreshes every branch. */
  base?: PinnedGitBase;
  /**
   * Clone URL with a fresh installation token embedded. Only ever passed as an
   * argument, never written to the repository's config.
   */
  freshTokenUrl: string;
}

/**
 * Path to the host's own bare clone for `<owner>/<repo>` under `reposDir`.
 * Creates it on first call; otherwise fetches the latest refs using the fresh
 * token URL. No container may ever mount it (see host-git.ts). It lives in its
 * own directory because clones directly under `reposDir` used to be mounted.
 */
export async function ensureBareClone(args: EnsureBareCloneArgs): Promise<string> {
  throwIfExpired(args);
  if (args.base) validatePinnedGitBase(args.base);
  const hostDir = `${args.reposDir}/host-only`;
  await mkdir(hostDir, { recursive: true });
  const bareDir = `${hostDir}/${args.repo}.git`;
  const cleanUrl = `https://github.com/${args.owner}/${args.repo}.git`;

  return await withBareLock(bareDir, async () => {
    // Not `git clone`: it writes the token URL to the config, where a crash
    // before the cleanup would leave it. Both steps are safe to repeat.
    await gitMust(["-c", "init.defaultBranch=main", "init", "--quiet", "--bare", "--template=", bareDir], args);
    await gitMust(["config", "remote.origin.url", cleanUrl], { ...args, cwd: bareDir });
    const isNew = (await gitMust(["for-each-ref", "--count=1", "refs/heads"], { ...args, cwd: bareDir })).stdout === "";
    if (isNew || !args.base) {
      // Every branch: a CI or review follow-up starts from the PR branch on GitHub.
      await gitMust(["fetch", "--no-write-fetch-head", "--no-tags", "--prune", args.freshTokenUrl, "+refs/heads/*:refs/heads/*"], { ...args, cwd: bareDir });
    }
    if (args.base) {
      // Fetch even after a new clone. Missing/deleted selected refs must not use a stale local copy.
      const ref = `refs/heads/${args.base.branch}`;
      await gitMust(["fetch", "--no-write-fetch-head", args.freshTokenUrl, `+${ref}:${ref}`], { ...args, cwd: bareDir });
      await verifyLocalBase(args.base, bareDir, args);
    }
    return bareDir;
  }, args);
}

interface WorkspaceArgs extends DeadlineOptions {
  bareDir: string;
  worktreePath: string;
  branch: string;
  baseBranch: string;
  authorName: string;
  authorEmail: string;
}

export interface CreateWorktreeArgs extends WorkspaceArgs {
  expectedBaseCommit?: string;
}

/**
 * Create the ticket workspace: a standalone clone of `baseBranch` on a new
 * branch, scrubbing whatever is at that path. It shares nothing with the host
 * clone, so what the executor container does to it stays in this ticket.
 */
export async function createWorktree(args: CreateWorktreeArgs): Promise<void> {
  const base = args.expectedBaseCommit === undefined ? undefined : { branch: args.baseBranch, commit: args.expectedBaseCommit };
  if (base) {
    validatePinnedGitBase(base);
    if (base.branch === args.branch) throw new Error("pinned_git_base_is_work_branch");
  }
  await withBareLock(args.bareDir, async () => {
    if (base) await verifyLocalBase(base, args.bareDir, args);
    // Used when the host rebases.
    await gitMust(["config", "user.name", args.authorName], { ...args, cwd: args.bareDir });
    await gitMust(["config", "user.email", args.authorEmail], { ...args, cwd: args.bareDir });
  }, args);
  await cloneInto(args, [], base?.commit ?? `refs/heads/${args.baseBranch}`);
  handOver(args.worktreePath);
}

/** Git's name for a directory with nothing in it, here "no .gitattributes at all". Every repository has it. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/**
 * Check out `commit`, which the host captured or built, in a new standalone
 * clone. The files hold the commit's bytes, as the reviewed diff does: its
 * attributes convert nothing. Throws if this disk cannot hold it exactly, for
 * example two names that differ only in case. Also throws if the commit gives a
 * file an encoding, because everyone else's checkout would then turn the text
 * reviewed here into something else.
 */
export async function checkOutCommit(args: WorkspaceArgs & { commit: string }): Promise<void> {
  const ref = `refs/gary/candidate/${args.branch}`;
  await withBareLock(args.bareDir, () => gitMust(["update-ref", ref, args.commit], { ...args, cwd: args.bareDir }), args);
  const asCommitted = `--attr-source=${EMPTY_TREE}`;
  await cloneInto(args, [`+${ref}:refs/heads/${args.branch}`], args.commit, [asCommitted]);
  const inWorkspace = { ...args, cwd: args.worktreePath };
  const status = await gitMust([asCommitted, "status", "--porcelain", "--untracked-files=all"], inWorkspace);
  if (status.stdout !== "") throw new Error(`commit_not_reproduced_on_disk: ${status.stdout.trim().slice(0, 500)}`);
  const encoded = await gitMust(["ls-files", "--", ":(exclude,attr:!working-tree-encoding)"], inWorkspace);
  if (encoded.stdout !== "") throw new Error(`commit_not_reproduced_on_disk: working-tree-encoding on ${encoded.stdout.trim().slice(0, 500)}`);
  handOver(args.worktreePath);
}

/** Replace whatever is at `worktreePath` with a new clone of the host's, on `branch` at `start`. */
async function cloneInto(args: WorkspaceArgs, refspecs: readonly string[], start: string, checkoutOptions: readonly string[] = []): Promise<void> {
  const inHost = { ...args, cwd: args.bareDir };
  const originUrl = (await gitMust(["config", "--get", "remote.origin.url"], inHost)).stdout.trim();
  // The agent and the reviewer compare against main even when the work is based elsewhere.
  const hasMain = (await gitRun(["show-ref", "--verify", "--quiet", "refs/heads/main"], inHost)).exitCode === 0;
  const branches = new Set([args.baseBranch, ...(hasMain ? ["main"] : [])]);
  throwIfExpired(args);
  await removeTree(args.worktreePath);
  await mkdir(dirname(args.worktreePath), { recursive: true });
  await gitMust(["init", "--quiet", "--template=", args.worktreePath], args);
  takeBack(args.worktreePath);
  const inWorkspace = { ...args, cwd: args.worktreePath };
  // The container commits with this identity; it receives no host environment.
  for (const [key, value] of [["remote.origin.url", originUrl], ["user.name", args.authorName], ["user.email", args.authorEmail], ["commit.gpgsign", "false"]] as const) {
    await gitMust(["config", key, value], inWorkspace);
  }
  await gitMust(["fetch", ...LOCAL_FETCH, args.bareDir, ...refspecs, ...[...branches].map(name => `+refs/heads/${name}:refs/heads/${name}`)], inWorkspace);
  await gitMust([...checkoutOptions, "checkout", "--quiet", "-B", args.branch, start], inWorkspace);
}

/** Every path in `commit`, whatever its ignore files say. */
export async function listCommit(bareDir: string, commit: string, opts: DeadlineOptions = {}): Promise<string[]> {
  const listing = await gitMust(["ls-tree", "-r", "-z", "--name-only", commit], { ...opts, cwd: bareDir });
  return listing.stdout.split("\0").filter(Boolean);
}

/** Delete a workspace, including directories its container made unreadable. */
export async function removeTree(path: string): Promise<void> {
  const remove = () => rm(path, { recursive: true, force: true });
  const unlock = async (directory: string): Promise<void> => {
    await chmod(directory, 0o700);
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) await unlock(`${directory}/${entry.name}`);
    }
  };
  try { await remove(); } catch (err) {
    if (!["EACCES", "EPERM"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
    await unlock(path);
    await remove();
  }
}

/**
 * Between repositories on this machine that only the host has written to.
 * `--update-head-ok` because the target may be checked out. Background
 * maintenance would outlive the command and run in a workspace a container has.
 */
const LOCAL_FETCH = ["--quiet", "--no-tags", "--no-write-fetch-head", "--update-head-ok", "--no-recurse-submodules", "--no-auto-maintenance"] as const;

/**
 * Copy the commit the workspace has checked out into the host clone and return
 * its id. This is the only way commits leave a workspace: Git recomputes every
 * object id and rejects a history with missing objects. Whatever the workspace
 * says or does afterwards, the returned id keeps meaning the same change, so
 * check, review and push that id.
 */
export async function captureCommit(args: {
  bareDir: string;
  worktreePath: string;
  branch: string;
} & DeadlineOptions): Promise<string> {
  const ref = `refs/gary/captured/${args.branch}`;
  const copy = await mkdtemp(join(tmpdir(), "gary-capture-"));
  try {
    await gitMust(["init", "--quiet", "--bare", "--template=", copy], args);
    const commit = await copyCommit(args.worktreePath, copy, args);
    await gitMust(["update-ref", "refs/heads/captured", commit], { ...args, cwd: copy });
    return await withBareLock(args.bareDir, async () => {
      const inHost = { ...args, cwd: args.bareDir };
      await gitMust(["fetch", ...LOCAL_FETCH, copy, `+refs/heads/captured:${ref}`], inHost);
      const captured = (await gitMust(["rev-parse", "--verify", `${ref}^{commit}`], inHost)).stdout.trim();
      if (captured !== commit) throw new Error("workspace_commit_not_captured");
      return captured;
    }, args);
  } finally {
    await rm(copy, { recursive: true, force: true });
  }
}

/**
 * The reviewed change as one commit on the commit its diff starts from. Publish
 * this instead of `commit`, because a history can hold more than its diff shows:
 * a merge that hides a side branch, or a revert of something `base` already has.
 * Such content comes back when anyone rebases or merges the branch.
 *
 * The host writes this commit even when the agent made only one: it is in
 * Gary's name and keeps nothing of the agent's messages but their titles.
 */
export async function squashReviewed(args: {
  bareDir: string;
  /** What the reviewed diff was taken against. */
  base: string;
  commit: string;
} & DeadlineOptions): Promise<string> {
  const { base, commit } = args;
  const inHost = { ...args, cwd: args.bareDir };
  const start = (await gitMust(["merge-base", baseRevision(base), commit], inHost)).stdout.trim();
  const titles = (await gitMust(["log", "--reverse", "--format=%s", `${start}..${commit}`], inHost)).stdout.trim();
  const [title, ...rest] = titles.replace(SKIP_CI, "($1)").split("\n");
  return await commitTree(inHost, `${commit}^{tree}`, start, [title, rest.map(subject => `* ${subject}`).join("\n")].filter(Boolean).join("\n\n"));
}

/** What makes GitHub Actions and other CI skip a commit, such as "[skip ci]". It needs the brackets to work. */
const SKIP_CI = /\[([^\][\n]*\bskip\b[^\][\n]*|no ci)\]/gi;

async function commitTree(inHost: GitRunOptions, tree: string, parent: string, message: string): Promise<string> {
  return (await gitMust(["commit-tree", tree, "-p", parent, "-m", message], inHost)).stdout.trim();
}

export interface RebaseOntoBaseArgs extends DeadlineOptions {
  bareDir: string;
  branch: string;
  /** Commit to rebase, without its ancestors. See squashReviewed. */
  commit: string;
  freshTokenUrl: string;
  baseBranch: string;
  expectedBaseCommit?: string;
}

export type RebaseOutcome =
  | { kind: "clean"; preRebaseSha: string; postRebaseSha: string }
  | { kind: "no_op"; sha: string }
  | { kind: "conflict"; preRebaseSha: string };

/**
 * Refresh `baseBranch` from origin, then rebase `commit` onto it. Works on
 * commits in the host clone alone; no files are checked out.
 */
export async function rebaseOntoFreshBase(
  args: RebaseOntoBaseArgs,
): Promise<RebaseOutcome> {
  const base = args.expectedBaseCommit === undefined ? undefined : { branch: args.baseBranch, commit: args.expectedBaseCommit };
  if (base) validatePinnedGitBase(base);
  const inHost = { ...args, cwd: args.bareDir };
  const baseRef = `refs/heads/${args.baseBranch}`;
  return await withBareLock(args.bareDir, async (): Promise<RebaseOutcome> => {
    await gitMust(["fetch", "--no-write-fetch-head", args.freshTokenUrl, `+${baseRef}:${baseRef}`], inHost);
    // Fail before publishing if the selected branch moved.
    if (base) await verifyLocalBase(base, args.bareDir, args);
    if ((await gitRun(["merge-base", "--is-ancestor", baseRef, args.commit], inHost)).exitCode === 0) {
      return { kind: "no_op", sha: args.commit };
    }
    // Exit 1 is a conflict; anything else above 0 is a broken command.
    const merged = await gitRun([`--attr-source=${baseRef}`, "merge-tree", "--write-tree", `--merge-base=${args.commit}~1`, baseRef, args.commit], inHost);
    if (merged.exitCode === 1) return { kind: "conflict", preRebaseSha: args.commit };
    if (merged.exitCode !== 0) throw new Error(`git merge-tree failed (exit ${merged.exitCode}): ${merged.stderr.trim()}`);
    const message = (await gitMust(["log", "--max-count=1", "--format=%B", args.commit], inHost)).stdout.trim();
    const rebased = await commitTree(inHost, merged.stdout.trim(), baseRef, message);
    return { kind: "clean", preRebaseSha: args.commit, postRebaseSha: rebased };
  }, args);
}

/** The commit `branch` points at on GitHub, or null if it does not exist there. Throws if GitHub does not answer. */
export async function getRemoteBranch(args: {
  bareDir: string;
  freshTokenUrl: string;
  branch: string;
} & DeadlineOptions): Promise<string | null> {
  const ref = `refs/heads/${args.branch}`;
  const result = await gitMust(["ls-remote", args.freshTokenUrl, ref], { ...args, cwd: args.bareDir });
  return result.stdout.split("\n").map(line => line.split("\t")).find(([, name]) => name === ref)?.[0] ?? null;
}

/** Someone else created, moved or deleted the branch while Gary was working on it. */
export class BranchMovedError extends Error {
  constructor(readonly branch: string, readonly expected: string | null, readonly actual: string | null) {
    super(`branch_moved: ${branch} was ${expected ?? "absent"} when this run started and is now ${actual ?? "absent"}`);
    this.name = "BranchMovedError";
  }
}

/**
 * Publish exactly `sourceCommit`, a commit the host captured or built, as
 * `branch`. `expectedRemote` is what the branch was when the run started (null:
 * it did not exist). GitHub refuses the push if that has changed since, so work
 * someone else pushed meanwhile is never overwritten.
 */
export async function pushBranch(args: {
  bareDir: string;
  freshTokenUrl: string;
  branch: string;
  sourceCommit: string;
  expectedRemote: string | null;
} & DeadlineOptions): Promise<void> {
  const { bareDir, branch, freshTokenUrl, sourceCommit, expectedRemote } = args;
  if (typeof sourceCommit !== "string" || !/^[a-fA-F0-9]{40}$/.test(sourceCommit)) {
    throw new Error("invalid_push_source_commit");
  }
  if (expectedRemote !== null && !/^[a-f0-9]{40}$/.test(expectedRemote)) throw new Error("invalid_push_expected_commit");
  try {
    // An empty value tells Git the branch must not exist.
    await gitMust(["push", freshTokenUrl, `${sourceCommit}:refs/heads/${branch}`, `--force-with-lease=${branch}:${expectedRemote ?? ""}`],
      { ...args, cwd: bareDir });
  } catch (err) {
    throwIfExpired(args);
    const actual = await getRemoteBranch(args).catch(() => { throw err; });
    // The push arrived and only its answer was lost.
    if (actual === sourceCommit) return;
    if (actual !== expectedRemote) throw new BranchMovedError(branch, expectedRemote, actual);
    throw err;
  }
}

/** The commit to publish leaves out commits that were on the branch when the run started. */
export class HistoryRewrittenError extends Error {
  constructor(readonly branch: string, start: string, commit: string) {
    super(`branch_history_rewritten: ${commit} does not build on ${start}, where ${branch} was when this run started`);
    this.name = "HistoryRewrittenError";
  }
}

/**
 * Push a follow-up to an open PR. `startCommit` is where the branch was when the
 * run started, and `sourceCommit` must build on it. The lease in `pushBranch`
 * cannot see an amend, rebase or reset, because the remote has not moved.
 */
export async function pushFollowUp(args: {
  bareDir: string;
  freshTokenUrl: string;
  branch: string;
  startCommit: string;
  sourceCommit: string;
} & DeadlineOptions): Promise<void> {
  const { startCommit, ...push } = args;
  const command = ["merge-base", "--is-ancestor", startCommit, args.sourceCommit];
  const { exitCode, stderr } = await gitRun(command, { ...args, cwd: args.bareDir });
  if (exitCode === 1) throw new HistoryRewrittenError(args.branch, startCommit, args.sourceCommit);
  if (exitCode !== 0) throw new Error(`git merge-base failed (exit ${exitCode}): ${stderr.trim()}`);
  await pushBranch({ ...push, expectedRemote: startCommit });
}

/** A branch name as a full ref, so a tag of the same name cannot stand in for it. */
function baseRevision(base: string): string {
  return /^[a-f0-9]{40}$/.test(base) ? base : `refs/heads/${base}`;
}

// The three below read the host clone. `commit` comes from captureCommit, a squash or a rebase.

export async function hasCommitsAhead(
  bareDir: string,
  base: string,
  commit: string,
  opts: DeadlineOptions = {},
): Promise<boolean> {
  const r = await gitRun(
    ["rev-list", "--count", `${baseRevision(base)}..${commit}`],
    { ...opts, cwd: bareDir },
  );
  if (r.exitCode !== 0) return false;
  return Number(r.stdout.trim()) > 0;
}

export async function getDiff(
  bareDir: string,
  base: string,
  commit: string,
  opts: DeadlineOptions = {},
): Promise<string> {
  // The base's attributes apply, so files the project marks as generated stay
  // out; the change's own attributes do not.
  const git = [`--attr-source=${baseRevision(base)}`, "--literal-pathspecs"];
  const range = `${baseRevision(base)}...${commit}`;
  const inHost = { ...opts, cwd: bareDir };
  const diff = (await gitMust([...git, "diff", range], inHost)).stdout;
  // One NUL byte makes Git print "Binary files differ" for a source file that
  // still runs, so show those as text.
  const binary = (await gitMust([...git, "diff", "--numstat", "-z", "--no-renames", range], inHost)).stdout
    .split("\0").filter(line => line.startsWith("-\t-\t")).map(line => line.slice(4)).filter(path => !MEDIA_FILE.test(path));
  if (binary.length === 0) return diff;
  // A path that is not valid UTF-8 cannot be passed back to Git to show the file.
  if (binary.some(path => path.includes("\uFFFD"))) throw new Error("undecodable_path_in_diff");
  // Fields are path, attribute, value. "unset" means the base says not to show it.
  const attributes = (await gitMust([...git, "check-attr", "-z", "diff", "--", ...binary], inHost)).stdout.split("\0");
  const hidden = binary.filter((_, i) => attributes[i * 3 + 2] !== "unset");
  if (hidden.length === 0) return diff;
  const text = (await gitMust([...git, "diff", "--text", "--no-renames", range, "--", ...hidden], inHost)).stdout;
  return `${diff}\n${text.replaceAll("\0", "\\0")}`;
}

/** Formats a diff cannot usefully show. Anything else Git calls binary is shown as text. */
const MEDIA_FILE = /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|tiff?|woff2?|ttf|otf|eot|mp[34]|m4a|mov|webm|ogg|wav|pdf)$/i;

/** Every commit from `base` to `commit` as it would be published: author, committer, dates and the whole message, indented. */
export async function getCommitLog(
  bareDir: string,
  base: string,
  commit: string,
  opts: DeadlineOptions = {},
): Promise<string> {
  const r = await gitMust(
    ["log", "--format=fuller", "--no-decorate", "--no-mailmap", `${baseRevision(base)}..${commit}`],
    { ...opts, cwd: bareDir },
  );
  return r.stdout;
}

/** Convert a free-form string to a kebab-case slug, max 40 chars. */
export function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
}

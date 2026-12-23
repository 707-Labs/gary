import { spawn } from "node:child_process";
import { chmod, mkdir, readdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { hostGitEnv, registerWorkspace, secureWorkspace } from "./host-git.ts";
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
 * Every command ignores hooks and the operator's Git config. In a ticket
 * workspace it also ignores the config found there; see host-git.ts.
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

export interface CreateWorktreeArgs extends DeadlineOptions {
  bareDir: string;
  worktreePath: string;
  branch: string;
  baseBranch: string;
  expectedBaseCommit?: string;
  authorName: string;
  authorEmail: string;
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
  const originUrl = (await gitMust(["config", "--get", "remote.origin.url"], { ...args, cwd: args.bareDir })).stdout.trim();
  // The agent compares against main even when the workspace starts elsewhere.
  const hasMain = (await gitRun(["show-ref", "--verify", "--quiet", "refs/heads/main"], { ...args, cwd: args.bareDir })).exitCode === 0;
  const branches = [...new Set([args.baseBranch, ...(hasMain ? ["main"] : [])])];
  throwIfExpired(args);
  await removeTree(args.worktreePath);
  await mkdir(dirname(args.worktreePath), { recursive: true });
  await gitMust(["init", "--quiet", "--template=", args.worktreePath], args);
  registerWorkspace(args.worktreePath, { originUrl, authorName: args.authorName, authorEmail: args.authorEmail });
  const inWorkspace = { ...args, cwd: args.worktreePath };
  await gitMust(["fetch", ...LOCAL_FETCH, args.bareDir, ...branches.map(name => `+refs/heads/${name}:refs/heads/${name}`)], inWorkspace);
  await gitMust(["checkout", "--quiet", "-B", args.branch, base?.commit ?? `refs/heads/${args.baseBranch}`], inWorkspace);
}

/** Delete a workspace, including directories its container made unreadable. */
async function removeTree(path: string): Promise<void> {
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
 * Between the two repositories on this machine. `--update-head-ok` because the
 * target may be checked out. By default a fetch also runs in nested
 * repositories, whose config the container controls and nothing here replaces.
 * Without `--strict` the serving side guesses at the path it is given: a file
 * at .git/.git, or a link at .git.git, would make it serve another repository.
 */
const LOCAL_FETCH = ["--quiet", "--no-tags", "--no-write-fetch-head", "--update-head-ok", "--no-recurse-submodules",
  "--upload-pack=git upload-pack --strict"] as const;

/**
 * Copy the workspace's HEAD into the host clone and return its commit id. This
 * is the only way commits leave a workspace: Git recomputes every object id and
 * rejects a history with missing objects. Whatever the workspace says or does
 * afterwards, the returned id keeps meaning the same change, so use it for
 * review and push alike.
 */
export async function captureCommit(args: {
  bareDir: string;
  worktreePath: string;
  branch: string;
} & DeadlineOptions): Promise<string> {
  const ref = `refs/gary/captured/${args.branch}`;
  return await withBareLock(args.bareDir, async () => {
    const source = secureWorkspace(args.worktreePath);
    // A fetch can skip the update and still succeed, so an old capture must not be there to find.
    await gitMust(["update-ref", "-d", ref], { ...args, cwd: args.bareDir });
    await gitMust(["fetch", ...LOCAL_FETCH, source, `+HEAD:${ref}`], { ...args, cwd: args.bareDir });
    return (await gitMust(["rev-parse", "--verify", `${ref}^{commit}`], { ...args, cwd: args.bareDir })).stdout.trim();
  }, args);
}

/**
 * The reviewed change as one commit on the commit its diff starts from. Publish
 * this instead of `commit`, because a history can hold more than its diff shows:
 * a merge that hides a side branch, or a revert of something `base` already has.
 * Such content comes back when anyone rebases or merges the branch.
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
  const parents = (await gitMust(["rev-list", "--parents", "--max-count=1", commit], inHost)).stdout.trim().split(" ").slice(1);
  if (parents.length === 1 && parents[0] === start) return commit;
  const [title, ...rest] = (await gitMust(["log", "--reverse", "--format=%s", `${start}..${commit}`], inHost)).stdout.trim().split("\n");
  return await commitTree(inHost, `${commit}^{tree}`, start, [title, rest.map(subject => `* ${subject}`).join("\n")].filter(Boolean).join("\n\n"));
}

async function commitTree(inHost: GitRunOptions, tree: string, parent: string, message: string): Promise<string> {
  return (await gitMust(["commit-tree", tree, "-p", parent, "-m", message], inHost)).stdout.trim();
}

export interface RebaseOntoBaseArgs extends DeadlineOptions {
  bareDir: string;
  worktreePath: string;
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
 * Refresh `baseBranch` from origin, then rebase `commit` onto it in the host
 * clone. A clean result is checked out in the workspace so the caller can
 * re-run its verification there; on failure publish `preRebaseSha` instead. A
 * conflict leaves the workspace as it was.
 */
export async function rebaseOntoFreshBase(
  args: RebaseOntoBaseArgs,
): Promise<RebaseOutcome> {
  const base = args.expectedBaseCommit === undefined ? undefined : { branch: args.baseBranch, commit: args.expectedBaseCommit };
  if (base) validatePinnedGitBase(base);
  const inHost = { ...args, cwd: args.bareDir };
  const baseRef = `refs/heads/${args.baseBranch}`;
  const rebasedRef = `refs/gary/rebased/${args.branch}`;
  const outcome = await withBareLock(args.bareDir, async (): Promise<RebaseOutcome> => {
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
    await gitMust(["update-ref", rebasedRef, rebased], inHost);
    return { kind: "clean", preRebaseSha: args.commit, postRebaseSha: rebased };
  }, args);
  if (outcome.kind === "clean") {
    const inWorkspace = { ...args, cwd: args.worktreePath };
    await gitMust(["fetch", ...LOCAL_FETCH, args.bareDir, `+${rebasedRef}:${rebasedRef}`, `+${baseRef}:${baseRef}`], inWorkspace);
    await gitMust(["reset", "--quiet", "--hard", outcome.postRebaseSha], inWorkspace);
  }
  return outcome;
}

/** Publish exactly `sourceCommit`, a commit the host captured or built, as `branch`. */
export async function pushBranch(args: {
  bareDir: string;
  freshTokenUrl: string;
  branch: string;
  sourceCommit: string;
} & DeadlineOptions): Promise<void> {
  const { bareDir, branch, freshTokenUrl, sourceCommit } = args;
  if (typeof sourceCommit !== "string" || !/^[a-fA-F0-9]{40}$/.test(sourceCommit)) {
    throw new Error("invalid_push_source_commit");
  }
  // `--force-with-lease` (no value) compares against the local remote-tracking
  // ref, which a bare clone does not have, so that form refuses every push with
  // "stale info" once the branch exists on the remote (e.g. on a retry, or when
  // picking a ticket back up). Look up the current remote SHA and pass it as an
  // explicit expected value so the lease has accurate input. An empty value
  // tells git to expect the ref to be absent, which is correct for first-time
  // pushes.
  const lsr = await gitRun(
    ["ls-remote", freshTokenUrl, `refs/heads/${branch}`],
    { ...args, cwd: bareDir },
  );
  const expectedSha = lsr.stdout.trim().split(/\s+/)[0] ?? "";
  await gitMust(
    [
      "push",
      freshTokenUrl,
      `${sourceCommit}:refs/heads/${branch}`,
      `--force-with-lease=${branch}:${expectedSha}`,
    ],
    { ...args, cwd: bareDir },
  );
}

/** A branch name as a full ref, so a tag of the same name cannot stand in for it. */
function baseRevision(base: string): string {
  return /^[a-f0-9]{40}$/.test(base) ? base : `refs/heads/${base}`;
}

// The three below read the host clone. `commit` comes from captureCommit or a rebase.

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

export async function getCommitLog(
  bareDir: string,
  base: string,
  commit: string,
  opts: DeadlineOptions = {},
): Promise<string> {
  const r = await gitMust(
    ["log", `${baseRevision(base)}..${commit}`, "--pretty=format:%h %s"],
    { ...opts, cwd: bareDir },
  );
  return r.stdout;
}

/** What the workspace currently calls HEAD. For observation only; publish what captureCommit returns. */
export async function getHeadSha(worktreePath: string, opts: DeadlineOptions = {}): Promise<string> {
  const r = await gitMust(["rev-parse", "HEAD"], { ...opts, cwd: worktreePath });
  return r.stdout.trim();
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

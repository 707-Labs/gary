/**
 * Isolation for Git commands Gary runs on the host.
 *
 * Two repositories exist per ticket. The host clone (`bareDir`) is never
 * mounted in a container: review, rebase and push happen there, and it is the
 * only one that sees a GitHub token. The ticket workspace is a separate clone
 * mounted read-write in the executor container, so everything in it, including
 * its .git directory, is model-controlled.
 *
 * Commits leave the workspace only through `captureCommit` in git.ts, a local
 * `git fetch` into the host clone. Git recomputes every object id on the way,
 * so forged objects, refs, attributes or replacements cannot change what the
 * host sees under a given commit id.
 *
 * The host still runs a few commands in the workspace itself (reading HEAD and
 * status, serving that fetch, checking out a rebased commit). Their output is
 * not trusted; this module makes running them safe. Before each one it refuses
 * symlinks in .git, which could lead reads and writes elsewhere on this
 * machine, and replaces the config, which can name commands to run.
 *
 * Replacing the config reaches only the top-level .git. Repositories nested in
 * the workspace keep theirs, so no host command may recurse into submodules.
 *
 * All of this assumes no container is writing to the workspace at that moment.
 * Executor commands are awaited, one whose container may have survived ends the
 * action (executors/cleanup-guard.ts), and containers left by an earlier run
 * are removed before a new workspace is created (releaseWorkspace).
 */
import { existsSync, lstatSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function gitEnv(overrides: readonly (readonly [string, string])[]): Readonly<Record<string, string>> {
  return Object.freeze({
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    // The workspace config below describes a SHA-1 repository with file refs.
    GIT_DEFAULT_HASH: "sha1",
    GIT_DEFAULT_REF_FORMAT: "files",
    GIT_CONFIG_COUNT: String(overrides.length),
    ...Object.fromEntries(overrides.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${i}`, key], [`GIT_CONFIG_VALUE_${i}`, value]])),
  });
}
const HOST_ENV = gitEnv([["core.hooksPath", "/dev/null"]]);
const WORKSPACE_ENV = gitEnv([
  ["core.hooksPath", "/dev/null"],
  // Background maintenance would outlive the command and read a config the
  // container has rewritten since.
  ["gc.auto", "0"],
  ["maintenance.auto", "false"],
]);

export interface WorkspaceIdentity { readonly originUrl: string; readonly authorName: string; readonly authorEmail: string }
/** Keyed by real path. Filled only when this process creates a workspace, never from its contents. */
const workspaces = new Map<string, WorkspaceIdentity>();

function quoted(value: string): string {
  if (/[\x00-\x1f\x7f"\\]/.test(value)) throw new Error("invalid_host_git_config_value");
  return `"${value}"`;
}

function configText(gitDir: string, workspace: WorkspaceIdentity): string {
  // Same probe Git uses at init: HEAD always exists, so another spelling finds
  // it only on a case-insensitive filesystem.
  const ignoreCase = existsSync(join(gitDir, "hEaD"));
  return [
    "[core]", "\trepositoryformatversion = 0", "\tfilemode = true", "\tbare = false", "\tlogallrefupdates = true",
    ...(ignoreCase ? ["\tignorecase = true"] : []),
    ...(process.platform === "darwin" ? ["\tprecomposeunicode = true"] : []),
    '[remote "origin"]', `\turl = ${quoted(workspace.originUrl)}`,
    // The container commits with this identity; it receives no host environment.
    "[user]", `\tname = ${quoted(workspace.authorName)}`, `\temail = ${quoted(workspace.authorEmail)}`,
    "[commit]", "\tgpgsign = false", "",
  ].join("\n");
}

function assertPlainTree(directory: string): void {
  if (!lstatSync(directory).isDirectory()) throw new Error("workspace_git_unsafe_entry");
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) assertPlainTree(join(directory, entry.name));
    else if (!entry.isFile()) throw new Error("workspace_git_unsafe_entry");
  }
}

/** Make a workspace's .git safe for the next host command, and return its path. */
export function secureWorkspace(worktreePath: string): string {
  const root = realpathSync(worktreePath);
  const workspace = workspaces.get(root);
  if (!workspace) throw new Error("workspace_not_registered");
  const gitDir = join(root, ".git");
  assertPlainTree(gitDir);
  // Both point Git at other directories: one for refs, one for borrowed objects.
  for (const path of ["commondir", "objects/info/alternates"]) rmSync(join(gitDir, path), { force: true });
  // Replace by rename, which fails if a directory is in the way.
  const temporary = join(gitDir, `config.gary-${process.pid}-${crypto.randomUUID()}`);
  try {
    writeFileSync(temporary, configText(gitDir, workspace), { flag: "wx", mode: 0o644 });
    renameSync(temporary, join(gitDir, "config"));
  } finally {
    rmSync(temporary, { force: true });
  }
  return gitDir;
}

export function registerWorkspace(worktreePath: string, workspace: WorkspaceIdentity): void {
  workspaces.set(realpathSync(worktreePath), workspace);
}

/** Environment for one host Git command. In a workspace, secures it first. */
export function hostGitEnv(cwd: string | undefined): Readonly<Record<string, string>> {
  let root: string | undefined;
  try { root = cwd === undefined ? undefined : realpathSync(cwd); } catch { /* Git reports the missing directory */ }
  if (root === undefined || !workspaces.has(root)) return HOST_ENV;
  return { ...WORKSPACE_ENV, GIT_DIR: secureWorkspace(root), GIT_WORK_TREE: root };
}

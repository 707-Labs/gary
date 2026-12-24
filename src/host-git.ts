/**
 * Isolation for Git commands Gary runs on the host.
 *
 * Two repositories exist per ticket. The host clone (`bareDir`) is never
 * mounted in a container: review, rebase and push happen there, and it is the
 * only one that sees a GitHub token. The ticket workspace is a separate clone
 * mounted read-write in the executor container, so everything in it, including
 * its .git directory, is model-controlled.
 *
 * Git follows many files in a .git directory to other places on the disk: HEAD
 * and any other symbolic ref, commondir, alternates, a multi-pack-index,
 * worktrees, config. So the host creates a workspace, hands it over, and from
 * then on runs no Git command in it at all; `hostGitEnv` refuses.
 *
 * Commits leave a workspace only through `captureCommit` in git.ts. It uses
 * `copyCommit` below, which reads the commit id as plain text and copies files
 * that can only be objects into a repository the host made. Fetching from that
 * one recomputes every object id, so forged objects cannot change what the host
 * sees under a given commit id.
 *
 * All of this assumes no container is writing to the workspace at that moment.
 * Executor commands are awaited, one whose container may have survived ends the
 * action (executors/cleanup-guard.ts), and containers left by an earlier run
 * are removed before a new workspace is created (releaseWorkspace).
 */
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { constants, copyFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { throwIfExpired, type DeadlineOptions } from "./deadline.ts";

const HOST_ENV: Readonly<Record<string, string>> = Object.freeze({
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  // `copyCommit` reads a SHA-1 repository with file refs.
  GIT_DEFAULT_HASH: "sha1",
  GIT_DEFAULT_REF_FORMAT: "files",
  // A replacement ref would show one commit's content under another's id.
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "core.hooksPath",
  GIT_CONFIG_VALUE_0: "/dev/null",
});

/** Real paths of the workspaces a container can write to, or could at some point. */
const handedOver = new Set<string>();

/** From here on a container may write to this workspace. */
export function handOver(worktreePath: string): void {
  handedOver.add(realpathSync(worktreePath));
}

/** The host has just deleted what was at this path and made an empty repository there. */
export function takeBack(worktreePath: string): void {
  handedOver.delete(realpathSync(worktreePath));
}

/** Environment for one host Git command. Refuses to run one in a workspace a container has had. */
export function hostGitEnv(cwd: string | undefined): Readonly<Record<string, string>> {
  let directory: string | undefined;
  try { directory = cwd === undefined ? undefined : realpathSync(cwd); } catch { /* Git reports the missing directory */ }
  while (directory !== undefined) {
    if (handedOver.has(directory)) throw new Error("host_git_in_container_workspace");
    const parent = dirname(directory);
    directory = parent === directory ? undefined : parent;
  }
  return HOST_ENV;
}

function assertPlainTree(directory: string): void {
  if (!lstatSync(directory).isDirectory()) throw new Error("workspace_git_unsafe_entry");
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) assertPlainTree(join(directory, entry.name));
    else if (!entry.isFile()) throw new Error("workspace_git_unsafe_entry");
  }
}

const COMMIT_ID = /^[0-9a-f]{40}$/;
/** Every part starts with a letter, digit or underscore, so none can be "..". */
const BRANCH_REF = /^ref: (refs\/heads(?:\/[A-Za-z0-9_][A-Za-z0-9_.+@#=-]*)+)$/;

/** The commit a workspace has checked out. HEAD may name a branch, and a branch must hold an id. */
function readCommitId(gitDir: string): string {
  const read = (path: string): string | undefined => {
    const file = join(gitDir, path);
    return lstatSync(file, { throwIfNoEntry: false })?.isFile() ? readFileSync(file, "utf8") : undefined;
  };
  const head = read("HEAD")?.trimEnd() ?? "";
  const ref = head.match(BRANCH_REF)?.[1];
  const id = ref === undefined ? head
    : read(ref)?.trimEnd() ?? read("packed-refs")?.split("\n").find(line => line.slice(41) === ref)?.slice(0, 40) ?? "";
  if (!COMMIT_ID.test(id)) throw new Error("workspace_head_unreadable");
  return id;
}

/** Loose objects and packs. Nothing else in an object directory is needed, and some of it names other paths. */
const OBJECT_FILES: readonly (readonly [directory: RegExp, file: RegExp])[] = [
  [/^[0-9a-f]{2}$/, /^[0-9a-f]{38}$/],
  [/^pack$/, /^pack-[0-9a-f]{40}\.(?:pack|idx)$/],
];

/**
 * Copy a workspace's objects into `repository`, an empty bare repository the
 * host made, and return the id of the commit the workspace has checked out.
 * Neither is trusted: the caller fetches that id from `repository`.
 */
export async function copyCommit(worktreePath: string, repository: string, opts: DeadlineOptions = {}): Promise<string> {
  const gitDir = join(realpathSync(worktreePath), ".git");
  assertPlainTree(gitDir);
  const commit = readCommitId(gitDir);
  for (const directory of readdirSync(join(gitDir, "objects"))) {
    const files = OBJECT_FILES.find(([name]) => name.test(directory))?.[1];
    if (!files) continue;
    await mkdir(join(repository, "objects", directory), { recursive: true });
    for (const file of readdirSync(join(gitDir, "objects", directory))) {
      throwIfExpired(opts);
      if (files.test(file)) await copyFile(join(gitDir, "objects", directory, file), join(repository, "objects", directory, file), constants.COPYFILE_FICLONE);
    }
  }
  return commit;
}

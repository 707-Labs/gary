import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureCommit, createWorktree, ensureBareClone, rebaseOntoFreshBase } from "../src/git.ts";

/** Plain Git for the remote and for the agent. Gary's own wrapper refuses to run in a workspace. */
async function gitMust(args: string[], opts: { cwd?: string } = {}) {
  const child = Bun.spawn(["git", ...args], { ...opts, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${stderr}`);
  return { stdout };
}

async function init(dir: string, bare = false) {
  // -b main: don't depend on the machine's init.defaultBranch
  await gitMust(bare ? ["init", "--bare", "-b", "main", dir] : ["init", "-b", "main", dir]);
  if (!bare) {
    await gitMust(["config", "user.email", "t@t"], { cwd: dir });
    await gitMust(["config", "user.name", "t"], { cwd: dir });
    await gitMust(["config", "commit.gpgsign", "false"], { cwd: dir });
  }
}
async function commit(dir: string, file: string, contents: string, msg: string) {
  writeFileSync(join(dir, file), contents);
  await gitMust(["add", file], { cwd: dir });
  await gitMust(["commit", "-m", msg], { cwd: dir });
}

describe("rebaseOntoFreshBase", () => {
  let root: string;
  let origin: string; // simulated remote (non-bare so we can commit to it)
  let local: string; // gary's host-only clone
  let worktree: string; // ticket workspace on a feature branch
  let baseSha: string;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "gary-rebase-"));
    origin = join(root, "origin");
    worktree = join(root, "wt");

    await init(origin);
    await commit(origin, "a.txt", "v1\n", "init");
    baseSha = (await gitMust(["rev-parse", "HEAD"], { cwd: origin })).stdout.trim();

    // Host clone of origin, then a workspace off main with one feature commit.
    local = await ensureBareClone({ owner: "o", repo: "local", reposDir: join(root, "repos"), freshTokenUrl: origin });
    await createWorktree({ bareDir: local, worktreePath: worktree, branch: "feat", baseBranch: "main", authorName: "g", authorEmail: "g@g" });
    await commit(worktree, "feat.txt", "feature\n", "feat: add feat.txt");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("returns no_op when main hasn't moved", async () => {
    const r = await rebaseOntoFreshBase({
      bareDir: local,
      branch: "feat",
      commit: await captureCommit({ bareDir: local, worktreePath: worktree, branch: "feat" }),
      freshTokenUrl: origin,
      baseBranch: "main",
    });
    expect(r.kind).toBe("no_op");
    // Worktree's HEAD is still the feature commit, not the base.
    const head = (await gitMust(["rev-parse", "HEAD"], { cwd: worktree })).stdout.trim();
    expect(head).not.toBe(baseSha);
  });

  it("rebases cleanly when main has advanced with non-conflicting changes", async () => {
    await commit(origin, "b.txt", "v1\n", "main: add b.txt");

    const preFeat = (await gitMust(["rev-parse", "HEAD"], { cwd: worktree })).stdout.trim();
    const r = await rebaseOntoFreshBase({
      bareDir: local,
      branch: "feat",
      commit: await captureCommit({ bareDir: local, worktreePath: worktree, branch: "feat" }),
      freshTokenUrl: origin,
      baseBranch: "main",
    });
    expect(r.kind).toBe("clean");
    if (r.kind !== "clean") return;
    expect(r.preRebaseSha).toBe(preFeat);
    expect(r.postRebaseSha).not.toBe(preFeat);

    // Both files exist in the rebased commit, and the agent's workspace is as it was.
    expect((await gitMust(["rev-parse", "HEAD"], { cwd: worktree })).stdout.trim()).toBe(preFeat);
    const files = (await gitMust(["ls-tree", "-r", "--name-only", r.postRebaseSha], { cwd: local })).stdout.trim().split("\n");
    expect(files).toContain("a.txt");
    expect(files).toContain("b.txt");
    expect(files).toContain("feat.txt");
  });

  it("returns conflict and changes nothing when the rebase conflicts", async () => {
    // Feature branch already touches feat.txt. Make main also touch feat.txt
    // with incompatible content.
    writeFileSync(join(origin, "feat.txt"), "main-version\n");
    await gitMust(["add", "feat.txt"], { cwd: origin });
    await gitMust(["commit", "-m", "main: feat.txt collision"], { cwd: origin });

    // Edit the feature branch's feat.txt to a different value than its
    // initial commit so the rebase sees a real content collision.
    await commit(worktree, "feat.txt", "feature-version\n", "feat: change feat.txt");
    const preFeat = (await gitMust(["rev-parse", "HEAD"], { cwd: worktree })).stdout.trim();

    const r = await rebaseOntoFreshBase({
      bareDir: local,
      branch: "feat",
      commit: await captureCommit({ bareDir: local, worktreePath: worktree, branch: "feat" }),
      freshTokenUrl: origin,
      baseBranch: "main",
    });
    expect(r.kind).toBe("conflict");
    if (r.kind !== "conflict") return;
    expect(r.preRebaseSha).toBe(preFeat);

    // The workspace is as it was, with no half-state.
    const head = (await gitMust(["rev-parse", "HEAD"], { cwd: worktree })).stdout.trim();
    expect(head).toBe(preFeat);

    expect((await gitMust(["status", "--porcelain=v1"], { cwd: worktree })).stdout).toBe("");
  });
});

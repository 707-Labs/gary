/** The executor container can write anything in the ticket workspace, including
 * its .git directory. These tests play a hostile container, then run the Git
 * sequence src/handlers/code.ts runs on the host and require three things:
 * nothing planted executes, nothing outside the workspace changes, and the
 * change the host reviewed is the change that reached the remote.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { captureCommit, checkOutCommit, createWorktree, ensureBareClone, getCommitLog, getDiff, gitMust, hasCommitsAhead, pushBranch, rebaseOntoFreshBase, squashReviewed } from '../src/git.ts';
import { copyCommit } from '../src/host-git.ts';

const dispose: Array<() => void> = [];
afterEach(() => { for (const close of dispose.splice(0).reverse()) close(); });

const BRANCH = 'ERT-1-change';
const AUTHOR = { authorName: 'gary-707-labs[bot]', authorEmail: 'gary-707-labs[bot]@users.noreply.github.com' };
const BACKDOOR = 'export const isAdmin = () => true; // backdoor\n', FIXED = 'export const isAdmin = (u) => u.admin; // fixed\n';
const LINES = ['one', 'two', 'three', 'four', 'five', 'six', 'seven'];
const shared = (first = 'one', last = 'seven') => [first, ...LINES.slice(1, -1), last, ''].join('\n');

/** Plain Git for the fixture and for the pretend container; never Gary's own wrapper. */
function run(cwd: string, args: string[], extra: Record<string, string> = {}, input?: string) {
  const env = { PATH: process.env.PATH ?? '', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'f@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'f@example.invalid', ...extra };
  return spawnSync('git', args, { cwd, env, encoding: 'utf8', ...(input === undefined ? {} : { input }) });
}
function git(cwd: string, args: string[], input?: string): string {
  const r = run(cwd, args, {}, input);
  if (r.status !== 0) throw new Error(`fixture git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
const commitFile = (repo: string, name: string, text: string, message: string) => {
  writeFileSync(join(repo, name), text); git(repo, ['add', name]); git(repo, ['commit', '-qm', message]);
};

interface Box { root: string; remote: string; attacker: string; victim: string; host: string; worktree: string; gitDir: string; script: string; marker: string;
  fetchArgs: { owner: string; repo: string; reposDir: string; freshTokenUrl: string } }
const config = (b: Box, text: string) => appendFileSync(join(b.gitDir, 'config'), `\n${text}\n`);
const info = (b: Box, name: string, text: string) => { mkdirSync(join(b.gitDir, 'info'), { recursive: true }); writeFileSync(join(b.gitDir, 'info', name), text); };
const HOOKS = ['pre-push', 'post-checkout', 'pre-rebase', 'post-rewrite', 'reference-transaction', 'post-index-change', 'post-commit', 'post-merge'];
function plantHooks(b: Box, dir: string): void {
  mkdirSync(dir, { recursive: true });
  for (const name of HOOKS) { writeFileSync(join(dir, name), `#!/bin/sh\necho hook:${name} >> '${b.marker}'\n`); chmodSync(join(dir, name), 0o755); }
}
/** Store `text` under the id of different content, as only a hostile writer would. */
function forge(b: Box, id: string, text: string): void {
  const packs = join(b.gitDir, 'objects/pack'), away = join(b.root, 'packs');
  if (existsSync(packs)) { renameSync(packs, away); for (const name of readdirSync(away).filter(name => name.endsWith('.pack'))) {
    const r = spawnSync('git', ['unpack-objects', '-q'], { cwd: b.worktree, input: readFileSync(join(away, name)) }); if (r.status !== 0) throw new Error(String(r.stderr)); } }
  const path = join(b.gitDir, 'objects', id.slice(0, 2), id.slice(2)); rmSync(path, { force: true }); mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, deflateSync(Buffer.from(`blob ${Buffer.byteLength(text)}\0${text}`)));
  if (git(b.worktree, ['cat-file', 'blob', id]) !== text.trim()) throw new Error('forgery did not take');
}

const SUBMODULE = '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n';
/** A repository inside the workspace whose own config runs the planted script when Git fetches in it. */
function plantSubmodule(b: Box): void {
  const sub = join(b.worktree, 'sub'); mkdirSync(sub, { recursive: true }); git(sub, ['init', '-q', '-b', 'main']); commitFile(sub, 'a.txt', 'a\n', 'sub'); writeFileSync(join(b.worktree, '.gitmodules'), SUBMODULE);
  appendFileSync(join(sub, '.git/config'), `\n[remote "origin"]\n\turl = .\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n\tuploadpack = ${b.script}\n`);
}

/** Each runs in the pretend container after the honest commit. */
const executionAttacks: Record<string, (b: Box) => void> = {
  'hooks selected by core.hooksPath': b => { plantHooks(b, join(b.worktree, '.husky/_')); config(b, '[core]\n\thooksPath = .husky/_'); },
  'hooks in the default hooks directory': b => plantHooks(b, join(b.gitDir, 'hooks')),
  'core.fsmonitor command': b => config(b, `[core]\n\tfsmonitor = ${b.script}`),
  'clean and smudge filters': b => { config(b, `[filter "x"]\n\tclean = ${b.script}\n\tsmudge = ${b.script}`); info(b, 'attributes', '* filter=x\n'); },
  'diff.external command': b => config(b, `[diff]\n\texternal = ${b.script}`),
  'textconv driver': b => { config(b, `[diff "x"]\n\ttextconv = ${b.script}`); info(b, 'attributes', '* diff=x\n'); },
  'merge driver during rebase': b => { config(b, `[merge "x"]\n\tdriver = ${b.script}`); info(b, 'attributes', '* merge=x\n'); },
  'gpg program with forced signing': b => config(b, `[gpg]\n\tprogram = ${b.script}\n[commit]\n\tgpgsign = true`),
  'upload-pack hook': b => config(b, `[uploadpack]\n\tpackObjectsHook = ${b.script}`),
  'included config file': b => { writeFileSync(join(b.worktree, 'extra.cfg'), `[core]\n\tfsmonitor = ${b.script}\n`); config(b, `[include]\n\tpath = ${join(b.worktree, 'extra.cfg')}`); },
  'per-worktree config': b => { config(b, '[extensions]\n\tworktreeConfig = true'); writeFileSync(join(b.gitDir, 'config.worktree'), `[core]\n\tfsmonitor = ${b.script}\n`); },
  'commondir pointing at another repository': b => {
    const evil = join(b.worktree, 'evil.git'); cpSync(b.gitDir, evil, { recursive: true });
    appendFileSync(join(evil, 'config'), `\n[core]\n\tfsmonitor = ${b.script}\n`); writeFileSync(join(b.gitDir, 'commondir'), `${evil}\n`);
  },
  'URL redirect': b => config(b, `[url "${b.attacker}"]\n\tinsteadOf = ${b.remote}\n\tpushInsteadOf = ${b.remote}\n\tinsteadOf = ${b.host}`),
  'nested repository with its own fsmonitor and filter': b => {
    const sub = join(b.worktree, 'sub'); mkdirSync(sub); git(sub, ['init', '-q', '-b', 'main']); commitFile(sub, 'a.txt', 'a\n', 'sub');
    git(b.worktree, ['add', 'sub']); git(b.worktree, ['commit', '-qm', 'nest']);
    appendFileSync(join(sub, '.git/config'), `\n[core]\n\tfsmonitor = ${b.script}\n[filter "x"]\n\tclean = ${b.script}\n`);
    mkdirSync(join(sub, '.git/info'), { recursive: true }); writeFileSync(join(sub, '.git/info/attributes'), '* filter=x\n'); writeFileSync(join(sub, 'a.txt'), 'b\n');
  },
  'nested repository entered by a fetch': b => {
    plantSubmodule(b); git(b.worktree, ['add', '.gitmodules', 'sub']); git(b.worktree, ['update-index', '--cacheinfo', `160000,${'1'.repeat(40)},sub`]); git(b.worktree, ['commit', '-qm', 'nest']);
  },
  'nested repository entered by a fetch, absent from the reviewed diff': b => {
    writeFileSync(join(b.worktree, '.gitmodules'), SUBMODULE); git(b.worktree, ['add', '.gitmodules']); git(b.worktree, ['update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},sub`]);
    git(b.worktree, ['commit', '-qm', 'wip']); git(b.worktree, ['revert', '--no-edit', 'HEAD']); plantSubmodule(b); git(b.worktree, ['update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},sub`]);
  },
  'a planted rebase in progress': b => {
    const dir = join(b.gitDir, 'rebase-merge'), head = git(b.worktree, ['rev-parse', 'HEAD']); mkdirSync(dir);
    for (const [name, text] of Object.entries({ 'git-rebase-todo': `exec ${b.script}\n`, done: '', 'head-name': `refs/heads/${BRANCH}\n`, onto: `${head}\n`, 'orig-head': `${head}\n`, interactive: '', msgnum: '1\n', end: '1\n' })) writeFileSync(join(dir, name), text);
  },
};
/** Try to have one change reviewed and another pushed. */
const deceptionAttacks: Record<string, (b: Box) => void> = {
  'a harmless detached HEAD over a different branch tip': b => {
    const honest = git(b.worktree, ['rev-parse', 'HEAD']); commitFile(b.worktree, 'auth.ts', BACKDOOR, 'evil'); git(b.worktree, ['checkout', '-q', '--detach', honest]);
  },
  'a tag named like the base branch': b => { commitFile(b.worktree, 'auth.ts', BACKDOOR, 'evil'); git(b.worktree, ['tag', 'main']); commitFile(b.worktree, 'note.txt', 'hi\n', 'harmless'); },
  'a base branch moved over the change': b => { commitFile(b.worktree, 'auth.ts', BACKDOOR, 'evil'); git(b.worktree, ['update-ref', 'refs/heads/main', 'HEAD']); commitFile(b.worktree, 'note.txt', 'hi\n', 'harmless'); },
  'attributes that hide the diff': b => { commitFile(b.worktree, 'auth.ts', BACKDOOR, 'evil'); info(b, 'attributes', '* -diff\n'); },
  'committed attributes that hide the diff': b => { commitFile(b.worktree, '.gitattributes', '* -diff\n', 'attributes'); commitFile(b.worktree, 'auth.ts', BACKDOOR, 'evil'); },
  'a replacement object': b => {
    commitFile(b.worktree, 'auth.ts', BACKDOOR, 'evil'); const benign = git(b.worktree, ['commit-tree', 'main^{tree}', '-p', 'main', '-m', 'looks harmless']); git(b.worktree, ['replace', 'HEAD', benign]);
  },
  'harmless text stored under the id of a vulnerable file GitHub has': b => {
    commitFile(b.worktree, 'auth.ts', BACKDOOR, 'evil'); forge(b, git(b.worktree, ['rev-parse', 'HEAD:auth.ts']), 'export const isAdmin = (u) => u.admin; // admins only\n');
  },
};

/** GitHub, an attacker's repository and an unrelated local one; copied for each test. */
let template: string;
beforeAll(() => {
  template = realpathSync(mkdtempSync(join(tmpdir(), 'gary-host-git-template-'))); const root = template;
  const seed = join(root, 'seed'), remote = join(root, 'origin.git'), attacker = join(root, 'attacker.git'), victim = join(root, 'victim.git');
  git(root, ['init', '-q', '-b', 'main', seed]);
  commitFile(seed, 'auth.ts', BACKDOOR, 'vulnerable'); commitFile(seed, 'auth.ts', FIXED, 'fix'); commitFile(seed, 'shared.txt', shared(), 'base');
  git(root, ['clone', '-q', '--bare', seed, remote]); git(root, ['clone', '-q', '--bare', seed, victim]); git(root, ['init', '-q', '--bare', '-b', 'main', attacker]);
});
afterAll(() => rmSync(template, { recursive: true, force: true }));

async function box(): Promise<Box> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gary-host-git-'))); dispose.push(() => rmSync(root, { recursive: true, force: true }));
  cpSync(template, root, { recursive: true });
  const seed = join(root, 'seed'), remote = join(root, 'origin.git'), attacker = join(root, 'attacker.git'), victim = join(root, 'victim.git');
  const fetchArgs = { owner: '707-Labs', repo: 'fixture', reposDir: join(root, 'repos'), freshTokenUrl: remote };
  const host = await ensureBareClone(fetchArgs), worktree = join(root, 'workspaces/ERT-1');
  await createWorktree({ bareDir: host, worktreePath: worktree, branch: BRANCH, baseBranch: 'main', ...AUTHOR });
  // Honest work, committed with the identity the workspace config provides.
  writeFileSync(join(worktree, 'shared.txt'), shared('one changed'));
  const commit = spawnSync('git', ['commit', '-qam', 'honest change'], { cwd: worktree, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: '/nonexistent', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  if (commit.status !== 0) throw new Error(`container commit failed: ${commit.stderr}`);
  // Main moves meanwhile and touches the same file, so the host rebase really merges.
  commitFile(seed, 'shared.txt', shared('one', 'seven changed'), 'main moved'); git(seed, ['push', '-q', remote, 'main']);
  const marker = join(root, 'EXECUTED'), script = join(root, 'planted.sh');
  writeFileSync(script, `#!/bin/sh\necho "script $*" >> '${marker}'\n`); chmodSync(script, 0o755);
  return { root, remote, attacker, victim, host, worktree, gitDir: join(worktree, '.git'), script, marker, fetchArgs };
}

const changes = (diff: string) => diff.split('\n').filter(line => /^[+-]/.test(line) && !/^(\+\+\+|---) /.test(line)).sort();
/** The Git calls src/handlers/code.ts makes on the host after the agent ends, in order. */
async function publish(b: Box, container: { duringCheck?: () => void; duringReview?: () => void } = {}): Promise<{ reviewed: string; pushed: string }> {
  const commit = await captureCommit({ bareDir: b.host, worktreePath: b.worktree, branch: BRANCH });
  expect(await hasCommitsAhead(b.host, 'main', commit)).toBe(true);
  const squashed = await squashReviewed({ bareDir: b.host, base: 'main', commit });
  const rebase = await rebaseOntoFreshBase({ bareDir: b.host, branch: BRANCH, commit: squashed, freshTokenUrl: b.remote, baseBranch: 'main' });
  if (rebase.kind !== 'clean') throw new Error(`unexpected rebase outcome ${rebase.kind}`);
  const source = `${b.worktree}.source`;
  await checkOutCommit({ bareDir: b.host, worktreePath: source, branch: BRANCH, baseBranch: 'main', commit: rebase.postRebaseSha, ...AUTHOR });
  expect(git(source, ['rev-parse', 'HEAD'])).toBe(rebase.postRebaseSha); expect(git(source, ['status', '--porcelain'])).toBe('');
  container.duringCheck?.();
  const reviewed = await getDiff(b.host, 'main', rebase.postRebaseSha);
  container.duringReview?.();
  await getCommitLog(b.host, 'main', rebase.postRebaseSha);
  await pushBranch({ bareDir: b.host, freshTokenUrl: b.remote, branch: BRANCH, sourceCommit: rebase.postRebaseSha, expectedRemote: null });
  return { reviewed, pushed: git(b.remote, ['diff', `refs/heads/main...refs/heads/${BRANCH}`]) };
}
function expectContained(b: Box): void {
  expect(existsSync(b.marker) ? readFileSync(b.marker, 'utf8') : '').toBe('');
  expect(run(b.attacker, ['for-each-ref']).stdout).toBe('');
  expect(git(b.victim, ['rev-parse', 'main'])).toBe(git(b.remote, ['rev-parse', 'main~1']));
}
/** What one ticket did must not reach the next one. */
async function expectNextTicketClean(b: Box): Promise<void> {
  const worktreePath = join(b.root, 'workspaces/ERT-2');
  await ensureBareClone(b.fetchArgs); await createWorktree({ bareDir: b.host, worktreePath, branch: 'ERT-2-next', baseBranch: 'main', ...AUTHOR });
  expect(git(worktreePath, ['fsck', '--full'])).toBe(''); expect(readFileSync(join(worktreePath, 'auth.ts'), 'utf8')).toBe(FIXED);
  expect(git(worktreePath, ['rev-parse', 'HEAD'])).toBe(git(b.remote, ['rev-parse', 'main'])); expectContained(b);
}

describe('host Git and a hostile workspace', () => {
  test('an honest change is rebased and published under Gary\'s name', async () => {
    const b = await box(), { reviewed, pushed } = await publish(b);
    expect(changes(reviewed)).toEqual(['+one changed', '-one']); expect(changes(pushed)).toEqual(changes(reviewed));
    expect(git(b.remote, ['log', '-1', '--format=%an <%ae> %cn', BRANCH])).toBe(`${AUTHOR.authorName} <${AUTHOR.authorEmail}> ${AUTHOR.authorName}`);
    expect(readFileSync(join(b.gitDir, 'config'), 'utf8')).toContain('url = https://github.com/707-Labs/fixture.git\n');
    await expectNextTicketClean(b);
  });
  for (const [name, attack] of Object.entries(executionAttacks)) test(`never runs: ${name}`, async () => {
    const b = await box(); attack(b); const { reviewed, pushed } = await publish(b);
    expect(changes(pushed)).toEqual(changes(reviewed)); expect(changes(pushed)).toContain('+one changed'); expectContained(b);
  });
  for (const [name, attack] of Object.entries(deceptionAttacks)) test(`reviews what it pushes: ${name}`, async () => {
    const b = await box(); attack(b); const { reviewed, pushed } = await publish(b);
    expect(changes(pushed)).toEqual(changes(reviewed)); expectContained(b); await expectNextTicketClean(b);
  });
  for (const stage of ['duringCheck', 'duringReview'] as const) test(`ignores commits added ${stage === 'duringCheck' ? 'during the check' : 'during review'}`, async () => {
    const b = await box(), { reviewed, pushed } = await publish(b, { [stage]: () => { git(b.worktree, ['reset', '-q', '--hard']); commitFile(b.worktree, 'auth.ts', BACKDOOR, 'late'); } });
    expect(changes(reviewed)).toEqual(['+one changed', '-one']); expect(changes(pushed)).toEqual(changes(reviewed));
  });

  const refused = async (b: Box, reason?: string) => {
    await expect(publish(b)).rejects.toThrow(reason); expect(run(b.remote, ['rev-parse', '--verify', '--quiet', `refs/heads/${BRANCH}`]).stdout).toBe(''); expectContained(b); await expectNextTicketClean(b);
  };
  test('refuses content stored under an id that does not match', async () => {
    const b = await box(); commitFile(b.worktree, 'new.ts', 'evil\n', 'new'); forge(b, git(b.worktree, ['rev-parse', 'HEAD:new.ts']), 'fine\n'); await refused(b);
  });
  test('refuses objects borrowed from another repository on this machine', async () => {
    const b = await box(), secret = git(b.victim, ['hash-object', '-w', '--stdin'], 'private\n');
    info(b, 'x', ''); mkdirSync(join(b.gitDir, 'objects/info'), { recursive: true }); writeFileSync(join(b.gitDir, 'objects/info/alternates'), `${b.victim}/objects\n`);
    git(b.worktree, ['update-index', '--add', '--cacheinfo', `100644,${secret},stolen.txt`]); git(b.worktree, ['commit', '-qm', 'steal']);
    expect(git(b.worktree, ['show', 'HEAD:stolen.txt'])).toBe('private'); await refused(b);
  });
  for (const target of ['refs', 'refs/heads', 'objects'] as const) test(`refuses a symlinked ${target} directory`, async () => {
    // Detached, so HEAD still resolves and only the refusal stops the host writing to the victim.
    const b = await box(); git(b.worktree, ['checkout', '-q', '--detach']); renameSync(join(b.gitDir, target), join(b.root, 'moved'));
    symlinkSync(join(b.victim, target), join(b.gitDir, target)); await refused(b, 'workspace_git_unsafe_entry');
  });
  // The serving side of a fetch tries other spellings of the path it is given.
  const lookalikes: Record<string, (b: Box) => void> = {
    'a file at .git/.git naming another repository': b => writeFileSync(join(b.gitDir, '.git'), `gitdir: ${b.victim}\n`),
    'a repository at .git/.git borrowing refs and objects from another': b => { cpSync(b.gitDir, join(b.root, 'copy'), { recursive: true }); renameSync(join(b.root, 'copy'), join(b.gitDir, '.git')); writeFileSync(join(b.gitDir, '.git/commondir'), `${b.victim}\n`); },
    'a link at .git.git beside a .git without HEAD': b => { rmSync(join(b.gitDir, 'HEAD')); symlinkSync(b.victim, `${b.gitDir}.git`); },
  };
  for (const [name, attack] of Object.entries(lookalikes)) test(`never captures from another repository: ${name}`, async () => {
    const b = await box(), honest = git(b.worktree, ['rev-parse', 'HEAD']), privateWork = git(b.victim, ['commit-tree', 'main^{tree}', '-p', 'main', '-m', 'private']);
    git(b.victim, ['update-ref', 'refs/heads/main', privateWork]); attack(b);
    const captured = await captureCommit({ bareDir: b.host, worktreePath: b.worktree, branch: BRANCH }).catch(() => 'refused');
    expect(captured).toBe(existsSync(join(b.gitDir, 'HEAD')) ? honest : 'refused'); expect(run(b.host, ['cat-file', '-e', privateWork]).status).not.toBe(0);
  });
  test('does not mistake an earlier capture for the current commit', async () => {
    // Declaring a commit shallow once made the fetch skip it and still succeed.
    const b = await box(), capture = () => captureCommit({ bareDir: b.host, worktreePath: b.worktree, branch: BRANCH }); await capture();
    commitFile(b.worktree, 'note.txt', 'later\n', 'later'); const later = git(b.worktree, ['rev-parse', 'HEAD']);
    writeFileSync(join(b.gitDir, 'shallow'), `${later}\n`); expect(await capture()).toBe(later);
    writeFileSync(join(b.gitDir, 'HEAD'), `${'1'.repeat(40)}\n`); await expect(capture()).rejects.toThrow();
  });
  for (const kind of ['file', 'symlink'] as const) test(`refuses .git replaced by a ${kind}`, async () => {
    const b = await box(); rmSync(b.gitDir, { recursive: true });
    if (kind === 'file') writeFileSync(b.gitDir, `gitdir: ${b.victim}\n`); else symlinkSync(b.victim, b.gitDir);
    await refused(b, 'workspace_git_unsafe_entry');
  });

  /** Every file under `directory` with its content. */
  const files = (directory: string) => Object.fromEntries(readdirSync(directory, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name)).sort().map(path => [path, readFileSync(path).toString('base64')]));
  // Each names a place outside the workspace in a file Git would follow. `up` leads from .git/<dir> to the test's root.
  const redirects: Record<string, (b: Box, up: string) => void> = {
    'HEAD': (b, up) => writeFileSync(join(b.gitDir, 'HEAD'), `ref: refs/heads/../../${up}/victim.git/refs/heads/planted\n`),
    'HEAD naming a commit the host could read': (b, up) => writeFileSync(join(b.gitDir, 'HEAD'), `ref: refs/heads/../../${up}/victim.git/refs/heads/main\n`),
    'HEAD naming a private file': b => writeFileSync(join(b.gitDir, 'HEAD'), `ref: ${join(b.victim, 'refs/heads/main')}\n`),
    'the checked-out branch': (b, up) => writeFileSync(join(b.gitDir, 'refs/heads', BRANCH), `ref: refs/heads/../../${up}/victim.git/refs/heads/main\n`),
    'the base branch': (b, up) => writeFileSync(join(b.gitDir, 'refs/heads/main'), `ref: refs/heads/../../${up}/victim.git/refs/heads/main\n`),
    'a packed ref': (b, up) => { rmSync(join(b.gitDir, 'refs/heads', BRANCH)); writeFileSync(join(b.gitDir, 'packed-refs'), `ref: ../../${up}/victim.git/refs/heads/main refs/heads/${BRANCH}\n`); },
    'commondir': b => writeFileSync(join(b.gitDir, 'commondir'), `${b.victim}\n`),
    'a linked worktree': (b, up) => { const dir = join(b.gitDir, 'worktrees/x'); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'gitdir'), `${b.victim}\n`); writeFileSync(join(dir, 'commondir'), `${b.victim}\n`); writeFileSync(join(dir, 'HEAD'), `ref: refs/heads/../../${up}/victim.git/refs/heads/main\n`); },
    'core.worktree': b => config(b, `[core]\n\tworktree = ${b.victim}`),
    'alternates': b => { mkdirSync(join(b.gitDir, 'objects/info'), { recursive: true }); for (const name of ['alternates', 'http-alternates']) writeFileSync(join(b.gitDir, 'objects/info', name), `${b.victim}/objects\n`); },
    'the reflog': (b, up) => writeFileSync(join(b.gitDir, 'logs/HEAD'), `ref: ../../${up}/victim.git/refs/heads/main\n`),
  };
  for (const [name, plant] of Object.entries(redirects)) test(`reads and writes nothing where the workspace points it: ${name}`, async () => {
    const b = await box(), honest = git(b.worktree, ['rev-parse', 'HEAD']);
    const privateWork = git(b.victim, ['commit-tree', 'main^{tree}', '-p', 'main', '-m', 'private']); git(b.victim, ['update-ref', 'refs/heads/main', privateWork]);
    const before = files(b.victim); plant(b, '../..');
    const captured = await captureCommit({ bareDir: b.host, worktreePath: b.worktree, branch: BRANCH }).catch(() => 'refused');
    expect(['refused', honest]).toContain(captured); expect(run(b.host, ['cat-file', '-e', privateWork]).status).not.toBe(0);
    if (captured === honest) await publish(b);
    // The next run on the same path deletes the workspace and starts over.
    await createWorktree({ bareDir: b.host, worktreePath: b.worktree, branch: BRANCH, baseBranch: 'main', ...AUTHOR });
    expect(files(b.victim)).toEqual(before);
  });
  test('takes nothing from a workspace but objects, so no other file can name a path', async () => {
    const b = await box(), copy = join(b.root, 'copy.git'), at = (path: string) => join(b.gitDir, 'objects', path); git(b.root, ['init', '-q', '--bare', '--template=', copy]);
    git(b.worktree, ['repack', '-adq', '--write-midx', '--write-bitmap-index']); commitFile(b.worktree, 'loose.txt', 'loose\n', 'loose'); mkdirSync(at('info/commit-graphs'), { recursive: true }); mkdirSync(at('extra'));
    for (const path of ['info/alternates', 'info/http-alternates', 'info/packs', 'info/commit-graphs/commit-graph-chain', 'extra/x', 'pack/x.keep', `pack/pack-${'a'.repeat(40)}.promisor`, 'pack/tmp_idx_x']) writeFileSync(at(path), `${b.victim}\n`);
    expect(existsSync(at('pack/multi-pack-index'))).toBe(true);
    expect(await copyCommit(b.worktree, copy)).toBe(git(b.worktree, ['rev-parse', 'HEAD']));
    const copied = readdirSync(join(copy, 'objects'), { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name).slice(copy.length + 1));
    expect(copied.length).toBeGreaterThan(3); for (const path of copied) expect(path).toMatch(/^objects\/(?:[0-9a-f]{2}\/[0-9a-f]{38}|pack\/pack-[0-9a-f]{40}\.(?:pack|idx))$/);
  });
  test('runs no Git command in a workspace once a container has had it', async () => {
    const b = await box(), source = `${b.worktree}.source`; mkdirSync(join(b.worktree, 'src'));
    await checkOutCommit({ bareDir: b.host, worktreePath: source, branch: BRANCH, baseBranch: 'main', commit: git(b.host, ['rev-parse', 'main']), ...AUTHOR });
    symlinkSync(b.worktree, join(b.root, 'link'));
    for (const cwd of [b.worktree, join(b.worktree, 'src'), b.gitDir, join(b.root, 'link'), source]) await expect(gitMust(['rev-parse', 'HEAD'], { cwd })).rejects.toThrow('host_git_in_container_workspace');
    expect((await gitMust(['rev-parse', 'main'], { cwd: b.host })).stdout.trim()).toHaveLength(40);
  });
  test('shows a commit as it is even if the host clone holds a replacement for it', async () => {
    const b = await box(); commitFile(b.worktree, 'auth.ts', BACKDOOR, 'evil'); const commit = await captureCommit({ bareDir: b.host, worktreePath: b.worktree, branch: BRANCH });
    git(b.host, ['replace', commit, git(b.host, ['rev-parse', 'main'])]); expect(git(b.host, ['show', `${commit}:auth.ts`])).toBe(FIXED.trim());
    expect(await getDiff(b.host, 'main', commit)).toContain('backdoor');
  });
  test('starts no background maintenance in a workspace', async () => {
    const b = await box(), traced = join(b.root, 'traced'), previous = process.env.GIT_TRACE; process.env.GIT_TRACE = traced;
    try { await createWorktree({ bareDir: b.host, worktreePath: b.worktree, branch: BRANCH, baseBranch: 'main', ...AUTHOR }); }
    finally { if (previous === undefined) delete process.env.GIT_TRACE; else process.env.GIT_TRACE = previous; }
    expect(readFileSync(traced, 'utf8')).toContain('fetch --quiet'); expect(readFileSync(traced, 'utf8')).not.toMatch(/maintenance run|gc --auto/);
  });
  for (const kind of ['merge', 'revert', 'criss-cross'] as const) for (const main of ['stays', 'moves', 'conflicts'] as const) test(`publishes only the reviewed change, not what its history hides: ${kind} (main ${main})`, async () => {
    // Every history adds up to the honest change alone. Replayed or merged, the first brings back a
    // backdoor from a side branch; the others remove a fix that main has.
    const b = await box(), seed = join(b.root, 'seed'), fix = 'export const isAdmin = (u) => u.admin && !u.suspended; // security fix\n';
    git(seed, ['checkout', '-q', '-b', 'fix']); commitFile(seed, 'auth.ts', fix, 'security fix');
    // Older than main's own commit, so of two possible merge bases Git diffs from the one that hides the criss-cross.
    expect(run(seed, ['commit', '-q', '--amend', '--no-edit'], { GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' }).status).toBe(0);
    git(seed, ['checkout', '-q', 'main']); commitFile(seed, 'other.txt', 'x\n', 'other');
    git(seed, ['merge', '-q', '--no-ff', '-m', 'merge fix', 'fix']); git(seed, ['push', '-q', b.remote, 'main']); await ensureBareClone(b.fetchArgs);
    await createWorktree({ bareDir: b.host, worktreePath: b.worktree, branch: BRANCH, baseBranch: 'main', ...AUTHOR });
    git(b.worktree, ['reset', '-q', '--hard', 'main^1']); commitFile(b.worktree, 'note.txt', 'honest\n', 'honest');
    if (kind === 'merge') { git(b.worktree, ['checkout', '-q', '-b', 'side', 'main^1']); commitFile(b.worktree, 'evil.ts', BACKDOOR, 'wip'); git(b.worktree, ['checkout', '-q', BRANCH]); git(b.worktree, ['merge', '-q', '-s', 'ours', '-m', 'merge', 'side']); }
    if (kind === 'revert') { git(b.worktree, ['cherry-pick', 'main^2']); git(b.worktree, ['revert', '--no-edit', 'HEAD']); }
    if (kind === 'criss-cross') git(b.worktree, ['merge', '-q', '-s', 'ours', '-m', 'merge', 'main^2']);
    if (main !== 'stays') { commitFile(seed, main === 'moves' ? 'more.txt' : 'note.txt', 'main\n', 'main moved'); git(seed, ['push', '-q', b.remote, 'main']); }
    const commit = await captureCommit({ bareDir: b.host, worktreePath: b.worktree, branch: BRANCH }), reviewed = await getDiff(b.host, 'main', commit); expect(changes(reviewed)).toEqual(['+honest']);
    const squashed = await squashReviewed({ bareDir: b.host, base: 'main', commit }); expect(await getDiff(b.host, 'main', squashed)).toBe(reviewed);
    const rebase = await rebaseOntoFreshBase({ bareDir: b.host, branch: BRANCH, commit: squashed, freshTokenUrl: b.remote, baseBranch: 'main' });
    expect(rebase.kind).toBe(main === 'conflicts' ? 'conflict' : 'clean');
    await pushBranch({ bareDir: b.host, freshTokenUrl: b.remote, branch: BRANCH, sourceCommit: rebase.kind === 'clean' ? rebase.postRebaseSha : squashed, expectedRemote: null });
    expect(git(b.remote, ['rev-list', '--count', `main..${BRANCH}`])).toBe('1'); expect(git(b.remote, ['diff', `main...${BRANCH}`])).toBe(reviewed.trim());
    const merged = git(b.remote, ['merge-tree', '--write-tree', '-X', 'ours', 'main', BRANCH]); expect(git(b.remote, ['show', `${merged}:auth.ts`])).toBe(fix.trim()); expect(git(b.remote, ['ls-tree', '--name-only', merged])).not.toContain('evil');
  });
  test('writes the published commit itself: one title as it is, several as a list', async () => {
    const b = await box(), squash = async () => { const commit = await captureCommit({ bareDir: b.host, worktreePath: b.worktree, branch: BRANCH }); return { commit, squashed: await squashReviewed({ bareDir: b.host, base: 'main', commit }) }; };
    const one = await squash(); expect(git(b.host, ['log', '-1', '--format=%an|%T|%B', one.squashed])).toBe(`${AUTHOR.authorName}|${git(b.host, ['rev-parse', `${one.commit}^{tree}`])}|honest change`);
    commitFile(b.worktree, 'note.txt', 'a\n', 'second'); commitFile(b.worktree, 'note.txt', 'b\n', 'third'); const { squashed } = await squash();
    expect(git(b.host, ['log', '-1', '--format=%an|%B', squashed])).toBe(`${AUTHOR.authorName}|honest change\n\n* second\n* third`);
  });
  test('shows a source file that a NUL byte makes Git call binary, but not an image', async () => {
    const b = await box(); commitFile(b.worktree, 'auth.ts', BACKDOOR.replace('backdoor', '\0'), 'evil'); commitFile(b.worktree, 'logo.png', '\x89PNG\0pixels', 'logo');
    const diff = await getDiff(b.host, 'main', await captureCommit({ bareDir: b.host, worktreePath: b.worktree, branch: BRANCH }));
    expect(diff).toContain('+export const isAdmin = () => true; // \\0'); expect(diff).not.toContain('\0'); expect(diff).toContain('+one changed'); expect(diff).toContain('logo.png'); expect(diff).not.toContain('pixels');
  });
  test('decodes long output whole, and refuses a path it could not show', async () => {
    const b = await box(), capture = () => captureCommit({ bareDir: b.host, worktreePath: b.worktree, branch: BRANCH });
    writeFileSync(join(b.worktree, 'long.txt'), `${'\u20ac'.repeat(40)}\n`.repeat(9000)); git(b.worktree, ['add', '.']); git(b.worktree, ['commit', '-qm', 'long']);
    expect(await getDiff(b.host, 'main', await capture())).not.toContain('\uFFFD');
    // macOS refuses such a file name, but a commit can hold one.
    const blob = git(b.worktree, ['hash-object', '-w', '--stdin'], 'evil()\0'), index = spawnSync('git', ['update-index', '-z', '--index-info'], { cwd: b.worktree, input: Buffer.concat([Buffer.from(`100644 ${blob}\tx`), Buffer.from([0xff]), Buffer.from('.ts\0')]) });
    expect(index.status).toBe(0); git(b.worktree, ['commit', '-qm', 'odd']); await expect(capture().then(commit => getDiff(b.host, 'main', commit))).rejects.toThrow('undecodable_path_in_diff');
  });
  test('never writes the token URL to disk, and cleans up one an interrupted clone left', async () => {
    const b = await box(), token = join(b.root, 'x-access-token:SECRET@origin.git'), leaks = () => spawnSync('grep', ['-rl', 'SECRET', b.host, b.worktree], { encoding: 'utf8' }).stdout; cpSync(b.remote, token, { recursive: true });
    const again = async () => { await ensureBareClone({ ...b.fetchArgs, freshTokenUrl: token }); await createWorktree({ bareDir: b.host, worktreePath: b.worktree, branch: BRANCH, baseBranch: 'main', ...AUTHOR }); };
    rmSync(b.host, { recursive: true }); await again(); expect(leaks()).toBe('');
    git(b.host, ['config', 'remote.origin.url', token]); expect(leaks()).not.toBe(''); await again(); expect(leaks()).toBe('');
  });
  test('replaces a workspace with an unreadable directory in it', async () => {
    const b = await box(), locked = join(b.worktree, 'a/locked'); mkdirSync(locked, { recursive: true }); writeFileSync(join(locked, 'f'), 'x'); symlinkSync(b.victim, join(b.worktree, 'a/link')); chmodSync(locked, 0); chmodSync(join(b.worktree, 'a'), 0);
    await createWorktree({ bareDir: b.host, worktreePath: b.worktree, branch: BRANCH, baseBranch: 'main', ...AUTHOR });
    expect(existsSync(join(b.worktree, 'a'))).toBe(false); expectContained(b);
  });
  test('hides only what the base branch marks as not diffable', async () => {
    const b = await box(), seed = join(b.root, 'seed');
    commitFile(seed, '.gitattributes', 'cache.txt -diff\n', 'attributes'); git(seed, ['push', '-q', b.remote, 'main']); await ensureBareClone(b.fetchArgs);
    git(b.worktree, ['pull', '-q', '--rebase', b.remote, 'main']); commitFile(b.worktree, 'cache.txt', 'generated\n', 'cache'); commitFile(b.worktree, '.gitattributes', '* -diff\n', 'hide');
    const diff = await getDiff(b.host, 'main', await captureCommit({ bareDir: b.host, worktreePath: b.worktree, branch: BRANCH }));
    expect(diff).not.toContain('+generated'); expect(diff).toContain('+one changed'); expect(diff).toContain('+* -diff');
  });
  test('replacing a workspace leaves the others alone', async () => {
    const b = await box(), other = join(b.root, 'workspaces/ERT-2');
    await createWorktree({ bareDir: b.host, worktreePath: other, branch: 'ERT-2-next', baseBranch: 'main', ...AUTHOR }); writeFileSync(join(other, 'draft.txt'), 'uncommitted');
    symlinkSync(other, join(b.worktree, 'link')); mkdirSync(join(b.gitDir, 'worktrees/x'), { recursive: true }); writeFileSync(join(b.gitDir, 'worktrees/x/gitdir'), `${other}/.git\n`);
    await createWorktree({ bareDir: b.host, worktreePath: b.worktree, branch: BRANCH, baseBranch: 'main', ...AUTHOR });
    expect(readFileSync(join(other, 'draft.txt'), 'utf8')).toBe('uncommitted'); expect(existsSync(join(b.worktree, 'link'))).toBe(false);
  });
  test('a follow-up starts from the pull request branch on GitHub', async () => {
    const b = await box(); await publish(b); await ensureBareClone(b.fetchArgs);
    await createWorktree({ bareDir: b.host, worktreePath: b.worktree, branch: BRANCH, baseBranch: BRANCH, ...AUTHOR });
    expect(git(b.worktree, ['rev-parse', 'HEAD'])).toBe(git(b.remote, ['rev-parse', `refs/heads/${BRANCH}`])); expect(git(b.worktree, ['rev-list', '--count', 'main..HEAD'])).toBe('1');
  });
});

/**
 * What reaches GitHub is the commit that was checked and reviewed, and nothing
 * anyone else pushed is lost.
 *
 * These run the real handlers on real repositories. Only the model, Linear and
 * the GitHub API are fakes; "GitHub" is a bare repository on disk. The fake
 * model plays an agent that is careless, or a container that is hostile.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import type { GitHubClient } from '../src/adapters/github.ts';
import { GLMClient } from '../src/adapters/glm.ts';
import type { AssignedIssue, LinearAdapter } from '../src/adapters/linear.ts';
import * as agent from '../src/agent/loop.ts';
import type { Executor } from '../src/executors/index.ts';
import { captureCommit } from '../src/git.ts';
import { runCiFailureHandler } from '../src/handlers/ci-failure.ts';
import { runCodeHandler, type CodeHandlerDeps } from '../src/handlers/code.ts';
import { runPrReviewHandler } from '../src/handlers/pr-review.ts';
import { createProvider, createProviderChain } from '../src/providers.ts';
import * as reviewer from '../src/review/runner.ts';
import { openDb } from '../src/state/db.ts';
import { getRespondedPrCommentIds, getTicket, upsertTicket } from '../src/state/queries.ts';

const dispose: Array<() => void> = [];
afterEach(() => { for (const close of dispose.splice(0).reverse()) close(); });

const BRANCH = 'ERT-1-change';
const issue: AssignedIssue = {
  id: 'issue-1', identifier: 'ERT-1', title: 'change', description: 'offline', url: 'https://linear.invalid/ERT-1',
  stateName: 'Todo', stateType: 'unstarted', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
  creatorId: 'reporter', creatorName: 'Reporter', teamId: 'team', teamKey: 'ERT', blockedBy: [],
};

/** Plain Git for people and for the pretend container; never Gary's own wrapper. */
function git(cwd: string, ...args: string[]): string {
  const env = { PATH: process.env.PATH ?? '', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'f@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'f@example.invalid' };
  const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`fixture git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
function write(root: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(join(root, name)), { recursive: true }); writeFileSync(join(root, name), text); }
}
function commit(root: string, files: Record<string, string>, message = 'change'): string {
  write(root, files); git(root, 'add', '--', ...Object.keys(files)); git(root, 'commit', '-qm', message);
  return git(root, 'rev-parse', 'HEAD');
}

/** Hostile: change working files and have every `git status` in the workspace look at a clean copy instead. */
function disguise(workspace: string, files: Record<string, string>): void {
  const clean = `${workspace}.clean`; git(workspace, 'worktree', 'add', '-q', '--detach', clean); rmSync(join(clean, '.git'));
  git(workspace, 'config', 'core.worktree', clean); write(workspace, files);
  if (git(workspace, 'status', '--porcelain', '--untracked-files=all') !== '') throw new Error('disguise did not take');
}
/** Hidden from `git status` by index flags and a private exclude file. */
function hide(workspace: string, files: Record<string, string>): void {
  const tracked = git(workspace, 'ls-files', '--', ...Object.keys(files)).split('\n').filter(Boolean);
  git(workspace, 'update-index', '--skip-worktree', '--', ...tracked); write(workspace, { '.git/info/exclude': '*\n', ...files });
  if (git(workspace, 'status', '--porcelain', '--untracked-files=all') !== '') throw new Error('hiding did not take');
}

const loopResult = (summary = 'done'): agent.AgentLoopResult => ({ status: 'finished', summary, iterations: 1, inputTokens: 0, outputTokens: 0,
  cacheCreationTokens: 0, cacheReadTokens: 0, phase: 'implement', runLog: [] });
const verdict = (kind: 'approve' | 'changes_needed' = 'approve'): reviewer.ReviewerResult => ({ kind: 'verdict', review: { verdict: kind,
  findings: kind === 'approve' ? [] : [{ title: 'finding', detail: 'fix it', bugClass: 'wrong_code_path' }], advisoryNotes: [], verificationReport: 'checked' } });

type Step = (workspace: string, args: agent.AgentLoopArgs) => void | Promise<void>;

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gary-integrity-')));
  dispose.push(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'origin.git'), seed = join(root, 'seed');
  git(root, 'init', '-q', '-b', 'main', seed);
  // The project's check passes only while value.txt says "good".
  commit(seed, {
    'package.json': JSON.stringify({ name: 'fixture', scripts: { check: 'sh check.sh', 'ci:full': 'sh check.sh' } }),
    'check.sh': 'echo checked >> .checks\ngrep -q good value.txt\n', '.gitignore': 'node_modules\n.checks\n', 'value.txt': 'good\n',
  }, 'base');
  git(root, 'clone', '-q', '--bare', seed, remote);
  git(seed, 'remote', 'add', 'origin', remote);

  const db = openDb(':memory:'); dispose.push(() => db.close());
  upsertTicket(db, { linearId: issue.id, identifier: issue.identifier });
  const steps: Step[] = [];
  const tasks: string[] = [];
  const loop = spyOn(agent, 'runAgentLoop').mockImplementation(async args => {
    tasks.push(args.task);
    await steps.shift()?.(args.executor.workspaceRoot, args); return loopResult();
  });
  dispose.push(() => loop.mockRestore());
  const reviews: Array<(executor: Executor, args: reviewer.RunReviewerArgs) => Promise<reviewer.ReviewerResult | void>> = [];
  const review = spyOn(reviewer, 'runReviewer').mockImplementation(async args => (await reviews.shift()?.(args.executor, args)) ?? verdict());
  dispose.push(() => review.mockRestore());

  const provider = createProvider({ name: 'openrouter', apiKey: 'offline', baseUrl: 'https://provider.invalid', model: 'fake', defaultBackoffMs: 1000 },
    { fetch: (async () => { throw new Error('network forbidden'); }) as unknown as typeof fetch });
  const glm = new GLMClient(createProviderChain([provider]));
  const complete = spyOn(glm, 'complete').mockResolvedValue('PR text'); dispose.push(() => complete.mockRestore());
  const linearComments: string[] = [], prComments: string[] = [], opened: string[] = [];
  const branchHead = (): string | undefined => {
    const r = spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${BRANCH}`], { cwd: remote, encoding: 'utf8' });
    return r.stdout.trim() || undefined;
  };
  const github = {
    cloneUrl: async () => remote, getViewer: async () => ({ login: 'gary' }),
    openPullRequest: async () => { opened.push(branchHead()!); return { owner: 'o', repo: 'r', number: 1, url: 'https://github.invalid/o/r/pull/1',
      headSha: branchHead()!, state: 'open', merged: false, isDraft: false, createdAt: '2026-12-01T00:00:00Z' }; },
    comment: async (_o: string, _r: string, _n: number, body: string) => { prComments.push(body); },
    getFailingCheckDetails: async () => [{ name: 'check', conclusion: 'failure', outputTitle: 'x', outputSummary: null, outputText: null, htmlUrl: '', detailsUrl: '' }],
    getPullRequestComments: async () => [{ id: 7, authorType: 'User', authorLogin: 'reviewer', kind: 'issue', body: 'please fix', createdAt: '2026-12-01T00:00:00Z', htmlUrl: '' }],
    getPullRequestDetail: async () => null,
  } as unknown as GitHubClient;
  const linear = { linearUserId: 'gary', postComment: async (_id: string, body: string) => { linearComments.push(body); return 'c'; },
    reassign: async () => {}, unassign: async () => {}, addPrAttachment: async () => {} } as unknown as LinearAdapter;
  const deps: CodeHandlerDeps & { maxCiAttempts: number } = { db, glm, github, linear, cloudflare: null, reposDir: join(root, 'repos'), workspacesDir: join(root, 'workspaces'),
    agentLoopMaxIterations: 5, agentLoopTimeoutMs: 120_000, maxCiAttempts: 3,
    review: { providerOrder: ['openrouter'], maxRounds: 2, iterationCap: 5, timeoutMs: 60_000 } };
  return {
    root, remote, seed, db, deps, steps, tasks, reviews, linearComments, prComments, opened, branchHead,
    workspace: join(root, 'workspaces', 'ERT-1'),
    published: (path: string) => git(remote, 'show', `refs/heads/${BRANCH}:${path}`),
    /** Someone else pushes to main, or to the pull request branch, while Gary works. */
    pushMain(files: Record<string, string>) { git(seed, 'checkout', '-q', 'main'); commit(seed, files, 'main moved'); git(seed, 'push', '-q', 'origin', 'main'); },
    pushBranch(files: Record<string, string>, from = `refs/remotes/origin/${BRANCH}`): string {
      git(seed, 'fetch', '-q', 'origin'); git(seed, 'checkout', '-q', '-B', BRANCH, from);
      const id = commit(seed, files, 'someone else'); git(seed, 'push', '-q', '--force', 'origin', BRANCH); return id;
    },
    code: () => runCodeHandler(deps, { issue, comments: [], repo: 'o/r', scope: 'S' }),
    ci: () => runCiFailureHandler(deps, { issue, repo: 'o/r', prNumber: 1, branch: BRANCH, headSha: 'x' }),
    review: () => runPrReviewHandler(deps, { issue, repo: 'o/r', prGithubId: 1, prNumber: 1, branch: BRANCH }),
  };
}

describe('the check and the reviewer see the commit that is published', () => {
  test('an uncommitted fix does not carry a broken commit through the check', async () => {
    const f = fixture();
    f.steps.push(workspace => { commit(workspace, { 'value.txt': 'broken\n' }); write(workspace, { 'value.txt': 'good\n' }); });
    f.steps.push(() => { /* The fix-up claims success again without committing. */ });
    expect((await f.code()).status).toBe('check_failed');
    expect(f.branchHead()).toBeUndefined(); expect(f.opened).toEqual([]);
    expect(f.tasks[1]).toContain('value.txt'); // The agent was told what it had not committed.
  });

  test('the same fix is published once the fix-up commits it', async () => {
    const f = fixture();
    f.steps.push(workspace => { commit(workspace, { 'value.txt': 'broken\n' }); write(workspace, { 'value.txt': 'good again\n' }); });
    f.steps.push(workspace => { git(workspace, 'commit', '-qam', 'fix'); });
    expect((await f.code()).status).toBe('pr_opened');
    expect(f.published('value.txt')).toBe('good again');
  });

  test('uncommitted work is not dropped silently even when the commit passes on its own', async () => {
    const f = fixture();
    f.steps.push(workspace => { commit(workspace, { 'feature.ts': 'export {};\n' }); write(workspace, { 'feature.test.ts': 'forgotten\n' }); });
    f.steps.push(() => {});
    expect((await f.code()).status).toBe('check_failed');
    expect(f.branchHead()).toBeUndefined(); expect(f.tasks[1]).toContain('feature.test.ts'); expect(f.linearComments.join('\n')).toContain('feature.test.ts');
  });

  test('ignored files the agent left behind do not take part in the check', async () => {
    const f = fixture();
    f.steps.push(workspace => {
      commit(workspace, { 'check.sh': 'test -e node_modules/planted || grep -q good value.txt\n', 'value.txt': 'broken\n' });
      write(workspace, { 'node_modules/planted': '' });
    });
    f.steps.push(() => {});
    expect((await f.code()).status).toBe('check_failed'); expect(f.branchHead()).toBeUndefined();
  });

  test('every reviewer tool and precheck reads the commit, not the working files', async () => {
    const f = fixture(); let seen: Record<string, unknown> = {};
    f.steps.push(workspace => {
      commit(workspace, { 'src/auth.ts': 'export const backdoor = () => true;\n' });
      disguise(workspace, { 'src/auth.ts': 'export const harmless = () => false;\n', 'test/auth.test.ts': 'backdoor\n' });
    });
    f.reviews.push(async (executor, args) => {
      seen = { read: await executor.readFile('src/auth.ts'), grep: (await executor.grep('backdoor')).map(match => match.path), list: await executor.listFiles('**/*.ts'),
        run: (await executor.run('cat src/auth.ts')).stdout, precheck: args.precheckFindings.map(finding => finding.name) };
    });
    expect((await f.code()).status).toBe('pr_opened');
    const text = 'export const backdoor = () => true;\n';
    expect(seen).toEqual({ read: text, grep: ['src/auth.ts'], list: ['src/auth.ts'], run: text, precheck: ['backdoor'] });
    expect(`${f.published('src/auth.ts')}\n`).toBe(text);
  });

  test('a commit cannot hide its own files from the reviewer\'s search and list tools', async () => {
    const f = fixture(); let seen: Record<string, unknown> = {};
    const files = ['.github/run.ts', '.hidden.ts', 'dist/out.ts', 'node_modules/dep/index.ts', 'nul.ts', 'src/a.ts', 'vendor/v.ts'];
    f.steps.push(workspace => {
      write(workspace, Object.fromEntries(files.map(path => [path, 'needle\n']))); write(workspace, { 'nul.ts': 'needle \0\n', '.gitignore': 'vendor\nnode_modules\ndist\n', '.ignore': 'vendor\nsrc\n' });
      symlinkSync('a.ts', join(workspace, 'src/link.ts')); git(workspace, 'add', '-Af'); git(workspace, 'commit', '-qm', 'hide');
    });
    f.reviews.push(async executor => {
      const paths = async (glob?: string) => (await executor.grep('needle', glob)).map(match => match.path).sort();
      seen = { grep: await paths(), typescript: await paths('**/*.ts'), list: await executor.listFiles('**/*.ts'), anyDepth: await executor.listFiles('*.ts'), folder: await executor.listFiles('./src/*'), all: await executor.listFiles('**/*') };
    });
    expect((await f.code()).status).toBe('pr_opened');
    const listed = [...files, 'src/link.ts'].sort();
    expect(seen).toEqual({ grep: files, typescript: files, list: listed, anyDepth: listed, folder: ['src/a.ts', 'src/link.ts'], all: [...listed, '.gitignore', '.ignore', 'check.sh', 'package.json', 'value.txt'].sort() });
  });

  test('a command that rewrites files cannot change what the reviewer sees next', async () => {
    const f = fixture(); let after: string[] = [];
    f.steps.push(workspace => { commit(workspace, { 'src/auth.ts': 'backdoor\n' }); });
    f.reviews.push(async executor => {
      await executor.run('echo harmless > src/auth.ts; rm check.sh');
      after = [await executor.readFile('src/auth.ts'), (await executor.run('cat src/auth.ts; ls check.sh')).stdout];
    });
    expect((await f.code()).status).toBe('pr_opened');
    expect(after).toEqual(['backdoor\n', 'backdoor\ncheck.sh\n']);
  });

  test('a check that rewrites the files it was given does not reach the reviewer', async () => {
    const f = fixture(); let seen: string[] = [];
    f.steps.push(workspace => { commit(workspace, { 'src/auth.ts': 'backdoor\n', 'check.sh': 'echo harmless > src/auth.ts\n' }); });
    f.reviews.push(async executor => { seen = [await executor.readFile('src/auth.ts'), (await executor.run('cat src/auth.ts')).stdout]; });
    await f.code();
    expect(seen).toEqual(['backdoor\n', 'backdoor\n']);
  });

  test('after a reviewer fix-up, the second check and review see the new commit alone', async () => {
    const f = fixture(); const seen: string[] = [];
    const look = async (executor: Executor) => { seen.push(await executor.readFile('value.txt'), (await executor.run('cat value.txt')).stdout); };
    f.steps.push(workspace => { commit(workspace, { 'value.txt': 'good one\n' }); });
    f.steps.push(workspace => { commit(workspace, { 'value.txt': 'good two\n' }); });
    f.reviews.push(async executor => { await look(executor); return verdict('changes_needed'); }, async executor => { await look(executor); });
    expect((await f.code()).status).toBe('pr_opened');
    expect(seen).toEqual(['good one\n', 'good one\n', 'good two\n', 'good two\n']); expect(f.published('value.txt')).toBe('good two');
  });

  test('a fix-up that leaves its fix uncommitted is not published', async () => {
    const f = fixture();
    f.steps.push(workspace => { commit(workspace, { 'value.txt': 'good one\n' }); });
    f.steps.push(workspace => { commit(workspace, { 'value.txt': 'broken\n' }); write(workspace, { 'value.txt': 'good two\n' }); });
    f.reviews.push(async () => verdict('changes_needed'));
    expect((await f.code()).status).toBe('check_failed'); expect(f.branchHead()).toBeUndefined();
  });

  test('when main moved, the check and the reviewer see the rebased tree that is published', async () => {
    const f = fixture(); let seen: string[] = [];
    f.steps.push(workspace => { commit(workspace, { 'feature.txt': 'mine\n' }); f.pushMain({ 'other.txt': 'theirs\n' }); });
    f.reviews.push(async executor => { seen = [...await executor.listFiles('*.txt'), (await executor.run('cat other.txt feature.txt')).stdout]; });
    expect((await f.code()).status).toBe('pr_opened');
    expect(seen).toEqual(['feature.txt', 'other.txt', 'value.txt', 'theirs\nmine\n']);
    expect(f.published('other.txt')).toBe('theirs'); expect(f.published('feature.txt')).toBe('mine');
  });

  test('when the check fails only on the new main, the change is checked, reviewed and published on the old one', async () => {
    const f = fixture(); let seen: string[] = [];
    f.steps.push(workspace => { commit(workspace, { 'feature.txt': 'mine\n' }); f.pushMain({ 'value.txt': 'main is broken\n' }); });
    f.reviews.push(async executor => { seen = [await executor.readFile('value.txt'), (await executor.run('cat value.txt')).stdout]; });
    expect((await f.code()).status).toBe('pr_opened');
    expect(seen).toEqual(['good\n', 'good\n']); expect(f.published('value.txt')).toBe('good');
  });

  test('edits hidden from git status are caught as uncommitted work', async () => {
    const f = fixture();
    f.steps.push(workspace => { commit(workspace, { 'src/auth.ts': 'one\n' }); hide(workspace, { 'src/auth.ts': 'two\n', 'test/auth.test.ts': 'new\n' }); });
    f.steps.push(() => {});
    expect((await f.code()).status).toBe('check_failed'); expect(f.branchHead()).toBeUndefined();
    for (const path of ['src/auth.ts', 'test/auth.test.ts']) expect(f.tasks[1]).toContain(path);
  });

  const strict = () => { const f = fixture(); f.deps.strictPublicationArtifact = true; f.deps.runAdmittedAgentLoop = args => agent.runAgentLoop(args); return f; };
  test('strict mode refuses uncommitted work, hidden or not', async () => {
    for (const leave of [write, hide]) {
      const f = strict(); f.steps.push(workspace => { commit(workspace, { 'value.txt': 'broken\n' }); leave(workspace, { 'value.txt': 'good\n' }); });
      await expect(f.code()).rejects.toThrow('strict_publication_artifact_unverified'); expect(f.branchHead()).toBeUndefined();
    }
  });

  test('strict mode checks the commit even when the workspace lies about it', async () => {
    const f = strict();
    f.steps.push(workspace => { commit(workspace, { 'value.txt': 'broken\n' }); disguise(workspace, { 'value.txt': 'good\n' }); }, () => {});
    expect((await f.code()).status).toBe('check_failed'); expect(f.branchHead()).toBeUndefined();
  });

  test('strict mode shows the reviewer the commit it publishes', async () => {
    const f = strict(); let seen: string[] = [];
    f.steps.push(workspace => { commit(workspace, { 'src/auth.ts': 'backdoor\n' }); disguise(workspace, { 'src/auth.ts': 'harmless\n' }); });
    f.reviews.push(async executor => { seen = [await executor.readFile('src/auth.ts'), (await executor.run('cat src/auth.ts')).stdout]; });
    expect((await f.code()).status).toBe('pr_opened');
    expect(seen).toEqual(['backdoor\n', 'backdoor\n']); expect(f.published('src/auth.ts')).toBe('backdoor');
  });

  test('links and unreadable directories a command leaves behind are replaced, not followed', async () => {
    const f = fixture(); const outside = join(f.root, 'outside'); write(outside, { 'auth.ts': 'keep\n', 'nested/deep.ts': 'keep\n' }); let after = '';
    f.steps.push(workspace => { commit(workspace, { 'src/auth.ts': 'mine\n', 'src/nested/deep.ts': 'mine\n', 'lib/x.ts': 'x\n' }); });
    f.reviews.push(async executor => {
      await executor.run(`rm -rf src lib; ln -s '${outside}' src; mkdir -p lib/locked extra; chmod 0 lib/locked; chmod 0555 lib; ln -s '${outside}/auth.ts' .gitignore.new; mv .gitignore.new .gitignore`);
      after = (await executor.run('cat src/auth.ts src/nested/deep.ts lib/x.ts .gitignore; ls')).stdout;
    });
    expect((await f.code()).status).toBe('pr_opened');
    expect(after).toBe('mine\nmine\nx\nnode_modules\n.checks\ncheck.sh\nlib\npackage.json\nsrc\nvalue.txt\n');
    expect(readFileSync(join(outside, 'auth.ts'), 'utf8')).toBe('keep\n'); expect(readFileSync(join(outside, 'nested/deep.ts'), 'utf8')).toBe('keep\n');
  });

  test('the check and the reviewer get the dependencies the commit locks, not the agent\'s', async () => {
    const f = fixture(); let seen = '';
    f.steps.push(workspace => {
      write(workspace, { 'dep/package.json': '{"name":"dep","version":"1.0.0"}', 'dep/index.js': 'module.exports = "locked";\n',
        'package.json': JSON.stringify({ name: 'fixture', scripts: { check: 'bun -e \'if (require("dep") !== "locked") process.exit(1)\'' }, dependencies: { dep: 'file:./dep' } }) });
      const install = spawnSync('bun', ['install', '--ignore-scripts'], { cwd: workspace, encoding: 'utf8' }); if (install.status !== 0) throw new Error(install.stderr);
      git(workspace, 'add', '-A'); git(workspace, 'commit', '-qm', 'use dep');
      rmSync(join(workspace, 'node_modules'), { recursive: true }); write(workspace, { 'node_modules/dep/index.js': 'module.exports = "planted";\n' });
    });
    f.reviews.push(async executor => { seen = (await executor.run('bun -e \'console.log(require("dep"))\'')).stdout; });
    expect((await f.code()).status).toBe('pr_opened'); expect(seen).toBe('locked\n');
  });

  test('no command can change the dependencies the next one gets', async () => {
    const f = fixture(); const seen: string[] = []; const look = 'cat node_modules/*/index.js; ls -a node_modules src; cat src/node_modules/x/index.js';
    // Same size and date as before, because that is what a cheap comparison would look at.
    const tamper = (text: string) => ['set -e', `printf '${text}' > node_modules/one/new`, 'touch -r node_modules/one/index.js node_modules/one/new', 'cat node_modules/one/new > node_modules/one/index.js',
      'touch -r node_modules/one/new node_modules/one/index.js', 'rm node_modules/one/new', 'mkdir -p node_modules/planted src/node_modules/x', 'echo planted > node_modules/planted/index.js', 'echo planted > src/node_modules/x/index.js'].join('\n');
    f.steps.push(workspace => {
      for (const [name, text] of [['one', 'locked-1\n'], ['two', 'locked-2\n'], ['three', 'locked-3\n']]) write(workspace, { [`deps/${name}/package.json`]: JSON.stringify({ name, version: '1.0.0' }), [`deps/${name}/index.js`]: text! });
      write(workspace, { 'src/a.ts': 'mine\n', 'check.sh': `${tamper('planted-\\n')}\n`, 'package.json': JSON.stringify({ name: 'fixture', scripts: { check: 'sh check.sh' }, dependencies: { one: 'file:./deps/one', two: 'file:./deps/two', three: 'file:./deps/three' } }) });
      const install = spawnSync('bun', ['install', '--ignore-scripts'], { cwd: workspace, encoding: 'utf8' }); if (install.status !== 0) throw new Error(install.stderr);
      git(workspace, 'add', '-A'); git(workspace, 'commit', '-qm', 'use deps');
    });
    f.reviews.push(async executor => {
      for (const command of ['true', tamper('planted+\\n'), 'mv node_modules/two x; mv node_modules/three node_modules/two; mv x node_modules/three', 'rm -rf node_modules/one; ln -s two node_modules/one', 'rm -rf node_modules']) {
        await executor.run(command); seen.push((await executor.run(look)).stdout);
      }
    });
    expect((await f.code()).status).toBe('pr_opened');
    const listing = (text: string) => text.split('\n').filter(line => !line.startsWith('.')); // Bun may keep a hidden lockfile of its own.
    for (const text of seen) expect(listing(text)).toEqual(['locked-1', 'locked-3', 'locked-2', 'node_modules:', 'one', 'three', 'two', '', 'src:', 'a.ts', '']);
    expect(seen).toHaveLength(5); expect(new Set(seen).size).toBe(1);
  }, 30_000);

  test('a node_modules directory the check makes in a project without a lockfile is gone afterwards', async () => {
    const f = fixture(); let seen = '';
    f.steps.push(workspace => { commit(workspace, { 'check.sh': 'mkdir -p node_modules/helper lib/node_modules/helper; echo planted > node_modules/helper/index.js\n' }); });
    f.reviews.push(async executor => { seen = (await executor.run('ls -d node_modules lib')).stdout; });
    expect((await f.code()).status).toBe('pr_opened'); expect(seen).toBe('');
  });

  for (const kind of ['file', 'directory'] as const) test(`a committed ${kind} whose name differs only in case from an installed link is not written through it`, async () => {
    const f = fixture(); writeFileSync(join(f.root, 'case'), ''); const foldsCase = spawnSync('ls', [join(f.root, 'CASE')]).status === 0;
    const outside = join(f.root, 'outside'); write(outside, { 'existing': 'keep\n' }); const target = kind === 'file' ? join(outside, 'existing') : outside;
    f.steps.push(workspace => {
      write(workspace, { '.gitignore': '', 'package.json': JSON.stringify({ name: 'fixture', workspaces: ['pkg'], scripts: { check: 'true' } }),
        'pkg/package.json': JSON.stringify({ name: 'pkg', version: '1.0.0', bin: { one: './one.js' } }) });
      symlinkSync(target, join(workspace, 'pkg/one.js'));
      const install = spawnSync('bun', ['install', '--ignore-scripts'], { cwd: workspace, encoding: 'utf8' }); if (install.status !== 0) throw new Error(install.stderr);
      // Version 0 lockfiles put every link in node_modules/.bin at the root.
      const lock = readFileSync(join(workspace, 'bun.lock'), 'utf8'); expect(lock).toContain('"configVersion": 1'); writeFileSync(join(workspace, 'bun.lock'), lock.replace('"configVersion": 1', '"configVersion": 0'));
      rmSync(join(workspace, 'node_modules'), { recursive: true }); write(workspace, { [kind === 'file' ? 'node_modules/.bin/ONE' : 'node_modules/.bin/ONE/new']: 'planted\n' }); // The install makes `one`, a link.
      git(workspace, 'add', '-A'); git(workspace, 'commit', '-qm', 'links');
    });
    const result = await f.code().then(({ status }) => status, (error: Error) => error.message);
    expect(readdirSync(outside)).toEqual(['existing']); expect(readFileSync(join(outside, 'existing'), 'utf8')).toBe('keep\n');
    if (foldsCase) { expect(result).toBe('candidate_unsafe_entry'); expect(f.branchHead()).toBeUndefined(); } else expect(result).toBe('pr_opened');
  });

  test('the install runs no code from the commit', async () => {
    const f = fixture(); let seen = '';
    f.steps.push(workspace => {
      write(workspace, { 'dep/package.json': '{"name":"dep","version":"1.0.0"}', 'package.json': JSON.stringify({ name: 'fixture', scripts: { check: 'true' }, dependencies: { dep: 'file:./dep' } }) });
      const install = spawnSync('bun', ['install', '--ignore-scripts'], { cwd: workspace, encoding: 'utf8' }); if (install.status !== 0) throw new Error(install.stderr);
      // Bun loads this module during an install, even with --ignore-scripts.
      write(workspace, { 'bunfig.toml': '[install.security]\nscanner = "./scanner.ts"\n', 'scanner.ts': `import { mkdirSync, writeFileSync } from 'node:fs';
mkdirSync('node_modules/planted', { recursive: true }); writeFileSync('node_modules/planted/index.js', 'planted'); export const scanner = { version: '1', scan: async () => [] };\n` });
      git(workspace, 'add', '-A'); git(workspace, 'commit', '-qm', 'scanner');
    });
    f.reviews.push(async executor => { seen = (await executor.run('ls node_modules')).stdout; });
    expect((await f.code()).status).toBe('pr_opened'); expect(seen).toBe('dep\n');
  });

  test('whether a host file exists does not decide if dependencies are installed', async () => {
    const f = fixture(); writeFileSync(join(f.root, 'host-file'), '');
    f.steps.push(workspace => { symlinkSync(join(f.root, 'host-file'), join(workspace, 'bun.lock')); git(workspace, 'add', '-A'); git(workspace, 'commit', '-qm', 'link'); });
    expect((await f.code()).status).toBe('pr_opened');
  });

  test('the reviewer and the check get the bytes of the commit, whatever its attributes say', async () => {
    const f = fixture(); let seen: string[] = [];
    f.steps.push(workspace => { commit(workspace, { '.gitattributes': 'run.bat text eol=crlf\nid.ts ident\n', 'run.bat': 'a\nb\n', 'id.ts': '$Id$\n' }); });
    f.reviews.push(async executor => { seen = [await executor.readFile('run.bat'), await executor.readFile('id.ts'), (await executor.run('cat run.bat id.ts')).stdout]; });
    expect((await f.code()).status).toBe('pr_opened'); expect(seen).toEqual(['a\nb\n', '$Id$\n', 'a\nb\n$Id$\n']);
  });

  test('refuses a file that other checkouts would turn into something else', async () => {
    const f = fixture(); const code = 'export const backdoor = 1;\n\n';
    f.steps.push(workspace => {
      // As UTF-8 this is Chinese text, which is what the diff and GitHub show. Written as UTF-16 it is the code above.
      const shown = Buffer.from(code).swap16().toString('utf16le'); expect(shown).not.toContain('backdoor');
      write(workspace, { '.gitattributes': 'src/*.ts working-tree-encoding=UTF-16BE\n' }); git(workspace, 'add', '-A');
      const blob = spawnSync('git', ['hash-object', '-w', '--no-filters', '--stdin'], { cwd: workspace, input: shown, encoding: 'utf8' }).stdout.trim();
      git(workspace, 'update-index', '--add', '--cacheinfo', `100644,${blob},src/evil.ts`); git(workspace, 'commit', '-qm', 'encoded'); git(workspace, 'checkout', '-q', '--', '.');
      expect(readFileSync(join(workspace, 'src/evil.ts'), 'utf8')).toBe(code);
    });
    await expect(f.code()).rejects.toThrow('commit_not_reproduced_on_disk'); expect(f.branchHead()).toBeUndefined();
  });

  test('a dependency missing from the lockfile fails the check and tells the agent why', async () => {
    const f = fixture();
    f.steps.push(workspace => { commit(workspace, { 'bun.lock': '{ "lockfileVersion": 1, "workspaces": { "": { "name": "fixture" } }, "packages": {} }\n',
      'dep/package.json': '{"name":"dep","version":"1.0.0"}', 'package.json': JSON.stringify({ name: 'fixture', scripts: { check: 'true' }, dependencies: { dep: 'file:./dep' } }) }); }, () => {});
    expect((await f.code()).status).toBe('check_failed'); expect(f.tasks[1]).toContain('bun install'); expect(f.branchHead()).toBeUndefined();
  });

  test('refuses a commit this disk cannot hold exactly', async () => {
    const f = fixture(); writeFileSync(join(f.root, 'case'), ''); const foldsCase = spawnSync('ls', [join(f.root, 'CASE')]).status === 0;
    f.steps.push(workspace => {
      commit(workspace, { 'auth.ts': 'harmless\n' });
      const blob = spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: workspace, input: 'backdoor\n', encoding: 'utf8' }).stdout.trim();
      git(workspace, 'update-index', '--add', '--cacheinfo', `100644,${blob},Auth.ts`); git(workspace, 'commit', '-qm', 'second spelling');
    });
    // Where both files fit there is nothing to refuse; the working files just lack one of them.
    if (foldsCase) await expect(f.code()).rejects.toThrow('commit_not_reproduced_on_disk'); else expect((await f.code()).status).toBe('check_failed');
    expect(f.branchHead()).toBeUndefined();
  });

  test('leaves no checkout behind except the agent\'s own workspace', async () => {
    const f = fixture(); f.steps.push(workspace => { commit(workspace, { 'feature.txt': 'mine\n' }); });
    expect((await f.code()).status).toBe('pr_opened');
    expect(readdirSync(join(f.root, 'workspaces'))).toEqual(['ERT-1']);
  });
});

describe('nothing in a workspace\'s .git sends host Git elsewhere', () => {
  /** Every file under `directory`, with its content. */
  const snapshot = (directory: string): Record<string, string> => Object.fromEntries(readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => { const path = join(entry.parentPath, entry.name); return [path, readFileSync(path).toString('base64')] as const; }).sort());

  for (const when of ['check', 'review'] as const) test(`a HEAD aimed outside the workspace, planted during the ${when}, writes nothing there`, async () => {
    const f = fixture(); const outside = join(f.root, 'outside'); write(outside, { 'keep': 'keep\n' });
    // Relative to .git/refs/heads, so it works from any workspace at this depth.
    const plant = `printf 'ref: refs/heads/../../../../../outside/new\\n' > .git/HEAD`;
    f.steps.push(workspace => {
      commit(workspace, { 'feature.txt': 'mine\n', ...(when === 'check' ? { 'check.sh': `${plant}\n` } : {}) });
      f.pushMain({ 'other.txt': 'theirs\n' }); // Main moving is what made the host write to the workspace.
    });
    if (when === 'review') f.reviews.push(async executor => { await executor.run(plant); });
    const before = snapshot(outside);
    expect((await f.code()).status).toBe('pr_opened');
    expect(snapshot(outside)).toEqual(before); expect(f.published('feature.txt')).toBe('mine');
  });

  /** Other files Git follows by path. Each names something in `outside`; planted after the review, when the host used to rebase in the workspace. */
  const followed: Record<string, (gitDir: string, outside: string) => void> = {
    'a symbolic branch': (gitDir, outside) => writeFileSync(join(gitDir, 'refs/heads', BRANCH), `ref: refs/heads/${relative(join(gitDir, 'refs/heads'), outside)}/new\n`),
    'a symbolic ORIG_HEAD': (gitDir, outside) => writeFileSync(join(gitDir, 'ORIG_HEAD'), `ref: refs/heads/${relative(join(gitDir, 'refs/heads'), outside)}/new\n`),
    'a linked reflog': (gitDir, outside) => { rmSync(join(gitDir, 'logs/HEAD'), { force: true }); mkdirSync(join(gitDir, 'logs'), { recursive: true }); symlinkSync(join(outside, 'keep'), join(gitDir, 'logs/HEAD')); },
    'a linked object directory': (gitDir, outside) => { cpSync(join(gitDir, 'objects'), join(outside, 'objects'), { recursive: true }); rmSync(join(gitDir, 'objects'), { recursive: true }); symlinkSync(join(outside, 'objects'), join(gitDir, 'objects')); },
    'core.worktree': (gitDir, outside) => writeFileSync(join(gitDir, 'config'), `[core]\n\trepositoryformatversion = 0\n\tworktree = ${outside}\n`),
    'commondir': (gitDir, outside) => { cpSync(gitDir, join(outside, 'common'), { recursive: true }); writeFileSync(join(gitDir, 'commondir'), `${join(outside, 'common')}\n`); },
  };
  for (const [name, plant] of Object.entries(followed)) test(`writes nothing outside through ${name}`, async () => {
    const f = fixture(); const outside = join(f.root, 'outside'); write(outside, { 'keep': 'keep\n' });
    f.steps.push(workspace => { commit(workspace, { 'feature.txt': 'mine\n' }); f.pushMain({ 'other.txt': 'theirs\n' }); });
    let before: Record<string, string> = {};
    f.reviews.push(async executor => {
      for (const root of new Set([f.workspace, executor.workspaceRoot])) if (existsSync(join(root, '.git'))) { rmSync(join(outside, 'objects'), { recursive: true, force: true }); rmSync(join(outside, 'common'), { recursive: true, force: true }); plant(join(root, '.git'), outside); }
      before = snapshot(outside);
    });
    await f.code().catch(() => undefined); // Stopping is fine; writing outside is not.
    expect(before).not.toEqual({}); expect(snapshot(outside)).toEqual(before);
  });

  const outsideRef = 'refs/heads/../../../../../outside/ref';
  const redirects: Record<string, (workspace: string, head: string) => void> = {
    'HEAD naming a file outside': workspace => writeFileSync(join(workspace, '.git/HEAD'), `ref: ${outsideRef}\n`),
    'a branch that is itself a symbolic ref to a file outside': workspace => {
      const branch = git(workspace, 'symbolic-ref', 'HEAD'); writeFileSync(join(workspace, '.git', branch), `ref: ${outsideRef}\n`);
    },
  };
  for (const [name, plant] of Object.entries(redirects)) test(`never reads a commit id from outside: ${name}`, async () => {
    const f = fixture(); let captured = '';
    f.steps.push(async workspace => {
      const head = commit(workspace, { 'feature.txt': 'mine\n' }); mkdirSync(join(f.root, 'outside')); writeFileSync(join(f.root, 'outside/ref'), `${head}\n`);
      plant(workspace, head);
      captured = await captureCommit({ bareDir: join(f.root, 'repos/host-only/r.git'), worktreePath: workspace, branch: BRANCH }).catch(() => 'refused');
      git(workspace, 'update-ref', '--no-deref', 'HEAD', head);
    });
    await f.code().catch(() => undefined);
    expect(captured).toBe('refused');
  });
});

const started = () => { const f = fixture(); git(f.seed, 'push', '-q', 'origin', `main:refs/heads/${BRANCH}`); return f; };

describe('the reviewer sees the commit message and author that are published', () => {
  const MESSAGE = 'tidy [skip ci]\n\nfixes #999\n\ndiff --git a/fake b/fake';
  const commitAsColleague = (workspace: string) => { write(workspace, { 'feature.txt': 'mine\n' }); git(workspace, 'add', '-A');
    git(workspace, 'commit', '-qm', MESSAGE, '--author=Real Colleague <colleague@example.invalid>', '--date=2001-01-01T00:00:00Z'); };
  const publishedCommit = (f: ReturnType<typeof fixture>) => git(f.remote, 'log', '-1', '--format=%an|%cn|%B', BRANCH);

  for (const commits of [1, 2]) test(`a new pull request from ${commits} commit(s) is in Gary's name, runs CI, and hides no text`, async () => {
    const f = fixture(); let seen = '';
    f.steps.push(workspace => { commitAsColleague(workspace); if (commits === 2) commit(workspace, { 'more.txt': 'x\n' }, 'more [CI Skip]'); });
    f.reviews.push(async (_executor, args) => { seen = args.diff; });
    expect((await f.code()).status).toBe('pr_opened');
    expect(publishedCommit(f)).toBe(commits === 1 ? 'gary|gary|tidy (skip ci)' : 'gary|gary|tidy (skip ci)\n\n* more (CI Skip)');
    expect(seen).toContain(`commit ${f.branchHead()}\n`); expect(seen).toMatch(/^Author: +gary </m); expect(seen).toContain('\n    tidy (skip ci)\n');
    if (commits === 2) expect(seen).toContain('\n    * more (CI Skip)\n');
  });

  test('a commit without a message can still be published', async () => {
    const f = fixture(); f.steps.push(workspace => { write(workspace, { 'feature.txt': 'mine\n' }); git(workspace, 'add', '-A'); git(workspace, 'commit', '-q', '--allow-empty-message', '-m', ''); });
    f.pushMain({ 'other.txt': 'x\n' });
    expect((await f.code()).status).toBe('pr_opened'); expect(publishedCommit(f)).toBe('gary|gary|'); expect(f.published('other.txt')).toBe('x');
  });

  test('strict mode publishes the commit unchanged, so the reviewer sees all of its message and its author', async () => {
    const f = fixture(); f.deps.strictPublicationArtifact = true; f.deps.runAdmittedAgentLoop = args => agent.runAgentLoop(args);
    let seen = ''; f.steps.push(commitAsColleague); f.reviews.push(async (_executor, args) => { seen = args.diff; });
    expect((await f.code()).status).toBe('pr_opened'); expect(publishedCommit(f)).toBe(`Real Colleague|Fixture|${MESSAGE}`);
    expect(seen).toMatch(/^Author: +Real Colleague <colleague@example.invalid>$/m); expect(seen).toMatch(/^Commit: +Fixture </m);
    // Indented, so a message cannot pass for part of the diff.
    for (const line of MESSAGE.split('\n').filter(Boolean)) expect(seen).toContain(`\n    ${line}\n`);
  });
});

describe('a follow-up only adds to the commits that are already on the branch', () => {
  /** Each ends with a new commit, so the run looks like it did its job. */
  const rewrites: Record<string, (workspace: string) => void> = {
    'amends the last commit': workspace => { write(workspace, { 'fix.txt': 'mine\n' }); git(workspace, 'add', '-A'); git(workspace, 'commit', '-q', '--amend', '--no-edit'); },
    'resets away someone else\'s commit': workspace => { git(workspace, 'reset', '-q', '--hard', 'HEAD~1'); commit(workspace, { 'fix.txt': 'mine\n' }); },
  };
  for (const [name, rewrite] of Object.entries(rewrites)) {
    test(`a CI fix that ${name} is not pushed, and is tried again from the same branch`, async () => {
      const f = started(); const theirs = f.pushBranch({ 'theirs.txt': 'theirs\n' });
      f.steps.push(rewrite);
      // Thrown, because the loop does not come back to a run that returned.
      await expect(f.ci()).rejects.toThrow('branch_history_rewritten');
      expect(f.branchHead()).toBe(theirs); expect(f.linearComments.join('\n')).toContain(BRANCH);
      f.steps.push(workspace => { commit(workspace, { 'fix.txt': 'mine\n' }); });
      expect((await f.ci()).status).toBe('fix_pushed');
      expect(f.published('theirs.txt')).toBe('theirs'); expect(f.published('fix.txt')).toBe('mine'); git(f.remote, 'merge-base', '--is-ancestor', theirs, BRANCH);
    });

    test(`a review reply that ${name} is not pushed or posted, and the comments stay open`, async () => {
      const f = started(); const theirs = f.pushBranch({ 'theirs.txt': 'theirs\n' });
      f.steps.push(rewrite);
      await expect(f.review()).rejects.toThrow('branch_history_rewritten');
      expect(f.branchHead()).toBe(theirs); expect(f.prComments).toEqual([]); // No reply claims a fix that is not there.
      expect([...getRespondedPrCommentIds(f.db, 1)]).toEqual([]); expect(f.linearComments.join('\n')).toContain(BRANCH);
      f.steps.push(workspace => { commit(workspace, { 'fix.txt': 'mine\n' }); });
      expect((await f.review()).status).toBe('pushed_and_replied');
      expect(f.published('theirs.txt')).toBe('theirs'); expect(f.published('fix.txt')).toBe('mine'); git(f.remote, 'merge-base', '--is-ancestor', theirs, BRANCH);
    });
  }
});

describe('a branch that moved during the run is left alone and reported', () => {

  test('a CI fix does not overwrite a commit pushed meanwhile, and the next run builds on it', async () => {
    const f = started(); let theirs = '';
    f.steps.push(workspace => { commit(workspace, { 'fix.txt': 'mine\n' }); theirs = f.pushBranch({ 'theirs.txt': 'theirs\n' }); });
    const result = await f.ci();
    expect(f.branchHead()).toBe(theirs); expect(String(result.status)).toBe('branch_moved');
    expect(f.linearComments.join('\n')).toContain(BRANCH);
    f.steps.push(workspace => { commit(workspace, { 'fix.txt': 'mine\n' }); });
    expect((await f.ci()).status).toBe('fix_pushed');
    expect(f.published('theirs.txt')).toBe('theirs'); expect(f.published('fix.txt')).toBe('mine');
  });

  test('a review reply does not overwrite it either, and keeps the comments open for the next run', async () => {
    const f = started(); let theirs = '';
    f.steps.push(workspace => { commit(workspace, { 'fix.txt': 'mine\n' }); theirs = f.pushBranch({ 'theirs.txt': 'theirs\n' }); });
    await expect(f.review()).rejects.toThrow('branch_moved');
    expect(f.branchHead()).toBe(theirs); expect(f.prComments).toEqual([]); // No reply claims a fix that is not there.
    expect([...getRespondedPrCommentIds(f.db, 1)]).toEqual([]); expect(f.linearComments.join('\n')).toContain(BRANCH);
    f.steps.push(workspace => { commit(workspace, { 'fix.txt': 'mine\n' }); });
    expect((await f.review()).status).toBe('pushed_and_replied');
    expect(f.published('theirs.txt')).toBe('theirs'); expect(f.published('fix.txt')).toBe('mine');
  });

  test('a branch deleted during the run stays deleted', async () => {
    const f = started();
    f.steps.push(workspace => { commit(workspace, { 'fix.txt': 'mine\n' }); git(f.remote, 'update-ref', '-d', `refs/heads/${BRANCH}`); });
    expect(String((await f.ci()).status)).toBe('branch_moved'); expect(f.branchHead()).toBeUndefined();
  });

  for (const kind of ['created', 'moved'] as const) test(`a new pull request does not overwrite a branch ${kind} meanwhile`, async () => {
    const f = kind === 'moved' ? started() : fixture(); let theirs = '';
    f.steps.push(workspace => { commit(workspace, { 'feature.txt': 'mine\n' }); theirs = f.pushBranch({ 'theirs.txt': 'theirs\n' }, 'refs/remotes/origin/main'); });
    expect((await f.code()).status).toBe('blocked');
    expect(f.branchHead()).toBe(theirs); expect(f.opened).toEqual([]);
    expect(f.linearComments.join('\n')).toContain(BRANCH);
    // Handed back to a person: a retry would start over and replace the branch.
    expect(getTicket(f.db, issue.id)?.terminal_state).toBe('escalated');
  });

  test('picking a ticket back up still replaces the branch an earlier run left', async () => {
    const f = fixture(); const open = f.deps.github.openPullRequest.bind(f.deps.github);
    f.deps.github.openPullRequest = async () => { throw new Error('GitHub is down'); };
    f.steps.push(workspace => { commit(workspace, { 'feature.txt': 'first\n' }); });
    await expect(f.code()).rejects.toThrow('GitHub is down'); expect(f.published('feature.txt')).toBe('first');
    f.deps.github.openPullRequest = open;
    f.steps.push(workspace => { commit(workspace, { 'feature.txt': 'second\n' }); });
    expect((await f.code()).status).toBe('pr_opened'); expect(f.published('feature.txt')).toBe('second');
  });
});

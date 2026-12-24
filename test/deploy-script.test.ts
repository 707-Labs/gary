/** Runs scripts/deploy.sh for real against a throwaway HOME and repository, with
 * launchctl, docker and bun replaced by stubs. Nothing here reaches launchd. */
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadHostStartupConfig } from '../src/host-config.ts';

const ROOT = join(import.meta.dir, '..');
const dispose: Array<() => void> = [];
afterEach(() => { for (const close of dispose.splice(0).reverse()) close(); });

function plistEnv(path: string): Record<string, string> {
  const r = spawnSync('/usr/bin/plutil', ['-extract', 'EnvironmentVariables', 'json', '-o', '-', path], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr || r.stdout);
  return JSON.parse(r.stdout) as Record<string, string>;
}

function machine({ elsewhere = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'gary-deploy-')); dispose.push(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home'), repo = join(root, 'gary'), bin = join(root, 'bin'), calls = join(root, 'calls');
  for (const dir of [join(home, '.bun/bin'), join(home, 'Library/Logs/gary'), join(repo, 'scripts'), bin]) mkdirSync(dir, { recursive: true });
  for (const name of ['deploy.sh', 'com.707labs.gary.plist', 'com.707labs.gary.tickets.plist']) cpSync(join(ROOT, 'scripts', name), join(repo, 'scripts', name));
  const tickets = join(repo, 'scripts/com.707labs.gary.tickets.plist'), template = readFileSync(tickets, 'utf8');
  if (!elsewhere) writeFileSync(tickets, template.replace('<string>/Users/tanner/Developer/gary</string>', `<string>${repo}</string>`));
  const stub = (path: string, body: string) => { writeFileSync(path, `#!/bin/bash\necho "$(basename "$0") $*" >> '${calls}'\n${body}\n`); chmodSync(path, 0o755); };
  stub(join(home, '.bun/bin/bun'), 'exit 0');
  stub(join(bin, 'docker'), `[[ ! -e '${root}/docker-down' ]]`);
  stub(join(bin, 'launchctl'), `case "$1" in
    print) [[ -e '${root}/loaded' ]] ;;
    bootout) rm -f '${root}/loaded' ;;
    bootstrap) [[ ! -e '${root}/bootstrap-fails' ]] || exit 5; touch '${root}/loaded'
      if [[ -e '${root}/crashes' ]]; then echo '{"msg":"fatal"}' >> '${home}/Library/Logs/gary/stderr.log'
      elif [[ ! -e '${root}/hangs' ]]; then echo '{"msg":"gary booted"}' >> '${home}/Library/Logs/gary/stdout.log'; fi ;;
  esac`);
  const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin`, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=f', '-c', 'user.email=f@example.invalid', ...args], { cwd: repo, env, encoding: 'utf8' }).stdout.trim();
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'release');
  const plist = join(home, 'Library/LaunchAgents/com.707labs.gary.plist');
  const deploy = (...args: string[]) => {
    const r = spawnSync('/bin/bash', [join(repo, 'scripts/deploy.sh'), ...args], { env, encoding: 'utf8' });
    return { status: r.status, output: r.stdout + r.stderr };
  };
  /** End the script the way closing the terminal or `kill` does, while it waits for Gary to boot. */
  const interrupt = async (signal: NodeJS.Signals) => {
    writeFileSync(join(root, 'hangs'), '');
    const child = spawn('/bin/bash', [join(repo, 'scripts/deploy.sh'), '--tickets', '--skip-tests'], { env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const closed = new Promise(done => child.on('close', done));
    await new Promise<void>(waiting => { let out = ''; child.stdout.on('data', chunk => { out += chunk; if (out.includes('waiting for boot')) waiting(); }); });
    process.kill(-child.pid!, signal); await closed; rmSync(join(root, 'hangs'));
  };
  return { root, home, plist, deploy, interrupt, head: git('rev-parse', 'HEAD'), calls: () => readFileSync(calls, 'utf8') };
}

describe.skipIf(process.platform !== 'darwin')('scripts/deploy.sh', () => {
  test('--tickets installs a configuration that starts in ticket mode, sandboxed', () => {
    const m = machine(), r = m.deploy('--tickets');
    expect(r.output).toContain('[deploy] done:'); expect(r.status).toBe(0);
    const env = plistEnv(m.plist);
    expect(loadHostStartupConfig(env)).toEqual({ mode: 'legacy' });
    expect(env).toMatchObject({ GARY_EXECUTOR: 'docker', GARY_EXECUTOR_NETWORK: 'none', GARY_ALLOWLISTED_MENTION_USER_IDS: '' });
    expect(env.GARY_EXECUTOR_IMAGE).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(m.calls()).toContain('bun test');
  });
  test('--tickets refuses to install an agent that would run another checkout', () => {
    const m = machine({ elsewhere: true }), r = m.deploy('--tickets');
    expect(r.status).toBe(1); expect(r.output).toContain('refusing: the agent would run /Users/tanner/Developer/gary');
    expect(existsSync(m.plist)).toBe(false); expect(existsSync(join(m.root, 'calls'))).toBe(false);
  });
  test('--tickets ignores standing engineering pins, which that mode rejects', () => {
    const m = machine(); mkdirSync(join(m.home, '.gary/runtime'), { recursive: true }); writeFileSync(join(m.home, '.gary/runtime/standing-engineering.env'), 'x=y\n');
    expect(m.deploy('--tickets').status).toBe(0);
    expect(Object.keys(plistEnv(m.plist)).filter(key => key.includes('STANDING'))).toEqual([]);
  });
  test('--tickets changes nothing when Docker is down', () => {
    const m = machine(); writeFileSync(join(m.root, 'docker-down'), '');
    const r = m.deploy('--tickets', '--skip-tests');
    expect(r.status).toBe(1); expect(r.output).toContain('nothing was changed');
    expect(existsSync(m.plist)).toBe(false); expect(m.calls()).not.toContain('launchctl');
  });
  for (const failure of ['bootstrap-fails', 'crashes'] as const) for (const previous of [true, false]) test(`--tickets undoes itself when the new agent ${failure === 'crashes' ? 'crashes' : 'cannot load'} (${previous ? 'replacing the canary' : 'first install'})`, () => {
    const m = machine(); if (previous) expect(m.deploy('--skip-tests').status).toBe(0);
    const before = previous ? readFileSync(m.plist, 'utf8') : null;
    writeFileSync(join(m.root, failure), '');
    const r = m.deploy('--tickets', '--skip-tests');
    expect(r.status).not.toBe(0); expect(r.output).toContain('Gary is stopped');
    expect(existsSync(join(m.root, 'loaded'))).toBe(false);
    expect(existsSync(m.plist) ? readFileSync(m.plist, 'utf8') : null).toBe(before);
    expect(readdirSync(join(m.home, 'Library/LaunchAgents')).filter(name => name !== 'com.707labs.gary.plist')).toEqual([]);
  });
  for (const signal of ['SIGHUP', 'SIGTERM', 'SIGINT'] as const) test(`--tickets undoes itself when interrupted by ${signal}`, async () => {
    const m = machine(); expect(m.deploy('--skip-tests').status).toBe(0); const canary = readFileSync(m.plist, 'utf8');
    await m.interrupt(signal);
    expect(existsSync(join(m.root, 'loaded'))).toBe(false); expect(readFileSync(m.plist, 'utf8')).toBe(canary); expect(existsSync(`${m.plist}.previous`)).toBe(false);
  });
  test('--tickets still knows the previous agent after a deploy that never got to undo itself', async () => {
    const m = machine(); expect(m.deploy('--skip-tests').status).toBe(0); const canary = readFileSync(m.plist, 'utf8');
    await m.interrupt('SIGKILL'); expect(readFileSync(m.plist, 'utf8')).not.toBe(canary);
    writeFileSync(join(m.root, 'bootstrap-fails'), ''); expect(m.deploy('--tickets', '--skip-tests').status).not.toBe(0);
    expect(readFileSync(m.plist, 'utf8')).toBe(canary);
  });
  test('the default still deploys the release-pinned canary', () => {
    const m = machine(), r = m.deploy('--skip-tests');
    expect(r.status).toBe(0); expect(m.calls()).not.toContain('bun test'); expect(m.calls()).not.toContain('docker');
    const env = plistEnv(m.plist);
    expect(env).toMatchObject({ GARY_RUNTIME_MODE: 'hermes-canary', GARY_CONVERSATION_RUNTIME_RELEASE: m.head });
    expect(loadHostStartupConfig(env).mode).toBe('hermes-canary');
  });
  test('unknown flags are refused before anything runs', () => {
    const m = machine(); expect(m.deploy('--ticket').status).toBe(2); expect(existsSync(m.plist)).toBe(false);
  });
});

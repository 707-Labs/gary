/** Leftover containers, against a stub `docker` that keeps its containers in a file. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discardCandidate } from '../src/candidate.ts';
import { ExecutorCleanupGuard } from '../src/executors/cleanup-guard.ts';
import { removeWorkspaceContainers } from '../src/executors/docker.ts';
import { releaseWorkspace } from '../src/executors/factory.ts';

const saved = { PATH: process.env.PATH, GARY_EXECUTOR: process.env.GARY_EXECUTOR };
let root: string, dockerBinary: string, workspace: string;
const running = (...rows: string[][]) => writeFileSync(join(root, 'containers'), rows.map(row => `${row.join('\t')}\n`).join(''));
const left = () => readFileSync(join(root, 'containers'), 'utf8').split('\n').filter(Boolean).map(row => row.split('\t')[0]);
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'gary-containers-')); dockerBinary = join(root, 'docker'); workspace = '/gary/workspaces/ERT-1';
  writeFileSync(dockerBinary, `#!/bin/bash
cd '${root}'; case "$1" in
  ps) [[ ! -e down ]] || { echo 'Cannot connect to the Docker daemon' >&2; exit 1; }; [[ "$*" == *--all*--no-trunc* ]] && cat containers ;;
  rm) [[ ! -e stuck ]] || exit 1; grep -v "^$3" containers > next; mv next containers ;;
esac\n`); chmodSync(dockerBinary, 0o755); running();
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });

test('removes every executor container on the workspace and leaves the rest', async () => {
  running(['a', 'gary-exec-1-x', `gary-bun-cache,${workspace}`], ['b', 'gary-exec-1-y', `/host_mnt${workspace}`], ['c', 'gary-exec-2-z', '/gary/workspaces/ERT-10'],
    ['d', 'gary-exec-2-w', `${workspace}-answer`], ['e', 'postgres', 'pgdata']);
  await removeWorkspaceContainers(workspace, { dockerBinary }); expect(left()).toEqual(['c', 'd', 'e']);
});
test('stops when it cannot be sure: Docker is down, removal fails, or the container is not Gary\'s', async () => {
  running(['a', 'gary-exec-1-x', workspace]);
  writeFileSync(join(root, 'stuck'), ''); await expect(removeWorkspaceContainers(workspace, { dockerBinary })).rejects.toThrow('workspace_container_cleanup_failed');
  writeFileSync(join(root, 'down'), ''); await expect(removeWorkspaceContainers(workspace, { dockerBinary })).rejects.toThrow('Cannot connect');
  rmSync(join(root, 'down')); running(['m', 'my-debugging', workspace]); await expect(removeWorkspaceContainers(workspace, { dockerBinary })).rejects.toThrow('workspace_mounted_by_another_container');
  expect(left()).toEqual(['m']);
});
test('deletes the checkouts used for check and review only once no container of an earlier run can write to them', async () => {
  process.env.PATH = `${root}:${saved.PATH}`; process.env.GARY_EXECUTOR = 'docker'; workspace = join(root, 'ERT-1');
  const checkouts = ['source', 'deps', 'run'].map(name => `${workspace}.${name}`); for (const path of checkouts) mkdirSync(path);
  running(['a', 'gary-exec-1-x', `${workspace}.run`], ['b', 'gary-exec-1-y', `${workspace}.source`], ['c', 'gary-exec-2-z', join(root, 'ERT-10.run')]);
  // A container that is still there could swap a directory for a link while the host deletes it.
  writeFileSync(join(root, 'stuck'), ''); await expect(discardCandidate(workspace, new ExecutorCleanupGuard())).rejects.toThrow('workspace_container_cleanup_failed');
  expect(checkouts.filter(path => !existsSync(path))).toEqual([]);
  rmSync(join(root, 'stuck')); await discardCandidate(workspace, new ExecutorCleanupGuard());
  expect(left()).toEqual(['c']); expect(checkouts.filter(path => existsSync(path))).toEqual([]);
});
test('only the Docker executor needs Docker', async () => {
  process.env.PATH = `${root}:${saved.PATH}`; writeFileSync(join(root, 'down'), '');
  process.env.GARY_EXECUTOR = 'local'; await releaseWorkspace(workspace);
  process.env.GARY_EXECUTOR = 'docker'; await expect(releaseWorkspace(workspace)).rejects.toThrow('workspace_container_cleanup_failed');
});

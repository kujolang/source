import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { findBareRepositories } from '../src/git.js';

const execFileAsync = promisify(execFile);

test('Git replication mirrors repositories, advances branches and respects deletion policy', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'source-replication-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'source');
  const targetRoot = path.join(root, 'target');
  const repo = path.join(sourceRoot, 'orgs', 'O1', 'projects', 'P1', 'repos', 'R1.git');
  const work = path.join(root, 'work');
  await mkdir(path.dirname(repo), { recursive: true });
  execFileSync('git', ['init', '--bare', repo], { stdio: 'ignore' });
  execFileSync('git', ['init', '-b', 'main', work], { stdio: 'ignore' });
  execFileSync('git', ['-C', work, 'config', 'user.email', 'replication@test.invalid']);
  execFileSync('git', ['-C', work, 'config', 'user.name', 'Replication Test']);
  await writeFile(path.join(work, 'README.md'), 'one\n');
  execFileSync('git', ['-C', work, 'add', 'README.md']);
  execFileSync('git', ['-C', work, 'commit', '-m', 'one'], { stdio: 'ignore' });
  execFileSync('git', ['-C', work, 'remote', 'add', 'origin', repo]);
  execFileSync('git', ['-C', work, 'push', 'origin', 'main'], { stdio: 'ignore' });

  const run = (...flags) => execFileAsync(process.execPath, ['scripts/replicate-git.js', '--source-root', sourceRoot, '--target-root', targetRoot, '--concurrency', '2', ...flags], { cwd: process.cwd() });
  const mirrored = path.join(targetRoot, 'orgs/O1/projects/P1/repos/R1.git');
  const resolveRef = (repository, ref = 'refs/heads/main') => execFileSync('git', ['--git-dir', repository, 'rev-parse', ref], { encoding: 'utf8' }).trim();
  const first = JSON.parse((await run()).stdout);
  assert.equal(first.repositories.length, 1);
  const original = resolveRef(repo);
  assert.equal(resolveRef(mirrored), original);
  const second = JSON.parse((await run()).stdout);
  assert.equal(second.repositories[0].status, 'replicated');
  execFileSync('git', ['-C', work, 'commit', '--allow-empty', '-m', 'two'], { stdio: 'ignore' });
  execFileSync('git', ['-C', work, 'push', 'origin', 'main'], { stdio: 'ignore' });
  execFileSync('git', ['--git-dir', mirrored, 'update-ref', 'refs/heads/peer-only', original]);
  await assert.rejects(run(), /REPLICATION_CONFLICT|target-only ref would be deleted/);
  assert.equal(resolveRef(mirrored), original);
  await run('--allow-deletions');
  const advanced = resolveRef(repo);
  assert.notEqual(advanced, original);
  assert.equal(resolveRef(mirrored), advanced);
  assert.equal(execFileSync('git', ['--git-dir', mirrored, 'for-each-ref', '--format=%(refname)', 'refs/heads'], { encoding: 'utf8' }).trim(), 'refs/heads/main');
  execFileSync('git', ['--git-dir', repo, 'update-ref', 'refs/heads/main', original]);
  await assert.rejects(run(), /peer histories diverge|rewrites target history/);
  assert.equal(resolveRef(mirrored), advanced);
  await run('--force');
  assert.equal(resolveRef(mirrored), original);
  execFileSync('git', ['--git-dir', mirrored, 'update-ref', 'refs/heads/topic/child', original]);
  execFileSync('git', ['--git-dir', repo, 'update-ref', 'refs/heads/topic', original]);
  await run('--allow-deletions');
  assert.equal(resolveRef(mirrored, 'refs/heads/topic'), original);
});

test('Git replication requires distinct physical roots', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'source-replication-root-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  const alias = path.join(root, 'alias');
  await mkdir(source);
  await symlink(source, alias, 'dir');
  await assert.rejects(execFileAsync(process.execPath, ['scripts/replicate-git.js', '--source-root', source, '--target-root', alias]), /roots must be distinct and non-nested/);
});

test('repository discovery reports unreadable subtrees instead of returning a partial inventory', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'source-repository-inventory-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const unreadable = path.join(root, 'unavailable');
  await mkdir(unreadable);
  await mkdir(path.join(root, 'R1.git'));
  const read = fs.promises.readdir;
  t.mock.method(fs.promises, 'readdir', async (directory, options) => {
    if (directory === unreadable) throw Object.assign(new Error('inventory unavailable'), { code: 'EACCES' });
    return read(directory, options);
  });
  await assert.rejects(findBareRepositories(root), { code: 'EACCES' });
});

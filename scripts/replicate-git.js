#!/usr/bin/env node

// Bounded, resumable Git object/ref replication between two Source Git roots.
// Git remains the replication protocol and each repository can be retried
// independently after a peer outage.

import { access, mkdir, realpath } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mapConcurrent } from '../src/concurrency.js';
import { findBareRepositories } from '../src/git.js';

const execFileAsync = promisify(execFile);

function flag(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function bounded(value, fallback, min, max) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.trunc(number))) : fallback;
}

async function listRefs(repository, timeoutMs) {
  const { stdout } = await execFileAsync('git', ['--git-dir', repository, 'for-each-ref', '--format=%(refname) %(objectname)'], { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 });
  return new Map(String(stdout).split('\n').filter(Boolean).map((line) => {
    const separator = line.indexOf(' ');
    return [line.slice(0, separator), line.slice(separator + 1)];
  }));
}

async function isAncestor(repository, ancestor, descendant, timeoutMs) {
  try {
    await execFileAsync('git', ['--no-replace-objects', '--git-dir', repository, 'merge-base', '--is-ancestor', ancestor, descendant], { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 });
    return true;
  } catch (error) {
    if (error.code === 1) return false;
    throw error;
  }
}

async function planRefUpdates(sourceRefs, targetRefs, destination, timeoutMs, { force, allowDeletions }) {
  const conflicts = [];
  const updates = [];
  const deletions = new Map();
  for (const [ref, targetHash] of targetRefs) {
    const sourceHash = sourceRefs.get(ref);
    if (!sourceHash) {
      if (!allowDeletions && !force) conflicts.push(`${ref}: target-only ref would be deleted`);
      else deletions.set(ref, targetHash);
      continue;
    }
    if (sourceHash === targetHash) continue;
    if (force || (ref.startsWith('refs/heads/') && await isAncestor(destination, targetHash, sourceHash, timeoutMs))) {
      updates.push(`update ${ref} ${sourceHash} ${targetHash}`);
    } else {
      conflicts.push(`${ref}: peer histories diverge or source rewrites target history`);
    }
  }
  if (conflicts.length) {
    const error = new Error(`replication refused ${conflicts.length} conflicting ref(s): ${conflicts.slice(0, 5).join('; ')}`);
    error.code = 'REPLICATION_CONFLICT';
    throw error;
  }
  const sourcePrefixes = new Set();
  const refPrefixes = (ref) => {
    const parts = ref.split('/');
    return parts.slice(1, -1).map((_, index) => parts.slice(0, index + 2).join('/'));
  };
  for (const [ref, hash] of sourceRefs) {
    for (const prefix of refPrefixes(ref)) sourcePrefixes.add(prefix);
    if (!targetRefs.has(ref)) updates.push(`create ${ref} ${hash}`);
  }
  const namespaceDeletions = [];
  for (const [ref, hash] of deletions) {
    const command = `delete ${ref} ${hash}`;
    if (sourcePrefixes.has(ref) || refPrefixes(ref).some((prefix) => sourceRefs.has(prefix))) namespaceDeletions.push(command);
    else updates.push(command);
  }
  return { updates, namespaceDeletions };
}

function gitWithInput(repository, args, lines, timeoutMs) {
  const command = execFileAsync('git', ['--no-replace-objects', '--git-dir', repository, ...args], { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 });
  // The child result supplies the diagnostics if Git exits before consuming stdin.
  command.child.stdin.on('error', () => {});
  command.child.stdin.end(lines.join('\n') + '\n');
  return command;
}

function relativeRepoPath(root, repo) {
  const relative = path.relative(path.resolve(root), path.resolve(repo));
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('repository is outside source root');
  return relative;
}

async function ensureMirror(destination, source, timeoutMs, options) {
  const parent = path.dirname(destination);
  await mkdir(parent, { recursive: true });
  if (await realpath(parent) !== parent) throw new Error('mirror repository parent must not resolve through a symlink');
  try {
    if (await realpath(destination) !== destination) throw new Error('mirror repository must not resolve through a symlink');
    await access(path.join(destination, 'HEAD'), fsConstants.R_OK);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await execFileAsync('git', ['init', '--bare', destination], { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 });
  }
  let remoteUrl;
  try {
    ({ stdout: remoteUrl } = await execFileAsync('git', ['--git-dir', destination, 'config', '--get', 'remote.source.url'], { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }));
  } catch (error) {
    if (error.code !== 1) throw error;
  }
  if (remoteUrl === undefined) {
    await execFileAsync('git', ['--git-dir', destination, 'remote', 'add', '--mirror=fetch', 'source', source], { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 });
  } else if (remoteUrl.trimEnd() !== source) {
    await execFileAsync('git', ['--git-dir', destination, 'remote', 'set-url', 'source', source], { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 });
  }
  const [sourceRefs, targetRefs] = await Promise.all([listRefs(source, timeoutMs), listRefs(destination, timeoutMs)]);
  const objects = [...new Set([...sourceRefs].filter(([ref, hash]) => targetRefs.get(ref) !== hash).map(([, hash]) => hash))];
  if (objects.length) {
    // Fetch the recorded object IDs without updating refs or FETCH_HEAD. The
    // ancestry check needs the new commits in the target object database.
    await gitWithInput(destination, ['-c', 'fetch.fsckObjects=true', 'fetch', '--no-auto-gc', '--no-write-fetch-head', '--no-tags', '--refmap=', '--stdin', source], objects, timeoutMs);
  }
  const { updates, namespaceDeletions } = await planRefUpdates(sourceRefs, targetRefs, destination, timeoutMs, options);
  await execFileAsync('git', ['--no-replace-objects', '--git-dir', destination, 'fsck', '--full', '--no-reflogs', '--no-dangling'], { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 });
  // Git cannot delete a ref and create a conflicting parent or child ref in
  // one transaction. The deletions here were explicitly authorized, and
  // each phase checks the sampled peer state so retries can safely resume.
  for (const commands of [namespaceDeletions, updates]) {
    if (!commands.length) continue;
    // Every changed ref is conditional on the original target state. A peer
    // write during fetch or validation aborts this repository's transaction.
    await gitWithInput(destination, ['update-ref', '--no-deref', '--stdin'], ['start', ...commands, 'prepare', 'commit'], timeoutMs);
  }
}

function assertDistinctRoots(source, target) {
  const contains = (root, child) => root === child || child.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
  if (contains(source, target) || contains(target, source)) {
    throw new Error('source and target Git roots must be distinct and non-nested');
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || !flag(args, '--source-root') || !flag(args, '--target-root')) {
    process.stdout.write('Usage: node scripts/replicate-git.js --source-root <git-root> --target-root <git-root> [--concurrency N] [--timeout-ms N]\n');
    return;
  }
  const sourcePath = path.resolve(flag(args, '--source-root'));
  const targetPath = path.resolve(flag(args, '--target-root'));
  assertDistinctRoots(sourcePath, targetPath);
  const concurrency = bounded(flag(args, '--concurrency'), 4, 1, 64);
  const timeoutMs = bounded(flag(args, '--timeout-ms'), 10 * 60_000, 1_000, 60 * 60_000);
  const options = { force: args.includes('--force'), allowDeletions: args.includes('--allow-deletions') };
  const sourceRoot = await realpath(sourcePath);
  assertDistinctRoots(sourceRoot, targetPath);
  await mkdir(targetPath, { recursive: true });
  const targetRoot = await realpath(targetPath);
  assertDistinctRoots(sourceRoot, targetRoot);
  const repositories = await findBareRepositories(sourceRoot);
  const results = await mapConcurrent(repositories, concurrency, async (source) => {
    const relative = relativeRepoPath(sourceRoot, source);
    await ensureMirror(path.join(targetRoot, relative), source, timeoutMs, options);
    return { repository: relative, status: 'replicated' };
  });
  process.stdout.write(`${JSON.stringify({ status: 'replicated', sourceRoot: sourcePath, targetRoot: targetPath, repositories: results, concurrency }, null, 2)}\n`);
}

main().catch((error) => {
  process.stderr.write(`error: ${error.message}\n`);
  process.exitCode = 1;
});

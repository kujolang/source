// Source — Git integration.
//
// Git remains authoritative for source. Source invokes the `git` CLI for
// bare-repo storage, clone/fetch/push, ref inspection, and canonical-state
// updates. No packfile/network behavior is reimplemented.

import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Operations must see the complete inventory or fail. Dirent checks skip
// symlinks and stop traversal at each repository's object database.
export async function findBareRepositories(root) {
  const repositories = [];
  async function visit(current) {
    for (const entry of await fs.promises.readdir(current, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const full = path.join(current, entry.name);
      if (entry.name.endsWith('.git')) repositories.push(full);
      else await visit(full);
    }
  }
  await visit(path.resolve(root));
  return repositories.sort();
}

// Server operations use repository-local Git state and explicit TLS trust
// inputs without inheriting mutable Git selectors, hooks or credentials.
export function sourceGitEnvironment() {
  const env = {};
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'SYSTEMROOT', 'SSL_CERT_FILE', 'SSL_CERT_DIR']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
}

// execFile prevents shell expansion; revision validation also prevents Git
// from interpreting caller-controlled revisions as options (for example --output).
function validateRevision(value) {
  if (typeof value !== 'string' || !value || value.startsWith('-') || value.includes('\0') || value.length > 4096) {
    throw new Error('invalid Git revision');
  }
}

// Object IDs must identify original stored bytes, never mutable replacement refs.
function run(args, opts = {}) {
  return execFileSync('git', ['--no-replace-objects', ...args], {
    encoding: 'utf8',
    env: sourceGitEnvironment(),
    timeout: 60_000,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    ...opts,
  }).trim();
}

const execFileAsync = promisify(execFile);

async function runAsync(args, opts = {}) {
  const { trim = true, ...execOptions } = opts;
  const { stdout } = await execFileAsync('git', ['--no-replace-objects', ...args], {
    encoding: 'utf8',
    env: sourceGitEnvironment(),
    timeout: 60_000,
    maxBuffer: 32 * 1024 * 1024,
    ...execOptions,
  });
  return trim ? String(stdout || '').trim() : String(stdout || '');
}

const diffLimits = { maxBuffer: 32 * 1024 * 1024, timeout: 120_000 };

function validateDiffRevisions(base, head) {
  if (base) validateRevision(base);
  validateRevision(head);
}

function diffArgs(base, head, mode) {
  return ['diff', ...mode, '--no-renames', '--no-ext-diff', '--no-textconv', base, head, '--'];
}

function emptyTree(format) {
  return createHash(format).update('tree 0\0').digest('hex');
}

function diffError(cause) {
  return new Error('Git diff failed; check the repository, revisions and diff size', { cause });
}

export class GitRepo {
  constructor(barePath) {
    this.barePath = barePath;
  }

  // Initialize a bare repository (synchronous).
  init(defaultBranch = 'main') {
    fs.mkdirSync(this.barePath, { recursive: true });
    run(['init', '--bare', '--initial-branch', defaultBranch, this.barePath]);
    return this;
  }

  // Resolve a ref to a commit hash (empty string if unborn).
  revParse(ref) {
    validateRevision(ref);
    try {
      return run(['rev-parse', ref], { cwd: this.barePath });
    } catch {
      return '';
    }
  }

  defaultBranch() {
    try {
      return run(['symbolic-ref', '--short', 'HEAD'], { cwd: this.barePath });
    } catch {
      return 'main';
    }
  }

  // List refs (branches) as {name, hash}.
  listBranches() {
    const out = run(['for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads'], {
      cwd: this.barePath,
    });
    if (!out) return [];
    return out.split('\n').map((line) => {
      const [name, hash] = line.split(' ');
      return { name, hash };
    });
  }

  // Does `ancestor` exist and is it an ancestor of `descendant`?
  isAncestor(ancestor, descendant) {
    validateRevision(ancestor);
    validateRevision(descendant);
    try {
      run(['merge-base', '--is-ancestor', ancestor, descendant], { cwd: this.barePath });
      return true;
    } catch {
      return false;
    }
  }

  // Fast-forward the default branch to `head` only if `base` is an ancestor of
  // the current default branch tip (TOCTOU guard). Returns {ok, reason}.
  fastForward(base, head, branch) {
    const tip = this.revParse(branch);
    if (!tip) {
      // Unborn branch: create it at head.
      try { run(['update-ref', `refs/heads/${branch}`, head, '0'.repeat(head.length)], { cwd: this.barePath }); }
      catch { return { ok: false, reason: 'canonical ref changed concurrently' }; }
      return { ok: true, reason: 'created' };
    }
    if (tip === head) return { ok: true, reason: 'already canonical' };
    if (!this.isAncestor(base, tip)) {
      return { ok: false, reason: 'non-fast-forward: base is not an ancestor of current tip' };
    }
    if (!this.isAncestor(tip, head)) {
      return { ok: false, reason: 'head does not descend from current tip' };
    }
    try { run(['update-ref', `refs/heads/${branch}`, head, tip], { cwd: this.barePath }); }
    catch { return { ok: false, reason: 'canonical ref changed concurrently' }; }
    return { ok: true, reason: 'fast-forwarded' };
  }

  // Does a commit exist in this repo?
  hasCommit(hash) {
    validateRevision(hash);
    try {
      run(['cat-file', '-e', `${hash}^{commit}`], { cwd: this.barePath });
      return true;
    } catch {
      return false;
    }
  }

  // Diff stat between two commits (or empty tree).
  diffStat(base, head) {
    if (base) validateRevision(base);
    validateRevision(head);
    const args = ['diff', '--stat', '--no-renames', '--no-ext-diff', '--no-textconv'];
    if (base) args.push(base, head);
    else args.push(head);
    try {
      return run(args, { cwd: this.barePath });
    } catch {
      return '';
    }
  }

  // Full diff between two commits or against the empty tree.
  diff(base, head) {
    return this._diff(base, head, []);
  }

  _diff(base, head, mode) {
    validateDiffRevisions(base, head);
    const options = { ...diffLimits, cwd: this.barePath };
    try {
      const from = base || emptyTree(run(['rev-parse', '--show-object-format'], options));
      return run(diffArgs(from, head, mode), options);
    } catch (error) {
      throw diffError(error);
    }
  }

  // List changed files between base and head.
  changedFiles(base, head) {
    const out = this._diff(base, head, ['--name-status']);
    return out ? out.split('\n') : [];
  }

  // Async counterparts are used by HTTP-facing service paths so Git work does
  // not block the Node event loop. Synchronous methods remain for the CLI and
  // compatibility with the pure application-service tests.
  async revParseAsync(ref) {
    validateRevision(ref);
    try { return await runAsync(['rev-parse', ref], { cwd: this.barePath }); } catch { return ''; }
  }

  async resolveBrowseCommitAsync(ref) {
    validateRevision(ref);
    if (!/^[A-Za-z0-9._/@-]{1,200}$/.test(ref)) throw new Error('invalid Git ref');
    try {
      return await runAsync(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], { cwd: this.barePath });
    } catch (error) {
      if (error.code === 1) return '';
      throw error;
    }
  }

  async listBranchesAsync() {
    try {
      const out = await runAsync(['for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads'], { cwd: this.barePath });
      if (!out) return [];
      return out.split('\n').map((line) => {
        const [name, hash] = line.split(' ');
        return { name, hash };
      });
    } catch {
      return [];
    }
  }

  async defaultBranchAsync() {
    try { return await runAsync(['symbolic-ref', '--short', 'HEAD'], { cwd: this.barePath }); } catch { return 'main'; }
  }

  async hasCommitAsync(hash) {
    validateRevision(hash);
    try { await runAsync(['cat-file', '-e', `${hash}^{commit}`], { cwd: this.barePath }); return true; } catch { return false; }
  }

  async showFileAsync(ref, filePath, { maxBytes } = {}) {
    validateRevision(ref);
    if (typeof ref !== 'string' || !/^[A-Za-z0-9._/@-]{1,200}$/.test(ref)) throw new Error('invalid Git ref');
    if (typeof filePath !== 'string' || filePath.includes('..') || filePath.startsWith('/') || filePath.includes(':')) throw new Error('invalid repository file path');
    const options = { cwd: this.barePath, trim: false };
    if (maxBytes !== undefined) options.maxBuffer = maxBytes;
    return runAsync(['show', `${ref}:${filePath}`], options);
  }

  async readBlobPreviewAsync(ref, filePath, maxBytes) {
    validateRevision(ref);
    if (!/^[A-Za-z0-9._/@-]{1,200}$/.test(ref)) throw new Error('invalid Git ref');
    if (typeof filePath !== 'string' || filePath.includes('\0') || filePath.split('/').some(part => !part || part === '.' || part === '..')) {
      throw new Error('invalid repository file path');
    }
    try {
      const { stdout } = await execFileAsync('git', ['--no-replace-objects', 'cat-file', 'blob', `${ref}:${filePath}`], {
        cwd: this.barePath, env: sourceGitEnvironment(), encoding: 'buffer', timeout: 60_000, maxBuffer: maxBytes,
      });
      return { kind: 'blob', bytes: stdout };
    } catch (error) {
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return { kind: 'oversized' };
      if (error.code === 128) return { kind: 'missing' };
      throw error;
    }
  }

  async listCommitsAsync(ref = 'HEAD', limit = 50) {
    validateRevision(ref);
    if (typeof ref !== 'string' || !/^[A-Za-z0-9._/@-]{1,200}$/.test(ref)) throw new Error('invalid Git ref');
    const safeLimit = Math.min(100, Math.max(1, Math.trunc(Number(limit) || 50)));
    try {
      const out = await runAsync(
        ['log', '-z', `-${safeLimit}`, '--date=iso-strict', '--format=%H%x00%an%x00%ad%x00%s', ref, '--'],
        { cwd: this.barePath, trim: false },
      );
      if (!out) return [];
      const fields = out.split('\0');
      if (fields.pop() !== '' || fields.length % 4 !== 0) return [];
      const commits = [];
      for (let i = 0; i < fields.length; i += 4) {
        const [hash, author, date, subject] = fields.slice(i, i + 4);
        commits.push({ hash, author, date, subject });
      }
      return commits;
    } catch {
      return [];
    }
  }

  async listTreeAsync(ref = 'HEAD', directory = '') {
    validateRevision(ref);
    if (typeof ref !== 'string' || !/^[A-Za-z0-9._/@-]{1,200}$/.test(ref)) throw new Error('invalid Git ref');
    if (typeof directory !== 'string' || directory.includes('..') || directory.startsWith('/') || directory.includes(':')) throw new Error('invalid repository path');
    const treeRef = directory ? `${ref}:${directory.replace(/\/$/, '')}` : ref;
    try {
      const out = await runAsync(['ls-tree', '-z', treeRef], { cwd: this.barePath });
      return out ? out.split('\0').filter(Boolean).map((entry) => {
        const tab = entry.indexOf('\t');
        const [mode, type, hash] = entry.slice(0, tab).split(' ');
        return { mode, type, hash, name: entry.slice(tab + 1) };
      }) : [];
    } catch {
      return [];
    }
  }

  async commitDiffAsync(hash, { maxBytes } = {}) {
    if (typeof hash !== 'string' || !/^[0-9a-f]{7,64}$/i.test(hash)) throw new Error('invalid commit');
    const options = { cwd: this.barePath };
    if (maxBytes !== undefined) options.maxBuffer = maxBytes;
    try {
      return await runAsync(['show', '--format=fuller', '--stat', '--patch', '--no-ext-diff', '--no-textconv', hash], options);
    } catch (error) {
      if (error.code === 128) return '';
      throw error;
    }
  }

  async isAncestorAsync(ancestor, descendant) {
    validateRevision(ancestor);
    validateRevision(descendant);
    try { await runAsync(['merge-base', '--is-ancestor', ancestor, descendant], { cwd: this.barePath }); return true; } catch { return false; }
  }

  async fastForwardAsync(base, head, branch) {
    const tip = await this.revParseAsync(branch);
    if (!tip) {
      try { await runAsync(['update-ref', `refs/heads/${branch}`, head, '0'.repeat(head.length)], { cwd: this.barePath }); }
      catch { return { ok: false, reason: 'canonical ref changed concurrently' }; }
      return { ok: true, reason: 'created' };
    }
    if (tip === head) return { ok: true, reason: 'already canonical' };
    if (!(await this.isAncestorAsync(base, tip))) return { ok: false, reason: 'non-fast-forward: base is not an ancestor of current tip' };
    if (!(await this.isAncestorAsync(tip, head))) return { ok: false, reason: 'head does not descend from current tip' };
    try { await runAsync(['update-ref', `refs/heads/${branch}`, head, tip], { cwd: this.barePath }); }
    catch { return { ok: false, reason: 'canonical ref changed concurrently' }; }
    return { ok: true, reason: 'fast-forwarded' };
  }

  async diffAsync(base, head) {
    return this._diffAsync(base, head, []);
  }

  async _diffAsync(base, head, mode) {
    validateDiffRevisions(base, head);
    const options = { ...diffLimits, cwd: this.barePath };
    try {
      const from = base || emptyTree(await runAsync(['rev-parse', '--show-object-format'], options));
      return await runAsync(diffArgs(from, head, mode), options);
    } catch (error) {
      throw diffError(error);
    }
  }

  async changedFilesAsync(base, head) {
    const out = await this._diffAsync(base, head, ['--name-status']);
    return out ? out.split('\n') : [];
  }
}

// Clone a bare repo into a working directory (for the dogfood/contribution flow).
export function clone(barePath, workDir) {
  run(['clone', barePath, workDir]);
  return workDir;
}

// Run an arbitrary git command in a working directory (read-only helpers).
export function gitIn(cwd, args) {
  return run(args, { cwd });
}

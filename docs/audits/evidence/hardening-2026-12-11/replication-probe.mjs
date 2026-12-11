import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

const [baseline, implementation] = process.argv.slice(2).map(path => resolve(path));
assert.ok(baseline && implementation, 'pass baseline and implementation checkout paths');
const root = mkdtempSync(join(tmpdir(), 'source-replication-probe-'));
const git = args => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const src = join(root, 'source');
const work = join(root, 'work');
const targets = ['baseline', 'implementation'].map(name => join(root, name));

try {
  mkdirSync(src);
  git(['init', '-b', 'main', work]);
  git(['-C', work, '-c', 'user.name=Probe', '-c', 'user.email=probe@example.invalid', 'commit', '--allow-empty', '-m', 'fixture']);
  for (let i = 0; i < 12; i++) {
    const repo = join(src, 'R' + i + '.git');
    git(['init', '--bare', repo]);
    git(['-C', work, 'push', repo, 'main']);
  }
  const run = (variant, trace) => {
    const script = join([baseline, implementation][variant], 'scripts', 'replicate-git.js');
    const options = { encoding: 'utf8', env: { ...process.env, ...(trace ? { GIT_TRACE2_EVENT: trace } : {}) } };
    const start = performance.now();
    const result = JSON.parse(execFileSync(process.execPath, [script, '--source-root', src, '--target-root', targets[variant], '--concurrency', '4'], options));
    const ms = +(performance.now() - start).toFixed(2);
    assert.equal(result.repositories.length, 12);
    assert.ok(result.repositories.every(entry => entry.status === 'replicated'));
    const hash = git(['-C', work, 'rev-parse', 'HEAD']);
    for (const { repository } of result.repositories) {
      assert.equal(git(['--git-dir', join(targets[variant], repository), 'rev-parse', 'refs/heads/main']), hash);
    }
    return ms;
  };

  run(0); run(1);
  const samples = [[], []];
  for (let i = 0; i < 5; i++) {
    for (const variant of i % 2 ? [1, 0] : [0, 1]) {
      const trace = join(root, variant + '-' + i + '.jsonl');
      const ms = run(variant, trace);
      const commands = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
        .filter(event => event.event === 'start').map(event => event.argv || []);
      samples[variant].push({
        ms, gitInvocations: commands.length,
        fetches: commands.filter(argv => argv.includes('fetch')).length,
        fsck: commands.filter(argv => argv.includes('fsck')).length,
      });
    }
  }
  console.log(JSON.stringify({ fixture: 'rescan 12 unchanged bare repositories', baseline: samples[0], implementation: samples[1] }, null, 2));
} finally {
  rmSync(root, { recursive: true, force: true });
}

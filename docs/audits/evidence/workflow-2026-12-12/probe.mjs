import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const roots = process.argv.slice(2);
assert.equal(roots.length, 2, 'pass baseline and implementation checkout paths');
const root = mkdtempSync(join(tmpdir(), 'source-workflow-probe-'));
const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
try {
  git('init', '-b', 'main');
  const workflows = join(root, '.github', 'workflows');
  mkdirSync(workflows, { recursive: true });
  const supported = 'name: Checks\non: push\njobs: {test: {steps: [{run: echo ok}]}}\n';
  const oversized = supported + '#' + 'x'.repeat(1_500_000);
  writeFileSync(join(workflows, 'supported.yml'), supported);
  writeFileSync(join(workflows, 'oversized.yml'), oversized);
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'workflow input fixture');

  const results = [];
  const definitions = [];
  for (const checkout of roots) {
    const load = (name) => import(pathToFileURL(resolve(checkout, `src/${name}.js`)));
    const [{ GitRepo }, { Source }] = await Promise.all([load('git'), load('source')]);
    const orig = GitRepo.prototype.showFileAsync;
    const reads = [];
    GitRepo.prototype.showFileAsync = async function (...args) {
      const read = { limit: args[2]?.maxBytes ?? null, returnedBytes: null };
      reads.push(read);
      const content = await orig.apply(this, args);
      read.returnedBytes = Buffer.byteLength(content);
      return content;
    };
    try {
      const records = [];
      const src = new Source(root, { store: {} });
      src.resolveRepositoryAsync = async () => ({ id: 'R1', barePath: root });
      src.createWorkflowAsync = async (definition) => { records.push(definition); return definition; };
      const input = (file) => ({ orgId: 'O1', projectId: 'P1', repoId: 'R1', ref: 'main', path: `.github/workflows/${file}` });
      let rejection;
      await assert.rejects(src.importGitHubWorkflowAsync(input('oversized.yml')), error => {
        rejection = error.message;
        return /bounded string|Git import byte limit/.test(rejection);
      });
      assert.equal(records.length, 0);
      definitions.push(await src.importGitHubWorkflowAsync(input('supported.yml')));
      assert.equal(records.length, 1);
      results.push({ oversizedRead: reads[0], supportedRead: reads[1], rejection });
    } finally {
      GitRepo.prototype.showFileAsync = orig;
    }
  }
  assert.deepEqual(definitions[0], definitions[1]);
  assert.equal(results[0].oversizedRead.returnedBytes, Buffer.byteLength(oversized));
  assert.deepEqual(results[1].oversizedRead, { limit: 1_000_000, returnedBytes: null });
  console.log(JSON.stringify({ fixtureBytes: Buffer.byteLength(oversized), before: results[0], after: results[1], sameSupportedDefinition: true }, null, 2));
} finally {
  rmSync(root, { recursive: true, force: true });
}

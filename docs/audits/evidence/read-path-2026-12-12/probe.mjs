import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

const roots = process.argv.slice(2);
assert.equal(roots.length, 2, 'pass baseline and implementation checkout paths');
const root = mkdtempSync(join(tmpdir(), 'source-browser-probe-'));
const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
try {
  git('init', '-b', 'main');
  const files = {
    'small.txt': 'First line\nSecond line\n',
    'large.txt': Array.from({ length: 5000 }, (_, i) => `Generated documentation line ${i + 1}\n`).join(''),
  };
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'browser fixture');
  const implementations = await Promise.all(roots.map(async (checkout) => {
    const load = (name) => import(pathToFileURL(resolve(checkout, `src/${name}.js`)));
    const [{ GitRepo }, { renderBlobAsync, renderProjectAsync }, { Source }] = await Promise.all([load('git'), load('web'), load('source')]);
    const repo = new GitRepo(root);
    const requests = [];
    const workflows = new Map(Array.from({ length: 1000 }, (_, i) => {
      const id = `F${i + 1}`;
      return [id, { id, name: `Workflow ${i + 1}`, enabled: true, triggers: ['push'] }];
    }));
    const store = {
      listJsonAsync: async (_path, { limit }) => [...workflows.keys()].slice(0, limit),
      readJsonAsync: async (path) => {
        const id = path.split('/').at(-1).slice(0, -5);
        requests.push(id);
        return workflows.get(id);
      },
    };
    const src = Object.assign(new Source('/unused', { store }), {
      getRepositoryGitAsync: async () => ({ git: repo }),
      getProjectAsync: async () => ({ name: 'Fixture', repositories: [] }),
      getRepositoriesAsync: async () => [],
      listWorkAsync: async () => [],
      listChangesAsync: async () => [],
    });
    return { repo, renderBlobAsync, renderProjectAsync, requests, src };
  }));
  const sample = async (index, name) => {
    const { src, renderBlobAsync } = implementations[index];
    const start = performance.now();
    const page = await renderBlobAsync(src, 'O1', 'P1', 'R1', 'main', name);
    return {
      ms: +(performance.now() - start).toFixed(2),
      htmlBytes: Buffer.byteLength(page),
      linesRendered: [...page.matchAll(/class="source-code-line"/g)].length,
      digest: createHash('sha256').update(page).digest('hex'),
      explicitLimit: page.includes('exceeds the browser preview limit'),
    };
  };
  const measurements = {};
  for (const name of Object.keys(files)) {
    const pair = [[], []];
    for (let i = -1; i < 5; i++) {
      for (const index of i % 2 ? [1, 0] : [0, 1]) {
        const value = await sample(index, name);
        if (i >= 0) pair[index].push(value);
      }
    }
    measurements[name] = { baseline: pair[0], implementation: pair[1] };
  }
  assert.equal(measurements['small.txt'].baseline[0].digest, measurements['small.txt'].implementation[0].digest);
  assert.equal(measurements['large.txt'].implementation[0].explicitLimit, true);
  for (const { repo } of implementations) assert.equal(await repo.showFileAsync('main', 'large.txt'), files['large.txt']);
  const projects = await Promise.all(implementations.map(async ({ src, renderProjectAsync, requests }) => {
    const page = await renderProjectAsync(src, 'O1', 'P1');
    return { hydrated: requests.length, digest: createHash('sha256').update(page).digest('hex') };
  }));
  assert.equal(projects[0].digest, projects[1].digest);
  console.log(JSON.stringify({ measurements, projectWorkflows: { baseline: projects[0], implementation: projects[1] } }, null, 2));
} finally {
  rmSync(root, { recursive: true, force: true });
}

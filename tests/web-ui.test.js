import test from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from '../src/api.js';
import { freshSource, seedRepo } from './helpers.js';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { renderBlobAsync, renderCommitAsync, renderRepositoryAsync } from '../src/web.js';

test('management dispatch shares JSON dispatch admission and passes configured queue bounds', async (t) => {
  const { src, org, project } = freshSource();
  const capability = src.capabilities.issue({
    principalId: 'U1', scope: { org: org.id, project: project.id }, allowed: ['dispatch_workflow'],
  });
  const calls = [];
  src.dispatchWorkflowAsync = async (input) => { calls.push(input); return {}; };
  src.getWorkflowAsync = async () => ({ id: 'F1' });
  const server = await startServer(src, {
    port: 0, maxJobQueueDepth: 3, maxWorkflowJobs: 2,
    rateLimit: { workflowDispatch: { limit: 1, windowMs: 60000 } },
  });
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: `Bearer ${capability.credential}` };
  const browser = await fetch(`${base}/o/${org.id}/p/${project.id}/actions/F1/dispatch`, {
    method: 'POST', headers, redirect: 'manual', body: new URLSearchParams({ event: 'push', eventId: 'fixture' }),
  });
  assert.equal(browser.status, 303);
  assert.equal(calls[0].maxQueueDepth, 3);
  assert.equal(calls[0].maxWorkflowJobs, 2);
  const api = await fetch(`${base}/api/v1/orgs/${org.id}/projects/${project.id}/workflows/F1/dispatch`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: '{"event":"push"}',
  });
  assert.equal(api.status, 429);
  assert.equal(calls.length, 1);
});

test('local management UI covers repositories, workflows, runs, and settings', async () => {
  const { src, org, project } = freshSource();
  const { repo, head } = seedRepo(src, org.id, project.id);
  const capability = src.capabilities.issue({
    principalId: 'U1',
    scope: { org: org.id, project: project.id },
    allowed: [
      'read_source', 'read_context', 'read_workflows', 'read_jobs',
      'manage_repository', 'manage_work', 'manage_workflows',
      'dispatch_workflow', 'enqueue_job', 'git_push', 'accept_change',
    ],
  });
  const server = await startServer(src, { port: 0 });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: `Bearer ${capability.credential}` };
  try {
    const projectPage = await fetch(`${base}/o/${org.id}/p/${project.id}`, { headers });
    assert.equal(projectPage.status, 200);
    const projectHtml = await projectPage.text();
    assert.match(projectHtml, /\/assets\/sitekit\/sitekit\.css/);
    assert.match(projectHtml, /class="[^"]*sk-card/);
    const siteKit = await fetch(`${base}/assets/sitekit/sitekit.css`);
    assert.equal(siteKit.status, 200);
    assert.match(await siteKit.text(), /--sk-color-black/);
    const sourceScript = await fetch(`${base}/assets/source.js`);
    assert.equal(sourceScript.status, 200);
    assert.match(await sourceScript.text(), /data-source-copy/);
    assert.match(projectHtml, /class="[^"]*sk-navigation/);
    assert.match(projectHtml, /class="[^"]*source-page/);
    assert.match(projectHtml, /Repositories/);
    assert.match(projectHtml, /Add repository/);
    assert.match(projectHtml, /Actions/);

    const repoResponse = await fetch(`${base}/o/${org.id}/p/${project.id}/repos`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ name: 'docs', defaultBranch: 'main' }),
      redirect: 'manual',
    });
    assert.equal(repoResponse.status, 303);
    assert.match(repoResponse.headers.get('location'), /\/r\/R2\/tree\/main$/);

    const workResponse = await fetch(`${base}/o/${org.id}/p/${project.id}/work`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ intent: 'Improve repository docs', requirements: 'read docs\nadd example', acceptanceConditions: 'tests pass' }),
      redirect: 'manual',
    });
    assert.equal(workResponse.status, 303);
    assert.match(workResponse.headers.get('location'), /\/w\/W1$/);

    const read = src.store.readJson.bind(src.store);
    src.store.readJson = (relPath) => {
      assert.notEqual(relPath, `orgs/${org.id}/projects/${project.id}/repos/${repo.id}.json`, 'Git views must use async metadata');
      return read(relPath);
    };

    const repoPage = await fetch(`${base}/o/${org.id}/p/${project.id}/r/${repo.id}/tree/main`, { headers });
    assert.equal(repoPage.status, 200);
    const repoHtml = await repoPage.text();
    assert.match(repoHtml, /Clone this repository/);
    assert.match(repoHtml, /data-source-copy="http:\/\/127\.0\.0\.1:/);
    assert.match(repoHtml, /git clone http:\/\/127\.0\.0\.1:/);
    assert.match(repoHtml, /data-source-branch-select/);
    assert.match(repoHtml, /data-source-repo-tab="contents"/);
    assert.match(repoHtml, /data-source-repo-tab="history"/);
    assert.match(repoHtml, /source-file-kind/);

    const readmePage = await fetch(`${base}/o/${org.id}/p/${project.id}/r/${repo.id}/blob/main/README.md`, { headers });
    assert.equal(readmePage.status, 200);
    const readmeHtml = await readmePage.text();
    assert.match(readmeHtml, /source-file-page/);
    assert.match(readmeHtml, /source-readme-content/);
    assert.match(readmeHtml, /View source/);

    const commitPage = await fetch(`${base}/o/${org.id}/p/${project.id}/r/${repo.id}/commit/${head}`, { headers });
    assert.equal(commitPage.status, 200);
    assert.match(await commitPage.text(), /diff --git/);

    const createWorkflow = await fetch(`${base}/o/${org.id}/p/${project.id}/actions`, { headers });
    const actionsHtml = await createWorkflow.text();
    assert.equal(createWorkflow.status, 200, actionsHtml);
    assert.match(actionsHtml, /Import GitHub Actions/);

    const settings = await fetch(`${base}/o/${org.id}/p/${project.id}/settings`, { headers });
    assert.equal(settings.status, 200);
    assert.match(await settings.text(), /Deployment/);

    const workflowResponse = await fetch(`${base}/o/${org.id}/p/${project.id}/actions`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ name: 'checks', triggers: 'manual', jobs: '[{"kind":"agent.check","payload":{}}]' }),
      redirect: 'manual',
    });
    assert.equal(workflowResponse.status, 303);
    const workflowId = workflowResponse.headers.get('location').split('/').at(-1);
    const actionPage = await fetch(`${base}/o/${org.id}/p/${project.id}/actions/${workflowId}`, { headers });
    assert.equal(actionPage.status, 200);
    assert.match(await actionPage.text(), /Run workflow/);
    const workflowReader = src.capabilities.issue({
      principalId: 'U1', scope: { org: org.id, project: project.id }, allowed: ['read_workflows'],
    });
    src.jobs.recent = async () => { assert.fail('workflow definition view must not query jobs without read_jobs'); };
    const definitionOnly = await fetch(`${base}/o/${org.id}/p/${project.id}/actions/${workflowId}`, {
      headers: { Authorization: `Bearer ${workflowReader.credential}` },
    });
    assert.equal(definitionOnly.status, 200);
    assert.doesNotMatch(await definitionOnly.text(), /Runs and logs/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('repository browser reads files and history against one resolved commit', async () => {
  const snapshot = 'a'.repeat(40);
  const calls = [];
  const src = { getRepositoryGitAsync: async () => ({
    repo: { id: 'R1', name: 'docs', defaultBranch: 'main' },
    git: {
      listBranchesAsync: async () => [],
      resolveBrowseCommitAsync: async (ref) => { assert.equal(ref, 'main'); return snapshot; },
      listCommitsAsync: async (ref) => { calls.push(ref); return []; },
      listTreeAsync: async (ref) => { calls.push(ref); return []; },
    },
  }) };
  const page = await renderRepositoryAsync(src, 'O1', 'P1', 'R1', 'main');
  assert.deepEqual(calls, [snapshot, snapshot]);
  assert.match(page, new RegExp(snapshot));
});

test('browser previews retain inline code, label large and binary files, and preserve Git blobs', async () => {
  const { src, org, project } = freshSource();
  const { repo, work } = seedRepo(src, org.id, project.id);
  const git = (...args) => execFileSync('git', ['-C', work, ...args], { stdio: 'pipe' });
  const text = '`[literal](/docs)` and **`command`** and [Guide](/docs)';
  const large = 'line\n'.repeat(5000);
  writeFileSync(path.join(work, 'notes..md'), text);
  writeFileSync(path.join(work, 'lines.txt'), large);
  writeFileSync(path.join(work, 'big.txt'), 'a'.repeat(256 * 1024 + 1));
  writeFileSync(path.join(work, 'image.bin'), Buffer.from([0, 255, 2]));
  git('add', '.');
  git('commit', '-m', 'browser previews');
  git('push', 'origin', 'HEAD:main');
  const preview = (name) => renderBlobAsync(src, org.id, project.id, repo.id, 'main', name);
  const notes = await preview('notes..md');
  assert.match(notes, /<code>\[literal\]\(\/docs\)<\/code>/);
  assert.match(notes, /<strong><code>command<\/code><\/strong>/);
  assert.match(notes, /<a href="\/docs">Guide<\/a>/);
  assert.match(await preview('lines.txt'), /exceeds the browser preview limit/);
  assert.match(await preview('big.txt'), /exceeds the browser preview limit/);
  assert.match(await preview('image.bin'), /Binary file/);
  const head = git('rev-parse', 'HEAD').toString().trim();
  assert.match(await renderCommitAsync(src, org.id, project.id, repo.id, head), /Diff exceeds the browser preview limit/);
  const { git: repository } = await src.getRepositoryGitAsync(org.id, project.id, repo.id);
  assert.equal(await repository.showFileAsync('main', 'lines.txt'), large);
});

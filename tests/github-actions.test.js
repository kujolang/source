import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { MAX_WORKFLOW_YAML_BYTES, translateGitHubActions } from '../src/integrations/github-actions.js';
import { freshSource, seedRepo } from './helpers.js';

test('GitHub Actions translation preserves bounded step data without executing it', () => {
  const workflow = translateGitHubActions(`
name: release checks
on:
  push:
  workflow_dispatch:
jobs:
  test:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@v4
      - name: test
        run: kujo run main.kujo run --json
`, { repoId: 'R1', ref: 'abc123', path: '.github/workflows/release.yml' });
  assert.equal(workflow.name, 'release checks');
  assert.deepEqual(workflow.triggers, ['push', 'workflow_dispatch']);
  assert.equal(workflow.jobs[0].kind, 'github.actions.job');
  assert.equal(workflow.jobs[0].payload.steps[1].run, 'kujo run main.kujo run --json');
  assert.deepEqual(workflow.source, { provider: 'github-actions', repoId: 'R1', ref: 'abc123', path: '.github/workflows/release.yml' });
});

test('GitHub Actions translation rejects unsupported or oversized workflows', () => {
  assert.throws(() => translateGitHubActions('on: workflow_call\njobs:\n  test:\n    steps: []\n'), /supported GitHub event/);
  assert.throws(() => translateGitHubActions('on: push\njobs:\n  test:\n    steps:\n' + Array.from({ length: 101 }, (_, i) => `      - name: ${i}`).join('\n')), /too many steps/);
});

test('workflow import resolves repositories through project membership', async () => {
  const { src, org, project } = freshSource();
  src.getRepositoryAsync = async () => ({ barePath: '/outside/project.git' });
  await assert.rejects(
    src.importGitHubWorkflowAsync({
      orgId: org.id,
      projectId: project.id,
      repoId: '../../other-org/repos/R1',
      path: '.github/workflows/checks.yml',
    }),
    /repository not found/,
  );
});

test('workflow import reports unsupported control flow and rejects malformed steps', () => {
  const steps = 'steps: [{run: echo ok}]';
  assert.throws(() => translateGitHubActions(`on: {push: {branches: [main]}}\njobs: {test: {${steps}}}`), /event options are unsupported/);
  for (const control of ['if: false', 'strategy: {matrix: {runtime: [node]}}', 'continue-on-error: true']) {
    assert.throws(() => translateGitHubActions(`on: push\njobs: {test: {${control}, ${steps}}}`), /unsupported GitHub Actions control/);
  }
  for (const step of ['{name: metadata}', '{run: 42, uses: action@v1}', '{run: echo ok, uses: action@v1}']) {
    assert.throws(() => translateGitHubActions(`on: push\njobs: {test: {steps: [${step}]}}`), /exactly one nonempty/);
  }
  assert.throws(() => translateGitHubActions('#' + 'é'.repeat(MAX_WORKFLOW_YAML_BYTES / 2)), /bounded UTF-8/);
});

test('oversized workflow imports stop at the Git byte boundary before creating a definition', async () => {
  const { src, org, project } = freshSource();
  const { repo, work } = seedRepo(src, org.id, project.id);
  const directory = path.join(work, '.github', 'workflows');
  mkdirSync(directory, { recursive: true });
  const yaml = 'on: push\njobs: {test: {steps: [{run: echo ok}]}}\n#';
  writeFileSync(path.join(directory, 'large.yml'), yaml + 'x'.repeat(MAX_WORKFLOW_YAML_BYTES));
  for (const args of [['add', '.'], ['commit', '-m', 'workflow fixture'], ['push', 'origin', 'main']]) {
    execFileSync('git', ['-C', work, ...args], { stdio: 'pipe' });
  }
  await assert.rejects(src.importGitHubWorkflowAsync({
    orgId: org.id, projectId: project.id, repoId: repo.id, path: '.github/workflows/large.yml',
  }), /Git import byte limit/);
  assert.deepEqual(await src.listWorkflowsAsync(org.id, project.id), []);
});

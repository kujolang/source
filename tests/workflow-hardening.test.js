import test from 'node:test';
import assert from 'node:assert/strict';
import { Source } from '../src/source.js';
const source = (store = {}) => new Source('/unused', { store });
import { translateGitHubActions } from '../src/integrations/github-actions.js';
const workflow = id => ({ id, name: id, version: 1, enabled: true, triggers: ['push'], jobs: [{ kind: 'test', payload: {} }] });

test('workflow YAML rejects cyclic and excessively expanded aliases', () => {
  assert.throws(() => translateGitHubActions('on: push\njobs: &jobs {test: {env: *jobs, steps: [{run: echo ok}]}}'), /cycl|bounded|limit/i);
  let yaml = 'a0: &a0 [xxxxxxxxxxxxxxxx]\n';
  for (let i = 1; i <= 16; i++) yaml += `a${i}: &a${i} [*a${i-1}, *a${i-1}]\n`;
  assert.throws(() => translateGitHubActions(yaml + 'on: push\njobs: {test: {env: *a16, steps: [{run: echo ok}]}}'), /large|limit|bounded/i);
  const shared = translateGitHubActions('env: &env {TOKEN_NAME: example}\non: push\njobs: {a: {env: *env, steps: [{run: echo ok}]}, b: {env: *env, steps: [{run: echo ok}]}}');
  assert.deepEqual(shared.jobs[0].payload.env, shared.jobs[1].payload.env);
});

test('workflow semantic fields reject overlength data instead of changing it', () => {
  for (const [key, value] of [['uses', 'a'.repeat(501)], ['run', 'x'.repeat(16385)]]) {
    assert.throws(() => translateGitHubActions(`on: push\njobs: {test: {steps: [{${key}: "${value}"}]}}`), /bounded|large|limit/i);
  }
  assert.throws(() => translateGitHubActions(`on: push\njobs: {test: {needs: [${Array(101).fill('test').join(',')}], steps: []}}`), /needs|dependencies/);
});

test('workflow payload validation bounds shared object expansion before serialization', () => {
  let payload = ['xxxxxxxxxxxxxxxx'];
  for (let i = 0; i < 16; i++) payload = [payload, payload];
  assert.throws(() => source()._validateWorkflow({ name: 'bounded', triggers: ['push'], jobs: [{ kind: 'test', payload }] }), /large|limit|bounded/);
  const cyclic = {}; cyclic.self = cyclic;
  assert.throws(() => source()._validateWorkflow({ name: 'cyclic', triggers: ['push'], jobs: [{ kind: 'test', payload: cyclic }] }), /cycl/i);
});

test('native workflow job IDs must be strings with safe names', () => {
  const base = { name: 'checks', triggers: ['push'] };
  for (const jobId of [12, true, ['test'], '']) {
    assert.throws(() => source()._validateWorkflow({ ...base, jobs: [{ kind: 'test', payload: { jobId } }] }), /job IDs/);
  }
  assert.doesNotThrow(() => source()._validateWorkflow({ ...base, jobs: [
    { kind: 'test', payload: { jobId: 'test' } },
    { kind: 'test', payload: { needs: ['test'] } },
  ] }));
});

test('dispatch keeps the positional ID fallback for existing workflow records', async () => {
  const src = source({ enqueueJobsAsync: async ({ jobs }) => jobs, audit: () => {} });
  src.getWorkflowAsync = async () => ({ ...workflow('WF1'), jobs: [
    { kind: 'test', payload: { jobId: '' } },
    { kind: 'test', payload: { needs: ['0'] } },
  ] });
  const result = await src.dispatchWorkflowAsync({ orgId: 'O1', projectId: 'P1', workflowId: 'WF1', event: 'push' });
  const [first, dependent] = result.workflows[0].jobs;
  assert.deepEqual(dependent.dependsOn, [first.dedupeKey]);
});

test('dispatch rejects aggregate fanout before enqueueing any workflow', async () => {
  let queued = 0;
  const src = source({ enqueueJobsAsync: async ({ jobs }) => { queued += jobs.length; return jobs; } });
  src.listWorkflowsAsync = async () => [workflow('WF1'), workflow('WF2')];
  await assert.rejects(src.dispatchWorkflowAsync({ orgId: 'O1', projectId: 'P1', event: 'push', maxWorkflowJobs: 1 }), /fanout/);
  assert.equal(queued, 0);
});

test('dispatch includes eligible workflows after the first catalog page', async () => {
  const src = source({ enqueueJobsAsync: async ({ jobs }) => jobs, audit: () => {} });
  const first = Array.from({ length: 1000 }, (_, i) => ({ ...workflow(`WF${i}`), enabled: false }));
  src.listWorkflowsAsync = async (_o, _p, { cursor }) => cursor ? [workflow('WF-last')] : first;
  const result = await src.dispatchWorkflowAsync({ orgId: 'O1', projectId: 'P1', event: 'push' });
  assert.deepEqual(result.workflows.map(w => w.workflowId), ['WF-last']);
});

test('workflow event IDs reject coercion collisions before queue mutation', async () => {
  let queued = 0;
  const src = source({ enqueueJobsAsync: async ({ jobs }) => { queued++; return jobs; }, audit: () => {} });
  src.getWorkflowAsync = async () => workflow('WF1');
  const args = { orgId: 'O1', projectId: 'P1', workflowId: 'WF1', event: 'push' };
  for (const eventId of [{ delivery: 'first' }, { delivery: 'second' }, [], true, 12, '', 'x'.repeat(121)]) {
    await assert.rejects(src.dispatchWorkflowAsync({ ...args, eventId }), /eventId/);
  }
  assert.equal(queued, 0);
  assert.equal((await src.dispatchWorkflowAsync({ ...args, eventId: 'delivery-12' })).eventId, 'delivery-12');
  assert.match((await src.dispatchWorkflowAsync(args)).eventId, /^[a-f0-9]{32}$/);
});

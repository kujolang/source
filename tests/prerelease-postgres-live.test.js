import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PostgresStore } from '../src/postgres-store.js';
import { Source } from '../src/source.js';
const dsn = process.env.SOURCE_TEST_DATABASE_URL;

test('Postgres dispatch rolls back every workflow on later queue or audit failure', { skip: !dsn }, async t => {
  const schema = `source_prerelease_${process.pid}_${Date.now()}`;
  const store = new PostgresStore({ dsn, schema });
  const root = mkdtempSync(path.join(tmpdir(), 'source-prerelease-'));
  t.after(async () => { await store.pool.query(`DROP SCHEMA "${schema}" CASCADE`); await store.closeAsync(); rmSync(root, { recursive: true, force: true }); });
  const src = new Source(root, { store });
  const org = await src.createOrgAsync({ name: 'test', slug: 'test' });
  const project = await src.createProjectAsync({ orgId: org.id, name: 'test', slug: 'test' });
  assert.deepEqual((await src.listOrgsAsync()).map(o => o.id), [org.id]);
  assert.deepEqual((await src.listProjectsAsync(org.id)).map(p => p.id), [project.id]);
  const args = { orgId: org.id, projectId: project.id, event: 'push', eventId: 'retryable' };
  for (const maxQueueDepth of [NaN, Infinity, -Infinity]) {
    await assert.rejects(store.enqueueJobAsync({ ...args, kind: 'test', maxQueueDepth }), /maxQueueDepth/);
    await assert.rejects(store.enqueueJobsAsync({ jobs: [{ ...args, kind: 'test' }], maxQueueDepth }), /maxQueueDepth/);
  }
  for (let i = 0; i < 2; i++) await src.createWorkflowAsync({ ...args, name: `workflow${i}`, triggers: ['push'], jobs: [{ kind: 'test' }] });
  await assert.rejects(src.dispatchWorkflowAsync({ ...args, maxQueueDepth: 1 }), /queue depth/);
  assert.equal((await src.jobs.list(args)).length, 0);
  const audit = store.auditAsync.bind(store);
  store.auditAsync = async entry => { if (entry.event === 'workflow.dispatch') throw Error('audit unavailable'); return audit(entry); };
  await assert.rejects(src.dispatchWorkflowAsync(args), /audit unavailable/);
  assert.equal((await src.jobs.list(args)).length, 0);
  store.auditAsync = audit;
  const result = await src.dispatchWorkflowAsync(args);
  assert.equal(result.workflows.length, 2);
  assert.equal((await src.jobs.list(args)).length, 2);
  const retried = await src.dispatchWorkflowAsync(args);
  assert.ok(retried.workflows.every(w => w.jobs.every(j => j.status === 'deduplicated')));
  assert.equal((await src.jobs.list(args)).length, 2);
  const catalog = await src.createProjectAsync({ orgId: org.id, name: 'catalog', slug: 'catalog' });
  const rows = Array.from({ length: 2505 }, (_, index) => {
    const id = `WF${String(index).padStart(5, '0')}`;
    return { relPath: `orgs/${org.id}/projects/${catalog.id}/workflows/${id}.json`, obj: { id, name: id, version: 1, orgId: org.id, projectId: catalog.id, enabled: index === 2504, triggers: ['push'], jobs: [{ kind: 'test', payload: {} }] } };
  });
  for (let i = 0; i < rows.length; i += 1000) await store.writeJsonManyAsync(rows.slice(i, i + 1000));
  assert.equal((await src.listWorkflowsAsync(org.id, catalog.id)).length, 2505);
  const catalogArgs = { orgId: org.id, projectId: catalog.id, event: 'push', eventId: 'catalog-event' };
  const dispatched = await src.dispatchWorkflowAsync(catalogArgs);
  assert.deepEqual(dispatched.workflows.map(w => w.workflowId), ['WF02504']);
  const targeted = await src.dispatchWorkflowAsync({ ...catalogArgs, workflowId: 'WF02504' });
  assert.equal(targeted.workflows[0].jobs[0].status, 'deduplicated');

});

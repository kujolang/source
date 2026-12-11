import test from 'node:test';
import assert from 'node:assert/strict';
import { PostgresStore } from '../src/postgres-store.js';
import { Source } from '../src/source.js';
const dsn = process.env.SOURCE_TEST_DATABASE_URL;
async function fixture(t) {
  const schema = `source_queue_hardening_${process.pid}_${Date.now()}`;
  const store = new PostgresStore({ dsn, schema });
  t.after(async () => { await store.pool.query(`DROP SCHEMA "${schema}" CASCADE`); await store.closeAsync(); });
  const src = new Source('/unused', { store });
  const org = await src.createOrgAsync({ name: 'test', slug: 'test' });
  const project = await src.createProjectAsync({ orgId: org.id, name: 'test', slug: 'test' });
  return { store, src, scope: { orgId: org.id, projectId: project.id } };
}

test('durable queue rejects conflicting replays and returns original scheduling metadata', { skip: !dsn }, async t => {
  const { store, scope } = await fixture(t);
  const original = { ...scope, kind: 'test', payload: { a: 1, b: 2 }, dedupeKey: 'original', availableAt: '2030-01-01T00:00:00.000Z' };
  const first = await store.enqueueJobAsync(original);
  const replay = await store.enqueueJobAsync({ ...original, payload: { b: 2, a: 1 }, availableAt: '2031-01-01T00:00:00.000Z' });
  assert.equal(replay.id, first.id);
  assert.equal(new Date(replay.availableAt).toISOString(), original.availableAt);
  for (const delta of [{ payload: { a: 9 } }, { kind: 'other' }, { workId: 'another-work' }, { priority: 1 }]) {
    await assert.rejects(store.enqueueJobAsync({ ...original, ...delta }), { code: 'JOB_KEY_CONFLICT' });
    await assert.rejects(store.enqueueJobsAsync({ jobs: [{ ...original, ...delta }, { ...scope, kind: 'unrelated' }] }), { code: 'JOB_KEY_CONFLICT' });
  }
  await assert.rejects(store.enqueueJobsAsync({ jobs: [{ ...scope, kind: 'one', dedupeKey: 'batch' }, { ...scope, kind: 'two', dedupeKey: 'batch' }] }), { code: 'JOB_KEY_CONFLICT' });
  const jobs = await store.listJobsAsync(scope);
  assert.equal(jobs.length, 1);
  const same = await store.enqueueJobsAsync({ jobs: [original, original] });
  assert.ok(same.every(job => job.id === first.id && job.status === 'deduplicated'));
});

test('lease renewal measures the new interval from renewal time inside a transaction', { skip: !dsn }, async t => {
  const { store, scope } = await fixture(t);
  const { id } = await store.enqueueJobAsync({ ...scope, kind: 'test' });
  const [job] = await store.claimJobsAsync({ workerId: 'worker' });
  const ownership = { id, workerId: 'worker', leaseToken: job.leaseToken };
  await store.transactionAsync(async () => {
    // Clock time advances while Postgres transaction time stays fixed.
    await store._runAsync('SELECT pg_sleep(0.05)');
    const before = await store._runAsync("SELECT extract(epoch FROM clock_timestamp() + interval '10 seconds') * 1000");
    const renewed = await store.extendJobAsync({ ...ownership, leaseMs: 10_000 });
    assert.ok(Date.parse(renewed.leased_until) >= Math.floor(Number(before)));
  });
  assert.equal(await store.completeJobAsync(ownership), true);
});

test('durable queue never coerces or truncates idempotency keys', { skip: !dsn }, async t => {
  const { store, scope } = await fixture(t);
  for (const dedupeKey of [{ a: 1 }, [], 12, '', 'x'.repeat(241)]) {
    await assert.rejects(store.enqueueJobAsync({ ...scope, kind: 'test', dedupeKey }), /dedupe key/);
    await assert.rejects(store.enqueueJobsAsync({ jobs: [{ ...scope, kind: 'test', dedupeKey }] }), /dedupe key/);
  }
  assert.equal((await store.listJobsAsync(scope)).length, 0);
});

test('failed creation audit rolls back organizations, projects, principals and workflows', { skip: !dsn }, async t => {
  const { store, src, scope } = await fixture(t);
  const before = await store._runAsync(`SELECT COUNT(*) FROM "${store.schema}".records`);
  store.auditAsync = async () => { throw Error('audit unavailable'); };
  for (const create of [
    () => src.createOrgAsync({ name: 'other', slug: 'other' }),
    () => src.createProjectAsync({ orgId: scope.orgId, name: 'other', slug: 'other' }),
    () => src.createPrincipalAsync({ type: 'agent', name: 'other' }),
    () => src.createWorkflowAsync({ ...scope, name: 'other', triggers: ['push'], jobs: [{ kind: 'test' }] }),
  ]) {
    await assert.rejects(create(), /audit unavailable/);
    assert.equal(await store._runAsync(`SELECT COUNT(*) FROM "${store.schema}".records`), before);
  }
});

test('concurrent conflicting keys choose one winner without committing a losing batch', { skip: !dsn }, async t => {
  const { store, scope } = await fixture(t);
  for (const batch of [false, true]) {
    const key = batch ? 'batch-race' : 'single-race';
    const results = await Promise.allSettled(['first', 'second'].map(kind => batch
      ? store.enqueueJobsAsync({ jobs: [{ ...scope, kind, dedupeKey: key }, { ...scope, kind: `companion-${kind}` }] })
      : store.enqueueJobAsync({ ...scope, kind, dedupeKey: key })));
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(results.find(result => result.status === 'rejected').reason.code, 'JOB_KEY_CONFLICT');
  }
  assert.equal((await store.listJobsAsync(scope)).length, 3);
});

test('large PostgreSQL visibility updates preserve all repositories and audit rollback', { skip: !dsn }, async t => {
  const { store, src, scope } = await fixture(t);
  const rel = `orgs/${scope.orgId}/projects/${scope.projectId}`;
  const rows = Array.from({ length: 1005 }, (_, index) => ({ relPath: `${rel}/repos/R${index}.json`, obj: { id: `R${index}`, ...scope, name: `repo-${index}`, defaultBranch: 'main', visibility: 'private', barePath: '/unused/repository.git' } }));
  for (let index = 0; index < rows.length; index += 1000) await store.writeJsonManyAsync(rows.slice(index, index + 1000));
  const project = await src.getProjectAsync(scope.orgId, scope.projectId);
  project.repositories = rows.map(row => row.obj.id);
  await store.writeJsonAsync(`${rel}/project.json`, project);
  await src.updateProjectAsync({ ...scope, visibility: 'public' });
  const countPublic = () => store._runAsync(`SELECT COUNT(*) FROM "${store.schema}".records WHERE kind = 'repository' AND json->>'visibility' = 'public'`);
  assert.equal(await countPublic(), '1005');
  store.auditAsync = async () => { throw Error('audit unavailable'); };
  await assert.rejects(src.updateProjectAsync({ ...scope, visibility: 'private' }), /audit unavailable/);
  assert.equal(await countPublic(), '1005');
  assert.equal((await src.getProjectAsync(scope.orgId, scope.projectId)).visibility, 'public');
});

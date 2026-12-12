import test from 'node:test';
import assert from 'node:assert/strict';
import { PostgresStore } from '../src/postgres-store.js';
import { JobQueue } from '../src/job-queue.js';
import { IntegrationBroker } from '../src/integration-broker.js';
import { replicatePostgres } from '../scripts/replicate-postgres.js';

const dsn = process.env.SOURCE_TEST_DATABASE_URL;

test('workflow job history filters before limiting and dashboard rows omit payloads', { skip: !dsn }, async t => {
  const schema = `source_job_history_${process.pid}_${Date.now()}`;
  const store = new PostgresStore({ dsn, schema });
  t.after(async () => { await store.pool.query(`DROP SCHEMA "${schema}" CASCADE`); await store.closeAsync(); });
  await store.pool.query(`
    INSERT INTO "${schema}".jobs (id, kind, payload, org_id, project_id, status, created_at, result)
    SELECT 'J' || lpad(i::text, 4, '0'), 'workflow', jsonb_build_object('workflowId', CASE WHEN i = 1 THEN 'F1' ELSE 'F2' END),
      'O1', 'P1', 'completed', NOW() + i * interval '1 second', jsonb_build_object('n', i)
    FROM generate_series(1, 110) AS i
  `);
  const recent = await store.listRecentJobsAsync({ orgId: 'O1', projectId: 'P1' });
  assert.equal(recent.length, 100);
  assert.equal(recent[0].id, 'J0110');
  assert.equal(Object.hasOwn(recent[0], 'result'), false);
  assert.equal(Object.hasOwn(recent[0], 'payload'), false);
  const historical = await store.listRecentJobsAsync({ orgId: 'O1', projectId: 'P1', workflowId: 'F1' });
  assert.deepEqual(historical.map(row => [row.id, row.result]), [['J0001', { n: 1 }]]);
  assert.deepEqual(await store.listRecentJobsAsync({ orgId: 'O1', projectId: 'P2', workflowId: 'F1' }), []);
});

test('concurrent metadata importers advance one durable cursor and resume from it', { skip: !dsn }, async (t) => {
  const schema = `source_replica_${process.pid}_${Date.now()}`;
  const target = new PostgresStore({ dsn, schema });
  t.after(async () => { await target.pool.query(`DROP SCHEMA "${schema}" CASCADE`); await target.closeAsync(); });
  const sourceId = 'primary';
  const events = [{ seq: 1, operation: 'upsert', path: 'sample.json', json: { n: 1 } }];
  const results = await Promise.all(Array.from({ length: 2 }, () => target.applyReplicationEventsAsync({ sourceId, events })));
  assert.deepEqual(results.map(result => result.applied).sort(), [0, 1]);
  assert.equal(await target.getReplicationCursorAsync(sourceId), 1);
  assert.deepEqual(await target.readJsonAsync('sample.json'), { n: 1 });
  const pages = [];
  const source = {
    async getReplicationWatermarkAsync() { return 1; },
    async listReplicationEventsAsync({ afterSeq }) {
      pages.push(afterSeq);
      return { events: [], hasMore: false };
    },
  };
  assert.deepEqual(await replicatePostgres(source, target, { sourceId, batchSize: 500 }),
    { sourceId, status: 'replicated', cursor: 1, applied: 0 });
  assert.deepEqual(pages, []);
});

test('metadata replay resumes past rolled-back allocations and fences its upper bound', { skip: !dsn }, async t => {
  const prefix = `source_watermark_${process.pid}_${Date.now()}`;
  const source = new PostgresStore({ dsn, schema: prefix });
  const target = new PostgresStore({ dsn, schema: prefix + '_peer' });
  t.after(async () => {
    await source.pool.query(`DROP SCHEMA "${source.schema}", "${target.schema}" CASCADE`);
    await Promise.all([source.closeAsync(), target.closeAsync()]);
  });
  await source.writeJsonAsync('first.json', { n: 1 });
  await replicatePostgres(source, target, { sourceId: 'primary', batchSize: 1 });
  await assert.rejects(source.transactionAsync(async () => {
    await source.writeJsonAsync('discarded.json', { n: 2 });
    throw new Error('rollback fixture');
  }), /rollback fixture/);
  await source.writeJsonAsync('third.json', { n: 3 });
  const throughSeq = await source.getReplicationWatermarkAsync();
  assert.equal(throughSeq, 3);
  await source.writeJsonAsync('fourth.json', { n: 4 });
  const page = await source.listReplicationEventsAsync({ afterSeq: 1, throughSeq });
  assert.deepEqual(page.events.map(event => event.seq), [3]);
  await assert.rejects(target.applyReplicationEventsAsync({ sourceId: 'primary', events: page.events }), { code: 'REPLICATION_GAP' });
  await assert.rejects(target.applyReplicationEventsAsync({ sourceId: 'primary', events: page.events, throughSeq: 2 }), /outside the replication watermark/);
  assert.deepEqual(await target.applyReplicationEventsAsync({ sourceId: 'primary', events: page.events, throughSeq }),
    { sourceId: 'primary', cursor: 3, applied: 1 });
  assert.deepEqual(await replicatePostgres(source, target, { sourceId: 'primary', batchSize: 1 }),
    { status: 'replicated', sourceId: 'primary', cursor: 4, applied: 1 });
  assert.equal(await target.readJsonAsync('discarded.json'), null);
  assert.deepEqual(await target.readJsonAsync('fourth.json'), { n: 4 });
  const sequence = `"${prefix}".replication_events_seq_seq`;
  await source.pool.query(`ALTER SEQUENCE ${sequence} CACHE 2`);
  await assert.rejects(source.getReplicationWatermarkAsync(), /must be ascending, uncached and noncycling/);
  await source.pool.query(`ALTER SEQUENCE ${sequence} RESTART WITH 1 CACHE 1`);
  await assert.rejects(source.getReplicationWatermarkAsync(), /behind the committed feed/);
});

test('watermark waits for an uncommitted lower sequence before sampling', { skip: !dsn }, async t => {
  const schema = `source_visible_${process.pid}_${Date.now()}`;
  const store = new PostgresStore({ dsn, schema });
  t.after(async () => { await store.pool.query(`DROP SCHEMA "${schema}" CASCADE`); await store.closeAsync(); });
  const writer = await store.pool.connect();
  const table = `"${schema}".replication_events`;
  const insert = `INSERT INTO ${table} (operation, path, kind, json) VALUES ('upsert', $1, 'unknown', '{}')`;
  let watermark;
  try {
    await writer.query('BEGIN');
    await writer.query(insert, ['first.json']);
    await store.pool.query(insert, ['second.json']);
    watermark = store.getReplicationWatermarkAsync();
    // Observe the real waiting lock before releasing the producer.
    for (let attempt = 0; ; attempt++) {
      const { rows } = await store.pool.query(
        "SELECT 1 FROM pg_locks WHERE relation = $1::regclass AND mode = 'ShareLock' AND NOT granted", [table]);
      if (rows.length) break;
      assert.ok(attempt < 500, 'watermark did not wait for the producer');
    }
    await writer.query('COMMIT');
    assert.equal(await watermark, 2);
    assert.deepEqual((await store.listReplicationEventsAsync({ throughSeq: 2 })).events.map(event => event.seq), [1, 2]);
  } finally {
    await writer.query('ROLLBACK');
    writer.release();
    await watermark?.catch(() => {});
  }
});

test('parallel transaction writes commit together and caught SQL failures cannot report success', { skip: !dsn }, async (t) => {
  const schema = `source_transaction_${process.pid}_${Date.now()}`;
  const store = new PostgresStore({ dsn, schema });
  t.after(async () => { await store.pool.query(`DROP SCHEMA "${schema}" CASCADE`); await store.closeAsync(); });
  await store.transactionAsync(() => Promise.all(Array.from({ length: 20 }, (_, i) =>
    store.transactionAsync(() => store.writeJsonAsync(`checks/item-${i}.json`, { i })))));
  assert.equal((await store.listJsonAsync('checks')).length, 20);
  await assert.rejects(() => store.transactionAsync(async () => {
    await store.writeJsonAsync('checks/rollback.json', { shouldNotPersist: true });
    await store._runAsync('SELECT 1 / 0').catch(() => {});
    return 'must not succeed';
  }), (error) => error.code === '22012');
  assert.equal(await store.readJsonAsync('checks/rollback.json'), null);
  assert.equal(await store._runAsync('SELECT 1'), '1', 'pool remains usable after rollback');
});

test('Postgres artifacts preserve empty and binary bytes through sync and async reads', { skip: !dsn }, async (t) => {
  const schema = `source_artifacts_${process.pid}_${Date.now()}`;
  const store = new PostgresStore({ dsn, schema });
  t.after(async () => { await store.pool.query(`DROP SCHEMA "${schema}" CASCADE`); await store.closeAsync(); });
  for (const bytes of [Buffer.alloc(0), Buffer.from([0, 255, 10, 13, 128]), Buffer.alloc(2048, 42)]) {
    const { hash } = await store.putArtifactAsync(bytes);
    assert.deepEqual(await store.getArtifactAsync(hash), bytes);
    assert.deepEqual(store.getArtifact(hash), bytes);
  }
  assert.equal(await store.getArtifactAsync('0'.repeat(64)), null);
});

test('Postgres verification checks stored bytes in batches and preserves failure order', { skip: !dsn }, async (t) => {
  const schema = `source_artifact_digests_${process.pid}_${Date.now()}`;
  const store = new PostgresStore({ dsn, schema });
  t.after(async () => { await store.pool.query(`DROP SCHEMA "${schema}" CASCADE`); await store.closeAsync(); });
  const broker = new IntegrationBroker({ store });
  const receipts = [];
  for (let i = 0; i < 33; i++) {
    const bytes = i === 0 ? Buffer.alloc(0) : Buffer.from([0, 255, i]);
    receipts.push({ artifactRef: await store.putArtifactAsync(bytes) });
  }
  const large = { artifactRef: await store.putArtifactAsync(Buffer.alloc(1024 * 1024 + 1, 42)) };
  const readBytes = t.mock.method(store, 'getArtifactAsync');
  const last = receipts.at(-1);
  const missing = { artifactRef: { hash: '0'.repeat(64) } };
  await broker.verifyArtifacts([...receipts, last, large]);
  assert.deepEqual(readBytes.mock.calls.map((call) => call.arguments), [[large.artifactRef.hash]]);
  await store.pool.query(`UPDATE "${schema}".artifacts SET bytes = $1 WHERE hash = $2`, [Buffer.from('different bytes'), last.artifactRef.hash]);
  await assert.rejects(broker.verifyArtifacts([...receipts, missing]), /verification artifact integrity mismatch/);
  await assert.rejects(broker.verifyArtifacts([missing, ...receipts]), /verification artifact missing/);
});

test('Postgres JSON preserves backslashes, quotes, newlines and Unicode', { skip: !dsn }, async (t) => {
  const schema = `source_strings_${process.pid}_${Date.now()}`;
  const store = new PostgresStore({ dsn, schema });
  t.after(async () => { await store.pool.query(`DROP SCHEMA "${schema}" CASCADE`); await store.closeAsync(); });
  const value = { id: 'roundtrip', text: "one\ntwo\\three'four ☃", nested: ['\\', '\t', '"'] };
  await store.writeJsonAsync('checks/async.json', value);
  assert.deepEqual(await store.readJsonAsync('checks/async.json'), value);
  store.writeJson('checks/sync.json', value);
  assert.deepEqual(store.readJson('checks/sync.json'), value);
});

test('Postgres retention preserves dependencies needed by queued jobs', { skip: !dsn }, async (t) => {
  const schema = `source_retention_${process.pid}_${Date.now()}`;
  const store = new PostgresStore({ dsn, schema, connectionOptions: { jobRetentionMs: 60000 } });
  t.after(async () => { await store.pool.query(`DROP SCHEMA "${schema}" CASCADE`); await store.closeAsync(); });
  const parent = await store.enqueueJobAsync({ kind: 'parent', dedupeKey: 'parent-key' });
  const [lease] = await store.claimJobsAsync({ workerId: 'retention' });
  await store.completeJobAsync({ id: parent.id, workerId: 'retention', leaseToken: lease.leaseToken });
  const child = await store.enqueueJobAsync({ kind: 'child', dependsOn: ['parent-key'] });
  await store.pool.query(`UPDATE "${schema}".jobs SET updated_at = NOW() - INTERVAL '2 minutes' WHERE id = $1`, [parent.id]);
  await store.pruneJobsAsync();
  const children = await store.claimJobsAsync({ workerId: 'child-worker' });
  assert.equal(children.length, 1);
  assert.equal(children[0].id, child.id);
  await store.completeJobAsync({ id: child.id, workerId: 'child-worker', leaseToken: children[0].leaseToken });
  await store.pruneJobsAsync();
  const remaining = await store.pool.query(`SELECT id FROM "${schema}".jobs WHERE id = $1`, [parent.id]);
  assert.equal(remaining.rowCount, 0);
});


test('independent Postgres Source instances retain concurrent evidence relationships', { skip: !dsn }, async (t) => {
  const { Source } = await import('../src/source.js');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const schema = `source_evidence_${process.pid}_${Date.now()}`;
  const root = mkdtempSync(`${tmpdir()}/source-evidence-`);
  const stores = [new PostgresStore({ dsn, schema }), new PostgresStore({ dsn, schema })];
  t.after(async () => { await stores[0].pool.query(`DROP SCHEMA "${schema}" CASCADE`); await Promise.all(stores.map(s => s.closeAsync())); rmSync(root, { recursive: true, force: true }); });
  const sources = stores.map(store => new Source(root, { store }));
  const src = sources[0];
  const org = await src.createOrgAsync({ name: 'concurrency', slug: 'concurrency' });
  const project = await src.createProjectAsync({ orgId: org.id, name: 'project', slug: 'project' });
  const agent = await src.createPrincipalAsync({ type: 'agent', name: 'agent' });
  const work = await src.createWorkAsync({ orgId: org.id, projectId: project.id, requester: agent.id, intent: 'review' });
  await src.claimWorkAsync({ orgId: org.id, projectId: project.id, workId: work.id, principalId: agent.id });
  const session = await src.startSessionAsync({ orgId: org.id, projectId: project.id, workId: work.id, principalId: agent.id });
  const change = await src.submitChangeAsync({ orgId: org.id, projectId: project.id, workId: work.id, sessionId: session.id });
  const evidence = await Promise.all(Array.from({ length: 20 }, (_, i) => sources[i % 2].addEvidenceAsync({ orgId: org.id, projectId: project.id, changeId: change.id, subject: 'checks', claim: `check-${i}`, type: 'test', producer: agent.id })));
  const updated = await src.getChangeAsync(org.id, project.id, change.id);
  assert.deepEqual(new Set(updated.evidence), new Set(evidence.map(e => e.id)));
});


test('Postgres listing applies literal scope, unique children and cursor before limit', { skip: !dsn }, async (t) => {
  const schema = `source_listing_${process.pid}_${Date.now()}`;
  const store = new PostgresStore({ dsn, schema });
  t.after(async () => { await store.pool.query(`DROP SCHEMA "${schema}" CASCADE`); await store.closeAsync(); });
  for (const path of ['org_a/items/A.json', 'org_a/items/C.json', 'orgXa/items/B.json',
    'org_a/items/0nested/one.json', 'org_a/items/0nested/two.json', 'org_a/items/0nested/three.json',
    'org_a/items/Z.json', 'org_a/items/a.json', 'org_🦊/items/A.json']) {
    await store.writeJsonAsync(path, {});
  }
  for (const list of [store.listJson.bind(store), store.listJsonAsync.bind(store)]) {
    assert.deepEqual(await list('org_a/items', { limit: 2 }), ['A', 'C']);
    assert.deepEqual(await list('org_a/items', { cursor: 'B', limit: 2 }), ['C', 'Z']);
    assert.deepEqual(await list('org_a/items', { cursor: 'C', limit: 2 }), ['Z', 'a']);
    assert.deepEqual(await list('org_a/items', { includeDirs: true, limit: 2 }), ['0nested', 'A']);
    assert.deepEqual(await list('org_a/items', { cursor: 'z', limit: 2 }), []);
    assert.deepEqual(await list('org_🦊/items'), ['A']);
  }
});

test('durable job queue wakes on committed enqueue and cancels idle notification waits', { skip: !dsn, timeout: 15_000 }, async (t) => {
  const schema = `source_wakeup_${process.pid}_${Date.now()}`;
  const store = new PostgresStore({ dsn, schema });
  t.after(async () => { await store.pool.query(`DROP SCHEMA "${schema}" CASCADE`); await store.closeAsync(); });
  const queue = new JobQueue(store);
  await store._ensureJobListenerAsync();
  const wakeup = queue.waitForWork({ timeoutMs: 2_000 });
  await queue.enqueue({ kind: 'notification-test' });
  assert.equal(await wakeup, true);
  const controller = new AbortController();
  const cancelled = queue.waitForWork({ timeoutMs: 60_000, signal: controller.signal });
  await new Promise(setImmediate);
  assert.equal(store._jobWaiters.size, 1);
  controller.abort();
  assert.equal(await cancelled, false);
  assert.equal(store._jobWaiters.size, 0);
});

test('released writer leases preserve monotonically increasing fencing tokens', { skip: !dsn }, async (t) => {
  const schema = `source_fencing_${process.pid}_${Date.now()}`;
  const store = new PostgresStore({ dsn, schema });
  t.after(async () => { await store.pool.query(`DROP SCHEMA "${schema}" CASCADE`); await store.closeAsync(); });
  const owner = 'restarted-writer';
  const first = await store.acquireWriterLeaseAsync({ owner });
  assert.equal(await store.releaseWriterLeaseAsync({ owner, fencingToken: first.fencingToken }), true);
  assert.equal(await store.releaseWriterLeaseAsync({ owner, fencingToken: first.fencingToken }), false);
  const next = await store.acquireWriterLeaseAsync({ owner });
  assert.ok(next.fencingToken > first.fencingToken);
  assert.equal(await store.releaseWriterLeaseAsync({ owner, fencingToken: first.fencingToken }), false);
  assert.equal(await store.renewWriterLeaseAsync({ owner, fencingToken: first.fencingToken }), null);
  assert.equal((await store.assertWriterLeaseAsync({ owner, fencingToken: next.fencingToken })).fencingToken, next.fencingToken);
});


test('unpaginated work lists span bulk limits and native artifacts share transaction rollback', { skip: !dsn }, async t => {
  const { Source } = await import('../src/source.js');
  const schema = `source_bulk_${process.pid}_${Date.now()}`;
  const store = new PostgresStore({ dsn, schema });
  t.after(async () => { await store.pool.query(`DROP SCHEMA "${schema}" CASCADE`); await store.closeAsync(); });
  await store.pool.query(`INSERT INTO "${schema}".records(path,kind,json) SELECT 'orgs/O1/projects/P1/work/W' || lpad(n::text,5,'0') || '.json','work',jsonb_build_object('id',n) FROM generate_series(1,2505) n`);
  const source = new Source('/unused-bulk-test', { store });
  const all = await source.listWorkAsync('O1', 'P1');
  assert.equal(all.length, 2505); assert.equal(all[0].id, 1); assert.equal(all.at(-1).id, 2505);
  assert.deepEqual((await source.listWorkAsync('O1', 'P1', { cursor: 'W01001', limit: 2 })).map(x => x.id), [1002,1003]);
  let hash;
  await assert.rejects(store.transactionAsync(async () => {
    ({ hash } = await store.putArtifactAsync(Buffer.from('rollback-native-bytes')));
    assert.deepEqual(await store.getArtifactAsync(hash), Buffer.from('rollback-native-bytes'));
    throw new Error('roll back artifact');
  }), /roll back artifact/);
  assert.equal(await store.getArtifactAsync(hash), null);
});


test('bounded work relationship rewrites preserve set semantics and roll back a later chunk', { skip: !dsn }, async (t) => {
  const schema = `source_relationships_${process.pid}_${Date.now()}`;
  const store = new PostgresStore({ dsn, schema });
  t.after(async () => { await store.pool.query(`DROP SCHEMA "${schema}" CASCADE`); await store.closeAsync(); });
  const project = 'orgs/O1/projects/P1';
  const workPath = `${project}/work/W1.json`;
  await store.writeJsonAsync('orgs/O1/org.json', { id: 'O1' });
  await store.writeJsonAsync(`${project}/project.json`, { id: 'P1' });
  await store.writeJsonAsync('principals/U1.json', { id: 'U1', name: 'Fixture', type: 'agent' });
  await store.writeJsonAsync(workPath, { id: 'W1', requester: 'U1' });
  await store.writeJsonAsync(`${project}/changes/C1.json`, { id: 'C1', workId: 'W1' });
  const decisions = Array.from({ length: 1_002 }, (_, i) => `D${i}`);
  decisions[1000] = "D-special'\id";
  await store.pool.query(`INSERT INTO "${schema}".decisions (id, org_id, project_id, change_id, decider_id, json)
    SELECT id, 'O1', 'P1', 'C1', 'U1', jsonb_build_object('id', id) FROM unnest($1::text[]) AS ids(id)`, [decisions]);
  const run = store._runAsync.bind(store);
  let inserts = 0;
  store._runAsync = (sql) => {
    if (sql.startsWith(`INSERT INTO "${schema}"."work_decisions"`)) inserts++;
    return run(sql);
  };
  const work = { id: 'W1', requester: 'U1', decisions: [...decisions, decisions[0]] };
  await store.writeJsonAsync(workPath, work);
  assert.equal(inserts, 2);
  const projected = async () => (await store.pool.query(`SELECT decision_id FROM "${schema}".work_decisions ORDER BY decision_id COLLATE "C"`)).rows.map(row => row.decision_id);
  assert.deepEqual(await projected(), [...decisions].sort());
  const last = await store.listReplicationEventsAsync();
  await assert.rejects(store.writeJsonAsync(workPath, { ...work, decisions: [...decisions, 'unknown'] }), { code: '23503' });
  assert.deepEqual(await store.readJsonAsync(workPath), work);
  assert.deepEqual(await projected(), [...decisions].sort());
  assert.deepEqual((await store.listReplicationEventsAsync({ afterSeq: last.nextCursor })).events, []);
  await store.writeJsonAsync(workPath, { ...work, decisions: [] });
  assert.deepEqual(await projected(), []);
});

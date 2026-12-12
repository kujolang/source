import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [baseline, implementation] = process.argv.slice(2);
const dsn = process.env.SOURCE_TEST_DATABASE_URL;
assert.ok(baseline && implementation && dsn, 'pass both checkouts and a disposable PostgreSQL DSN');
const { PostgresStore } = await import(pathToFileURL(resolve(implementation, 'src/postgres-store.js')));
const schema = `source_gap_probe_${process.pid}_${Date.now()}`;
const source = new PostgresStore({ dsn, schema });
const target = new PostgresStore({ dsn, schema: schema + '_target' });
const sourceId = 'fixture';
const run = (root, command, options = []) => spawnSync(process.execPath, [
  resolve(root, `scripts/${command}.js`),
  '--source-url', dsn, '--target-url', dsn,
  '--source-schema', source.schema, '--target-schema', target.schema,
  '--source-id', sourceId, ...options,
], { encoding: 'utf8', timeout: 60_000 });

try {
  await source.writeJsonAsync('first.json', { n: 1 });
  const initial = run(baseline, 'replicate-postgres');
  assert.equal(initial.status, 0, initial.stderr);
  await assert.rejects(source.transactionAsync(async () => {
    await source.writeJsonAsync('discarded.json', { n: 2 });
    throw new Error('rollback fixture');
  }), /rollback fixture/);
  await source.writeJsonAsync('third.json', { n: 3 });
  const prior = run(baseline, 'replicate-postgres');
  assert.equal(prior.status, 1);
  assert.match(prior.stderr, /replication event gap: expected 2, received 3/);
  const before = { exitStatus: prior.status, cursor: await target.getReplicationCursorAsync(sourceId) };
  assert.equal(before.cursor, 1);
  const current = run(implementation, 'replicate-postgres', ['--batch-size', '1']);
  assert.equal(current.status, 0, current.stderr);
  const after = JSON.parse(current.stdout);
  assert.deepEqual(after, { status: 'replicated', sourceId, cursor: 3, applied: 1 });
  assert.deepEqual(await target.readJsonAsync('third.json'), { n: 3 });
  assert.equal(await target.readJsonAsync('discarded.json'), null);
  const drilled = run(implementation, 'failover-drill');
  assert.equal(drilled.status, 0, drilled.stderr);
  const drill = JSON.parse(drilled.stdout);
  assert.equal(drill.status, 'passed');
  assert.equal(drill.sourceSequence, 4);
  assert.equal(drill.cursor, 4);
  assert.equal(drill.applied, 1);
  console.log(JSON.stringify({ before, after, drill: { status: drill.status, sourceSequence: drill.sourceSequence, cursor: drill.cursor, applied: drill.applied } }, null, 2));
} finally {
  try {
    await source.pool.query(`DROP SCHEMA "${source.schema}", "${target.schema}" CASCADE`);
  } finally {
    await Promise.all([source.closeAsync(), target.closeAsync()]);
  }
}

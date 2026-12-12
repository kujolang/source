import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const loadStore = (root) => import(pathToFileURL(resolve(root, 'src/postgres-store.js'))).then(module => module.PostgresStore);

if (process.env.SOURCE_CDC_PROBE_CHECKOUT) {
  const Store = await loadStore(process.env.SOURCE_CDC_PROBE_CHECKOUT);
  const list = Store.prototype.listReplicationEventsAsync;
  const counts = { pages: 0, events: 0 };
  Store.prototype.listReplicationEventsAsync = async function (...args) {
    const page = await list.apply(this, args);
    counts.pages++;
    counts.events += page.events.length;
    return page;
  };
  process.on('exit', () => process.stderr.write('CDC_PROBE ' + JSON.stringify(counts) + '\n'));
} else {
  const [before, after] = process.argv.slice(2);
  const dsn = process.env.SOURCE_TEST_DATABASE_URL;
  assert.ok(before && after && dsn, 'pass both worktrees and set SOURCE_TEST_DATABASE_URL to a disposable PostgreSQL database');
  const Store = await loadStore(after);
  const prefix = `source_cdc_probe_${process.pid}_${Date.now()}`;
  const schemas = ['producer', 'before', 'after'].map(role => prefix + '_' + role);
  const stores = schemas.map(schema => new Store({ dsn, schema }));
  const [producer, ...targets] = stores;
  try {
    await producer._runAsync(`INSERT INTO "${schemas[0]}".replication_events
      (seq, operation, path, kind, previous_hash, current_hash, json)
      SELECT i, 'upsert', 'sample.json', 'unknown',
        CASE WHEN i > 1 THEN md5(jsonb_build_object('n', i - 1)::text) END,
        md5(jsonb_build_object('n', i)::text), jsonb_build_object('n', i)
      FROM generate_series(1, 10002) AS i`);
    for (const target of targets) {
      await target.applyReplicationEventsAsync({
        sourceId: 'fixture', events: [{ seq: 1, operation: 'upsert', path: 'sample.json', json: { n: 10000 } }],
      });
      await target._runAsync(`UPDATE "${target.schema}".meta SET value = '10000'::jsonb WHERE key = 'replication:cursor:fixture'`);
    }
    const run = async (root, target) => {
      const { stdout, stderr } = await promisify(execFile)(process.execPath, [
        '--import', fileURLToPath(import.meta.url), resolve(root, 'scripts/replicate-postgres.js'),
        '--source-url', dsn, '--target-url', dsn, '--source-schema', schemas[0],
        '--target-schema', target.schema, '--source-id', 'fixture', '--batch-size', '500',
      ], { env: { ...process.env, SOURCE_CDC_PROBE_CHECKOUT: resolve(root) } });
      const receipt = JSON.parse(stdout);
      assert.deepEqual(receipt, { status: 'replicated', sourceId: 'fixture', cursor: 10002, applied: 2 });
      assert.deepEqual(await target.readJsonAsync('sample.json'), { n: 10002 });
      const counts = JSON.parse(stderr.match(/^CDC_PROBE (.*)$/m)[1]);
      return { ...counts, receipt };
    };
    const settled = await Promise.allSettled([run(before, targets[0]), run(after, targets[1])]);
    const results = settled.map(result => {
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    });
    console.log(JSON.stringify({ fixture: 'resume a 10,000-event cursor with two new events', before: results[0], after: results[1] }, null, 2));
  } finally {
    try {
      for (const schema of schemas) await producer.pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await Promise.all(stores.map(store => store.closeAsync()));
    }
  }
}

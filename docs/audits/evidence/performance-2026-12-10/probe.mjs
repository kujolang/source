import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [baselineRoot, currentRoot] = process.argv.slice(2);
const dsn = process.env.SOURCE_TEST_DATABASE_URL;
assert.ok(baselineRoot && currentRoot && dsn, 'pass baseline and current checkout paths and set SOURCE_TEST_DATABASE_URL to a disposable database');
const schema = `source_perf_${process.pid}_${Date.now()}`;
const roots = { baseline: baselineRoot, source: currentRoot };
const versions = Object.keys(roots);
const load = (version, file) => import(pathToFileURL(resolve(roots[version], 'src', file)).href);
const { PostgresStore } = await load('source', 'postgres-store.js');
const store = new PostgresStore({ dsn, schema });
try {
  const receipts = [];
  const bytes = Buffer.alloc(1024 * 1024, 42);
  for (let i = 0; i < 64; i++) {
    bytes.writeUInt32BE(i);
    receipts.push({ artifactRef: await store.putArtifactAsync(bytes) });
  }
  let queries = 0;
  let commands = 0;
  let valueBytes = 0;
  const query = store._queryAsync.bind(store);
  store._queryAsync = async (...args) => {
    const result = await query(...args);
    queries++;
    for (const row of result.rows) for (const value of Object.values(row)) {
      valueBytes += Buffer.isBuffer(value) ? value.length : typeof value === 'string' ? Buffer.byteLength(value) : 0;
    }
    return result;
  };
  const runCommand = store._runAsync.bind(store);
  store._runAsync = (...args) => {
    commands++;
    return runCommand(...args);
  };
  const fixtures = [4096, 40000].flatMap(size => [false, true].map(cancel => ({
    name: 'queue ' + size + ' cancel=' + cancel,
    run: async version => {
      const { Semaphore } = await load(version, 'concurrency.js');
      const slots = new Semaphore({ capacity: 1, queue: size });
      let release = await slots.acquire();
      const controllers = cancel ? Array.from({ length: size / 2 }, () => new AbortController()) : [];
      const pending = Array.from({ length: size }, (_, i) => slots.acquire({ signal: controllers[i / 2]?.signal }));
      const start = performance.now();
      for (const controller of controllers.toReversed()) controller.abort();
      for (let i = 0; i < size; i++) {
        release?.();
        release = await pending[i];
        assert.equal(typeof release, cancel && i % 2 === 0 ? 'object' : 'function');
      }
      release?.();
      assert.equal(slots.active, 0);
      assert.equal(slots.waiters.length, 0);
      return +(performance.now() - start).toFixed(2);
    }
  })));
  fixtures.push({
    name: '64 distinct 1 MiB artifacts and 64 duplicates',
    run: async version => {
      queries = valueBytes = 0;
      const { IntegrationBroker } = await load(version, 'integration-broker.js');
      const broker = new IntegrationBroker({ store });
      const start = performance.now();
      await broker.verifyArtifacts([...receipts, ...receipts]);
      return [+(performance.now() - start).toFixed(2), queries, valueBytes];
    }
  });
  const candidateId = '1'.repeat(64);
  const root = 'orgs/o/projects/p/integration/r';
  const outcome = { state: 'landed', candidateId };
  const intent = { state: 'promoting', candidateId };
  await store.writeJsonAsync(root + '/' + candidateId + '/outcome.json', outcome);
  await store.writeJsonAsync(root + '/' + candidateId + '/intent.json', intent);
  fixtures.push({
    name: '500 candidate status metadata reads',
    run: async version => {
      const { IntegrationBroker } = await load(version, 'integration-broker.js');
      const broker = new IntegrationBroker({ store });
      const candidate = { id: candidateId };
      const evaluation = { ok: true };
      broker.load = async () => ({ root, report: { candidate } });
      broker.validateCurrent = async () => {};
      broker.evaluateLoaded = async () => evaluation;
      commands = 0;
      const start = performance.now();
      for (let i = 0; i < 500; i++) {
        const result = await broker.status({ candidateId });
        assert.deepEqual(result, {
          candidate, state: 'landed', evaluation, acceptance: null, intent,
          outcome, retirement: null, reconciliationRequired: false,
        });
      }
      return [+(performance.now() - start).toFixed(2), commands];
    }
  });
  for (const fixture of fixtures) {
    const samples = Object.fromEntries(versions.map(version => [version, []]));
    for (let iteration = -1; iteration < 5; iteration++) {
      for (const version of iteration % 2 === 1 ? versions.toReversed() : versions) {
        const value = await fixture.run(version);
        if (iteration >= 0) samples[version].push(value);
      }
    }
    console.log(JSON.stringify({ fixture: fixture.name, ...samples }));
  }
} finally {
  try {
    await store.pool.query(`DROP SCHEMA "${schema}" CASCADE`);
  } finally {
    await store.closeAsync();
  }
}

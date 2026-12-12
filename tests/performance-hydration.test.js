import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import { SqliteStore } from '../src/sqlite-store.js';
import { Source } from '../src/source.js';
import { readJsonBatch } from '../src/store-batch.js';
import { renderProjectAsync } from '../src/web.js';

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'source-perf-dec1-test-'));
  const store = new SqliteStore(root);
  t.after(() => { store.db.close(); rmSync(root, { recursive: true, force: true }); });
  return store;
}
test('SQLite bulk hydration preserves order, duplicates and missing values across batch boundaries', async t => {
  const store = fixture(t);
  const paths = Array.from({ length: 2505 }, (_, i) => `records/${i}.json`);
  store.transaction(() => paths.forEach((p, i) => store.writeJson(p, { i })));
  let prepares = 0;
  const prepare = store.db.prepare.bind(store.db);
  store.db.prepare = (...args) => { prepares++; return prepare(...args); };
  const requested = [...paths.reverse(), 'missing.json', paths[0]];
  const rows = await readJsonBatch(store, requested);
  assert.equal(prepares, 3);
  assert.deepEqual(rows, [...Array.from({ length: 2505 }, (_, i) => ({ i: 2504 - i })), null, { i: 2504 }]);
  assert.deepEqual(await store.readJsonManyAsync(['records/2.json', 'missing.json', 'records/2.json', 'records/1.json']), [{ path: 'records/2.json', json: { i: 2 } }, { path: 'records/1.json', json: { i: 1 } }]);
  assert.deepEqual(await store.readJsonManyAsync([]), []);
  for (const bad of [null, new Array(1001).fill('x'), [''], [null], ['x'.repeat(1001)]]) await assert.rejects(store.readJsonManyAsync(bad));
});
test('SQLite bulk reads retain transaction ownership and observe rollback', async t => {
  const store = fixture(t);
  const entered = Promise.withResolvers(), gate = Promise.withResolvers();
  let detached;
  const expiry = Promise.withResolvers();
  const writing = store.transactionAsync(async () => {
    await store.writeJsonAsync('a.json', { n: 1 });
    assert.equal((await store.readJsonManyAsync(['a.json']))[0].json.n, 1);
    detached = expiry.promise.then(() => store.readJsonManyAsync(['a.json']));
    entered.resolve(); await gate.promise; throw Error('rollback');
  });
  const failed = assert.rejects(writing, /rollback/); await entered.promise;
  const reading = store.readJsonManyAsync(['a.json']);
  gate.resolve(); await failed; assert.deepEqual(await reading, []);
  expiry.resolve(); await assert.rejects(detached, /no longer active/);
});
test('decision hydration bounds fallback reads, keeps order and deduplicates IDs', async () => {
  let active = 0, peak = 0;
  const store = { readJsonAsync: async p => { peak = Math.max(peak, ++active); await turn(); active--; return p.endsWith('/missing.json') ? null : { id: p.split('/').at(-1) }; } };
  const src = new Source('/unused', { store });
  const ids = Array.from({ length: 998 }, (_, i) => `D${i}`);
  const rows = await src.getDecisionManyAsync('O1', 'P1', [...ids, 'missing', 'D0']);
  assert.equal(peak, 32); assert.equal(active, 0);
  assert.deepEqual(rows.map(r => r.id), ids.map(id => `${id}.json`));
  await assert.rejects(src.getDecisionManyAsync('O1', 'P1', Array(1001).fill('D0')), /bounded/);
});
test('project rendering bounds reads and preserves all repository cards and order', async () => {
  let active = 0, peak = 0;
  const ids = Array.from({ length: 1000 }, (_, i) => `R${i}`);
  const src = new Source('/unused', { store: {} });
  Object.assign(src, {
    getProjectAsync: async () => ({ id: 'P1', name: 'p', repositories: ids }),
    listWorkAsync: async () => [],
    listChangesAsync: async () => [],
    getWorkflowOverviewAsync: async () => ({ count: 0, workflows: [] }),
    getRepositoryAsync: async (o, p, id) => { peak = Math.max(peak, ++active); await turn(); active--; return { id, name: id, defaultBranch: 'main', visibility: 'private' }; },
  });
  const html = await renderProjectAsync(src, 'O1', 'P1');
  assert.equal(peak, 32); assert.equal(active, 0);
  assert.equal((html.match(/source-repo-card__top/g) || []).length, 1000);
  assert.ok(html.indexOf('>R0</a>') < html.indexOf('>R999</a>'));
});
test('project rendering drains admitted reads before propagating a failure', async () => {
  let active = 0;
  const src = new Source('/unused', { store: {} });
  Object.assign(src, {
    getProjectAsync: async () => ({ repositories: Array.from({ length: 1000 }, (_, i) => i) }),
    listWorkAsync: async () => [],
    listChangesAsync: async () => [],
    getWorkflowOverviewAsync: async () => ({ count: 0, workflows: [] }),
    getRepositoryAsync: async (o, p, id) => { active++; try { await turn(); if (id === 0) throw Error('read fault'); return null; } finally { active--; } },
  });
  await assert.rejects(renderProjectAsync(src, 'O1', 'P1'), /read fault/); assert.equal(active, 0);
});

test('SQLite directory pages match legacy direct-child names and UTF-16 cursor ordering', t => {
  const store = fixture(t);
  const paths = ['orgs/O1/org.json', 'orgs/O1/projects/P1/work/W1.json', 'orgs/O2/org.json', 'orgs/file.json', 'orgs/ignored', 'orgs/.json', 'orgs//empty.json', 'orgs/é/org.json', 'orgs/😀/org.json', 'orgs/\ue000/org.json', 'orgs/😀/deep/file.json', 'orgs/O2.json', 'orgs0/other.json', '世界/😀/org.json'];
  store.transaction(() => paths.forEach(p => store.writeJson(p, {})));
  const reference = (dir, { cursor, limit } = {}) => {
    const prefix = dir.endsWith('/') ? dir : `${dir}/`;
    let names = [...new Set(paths.filter(p => p.startsWith(prefix)).map(p => { const rest = p.slice(prefix.length); return rest.includes('/') ? rest.split('/')[0] : rest.endsWith('.json') ? rest.slice(0, -5) : null; }).filter(Boolean))].sort().filter(n => !cursor || n > cursor);
    if (Number.isInteger(limit) && limit > 0) names = names.slice(0, Math.min(limit, 1001));
    return names;
  };
  for (const dir of ['orgs', 'orgs/', '世界', 'absent']) for (const cursor of [undefined, 'O1', '😀', '\ue000']) for (const limit of [undefined, 1, 2, 10000, 0]) {
    assert.deepEqual(store.listJson(dir, { includeDirs: true, cursor, limit }), reference(dir, { cursor, limit }));
  }
});

test('SQLite repository resolution preserves inventory order, isolation and relocated paths', async t => {
  const store = fixture(t);
  const src = new Source(store.root, { store, gitRoot: '/current-root' });
  const project = 'orgs/O1/projects/P1';
  store.transaction(() => {
    store.writeJson(`${project}/project.json`, { repositories: ['missing', 'R2', 'R1', 'R3'] });
    store.writeJson(`${project}/repos/R2.json`, { id: 'R2', name: 'R1', barePath: '/old-root' });
    store.writeJson(`${project}/repos/R1.json`, { id: 'R1', name: 'shared' });
    store.writeJson(`${project}/repos/R3.json`, { id: 'R3', name: 'shared' });
    store.writeJson(`${project}/repos/R4.json`, { id: 'R4', name: 'orphan' });
    store.writeJson('orgs/O2/projects/P1/project.json', { repositories: ['R1'] });
    store.writeJson('orgs/O2/projects/P1/repos/R1.json', { id: 'R1', name: 'other' });
  });
  store.readJsonManyAsync = () => { throw Error('lookup must return only the matched record'); };
  for (const ref of ['R1', 'R2', 'shared', 'orphan', 'other', 'missing', "quote'name"]) {
    assert.deepEqual(await src.resolveRepositoryAsync('O1', 'P1', ref), src.resolveRepository('O1', 'P1', ref));
  }
  assert.equal((await src.resolveRepositoryAsync('O1', 'P1', 'R1')).barePath, '/current-root/orgs/O1/projects/P1/repos/R2.git');
  assert.equal(await src.resolveRepositoryAsync('O1', 'absent', 'R1'), null);
});

test('project renderer uses bounded native batches while retaining all repository cards', async t => {
  const store = fixture(t);
  const src = new Source(store.root, { store });
  const project = 'orgs/O1/projects/P1';
  const ids = Array.from({ length: 2_005 }, (_, i) => `R${i}`);
  store.transaction(() => {
    store.writeJson(`${project}/project.json`, { id: 'P1', name: 'Project', repositories: [...ids, 'missing'] });
    for (const id of ids) store.writeJson(`${project}/repos/${id}.json`, { id, name: id, defaultBranch: 'main' });
  });
  const read = store.readJsonManyAsync.bind(store);
  const batches = [];
  store.readJsonManyAsync = paths => {
    if (paths.length) batches.push(paths.length);
    return read(paths);
  };
  const html = await renderProjectAsync(src, 'O1', 'P1');
  assert.deepEqual(batches, [1_000, 1_000, 6]);
  assert.equal((html.match(/source-repo-card__top/g) || []).length, ids.length);
  assert.ok(html.indexOf('>R999</a>') < html.indexOf('>R1000</a>'));
  assert.ok(html.indexOf('>R1000</a>') < html.indexOf('>R2004</a>'));
});

test('SQLite bulk writes reuse one statement, respect order and roll back partial work', async t => {
  const store = fixture(t);
  const prepare = store.db.prepare.bind(store.db);
  let writes = 0;
  store.db.prepare = sql => {
    if (sql.startsWith('INSERT INTO records')) writes++;
    return prepare(sql);
  };
  const row = (relPath, obj) => ({ relPath, obj });
  await store.writeJsonManyAsync([row('a.json', { n: 1 }), row('a.json', { n: 2 }), row('b.json', { n: 3 })]);
  assert.equal(writes, 1);
  assert.deepEqual(store.readJson('a.json'), { n: 2 });
  await assert.rejects(store.writeJsonManyAsync([row('a.json', { n: 4 }), row('c.json', 1n)]), TypeError);
  assert.deepEqual(store.readJson('a.json'), { n: 2 });
  assert.equal(store.readJson('c.json'), null);
  await assert.rejects(store.transactionAsync(async () => {
    await store.writeJsonManyAsync([row('b.json', { n: 5 })]);
    assert.deepEqual(await store.readJsonAsync('b.json'), { n: 5 });
    throw Error('outer rollback');
  }), /outer rollback/);
  assert.deepEqual(store.readJson('b.json'), { n: 3 });
  await assert.rejects(store.writeJsonManyAsync([]), /1-1000/);
  await assert.rejects(store.writeJsonManyAsync([row('', {})]), /record path/);
});

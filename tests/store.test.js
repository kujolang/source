// Source — storage backend tests.
//
// Proves the SQLite store satisfies the same interface as the JSON store,
// provides ACID transactions (the JSON store's documented gap), and that the
// full vertical slice runs identically on both backends.

import { test, after } from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Source } from '../src/source.js';
import { Store } from '../src/store.js';
import { SqliteStore } from '../src/sqlite-store.js';
import { PostgresStore } from '../src/postgres-store.js';
import { nextIdAsync } from '../src/ids.js';
import { seedRepo } from './helpers.js';

function tmp() {
  return mkdtempSync(path.join(tmpdir(), 'source-store-'));
}

test('async metadata-only stores start missing ID counters at one', async () => {
  const counters = new Map();
  const store = {
    getMetaAsync: async (key) => counters.get(key),
    setMetaAsync: async (key, value) => counters.set(key, value),
  };
  assert.equal(await nextIdAsync(store, 'work'), 'W1');
  assert.equal(await nextIdAsync(store, 'work'), 'W2');
  assert.equal(await nextIdAsync(store, 'change'), 'C1');
});

const PG_DSN = process.env.SOURCE_TEST_DATABASE_URL;

const testSchemas = [];
after(() => {
  for (const schema of testSchemas) execFileSync('psql', ['-d', PG_DSN, '-v', 'ON_ERROR_STOP=1', '-c', `DROP SCHEMA IF EXISTS "${schema}" CASCADE`], { stdio: 'ignore' });
});

function newUniqueSchema() {
  const schema = `source_test_${Date.now()}_${Math.random().toString(16).slice(2)}`.replace(/\W/g, '');
  testSchemas.push(schema);
  return schema;
}

function buildRelationshipFixture(src) {
  src.initInstance({ name: 'test' });
  const org = src.createOrg({ name: 'o', slug: 'o' });
  const project = src.createProject({ orgId: org.id, slug: 'p', name: 'P' });
  const human = src.createPrincipal({ type: 'human', name: 'h' });
  const agent = src.createPrincipal({ type: 'agent', name: 'a' });
  const service = src.createPrincipal({ type: 'service', name: 's' });
  const work = src.createWork({ orgId: org.id, projectId: project.id, intent: 'x', requester: human.id });
  src.claimWork({ orgId: org.id, projectId: project.id, workId: work.id, principalId: agent.id });
  const session = src.startSession({ orgId: org.id, projectId: project.id, workId: work.id, principalId: agent.id });
  const change = src.submitChange({ orgId: org.id, projectId: project.id, workId: work.id, sessionId: session.id, baseCommit: 'base', headCommit: 'head' });
  const evidence1 = src.addEvidence({ orgId: org.id, projectId: project.id, changeId: change.id, subject: 't', claim: 'tests pass', type: 'test', producer: service.id, result: { status: 'pass' } });
  const evidence2 = src.addEvidence({ orgId: org.id, projectId: project.id, changeId: change.id, subject: 'e', claim: 'deterministic checks pass', type: 'eval', producer: service.id, result: { status: 'pass' } });
  const decision = src.makeDecision({ orgId: org.id, projectId: project.id, changeId: change.id, decision: 'accepted', decider: human.id, reasoning: 'ok' });
  const graph = src.queryWorkGraph(org.id, project.id, work.id);
  const serviceActivity = src.queryPrincipalActivity(org.id, project.id, service.id);
  const humanActivity = src.queryPrincipalActivity(org.id, project.id, human.id);
  return {
    org,
    project,
    human,
    agent,
    service,
    work,
    session,
    change,
    evidence1,
    evidence2,
    decision,
    graph,
    activity: serviceActivity,
    serviceActivity,
    humanActivity,
  };
}

function lifecycleSummary(store) {
  const src = new Source(tmp(), { store });
  src.initInstance({ name: 'test' });
  const org = src.createOrg({ name: 'o', slug: 'o' });
  const project = src.createProject({ orgId: org.id, slug: 'p', name: 'P' });
  const human = src.createPrincipal({ type: 'human', name: 'h' });
  const work = src.createWork({ orgId: org.id, projectId: project.id, intent: 'x', requester: human.id });
  return {
    projectId: project.id,
    ownerOrg: project.ownerOrg,
    workId: work.id,
    orgId: org.id,
    intent: work.intent,
    status: work.status,
    policy: src.getPolicy(org.id, project.id),
  };
}

// --- transaction semantics ------------------------------------------------

test('SqliteStore transaction commits atomically', () => {
  const store = new SqliteStore(tmp());
  store.transaction(() => {
    store.writeJson('a.json', { v: 1 });
    store.writeJson('b.json', { v: 2 });
  });
  assert.equal(store.readJson('a.json').v, 1);
  assert.equal(store.readJson('b.json').v, 2);
});

test('SqliteStore transaction rolls back all writes on failure', () => {
  const store = new SqliteStore(tmp());
  store.writeJson('pre.json', { v: 0 });
  assert.throws(() => {
    store.transaction(() => {
      store.writeJson('a.json', { v: 1 });
      store.writeJson('b.json', { v: 2 });
      throw new Error('boom');
    });
  });
  assert.equal(store.readJson('pre.json').v, 0); // pre-existing survives
  assert.equal(store.readJson('a.json'), null); // rolled back
  assert.equal(store.readJson('b.json'), null); // rolled back
});

test('SqliteStore nested transactions are re-entrant', () => {
  const store = new SqliteStore(tmp());
  store.transaction(() => {
    store.writeJson('a.json', { v: 1 });
    store.transaction(() => {
      store.writeJson('b.json', { v: 2 });
    });
  });
  assert.equal(store.readJson('a.json').v, 1);
  assert.equal(store.readJson('b.json').v, 2);
});

test('JSON store transaction is a no-op wrapper (documented limitation)', () => {
  const store = new Store(tmp());
  store.writeJson('a.json', { v: 1 });
  assert.throws(() => {
    store.transaction(() => {
      store.writeJson('b.json', { v: 2 });
      throw new Error('boom');
    });
  });
  // The JSON store does not roll back: b.json was already written.
  assert.equal(store.readJson('b.json').v, 2);
});

test('JSON store async contract avoids synchronous file I/O and serializes counters', async () => {
  const store = new Store(tmp());
  const originalRead = store.readJson;
  const originalWrite = store.writeJson;
  store.readJson = () => { throw new Error('sync read used'); };
  store.writeJson = () => { throw new Error('sync write used'); };
  await Promise.all(Array.from({ length: 100 }, () => store.nextIdAsync('work', 'W')));
  await store.writeJsonAsync('records/W1.json', { id: 'W1' });
  assert.deepEqual(await store.readJsonAsync('records/W1.json'), { id: 'W1' });
  assert.equal((await store.listJsonAsync('records')).length, 1);
  store.readJson = originalRead;
  store.writeJson = originalWrite;
  assert.equal((await store.getMetaAsync('counter:work')), 100);
});

// --- interface contract ----------------------------------------------------

test('JSON store publishes artifact bytes only after the complete write', async (t) => {
  const store = new Store(tmp());
  t.after(() => rmSync(store.root, { recursive: true, force: true }));
  const bytes = Buffer.from('complete artifact');
  const hash = createHash('sha256').update(bytes).digest('hex');
  const partial = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const write = fsp.writeFile;
  t.mock.method(fsp, 'writeFile', async (file, data, options) => {
    await write(file, data.subarray(0, 1), options);
    partial.resolve();
    await resume.promise;
    await fsp.appendFile(file, data.subarray(1));
  });
  const publication = store.putArtifactAsync(bytes);
  try {
    await partial.promise;
    assert.equal(await store.getArtifactAsync(hash), null);
    assert.equal(store.getArtifact(hash), null);
  } finally {
    resume.resolve();
  }
  assert.equal((await publication).hash, hash);
  assert.deepEqual(await store.getArtifactAsync(hash), bytes);
});

test('failed JSON publications remove staging files and allow subsequent writes', async (t) => {
  const store = new Store(tmp());
  t.after(() => rmSync(store.root, { recursive: true, force: true }));
  mkdirSync(path.join(store.root, 'blocked.json'));
  assert.throws(() => store.writeJson('blocked.json', { value: 1 }));
  await assert.rejects(store.writeJsonAsync('blocked.json', { value: 1 }));
  assert.deepEqual(readdirSync(store.root), ['blocked.json']);
  await store.writeJsonAsync('working.json', { value: 2 });
  assert.deepEqual(await store.readJsonAsync('working.json'), { value: 2 });
});

test('SqliteStore listJson returns direct children only', () => {
  const store = new SqliteStore(tmp());
  store.writeJson('orgs/O1/projects/P1/work/W1.json', { id: 'W1' });
  store.writeJson('orgs/O1/projects/P1/work/W2.json', { id: 'W2' });
  store.writeJson('orgs/O1/projects/P1/work/W3.json', { id: 'W3' });
  store.writeJson('orgs/O1/projects/P1/changes/C1.json', { id: 'C1' });
  assert.deepEqual(store.listJson('orgs/O1/projects/P1/work'), ['W1', 'W2', 'W3']);
  assert.deepEqual(store.listJson('orgs/O1/projects/P1/changes'), ['C1']);
  assert.deepEqual(store.listJson('orgs/O1/projects/P1/nonexistent'), []);
});

test('SqliteStore artifacts round-trip content-addressed bytes', () => {
  const store = new SqliteStore(tmp());
  const bytes = Buffer.from('artifact-bytes', 'utf8');
  const { hash } = store.putArtifact(bytes);
  const got = store.getArtifact(hash);
  assert.ok(Buffer.isBuffer(got));
  assert.equal(got.toString('utf8'), 'artifact-bytes');
  // Re-putting identical bytes yields the same hash (dedup).
  const again = store.putArtifact(Buffer.from('artifact-bytes', 'utf8'));
  assert.equal(again.hash, hash);
  assert.equal(store.getArtifact('deadbeef'), null);
});

// --- full vertical slice on SQLite -----------------------------------------

test('full vertical slice runs on SqliteStore', () => {
  const dir = tmp();
  const src = new Source(dir, { store: new SqliteStore(dir) });
  src.initInstance({ name: 'test' });
  const org = src.createOrg({ name: 'o', slug: 'o' });
  const project = src.createProject({ orgId: org.id, slug: 'p', name: 'P' });
  const human = src.createPrincipal({ type: 'human', name: 'h' });
  const agent = src.createPrincipal({ type: 'agent', name: 'a' });
  const service = src.createPrincipal({ type: 'service', name: 's' });
  const { repo, base, head } = seedRepo(src, org.id, project.id);

  const work = src.createWork({ orgId: org.id, projectId: project.id, intent: 'x', requester: human.id });
  src.claimWork({ orgId: org.id, projectId: project.id, workId: work.id, principalId: agent.id });
  const session = src.startSession({ orgId: org.id, projectId: project.id, workId: work.id, principalId: agent.id, baseCommit: base });
  const change = src.submitChange({ orgId: org.id, projectId: project.id, workId: work.id, sessionId: session.id, baseCommit: base, headCommit: head });

  src.addEvidence({ orgId: org.id, projectId: project.id, changeId: change.id, subject: 't', claim: 'tests pass', type: 'test', producer: service.id, artifact: 'artifact-bytes', result: { status: 'pass' } });
  src.addEvidence({ orgId: org.id, projectId: project.id, changeId: change.id, subject: 'e', claim: 'deterministic checks pass', type: 'eval', producer: service.id, result: { status: 'pass' } });

  const ev = src.evaluateChange({ orgId: org.id, projectId: project.id, changeId: change.id });
  assert.equal(ev.evaluation.ok, true);

  const decision = src.makeDecision({ orgId: org.id, projectId: project.id, changeId: change.id, decision: 'accepted', decider: human.id });
  const up = src.updateCanonicalState({ orgId: org.id, projectId: project.id, changeId: change.id, repoId: repo.id });
  assert.equal(up.ok, true);

  // Chain + artifact round-trip.
  const finalWork = src.getWork(org.id, project.id, work.id);
  assert.equal(finalWork.status, 'closed');
  assert.ok(finalWork.sessions.includes(session.id));
  assert.ok(finalWork.changes.includes(change.id));
  assert.ok(finalWork.decisions.includes(decision.id));

  const evidence = src.listEvidence(org.id, project.id);
  assert.equal(evidence.length, 2);
  const withArtifact = evidence.find((e) => e.artifactRef);
  const bytes = src.getArtifact(withArtifact.artifactRef.hash);
  assert.equal(bytes.toString('utf8'), 'artifact-bytes');

  const audit = src.readAudit();
  assert.ok(audit.some((e) => e.event === 'decision.make'));
  assert.ok(audit.some((e) => e.event === 'canonical.update'));
});

// --- cross-backend equivalence ---------------------------------------------

test('JSON and SQLite stores produce equivalent lifecycle results', () => {
  const run = (store) => {
    const dir = tmp();
    const src = new Source(dir, { store });
    src.initInstance({ name: 'test' });
    const org = src.createOrg({ name: 'o', slug: 'o' });
    const project = src.createProject({ orgId: org.id, slug: 'p', name: 'P' });
    const human = src.createPrincipal({ type: 'human', name: 'h' });
    const work = src.createWork({ orgId: org.id, projectId: project.id, intent: 'x', requester: human.id });
    return {
      project: src.getProject(org.id, project.id),
      work: src.getWork(org.id, project.id, work.id),
      policy: src.getPolicy(org.id, project.id),
    };
  };

  const jsonResult = run(new Store(tmp()));
  const sqliteResult = run(new SqliteStore(tmp()));

  // Stable fields (ignore timestamps) must match across backends.
  assert.equal(jsonResult.project.id, sqliteResult.project.id);
  assert.equal(jsonResult.project.slug, sqliteResult.project.slug);
  assert.equal(jsonResult.project.ownerOrg, sqliteResult.project.ownerOrg);
  assert.equal(jsonResult.work.id, sqliteResult.work.id);
  assert.equal(jsonResult.work.intent, sqliteResult.work.intent);
  assert.equal(jsonResult.work.status, sqliteResult.work.status);
  assert.deepEqual(jsonResult.policy, sqliteResult.policy);
});

if (PG_DSN) {
  test('JSON, SQLite, and Postgres stores produce equivalent lifecycle results', () => {
    const json = lifecycleSummary(new Store(tmp()));
    const sqlite = lifecycleSummary(new SqliteStore(tmp()));
    const pg = lifecycleSummary(new PostgresStore({ dsn: PG_DSN, schema: newUniqueSchema() }));

    assert.equal(json.ownerOrg, sqlite.ownerOrg);
    assert.equal(json.ownerOrg, pg.ownerOrg);
    assert.equal(json.intent, sqlite.intent);
    assert.equal(json.intent, pg.intent);
    assert.equal(json.status, sqlite.status);
    assert.equal(json.status, pg.status);
    assert.deepEqual(json.policy, sqlite.policy);
    assert.deepEqual(json.policy, pg.policy);
  });
}

test('JSON and SQLite query relationship APIs behave consistently', () => {
  const jsonSource = new Source(tmp());
  const jsonResult = buildRelationshipFixture(jsonSource);
  const jsonGraph = jsonResult.graph;

  const sqliteSource = new Source(tmp(), { store: new SqliteStore(tmp()) });
  const sqliteResult = buildRelationshipFixture(sqliteSource);
  const sqliteGraph = sqliteResult.graph;

  assert.equal(jsonGraph.workId, sqliteGraph.workId);
  assert.equal(jsonGraph.changes.length, 1);
  assert.equal(sqliteGraph.changes.length, 1);
  assert.equal(jsonGraph.changes[0].decisions.length, 1);
  assert.equal(sqliteGraph.changes[0].decisions.length, 1);
  assert.equal(jsonResult.serviceActivity.evidence.length, 2);
  assert.equal(sqliteResult.serviceActivity.evidence.length, 2);
  assert.equal(jsonResult.humanActivity.decisions.length, 1);
  assert.equal(sqliteResult.humanActivity.decisions.length, 1);
});

if (PG_DSN) {
  test('Postgres store supports relationship queries', () => {
    const store = new PostgresStore({ dsn: PG_DSN, schema: newUniqueSchema() });
    const src = new Source(tmp(), { store });
    const fixture = buildRelationshipFixture(src);
    const graph = fixture.graph;
    const { serviceActivity, humanActivity } = fixture;

    assert.ok(graph);
    assert.equal(graph.workId, fixture.work.id);
    assert.equal(graph.changes.length, 1);
    assert.equal(graph.changes[0].evidence.length, 2);
    assert.equal(graph.changes[0].decisions[0].decision.decision, 'accepted');
    assert.equal(serviceActivity.evidence.length, 2);
    assert.equal(humanActivity.decisions.length, 1);
    assert.equal(humanActivity.decisions[0].id, fixture.decision.id);
  });

  test('Postgres migration from JSON preserves relational data', () => {
    const schema = newUniqueSchema();
    const legacy = new Source(tmp());
    const legacyResult = buildRelationshipFixture(legacy);
    const pg = new PostgresStore({ dsn: PG_DSN, schema });
    const counts = pg.migrateFromStore(legacy.store);
    const migrated = new Source(legacy.dir, { store: pg });
    const graph = migrated.queryWorkGraph(legacyResult.org.id, legacyResult.project.id, legacyResult.work.id);
    const serviceActivity = migrated.queryPrincipalActivity(legacyResult.org.id, legacyResult.project.id, legacyResult.service.id);
    const humanActivity = migrated.queryPrincipalActivity(legacyResult.org.id, legacyResult.project.id, legacyResult.human.id);

    assert.equal(counts.orgs, 1);
    assert.equal(counts.works, 1);
    assert.equal(counts.projects, 1);
    assert.equal(graph.work.id, legacyResult.work.id);
    assert.equal(graph.changes[0].id, legacyResult.change.id);
    assert.equal(serviceActivity.evidence.length, 2);
    assert.equal(humanActivity.decisions.length, 1);
  });
}


for (const [name, create] of [['JSON', () => new Store(tmp())], ['SQLite', () => new SqliteStore(tmp())]]) {
  test(`${name} listing resumes after a missing cursor and isolates literal prefixes`, async () => {
    const store = create();
    try {
      store.writeJson('org_a/items/A.json', {});
      store.writeJson('org_a/items/C.json', {});
      store.writeJson('orgXa/items/B.json', {});
      store.writeJson('org_a/items/nested/child.json', {});
      assert.deepEqual(store.listJson('org_a/items'), ['A', 'C']);
      assert.deepEqual(store.listJson('org_a/items', { cursor: 'B', limit: 1 }), ['C']);
      assert.deepEqual(store.listJson('org_a/items', { cursor: 'Z', limit: 1 }), []);
      if (store.listJsonAsync) {
        assert.deepEqual(await store.listJsonAsync('org_a/items', { cursor: 'B', limit: 1 }), ['C']);
      }
    } finally { store.db?.close(); }
  });
}


for (const [name, create] of [['JSON', () => new Store(tmp())], ['SQLite', () => new SqliteStore(tmp())]]) {
  test(`${name} indexed listing preserves dotted and supplementary Unicode order`, () => {
    const store = create();
    const names = ['a', 'a.b', 'a-', 'a_', 'é', '\u{10000}', '\ue000'];
    try {
      for (const id of names) store.writeJson(`unicode/items/${id}.json`, { id });
      store.writeJson('unicode/items/nested/child.json', {});
      assert.deepEqual(store.listJson('unicode/items'), [...names].sort());
      let cursor; const actual = [];
      for (;;) { const page = store.listJson('unicode/items', { cursor, limit: 2 }); if (!page.length) break; actual.push(...page); cursor = page.at(-1); }
      assert.deepEqual(actual, [...names].sort());
    } finally { store.db?.close(); }
  });
}

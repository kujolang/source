import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(process.argv[2] || '.');
const load = file => import(pathToFileURL(path.join(root, 'src', file)).href);
const { planVerification } = await load('impact-planner.js');
const { VerificationDispatcher } = await load('verification-dispatcher.js');
const { verificationIdentity } = await load('verification.js');
const { PostgresStore } = await load('postgres-store.js');
const dsn = process.env.SOURCE_TEST_DATABASE_URL;
if (!dsn) throw new Error('provide a disposable SOURCE_TEST_DATABASE_URL');

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
async function measure(run) {
  const samplesMs = [];
  let result;
  for (let i = 0; i < 8; i++) {
    const start = performance.now();
    const current = await run();
    const elapsed = performance.now() - start;
    if (i) samplesMs.push(Number(elapsed.toFixed(3)));
    if (result) assert.deepEqual(current, result);
    result = current;
  }
  return { medianMs: [...samplesMs].sort((a, b) => a - b)[3], samplesMs, ...result };
}
const schema = `source_speed_${process.pid}`;
const store = new PostgresStore({ dsn, schema });
let projection;
try {
  await store.writeJsonAsync('orgs/O1/org.json', { id: 'O1' });
  await store.writeJsonAsync('orgs/O1/projects/P1/project.json', { id: 'P1' });
  await store.writeJsonAsync('principals/U1.json', { id: 'U1', name: 'Fixture', type: 'agent' });
  const decisions = Array.from({ length: 1_500 }, (_, i) => `D${i}`);
  const work = { id: 'W1', requester: 'U1', decisions, sessions: [] };
  await store.writeJsonAsync('orgs/O1/projects/P1/work/W1.json', { ...work, decisions: [] });
  await store.writeJsonAsync('orgs/O1/projects/P1/changes/C1.json', { id: 'C1', workId: 'W1' });
  await store.pool.query(`INSERT INTO "${schema}".decisions (id, org_id, project_id, change_id, decider_id, json)
    SELECT id, 'O1', 'P1', 'C1', 'U1', jsonb_build_object('id', id) FROM unnest($1::text[]) AS ids(id)`, [decisions]);
  let statements = 0;
  const run = store._runAsync.bind(store);
  const query = store._queryAsync.bind(store);
  store._runAsync = (...args) => { statements++; return run(...args); };
  store._queryAsync = (...args) => { statements++; return query(...args); };
  projection = await measure(async () => {
    statements = 0;
    await store.writeJsonAsync('orgs/O1/projects/P1/work/W1.json', work);
    return { statements };
  });
  const { rows } = await store.pool.query(`SELECT decision_id FROM "${schema}".work_decisions WHERE work_id = 'W1' ORDER BY decision_id COLLATE "C"`);
  assert.deepEqual(rows.map(row => row.decision_id), [...decisions].sort());
  Object.assign(projection, { rows: rows.length, sha256: digest(rows) });
} finally {
  await store.pool.query(`DROP SCHEMA "${schema}" CASCADE`);
  await store.closeAsync();
}

const check = {
  version: '1', command: ['npm', 'test'], toolVersions: { node: '26.12.1' }, environment: 'fixture',
  inputs: { packages: Array.from({ length: 15 }, (_, i) => `package-${i}`) }, externalState: {},
  deterministic: true, maxAgeMs: 60_000, producers: ['U1'],
};
let policyVisits = 0;
const policy = {
  version: '1', get securityPolicyVersion() { policyVisits++; return '1'; },
  checks: Array.from({ length: 80 }, (_, i) => ({ ...check, id: `gate-${i}`, dependsOn: i ? [`gate-${i - 1}`] : [] })),
};
const subject = { id: 'a'.repeat(64), baseCommit: 'b'.repeat(40), headCommit: 'c'.repeat(40), tree: 'd'.repeat(40) };
const prior = { checks: policy.checks.map(({ id }, i) => ({ checkId: id, identity: verificationIdentity(subject, policy, id), epoch: 1, jobId: `J${i}` })) };
const jobs = new Map(prior.checks.map(({ jobId }, i) => [jobId, { id: jobId, status: 'queued', dependsOn: i ? [`J${i - 1}`] : [] }]));
const report = { candidate: subject, branch: 'main' };
const source = {
  store: { lockJobLeaseAsync() {}, async getJobAsync({ id }) { return jobs.get(id); } },
  integration: {
    async load() { return { root: 'fixture', report, repo: { integrationPolicy: policy }, planner: { git: () => subject.baseCommit } }; },
    async read() { return prior; },
    async evaluatePrepared() { return { checks: policy.checks.map(({ id }) => ({ checkId: id, satisfied: false })), plan: {} }; },
  },
  async _asyncWrite() {}, async _asyncAudit() {},
};
const dispatcher = new VerificationDispatcher(source);
const verificationDispatch = await measure(async () => {
  policyVisits = 0;
  const result = await dispatcher._dispatchLocked({ orgId: 'O1', projectId: 'P1', candidateId: subject.id }, {});
  assert.ok(result.checks.every(entry => entry.action === 'coalesced'));
  return { policyVisits, checks: result.checks.length, sha256: digest(result.checks) };
});

const paths = Array.from({ length: 4_000 }, (_, i) => `src/feature-${i % 40}/file-${i}.js`);
const edges = Array.from({ length: 1_000 }, (_, i) => ({
  from: `src/component-${i}/`,
  to: i < 40 ? `src/feature-${i}/` : `src/component-${i - 40}/`,
}));
const impactPolicy = {
  impact: { version: '1', complete: true, coverage: ['src/'], dependencies: edges },
  checks: [
    { id: 'preflight', tier: 0 }, { id: 'integration', tier: 2 },
    ...Array.from({ length: 40 }, (_, i) => ({
      id: `optional-${i}`, tier: 1, optionalByImpact: true, paths: [`src/unaffected-${i}/`, `src/component-${995 + i}/`],
    })),
  ],
};
const largeCandidate = { proposals: [{ files: paths.map(file => ({ status: 'M', from: file, to: file })) }] };
const impactPlanning = await measure(() => {
  const result = planVerification(largeCandidate, impactPolicy);
  assert.equal(result.affected.length, 5000);
  return { affected: result.affected.length, checks: result.checks.length, sha256: digest(result) };
});
console.log(JSON.stringify({ projection, verificationDispatch, impactPlanning }, null, 2));

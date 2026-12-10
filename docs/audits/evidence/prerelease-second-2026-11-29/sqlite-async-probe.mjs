// Characterizes an OPEN integrity gap, not a passing rollback claim.
// Run from the repository root; all state is owned and removed afterward.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
const { Source } = await import(pathToFileURL(path.resolve('src/source.js')));
const { SqliteStore } = await import(pathToFileURL(path.resolve('src/sqlite-store.js')));
const root = await mkdtemp(path.join(tmpdir(), 'source-sqlite-async-probe-'));
const store = new SqliteStore(root);
try {
  const src = new Source(root, { store });
  const org = src.createOrg({ name: 'probe', slug: 'probe' });
  const project = src.createProject({ orgId: org.id, name: 'probe', slug: 'probe' });
  store.audit = () => { throw Error('audit unavailable'); };
  await assert.rejects(src.createWorkflowAsync({ orgId: org.id, projectId: project.id, name: 'probe', triggers: ['push'], jobs: [{ kind: 'test' }] }), /audit unavailable/);
  const workflows = await src.listWorkflowsAsync(org.id, project.id);
  assert.equal(workflows.length, 1, 'change this characterization only when implementing and verifying the rollback fix');
  console.log(JSON.stringify({ finding: 'H2-08', status: 'open', backend: 'SQLite', asyncTransactionImplemented: typeof store.transactionAsync === 'function', auditRejected: true, persistedWorkflows: workflows.length, impact: 'Failed asynchronous creation remains durable despite its rejected audit.' }, null, 2));
} finally { store.db.close(); await rm(root, { recursive: true, force: true }); }

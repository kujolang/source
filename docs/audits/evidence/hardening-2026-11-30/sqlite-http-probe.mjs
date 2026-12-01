import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SqliteStore } from '../../../../src/sqlite-store.js';
import { Source } from '../../../../src/source.js';
import { startServer } from '../../../../src/api.js';
async function setup(maxPending = 256) {
  const root = mkdtempSync(path.join(tmpdir(), 'source-http-probe-'));
  const store = new SqliteStore(root, { maxPending });
  const src = new Source(root, { store });
  const org = src.createOrg({ name: 'o', slug: 'o' });
  const project = src.createProject({ orgId: org.id, name: 'p', slug: 'p' });
  const principal = src.createPrincipal({ type: 'agent', name: 'agent' });
  const cap = src.capabilities.issue({ principalId: principal.id, scope: { org: org.id, project: project.id }, allowed: ['manage_work', 'read_context'] });
  const server = await startServer(src, { port: 0 });
  return { src, store, org, project, base: `http://127.0.0.1:${server.address().port}`, headers: { authorization: `Bearer ${cap.credential}`, 'content-type': 'application/json' }, close: async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); store.db.close(); rmSync(root, { recursive: true, force: true }); } };
}
const burst = await setup();
let statuses;
try {
  const post = async () => {
    const response = await fetch(`${burst.base}/o/${burst.org.id}/p/${burst.project.id}/work`, { method: 'POST', headers: burst.headers, body: JSON.stringify({ intent: 'probe' }), redirect: 'manual' });
    await response.text(); return response.status;
  };
  statuses = await Promise.all(Array.from({ length: 20 }, post));
  assert.ok(statuses.every(status => status >= 300 && status < 400));
  assert.equal((await burst.src.listWorkAsync(burst.org.id, burst.project.id)).length, 20);
  const audit = burst.store.audit.bind(burst.store);
  burst.store.audit = entry => { if (entry.event === 'work.create') throw Error('audit fault'); return audit(entry); };
  assert.equal(await post(), 400);
  assert.equal((await burst.src.listWorkAsync(burst.org.id, burst.project.id)).length, 20);
} finally { await burst.close(); }
const overload = await setup(0);
const entered = Promise.withResolvers(), release = Promise.withResolvers();
const owner = overload.store.transactionAsync(async () => { entered.resolve(); await release.promise; });
let overloadStatus;
try {
  await entered.promise;
  const response = await fetch(`${overload.base}/api/v1/orgs/${overload.org.id}/projects/${overload.project.id}/policy`, { headers: overload.headers });
  overloadStatus = response.status; await response.text(); assert.equal(overloadStatus, 503);
} finally { release.resolve(); await owner; await overload.close(); }
console.log(JSON.stringify({ concurrentHttpRequests: statuses.length, statuses, retainedWorks: 20, failedAuditAddedWorks: 0, overloadStatus, scope: 'Small local SQLite HTTP regression, not an agent-capacity benchmark.' }, null, 2));

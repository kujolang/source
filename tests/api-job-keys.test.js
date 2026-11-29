import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { freshSource } from './helpers.js';
import { startServer } from '../src/api.js';

test('job APIs reject ambiguous client keys and report replay conflicts as 409', async t => {
  const { src, dir, org, project, agent } = freshSource();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cap = src.capabilities.issue({ principalId: agent.id, scope: { org: org.id, project: project.id }, allowed: ['enqueue_job'] });
  let enqueued = 0;
  const keys = [];
  const enqueue = async job => { enqueued++; keys.push(job.dedupeKey); if (job.kind === 'conflict') throw Object.assign(Error('job idempotency key conflicts with an existing job'), { code: 'JOB_KEY_CONFLICT' }); return { ...job, id: 'J1' }; };
  src.store.enqueueJobAsync = enqueue;
  src.store.enqueueJobsAsync = async ({ jobs }) => Promise.all(jobs.map(enqueue));
  const server = await startServer(src, { port: 0 });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}/api/v1/orgs/${org.id}/projects/${project.id}/jobs`;
  const post = (batch, job) => fetch(base + (batch ? '/batch' : ''), { method: 'POST', headers: { authorization: `Bearer ${cap.credential}`, 'content-type': 'application/json' }, body: JSON.stringify(batch ? { jobs: [job] } : job) });
  for (const batch of [false, true]) {
    for (const dedupeKey of [{ first: 1 }, ['a'], 12, '']) {
      const response = await post(batch, { kind: 'test', dedupeKey });
      assert.equal(response.status, 400);
      assert.match((await response.json()).error, /dedupeKey/);
    }
  }
  assert.equal(enqueued, 0);
  for (const suffix of ['a', 'b']) {
    const response = await post(false, { kind: 'test', dedupeKey: 'x'.repeat(2048) + suffix });
    assert.equal(response.status, 202);
    await response.json();
  }
  assert.notEqual(keys[0], keys[1], 'valid long client keys retain full hashed identity');
  for (const batch of [false, true]) {
    const response = await post(batch, { kind: 'conflict', dedupeKey: 'valid-key' });
    assert.equal(response.status, 409);
    await response.json();
  }
});

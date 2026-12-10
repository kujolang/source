import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createGitHubActionsHandler } from '../src/action-runner.js';
import { GITHUB_ACTION_JOB_KIND } from '../src/job-queue.js';
import { startServer } from '../src/api.js';
import { gitHttpBackend } from '../src/git-http.js';
import { freshSource } from './helpers.js';
import { Source } from '../src/source.js';
import { SqliteStore } from '../src/sqlite-store.js';

async function fixture(t, options = {}) {
  const setup = freshSource();
  const server = await startServer(setup.src, { port: 0, ...options });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    rmSync(setup.dir, { recursive: true, force: true });
  });
  return { ...setup, base: `http://127.0.0.1:${server.address().port}` };
}

function post(base, route, data, headers = {}) {
  return fetch(base + route, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
    body: JSON.stringify(data),
  });
}

test('trusted TLS proxy origin, cookie flags, and session response caching agree', async (t) => {
  const { src, org, project, human, base } = await fixture(t, { trustProxy: true });
  const loginForm = { orgId: org.id, projectId: project.id, principalId: human.id, password: 'test-password-123' };
  const proxy = { 'x-forwarded-proto': 'https' };
  const origin = base.replace('http:', 'https:');
  const login = await post(base, '/login', loginForm, { ...proxy, origin });
  assert.equal(login.status, 200);
  assert.equal(login.headers.get('cache-control'), 'no-store');
  assert.match(login.headers.get('set-cookie'), /; Secure(?:;|$)/);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const { id } = await login.json();

  const page = await fetch(`${base}/o/${org.id}/p/${project.id}`, { headers: { cookie } });
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'no-store');

  const rejected = await post(base, '/logout', {}, { ...proxy, cookie, origin: 'https://other.example' });
  assert.equal(rejected.status, 403);
  assert.ok(await src.getHumanSessionAsync(id));
  const logout = await post(base, '/logout', {}, { ...proxy, cookie, origin });
  assert.equal(logout.status, 200);
  assert.equal(logout.headers.get('cache-control'), 'no-store');
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0; Secure/);
  assert.equal(await src.getHumanSessionAsync(id), null);
});

test('bootstrap delegates service actions within parent denials and expiry', async (t) => {
  const { src, org, project, human, agent, base } = await fixture(t);
  const scope = { orgId: org.id, projectId: project.id };
  const work = src.createWork({ ...scope, intent: 'session authority', requester: human.id });
  src.claimWork({ ...scope, workId: work.id, principalId: agent.id });
  const parent = src.capabilities.issue({
    principalId: agent.id, scope: { org: org.id, project: project.id }, allowed: ['start_session'],
    denied: ['submit_evidence'], ttlMs: 60_000,
  });
  const workRoute = `/api/v1/orgs/${org.id}/projects/${project.id}/work/${work.id}`;
  const response = await post(base, workRoute + '/sessions', {}, { authorization: `Bearer ${parent.credential}` });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const session = await response.json();
  assert.equal(session.capability.expiresAt, parent.expiresAt);
  assert.equal(src.capabilities.authorize(session.capability.credential, 'submit_evidence').ok, false);
  assert.equal(src.capabilities.authorize(session.capability.credential, 'submit_change').ok, true);
  const change = await post(base, workRoute + '/changes', { sessionId: session.id }, { authorization: `Bearer ${session.capability.credential}` });
  assert.equal(change.status, 201);
  assert.deepEqual(src.getSession(org.id, project.id, session.id).changes, [(await change.json()).id]);
});

test('JSON and management evidence submissions attribute the credential owner', async (t) => {
  const { src, org, project, human, agent, base } = await fixture(t);
  const scope = { orgId: org.id, projectId: project.id };
  const work = src.createWork({ ...scope, intent: 'collect evidence', requester: human.id });
  src.claimWork({ ...scope, workId: work.id, principalId: agent.id });
  const session = src.startSession({ ...scope, workId: work.id, principalId: agent.id });
  const change = src.submitChange({ ...scope, workId: work.id, sessionId: session.id });
  const cap = src.capabilities.issue({
    principalId: agent.id, scope: { org: org.id, project: project.id, work: work.id }, allowed: ['submit_evidence'],
  });
  const headers = { authorization: `Bearer ${cap.credential}` };
  const evidence = { type: 'test', claim: 'tests pass', subject: 'fixture' };
  const api = await post(base, `/api/v1/orgs/${org.id}/projects/${project.id}/changes/${change.id}/evidence`, evidence, headers);
  assert.equal(api.status, 201);
  assert.equal((await api.json()).producer, agent.id);
  const web = await post(base, `/o/${org.id}/p/${project.id}/c/${change.id}/evidence`, evidence, headers);
  assert.equal(web.status, 303);
  const persisted = src.getChange(org.id, project.id, change.id).evidence;
  assert.deepEqual(persisted.map(id => src.getEvidence(org.id, project.id, id).producer), [agent.id, agent.id]);
});

test('Git smart HTTP requires an explicit advertisement service', async (t) => {
  const { src, org, project, base } = await fixture(t);
  const repo = src.createRepository({ orgId: org.id, projectId: project.id, name: 'test' });
  const route = `/git/${org.id}/${project.id}/${repo.id}.git/info/refs`;
  assert.equal((await fetch(base + route)).status, 400);
});

test('Git CGI hands off protocol metadata without unrelated service environment', async (t) => {
  const fixtureKey = 'SOURCE_SECURITY_TEST_CONTEXT';
  const previous = process.env[fixtureKey];
  process.env[fixtureKey] = 'fixture-setting';
  t.after(() => {
    if (previous === undefined) delete process.env[fixtureKey];
    else process.env[fixtureKey] = previous;
  });
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const pending = gitHttpBackend({
    projectRoot: '/fixture',
    pathInfo: '/R1.git/info/refs',
    headers: { 'git-protocol': 'version=2' },
    spawnProcess: (_, __, { env }) => {
      assert.equal(env.GIT_PROJECT_ROOT, '/fixture');
      assert.equal(env.HTTP_GIT_PROTOCOL, 'version=2');
      assert.equal(env[fixtureKey], undefined);
      return child;
    },
  });
  child.stdout.end('Content-Type: text/plain\n\nbody');
  child.emit('close', 0);
  assert.equal((await pending).body.toString(), 'body');
});

test('JSON store record methods require relative paths', async (t) => {
  const { src } = await fixture(t);
  const absolutePath = path.resolve(src.dataRoot, 'instance.json');
  assert.throws(() => src.store.readJson(absolutePath), /invalid store path/);
  await assert.rejects(src.store.writeJsonAsync(absolutePath, {}), /invalid store path/);
  assert.ok(await src.store.readJsonAsync('instance.json'));
});

test('generic job submissions reserve GitHub Actions for dispatch', async (t) => {
  const { src, org, project, agent, base } = await fixture(t);
  const cap = src.capabilities.issue({
    principalId: agent.id, scope: { org: org.id, project: project.id }, allowed: ['enqueue_job'],
  });
  const route = `/api/v1/orgs/${org.id}/projects/${project.id}/jobs`;
  const headers = { authorization: `Bearer ${cap.credential}` };
  const job = { kind: GITHUB_ACTION_JOB_KIND, payload: {} };
  const single = await post(base, route, job, headers);
  assert.equal(single.status, 403);
  assert.match((await single.json()).error, /require workflow dispatch/);
  const batch = await post(base, route + '/batch', { jobs: [job] }, headers);
  assert.equal(batch.status, 403);
});

test('the GitHub Actions worker checks the scheduler receipt before acquiring resources', async () => {
  let admitted = 0;
  const handler = createGitHubActionsHandler({
    workspaceForJob: async () => { admitted++; return '/fixture'; },
    runner: { run: async () => ({ ok: true }) },
  });
  const payload = { workflowId: 'WF1', eventId: 'run-1', step: 0, parameters: { steps: [{ run: 'true' }] } };
  const job = { kind: GITHUB_ACTION_JOB_KIND, orgId: 'O1', projectId: 'P1' };
  await assert.rejects(handler(payload, job), /lacks workflow dispatch provenance/);
  assert.equal(admitted, 0);
  assert.deepEqual(await handler(payload, { ...job, dedupeKey: 'O1:P1:WF1:run-1:0' }), { ok: true });
  assert.equal(admitted, 1);
});

test('a failed grant rolls back session creation on SQLite', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'source-grant-rollback-'));
  const store = new SqliteStore(root);
  t.after(() => { store.db.close(); rmSync(root, { recursive: true, force: true }); });
  const src = new Source(root, { store });
  const org = src.createOrg({ name: 'Org', slug: 'org' });
  const project = src.createProject({ orgId: org.id, name: 'Project', slug: 'project' });
  const principal = src.createPrincipal({ type: 'agent', name: 'Agent' });
  const scope = { orgId: org.id, projectId: project.id };
  const work = src.createWork({ ...scope, intent: 'atomic session', requester: principal.id });
  src.claimWork({ ...scope, workId: work.id, principalId: principal.id });
  const parentCapability = src.capabilities.issue({
    principalId: principal.id, scope: { org: org.id, project: project.id }, allowed: ['start_session'],
  });
  const before = src.getWork(org.id, project.id, work.id);
  src.capabilities.issueAsync = async () => { throw Error('fixture issuance failed'); };
  await assert.rejects(src.startSessionWithCapabilityAsync({ ...scope, workId: work.id, principalId: principal.id, parentCapability }), /fixture issuance failed/);
  assert.deepEqual(src.getWork(org.id, project.id, work.id), before);
  assert.deepEqual(store.listJson(`orgs/${org.id}/projects/${project.id}/sessions`), []);
});

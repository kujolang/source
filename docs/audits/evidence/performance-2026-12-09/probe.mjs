import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const sourceRoot = path.resolve(process.argv[2] || '.');
const load = (module) => import(pathToFileURL(path.join(sourceRoot, 'src', module)).href);
const { SqliteStore } = await load('sqlite-store.js');
const { Source } = await load('source.js');
const { GitRepo } = await load('git.js');
const { renderProjectAsync, renderRepositoryAsync } = await load('web.js');
const { IntegrationPlanner, digest } = await load('integration-planner.js');
const { gitHttpBackend } = await load('git-http.js');

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
async function measure(run) {
  const samples = [];
  let result;
  for (let i = 0; i < 8; i++) {
    const start = performance.now();
    const current = await run(i);
    const elapsed = performance.now() - start;
    if (i) samples.push(Number(elapsed.toFixed(2)));
    if (result) assert.deepEqual(current, result);
    result = current;
  }
  const sorted = [...samples].sort((a, b) => a - b);
  return { medianMs: sorted[3], samplesMs: samples, ...result };
}

const root = await mkdtemp(path.join(tmpdir(), 'source-performance-1209-'));
const store = new SqliteStore(root);
try {
  const src = new Source(root, { store });
  const project = 'orgs/O1/projects/P1';
  const repositories = Array.from({ length: 3000 }, (_, i) => `R${i + 1}`);
  const fixture = { id: 'P1', name: 'Project', slug: 'project', repositories };
  store.transaction(() => {
    store.writeJson(`${project}/project.json`, fixture);
    for (const id of repositories) {
      store.writeJson(`${project}/repos/${id}.json`, { id, name: `fixture-${id}`, visibility: 'public', defaultBranch: 'main' });
    }
  });
  new GitRepo(src.getRepository('O1', 'P1', 'R1').barePath).init();
  let prepares = 0;
  const prepare = store.db.prepare.bind(store.db);
  store.db.prepare = (...args) => { prepares++; return prepare(...args); };
  let hydrated = 0;
  const batch = store.readJsonManyAsync.bind(store);
  store.readJsonManyAsync = async (...args) => {
    const rows = await batch(...args);
    hydrated += rows.length;
    return rows;
  };
  const resolve = await measure(async () => {
    hydrated = 0;
    const result = await src.resolveRepositoryAsync('O1', 'P1', 'fixture-R3000');
    assert.equal(result.id, 'R3000');
    return { id: result.id, hydrated: hydrated || 1 };
  });
  const projectPage = await measure(async () => {
    prepares = 0;
    const html = await renderProjectAsync(src, 'O1', 'P1');
    return { prepares, cards: (html.match(/source-repo-card__top/g) || []).length, sha256: hash(html) };
  });
  const visibility = await measure(async () => {
    prepares = 0;
    const updated = await src.updateProjectAsync({ orgId: 'O1', projectId: 'P1', visibility: 'public' });
    return { prepares, sha256: hash(updated) };
  });
  assert.equal(store.readJson(`${project}/repos/R3000.json`).visibility, 'public');
  let synchronousReads = 0;
  const getRepository = src.getRepository.bind(src);
  src.getRepository = (...args) => { synchronousReads++; return getRepository(...args); };
  const gitPage = await measure(async () => {
    synchronousReads = 0;
    const html = await renderRepositoryAsync(src, 'O1', 'P1', 'R1', 'main');
    return { synchronousReads, sha256: hash(html) };
  });
  // Drive the real planner with stable Git responses to isolate its path work.
  // Real subprocess behavior is covered by integration-planner.test.js.
  const oid = n => n.toString(16).padStart(40, '0');
  const baseCommit = oid(1);
  const proposals = Array.from({ length: 24 }, (_, i) => ({ id: `agent-${i}`, headCommit: oid(i + 2), baseCommit }));
  const planner = new IntegrationPlanner(root);
  planner.ancestryIndex = async () => (base) => base === baseCommit;
  planner.changes = async (_, head) => Array.from({ length: 400 }, (_, i) => {
    const file = i < 5 ? `shared/${i}` : `src/${head}/${i}`;
    return { status: 'M', from: file, to: file };
  });
  let checks = 0;
  planner.git = async (args) => {
    switch (args[0]) {
      case 'cat-file': checks++; return '';
      case 'merge-tree': return oid(500);
      case 'show': return '1000';
      case 'commit-tree': return oid(600);
      case 'rev-parse': return oid(500);
      case 'update-ref': return '';
      default: throw new Error(`unexpected Git command ${args[0]}`);
    }
  };
  const assembly = await measure(async () => {
    checks = 0;
    const report = await planner.assemble({ baseCommit, proposals, dependencyGroups: [['shared/'], ['absent/']] });
    return { checks, accepted: report.candidate.proposals.length, risks: report.risks.length, sha256: digest(report) };
  });
  const headers = Array.from({ length: 120 }, (_, i) => Buffer.from(`X-Trace-${i}: fixture-annotation\r\n`));
  const gitFraming = await measure(async () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const body = [];
    let response;
    const result = gitHttpBackend({
      projectRoot: root,
      pathInfo: '/fixture.git/info/refs',
      spawnProcess: () => child,
      stream: { onHeaders: ({ status, headers }) => { response = { status, headers }; }, onBody: chunk => body.push(chunk) },
    });
    const concat = Buffer.concat;
    let concatenatedBytes = 0;
    Buffer.concat = (chunks, size) => {
      concatenatedBytes += size ?? chunks.reduce((total, chunk) => total + chunk.length, 0);
      return concat(chunks, size);
    };
    try {
      for (const header of headers) child.stdout.write(header);
      child.stdout.write(Buffer.from('\r'));
      child.stdout.write(Buffer.from('\nfixture response'));
      child.emit('close', 0);
      await result;
    } finally {
      Buffer.concat = concat;
    }
    return { concatenatedBytes, sha256: hash({ response, body: Buffer.concat(body).toString() }) };
  });
  console.log(JSON.stringify({ resolve, projectPage, visibility, gitPage, assembly, gitFraming }, null, 2));
} finally {
  store.db.close();
  await rm(root, { recursive: true, force: true });
}

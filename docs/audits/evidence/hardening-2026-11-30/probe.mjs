import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setImmediate as turn } from 'node:timers/promises';
import { Source } from '../../../../src/source.js';
import { SqliteStore } from '../../../../src/sqlite-store.js';
const root = fileURLToPath(new URL('../../../../', import.meta.url));
const baseline = '3385616da23fb4563a60ab06548bef2becdb782e';
const output = path.join(root, 'audit-results/hardening-2026-11-30/probe-modules');
mkdirSync(output, { recursive: true });
async function historical(file, name) {
  const code = execFileSync('git', ['show', `${baseline}:src/${file}`], { cwd: root, encoding: 'utf8' })
    .replaceAll("from './", `from '${pathToFileURL(path.join(root, 'src')).href}/`);
  const target = path.join(output, file.replace('.js', '.mjs'));
  writeFileSync(target, code);
  return (await import(pathToFileURL(target).href))[name];
}
const BeforeSource = await historical('source.js', 'Source');
const BeforeStore = await historical('sqlite-store.js', 'SqliteStore');
async function sqlite(Type, Service) {
  const dir = mkdtempSync(path.join(tmpdir(), 'source-hardening-probe-'));
  const store = new Type(dir);
  try {
    const src = new Service(dir, { store });
    const org = src.createOrg({ name: 'o', slug: 'o' });
    const project = src.createProject({ orgId: org.id, name: 'p', slug: 'p' });
    store.audit = () => { throw Error('audit fault'); };
    await assert.rejects(src.createWorkflowAsync({ orgId: org.id, projectId: project.id, name: 'f', triggers: ['push'], jobs: [{ kind: 'test' }] }), /audit fault/);
    const persistedAfterFailedAudit = (await src.listWorkflowsAsync(org.id, project.id)).length;
    store.transaction(() => {
      const insert = store.db.prepare('INSERT INTO rate_limits VALUES (?, 1, 1)');
      for (let i = 0; i < 2000; i++) insert.run(`old-${i}`);
    });
    const sizes = [];
    for (let pass = 0; pass < 2; pass++) {
      store.transaction(() => { for (let i = 0; i < 1000; i++) store.allowRateLimit('active', 2000, 10000, 100); });
      sizes.push(store.db.prepare('SELECT count(*) AS n FROM rate_limits').get().n);
    }
    return { persistedAfterFailedAudit, rateRowsAfterEach1000Operations: sizes };
  } finally { store.db.close(); rmSync(dir, { recursive: true, force: true }); }
}
async function evidence(Type) {
  let active = 0, peak = 0;
  const src = new Type('/unused', { store: { readJsonAsync: async record => {
    peak = Math.max(peak, ++active); await turn(); active--;
    return { id: path.basename(record, '.json') };
  } } });
  const ids = Array.from({ length: 1000 }, (_, i) => `E${i}`);
  const rows = await src.getEvidenceManyAsync('O1', 'P1', ids);
  assert.deepEqual(rows.map(row => row.id), ids);
  return { requested: ids.length, returned: rows.length, peakPendingFixtureReads: peak };
}
console.log(JSON.stringify({ baseline, node: process.version,
  sqlite: { before: await sqlite(BeforeStore, BeforeSource), after: await sqlite(SqliteStore, Source) },
  evidence: { before: await evidence(BeforeSource), after: await evidence(Source) },
  limits: 'Fault injection and work counts, not production latency or agent-capacity measurements.'
}, null, 2));

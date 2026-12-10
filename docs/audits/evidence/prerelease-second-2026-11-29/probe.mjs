// Run from the repository root. Historical modules are temporary and ignored.
import { execFileSync } from 'node:child_process';
import { writeFile, mkdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
const root = process.cwd();
const out = path.join(root, 'audit-results/prerelease-second-2026-11-29');
await mkdir(out, { recursive: true });
for (const name of ['source', 'ratelimit']) {
  const original = execFileSync('git', ['show', `9a2ce9c:src/${name}.js`], { encoding: 'utf8' });
  await writeFile(path.join(out, `${name}-before.mjs`), original.replaceAll("from './", "from '../../src/"));
}
const { Source: BeforeSource } = await import(pathToFileURL(path.join(out, 'source-before.mjs')));
const { RateLimiter: BeforeLimiter } = await import(pathToFileURL(path.join(out, 'ratelimit-before.mjs')));
const { Source } = await import(pathToFileURL(path.join(root, 'src/source.js')));
const { RateLimiter } = await import(pathToFileURL(path.join(root, 'src/ratelimit.js')));
function saturation(Type) {
  const limiter = new Type({ maxKeys: 10000 });
  for (let i = 0; i < 10000; i++) limiter.allow(String(i), { limit: 1, windowMs: 60000 });
  let visits = 0;
  const entries = limiter.buckets[Symbol.iterator].bind(limiter.buckets);
  limiter.buckets[Symbol.iterator] = function* () { for (const entry of entries()) { visits++; yield entry; } };
  for (let i = 0; i < 100; i++) assert.equal(limiter.allow(`new${i}`, { limit: 1, windowMs: 60000 }), false);
  return { activeKeys: 10000, deniedRequests: 100, mapEntryVisits: visits };
}
async function hashing(Type) {
  let id = 0, ticks = 0;
  const records = new Map();
  const store = { nextIdAsync: async () => `U${++id}`, writeJsonAsync: async (key, value) => records.set(key, value), readJsonAsync: async key => records.get(key), auditAsync: async () => {} };
  const source = new Type('/unused', { store });
  const timer = setInterval(() => ticks++, 1);
  try { for (let i = 0; i < 8; i++) await source.createPrincipalAsync({ type: 'human', name: `human${i}`, password: 'long-test-password' }); }
  finally { clearInterval(timer); }
  for (let i = 1; i <= 8; i++) assert.equal(await source.verifyPrincipalPasswordAsync(`U${i}`, 'long-test-password'), true);
  return { humanCreations: 8, timerTicksDuringCreation: ticks, passwordsVerified: 8 };
}
async function visibility(Type) {
  let active = 0, peak = 0, individualReads = 0, individualWrites = 0;
  const readBatches = [], writeBatches = [], updated = new Set();
  const record = key => ({ id: key.split('/').at(-1).replace('.json', ''), visibility: 'private' });
  const yieldIO = async () => { peak = Math.max(peak, ++active); await new Promise(resolve => setImmediate(resolve)); active--; };
  const store = {
    async readJsonAsync(key) { individualReads++; await yieldIO(); return record(key); },
    async readJsonManyAsync(keys) { readBatches.push(keys.length); return keys.map(path => ({ path, json: record(path) })); },
    async writeJsonAsync(_key, value) { individualWrites++; await yieldIO(); if (value.id.startsWith('R')) { assert.equal(value.visibility, 'public'); updated.add(value.id); } },
    async writeJsonManyAsync(entries) { writeBatches.push(entries.length); for (const { obj } of entries) { assert.equal(obj.visibility, 'public'); updated.add(obj.id); } },
    audit() {},
  };
  const source = new Type('/unused', { store });
  source.getProjectAsync = async () => ({ id: 'P1', name: 'test', repositories: Array.from({ length: 2505 }, (_, i) => `R${i}`) });
  source._projectMutationAsync = (_o, _p, fn) => fn();
  await source.updateProjectAsync({ orgId: 'O1', projectId: 'P1', visibility: 'public' });
  assert.equal(updated.size, 2505);
  return { repositoriesUpdated: updated.size, peakPendingFixtureIO: peak, individualReads, individualWrites, readBatches, writeBatches };
}
console.log(JSON.stringify({ baseline: '9a2ce9c', node: process.version, saturation: { before: saturation(BeforeLimiter), after: saturation(RateLimiter) }, hashing: { before: await hashing(BeforeSource), after: await hashing(Source) }, visibility: { before: await visibility(BeforeSource), after: await visibility(Source) }, limits: 'Local work counts and event-loop progress; not end-to-end capacity or production latency.' }, null, 2));

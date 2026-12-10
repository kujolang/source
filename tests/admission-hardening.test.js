import test from 'node:test';
import assert from 'node:assert/strict';
import { RateLimiter } from '../src/ratelimit.js';
import { Source } from '../src/source.js';
import { createServer } from '../src/api.js';
import { freshSource } from './helpers.js';
import { rmSync } from 'node:fs';

test('saturated rate admission does not traverse every active client', () => {
  const limiter = new RateLimiter({ maxKeys: 10000 });
  for (let i = 0; i < 10000; i++) limiter.allow(String(i), { limit: 1, windowMs: 60000 });
  let visits = 0;
  const entries = limiter.buckets[Symbol.iterator].bind(limiter.buckets);
  limiter.buckets[Symbol.iterator] = function* () { for (const row of entries()) { visits++; yield row; } };
  for (let i = 0; i < 100; i++) assert.equal(limiter.allow(`new${i}`, { limit: 1, windowMs: 60000 }), false);
  assert.equal(visits, 0, 'saturated rejection must not scan the bucket map');
});

test('rate admission preserves mixed-window behavior and bounded expiry storage', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const limiter = new RateLimiter({ maxKeys: 8 });
  const reference = new Map();
  let random = 17;
  for (let i = 0; i < 3000; i++) {
    random = (random * 1664525 + 1013904223) >>> 0;
    t.mock.timers.tick(random % 3);
    const key = String(random % 13), windowMs = random % 31 + 1, limit = random % 4, cost = random % 3 + 1, now = Date.now();
    let allowed = true;
    if (reference.size >= 8 && !reference.has(key)) {
      for (const [k, b] of reference) { if (now >= b.resetAt) reference.delete(k); if (reference.size < 8) break; }
      if (reference.size >= 8) allowed = false;
    }
    if (allowed) {
      let b = reference.get(key);
      if (!b || now >= b.resetAt) { b = { count: 0, resetAt: now + windowMs }; reference.set(key, b); }
      allowed = b.count + cost <= limit;
      if (allowed) b.count += cost;
    }
    assert.equal(limiter.allow(key, { limit, windowMs, cost }), allowed, `step ${i}`);
    assert.ok(limiter.buckets.size <= 8);
    if (limiter.expirations) assert.equal(limiter.expirations.length, limiter.buckets.size);
  }
  limiter.reset();
  assert.equal(limiter.buckets.size, 0);
  if (limiter.expirations) assert.equal(limiter.expirations.length, 0);
});

test('invalid rate budgets cannot poison counters or reach delegated stores', async () => {
  for (const value of [NaN, Infinity, -1, 0]) assert.throws(() => new RateLimiter({ maxKeys: value }), /maxKeys/);
  let calls = 0;
  const limiter = new RateLimiter({ store: { allowRateLimitAsync: async () => { calls++; return true; } } });
  for (const options of [{ limit: NaN, windowMs: 1 }, { limit: 1, windowMs: NaN }, { limit: 1, windowMs: 100, cost: NaN }]) await assert.rejects(limiter.allowAsync('k', options), /rate/);
  assert.equal(calls, 0);
  const src = new Source('/unused', { store: {} });
  assert.throws(() => createServer(src, { rateLimit: { login: { limit: NaN } } }), /rate/);
});

test('project visibility updates hydrate and persist all 2505 repositories within batch admission', async () => {
  const ids = Array.from({ length: 2505 }, (_, i) => `R${i}`);
  let active = 0, peak = 0, written = 0;
  const sizes = [];
  const json = recordPath => ({ id: recordPath.split('/').at(-1).replace('.json', ''), visibility: 'private' });
  const store = {
    async readJsonAsync(recordPath) { peak = Math.max(peak, ++active); await new Promise(resolve => setImmediate(resolve)); active--; return json(recordPath); },
    async readJsonManyAsync(paths) { assert.ok(paths.length <= 1000); sizes.push(paths.length); return paths.map(path => ({ path, json: json(path) })); },
    async writeJsonAsync(_path, value) { peak = Math.max(peak, ++active); await new Promise(resolve => setImmediate(resolve)); active--; if (value.id.startsWith('R')) { assert.equal(value.visibility, 'public'); written++; } },
    async writeJsonManyAsync(entries) { assert.ok(entries.length <= 1000); for (const { obj } of entries) { assert.equal(obj.visibility, 'public'); written++; } },
    audit() {},
  };
  const src = new Source('/unused', { store });
  src.getProjectAsync = async () => ({ id: 'P1', name: 'project', repositories: ids });
  src._projectMutationAsync = (_o, _p, fn) => fn();
  await src.updateProjectAsync({ orgId: 'O1', projectId: 'P1', visibility: 'public' });
  assert.equal(written, 2505);
  assert.deepEqual(sizes, [1000, 1000, 505]);
  assert.ok(peak <= 32);
});

test('async human creation hashes without calling the synchronous password path', async t => {
  const { src, dir } = freshSource();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  src._hashPassword = () => { throw Error('blocking password hash'); };
  const principal = await src.createPrincipalAsync({ type: 'human', name: 'new human', password: 'long-test-password' });
  assert.equal(await src.verifyPrincipalPasswordAsync(principal.id, 'long-test-password'), true);
  assert.equal(Object.hasOwn(principal, 'passwordHash'), false);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readJsonBatch } from '../src/store-batch.js';

test('bulk reads preserve caller order and missing rows across bounded pages', async () => {
  const sizes = [];
  const store = { async readJsonManyAsync(paths) { sizes.push(paths.length); return [...paths].reverse().filter(p => p !== 'missing').map(path => ({ path, json: { path } })); } };
  const paths = [...Array.from({length:2505}, (_,i) => String(i)), 'missing', '0'];
  assert.deepEqual(await readJsonBatch(store, paths), paths.map(path => path === 'missing' ? null : { path }));
  assert.deepEqual(sizes, [1000,1000,507]);
});

test('fallback reads limit concurrent admission without truncation', async () => {
  let active = 0, peak = 0;
  const store = { async readJsonAsync(path) { peak = Math.max(peak, ++active); await new Promise(setImmediate); active--; return { path }; } };
  const paths = Array.from({length:101}, (_,i) => String(i));
  assert.deepEqual(await readJsonBatch(store, paths), paths.map(path => ({path})));
  assert.ok(peak <= 32); assert.equal(active, 0);
});

test('fallback reads drain admitted work before propagating a failure', async () => {
  let active = 0;
  let started = 0;
  const paths = Array.from({ length: 100 }, (_, index) => String(index));
  const store = { async readJsonAsync(path) {
    started++;
    active++;
    try {
      await new Promise(setImmediate);
      if (path === '0') throw new Error('fixture read failed');
      return { path };
    } finally {
      active--;
    }
  } };
  await assert.rejects(readJsonBatch(store, paths), /fixture read failed/);
  assert.equal(started, 32);
  assert.equal(active, 0);
});

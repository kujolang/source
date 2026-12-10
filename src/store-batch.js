import { mapConcurrent } from './concurrency.js';

// Bound database batch size and fallback admission without truncating callers.
export async function readJsonBatch(store, paths) {
  if (typeof store.readJsonManyAsync !== 'function') {
    return mapConcurrent(paths, 32, path => store.readJsonAsync ? store.readJsonAsync(path) : store.readJson(path));
  }
  const result = [];
  const size = 1000;
  for (let start = 0; start < paths.length; start += size) {
    const chunk = paths.slice(start, start + size);
    const rows = await store.readJsonManyAsync(chunk);
    const byPath = new Map(rows.map((row) => [row.path, row.json]));
    result.push(...chunk.map((path) => byPath.get(path) ?? null));
  }
  return result;
}

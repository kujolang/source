// Bound database batch size and fallback admission without truncating callers.
export async function readJsonBatch(store, paths) {
  const result = [];
  const size = typeof store.readJsonManyAsync === 'function' ? 1000 : 32;
  for (let start = 0; start < paths.length; start += size) {
    const chunk = paths.slice(start, start + size);
    if (typeof store.readJsonManyAsync === 'function') {
      const rows = await store.readJsonManyAsync(chunk);
      const byPath = new Map(rows.map((row) => [row.path, row.json]));
      result.push(...chunk.map((path) => byPath.get(path) ?? null));
    } else {
      result.push(...await Promise.all(chunk.map((path) => store.readJsonAsync ? store.readJsonAsync(path) : store.readJson(path))));
    }
  }
  return result;
}

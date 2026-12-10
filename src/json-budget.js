// Check the expanded JSON tree before serialization. YAML aliases can share
// exponentially large trees; a raw-input limit alone cannot bound that work.
export function assertJsonBudget(value, { maxBytes, label = 'JSON payload', maxDepth = 64, maxNodes = 100_000 } = {}) {
  let bytes = 0, nodes = 0;
  const active = new Set();
  const add = size => { bytes += size; if (bytes > maxBytes) throw new Error(`${label} too large`); };
  const string = text => {
    if (text.length > maxBytes) throw new Error(`${label} too large`);
    add(Buffer.byteLength(JSON.stringify(text)));
  };
  const visit = (item, depth) => {
    if (++nodes > maxNodes || depth > maxDepth) throw new Error(`${label} exceeds JSON complexity limit`);
    if (item == null || typeof item === 'undefined') { add(4); return; }
    if (typeof item === 'string') { string(item); return; }
    if (typeof item === 'boolean' || typeof item === 'number') { add(JSON.stringify(item).length); return; }
    if (typeof item !== 'object') throw new Error(`${label} must contain JSON data`);
    if (active.has(item)) throw new Error(`${label} contains a cycle`);
    if (!Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) throw new Error(`${label} must contain JSON data`);
    active.add(item);
    add(2);
    let count = 0;
    if (Array.isArray(item)) {
      for (const child of item) { if (count++) add(1); visit(child, depth + 1); }
    } else {
      for (const key of Object.keys(item)) {
        if (item[key] === undefined) continue;
        if (count++) add(1);
        string(key); add(1); visit(item[key], depth + 1);
      }
    }
    active.delete(item);
  };
  visit(value, 0);
  return bytes;
}

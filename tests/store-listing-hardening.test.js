import test from 'node:test';
import assert from 'node:assert/strict';
import { Source } from '../src/source.js';
const source = (store = {}) => new Source('/unused', { store });

test('organization and project bulk listings use their persisted record paths', async () => {
  const records = new Map([['orgs/O1/org.json', { id: 'O1' }], ['orgs/O1/projects/P1/project.json', { id: 'P1' }]]);
  const src = source({ listJsonAsync: async rel => rel === 'orgs' ? ['O1'] : ['P1'], readJsonManyAsync: async paths => paths.filter(path => records.has(path)).map(path => ({ path, json: records.get(path) })) });
  assert.deepEqual(await src.listOrgsAsync(), [{ id: 'O1' }]);
  assert.deepEqual(await src.listProjectsAsync('O1'), [{ id: 'P1' }]);
});

test('public record listings batch all 2505 entries without truncation', async () => {
  const sizes = [];
  const ids = Array.from({ length: 2505 }, (_, i) => `ID${i}`);
  const src = source({ listJsonAsync: async () => ids, readJsonManyAsync: async paths => { assert.ok(paths.length <= 1001); sizes.push(paths.length); return paths.map(path => ({ path, json: { path } })); } });
  for (const call of [() => src.listOrgsAsync(), () => src.listProjectsAsync('O'), () => src.listOrgMembersAsync('O', { limit: null }), () => src.listWorkflowsAsync('O','P'), () => src.listChangesAsync('O','P', { limit: null }), () => src.listEvidenceAsync('O','P', { limit: null })]) {
    sizes.length = 0;
    assert.equal((await call()).length, 2505);
    assert.deepEqual(sizes, [1000, 1000, 505]);
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { planVerification } from '../src/impact-planner.js';

const policy = { impact: { version: '1', complete: true, coverage: ['src/', 'docs/', 'package.json'], dependencies: [{ from: 'src/api/', to: 'src/shared/' }, { from: 'src/ui/', to: 'src/api/' }] }, checks: [
  { id: 'format', tier: 0, optionalByImpact: true, paths: ['unaffected/'] },
  { id: 'unit-api', tier: 1, optionalByImpact: true, paths: ['src/api/'] },
  { id: 'unit-ui', tier: 1, optionalByImpact: true, paths: ['src/ui/'] },
  { id: 'unit-other', tier: 1, optionalByImpact: true, paths: ['src/other/'] },
  { id: 'combined', tier: 2, optionalByImpact: true, paths: ['unaffected/'] },
  { id: 'always-security', tier: 3 },
] };
const candidate = (...paths) => ({ proposals: [{ files: paths.map((file) => ({ status: 'M', from: file, to: file })) }] });

test('impact follows transitive dependencies without dropping mandatory checks', () => {
  const plan = planVerification(candidate('src/shared/data.js'), policy);
  assert.deepEqual(plan.checks.map((check) => check.id), ['format', 'unit-api', 'unit-ui', 'combined', 'always-security']);
  assert.equal(plan.omitted[0].id, 'unit-other');
  assert.equal(plan.conservative, false);
});

test('optional applicability retains transitive prerequisites of mandatory checks', () => {
  const changed = structuredClone(policy);
  changed.checks.find((check) => check.id === 'combined').dependsOn = ['unit-other'];
  changed.checks.find((check) => check.id === 'unit-other').dependsOn = ['unit-ui'];
  const plan = planVerification(candidate('docs/guide.md'), changed);
  assert.ok(plan.checks.some((check) => check.id === 'unit-other'));
  assert.ok(plan.checks.some((check) => check.id === 'unit-ui'));
  assert.ok(!plan.omitted.some((check) => check.id === 'unit-other'));
});

test('unknown, sensitive, release, historical failure and incomplete inputs require every check', () => {
  for (const file of ['unknown.txt', 'package.json', 'src/auth/session.js', 'src/schema.sql', 'src/generated/result.js', 'src/public-api/index.js']) {
    assert.equal(planVerification(candidate(file), policy).checks.length, policy.checks.length, file);
  }
  for (const model of [{}, { ...policy.impact, complete: false }, { ...policy.impact, release: true }, { ...policy.impact, failurePaths: ['src/shared/'] }]) {
    assert.equal(planVerification(candidate('src/shared/a.js'), { ...policy, impact: model }).checks.length, policy.checks.length);
  }
  assert.equal(planVerification({ proposals: [{}] }, policy).checks.length, policy.checks.length);
  assert.equal(planVerification(candidate('../escape'), policy).checks.length, policy.checks.length);
});

test('rename source paths and dependency cycles remain conservatively accounted for', () => {
  const renamed = { proposals: [{ files: [{ status: 'R100', from: 'src/api/old.js', to: 'docs/new.md' }] }] };
  const cyclic = structuredClone(policy); cyclic.impact.dependencies.push({ from: 'src/shared/', to: 'src/ui/' });
  const plan = planVerification(renamed, cyclic);
  assert.ok(plan.checks.some((check) => check.id === 'unit-api'));
  assert.ok(plan.checks.some((check) => check.id === 'unit-ui'));
  const unspecified = structuredClone(policy); delete unspecified.checks[0].tier;
  assert.equal(planVerification(candidate('docs/readme.md'), unspecified).checks.length, policy.checks.length);
});

test('malformed inventory fails conservatively and sensitive transitive consumers select all checks', () => {
  for (const input of [{ proposals: [null] }, { proposals: [{ files: [null] }] }]) assert.equal(planVerification(input, policy).conservative, true);
  const model = structuredClone(policy);
  model.impact.dependencies.push({ from: 'src/auth/', to: 'src/shared/' });
  assert.equal(planVerification(candidate('src/shared/a.js'), model).checks.length, model.checks.length);
  model.impact.dependencies = [null];
  assert.equal(planVerification(candidate('src/shared/a.js'), model).conservative, true);
});


test('worklist closure is invariant to reversed edges, cycles and overlapping prefixes', () => {
  const edges = Array.from({ length: 200 }, (_, i) => ({ from: `src/unit-${String(i+1).padStart(3,'0')}/`, to: `src/unit-${String(i).padStart(3,'0')}/` }));
  edges.push({ from: 'src/unit-000/', to: 'src/unit-200/' }, { from: 'src/consumer/', to: 'src/unit-100/deeper/' });
  const input = candidate('src/unit-000/file');
  const model = { ...policy, impact: { ...policy.impact, dependencies: edges } };
  const expected = planVerification(input, model);
  let reads = 0;
  const reversed = [...edges].reverse().map(edge => ({ from: edge.from, get to() { reads++; return edge.to; } }));
  assert.deepEqual(planVerification(input, { ...model, impact: { ...model.impact, dependencies: reversed } }), expected);
  assert.ok(expected.affected.includes('src/consumer/'));
  assert.ok(reads <= edges.length * 2, 'edge inputs are validated and captured once');
});


test('impact prefix lookup matches fixed-point closure for ancestors, descendants and Unicode', () => {
  const roots = ['src/a', 'src/ab', 'src/a/inner', 'src/é/', 'src/😀/', 'src/😀/tail', 'src/other/'];
  const related = (a, b) => a.startsWith(b) || b.startsWith(a);
  for (let round = 0; round < 20; round++) {
    const edges = roots.flatMap((from, i) => roots.flatMap((to, j) =>
      (i * 13 + j * 7 + round) % 17 < 3 ? [{ from, to }] : []));
    const files = [roots[round % roots.length], `${roots[(round + 3) % roots.length]}/file.js`];
    const reached = new Set(files);
    for (let previous = -1; previous !== reached.size;) {
      previous = reached.size;
      for (const { from, to } of edges) if ([...reached].some(file => related(file, to))) reached.add(from);
    }
    const optional = roots.map((root, i) => ({ id: `probe-${i}`, tier: 1, optionalByImpact: true, paths: [`${root}/probe`] }));
    const model = { ...policy, checks: [...policy.checks, ...optional], impact: { ...policy.impact, dependencies: edges.reverse() } };
    const result = planVerification(candidate(...files), model);
    assert.equal(result.conservative, false);
    assert.deepEqual(result.affected, [...reached].sort());
    for (const check of optional) {
      assert.equal(result.checks.some(entry => entry.id === check.id), [...reached].some(file => related(file, check.paths[0])));
    }
  }
});

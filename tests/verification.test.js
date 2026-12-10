import test from 'node:test';
import assert from 'node:assert/strict';
import { digest } from '../src/integration-planner.js';
import { validateVerificationPolicy, verificationIdentity, verificationIdentities, createVerificationReceipt, evaluateVerification } from '../src/verification.js';

const candidate = { id: 'a'.repeat(64), headCommit: 'b'.repeat(40), tree: 'c'.repeat(40) };
const policy = { version: '1', securityPolicyVersion: '1', checks: [{
  id: 'integration', version: '1', command: ['npm', 'test'], toolVersions: { node: '26.12.1' },
  environment: 'image:sha256:exact', inputs: { lockfile: 'hash-1' }, externalState: { contract: 'v1' },
  deterministic: true, maxAgeMs: 60_000, producers: ['verifier'],
}] };
function receipt(status = 'pass', now = 10_000) {
  const check = policy.checks[0];
  return createVerificationReceipt({ candidate, policy, checkId: check.id, producer: { id: 'verifier', type: 'service' }, now,
    artifactRef: { hash: 'd'.repeat(64) }, execution: {
      identity: verificationIdentity(candidate, policy, check.id), commit: candidate.headCommit, tree: candidate.tree,
      command: check.command, environment: check.environment, inputs: check.inputs, toolVersions: check.toolVersions,
      externalState: check.externalState, status, durationMs: 100, startedAt: now - 100, finishedAt: now,
    },
  });
}

test('verification scheduling rejects unknown dependencies, cycles and invalid resource controls', () => {
  for (const update of [{ dependsOn: ['absent'] }, { dependsOn: ['integration'] }, { priority: 101 }, { maxAttempts: 0 }, { dependsOn: ['a', 'a'] }]) {
    const changed = structuredClone(policy); Object.assign(changed.checks[0], update);
    assert.throws(() => validateVerificationPolicy(changed), /verification/);
  }
  const changed = structuredClone(policy);
  changed.checks.push({ ...changed.checks[0], id: 'preflight' });
  changed.checks[0].dependsOn = ['preflight'];
  assert.equal(validateVerificationPolicy(changed), changed);
});

test('verification binds every policy input and exact candidate, not a similar diff', () => {
  const saved = receipt();
  assert.equal(evaluateVerification({ candidate, policy, receipts: [saved], now: 11_000 }).ok, true);
  for (const key of ['id', 'headCommit', 'tree']) {
    const modified = { ...candidate, [key]: 'e'.repeat(candidate[key].length) };
    assert.equal(evaluateVerification({ candidate: modified, policy, receipts: [saved], now: 11_000 }).ok, false);
  }
  for (const [key, value] of Object.entries({ version: '2', environment: 'new-image', inputs: { lockfile: 'hash-2' }, externalState: { contract: 'v2' }, toolVersions: { node: 'new' }, command: ['npm', 'run', 'other'] })) {
    const changed = structuredClone(policy); changed.checks[0][key] = value;
    assert.equal(evaluateVerification({ candidate, policy: changed, receipts: [saved], now: 11_000 }).ok, false, key);
  }
  assert.equal(evaluateVerification({ candidate, policy: { ...policy, securityPolicyVersion: '2' }, receipts: [saved], now: 11_000 }).ok, false);
});

test('expiry, later failure, corruption and environment-dependent reuse fail closed', () => {
  const saved = receipt();
  assert.equal(evaluateVerification({ candidate, policy, receipts: [saved], now: saved.expiresAt }).ok, false);
  assert.equal(evaluateVerification({ candidate, policy, receipts: [saved, receipt('fail', 11_000)], now: 11_000 }).ok, false);
  const corrupt = structuredClone(saved); corrupt.execution.status = 'fail';
  assert.equal(evaluateVerification({ candidate, policy, receipts: [corrupt], now: 11_000 }).ok, false);
  assert.equal(evaluateVerification({ candidate, policy, receipts: [saved], now: 11_000, forReuse: true }).ok, true);
  const dependent = structuredClone(policy); dependent.checks[0].deterministic = false;
  assert.match(evaluateVerification({ candidate, policy: dependent, receipts: [], forReuse: true }).checks[0].reason, /must rerun/);
});

test('producer and original execution metadata must match independently of artifact hashing', () => {
  const saved = receipt();
  const args = { candidate, policy, checkId: 'integration', producer: { id: 'verifier', type: 'service' }, execution: saved.execution, artifactRef: saved.artifactRef, now: 10_000 };
  for (const producer of [{ id: 'agent', type: 'agent' }, { id: 'other', type: 'service' }, { id: 'verifier', type: 'human' }]) {
    assert.throws(() => createVerificationReceipt({ ...args, producer }), /untrusted/);
  }
  assert.equal(createVerificationReceipt({ ...args, now: 11_000 }).id, saved.id, 'redelivery retains receipt identity');
  assert.throws(() => createVerificationReceipt({ ...args, artifactRef: null }), /artifact/);
  assert.throws(() => createVerificationReceipt({ ...args, execution: { ...saved.execution, tree: 'f'.repeat(40) } }), /exact candidate/);
  assert.throws(() => createVerificationReceipt({ ...args, execution: { ...saved.execution, inputs: {} } }), /inputs differ/);
  assert.throws(() => createVerificationReceipt({ ...args, execution: { ...saved.execution, finishedAt: 20_000 } }), /time/);
  assert.throws(() => validateVerificationPolicy({ ...policy, checks: [] }), /1-100/);
  assert.notEqual(digest(policy), digest({ ...policy, version: '2' }));
});


test('many selected checks hash each receipt once and preserve latest failure ties', () => {
  const multi = structuredClone(policy);
  multi.checks = Array.from({ length: 20 }, (_, i) => ({ ...multi.checks[0], id: `check-${i}` }));
  const receipts = multi.checks.flatMap((check) => ['pass', 'fail'].map(status => {
    const execution = { ...receipt(status).execution, identity: verificationIdentity(candidate, multi, check.id) };
    return createVerificationReceipt({ candidate, policy: multi, checkId: check.id, producer: { id: 'verifier', type: 'service' }, execution, artifactRef: { hash: 'd'.repeat(64) }, now: 10000 });
  }));
  let visits = 0;
  const observed = receipts.map(r => Object.defineProperty({ ...r }, 'version', { enumerable: true, get() { visits++; return r.version; } }));
  const result = evaluateVerification({ candidate, policy: multi, receipts: observed, now: 11000 });
  assert.equal(visits, receipts.length);
  assert.equal(result.ok, false);
  assert.ok(result.checks.every(check => check.reason === 'latest execution fail'));
  assert.deepEqual(result, evaluateVerification({ candidate, policy: multi, receipts: [...receipts].reverse(), now: 11000 }));
});

test('verification selects the same receipt as stable precedence ordering without sorting history', () => {
  const base = receipt();
  let seed = 123;
  const receipts = Array.from({ length: 1000 }, (_, i) => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const { id, recordedAt, ...content } = base;
    content.execution = { ...content.execution, finishedAt: 9900 + seed % 100, status: ['pass', 'fail', 'cancelled'][i % 3] };
    content.artifactRef = { hash: i.toString(16).padStart(64, '0') };
    content.producer = i % 7 ? 'verifier' : 'untrusted';
    return { ...content, recordedAt: i % 5, id: digest(content) };
  });
  const compare = (a, b) => b.execution.finishedAt - a.execution.finishedAt || Number(a.execution.status === 'pass') - Number(b.execution.status === 'pass') || b.recordedAt - a.recordedAt || a.id.localeCompare(b.id);
  for (const ordered of [receipts, [...receipts].reverse()]) {
    const expected = ordered.filter(r => r.producer === 'verifier').sort(compare)[0];
    const result = evaluateVerification({ candidate, policy, receipts: ordered, now: 11000 });
    assert.equal(result.checks[0].receiptId, expected.id);
    assert.equal(result.ok, expected.execution.status === 'pass');
    const expired = ordered.map(r => { const { id, recordedAt, ...content } = r; content.expiresAt = 10000; return { ...content, recordedAt, id: digest(content) }; });
    assert.equal(evaluateVerification({ candidate, policy, receipts: expired, now: 11000 }).checks[0].reason, 'receipt expired');
  }
});


test('batched verification identities match individually verified identities and share one policy read', () => {
  const definitions = Array.from({ length: 35 }, (_, i) => ({
    ...policy.checks[0], id: `check-${i}`, dependsOn: i ? [`check-${i - 1}`] : [],
  }));
  let policyReads = 0;
  const current = { ...policy, checks: definitions, get securityPolicyVersion() { policyReads++; return '1'; } };
  const ids = definitions.map(({ id }) => id).reverse();
  const expected = ids.map(id => [id, verificationIdentity(candidate, current, id)]);
  policyReads = 0;
  assert.deepEqual([...verificationIdentities(candidate, current, ids)], expected);
  assert.equal(policyReads, 2, 'one policy validation and one canonical policy hash');
  assert.throws(() => verificationIdentities(candidate, current, ['missing']), /not required/);
  const changed = { ...current, securityPolicyVersion: '2' };
  assert.notEqual(verificationIdentities(candidate, changed, ids).get(ids[0]), expected[0][1]);
});

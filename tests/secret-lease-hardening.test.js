import test from 'node:test';
import assert from 'node:assert/strict';
import { SecretLeaseBroker } from '../src/action-runner.js';

test('secret admission includes pending providers and rejects excess concurrent issuance', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const broker = new SecretLeaseBroker({ identity: 'agent', maxActiveLeases: 1, audit: () => {}, resolve: async () => { calls++; await gate; return { env: {} }; } });
  const results = Promise.allSettled(Array.from({ length: 10 }, () => broker.issue({}, {})));
  await new Promise(resolve => setImmediate(resolve));
  release();
  const settled = await results;
  assert.equal(calls, 1);
  assert.equal(settled.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(broker.metrics().activeLeases, 1);
});

test('failed issuance revokes the provider grant and preserves the original audit error', async () => {
  let revoked = 0;
  const broker = new SecretLeaseBroker({ identity: 'agent', resolve: async () => ({ env: { TOKEN: 'fixture' } }), revoke: async () => { revoked++; }, audit: event => { throw new Error(event.event); } });
  await assert.rejects(broker.issue({}, {}), /secret_lease_issued/);
  assert.equal(revoked, 1);
  assert.equal(broker.metrics().activeLeases, 0);
  assert.equal(broker.metrics().issued, 0);
});

test('failed revocation keeps a failed grant tracked and consumes capacity', async () => {
  const broker = new SecretLeaseBroker({ identity: 'agent', maxActiveLeases: 1, resolve: async () => ({ env: {} }), revoke: async () => { throw Error('provider unavailable'); }, audit: async () => { throw Error('audit unavailable'); } });
  await assert.rejects(broker.issue({}, {}), /audit unavailable/);
  assert.equal(broker.metrics().activeLeases, 1);
  await assert.rejects(broker.issue({}, {}), /capacity/);
});

test('provider and audit latency cannot return expired secrets', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  for (const slow of ['provider', 'audit']) {
    let revoked = 0;
    const broker = new SecretLeaseBroker({ identity: 'agent', leaseMs: 1000,
      resolve: async () => { if (slow === 'provider') t.mock.timers.tick(1001); return { env: {} }; },
      audit: async event => { if (slow === 'audit' && event.event === 'secret_lease_issued') t.mock.timers.tick(1001); },
      revoke: async () => { revoked++; },
    });
    await assert.rejects(broker.issue({}, {}), /expired/);
    assert.equal(revoked, 1);
    assert.equal(broker.metrics().pendingLeases, 0);
    assert.equal(broker.metrics().issued, 0);
  }
});

test('broker tracks the shorter expiry actually granted by a provider', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const expiry = new Date(Date.now() + 1000).toISOString();
  const broker = new SecretLeaseBroker({ identity: 'agent', resolve: async () => ({ env: {}, expiresAt: expiry }), audit: () => {} });
  const { leaseId } = await broker.issue({}, {});
  assert.equal(broker.activeLeases.get(leaseId).expiresAt, expiry);
  t.mock.timers.tick(1001);
  assert.equal(broker.metrics().activeLeases, 0);
});

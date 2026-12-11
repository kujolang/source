import test from 'node:test';
import assert from 'node:assert/strict';
import { SourceWorker } from '../src/worker.js';

const waitFor = async (predicate, timeoutMs = 2_000) => {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('worker test timed out');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
};

test('worker bounds handler concurrency and stops gracefully', async () => {
  const jobs = Array.from({ length: 20 }, (_, index) => ({ id: `J${index}`, kind: 'batch', payload: { index } }));
  let active = 0;
  let maxActive = 0;
  let completed = 0;
  const queue = {
    async claim({ limit }) { return jobs.splice(0, limit); },
    async complete() { completed += 1; },
    async fail() { assert.fail('unexpected failure'); },
    async extend() { return true; },
  };
  const worker = new SourceWorker({
    queue,
    workerId: 'worker-1',
    concurrency: 4,
    pollMs: 1,
    handlers: {
      batch: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
      },
    },
  });
  worker.start();
  await waitFor(() => completed === 20);
  await worker.stop();
  assert.equal(maxActive, 4);
  assert.deepEqual(worker.metrics(), { claimed: 20, completed: 20, failed: 0, errors: 0, activeJobs: 0, stopping: true });
});

test('worker routes handler failures to retry/failure state', async () => {
  let claimed = true;
  let failure;
  const queue = {
    async claim() {
      if (!claimed) return [];
      claimed = false;
      return [{ id: 'J1', kind: 'missing', payload: {} }];
    },
    async complete() { assert.fail('unexpected completion'); },
    async fail(args) { failure = args; },
    async extend() { return true; },
  };
  const worker = new SourceWorker({ queue, workerId: 'worker-2', pollMs: 1, handlers: {} });
  worker.start();
  await waitFor(() => Boolean(failure));
  await worker.stop();
  assert.match(failure.error, /no handler registered/);
  assert.equal(failure.workerId, 'worker-2');
});

test('worker survives transient queue outages and reports errors', async () => {
  let claimAttempts = 0;
  let completed = false;
  const errors = [];
  const queue = {
    async claim() {
      claimAttempts += 1;
      if (claimAttempts < 3) throw new Error('database unavailable');
      if (completed) return [];
      return [{ id: 'J-recovered', kind: 'recover', payload: {} }];
    },
    async complete() { completed = true; },
    async fail() { assert.fail('unexpected failure'); },
    async extend() { return true; },
  };
  const worker = new SourceWorker({
    queue,
    workerId: 'worker-recovery',
    pollMs: 1,
    errorBackoffMs: 1,
    onError: (error) => errors.push(error.message),
    handlers: { recover: async () => {} },
  });
  worker.start();
  await waitFor(() => completed);
  await worker.stop();
  assert.equal(claimAttempts >= 3, true);
  assert.deepEqual(errors, ['database unavailable', 'database unavailable']);
  assert.equal(worker.lastError.message, 'database unavailable');
});

test('worker shutdown has a bounded drain and leaves hung leases recoverable', async () => {
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  let claimed = false;
  const queue = {
    async claim() {
      if (claimed) return [];
      claimed = true;
      return [{ id: 'J1', kind: 'blocked', payload: {}, leaseToken: 'lease-1', maxAttempts: 2 }];
    },
    async extend() {},
    async complete() {},
    async fail() {},
  };
  const worker = new SourceWorker({
    queue,
    workerId: 'shutdown-test',
    pollMs: 1,
    shutdownTimeoutMs: 10,
    handlers: { blocked: async () => blocked },
  });
  worker.start();
  await waitFor(() => claimed);
  assert.equal(await worker.stop(), false);
  release();
  await waitFor(() => worker.running === null);
});

test('worker times out a hung handler and aborts its signal before retry routing', async () => {
  let failure;
  let observedSignal;
  const queue = {
    async claim() {
      if (failure) return [];
      return [{ id: 'J-timeout', kind: 'timeout', payload: {}, leaseToken: 'lease-timeout', maxAttempts: 2 }];
    },
    async extend() {},
    async complete() { assert.fail('timed out handler must not complete'); },
    async fail(args) { failure = args; },
  };
  const worker = new SourceWorker({
    queue,
    workerId: 'timeout-test',
    pollMs: 1,
    handlerTimeoutMs: 10,
    handlers: { timeout: async (_payload, _job, { signal }) => {
      observedSignal = signal;
      await new Promise(() => {});
    } },
  });
  worker.start();
  await waitFor(() => Boolean(failure));
  await worker.stop();
  assert.match(failure.error, /handler exceeded 10ms/);
  assert.equal(observedSignal.aborted, true);
});

test('worker jitters idle polling and outage backoff to avoid fleet synchronization', async () => {
  const worker = new SourceWorker({ queue: { claim: async () => [] }, workerId: 'jitter-test', pollMs: 100, jitterRatio: 0.25, random: () => 0 });
  assert.equal(worker._jitteredDelay(100), 75);
  worker.random = () => 1;
  assert.equal(worker._jitteredDelay(100), 125);
  worker.jitterRatio = 0;
  assert.equal(worker._jitteredDelay(100), 100);
});

test('worker caps idle polling backoff for large idle fleets and resets after work', async () => {
  const delays = [];
  const originalSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (callback, delay) => {
    delays.push(delay);
    return originalSetTimeout(callback, 0);
  };
  let claims = 0;
  const queue = {
    async claim() {
      claims += 1;
      if (claims <= 3) return [];
      if (claims === 4) return [{ id: 'J1', kind: 'work', payload: {} }];
      return [];
    },
    async complete() {},
    async fail() {},
    async extend() {},
  };
  const worker = new SourceWorker({ queue, workerId: 'backoff-test', pollMs: 10, maxPollMs: 40, jitterRatio: 0, handlers: { work: async () => {} } });
  try {
    worker.start();
    await waitFor(() => claims >= 5);
    worker.stopping = true;
    await worker.stop({ timeoutMs: 1_000 });
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
  assert.deepEqual(delays.filter((delay) => delay >= 10).slice(0, 3), [10, 20, 40]);
});

test('worker uses queue wakeups when available and retains polling fallback semantics', async () => {
  const waits = [];
  let claims = 0;
  let worker;
  const queue = {
    async claim() {
      claims += 1;
      return claims === 2 ? [{ id: 'J1', kind: 'work', payload: {} }] : [];
    },
    async waitForWork(options) {
      waits.push(options.timeoutMs);
      if (waits.length === 2) worker.stopping = true;
    },
    async complete() {},
    async fail() {},
    async extend() {},
  };
  worker = new SourceWorker({ queue, workerId: 'wakeup-test', pollMs: 10, jitterRatio: 0, handlers: { work: async () => {} } });
  worker.start();
  await worker.running;
  assert.deepEqual(waits, [10, 10]);
});

test('unavailable queue notifications retain the polling delay', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const waited = Promise.withResolvers();
  let claims = 0;
  const worker = new SourceWorker({
    queue: {
      async claim() { claims++; return []; },
      async waitForWork() { waited.resolve(); return false; },
    },
    workerId: 'listener-outage', pollMs: 100, jitterRatio: 0,
  });
  worker.start();
  try {
    await waited.promise;
    await new Promise(setImmediate);
    t.mock.timers.tick(99);
    await new Promise(setImmediate);
    assert.equal(claims, 1);
    t.mock.timers.tick(1);
    await new Promise(setImmediate);
    assert.equal(claims, 2);
  } finally {
    await worker.stop({ timeoutMs: 0 });
  }
});

test('inherited object methods are not job handlers', async () => {
  const failure = Promise.withResolvers();
  const worker = new SourceWorker({
    queue: {
      async fail(job) { failure.resolve(job); },
      async complete() { assert.fail('unexpected completion'); },
    },
    workerId: 'no-inherited-handlers',
  });
  await worker._runJob({ id: 'J1', kind: 'toString' });
  assert.match((await failure.promise).error, /no handler registered/);
});

test('worker shutdown interrupts an outstanding queue wakeup wait', async () => {
  let waiting;
  const queue = {
    async claim() { return []; },
    async waitForWork({ signal }) {
      await new Promise((resolve) => {
        waiting = signal;
        signal.addEventListener('abort', resolve, { once: true });
      });
    },
  };
  const worker = new SourceWorker({ queue, workerId: 'wakeup-stop-test', pollMs: 10_000, handlers: {} });
  worker.start();
  await waitFor(() => waiting !== undefined);
  assert.equal(await worker.stop({ timeoutMs: 100 }), true);
  assert.equal(waiting.aborted, true);
});

test('shutdown cancels idle polling and outage backoff timers', async () => {
  for (const outage of [false, true]) {
    let called;
    const started = new Promise((resolve) => { called = resolve; });
    const worker = new SourceWorker({
      queue: { claim: async () => { called(); if (outage) throw new Error('offline'); return []; } },
      workerId: 'cancel-wait', pollMs: 60000, errorBackoffMs: 60000, jitterRatio: 0,
    });
    worker.start();
    await started;
    await new Promise(setImmediate);
    assert.equal(await worker.stop({ timeoutMs: 1000 }), true);
    assert.equal(worker._idleWaiters.size, 0);
  }
});

test('lost or unreachable lease aborts the handler and cannot count as completion', async () => {
  for (const unavailable of [false, true]) {
    let signal;
    let failed;
    const queue = {
      async extend() { if (unavailable) throw new Error('heartbeat database unavailable'); return null; },
      async complete() { assert.fail('lost lease cannot complete'); },
      async fail(args) { failed = args; return null; },
    };
    const worker = new SourceWorker({ queue, workerId: 'lease-loss', leaseMs: 15, handlers: {
      waiting: async (_payload, _job, context) => { signal = context.signal; await new Promise(() => {}); },
    } });
    await worker._runJob({ id: 'lost', kind: 'waiting', leaseToken: 'old' });
    assert.equal(signal.aborted, true);
    assert.match(failed.error, unavailable ? /database unavailable/ : /lease lost/);
    assert.equal(worker.metrics().completed, 0);
    assert.equal(worker.metrics().activeJobs, 0);
  }
});

test('completion rejection is visible and never counted as successful execution', async () => {
  const worker = new SourceWorker({ workerId: 'stale', queue: { complete: async () => false, fail: async () => null }, handlers: { done: async () => 'result' } });
  await worker._runJob({ id: 'stale', kind: 'done', leaseToken: 'expired' });
  assert.equal(worker.metrics().completed, 0);
  assert.equal(worker.metrics().failed, 1);
  assert.match(worker.lastError.message, /completion rejected/);
});

test('worker skips a job whose claim is already expired when delivered', async () => {
  const operations = [];
  const worker = new SourceWorker({ workerId: 'expired', queue: {
    complete: async () => operations.push('complete'),
    extend: async () => operations.push('extend'),
    fail: async () => operations.push('fail'),
  }, handlers: { work: async () => operations.push('execute') } });
  await worker._runJob({ id: 'stale', kind: 'work', leaseToken: 'old', leasedUntil: new Date(0) });
  assert.deepEqual(operations, ['fail']);
  assert.equal(worker.metrics().completed, 0);
  assert.match(worker.lastError.message, /deadline exceeded/);
});

test('a hanging heartbeat cannot extend execution beyond the local lease deadline', async () => {
  let signal;
  const worker = new SourceWorker({ workerId: 'hung-heartbeat', leaseMs: 15, queue: {
    extend: async () => new Promise(() => {}), complete: async () => { assert.fail('expired execution'); }, fail: async () => null,
  }, handlers: { waiting: async (_payload, _job, context) => { signal = context.signal; await new Promise(() => {}); } } });
  await worker._runJob({ id: 'hung', kind: 'waiting', leaseToken: 'old' });
  assert.equal(signal.aborted, true);
  assert.match(worker.lastError.message, /deadline exceeded/);
});

test('worker refills a freed slot while a slow peer remains active', async t => {
  let release;
  const slow = new Promise(resolve => { release = resolve; });
  const pending = ['slow', 'fast', 'next'].map(id => ({ id, kind: 'work' }));
  const started = [];
  const worker = new SourceWorker({ workerId: 'refill', concurrency: 2, pollMs: 1, queue: {
    claim: async ({ limit }) => pending.splice(0, limit),
    complete: async () => true, fail: async () => assert.fail('unexpected failure'), extend: async () => true,
  }, handlers: { work: async (_, job) => { started.push(job.id); if (job.id === 'slow') await slow; } } });
  t.after(async () => { release(); await worker.stop(); });
  worker.start();
  await waitFor(() => started.includes('next'));
  assert.equal(worker.metrics().completed >= 1, true);
  assert.equal(started.filter(id => id === 'slow').length, 1);
  assert.equal(worker.activeJobs >= 1, true);
});

test('worker rejects nonfinite settings and preserves finite coercion and zero semantics', async () => {
  const base = { queue: {}, workerId: 'bounds' };
  for (const name of ['concurrency', 'leaseMs', 'pollMs', 'maxPollMs', 'retryDelayMs', 'maxAttempts', 'projectBurst', 'errorBackoffMs', 'jitterRatio', 'handlerTimeoutMs', 'shutdownTimeoutMs']) {
    for (const value of [NaN, Infinity, -Infinity, 'invalid', '', ' ', null, true, {}]) {
      assert.throws(() => new SourceWorker({ ...base, [name]: value }), new RegExp(name));
    }
  }
  const worker = new SourceWorker({ ...base, concurrency: '2.9', handlerTimeoutMs: 0, shutdownTimeoutMs: 0, retryDelayMs: 0, jitterRatio: 0 });
  assert.equal(worker.concurrency, 2);
  assert.equal(worker.handlerTimeoutMs, 0);
  assert.equal(worker.shutdownTimeoutMs, 0);
  await assert.rejects(worker.stop({ timeoutMs: NaN }), /timeoutMs/);
  assert.equal(worker.stopping, false);
});

test('shutdown drains an in-flight claim without making another claim', async () => {
  let deliver;
  let calls = 0;
  let completed = 0;
  const claim = new Promise(resolve => { deliver = resolve; });
  const worker = new SourceWorker({ workerId: 'claim-stop', concurrency: 1, queue: {
    claim: async () => { calls++; return claim; },
    complete: async () => { completed++; return true; },
    fail: async () => assert.fail('unexpected failure'),
  }, handlers: { work: async () => 'done' } });
  worker.start();
  const stopped = worker.stop();
  deliver([{ id: 'claimed', kind: 'work' }]);
  assert.equal(await stopped, true);
  assert.equal(calls, 1);
  assert.equal(completed, 1);
  assert.equal(worker.activeJobs, 0);
});

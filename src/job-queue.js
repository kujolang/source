// Durable worker queue seam. Production stores implement leases in the
// database; workers can safely claim in parallel and recover abandoned work.

export const GITHUB_ACTION_JOB_KIND = 'github.actions.job';

export function workflowJobKey(orgId, projectId, workflowId, eventId, step) {
  return `${orgId}:${projectId}:${workflowId}:${eventId}:${step}`;
}

export class JobQueue {
  constructor(store) {
    this.store = store;
  }

  async enqueue({ kind, payload = {}, availableAt = new Date(), orgId = null, projectId = null, workId = null, maxAttempts = 5, maxQueueDepth = null, dedupeKey = null, dependsOn = [], priority = 0 }) {
    if (typeof this.store.enqueueJobAsync !== 'function') {
      throw new Error('durable job queue requires a Postgres-backed store');
    }
    return this.store.enqueueJobAsync({ kind, payload, availableAt, orgId, projectId, workId, maxAttempts, maxQueueDepth, dedupeKey, dependsOn, priority });
  }

  async enqueueBatch({ jobs, maxQueueDepth = null }) {
    if (typeof this.store.enqueueJobsAsync !== 'function') throw new Error('durable job queue requires a Postgres-backed store');
    return this.store.enqueueJobsAsync({ jobs, maxQueueDepth });
  }

  async claim({ workerId, limit = 10, leaseMs = 30_000, maxAttempts = null, projectBurst = 8 }) {
    if (typeof this.store.claimJobsAsync !== 'function') {
      throw new Error('durable job queue requires a Postgres-backed store');
    }
    return this.store.claimJobsAsync({ workerId, limit, leaseMs, maxAttempts, projectBurst });
  }

  async waitForWork(options) {
    return typeof this.store.waitForWorkAsync === 'function'
      ? this.store.waitForWorkAsync(options)
      : false;
  }

  async cancel({ id, orgId, projectId, reason }) {
    if (typeof this.store.cancelJobAsync !== 'function') throw new Error('durable job queue requires a Postgres-backed store');
    return this.store.cancelJobAsync({ id, orgId, projectId, reason });
  }

  async complete({ id, workerId, leaseToken, result = null }) {
    return this.store.completeJobAsync({ id, workerId, leaseToken, result });
  }

  async fail({ id, workerId, leaseToken, error, retryDelayMs = 1_000, maxAttempts = 5 }) {
    return this.store.failJobAsync({ id, workerId, leaseToken, error, retryDelayMs, maxAttempts });
  }

  async extend({ id, workerId, leaseToken, leaseMs = 30_000 }) {
    return this.store.extendJobAsync({ id, workerId, leaseToken, leaseMs });
  }

  async list({ orgId, projectId, workId = null, cursor = null, limit = 100 }) {
    if (typeof this.store.listJobsAsync !== 'function') {
      throw new Error('durable job queue requires a Postgres-backed store');
    }
    return this.store.listJobsAsync({ orgId, projectId, workId, cursor, limit });
  }

  async recent({ orgId, projectId, workflowId = null }) {
    if (typeof this.store.listRecentJobsAsync !== 'function') return [];
    return this.store.listRecentJobsAsync({ orgId, projectId, workflowId });
  }

  async count({ orgId, projectId }) {
    if (typeof this.store.countJobsAsync !== 'function') throw new Error('durable job queue requires a Postgres-backed store');
    return this.store.countJobsAsync({ orgId, projectId });
  }
}

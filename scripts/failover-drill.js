#!/usr/bin/env node

// Staging-only metadata failover drill. It writes a unique sentinel, replays
// the transactional feed to a peer, and measures time until the peer reads it.

import { PostgresStore } from '../src/postgres-store.js';
import { boundedReplicationInteger, replicationOptions } from './lib/replication-options.js';

function usage() {
  process.stdout.write('Usage: node scripts/failover-drill.js --source-url <dsn> --target-url <dsn> [--source-schema source] [--target-schema source] [--source-id primary] [--timeout-ms N] [--max-rto-ms N]\n');
}

async function main() {
  const options = replicationOptions(process.argv.slice(2), {
    'timeout-ms': { type: 'string' }, 'max-rto-ms': { type: 'string' },
  });
  if (!options) return usage();
  const { 'source-url': sourceDsn, 'target-url': targetDsn, 'source-schema': sourceSchema = 'source', 'target-schema': targetSchema = 'source' } = options;
  const sourceId = options['source-id'] ?? sourceSchema;
  const timeoutMs = boundedReplicationInteger(options['timeout-ms'], 'timeout-ms', 60_000, 1000, 600_000);
  const maxRtoMs = boundedReplicationInteger(options['max-rto-ms'], 'max-rto-ms', null, 1, timeoutMs);
  if (sourceDsn === targetDsn && sourceSchema === targetSchema) throw new Error('source and target Postgres stores must be distinct');

  const source = new PostgresStore({ dsn: sourceDsn, schema: sourceSchema });
  const target = new PostgresStore({ dsn: targetDsn, schema: targetSchema });
  const startedAt = Date.now();
  const sentinelPath = `replication-drills/${Date.now()}-${process.pid}.json`;
  const sentinel = { id: sentinelPath, kind: 'failover-drill', createdAt: new Date(startedAt).toISOString() };
  let cursor = 0;
  let applied = 0;
  let sourceSequence = null;
  try {
    cursor = await target.getReplicationCursorAsync(sourceId);
    await source.writeJsonAsync(sentinelPath, sentinel);
    const remaining = timeoutMs - (Date.now() - startedAt);
    if (remaining < 1) throw new Error(`failover drill timed out after ${timeoutMs}ms`);
    const throughSeq = await source.getReplicationWatermarkAsync({ lockTimeoutMs: Math.min(10_000, remaining) });
    if (cursor > throughSeq) throw new Error('replication cursor is ahead of the source watermark');
    while (cursor < throughSeq && Date.now() - startedAt < timeoutMs) {
      const page = await source.listReplicationEventsAsync({ afterSeq: cursor, limit: 500, throughSeq });
      if (!page.events.length) break;
      const event = page.events.find((candidate) => candidate.path === sentinelPath);
      if (event) sourceSequence = Number(event.seq);
      if (Date.now() - startedAt >= timeoutMs) break;
      const result = await target.applyReplicationEventsAsync({ sourceId, events: page.events, throughSeq });
      cursor = result.cursor;
      applied += result.applied;
      const observed = await target.readJsonAsync(sentinelPath);
      if (observed) {
        if (observed.id !== sentinel.id || observed.kind !== sentinel.kind || observed.createdAt !== sentinel.createdAt) {
          throw new Error('failover drill sentinel did not match the source');
        }
        const rtoMs = Date.now() - startedAt;
        const output = { status: rtoMs >= timeoutMs || (maxRtoMs != null && rtoMs > maxRtoMs) ? 'failed' : 'passed', sourceId, sentinelPath, sourceSequence, cursor, applied, rtoMs, maxRtoMs };
        process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
        if (rtoMs >= timeoutMs) throw new Error(`failover drill timed out after ${timeoutMs}ms`);
        if (output.status === 'failed') throw new Error(`RTO budget exceeded: ${rtoMs}ms > ${maxRtoMs}ms`);
        return;
      }
    }
    throw new Error(`failover drill timed out after ${timeoutMs}ms`);
  } finally {
    await Promise.all([source.closeAsync(), target.closeAsync()]);
  }
}

main().catch((error) => {
  process.stderr.write(`error: ${error.message}\n`);
  process.exitCode = 1;
});

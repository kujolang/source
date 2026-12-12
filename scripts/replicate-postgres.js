#!/usr/bin/env node

// Resumable one-way metadata replication over the transactional CDC feed.
// Multi-writer conflict resolution remains a deployment-level consensus concern.

import { PostgresStore } from '../src/postgres-store.js';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { boundedReplicationInteger, replicationOptions } from './lib/replication-options.js';

function usage() {
  process.stdout.write('Usage: node scripts/replicate-postgres.js --source-url <dsn> --target-url <dsn> [--source-schema source] [--target-schema source] [--source-id primary] [--batch-size N]\n');
}

export async function replicatePostgres(source, target, { sourceId, batchSize }) {
  let cursor = await target.getReplicationCursorAsync(sourceId);
  const throughSeq = await source.getReplicationWatermarkAsync();
  if (cursor > throughSeq) throw new Error('replication cursor is ahead of the source watermark');
  let applied = 0;
  while (cursor < throughSeq) {
    const page = await source.listReplicationEventsAsync({ afterSeq: cursor, limit: batchSize, throughSeq });
    if (!page.events.length) throw new Error('replication watermark event is missing from the source');
    const result = await target.applyReplicationEventsAsync({ sourceId, events: page.events, throughSeq });
    if (result.cursor <= cursor) throw new Error('replication cursor did not advance');
    cursor = result.cursor;
    applied += result.applied;
  }
  return { status: 'replicated', sourceId, cursor, applied };
}

async function main() {
  const options = replicationOptions(process.argv.slice(2), { 'batch-size': { type: 'string' } });
  if (!options) return usage();
  const { 'source-url': sourceDsn, 'target-url': targetDsn, 'source-schema': sourceSchema = 'source', 'target-schema': targetSchema = 'source' } = options;
  const sourceId = options['source-id'] ?? sourceSchema;
  const batchSize = boundedReplicationInteger(options['batch-size'], 'batch-size', 500, 1, 1000);
  if (sourceDsn === targetDsn && sourceSchema === targetSchema) throw new Error('source and target Postgres stores must be distinct');

  const source = new PostgresStore({ dsn: sourceDsn, schema: sourceSchema });
  const target = new PostgresStore({ dsn: targetDsn, schema: targetSchema });
  try {
    const result = await replicatePostgres(source, target, { sourceId, batchSize });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    await Promise.all([source.closeAsync(), target.closeAsync()]);
  }
}

if (process.argv[1] && realpathSync(process.argv[1], { throwIfNoEntry: false }) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`error: ${error.message}\n`);
    process.exitCode = 1;
  });
}

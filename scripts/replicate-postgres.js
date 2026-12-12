#!/usr/bin/env node

// Resumable one-way metadata replication over the transactional CDC feed.
// Multi-writer conflict resolution remains a deployment-level consensus concern.

import { PostgresStore } from '../src/postgres-store.js';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

function flag(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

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
  const args = process.argv.slice(2);
  const sourceDsn = flag(args, '--source-url');
  const targetDsn = flag(args, '--target-url');
  if (!args.length || args.includes('--help')) return usage();
  if (!sourceDsn || !targetDsn) throw new Error('--source-url and --target-url are required');
  const sourceSchema = flag(args, '--source-schema') || 'source';
  const targetSchema = flag(args, '--target-schema') || 'source';
  const sourceId = flag(args, '--source-id') || sourceSchema;
  const batchSize = Math.min(1_000, Math.max(1, Math.trunc(Number(flag(args, '--batch-size')) || 500)));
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

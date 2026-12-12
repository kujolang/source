# Source hardening follow-up, December 12, 2026

## Repository and baseline

Source coordinates Git-backed development, evidence and durable jobs. This
pass focused on the producer-to-peer PostgreSQL metadata replication boundary
and the operator commands that exercise it. The previous topic hardened
resume and import-side concurrency. This pass checks when it is safe to
advance the cursor across a missing source sequence.

- Topic `codex/source-hardening-followup`
- Baseline `f4e13f23d41d116c2abef911dc402e9ba30796b9`
- Verified implementation `eef721de505e53356674caf9bd1f66a0db78156b`

The baseline and implementation used separate APFS worktrees. Local tests
used Node 26.12.1 and disposable PostgreSQL 14.20. The paired proof used the
same source database, peer, feed and starting cursor on both revisions.

## Findings

| ID | Priority | Finding | Fix and evidence |
|---|---|---|---|
| F01 | P0 | A rolled-back source insert left a sequence hole. The target required contiguous IDs. Permitting arbitrary gaps could lose an earlier transaction that commits later. | `PostgresStore` samples a committed watermark under a bounded source table lock. Paging occurs after releasing the lock, and the operator importer reads only through the watermark. The generic importer still requires contiguous events by default. Live tests cover rollback, later-numbered commits, and upper bounds. |
| F02 | P0 | Cached, cycling, or manually rewound sequence allocation can break the implication that later inserts have larger IDs. | Watermark admission rejects an unsupported sequence configuration and refuses a sequence behind the committed feed. Live regressions alter cache and restart settings to verify refusal. |
| F03 | P1 | The failover drill read old event pages, inherited the rollback-gap stall and counted any truthy sentinel record as success. It could also report success after its requested deadline. | The drill starts at the persisted cursor, uses the committed watermark, compares the exact sentinel and rejects a late observation. The paired command fixture verifies it applies just one new sentinel after the prior recovery. |
| F04 | P2 | Misspelled flags could be silently ignored and invalid numeric options could select defaults. A partially specified command could exit successfully after printing usage. | Both replication commands share strict option validation and preserve safe error text. Regression tests exercise unknown and duplicate flags, missing endpoints, malformed limits, and credential redaction without a live endpoint. |

The PostgreSQL `SHARE` lock conflicts with table inserts. A separate
Read Committed query then observes transactions that committed before the
lock was granted. PostgreSQL sequence assignments survive transaction
rollback. [Explicit locking](https://www.postgresql.org/docs/14/explicit-locking.html)
and [transaction isolation](https://www.postgresql.org/docs/14/transaction-iso.html)
document the behavior used here.

## Evidence and efficiency

The same peer started at cursor 1 with source sequence 2 rolled back and
sequence 3 committed. The baseline command exited 1 and left the cursor at
1. The new command applied one event and advanced to 3 without importing
the rolled-back record. The failover drill then applied only its sequence
4 sentinel. The [probe](evidence/hardening-2026-12-12-followup/probe.mjs) and
[raw result](evidence/hardening-2026-12-12-followup/probe.json) preserve the
fixture and receipts.

The watermark costs one short source transaction per run. Its lock wait is
bounded at ten seconds by default. Page fetches and target mutations run
after release and do not hold the table lock. Production contention and
latency were unmeasured. The application dependency surface and agent-facing
HTTP payloads are unchanged.

## Security and compatibility

The exact feed sequence, target source-ID lock, predecessor hashes and
transactional cursor are preserved. Source and target schemas and public
receipt fields are unchanged. Direct callers without a source watermark
retain strict gap detection. The operator commands now reject malformed
inputs before opening a database. The qualified feed remains append-only
and must use its normal, noncycling PostgreSQL allocation. Keep the same
source ID and existing target cursor when upgrading. Native standby
replication remains separate. No cross-repository changes were needed.

## Checklist coverage

| Phases | Evidence |
|---|---|
| 0–2 | Inspected prior audits, publication SQL, importer, failover commands, CI, and pinned dependencies. Used an immutable baseline and shared CLI parsing. |
| 3–4 | Reviewed page counts, lock scope and limits. Page hydration stays outside the source lock. |
| 5–6 | Retained concise JSON receipts, original error diagnostics and digest checks. These operator paths register no model tools or prompts. |
| 7–9 | Checked rollback gaps, delayed commits, cursor bounds, option redaction and contention boundaries. No real deployment or tenant data was used. |
| 10–11 | No HTTP, schema, configuration or package changes. Valid CLI options and output are preserved. |
| 12–13 | Added live order and compatibility regressions plus deterministic CLI admission tests. Existing CI runs both. |
| 14–16 | Updated deployment guidance and removed duplicate permissive flag parsing. Kept the generic API's default strict path. |
| 17–18 | Committed changes in focused steps and reran the checks below. |

## Remaining work

No new high-confidence issue remained after verification. The previous
rollback-gap SignalBox item is addressed by this branch. This audit does not
measure production source-lock contention or certify multi-region failover.

## Verification

| Check | Result |
|---|---|
| Baseline `npm ci --ignore-scripts` and `npm test` | Install passed. 471 passed and 53 skipped, zero failures. |
| `node --test tests/replication-options.test.js` | Two passed. |
| `npm run test:postgres` with the disposable test DSN | 44 passed, zero skips or failures. |
| `npm run test:cloudflare` | Six passed. |
| `npm run lint`, `npm run format:check`, `git diff --check`, probe syntax check | Passed. |
| `npm audit --omit=dev --audit-level=high` and `npm audit --prefix cloudflare/artifacts-bootstrap --audit-level=high` | Zero vulnerabilities reported. |
| [Hosted CI run 49018043259](https://github.com/kujolang/source/actions/runs/49018043259) | Exact implementation passed both jobs, including Node 22, the PostgreSQL 16 fleet, live integration, and two-container writer failover. |
| Implementation `npm test` | 473 passed, 55 opt-in skips, zero failures. |
| `npm run test:integration` with the disposable test DSN | 25 passed, zero skips or failures. |
| Paired rollback and drill CLI proof | Prior cursor stayed at 1. Updated import and drill reached cursors 3 and 4. |

Run the paired proof using two installed checkouts and a disposable database.

```sh
SOURCE_TEST_DATABASE_URL=postgresql://127.0.0.1:55444/postgres \
  node docs/audits/evidence/hardening-2026-12-12-followup/probe.mjs /path/to/baseline .
```

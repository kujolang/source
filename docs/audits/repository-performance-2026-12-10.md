# Source performance hardening, 2026-12-10

## Repository

Source coordinates Git-backed work, review, workflow jobs, and exact-candidate
verification. This pass covers the Node request path, PostgreSQL 14 and 16
storage paths, and the file and SQLite compatibility paths they share.

- Branch `codex/source-performance-2026-12-10`
- Baseline `19a45b20043272ef38df22a90e131dde509c5dee`
- Verified implementation `980f2215d4c6abea103d5d8652c67bea19a449f3`

## Baseline

The baseline was the clean, merged `main` revision, confirmed against the
remote. Its `npm test` run passed 461 tests and skipped 50. The baseline and
implementation used separate checkouts on case-sensitive APFS. The local
environment used x86-64 macOS, Node 26.12.1, Git 2.42.0, and disposable
PostgreSQL 14.20 on loopback. Early probe runs caught a cleanup method error
and a status counter wired to the wrong SQL helper. The published samples
use the corrected probe for both revisions.

## Findings and changes

| ID | Priority | Finding and evidence | Implemented |
|---|---|---|---|
| PD-01 | P1 | Semaphore release shifted the array. Abort searched and spliced it. Draining a long queue repeatedly moved the remaining waiters. The API and database admission limits support queues large enough for this to matter. | `src/concurrency.js` links the queued waiters in FIFO order. Grant and cancellation each unlink one node in constant time. The test covers cancelled head, middle, and tail nodes, FIFO order, capacity recovery, and idempotent release. |
| PD-02 | P1 | Verification read each distinct PostgreSQL artifact into Node to check its SHA-256. The fixture fetched 64 MiB over 64 SQL calls. | `src/integration-broker.js` and `src/postgres-store.js` request digests in batches of up to 32. PostgreSQL hashes up to 1 MiB per row. Larger artifacts retain the individual byte read and verification path. The live test covers empty and binary content, duplicates, the batch boundary, the large-artifact path, missing data, and corruption. |
| PD-03 | P2 | Candidate status performed four sequential reads for acceptance, promotion intent, outcome, and retirement. | The broker uses the existing ordered bulk record reader. PostgreSQL and SQLite read the four state records in one statement. The probe compares full status objects, including missing state records. Existing broker tests exercise verified, accepted, and landed states. |

## Performance and efficiency

[Probe](evidence/performance-2026-12-10/probe.mjs) and [raw samples](evidence/performance-2026-12-10/samples.jsonl).
The two revisions ran in alternating order, with one warm-up and five timed
samples per fixture. The queue timings cover cancellation and drain after
admission. Artifact timing includes the database query and client processing
for 64 distinct compressible 1 MiB payloads plus 64 duplicate references.
Data volume counts returned field values and excludes protocol framing.
Status timing isolates state metadata with fixed candidate, policy, and
evaluation responses.

| Workload | Median baseline → implementation | Equivalent result |
|---|---:|---|
| Drain 4,096 waiters | 2.86 → 3.07 ms | All permits returned. This fixture showed no speedup. |
| Cancel half and drain 4,096 waiters | 31.70 → 27.92 ms | All cancelled permits returned null and all admitted permits completed. |
| Drain 40,000 waiters | 575.10 → 23.79 ms | Same FIFO drain and idle end state. |
| Cancel half and drain 40,000 waiters | 3,547.54 → 234.79 ms | Same cancellation and FIFO results. |
| Verify 64 distinct 1 MiB artifacts and 64 duplicate references | 3,173.45 → 398.79 ms | Same successful verification. 64 → 2 SQL statements and 64 MiB → 8 KiB of returned fields. |
| Read candidate status metadata 500 times | 2,363.75 → 654.63 ms | Identical response objects. 2,000 → 500 SQL statements. |

These measurements describe the component fixtures. Production throughput,
database saturation, peak process memory, and token consumption were
unmeasured. The SQL path moves a bounded amount of hash work to the database.

## Security and compatibility

All verification paths compare a fresh digest of the stored bytes with the
receipt's content address. Historical receipts still participate, duplicates
are checked once per evaluation, and missing versus corrupt artifacts retain
their error order. PostgreSQL uses bound parameters for the normal query and
the existing literal escaping on its connection fallback. Validation and
promotion fencing continue at their existing points.

The HTTP API, CLI syntax and exit contract, stored files, database schemas,
settings, and environment variables retain their existing formats. File and
SQLite verification still read the bytes individually. Candidate status uses
the same fields and values, with a shared database statement for its four
state records. External consumers can use their existing calls.

## Checklist coverage

| Phase | Evidence |
|---|---|
| 0 Repository | Read the package scripts, CI gates, storage backends, admission paths, broker, integration contracts, and prior audits. |
| 1 Baseline | Verified the remote SHA, ran the unchanged suite, and captured same-fixture paired samples. |
| 2 Complexity | Audited queue operations and broker read loops. Reused the bulk JSON helper. |
| 3 Runtime | Timed FIFO drain, cancellation, digest verification, and status metadata. |
| 4 Resources | Counted transferred result bytes and bounded PostgreSQL digests to 32 MiB of input per query. Queue entries are detached on grant and abort. |
| 5 Agent context | Reviewed artifact link access, status payloads, retries, and indexed verification dispatch from the previous pass. Kept receipt references and existing response details. |
| 6 Output and commands | Asserted complete status output and FIFO behavior. Captured raw results separately. |
| 7 Failure semantics | Exercised missing and corrupt artifacts across a batch boundary and abort recovery. |
| 8 Security | Reviewed storage integrity, candidate trust checks, parameter handling, and promotion fencing. |
| 9 Concurrency | Preserved FIFO, backpressure, cancellation, and fresh verification. |
| 10 Contracts | Checked response shapes, error messages, compatibility backends, and public configuration. |
| 11 Dependencies | Used the existing Node, Git, and PostgreSQL dependencies. Audited both package locks. |
| 12 Tests | Added the queue cancellation and live PostgreSQL integrity regressions. |
| 13 CI | Existing gates run the new tests. Fixture timing remains diagnostic on shared hosts. |
| 14 Docs | Preserved the command, raw samples, scope, and results in this report. |
| 15 Agent workflows | Kept receipts addressable and reviewed how agents see candidate and queue status. |
| 16 Dead weight | Retained byte reads for downloads, large artifacts, and stores without native digest support. |
| 17 Implementation | Committed the measured queue and broker fixes. |
| 18 Verification | Commands and outcomes are listed below. |

## Cross-repository follow-ups

None.

## Remaining work

P0 through P3 have no open findings from this pass. Real fleet CPU headroom
for hash-heavy verification needs production workload evidence before further
tuning. Additional receipt and dispatch batching lacks an isolated benefit
large enough to justify changing the existing read sequence.

## Verification receipt

| Command | Result |
|---|---|
| `npm test` on the baseline | 461 passed, 50 opt-in skips, zero failures |
| `npm test` on the implementation | 462 passed, 51 opt-in skips, zero failures |
| `node --test --test-concurrency=1 tests/concurrency.test.js tests/integration-broker.test.js tests/postgres-regressions.test.js` with the test DSN | 69 passed, zero failures or skips |
| `npm run test:postgres` with `SOURCE_TEST_DATABASE_URL` | 39 passed, zero failures or skips |
| `npm run test:scale` and `npm run test:cloudflare` | 44 and 6 passed, respectively |
| `npm run demo:contest` and `npm run demo:hybrid` | Passed with local and emulated Artifacts fixtures |
| `npm run lint`, `npm run format:check`, and `git diff --check` | Passed |
| `npm audit --omit=dev --audit-level=high` and `npm audit --prefix cloudflare/artifacts-bootstrap --audit-level=high` | Zero findings in both |
| Paired probe below and `node --check` on the probe | Passed |
| `npm run test:integration` with `SOURCE_TEST_DATABASE_URL` | 25 passed locally on the initial optimization. The hosted run below passed with the final batch size bound. |
| [Source CI run 48643034107](https://github.com/kujolang/source/actions/runs/48643034107) on the implementation SHA | Both jobs passed, including Node 22, the 5,000-agent PostgreSQL 16 fleet fixture, live integration and the two-container writer failover gate. The local Docker daemon was unavailable. |

Reproduce the measurements with installed dependencies in both checkouts and
a disposable PostgreSQL test database. The probe creates and removes its
own schema.

```sh
SOURCE_TEST_DATABASE_URL=postgresql://127.0.0.1:55441/postgres \
  node docs/audits/evidence/performance-2026-12-10/probe.mjs /path/to/baseline .
```

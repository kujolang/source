# Source repository hardening, 2026-12-11

## Repository and baseline

Source coordinates Git-native submissions, worker jobs, verification and
promotion. The reviewed runtime uses Node.js, Git, PostgreSQL, SQLite, and
the local JSON store. Hosted CI also exercises the Cloudflare contract.

- Branch `codex/source-hardening-2026-12-11`
- Baseline `62187a4d2089767fd1383b183048d7290a3058a9`, the verified December 10 performance branch
- Implementation `29cd3927c2032d89fbaa09428eb21085e85332ac`

The audit used separate worktrees for the baseline and the changes.
The baseline dependency install and syntax check passed with the pinned lock
file. Baseline CI run [48644483610](https://github.com/kujolang/source/actions/runs/48644483610)
passed the deterministic, PostgreSQL and container release gates. Local
verification used x86-64 macOS, Node 26.12.1, and PostgreSQL 14.20 in a
disposable cluster. The paired probe used local Git and twelve bare repositories.

## Findings and changes

| ID | Priority | Finding and evidence | Action and regression coverage |
|---|---|---|---|
| H01 | P0 | The mirror checked fast-forward ancestry before importing the source objects, so a normal new source commit could look divergent. The later forced mirror fetch acted on a new view of both peers. | `scripts/replicate-git.js` fetches sampled object IDs without writing refs, checks ancestry and object integrity, then applies conditional ref transactions. Tests cover normal advancement, history rewrites, deletion policy, and an authorized namespace change. |
| H02 | P0 | Backup and replica repository discovery swallowed filesystem read failures and could report a partial inventory as complete. The replica could accept two path spellings for the same physical root. | `src/git.js` shares fail-closed discovery with backup, restore, and replication. Replication checks canonical roots and destination paths. Tests cover a failed subtree read and root aliases. |
| H03 | P0 | A lease mutation could test expiry before waiting for a row lock. Renewal also calculated its end from the transaction start. | `src/postgres-store.js` takes the ownership lock before evaluating the wall clock, with one SQL statement per mutation. Live coverage checks renewal inside an existing transaction. Existing live gates exercise completion, retries, cancellation, dependency order and concurrent claims. |
| H04 | P0 | A worker receiving an already-expired claim could start the handler before its zero-delay timer ran. | `src/worker.js` checks the deadline before invoking the handler and preserves millisecond precision for Date values. A regression asserts that a stale claim never executes or completes. |
| H05 | P1 | An unchanged mirror still started fetch negotiation and rewrote the configured remote URL on each run. | The mirror skips the fetch when all sampled object IDs match and updates the remote URL only when it differs. It still runs Git integrity checks. The paired probe verifies both target refs and command counts. |
| H06 | P2 | JSON error responses with no usable error message could lose their HTTP status in the submission client. An async metadata adapter returning undefined for a missing counter could allocate a NaN ID. | `src/client-retry.js` reports a status fallback with the existing replay rules. `src/ids.js` maps absent metadata to zero on either adapter path. Focused tests cover both behaviors. |

## Performance and efficiency

[Probe](evidence/hardening-2026-12-11/replication-probe.mjs) and
[raw samples](evidence/hardening-2026-12-11/replication-samples.json) capture
five timed runs per revision in alternating order. Each run uses four
replication workers, checks all twelve destination refs, and counts Git
invocations from Trace2. Test setup and ref comparisons are outside the
timed interval.

| Workload | Baseline | Implementation |
|---|---:|---:|
| Mirror twelve unchanged repositories, median | 2,025.18 ms | 1,388.54 ms |
| Git invocations per run, including Git child processes | 132 | 72 |
| Fetches and integrity checks per run | 12 fetches, 12 checks | 0 fetches, 12 checks |

Production throughput, peak memory, and model token use were unmeasured.
No model-facing prompt renderer or tool registry changes were needed.
Backup and restore suppress informational dangling-object listings while
retaining repository integrity checks and error diagnostics.

## Security and compatibility

Git receives sampled object IDs and checks the expected old value of each
changed ref. The scanner skips repository symlinks during inventory, and the
mirror rejects aliases in its output path. The database still requires the
existing worker ID and lease token and evaluates ownership before expiry.

HTTP response formats, CLI options, stored formats, schema, settings,
environment variables and dependency locks remain compatible. Source submit
now gives the status for malformed error envelopes. Mirroring an authorized
parent-to-child or child-to-parent ref change uses two transactions, because
Git's files backend cannot delete and create the conflicting names together.
A retry can finish an interrupted second phase. Git objects transferred
before a ref conflict may remain unreachable until Git maintenance.

## Checklist coverage

| Phase | Evidence |
|---|---|
| 0 Repository | Read package scripts, CI, backup, restore, replication, worker, storage, client and API contracts. |
| 1 Baseline | Used an immutable worktree and confirmed hosted verification on the baseline SHA. |
| 2 Complexity | Consolidated repository inventory and SQL lease ownership predicates. |
| 3 Runtime | Measured Git process and fetch counts during a repeated mirror. |
| 4 Resources | Retained bounded Git output, suppressed dangling listings, and reused bounded concurrent mapping. |
| 5 Agent context | Reviewed status field selection, receipt references, job payloads and replay; their envelopes remain supported. |
| 6 Output | Preserved mirror JSON and added actionable submission fallback errors. |
| 7 Error handling | Exercised inaccessible inventory, stale lease, malformed HTTP response and absent counters. |
| 8 Security | Reviewed Git path ownership, ref updates, lease fencing and client retry boundaries. |
| 9 Concurrency | Conditional ref writes and transaction-local row locks fence mutable state. |
| 10 API | Compared worker, Git operator and submission client contracts. |
| 11 Dependencies | Kept dependency manifests and locks with the existing audits. |
| 12 Tests | Added regression cases to current deterministic and live suites. |
| 13 CI | Existing gates exercise the regressions. Timing remains diagnostic. |
| 14 Docs | Updated the Git operations and deployment descriptions. |
| 15 Agent workflows | Kept idempotency semantics, durable job responses and verification artifact references. |
| 16 Dead weight | Removed three duplicate inventory paths in favor of the shared Git module. |
| 17 Implementation | Three focused commits cover Git operations, leases, and client/storage behavior. |
| 18 Verification | See receipts below. |

## Cross-repository follow-ups and remaining work

No new P0–P3 findings or cross-repository changes are required by this pass.
Multi-region failover and production throughput still need deployed topology
evidence. Existing production-certification scope is tracked in
[EXTERNAL-BLOCKERS.md](../../EXTERNAL-BLOCKERS.md).

## Verification receipt

| Command | Result |
|---|---|
| `npm ci --ignore-scripts`, `npm run lint`, `npm run format:check`, `git diff --check` | Passed |
| `node --test tests/replication.test.js` | 3 passed |
| `node --test tests/backup.test.js` with the disposable test DSN | 6 passed, including the PostgreSQL restore |
| `npm run test:scale` and `npm run test:cloudflare` | 44 and 6 passed, respectively |
| `npm run demo:contest` and `npm run demo:hybrid` | Passed with local and emulated Artifacts fixtures |
| `npm audit --omit=dev --audit-level=high` and `npm audit --prefix cloudflare/artifacts-bootstrap --audit-level=high` | Zero vulnerabilities reported |
| Paired replication probe below, `node --check` on the probe | Passed |
| `npm test` on the baseline and on the implementation | Baseline 462 passed and 51 skipped. Implementation 467 passed and 52 skipped. Zero failures. |
| `npm run test:postgres` with the disposable test DSN | 41 passed with zero failures or skips |
| `npm run test:integration` with the disposable test DSN | 25 passed with zero failures or skips |
| [Source CI run 48865076383](https://github.com/kujolang/source/actions/runs/48865076383) | Exact implementation passed Node 22 deterministic tests, the PostgreSQL 16 fleet and live integration gates, and two-container failover. |

Run the paired probe with both checkouts available.

```sh
node docs/audits/evidence/hardening-2026-12-11/replication-probe.mjs /path/to/baseline .
```

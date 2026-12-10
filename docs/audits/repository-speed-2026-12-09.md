# Source speed hardening — 2026-12-09

Repository `kujolang/source`, branch `codex/source-speed-2026-12-09`.
Baseline `6d25bfa6c3f22a8311739943cccd4e7cb8a3591f` includes the prior
performance and security branches. Verified implementation ends at
`21ea161819296d5adf119131143bcfd49da8f8f2`. Source coordinates Git-backed
agent collaboration, workflow jobs and exact-candidate verification. The
runtime uses Node.js, pg and Git. This pass targets PostgreSQL write
round trips and CPU time in verification dispatch and applicability.

The original checkout contains local edits, including verification work
that overlaps this pass. The implementation and baseline used separate
worktrees.

## Findings and changes

| ID | Priority | Root cause | Change and evidence |
|---|---|---|---|
| SP-01 | P1 | Each Work or Change update deleted relationship projections and reinserted every member in a separate PostgreSQL request. Record JSON also serialized repeatedly in one write. | `src/postgres-store.js` issues up to 1,000 inserts per statement across four junctions and serializes the compatibility JSON once per write. A decision's work projection uses one scoped INSERT SELECT. The live test covers duplicates, escaping, bounds, clearing, and rollback after failure in a later batch, including the replication event. |
| SP-02 | P1 | A dispatch revalidated and hashed the entire policy separately for each scheduled identity. Prerequisite and previous-receipt lookups repeatedly scanned lists. | `src/verification.js` and `src/verification-dispatcher.js` share validation and the canonical policy digest across the requested check identities. Request-local maps index definitions, prior status, and dependencies. The single-check and batch APIs produce the same identities, and queue status is still read at the existing point in the dispatch loop. |
| SP-03 | P1 | Applicability examined every pending edge for each affected path and rebuilt copies of the affected set during optional-check selection. | `src/impact-planner.js` indexes target prefixes by sorted strings and exact keys. It consumes each reached target once and reuses the affected-path index for protected prefixes and optional checks. Differential tests compare to fixed-point closure and direct prefix matching across overlapping prefixes, cycles and Unicode. |

## Measurements

[The paired probe](evidence/speed-2026-12-09/probe.mjs) used seven timed samples
per revision after one warm-up on a shared x86-64 macOS host, with Node 26.12.1
and a disposable local PostgreSQL 14.20 database. Application SQL counts
exclude BEGIN and COMMIT. The dispatcher fixture uses fixed store and Git
responses to isolate planning and identity work. A probe setup error involving
unseeded foreign keys was corrected on both revisions before sampling.

| Workload | Median before → after | Equivalent output |
|---|---:|---|
| Rewrite a Work with 1,500 decisions | 606.483 → 93.015 ms | 1,505 → 7 SQL statements. Same projected IDs and row count. |
| Redispatch 80 queued verification checks | 84.865 → 3.820 ms | 160 → 2 reads of an instrumented policy field. Same 80 identities, epochs, pending jobs and coalesced results. |
| Plan impact for 4,000 changed paths and 1,000 dependency edges | 438.232 → 22.808 ms | Same 5,000 affected paths, seven selected checks, omissions and reasons. |

Output digests matched for all three workloads. The [baseline samples](evidence/speed-2026-12-09/before.json)
and [implementation samples](evidence/speed-2026-12-09/after.json) retain raw
timings. These are component timings on the fixture sizes shown. Fleet
throughput, peak memory, build size, and token usage were outside measurement.

## Checklist coverage

| Phase | Evidence and scope |
|---|---|
| 0 Repository | Read package scripts, CI, storage, candidate broker, dispatcher, planner, worker and prior reports. |
| 1 Baseline | Ran the unchanged suite and the same probe against the starting SHA. |
| 2 Complexity | Shared write projection and policy identity logic. |
| 3 Runtime | Counted PostgreSQL statements and policy reads and measured all three workloads. |
| 4 Resources | Bounded SQL statement membership. Planning indices belong to one invocation. |
| 5 Agent context | Reviewed verification receipts, dispatch, discovery and scheduling retries. Existing payloads and progressive receipt access remain supported. |
| 6 Output | Compared full fixture output digests, including selected and omitted check reasons. |
| 7 Failure semantics | Exercised a failing later SQL batch and confirmed record, projection and replication rollback. Preserved conservative planning defaults. |
| 8 Security | SQL literal handling, exact policy bindings, original receipt integrity, producer checks and lease fencing were reviewed for the changed paths. |
| 9 Concurrency | Kept ownership of PostgreSQL writes and reads within their existing boundaries. Dispatch reads live job status in the same order. |
| 10 Contracts | Existing HTTP, CLI, configuration, environment, schemas and stored formats are preserved. |
| 11 Dependencies | Existing package locks were audited. |
| 12 Tests | Added differential planner, batch identity and live projection regressions. |
| 13 CI | Regression tests use statement counts, output equivalence and rollback instead of latency thresholds. |
| 14 Docs | Documented relationship batch behavior and verification prefix indexing. |
| 15 Agent workflows | Kept exact verification identity and existing scheduling, receipt and decision shapes. |
| 16 Compatibility | Kept legacy synchronous storage behavior and request-local trust checks. |

The four normalized projection tables still replace membership as a set. A
delta implementation would need workload evidence and care around transactions
and replication. Dispatch still reads one prior-job status per check to retain
its existing consistency window. No cross-repository code change is needed.

## Verification

Node 26.12.1, case-sensitive APFS temporary directories, and credential
helpers disabled for fixture Git operations. The unmodified baseline passed
455 tests, with 49 opt-in skips. The final runtime and verification sweeps
used the same platform plus the disposable PostgreSQL service.

| Command | Result |
|---|---|
| `npm test` | 457 passed, 50 opt-in skips, zero failures |
| `node --test tests/verification.test.js tests/impact-planner.test.js` | 14 focused tests passed |
| `node --test tests/verification.test.js tests/impact-planner.test.js tests/postgres-regressions.test.js` with the test DSN | 24 passed |
| `npm run test:postgres` with `SOURCE_TEST_DATABASE_URL` | 38 passed, including the new multi-batch rollback test |
| `npm run test:integration` with `SOURCE_TEST_DATABASE_URL` | 25 passed, zero failures or skips |
| `npm run test:scale`, `npm run test:cloudflare` | 43 and 6 passed, respectively |
| `npm run demo:contest`, `npm run demo:hybrid` | Passed with local/emulated Artifacts |
| `npm run lint`, `npm run format:check`, `git diff --check` | Passed |
| `npm audit --omit=dev --audit-level=high`, `npm audit --prefix cloudflare/artifacts-bootstrap --audit-level=high` | Both passed with zero findings |
| `npm run test:container` | Local Docker daemon unavailable. Hosted CI runs the container failover gate. |

Run the probe from the implementation worktree with
`SOURCE_TEST_DATABASE_URL=<disposable-dsn> node docs/audits/evidence/speed-2026-12-09/probe.mjs <baseline-worktree>`,
then omit the worktree argument for the implementation. The probe creates and
removes its own schema.

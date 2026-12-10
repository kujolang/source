# Source performance hardening — 2026-12-01

## Repository and scope

Source (`kujolang/source`), branch `codex/agent-native-integration`.
Starting SHA: `5360fbd73659991b9f2e5975be365aa8b06c5ded`.
Ending verified code SHA: `96f26c168507cc88be256ae5c2a573b165344f7f`.
Hydration commit: `778a6f9`; verification-selection commit: `96f26c1`.
Fix-mode kujo-hardening, scoped to performance and resource efficiency. Source
provides Git-backed agent collaboration, verification and integration with
JSON, SQLite and PostgreSQL stores. Node 26.12.1 on the local macOS host;
Git, pg and js-yaml remain unchanged. This extends, rather than repeats, the
November 29/30 audits. No release, deployment, sibling repository edits, or
100/250/1,000-agent capacity campaign was performed.

## Baseline and measurements

Baseline `npm test`: 484 tests, 437 passed, 47 opt-in tests skipped, zero failed
(567.434 seconds). No baseline failures. Full logs are ignored under
`audit-results/performance-2026-12-01/`; compact reproducible probes and JSON
are committed under `evidence/performance-2026-12-01/`.

Each probe performs seven equivalent iterations against the same fixtures.
Timings below are medians on a shared host; operation counts are stronger
regression evidence than latency. These are component probes, not production
throughput or agent-capacity claims. No memory-byte or token savings claimed.

| Workload | Before | After | Preserved result |
|---|---:|---:|---|
| 1,000 SQLite record hydration | 1,000 prepares / 1,000 admissions; 112.24 ms | 1 prepare / 1 admission; 6.84 ms | 1,000 records, checksum 499500 |
| Directory page over 10,000 descendants | 10,000 transferred rows; 33.73 ms | 10 transferred rows; 29.32 ms | Same ten ordered names |
| 1,000 project repositories | 1,000 simultaneous reads | 32 simultaneous reads | All 1,000 cards in order |
| 1,000 decisions, fallback store | 1,000 simultaneous reads | 32 simultaneous reads | All 1,000 decisions |
| 10,000 historical verification receipts | 119,949 receipt-sort comparisons; 384.18 ms | No receipt sort; 228.76 ms | Identical evaluation result |

A paired renderer probe on the real SQLite store returned
`DB_ADMISSION_EXHAUSTED` with 743 rejected reads using the starting renderer,
and 1,000 cards with zero rejected reads using the fixed renderer. Both renderers
used the same fixture/current store; this isolates renderer admission behavior.
See `sqlite-render.mjs` and `sqlite-render.json`.

Directory SQL still scans descendants and uses internal deduplication/sorting.
The improvement is bounded transfer/materialization in JavaScript, not an
indexed constant-time listing. Verification still validates and hashes all
receipts; no persistent trust cache or skipped authorization was introduced.

## Findings and implemented fixes

All findings have high confidence, supported by the source and fixture probes.

| ID | Priority | Area / root cause | Action / regression evidence | Status |
|---|---|---|---|---|
| P4-01 | P1 | SQLite lacked native bulk reads; service hydration queued and prepared every record separately | Parameterized json_each join, bounded 1,000 paths, one owned connection; ordering, duplicates, missing rows, 2,505-row chunking, rollback and stale-context tests | Fixed |
| P4-02 | P1 | Directory listing transferred every descendant path to extract a small page | SQL direct-child projection, distinct names, UTF-16 cursor and page limit; legacy-reference tests including non-BMP names and directory/file collisions | Fixed |
| P4-03 | P1 | Project renderer eagerly admitted all repository reads | Existing mapConcurrent primitive, 32 workers, ordered complete output and draining admitted work before error; 1,000-card and injected-failure tests | Fixed |
| P4-04 | P1 | Decision hydration bypassed shared bounded fallback helper | Reuse readJsonBatch, retain 1,000-decision bound and duplicate/missing semantics; 998 unique plus duplicate and missing test | Fixed |
| P4-05 | P2 | Verification sorted entire receipt history to select one latest execution | Linear stable-precedence selection, same failure-first tie handling, producer filtering and expiry; randomized reference-sort comparison in both input directions | Fixed |

## Checklist coverage (phases 0–16)

| Phase | Evidence and scope decision |
|---|---|
| 0 Repository | Read package scripts, CI, storage/service/view/verification paths, prior audit boundaries; clean initial tree |
| 1 Baseline | Full unchanged suite plus identical before/after probes |
| 2 Complexity | Removed duplicate decision batching and directory transformation arrays; preserved established interfaces |
| 3 Runtime | Storage query/admission counts, directory transfers, receipt selection and view concurrency measured |
| 4 Resources | No new cache or dependency; bounded batch and view fan-out, failure drain; SQL still scans descendants |
| 5 Agent context | Reviewed scoped broker reads, JSON complexity budgets and retry controls; no prompt/schema changes, no token estimate |
| 6 Output | Full evidence retained in files; rendering preserves all cards, receipts preserve full diagnostics; no result truncation |
| 7 Failure semantics | SQL rollback/expired contexts and repository read failures tested; no fallback hides errors |
| 8 Security | SQL parameters, scope-derived paths, receipt integrity/producers, HTML escaping and admission controls preserved; not a new comprehensive security certification |
| 9 Concurrency | Bulk reads share existing owned transaction; concurrent readers wait for rollback; UI work drains on failure |
| 10 Contracts | New SQLite method matches PostgreSQL bulk shape; no API/CLI/schema/env changes; service results remain ordered and complete |
| 11 Dependencies | package/lock unchanged, npm audit recorded below; no speculative dependency replacement |
| 12 Tests | Seven new behavioral cases across hydration and verification; existing full suite rerun |
| 13 CI | New tests auto-discovered by npm test; operation counts and functional equality are ratchets, no wall-clock thresholds |
| 14 Documentation | SQLite read contract and explicit listing scan limitation documented |
| 15 Agent ergonomics | Self-contained probes runnable from repository root; preserved compact receipts and evidence links |
| 16 Dead weight | No removal justified; dispatch lookup maps (policy max 100), statement caching, planner rewrites and dependency replacement left unchanged absent meaningful new evidence |

## Compatibility and remaining scope

Public HTTP/CLI behavior, schemas, stored formats, config and environment
variables remain unchanged. SQLite gains an additive internal bulk method.
No cross-repository change is required. No new unresolved confirmed issue is
being deferred by this pass. Broad fleet/staging capacity, legacy synchronous
PostgreSQL transaction behavior and JSON nontransactionality remain the
previously documented boundaries; this pass makes no new claim about them.
Directory indexing beyond the transferred-row reduction and prepared-statement
caching need separate workload evidence; they are not proven blockers.

## Verification receipt

Final suite: 491 tests, 444 passed, 47 opt-in tests skipped, zero failed
(435.539 seconds). No introduced regression. Live PostgreSQL/integration and
container gates were not run in this local pass; those opt-in requirements are
not represented as passed. Commands run from repository root:

- `npm test` with credential helpers disabled: baseline and final both passed as recorded above.
- `node --test tests/performance-hydration.test.js tests/storage-session-hardening.test.js tests/verification.test.js`: 29/29 passed.
- `npm run lint`: 144 JavaScript files passed syntax checks.
- `npm run test:cloudflare`: 6/6 passed.
- `npm audit --omit=dev --audit-level=high`: zero vulnerabilities.
- `git diff --check`: passed.
- `node docs/audits/evidence/performance-2026-12-01/hydration.mjs`
- `node docs/audits/evidence/performance-2026-12-01/directories.mjs`
- `node docs/audits/evidence/performance-2026-12-01/receipts.mjs`

Before probes used the starting SHA; after probes used the final implementation.
The first focused run caught a NULL-name SQL function call, fixed with COALESCE;
an intermediate quoting typo was caught before verification completed. A suite
started against that typo was stopped and its log retained as
`interrupted-syntax.log`; it is not a passing receipt. Final source stayed fixed
through final verification. Baseline regression-probe failures are retained.

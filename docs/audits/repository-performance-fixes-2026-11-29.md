# Source performance fixes — 2026-11-29

## Repository and scope

User instruction: **“Fix them all”**, referring to PERF-01–11 in the [review](repository-performance-2026-11-29.md). Repository `kujolang/source`, branch `codex/agent-native-integration`, starting SHA `20c777eefa204e2680005e44d02c0fbd380c124f`. This is implementation mode under kujo-hardening. The earlier review and raw baseline remain unchanged. Implementation commit IDs and final verification are recorded in the verification receipt alongside this run's evidence.

The scope is the eleven reviewed findings, not a release, deployment, website update or restart of the paused capacity campaign. Source remains a Git-backed agent collaboration service using Node, pg/js-yaml and JSON/SQLite/PostgreSQL persistence.

## Implementation ledger

| ID | Priority | Root cause and change | Regression evidence | Status |
|---|---|---|---|---|
| PERF-01 | P1 | `verification.js` validates/hashes policy once and hashes/groups receipts once per evaluation; preserves latest failure, expiry and producer filtering | Multi-check work-count test, existing identity/corruption/expiry cases, CPU probe | Implemented |
| PERF-02 | P1 | `impact-planner.js` uses a queue of newly affected prefixes and unresolved edges instead of rescanning growing affected sets to a fixed point | Reversed 200-edge graph, overlapping prefixes, cycles and conservative cases | Implemented |
| PERF-03 | P1 | `integration-planner.js` reads one topologically ordered ancestry graph, propagates head bitsets, and reads base timestamp once | Exact report comparison with original all-pairs fallback; chain/independent counts; existing crash/ancestry tests | Implemented |
| PERF-04 | P1 | PostgreSQL/SQLite direct-record pages use indexed full logical names, database-side cursor/order/LIMIT; hierarchical listing uses literal prefix ranges | Missing cursor, dotted identifiers, literal prefixes, supplementary Unicode; real plans | Implemented |
| PERF-05 | P1 | PostgreSQL queue uses indexed scope seeks and limited ready selections per scope instead of backlog-wide ranking; empty dependency arrays avoid expansion; failed-dependency maintenance locks/updates at most 1,000 rows | Concurrent claimant regression, priority/dependency/cancellation tests, actual 20,000-job plan | Implemented |
| PERF-06 | P1 | `store-batch.js` bounds bulk reads at 1,000 and fallback concurrency at 32; broker batches proposals/receipts and reuses validated operation-local loads | Exact lifecycle tests, PostgreSQL broker read counts, helper order/missing-row/admission tests | Implemented |
| PERF-07 | P1 | Source snapshots under project lock, assembles outside, then compares current inputs before saving; accept/dispatch validate artifact bytes outside lock and revalidate metadata/expiry inside | Barrier tests prove same-project progress and reject stale changes/new failure evidence | Implemented |
| PERF-08 | P0 | Unpaginated work listing hydrates in chunks, retaining all records and order | 2,505-record live regression, 5,000-record probe, cursor and missing-row checks | Implemented |
| PERF-09 | P2 | Async PostgreSQL artifact I/O uses parameterized Buffer writes and direct bytea result parsing without JSON/base64 wrapping | Binary/empty/missing round trips, transactional rollback, paired 1/8 MiB benchmark | Implemented |
| PERF-10 | P1 | Candidate export consumes Git batch output incrementally with backpressure, per-blob hashes, cancellation and cleanup | Existing raw-byte/path/limit tests; corrupt stream cleans partial output; 64 MiB memory probe | Implemented |
| PERF-11 | P2 | SQLite credential lookup uses an expression index; JSON async refresh uses a coalesced asynchronous bounded scan with generation invalidation | Async refresh/revocation race, existing capability tests, zero synchronous reads in resource probe | Implemented |

## Measurements

[Raw results and executable probes](evidence/performance-fixes-2026-11-29) preserve the same fixture sizes and semantic assertions as the review. Copies change only expected work counts/lock behavior where those are the intended fixes; the storage probe now asserts a successful full work list instead of the previous error. PostgreSQL broker and alternating artifact probes add backend-specific evidence. These are local measurements, not production latency or capacity promises.

| Fixture | Review baseline | After | Interpretation |
|---|---:|---:|---|
| 100 checks, 1,000 receipts | 100,000 receipt visits; median 3,497.03 ms | 1,000 visits; 24.27 ms | About 99.3% less elapsed time in this fixture |
| 200 reversed dependency edges | 1,353,600 target accesses; 177.30 ms | 400 accesses; 3.53 ms | About 98.0% less elapsed time; forward-order control 3.10 → 3.36 ms, so no universal speedup claim |
| 24-proposal dependency chain | 553 ancestry commands, 24 timestamp reads | One ancestry graph command, one timestamp read | All proposals and candidate ancestry retained; exact-report fallback comparison covered by tests |
| PostgreSQL page of 10 / 20,000 total records | Scan 5,000 matches and sort; EXPLAIN 47.921 ms | Index scan returns 10; EXPLAIN 0.111 ms | Single diagnostic samples; not a timed statistical benchmark |
| Claim one / 20,000 queued jobs, 10 scopes | Rank/scan backlog; EXPLAIN 289.968 ms | Indexed scope seeks and one eligible row per scope; EXPLAIN 2.255 ms | No backlog-wide window rank or empty-dependency function loops in the observed plan |
| Work list / 5,000 records | Throws bulk limit error | Returns all 5,000 | Contract repair, not truncation |
| 64 MiB candidate export | 134,758,138 extra external bytes | 38,251,805 | About 71.6% lower observed external-buffer increase; sampled peak, not RSS or concurrent peak |
| JSON async lookup / 1,000 grants | 1,000 synchronous reads cold/expired | Zero synchronous reads | Same grants loaded asynchronously in bounded groups; not O(1) JSON lookup |

CPU figures use five warm samples, with work counters measured separately. One-check verification control improved 36.61 → 23.10 ms; intermediate 10/50-check results are retained in JSON. Memory uses a single export, 5 ms sampling plus post-call measurement and pre-export GC; sampling can miss peaks. Timing and memory variability remain host-dependent.

The PostgreSQL broker probe measures **two bulk reads (1 proposal and 16 receipts)** plus five individual metadata reads for evaluate, rather than separate queries for each proposal/receipt. Status uses the same two batches, nine individual reads and two Git commands (JSON baseline status used four Git commands). Acceptance deliberately re-reads metadata across its outside-lock/inside-lock phases: four batches and 15 individual reads. On the JSON fallback, acceptance's individual read count rises 30 → 49 because those rechecks are real I/O; it trades extra inexpensive metadata work for shorter lock occupancy, not a blanket operation-count reduction. No trust cache survives an operation.

The alternating PostgreSQL artifact benchmark uses seven paired rounds after warmup, with all 256 byte values included in equality checks:

| Size | Write median before → after | Read median before → after |
|---|---|---|
| 1 MiB | 52.40 → 32.65 ms | 27.60 → 28.02 ms |
| 8 MiB | 457.90 → 188.04 ms | 311.78 → 148.21 ms |

The 1 MiB read control is effectively flat/slightly slower. pg's default bytea result parser returns a Buffer; its text wire representation remains hex, so read network payload can be larger than the old base64 representation even though JSON wrapping and conversion are removed. Raw binary result mode was tested and rejected because the installed driver decoded the bytes as text. No dependency patch or unsafe conversion was retained. Native Buffer parameters reduce write SQL expansion. Existing connection-refused/name-resolution psql fallback remains available outside transactions; it retains the old encoding costs.

## Safety and compatibility

Public API/CLI signatures, receipt/candidate hashes, policy rules, JSON record formats, configuration and environment variables remain unchanged. No dependency/version changes. PostgreSQL and SQLite gain derived indexes; normal store initialization creates them for existing databases. Large installations should account for index-build time and locking during upgrade. SQLite's logical-name index uses the deterministic `source_name_key` function registered by `SqliteStore` to preserve JavaScript UTF-16 ordering; raw external writers and older Source builds must not write that index without the function (remove/rebuild the derived index when downgrading). No data migration or deletion is needed.

Planning can now explicitly reject inputs changed during computation, asking the caller to replan; this prevents stale snapshots without holding the lock for Git assembly. Artifact preparation is scoped to one operation. Current policy, retirement, proposal eligibility, Git identity, receipt metadata and expiry are rechecked before acceptance/dispatch. Dispatch is evaluated against its current dispatch record, preserving concurrent coalescing. The atomic replacement path retains its existing single transaction and may still do verification work within that transaction; splitting and promotion also retain their safety-critical transaction boundaries. This pass removes the measured assembly lock bottleneck and external artifact work from ordinary accept/dispatch, not every expensive transaction in the system.

Large ancestry graphs exceeding the bounded Git output budget fall back to the prior per-proposal checks rather than failing supported histories. Missing/corrupt Git objects retain prior diagnostics; actual subprocess timeout still fails. No candidate ref or canonical branch mutation is authorized by graph discovery. Streaming export keeps path, symlink/submodule, size and integrity restrictions, kills failed subprocesses, drains/tears down streams, and removes partial exports from its initially empty workspace.

Queue fairness still caps each ready project's burst when multiple projects are eligible and lets a single project fill a claim. Row locking, SKIP LOCKED, lease tokens, attempts, priority, cancellation and dependency completion checks remain. Work scales with scopes and dependency-bearing records in adverse queues; this is not constant-time scheduling under arbitrary graphs. Hierarchical `includeDirs` listings still deduplicate projected names within an indexed prefix range; only direct-record pages have the new ordered-name fast path. JSON grants retain the existing refresh lifetime and full in-memory cache; the change removes blocking refresh and duplicate concurrent scans, while SQLite gets indexed lookup.

No security validation was removed. Existing receipt trust, artifact integrity, candidate identity, authorization and transaction fences remain covered. No new vulnerability or production certification is claimed. No cross-repository change is required.

## Verification and intermediate failures

Baseline from the immediately preceding review at the same implementation: full suite 389 pass / 39 skip / zero failures; live PostgreSQL 27 pass / zero skips/failures; lint passed.

Development checks caught and corrected:

- Streaming error cleanup initially waited for a child close while unread stdout remained; corrupt-blob test exposed a hang. The process/streams are now torn down before waiting, with partial-workspace cleanup asserted.
- An existing planner work-count test still forced the old independent-head seam but not the new graph seam. Its reference explicitly disables graph indexing now; it still compares exact reports with the all-pairs path and requires zero pairwise calls in the fast path.
- Raw binary pg results returned text rather than byte-exact Buffers; the supported bytea parser path passed empty, arbitrary-byte and transaction tests.
- A late caller joining an invalidated grant refresh could receive a transient unknown-credential result. A reproduced regression now requires the refreshed revoked result for both original and late callers; the generation guard retries invalidated snapshots.
- The existing queue SQL-shape guard expected `row_number`, the operation intentionally removed. Its bounded-cleanup checks are retained and its scalability guard is updated; live fairness/priority/concurrent-claim tests verify behavior.

One full development run completed with 397 passes, 40 skips and the one obsolete SQL-shape assertion failure. Its private-remote negative-auth test also encountered a host macOS keychain helper wait; only that test-owned helper was terminated. The final run isolates credential helpers through command-local `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=credential.helper GIT_CONFIG_VALUE_0='' GIT_TERMINAL_PROMPT=0`, without changing Git configuration. The capability retry correction affects the JSON fallback; the live PostgreSQL gate bypasses that fallback.

Detailed logs are retained under ignored `audit-results/performance-fixes-2026-11-29/`; final command results and SHA-256 log receipts are committed in `evidence/performance-fixes-2026-11-29/verification.json`. All required final checks must pass before committing implementation. Existing default-suite skips remain distinct from executed live gates.

## Checklist coverage and remaining boundaries

Phases 0–16 reuse the scoped review coverage: implementation/contracts/dependencies are anchored to its baseline, and no deletion or speculative rewrite was admitted. Phases 17–18 add all eleven fixes, work-count/behavioral regressions, paired measurement, live concurrency/rollback checks and upgrade notes. Token/build/binary-size estimates are not relevant to these runtime fixes; detailed logs stay in files and summaries link to evidence.

No PERF-01–11 item is intentionally deferred. The limits above describe preserved compatibility paths and workload dependence, not evidence of an unverified speedup. Older open synchronous-PostgreSQL transaction semantics and non-cooperative handler cancellation findings were outside these eleven fixes and remain separate historical work. The paused capacity campaign stays paused. No new SignalBox capture is warranted for resolved work; Strata holds the completion/handoff with these evidence links.

## Final verification receipt

Verified implementation: `cfd20db7f2702c97950029864a1b17b8a5e171ba`. Full suite: **398 pass, 40 skip, zero failures**. PostgreSQL: **30 pass, zero skips/failures**. Mandatory live integration: **25 pass, zero skips/failures**. Lint, probe syntax, all seven probes and diff checks passed. The owned disposable database was dropped and absence verified. No unresolved implementation blocker among PERF-01–11. See the JSON receipt for exact commands, implementation commits and log hashes.

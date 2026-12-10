# Source deep storage and session hardening — 2026-11-30

## Repository and boundary

Repository `kujolang/source`, branch `codex/agent-native-integration`, starting
SHA `3385616da23fb4563a60ab06548bef2becdb782e`. Fix-mode kujo-hardening pass,
including the prior H2-08 SQLite integrity gap. No release, deployment, sibling
repository change or agent-capacity campaign was requested or performed.
Verified implementation ending SHA: `3da3c77b4f5aaeba6b445f7cd8538a00f85995fd`.
Final receipts are recorded in the adjacent verification artifact. The evidence commit follows the implementation commit.

Source is a Node/Git collaboration service with JSON, SQLite and PostgreSQL
stores. This pass inspected service mutation/audit boundaries, connection and
transaction ownership, session issuance/read/revocation, capability expiry,
batch admission, rate-state retention, worker/client retry boundaries and
failure-path tests. Existing security and integration architecture remains.

## Baseline and discovery

The unmodified baseline ran 466 tests: **419 passed, 46 skipped, one failed**.
The failure was the Workcell cancellation test reading a not-yet-written cancel
file after one `setImmediate`. The executor already awaits that write before
returning; a single event-loop turn is not a filesystem completion signal.
The same assertion now runs after the executor rejects cancellation. No timing
threshold was increased and no assertion was removed.

Sixteen initial behavioral regressions failed against the original implementation.
Several are controls for absent async ownership rather than separate defects;
the ledger groups root causes, not failing assertions. A further audit-failure
test demonstrated persisted work. The live PostgreSQL baseline probe returned
`sessionReadable:false` and `bearerAuthorizedAfterLogout:true`.

One initial post-fix full run was deliberately stopped before further service
mutation fixes were applied. Its cancellation results are retained and are not
a passing receipt. The first PostgreSQL gate passed 37 tests before that final
expansion; final gates are recorded separately.

## Finding ledger

All findings are supported by source and behavioral evidence, confidence high.
P0 follows the skill's integrity/security/contract scale, not CVSS severity.

| ID | Priority | Finding | Fix and regression evidence | Status |
|---|---|---|---|---|
| H3-01 | P0 | SQLite async service mutations lacked atomic rollback (prior H2-08) | Owned async transactions, bounded queue, guarded synchronous access, expired detached contexts; failed-audit and concurrent read/modify/write tests | Fixed |
| H3-02 | P0 | Synchronous SQLite transaction committed an async callback before its awaited work finished | Reject async functions before invocation and reject returned thenables with rollback and expired callback context | Fixed |
| H3-03 | P0 | SQLite BEGIN failure left transaction depth nonzero, so later operations bypassed transactions | Set depth only after BEGIN succeeds, reset in finally; injected BEGIN failure followed by rollback | Fixed |
| H3-04 | P1 | SQLite rate counters retained expired client keys indefinitely | Expiry index and at most 1,000 expired deletions per 1,000 operations; active-budget and retention tests | Fixed |
| H3-05 | P0 | Missing/malformed expiry failed open, and exact expiry remained valid for one timestamp boundary | Shared finite-date check for capability and session authorization; sync/async invalid and boundary tests | Fixed |
| H3-06 | P0 | Session grant issuance, work creation, membership updates and binding metadata could persist after audit failure | Group database mutations and audits in transactions; binding uses project mutation ownership; SQLite and PostgreSQL fault injection | Fixed |
| H3-07 | P1 | Evidence hydration bypassed bounded batch helpers and launched every fallback read together | Reuse readJsonBatch; complete ordered results, 32-way fallback, native batches of at most 1,000 | Fixed |
| H3-08 | P0 | Logout invalidated a session but left its bearer capability authorized | Revoke the session grant together with session invalidation; both cookie and bearer rejected; PostgreSQL injected delete failure restores both | Fixed |
| H3-09 | P0 | PostgreSQL async session reader indexed textual SQL output as structured rows, always returning null | Use structured row retrieval and restore scope/grant ID from the verified capability; real cookie and home redirect work before logout | Fixed |
| H3-10 | P1 | Existing Workcell cancellation test raced its control-file write | Assert after executor completion, which drains cancellation I/O; preserve exact file contents, rejected result and released-slot assertions | Fixed test race |

## Implementation and compatibility

### SQLite ownership

`src/sqlite-store.js` uses AsyncLocalStorage to associate connection access with
one active operation. A bounded semaphore admits one owner and, by default,
256 queued operations. The optional constructor setting `maxPending` accepts
0–10,000. Overflow uses the existing `DB_ADMISSION_EXHAUSTED` contract (HTTP503).
Unrelated synchronous access fails with `SQLITE_TRANSACTION_BUSY` rather than
observing uncommitted data or accidentally joining another callback's transaction.
Async store methods wait for ownership; nested transactions share the outer
transaction and are not savepoints. Always await work started within a callback.
Detached callbacks cannot write through an expired context.

Async BEGIN IMMEDIATE uses a bounded five-second lock-acquisition retry with
nonblocking waits. It never replays a transaction callback. This avoids blocking
the JavaScript callback that must finish a competing connection's transaction.
SQLite statements themselves are still synchronous; no pooled-I/O or large-fleet
claim is made. Raw database handles must not be cached to bypass store ownership.
HTTP classifies SQLite busy/locked conditions as temporary storage failures.

The database format is preserved, with one additive rate-expiry index created
idempotently for existing databases. Cleanup preserves active windows; it bounds
cleanup work and expired retention, not total active-key cardinality.

### Service and identity

`src/source.js` and `src/capability.js` now revoke a session-issued grant during
logout and group async security/mutation writes with their audits. PostgreSQL and
SQLite provide rollback; JSON retains its documented nontransactional behavior.
The synchronous PostgreSQL transaction limitation remains outside this change.
Valid dates, credentials, capability hashing and action semantics are preserved.
Missing, malformed and exactly expired dates are intentionally rejected.

Binding metadata is serialized with other project mutations. Database rollback
does not undo Git configuration or a remote Worker repository already created by
binding. Those external effects remain a separate recovery boundary; this pass
makes no cross-system atomicity claim.

`src/postgres-store.js` retrieves human-session JSON through its structured row
helper. The change fixes actual cookie authentication, verified through HTTP,
not merely a mocked query. Restored sessions derive scope and grant ID from
the already-read capability, preserving the project redirect after reload without
an additional query. Revocation failure injection proves that a deleted
session and revoked grant both roll back within the async transaction.

Evidence hydration preserves requested order and missing-record filtering while
using the shared native batch/fallback limits. The normal per-change evidence
limit remains 1,000. Direct larger helper calls are now split instead of exceeding
the PostgreSQL bulk limit; no evidence-limit increase is implied.

No CLI flags, environment variables, serialized record fields or dependencies
changed. Corrected expiry/logout behavior and guarded synchronous access during
an async operation are intentional contract corrections. Existing synchronous
callers must use async store methods when sharing a serving connection.

## Measurements

The [paired executable probe](evidence/hardening-2026-11-30/probe.mjs) loads actual
baseline modules from the starting SHA and compares the same fixtures with the
new implementation. [Raw results](evidence/hardening-2026-11-30/probe.json):

| Fixture | Before | After | Useful result preserved |
|---|---|---|---|
| Failed workflow audit | One workflow persisted | Zero workflows persisted | Operation rejects the audit failure |
| 2,000 expired rate rows plus one active client, two sets of 1,000 operations | 2,001 rows after each set | 1,001 then 1 row | Active budget remains enforced |
| 1,000 evidence fallback reads | Peak 1,000 pending fixture reads | Peak 32 | All 1,000 IDs returned in order |

Native batch regression covers 2,505 requested IDs with `[1000,1000,505]` batches.
The [SQLite HTTP probe](evidence/hardening-2026-11-30/sqlite-http-probe.mjs)
([results](evidence/hardening-2026-11-30/sqlite-http-probe.json)) verifies 20
concurrent management requests retain 20 work records, a failed audit adds zero,
and a saturated zero-waiter connection returns HTTP503. This is a small local
behavioral regression, not a resumed agent-capacity campaign.
These are deterministic work counts and failure semantics, not production latency,
RSS, CPU speedups, token savings or new concurrent-agent capacity. Dependency and
build surfaces are unchanged; no irrelevant benchmark was invented.

## Coverage of the hardening checklist

| Phase | Evidence and disposition |
|---|---|
| 0 architecture | Root/SHA/clean baseline, package, CLI, CI, HTTP, stores and service boundaries inspected |
| 1 baseline | Full unmodified run, original-code red regressions, live PostgreSQL failure probe |
| 2 complexity | Reused shared batching, admission and transaction seams; one expiry predicate |
| 3 runtime | Evidence fanout and synchronous SQLite lock waits examined; work counts and competing-connection progress tested |
| 4 resources | Bounded connection waiters, stale contexts, expired rate-state retention, fixture cleanup |
| 5 agent context | Scoped evidence retrieval remains progressive and complete; no eager prompt/schema expansion or model registration |
| 6 output | Detailed logs preserved privately; public report and hashed receipt provide concise evidence pointers |
| 7 failure semantics | Audit, BEGIN, transaction rollback, overload and logout-delete faults tested |
| 8 security | Session/bearer authority, expiry, grant hashing, tenant-scoped API checks and credential lookup reviewed |
| 9 concurrency | Async/sync ownership, nested/detached callbacks, independent connections, queued failure recovery, lost-update control |
| 10 contracts | Existing valid inputs preserved; intentional expiry/logout/sync-during-async corrections documented |
| 11 dependencies | No dependency change; runtime audit executed; engine docs corrected to package contract |
| 12 tests | Store/service and real PostgreSQL HTTP regressions; original Workcell assertion retained at correct completion boundary |
| 13 CI | New regressions discovered by npm test; live session test added to existing PostgreSQL gate; no timing budget added |
| 14 docs | SQLite ownership/limits/schema/runtime and identity lifecycle updated |
| 15 agent DX | Executable baseline comparison, focused tests, precise ownership errors and provenance |
| 16 dead weight | No removal justified by consumer evidence; compatibility and external recovery paths retained |
| 17–18 implementation | Root-cause fixes and full relevant gates; exact results and limitations in verification receipt |

## Remaining boundaries

- **P0, historical:** synchronous PostgreSQL transaction semantics are not fixed by
  this pass. Use the verified async transactional API for serving mutations.
- **Known scope:** JSON writes remain nontransactional; Git and remote Worker
  effects are not database rollback participants. This is not a blanket guarantee
  that every synchronous service method includes its audit in a transaction.
- **Needs release-environment verification:** full container failover/browser
  gates and CI Node22/PostgreSQL16 matrix are separate from the local and Linux
  focused tests. No release-readiness or production-capacity certification.
- **Not worth changing:** speculative caches, dependency replacement, cosmetic
  architecture rewrites and wider ecosystem edits had no supporting evidence.
- No sibling repository change is required. The prior SQLite SignalBox finding
  is historical evidence; its resolution is recorded in this report and Strata,
  without creating a completed-work capture or changing its review disposition.

## Verification and provenance

[Machine-readable verification](evidence/hardening-2026-11-30/verification.json)
records commands, final counts, baseline/intermediate outcomes, log hashes,
implementation SHA, runtime and cleanup. Large logs stay in ignored
`audit-results/hardening-2026-11-30/`.

Only task-owned completed fixtures identified in test logs were removed
(46 baseline directories/8,724 KiB, then 79 directories/15,512 KiB); the logs
and cleanup manifests remain. Host disk space
was constrained, so no unrelated files, Docker images or databases were pruned.
The disposable PostgreSQL database is removed after its final gates complete.

The first final integration run passed 24 tests; the last failed with PostgreSQL
“No space left on device.” That failed receipt remains explicit. After reclaiming
only owned fixtures/database, the final identity and PostgreSQL session checks
passed on a fresh disposable database. Free space fell again to about 117 MiB,
so the complete local integration gate was not rerun. The full suite passed 437 tests with 47 skips before a final two-return
statement correction restored human-session scope/grant metadata. The final
identity regression suite and live PostgreSQL cookie/home/logout test cover that
small follow-up; the receipt identifies the exact post-full-suite file delta.

SignalBox: no new captures warranted. Fixed findings, routine verification and
known historical boundaries are not new unresolved captures. The detailed handoff
and current-state correction are consolidated into Strata after push.

## Hosted CI closeout

[GitHub CI run 46565581080](https://github.com/kujolang/source/actions/runs/46565581080)
completed successfully for `a7dfa34ca4baabc630b07d18e72f313d78cc0e9f`. Both
`deterministic` and `kujo-release-gate` passed, verifying the final code including
session metadata hydration on Node22, PostgreSQL16 and the container failover
gate. This closes the verification gap caused by local disk exhaustion; the
failed local integration receipt remains preserved. Browser/staging validation
and broader production-capacity certification are not implied.

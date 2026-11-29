# Source second pre-release hardening pass — 2026-11-29

## Repository and scope

Repository `kujolang/source`, branch `codex/agent-native-integration`, starting
SHA `9a2ce9c5e41c7b700fa03f6b73633aaf8142d5e0`. The user requested another deep
kujo-hardening pass to find and fix issues before release. This is implementation
mode with existing authorization to commit and push. No release, deployment,
website update or capacity-campaign restart is included.

Source remains a Node/Git application with pg, js-yaml, JSON/SQLite/PostgreSQL
backends, capability-scoped HTTP interfaces and isolated worker execution. The
previous PRE-01–12 fixes remain intact. This pass concentrates on queue identity,
creation/audit boundaries, blocking credential work, large project mutation and
rate-limit saturation, then follows the transaction contract into SQLite.

Verified implementation ending SHA: `262a6d15d0009a177bf3619cb175993d97a59461` (preceded by
`fccd2df`). Documentation/evidence follows in a separate commit.

## Baseline

The clean baseline ran all 455 tests: **414 passed, 41 skipped, zero failures or
cancellations**, in 340.344 seconds. Node 26.12.1 and Git 2.42.0 are installed;
live database checks use PostgreSQL 14.20 on a disposable local database.
Root dependency audit reports no known vulnerabilities. No dependency changed.

Initial new tests exposed replay metadata mismatch, ambiguous keys, failed-audit
persistence, synchronous hashing, unbounded visibility I/O, invalid rate settings
and saturation scans. The initial mixed-window control also failed its final
assertion that the new heap existed; that assertion was corrected to be
conditional, since the old implementation has no heap. This control's purpose is
behavioral equivalence, not inventing another baseline defect. All substantive
findings have independent implementation evidence and behavioral probes.

## Finding ledger

Confidence is high for every item below. P0 follows the skill's correctness and
integrity scale; it is not a CVSS score or an unauthenticated-exploit claim.

| ID | Priority | Finding | Action and evidence | Status |
|---|---|---|---|---|
| H2-01 | P0 | Queue deduplication silently accepted a different kind/payload/scope/configuration and returned caller-supplied metadata as if stored | Compare persisted execution identity, return stored schedule/attempts on valid replay, reject conflicts with `JOB_KEY_CONFLICT`/HTTP 409; live race and batch rollback tests | Fixed |
| H2-02 | P0 | External object/array keys were coerced into colliding strings; direct store keys were silently truncated to 240 characters | Validate explicit string keys at the correct boundary; preserve hashing of valid client keys; API and live store regressions | Fixed |
| H2-03 | P0 | Async organization/project/principal/workflow creation wrote records before a separate failing audit | Include writes and audit in the same supported async transaction; live PostgreSQL fault injection checks all four creation paths | Fixed for PostgreSQL; SQLite gap tracked separately |
| H2-04 | P1 | `createPrincipalAsync` still used `scryptSync`, blocking the event loop | Use existing promisified scrypt outside the write transaction, preserving salt, parameters, format and verification | Fixed |
| H2-05 | P1 | Visibility updates launched reads/writes for every repository in `Promise.all` | Hydrate/write in batches of 1,000, with 32-way fallback admission; 2,505-repository work-count and 1,005-repository PostgreSQL rollback tests | Fixed |
| H2-06 | P0 | NaN costs poisoned in-memory counts; invalid limits/windows could disable enforcement or reach storage | Validate rate budgets before delegation and at server creation; preserve zero-deny and finite cost clamping | Fixed |
| H2-07 | P1 | Every new key at full capacity scanned all active buckets | One indexed min-heap entry per bucket; mixed-window equivalence and bounded-index tests; saturation probe eliminates 1,000,000 map visits | Fixed |
| H2-08 | P0 | SQLite has no `transactionAsync`; a rejected async workflow creation leaves its record durable after audit failure | Executable isolated characterization and corrected SQLite documentation; requires async connection-ownership/serialization design that also protects synchronous callers | **Open integrity issue** |

## Changes and compatibility

### Queue identity

`src/postgres-store.js` compares kind, JSON payload, organization/project/work
scope, maximum attempts, priority and the prerequisite set on replay. Object key
order is immaterial; prerequisite order is immaterial. Available time does not
reschedule an existing job: a valid replay returns the stored timestamp and
attempt count. Same-key conflicts within a batch are rejected before mutation;
conflicts discovered after concurrent insertion roll the whole losing batch back.
The single-job path also checks the winner after an insertion race.

Keys and schemas are unchanged for valid requests. Existing clients that reuse a
key for different work now receive an explicit conflict rather than false
success. The PostgreSQL fleet fixture previously exercised differing payloads
under one key; its positive replay now sends the original payload. The original
queued-count/ID assertions remain, and new negative/race tests cover conflicting
requests. This is an intentional correction, not a weakened test.

Direct store keys must be nonempty strings of at most 240 characters. They are
not coerced or truncated. Client keys are validated before the existing scoped
hash is calculated. Missing/null keys still disable optional deduplication.
HTTP conflicts are 409; malformed keys are 400. No credential or stored conflicting
payload is included in the conflict message.

### Creation and resource boundaries

`src/source.js` groups four creation writes with their audits through the
backend's existing async transaction seam. PostgreSQL rollback is verified with
real rows. ID allocation may still leave harmless gaps. Password hashing uses
asynchronous scrypt, with unchanged cryptographic parameters and public principal
redaction. This frees event-loop execution; it does not reduce scrypt's CPU cost.

Visibility changes preserve all repository metadata and project visibility,
using shared bounded hydration and native batch writes, or 32-way fallback writes.
The surrounding PostgreSQL project transaction still rolls back all changes on
audit failure. No metadata schema or Git path migration is required.

`src/ratelimit.js` maintains an expiry heap with one entry per bucket, including
heap positions for removal/reset. A full map rejects an unexpired new key after
checking the earliest expiry, without a map traversal. Different windows are
supported. Three thousand deterministic mixed-window decisions match a reference
implementation; reset and heap cardinality are checked. Integer limits may be
zero; windows and maximum keys must be positive safe integers. Costs must be
finite and retain the 1–1,000 clamp. Invalid configuration now fails explicitly.

### SQLite limitation

The PostgreSQL fix does not imply SQLite rollback. `Source._asyncTransaction`
falls back to executing the callback when `transactionAsync` is absent, and
`SqliteStore` only implements synchronous `transaction(fn)`. The committed probe
rejects a workflow-creation audit and observes one persisted workflow afterward.
It is a characterization of an open bug, **not** a passing rollback test.

Safely fixing this requires transaction ownership across awaited operations,
bounded serialization, protection against unrelated synchronous callers joining
an open transaction, and defined behavior for nested/detached callbacks. Simply
awaiting a callback while reusing the global depth counter would introduce mixed
transaction races. No such unverified change was made. The SQLite guide now
limits its atomicity claim to synchronous callbacks and directs async atomic
serving workloads to PostgreSQL. This is a release concern for SQLite-backed HTTP
workflows and needs a dedicated implementation/verification pass.

## Measurements and evidence

[Executable paired probe](evidence/prerelease-second-2026-11-29/probe.mjs) loads the
historical modules from 9a2ce9c and compares them with the working implementation.
[Results](evidence/prerelease-second-2026-11-29/probe.json):

| Workload | Before | After | Equivalent useful behavior |
|---|---|---|---|
|100 rejected new clients against 10,000 live buckets |1,000,000 map-entry visits |0 visits |All 100 denied; same live-key bound |
|8 sequential human creations |0 one-millisecond timer ticks during creation |308 observed ticks |All 8 passwords verified |
|2,505-repository visibility update, instrumented store |2,505 individual reads,2,506 individual writes; peak 2,505 pending fixture operations |3 read batches and 3 write batches (`1000,1000,505`),1 project write; peak 1 pending fixture operation |All 2,505 repository visibilities updated |

Timer ticks vary by host and scheduling; there is no timing threshold in CI.
The native fixture's peak 1 does not mean fallback concurrency is 1: fallback
admission is 32. These are work-count/event-loop observations, not database latency,
RSS, production throughput, token savings or new agent-capacity claims. No model
registration, build-size or dependency-surface change warrants a new benchmark.

[SQLite characterization](evidence/prerelease-second-2026-11-29/sqlite-async-probe.mjs)
and its [result](evidence/prerelease-second-2026-11-29/sqlite-async-probe.json) retain
the unresolved integrity evidence. All probe state is isolated and cleaned up.

## Phase coverage

Coverage is risk-directed, not a claim of exhaustive line-by-line review. The
prior audit's unchanged architecture/security inventory remains applicable;
this pass independently inspected the affected implementation and contracts.

| Phase | Evidence/disposition |
|---|---|
|0 repository | Confirmed root, clean branch/SHA, package, current CI/testing contracts, HTTP/client/store/worker boundaries |
|1 baseline | Clean full run and independent before/after regression/probe evidence |
|2 complexity | Reused batch and transaction helpers; one queue replay identity function and indexed expiry lifecycle; no cosmetic rewrite |
|3 runtime | Examined SQL queue paths, saturated limiter scans, synchronous hashing and repository fanout; measured representative work |
|4 resources | Bounded heap cardinality, fallback admission and batches; finite rate budgets; no speculative cache |
|5 agent context | Scoped HTTP work context, separately fetched artifacts, bounded key/errors and replay behavior remain; no model prompt/MCP schema registration added |
|6 output | Generic conflict error omits other-job data; verbose test logs retained privately with hashed receipts |
|7 failures | Real SQL audit rollback, whole-batch conflict rollback and explicit 409; SQLite failure characterized honestly |
|8 security | Capability-scoped enqueue routes and external/internal key boundaries inspected; authentication hashing verified; no sandbox bypass |
|9 concurrency | Single and batch competing-key races, indexed expiry resets, project mutation transaction, mixed sync/async SQLite ownership gap |
|10 contracts | Valid key identity retained; malformed/reused-key behavior corrected; old synchronous SQLite guarantee clarified |
|11 dependencies | Runtime/package inputs unchanged; dependency audit run; no replacement justified |
|12 tests | Deterministic controls, actual HTTP status behavior, real PostgreSQL concurrency/rollback and existing integration gates |
|13 CI | Added queue-hardening live tests to the existing PostgreSQL gate; work-count assertions avoid flaky time budgets |
|14 docs | Queue replay, rate saturation, large mutations, creation atomicity and SQLite limits updated |
|15 agent DX | Focused tests, executable historical comparisons, precise error code and explicit unresolved backend boundary |
|16 dead weight | No deletion justified by cross-consumer evidence; preserve compatibility paths |
|17–18 fix/verify | Seven root causes fixed; one unsafe-to-shortcut integrity gap retained with evidence and local review capture |

## Remaining work and cross-repository boundaries

- **P0, open H2-08:** SQLite asynchronous mutation/audit atomicity, as above.
- Previously recorded synchronous PostgreSQL transaction semantics and
  non-cooperative handler cancellation remain separate historical work.
- Docker-dependent container/browser gates and the CI Node 22/PostgreSQL 16 matrix
  are not executed locally in this pass. No blanket release-readiness claim.
- No sibling repository modification is required by the seven implemented fixes.
- P3 cosmetic churn, speculative caches and unrelated feature removal were not admitted.

## Verification receipt

Exact commands, counts, implementation commits and private-log hashes are recorded
in [verification.json](evidence/prerelease-second-2026-11-29/verification.json).
The evidence/report commit follows the verified code commits and cannot name its own hash.

| Final gate | Result |
|---|---|
| Full suite | 466 tests: 420 passed, 46 skipped, zero failures/cancellations |
| PostgreSQL | 36 passed, zero skipped/failures |
| Mandatory integration | 25 passed, zero skipped/failures |
| Cloudflare | 6 passed |
| Native telemetry retry | 4 passed, assertions unchanged |
| Lint / format | 141 JavaScript files syntax-checked; diff check passed |
| Dependencies | Zero known runtime vulnerabilities |

One intermediate PostgreSQL run exposed the positive replay fixture's conflicting
payload, corrected as explained above. Subsequent PostgreSQL and full-suite runs
were interrupted by host disk exhaustion (SQLSTATE 53100 / ENOSPC). These failed
logs are retained; 232 precisely identified task-owned temporary directories were
removed (42.9 MiB), with no unrelated cleanup. The fleet retry passed, followed by
a complete PostgreSQL rerun on a fresh disposable database. The database was then
dropped and absence verified. These incidents are not counted as passing runs.

A later full run returned 419 passes, 46 skips and one native header-timeout
telemetry test failure (ECONNRESET). That unchanged test passed the baseline,
earlier full run and immediate isolated telemetry retry. The failed run overlapped
the PostgreSQL gate; host contention is a plausible explanation, not proven root
cause. Assertions were preserved. Its log remains alongside the final rerun.

Docker checks were unavailable because the daemon could not be reached. Local
results do not substitute for the CI Node 22/PostgreSQL 16 platform matrix.

## Local review record

Only the unresolved SQLite integrity finding was admitted to SignalBox. Exact-ID
and concept retrieval both passed for Capture
`cap_7e2cfd7f-fa16-4ae2-89f1-f647eb34f73e` and Signal
`sig_4b71ae2b-8ea9-4d87-8910-f165071bd860`. No equivalent duplicate was found;
existing performance/capacity captures concern different issues. Resolved fixes,
routine verification and transient disk pressure were rejected as capture candidates.
The session handoff and project timeline belong in Strata.

CLI behavior, serialized formats, schemas and environment variables are unchanged.
HTTP conflict/key-validation and invalid rate-configuration behavior changes are
intentional corrections documented above.

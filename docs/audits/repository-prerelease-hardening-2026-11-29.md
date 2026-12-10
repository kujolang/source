# Source pre-release hardening — 2026-11-29

## Repository and boundary

Repository: `kujolang/source`. Branch: `codex/agent-native-integration`.
Starting SHA: `376649965a96b362859b5c5f66c30caa300dc936`.
Verified ending implementation SHA: `bca7c52bd14f9172e3fe46954cf6c1a00f68b50b`.
Implementation commits: `6085855` (secret leases), `99d9079` (workflow/storage and
resource boundaries), `bca7c52` (Git authentication isolation).

The user requested a deep kujo-hardening pass to find and fix issues before release.
This pass covers Source's Node service, clients, workflow execution boundary and
JSON/SQLite/PostgreSQL storage contracts. Dependencies are pg and js-yaml;
Git owns repository content and isolated workers own execution. It does not tag,
publish, deploy, change sibling repositories or resume the paused capacity campaign.
Prior PERF-01–11 fixes remain in place; the findings below concern additional paths.

## Baseline and evidence

The unchanged checkout's full suite ran 438 tests: 397 passed, 40 skipped and one
was cancelled by its existing 120-second timeout (the real 101-proposal Git test).
No assertion failed. That run used Apple Git 2.50.1 via `/usr/bin` and took 541.882 s.
The installed Git 2.42.0 passed an HTTP transport smoke check and then passed the
same unchanged 101-proposal test in 38.107 s. Final checks use that installed Git.
This is an environment comparison, not an application speedup; no timeout or
assertion was weakened. Node is 26.12.1; local live database checks use PostgreSQL 14.
CI separately targets Node 22 and PostgreSQL 16.

Before implementation, the first twelve new behavioral regressions produced
11 failures and one pass. Controlled probes also reproduced ten successful secret
issuances against a cap of one, one queued job after aggregate fanout rejection,
and a shared YAML alias tree expanding to a 1,507,427-character job payload.
The alias definition text alone occupied 357 characters; that is not the size of
the full workflow. No destructive or uncontrolled expansion probe was used.
Full private logs live in ignored `audit-results/prerelease-2026-11-29/`;
the committed verification receipt records commands, totals and log hashes.

The first completed implementation run passed 413 tests with 41 documented skips;
live PostgreSQL passed 31 with no skips. Continued review then reproduced two
additional gaps: malformed event-ID coercion and nonfinite direct queue-depth
admission. Their targeted tests both failed before the final corrections and
passed afterward. The final suite reruns the complete implementation after those
corrections; the earlier passing run is not presented as final verification.

## Finding ledger

All findings are high confidence: implementation evidence plus behavioral tests.
P0 denotes correctness/security/resource-boundary defects under the skill's scale,
not a claim of unauthenticated exploitability or a CVSS assessment.

| ID | Priority | Finding and evidence | Action | Status |
|---|---|---|---|---|
| PRE-01 | P0 | `listOrgsAsync`/`listProjectsAsync` bulk paths used `ID.json`, but records are stored at `ID/org.json` and `ID/project.json`; PostgreSQL listings returned no records | Use canonical persisted paths through the shared batch reader; verify real PostgreSQL lists | Fixed |
| PRE-02 | P1 | Other public listings still sent more than the store's 1,001-path limit in one call, beyond the previously fixed Work listing | Chunk organization, project, membership, workflow, change, evidence and fallback repository hydration; retain order and missing-row behavior | Fixed |
| PRE-03 | P0 | Dispatch enqueued one workflow before discovering that a later workflow exceeded fanout or queue capacity; audit failure also left jobs behind | Preflight aggregate fanout, then wrap all batches and dispatch audit in one PostgreSQL transaction | Fixed |
| PRE-04 | P0 | Dispatch silently considered only the first 1,000 workflows, including explicitly requested IDs outside that page | Page the full catalog while retaining only bounded matching definitions; fetch explicit workflow IDs directly | Fixed |
| PRE-05 | P0 | Raw YAML size did not constrain alias expansion/cycles before JSON serialization; programmatic shared payloads had the same serialize-first boundary | Validate expanded JSON byte, depth and visited-value budgets before serialization; reject cycles and non-JSON objects | Fixed |
| PRE-06 | P0 | Import silently truncated executable commands, action references, runner names and dependency arrays, changing workflow semantics | Reject overlength semantic fields; preserve ordinary values and presentation-name behavior | Fixed |
| PRE-07 | P0 | Secret lease cap checked only active grants before asynchronous resolution, permitting concurrent over-admission | Reserve pending capacity before identity/provider work and retain it through audit; count pending plus active leases | Fixed |
| PRE-08 | P0 | Provider grant followed by audit failure returned an error without revoking the grant; synchronous denial-audit errors could replace the original error | Attempt revocation after failed issuance; retain unrevoked grants for tracking/capacity; preserve original failure and release pending slots | Fixed |
| PRE-09 | P0 | Provider/audit latency could return expired credentials; the HTTP adapter discarded a shorter provider expiry | Check expiry before and after audit, revoke failures, propagate and honor actual provider expiry | Fixed |
| PRE-10 | P0 | Nonfinite artifact, secret, server and direct PostgreSQL queue settings could make comparisons ineffective | Reject nonfinite artifact/secret/store queue bounds; require positive safe integers for server byte, queue/fanout, connection and Git timeout options | Fixed |
| PRE-11 | P1 | Explicit Source credentials still allowed ambient Git helpers/prompts after rejection, including the previously observed keychain wait | Disable helpers and askpass/terminal prompts only for explicitly authenticated Source subprocesses; prove with a real local HTTP 401/helper fixture | Fixed |
| PRE-12 | P0 | Distinct object-valued event IDs both serialized into `[object Object]` deduplication keys, silently suppressing separate events | Require explicit event IDs to be strings of 1–120 characters; absent/null IDs still generate a random ID | Fixed |

## Implementation and regression coverage

`src/json-budget.js` checks JSON trees without first allocating their serialized
expansion. The byte count includes escaping, punctuation and repeated aliases;
ordinary shared references are allowed, active-path cycles are not. Limits are
64 nesting levels, 100,000 visited values and the existing context-specific byte
budgets (expanded YAML 1,000,000; job 16 KiB; dispatch event 64 KiB). It accepts
plain JSON objects/arrays and rejects non-JSON instances rather than invoking
custom serialization. `github-actions.js` validates semantic lengths instead of
silently slicing them. Existing trusted action resolution remains unchanged.

`source.js` uses `readJsonBatch` for remaining list hydration, with 1,000 records
per native batch or 32 concurrent fallback reads. It fixes organization/project
paths as part of that change. Matching workflow definitions are collected only
up to the dispatch job cap. PostgreSQL batches and their audit share one outer
transaction; nested queue transactions keep the same client. Definitions remain
immutable. Queue dependency checks, deduplication and project quota locks remain
in force. JSON/SQLite do not gain a durable queue or new transaction guarantees.

`action-runner.js` now owns a pending lease reservation for the whole asynchronous
issuance. Success transfers it to the active map. Failure attempts provider
revocation; if cleanup fails or is unavailable, metadata stays tracked until
revocation/expiry. Audit events contain metadata, not values. Provider calls
remain deployment-owned: this does not pretend arbitrary providers can be
forcibly cancelled. A shorter granted expiry governs the lease, including checks
after potentially slow audit work.

`remote.js` resets helpers and askpass only when an explicit credential exists,
without editing user configuration. The credential remains in a URL-scoped header
provided through the environment, never argv. API startup validates its listed
resource budgets before constructing the server.

`tests/secret-lease-hardening.test.js`, `workflow-hardening.test.js`,
`store-listing-hardening.test.js`, `resource-limits.test.js` and
`remote-auth-hardening.test.js` exercise concurrent capacity, synchronous and
asynchronous audit errors, failed revocation retention, fake-clock expiry, shared
and cyclic YAML, semantic length rejection, fanout preflight, catalog paging,
canonical paths, six 2,505-record listing paths, numeric bounds and real helper
isolation. `tests/prerelease-postgres-live.test.js` proves actual transaction
rollback on a later queue failure and audit failure, retry deduplication, correct
organization/project records, a 2,505-workflow catalog and late-ID dispatch.
`test:postgres` includes this new live regression in CI. Existing tests retain
behavioral assertions; the repository lookup mock now returns the store's actual
`{ path, json }` contract and the HTTP secret test checks the returned expiry.

## Compatibility and efficiency

No schema migration, file format change, endpoint removal, new dependency or new
environment variable. CLI names and successful output contracts stay intact.
`SecretLeaseBroker.metrics()` adds `pendingLeases`; the HTTP provider result adds
`expiresAt`. Existing plain JSON payloads and ordinary YAML aliases remain valid.
Programmatic callers with custom class instances, cyclic/over-complex payloads,
invalid numeric limits or overlong workflow semantics now get explicit errors.
Server resource limits require numeric positive safe integers; configuration
loaders should convert numeric strings before calling the API. The CLI already
does this. Artifact, secret and direct PostgreSQL queue-depth bounds retain their
existing finite clamping; explicit null queue depth still means no quota. Event
IDs must be strings when supplied; numeric/object/array/boolean/empty IDs now fail
explicitly instead of coercing or silently generating a different key.

Dispatches no longer return a partial success hidden behind an error. Whole-event
transactions may hold a project quota lock longer than a single-workflow batch;
aggregate fanout remains bounded. This correction favors all-or-nothing durable
behavior. Large catalog scans do more work than the former incomplete scan;
matching definitions stay bounded and pages cap hydration. Three native batches
now serve 2,505 records (`1000,1000,505`) instead of a rejected 2,505-path request.
Pending lease admission now grants one request under a one-lease cap rather than
ten. These are correctness/resource work-count results, not throughput claims.
No new latency, RSS, token, build-size or end-to-end agent capacity claim is made.

## Coverage, security and remaining boundaries

| Phase | Evidence and disposition |
|---|---|
| 0 — repository | Inspected package/CLI/API, workflow/broker/worker, clients, storage, scripts, docs and CI; exact baseline above |
| 1 — baseline | Unchanged full run, host-specific timeout, controlled reproductions and before/after regressions retained |
| 2 — complexity | Reused shared batch reader; a single bounded-JSON helper serves both deserialization boundaries; no cosmetic rewrite |
| 3 — runtime | Checked queue batching, ancestry/receipt work from prior fixes, dispatch catalog scans and retry paths; corrected incomplete batching/dispatch |
| 4 — resources | Fixed alias expansion, invalid caps and pending lease accounting; inspected subprocess/stream and backup cleanup lifetimes |
| 5 — agent context | API work context returns scoped intent/requirements/policy; artifacts remain separately fetched; no model prompt replay or runtime MCP registration in this service; do not mistake raw byte bounds for measured token budgets |
| 6 — output | Client errors preserve bounded safe diagnostics; detailed verification logs stay in artifacts with concise receipts |
| 7 — errors | New rollback, cleanup, synchronous audit failure and explicit credential rejection tests |
| 8 — security | Reviewed bearer/Basic scopes, signed workflow intake, Git URL handling, archive verification/restore, action isolation and secret boundaries; new untrusted YAML and credential tests |
| 9 — concurrency | Pending leases, queue transactions, retry idempotency and catalog completeness covered; reviewed writer generation/fencing and worker lease handling |
| 10 — contracts | Checked CLI numeric parsing, API defaults, store paths, workflow fields, helper behavior and additive lease metadata |
| 11 — dependencies | Lockfile/runtime dependencies and pinned CI inputs inspected; root and Cloudflare dependency audits run; no replacement justified |
| 12 — tests | Behavioral before/after failures plus deterministic and real PostgreSQL regressions; assertions preserved |
| 13 — CI | Added live regression to existing PostgreSQL gate; deterministic new tests discovered automatically; no wall-clock ratchet added |
| 14 — docs | Updated workflow, operations and Git authentication guides to match changed boundaries |
| 15 — agent DX | Focused test files, explicit validation errors, stable event-ID retry contract and linked evidence support continuation |
| 16 — dead weight | No removal with sufficient cross-consumer proof; retained compatibility paths and historical evidence |
| 17–18 — fix/verify | Twelve justified findings implemented; final receipts below distinguish local passes and unavailable environments |

No new unresolved finding from this pass is being deferred. Historical synchronous
PostgreSQL transaction semantics and non-cooperative handler cancellation remain
separate previously recorded work; this pass does not claim to fix them. Broader
GitHub Actions compatibility remains a documented deployment boundary. No sibling
repository update is required. The Docker daemon was unavailable locally, so
container smoke/failover, isolated environment, semantic-integration and actual
browser-staging checks remain release-environment gates, as do the CI
Node 22/PostgreSQL 16 matrix. The paused agent capacity campaign stays paused.
No new SignalBox capture is warranted for these resolved issues or already-recorded
boundaries; the completion/handoff belongs in Strata.

## Final verification receipt

- Full suite: **455 tests, 414 passed, 41 skipped, zero failures/cancellations**.
- PostgreSQL gate: **31 passed**, zero skips/failures/cancellations.
- Mandatory recovery/fencing integration gate: **25 passed**, zero skips/failures/cancellations.
- Live backup/restore suite: **6 passed**, zero skips/failures/cancellations.
- Cloudflare tests: **6 passed**. Root and Cloudflare dependency audits report zero vulnerabilities.
- Syntax lint: **138 JavaScript files**; format/diff checks pass.
- Contest and hybrid demos pass; hybrid Artifacts binding/remote URL remain emulated.
- Owned disposable database dropped; PostgreSQL catalog confirms zero matching databases.

The 41 default-suite skips are explicit: separate PostgreSQL, integration and
backup runs execute their live cases; four container/browser-dependent cases
remain unexecuted locally. No claim is made for the unavailable Docker gate or
CI platform matrix. No new implementation issue is knowingly left unresolved.

[Machine-readable receipt](evidence/prerelease-hardening-2026-11-29/verification.json)
contains exact commands, totals, implementation SHAs, limitations and log hashes.
The report/evidence commit necessarily follows the verified implementation SHA.

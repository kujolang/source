# Source performance review — 2026-11-29

## Scope and baseline

Review mode under kujo-hardening; no implementation fixes. Repository: kujolang/source, branch `codex/agent-native-integration`. Starting and verified implementation SHA: `df7d66ab5150aa4a9f31e5d584d7ef9706885188`. The final report commit adds evidence only. Source is a Git-backed agent collaboration service with JSON, SQLite and PostgreSQL persistence; Node, Git, pg and js-yaml are relevant dependencies. November 12 artifact deduplication and November 21 hardening are already present and are not rediscovered fixes.

Eleven findings below are supported by implementation inspection and executable probes. Confidence is **high in the observed behavior**; deployment impact and proposed speedups are unmeasured. The expensive 250/1,000-agent campaign remains paused. These small synthetic probes do not establish concurrent-agent capacity or LLM productivity.

Environment: local macOS, Node v26.12.1, Apple Git 2.50.1 selected with `/usr/bin` first in PATH, PostgreSQL 14 over a local Unix socket. Initial `npm test` failed because the checkout lacked installed `js-yaml`; `npm ci --ignore-scripts` restored locked dependencies without changing manifests (install reported zero vulnerabilities). Installed baseline: **389 pass, 39 skip, zero fail**, 428 tests, 342.733 seconds. Skips are not passing integration coverage. Lint checked 129 JavaScript files successfully. Live PostgreSQL suite: **27 pass, zero skip/fail** (64.033 seconds). Its existing lifecycle fixture is not a 1,000-concurrent-agent end-to-end capacity test. All five probes and their syntax checks passed; the owned disposable database was dropped.

## Finding ledger

All findings remain open. Priorities follow the skill: P0 broken contract, P1 meaningful performance/resource waste, P2 narrower efficiency work. No vulnerability or exploit claim is made.

| ID | Priority | Area | Finding | Evidence | Proposed action | Status |
|---|---|---|---|---|---|---|
| PERF-01 | P1 | Verification CPU | Rehashes and scans receipts for each selected check | cpu.json; verification.js | Validate/index once per evaluation | Open |
| PERF-02 | P1 | Impact graph | Dependency order amplifies repeated fixed-point scans | cpu.json; impact-planner.js | Prefix-aware worklist traversal | Open |
| PERF-03 | P1 | Git planner | Chain histories produce quadratic ancestry subprocesses | planner.json; integration-planner.js | Batch graph reads; reuse invariant metadata | Open |
| PERF-04 | P1 | Store pagination | Small pages scan/sort much larger record sets | storage.json; postgres-store.js, sqlite-store.js | Indexable selection and pushed-down cursor | Open |
| PERF-05 | P1 | Worker claims | Claiming one job ranks/scans the full ready backlog | storage.json; postgres-store.js | Bound candidate selection and dependency maintenance | Open |
| PERF-06 | P1 | Broker reads | Per-receipt reads plus repeated operation loads | broker.json; integration-broker.js | Batched reads and operation-local reuse | Open |
| PERF-07 | P1 | Lock contention | Project mutation lock covers Git assembly | broker.json; source.js | Compute outside lock, then revalidate and commit | Open |
| PERF-08 | P0 | Work listing | Unpaginated list exceeds bulk-read contract | storage.json; source.js | Chunk reads without truncating results | Open |
| PERF-09 | P2 | Artifact transport | Hex writes and base64 JSON reads copy/expand bytes | storage.json; postgres-store.js | Native Buffer parameters/results on async path | Open |
| PERF-10 | P1 | Candidate export | Buffers whole Git batch before writing files | resources.json; candidate-executor.js | Stream bounded frames with backpressure | Open |
| PERF-11 | P2 | Local authorization | Expired cache refresh synchronously reads every grant | resources.json; capability.js | Indexed lookup or safe bounded refresh | Open |

Evidence files and executable probes are in [evidence/performance-2026-11-29](evidence/performance-2026-11-29). The observations below are current costs, **not before/after improvements**.

## Findings and safe fix boundaries

### PERF-01 — receipt evaluation repeatedly hashes the same input

`evaluateVerification` iterates all receipts for each check, serializing/hashing before filtering by identity. `verificationIdentity` also repeatedly validates and hashes policy. With 1,000 valid receipts and 1/10/50/100 checks, separately counted receipt visits were 1,000/10,000/50,000/100,000. Five warm timing samples produced medians 36.61/282.38/1,524.11/3,497.03 ms. This is synchronous work on the serving event loop. Probe assertions preserve exact output; accessor counting runs separately from timing.

Validate policy once, validate/hash each receipt once per evaluation, and group by exact identity. Preserve malformed-receipt handling, provenance, expiration, latest-failed/tie semantics and reuse rules. Avoid a persistent cache that could retain stale trust decisions. Regression gates should compare outputs and bounded work counts, not host-specific milliseconds.

### PERF-02 — impact traversal depends heavily on edge ordering

The fixed-point traversal repeatedly walks dependencies and spreads the affected set for prefix relationship checks. The same 200-edge chain in forward versus reverse order produced equal affected sets/checks but 20,300 versus 1,353,600 target accesses, and median 3.10 versus 177.30 ms across five samples. Smaller 50/100-edge cases confirm the trend. The configured 1,000-edge bound does not imply acceptable runtime; no timing is claimed at that bound.

Use a queue/worklist and prefix-aware adjacency selection. Preserve symmetric ancestor/descendant path matching, conservative fallback, sensitive paths and prerequisite closure. Compare reversed, shuffled, cyclic and overlapping-prefix graphs before adopting the algorithm.

### PERF-03 — Git ancestry probing grows quadratically for chains

The independent-head shortcut helps disjoint proposals but leaves chain members for pairwise `merge-base --is-ancestor` calls. Real assembly of 12 independent proposals used 12 ancestry subprocesses; a 12-proposal chain used 133; a 24-proposal chain used 553. All proposals were retained and ancestry assertions passed. Counts exclude fixture creation and proof commands. Each assembly also queried the same base timestamp once per proposal (24 identical `show` calls in the last case).

Read the required ancestry graph in batches and reuse immutable base metadata inside one assembly. Preserve implicit dependencies, duplicate heads, rejection/conflict semantics and deterministic candidate IDs. These are process-count measurements, not elapsed-time improvement claims.

### PERF-04 — page limits do not bound database work

On 20,000 records with 5,000 matching the requested prefix, a PostgreSQL page of 10 used a sequential scan, aggregation of 5,000 names and a sort before LIMIT. `_listJsonQuery` uses `starts_with` and computed direct-child projection, which this PG14 plan did not serve from existing path indexes. SQLite uses `substr` prefix matching and retrieves all matches before JavaScript projection/dedup/sort/cursor/limit; its plan scans the covering record index.

Use indexable literal prefix ranges or a typed entity index, with database-side pagination where correct. Preserve Unicode, case, literal percent/underscore, direct-child deduplication and backend ordering contracts. Do not regress earlier fixes by substituting naive LIKE matching. PostgreSQL EXPLAIN execution time 47.921 ms is one diagnostic sample, not a latency benchmark.

### PERF-05 — queue claims process the full backlog

With 20,000 queued jobs across 10 projects and no dependencies, the actual claim query for one job ranked 20,000 rows, scanned ranked rows and jobs again, and evaluated empty dependency functions 20,000 times. The blocked-job update also inspected the full queued set. EXPLAIN ANALYZE ran inside a rolled-back transaction; only one job was selected. Diagnostic execution time was 289.968 ms, not a repeatability claim.

Separate bounded failed-dependency maintenance from bounded ready selection. Retain fairness, priority, SKIP LOCKED, dependency rechecks, cancellation and competing-worker behavior. Measure varied backlog sizes and contending claimers before changing SQL; removing fairness merely to make a benchmark fast is not acceptable.

### PERF-06 — broker metadata reads are not batched and loads repeat

A real JSON-store lifecycle with one proposal and 16 receipts required 22 JSON reads for evaluate, 29 for status and 30 for accept. Each operation performed 16 separate receipt reads; accept read the proposal twice. Status/accept each spawned four Git commands versus evaluate's two. `load` reads proposals serially; receipt Promise.all still issues individual reads. On PostgreSQL, transaction admission serializes queries on its one connection, so Promise.all does not supply parallel SQL execution there.

Use the existing bulk-read primitive in bounded chunks and pass operation-local validated state where snapshot semantics allow. Preserve validation at acceptance/dispatch boundaries and do not reuse state across mutations. Counts are observed JSON reads; PostgreSQL network latency savings are inferred and unmeasured.

### PERF-07 — assembly holds the project mutation lock

`_projectMutationAsync` holds its project-scoped canonical lock (and PostgreSQL transaction/project lock on that backend) while `planIntegrationAsync` runs Git assembly. Acceptance/dispatch also perform substantial evidence work in their critical sections. A deterministic barrier inside the actual planner proved that another mutation to the same project waited while another project's mutation completed. No arbitrary delay or timing assertion was needed.

Take a snapshot, perform expensive computation outside the lock, then revalidate versions/fencing and commit in a short critical section. This is a correctness-sensitive redesign, not permission to remove locking. The barrier proves serialization, not production lock-wait latency.

### PERF-08 — default work listing fails above the bulk-read bound

`listWorkAsync` permits an omitted limit and passes all discovered paths to PostgreSQL `readJsonManyAsync`, whose maximum is 1,001. The probe created 5,000 matching work records and reproduced `bulk record read must contain 0-1001 paths`. The API route allows an absent limit, so this is a reachable service contract issue; the probe exercised the service directly, not an HTTP request.

Chunk internal reads while preserving the supported full-list response, or introduce explicit compatible pagination/versioning. Never silently truncate. Cover 1,001/1,002 records, paginated and unpaginated calls, and ordering. Fallback Promise.all also needs bounded admission for large listings.

### PERF-09 — PostgreSQL artifacts expand through text encodings

Async writes construct hex SQL literals and reads encode bytea into base64 inside JSON text before decoding to a Buffer. A byte-exact 1 MiB round trip yielded 1,416,500 encoded bytes including base64 line breaks. Hex payload is twice raw length by construction. The probe's `sql_literal_bytes` field is PostgreSQL's own quote_literal diagnostic, **not the exact application's SQL statement size**.

Use parameterized Buffer inputs and native bytea results on the async pg path. Keep any synchronous psql compatibility adapter separate. Preserve byte fidelity, content hashes, artifact bounds and errors. No throughput or memory improvement has been measured for a replacement.

### PERF-10 — candidate export retains whole-batch buffers

`exportCandidate` checks size/file limits but execFile still collects the complete `git cat-file --batch` output before writing files. One valid 64 MiB file caused an observed external-memory increase of 134,758,138 bytes (about 128.5 MiB). The probe sampled every 5 ms plus after return, with GC before export; it can miss peaks and does not measure RSS. Existing aggregate export limits and worker concurrency can compound resource pressure, but concurrent peak memory was not measured.

Stream framed objects with bounded buffering, incremental verification and write backpressure. Preserve byte/path validation, symlink rules, cancellation, cleanup and exact digest proof. Test large blobs and many small files plus malformed/truncated Git output.

### PERF-11 — local capability refresh blocks on every grant

For JSON/SQLite stores lacking the PostgreSQL credential index, lookupAsync falls back to a cache refresh that synchronously scans/reads all grants when its five-second cache expires. With 1,000 fixture grants: cold lookup read 1,000 records, warm lookup zero, forced-expired lookup 1,000. These are operation counts, not timings. This finding does not apply to the existing PostgreSQL indexed path.

Provide an indexed store lookup or bounded asynchronous refresh with a clear revocation model. Do not extend TTL or cache authorization indefinitely as a shortcut. Check grant deletion/revocation, expiry and simultaneous refresh behavior.

## Coverage and exclusions

| Skill phase | Evidence / disposition |
|---|---|
| 0 Repository | Read serving, persistence, planner, broker, candidate execution, worker, API/CLI and prior audit contracts; anchored to exact SHA. |
| 1 Baseline | Dependency failure retained separately; installed suite, lint and focused probes recorded. |
| 2 Complexity | Repeated broker loading, receipt serialization and artifact conversions admitted; cosmetic churn rejected. |
| 3 Runtime | CPU samples, subprocess counts and actual query plans cover principal hot paths. |
| 4 Resources | Export buffers, grant cache, metadata fanout; existing HTTP admission/cleanup fixes retained. |
| 5 Agent context | API projection reduces response fields after loading, not store cost; listing scalability is PERF-04/08. No in-repo model conversation replay or MCP schema workload justifies token estimates. |
| 6 Output | Detailed logs stay in ignored audit-results; committed JSON evidence and concise report pointers retain observability. |
| 7 Errors | Bulk-limit failure reproduced; prior Git failure and artifact publication fixes retained. |
| 8 Security | Reviewed performance changes against hash/provenance, path/export, capability and admission boundaries. No new security certification; broad adversarial audit excluded. |
| 9 Concurrency | Deterministic project-lock barrier; queue SQL plans and worker controls reviewed. No new fleet-capacity claim. |
| 10 Contracts | Pagination, ordering, deterministic candidate, receipt and revocation requirements explicitly constrain fixes. |
| 11 Dependencies | Locked install restored; two runtime dependencies justified. No speculative dependency replacement; not a full supply-chain audit. |
| 12 Tests | Existing full suite plus five assertion-bearing probes; behavioral regression suggestions per finding. |
| 13 CI | Existing live gate from prior fixes retained; proposed work-count/equivalence gates preferable to flaky timing thresholds. |
| 14 Docs | Dated report and current handoff pointer; historical benchmark/audit results preserved. |
| 15 Agent DX | Reproducible probes, raw evidence and ranked next actions; no speculative framework additions. |
| 16 Dead weight | Release video/evidence assets and compatibility adapters retained; no proof supporting deletion. |
| 17–18 Implementation | Not applicable to this review. No application/test behavior modified. |

Backup streaming/checks, HTTP limits, worker notifications/shutdown, Git credential transport and prior writer fencing were considered; no additional performance claim was admitted without evidence. Existing synchronous PostgreSQL transaction limitations and non-cooperative handler cancellation are historical open findings, not new discoveries. Backup parallelism, production query latency and cross-host effects need more evidence. Cosmetic rewrites and deleting release evidence are not worth changing.

## Changes, compatibility and next handoff

Added five reproducible diagnostic scripts and their captured JSON, this report, a verification receipt and a handoff pointer. No public API, CLI, schema, format, configuration, environment contract or dependency changed. No cross-repository implementation is required for these fixes. No website/release/video update is warranted for an unimplemented review.

Recommended implementation order: PERF-08 contract repair; PERF-01 and PERF-02 algorithmic work; PERF-06 metadata batching; PERF-03 ancestry batching; PERF-04/05 database redesign; PERF-10 streaming; PERF-07 critical-section redesign; PERF-09/11 narrower backend work. Each needs paired measurements with the same fixtures and semantic equivalence, then relevant full/live checks. Preserve paused wider capacity work. All P0/P1/P2 ledger items are remaining implementation work; no P3 task is proposed.

## Reproduction and verification

Run from repository root with Node matching package engines and usable Git. Each probe accepts its output JSON path as the first argument (storage also requires a disposable PostgreSQL DSN). Use separate output paths to preserve this run's receipts.

```sh
npm ci --ignore-scripts
PATH="/usr/bin:$PATH" npm test
npm run lint
PATH="/usr/bin:$PATH" node docs/audits/evidence/performance-2026-11-29/cpu.mjs /tmp/source-cpu.json
PATH="/usr/bin:$PATH" node docs/audits/evidence/performance-2026-11-29/planner.mjs /tmp/source-planner.json
PATH="/usr/bin:$PATH" node docs/audits/evidence/performance-2026-11-29/broker.mjs /tmp/source-broker.json
PATH="/usr/bin:$PATH" node --expose-gc docs/audits/evidence/performance-2026-11-29/resources.mjs /tmp/source-resources.json
SOURCE_TEST_DATABASE_URL='postgresql:///source_perf_review_20261129?host=/tmp' PATH="/usr/bin:$PATH" node docs/audits/evidence/performance-2026-11-29/storage.mjs /tmp/source-storage.json
SOURCE_TEST_DATABASE_URL='postgresql:///source_perf_review_20261129?host=/tmp' PATH="/usr/bin:$PATH" npm run test:postgres
```

The named database must be disposable and precreated by the operator; the storage probe creates/drops its own schema. CPU/storage/resource timing ran before the full test suite; planner/broker count/barrier probes may overlap the suite and make no timing claims. Five samples apply only to cpu.mjs. Container, Cloudflare deployment and production load tests were not rerun for this documentation-only review. See `evidence/performance-2026-11-29/verification.json` for command outcomes/log hashes and `followups.json` for deduplicated local SignalBox references.

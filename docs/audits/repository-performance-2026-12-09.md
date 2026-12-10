# Source performance hardening — 2026-12-09

Source (`kujolang/source`) serves Git-backed collaboration, agent verification
and integration over HTTP, with JSON, SQLite and PostgreSQL stores. The pass
started at `0d579a954b1e5a4e75794fa25cb834c194e4da43` on
`codex/agent-native-integration`. The verified code and tooling end at
`6fcef312697e49cbe6cc9f7dd07f0b2434d16358` on
`codex/source-performance-2026-12-09`. The original checkout had pre-existing
local edits, including a partial optimization in the candidate
planner. The implementation and baselines here use committed code in separate
worktrees. Combining the planner edits will require reconciling the overlapping
path bookkeeping.

## Findings and fixes

| ID | Priority | Finding and evidence | Fix and regression coverage |
|---|---|---|---|
| P5-01 | P1 | SQLite repository resolution used the bulk-read fallback. A Git lookup in a 3,000-repository project transferred and decoded 3,000 records. | `src/sqlite-store.js` selects one row from the project inventory in one owned query. Tests compare name and ID collisions, first-match order, cross-tenant isolation, missing rows and restored Git paths with legacy resolution. |
| P5-02 | P1 | The project overview used up to 32 concurrent single-record reads even when native storage could hydrate a batch. | `src/source.js` and `src/web.js` now use 1,000-record batches on SQLite/PostgreSQL. The JSON fallback still bounds concurrency and drains admitted reads on error. Tests render 2,005 cards across batches in the original order. |
| P5-03 | P2 | SQLite reprepared the same upsert for every record in a multi-record write. | `src/sqlite-store.js` reuses one statement per bounded, ordered transaction batch. Tests cover repeated paths, inner writes under an owning transaction, and rollback after partial work. |
| P5-04 | P1 | Tree, file and commit views loaded repository metadata asynchronously and then fetched it again synchronously. The PostgreSQL legacy read invokes `psql`. | The Git views reuse one async metadata read and the existing Artifacts protection check. HTTP coverage rejects any synchronous repository metadata read and verifies tree, file and commit output. |
| P5-05 | P1 | Candidate assembly rechecked shared commits in separate Git subprocesses and repeatedly built or scanned changed-path lists for every proposal pair. | `src/integration-planner.js` reuses successful commit checks within one request and precomputes each proposal's path, exclusive-domain and dependency-group membership. Tests count real Git invocations and preserve merge conflicts, rename risk, group duplicates/order, deterministic IDs and original object checks. |
| P5-06 | P2 | The streamed Git CGI parser concatenated the accumulated header on each fragment. | `src/git-http.js` finds separators using a three-byte suffix and joins the header fragments once. Tests cover LF and CRLF boundaries with binary payloads. Real smart-HTTP tests exercise clone, fetch, push, admission and cancellation. |

### Cloudflare development tooling

The existing CI audit failed on [GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr),
a high-severity memory-exhaustion advisory. The Worker lockfile at the
starting commit (SHA-256 `641a970953e6b9b3f7b006a8417c714cf8150797b925f37fc45e4ef294038f6d`)
resolved Wrangler 4.160.0 → Miniflare 5.20261110.0-beta → ws 8.21.0, all
development-only. Commit `6fcef31` pins Wrangler 4.172.1, which uses stable
Miniflare 5.20261207.1 and patched ws 8.23.1. The regenerated lockfile has
SHA-256 `b68da2b4fd3f5f17ebbf47f267c730a99abe8f9b22fa8c64dc2737ea3c087e16`.
A fresh install, dependency audit, Worker unit suite and dry-run bundle passed.
The bundle still exposes the Artifacts binding and uses the existing
compatibility date. No Worker was deployed.

## Baseline and measurements

The [paired probe](evidence/performance-2026-12-09/probe.mjs) runs the same
fixtures against either checkout. It uses SQLite on a case-sensitive APFS RAM
volume, Node 26.12.1, and Git 2.42.0 on x86-64 macOS. It records seven timed
samples after a warm-up. The host was shared with verification jobs, so
operation counts are the primary comparisons. The assembly workload uses fixed
Git responses to isolate planner work. The planner regression test separately
counts real Git subprocesses. The CGI byte count measures bytes copied by
`Buffer.concat` on the fixture, independent of peak memory.

| Workload | Before → after work | Median before → after |
|---|---|---:|
| SQLite lookup, 3,000 repositories | 3,000 → 1 repository records hydrated | 24.34 → 18.15 ms |
| Project overview, 3,000 cards | 3,004 → 7 SQLite statement preparations | 440.97 → 255.96 ms |
| Project visibility update, 3,000 repositories | 3,006 → 9 SQLite statement preparations | 399.91 → 109.59 ms |
| Repository tree page | 1 → 0 synchronous metadata reads | 47.99 → 41.59 ms |
| Candidate assembly, 24 proposals × 400 paths | 49 → 25 Git commit checks, 24 accepted and 276 risk records in both runs | 7,878.40 → 231.99 ms |
| CGI response, 120 header fields in separate fragments | 239,094 → 4,595 bytes copied by concatenation | 2.24 → 2.51 ms |

The lookup selected the same repository. The visibility result, both HTML
pages, candidate report, and decoded CGI headers and body had identical digests.
The framing fixture measured less copying without a wall-clock improvement.
The [baseline samples](evidence/performance-2026-12-09/before.json) and
[final samples](evidence/performance-2026-12-09/after.json) retain the full range.

Repository matching still evaluates project members. Larger project pages still
materialize the records required for every card. Assembly retains one request-
local path set per accepted proposal. No peak-memory, fleet-capacity, build-size
or token-count measurement was taken.

## Checklist coverage

| Phase | Evidence and scope |
|---|---|
| 0 Repository | Inspected package scripts, CI, storage, service routing, Git transport, integrations, workers and earlier audits. |
| 1 Baseline | Ran the unchanged full suite and the paired workload probe. |
| 2 Complexity | Removed duplicate Git-view metadata reads and repeated proposal footprint construction. |
| 3 Runtime | Counted queries, statement preparations, subprocess calls and framing copies. |
| 4 Resources | Kept database batches and fallback concurrency bounded. Scoped proposal memoization to one assembly. Reused the existing HTTP output cap and streaming backpressure. |
| 5 Agent context | Reviewed discovery, broker, verification and retry paths for eager data and replay. Improved storage and assembly work while retaining the existing discovery and evidence payloads. |
| 6 Output | Compared HTML, planner report, and protocol payload digests. Kept canonical evidence, risk details and Git byte output. |
| 7 Failure semantics | Verified rollback, missing repositories, Git pipe failure, timeout, cancellation and merge conflict paths. |
| 8 Security | Checked tenant paths, SQLite parameters, Artifacts protection, object identity, Git admission and response limits on modified paths. A separate comprehensive security assessment was outside this pass. |
| 9 Concurrency | Kept SQLite operations under their owned connection and JSON fallback fan-out drain. Planner data is request-local. |
| 10 Contracts | Existing HTTP and CLI shape, configuration, environment, storage format and schemas are preserved. Bulk SQLite methods are additive internal interfaces. |
| 11 Dependencies | The standalone Worker dev toolchain was updated and audited. The root production dependency set is unchanged. |
| 12 Tests | Added direct regression coverage for repository resolution, native batching, write rollback and CGI fragmentation. Extended planner and HTTP Git-view tests. |
| 13 CI | Existing test discovery runs these checks. The operation-count assertions avoid elapsed-time thresholds. |
| 14 Documentation | Documented SQLite read/write bounds, ordering and remaining lookup work. |
| 15 Agent ergonomics | Kept existing result shapes, retained full execution evidence and added one reproducible performance probe. |
| 16 Dead weight | Kept compatibility paths and fallback behavior. The dependency refresh is confined to the Worker dev toolchain. |

## Remaining scope

- P0 and P1: No open performance regression was confirmed by the verified
  workloads. Canonical Git assembly, PostgreSQL replication, and SQLite
  transactions retain their established ownership and error paths.
- Needs more evidence: Production-size latency and PostgreSQL 16/container
  parity require a compatible runtime. The local PostgreSQL gate used version
  14.20. A repository index for SQLite would need evidence that its added
  storage and write cost is justified.
- Cross-repository changes: none. The pre-existing local planner changes in the
  original checkout overlap P5-05 and were excluded from this branch.

## Verification

The reproducible host setup used Node 26.12.1. The full baseline and final
suites used temporary directories on the same type of case-sensitive APFS
volume and disabled Git credential helpers for fixture clones. Initial runs on
the host disk hit ENOSPC. An HFS+ RAM volume then exposed an existing
composed/decomposed Unicode filename difference in the JSON store fixture.
The APFS checks passed on both revisions.

| Command | Result |
|---|---|
| `npm test` on starting SHA | 442 passed, 49 opt-in skips, 0 failures (344.72 s) |
| `npm test` on final runtime code | 446 passed, 49 opt-in skips, 0 failures (339.03 s) |
| `node --test tests/performance-hydration.test.js tests/web-ui.test.js tests/integration-planner.test.js` | 23 passed |
| `node --test tests/git-http.test.js` | 20 passed |
| `npm run test:scale` | 43 passed |
| `npm run test:postgres` with a disposable local PostgreSQL 14.20 DSN, default 1,000-agent fixture | 37 passed, 0 skips |
| `npm run test:integration` with the disposable PostgreSQL DSN | 25 passed, 0 skips |
| `npm run lint`, `npm run format:check`, `git diff --check`, `node bin/source.js help` | Passed |
| `npm run demo:contest`, `npm run demo:hybrid` | Passed with local/emulated Artifacts transport |
| `npm audit --omit=dev --audit-level=high` | Passed with zero findings |
| `npm audit --prefix cloudflare/artifacts-bootstrap --audit-level=high` on original lockfile | Failed on the ws advisory |
| `npm ci --ignore-scripts`, `npm ls ws`, `npm audit --audit-level=high`, `npm test` in a clean copy of the updated Worker package | Passed, one ws 8.23.1 resolution, zero audit findings, 6 tests passed |
| `wrangler deploy --dry-run --outdir <scratch>` in the clean Worker package | Passed, 3.69 KiB uncompressed bundle |
| `npm run test:container` and CI PostgreSQL 16 image | Unavailable locally because the Docker daemon was offline |

Run the paired probe from the implementation worktree with
`node docs/audits/evidence/performance-2026-12-09/probe.mjs <baseline-worktree>`
and then `node docs/audits/evidence/performance-2026-12-09/probe.mjs`.
Both runs passed and produced matching output digests.

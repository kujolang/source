# Changelog

All notable changes to Source are recorded here.

## [Unreleased]

## [0.3.0] — 2026-12-13

Source 0.3.0 hardens replication, workflow admission, Git transport and evidence
handling. It also reduces storage and verification work on common read and write paths.

- **Replication and recovery.** PostgreSQL metadata replay resumes at its durable cursor and reads through a committed watermark. Git peer mirroring verifies target refs before updates. Writer fencing tokens survive graceful release, and failover drills check replay against the committed feed.
- **Workflows.** Browser and JSON dispatch share admission and queue limits. GitHub Actions imports reject unsupported execution controls, ambiguous steps and oversized YAML before storing a definition. New native workflow job IDs use safe strings. Existing stored definitions retain their dispatch identities.
- **Security and integrity.** Git authorization uses the operation sent to Git, and explicit Source credentials stay out of Git arguments and credential helpers. Session authority and evidence attribution are enforced at intake. Webhooks authenticate raw bytes before decoding JSON. Artifacts credentials stay on their configured Worker origin.
- **Performance and reliability.** PostgreSQL verification reads and relationship writes use fewer round trips. SQLite listings use indexed seeks and bounded hydration. Workers refill promptly and wake on committed jobs. Repository previews and Git response framing bound memory use, and candidate assembly holds project locks for less time.
- **Verification.** CI adds a required live PostgreSQL integration gate for submission recovery, verification scheduling and equivalent final Git trees. Regression suites also exercise bounded workflow imports, scoped reads and two-container writer failover.

**Upgrade.** Back up and restore-test PostgreSQL and Git together, then drain
writers and workers. If you import GitHub Actions workflows, compare stored
definitions with the original YAML before reuse. New imports reject unsupported
controls such as branch filters, matrices and conditions. Check that PostgreSQL
metadata feeds remain append-only with their default ascending `CACHE 1`
sequence, and review mirror divergence before intentional reconciliation.
See the [workflow contract](docs/source/27-workflows-actions.md) and
[replication guide](docs/source/23-tls-deployment.md) for details.

This is an experimental self-hosted release. The tests cover controlled fixtures.
Production capacity, deployed failover and 1,000-agent end-to-end operation
remain unverified.

## [0.2.0] — 2026-11-10

Experimental agent-native integration and recovery release. Source remains a
JavaScript/Node.js application, installed with Git and npm.

- Assemble concurrent proposals with real Git merge semantics, dependency and conflict checks, preserved attribution, and deterministic candidate identity.
- Bind verification, authorized acceptance and idempotent protected promotion to the exact candidate; reject stale or substituted evidence.
- Add impact-aware verification policy, validity-bound reuse, durable PostgreSQL scheduling, coalescing and isolated worker execution.
- Demonstrate actual Source lifecycle, OCI component tests, Lens browser staging, worker crash recovery and coordinated backup/restore with fresh-process checks.
- Add authenticated PostgreSQL submission keys and read-only recovery after crashes or lost responses, without duplicate lifecycle creation or automatic uncertain POST replay.
- Harden HTTP admission, bounded client retries, original Git-object handling, archive verification, artifact integrity, transaction lifetimes and cleanup ownership.
- Record reproducible local concurrency and equivalent synthetic-checker comparisons, including failed runs and limits. Production/failover certification and 1000-agent end-to-end capacity remain unproven.

Upgrade: back up and restore-test PostgreSQL and Git together, drain writers/workers,
and review [hosting readiness](docs/architecture/hosting-readiness.md). Existing
unkeyed clients retain their behavior; keyed recovery requires PostgreSQL and a
current `submit_change` capability. Reassemble legacy candidates and redispatch
checks under the current assembly contract rather than promoting old receipts.
See [current status and deferred work](docs/HANDOFF.md).


- Submit through a secondary Source remote while GitHub stays `origin`, with explicit or configured remote selection and a freshly fetched Source proposal base.
- Add `source sync` for atomic, non-forced copying of local branches and tags, including remote setup, per-repository `--cwd`, and dry-run previews.
- Keep client-only submit/sync commands independent of local server storage.

## [0.1.1] — 2026-10-21

- Require patched Node.js versions and update dependency requirements.
- Improve onboarding and roadmap documentation.
- Isolate secret-response timeout tests from connection startup timing.
- Preserve the experimental self-hosted scope and existing production limitations.

## [0.1.0] — 2026-10-14

First public GitHub release under the MIT license.

- Connect tasks, agent sessions, Git proposals, executable evidence and authorized review decisions.
- Provide a browser UI, CLI, HTTP API and capability-scoped Git transport.
- Demonstrate concurrent contributions, stale proposal rejection and conflict recovery.
- Promote accepted changes to Cloudflare Artifacts through an authenticated Worker, with expected-tip checks and lost-acknowledgment recovery.
- Fix authorization, session traversal, Git argument, PostgreSQL data fidelity and concurrent relationship defects; bound resource lifetimes and evidence reads.
- Verify the deterministic suite, PostgreSQL fleet, container build and writer failover in CI.

This is an experimental 0.x release. Synchronous PostgreSQL maintenance lacks
multi-record atomic rollback; action cancellation and historical deployment data
need the review described in [the hardening report](docs/audits/repository-hardening.md).
Source uses Node.js and npm; it is not a Kennel-installable Kujo package.

### Included development history

- Added asynchronous JSON-store reads, writes, listings, artifacts, audit
  access, and counter allocation so compatibility deployments do not block the
  API event loop; async writes are serialized in-process to preserve atomic
  temp-file and counter behavior.
- Serialized Postgres schema bootstrap statements across serving nodes with a
  transaction-scoped advisory lock, preventing concurrent startup DDL races.
- Added an executable backup restore drill that restores Postgres into a
  temporary database, extracts isolated filesystem roots, verifies Git object
  integrity, and removes all drill resources on completion or failure.
- Added bounded, resumable Git-root mirror replication with per-repository
  retries, ref pruning, and post-replication `git fsck` verification.
- Added an executable Postgres replication readiness gate that checks primary
  streaming standbys, standby WAL receivers, and bounded replay/receive lag.
- Prevented accidental exposure of JSON/SQLite single-node stores; exposed
  `serve` bindings now require Postgres unless an explicit unsafe override is
  supplied.
- Added optional fail-closed `/readyz` enforcement with `--require-replication`,
  minimum standby, and replication-lag settings.
- Hardened Git peer replication to refuse target-only, divergent, or rewritten
  refs by default, preventing a mirror retry from silently destroying peer
  writes.
- Made the default Node test command deterministic by serializing test files;
  the dedicated scale suite still exercises the 1,000-connection burst while
  avoiding host TCP backlog contention from unrelated test servers.
- Added bounded artifact-download admission with retryable backpressure and
  Prometheus metrics.
- Added repeatable Postgres-backed container failover and shared Git-volume
  smoke gates.
- Added Kujo Eval, dependency-audit, and Kujo Doctor release checks.
- Added bounded per-project worker claim bursts so a noisy project cannot starve
  other eligible projects in a shared Postgres worker fleet.
- Added bounded jitter to worker polling and outage backoff to prevent large
  worker fleets from synchronizing claim and retry storms; the range is
  configurable with `--worker-jitter-ratio`.
- Added bounded HTTP request admission (2,048 active and 4,096 queued by
  default) with retryable 503 backpressure and Prometheus metrics.
- Removed a synchronous fallback from asynchronous Change submission when an
  optional session record is absent, preserving nonblocking Postgres behavior.
- Batched Change decision reads and capped decision relationship growth at
  1,000 entries, removing another large-Change query fan-out path.
- Hardened isolated action timeout/output cleanup to kill the runtime process
  group and explicitly remove the named runtime container, preventing orphaned
  containers from consuming worker capacity.
- Fixed maximum-size Postgres keyset pagination by allowing one bounded
  lookahead row, so 1,000-item pages continue to return a correct next cursor.
- Postgres job enqueue now rejects missing dependency references and cyclic
  batch graphs; claims also terminally fail legacy queued jobs whose
  dependencies are missing instead of retaining them forever.
- Added Postgres project-row locking to asynchronous Work claims and
  synchronous canonical promotion, so mixed callers share the same
  multi-node serialization boundary.
- Converted the human-facing HTML routes to async bulk-backed renderers,
  removing synchronous Postgres/psql calls from API request handling and
  bounding project/work/change page reads at 1,000 records.
- Added durable workflow job dependencies with cycle validation and
  dependency-aware claims for GitHub Actions `needs` semantics.
- Batched Postgres workflow record reads to avoid one database round trip per
  workflow during dispatch and listing.
- Extended bounded Postgres bulk reads to organization and Work listings,
  removing their per-record query fan-out.
- Applied the same bulk-read path to repository resolution, keeping Git-facing
  repository lookup bounded for projects with many repositories.
- Added tenant-scoped Postgres repository lookup indexes so name/ID resolution
  does not scan a project’s repository list.
- Bounded multi-repository canonical promotion to eight concurrent Git updates
  per project by default, with a safe operator limit of 64.
- Removed synchronous repository resolution from async contribution submission,
  batched async evidence reads, and bounded multi-repository secret scans.
- Added mutation-time bounds for project repository lists, Change repository
  fan-out, and Change evidence relationships.
- Added a bounded global canonical-promotion admission gate so long-running Git
  promotions cannot exhaust the Postgres connection pool across projects.
- Exposed canonical-promotion admission depth and rejection metrics for
  capacity planning and alerting.
- Added a Postgres `text_pattern_ops` index for bounded prefix directory
  listings over compatibility records.
- Aborted JSON and raw request bodies now reject immediately instead of leaving
  disconnected-agent promises pending.
- Added independent bounded admission to isolated action runners so shared
  worker processes cannot spawn unbounded containers.
- Added a tenant/status/time index aligned with fair Postgres worker claims.
- Backup and backup verification now hash archives through streaming reads,
  avoiding whole-archive memory amplification.

### Initial prototype

- Initial agent-first Git, Work, Change, Evidence, Decision, capability, queue,
  workflow, and deployment vertical slice.

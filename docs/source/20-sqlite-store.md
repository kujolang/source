# 20 — SQLite Store

Status: **Implemented.** The JSON-file store is now swappable for a SQLite
backend behind the existing `storage` boundary, providing ACID transactions
across records — the JSON store's documented gap.

## What changed

`src/sqlite-store.js` adds `SqliteStore`, a zero-dependency backend built on
`node:sqlite` (Node ≥ 22.5). It implements the exact same interface as the JSON
`Store` (`readJson`, `writeJson`, `listJson`, `getMeta`, `setMeta`,
`putArtifact`, `getArtifact`, `audit`, `readAudit`) plus `transaction(fn)` and owned `transactionAsync(fn)` callbacks. Async
record, metadata, artifact, audit, credential lookup and counter methods share
bounded connection admission.

The `Source` constructor now accepts an optional store:

```js
import { Source } from './source.js';
import { SqliteStore } from './sqlite-store.js';

const src = new Source(dataRoot, { store: new SqliteStore(dataRoot) });
```

The CLI selects the backend with `--store sqlite` (or `SOURCE_STORE=sqlite`):

```bash
node bin/source.js --store sqlite init --name source.kujolang.ai
```

The JSON store remains the default. Use a Node release supported by `package.json`.

SQLite enables WAL mode with `synchronous=FULL` and a five-second busy timeout;
startup retries transient schema-lock races when multiple local processes open
the same database concurrently.
The counter and rate-limit tables use atomic upserts so multiple Source
processes can share the database without duplicating IDs or resetting limits.
Run `npm run test:scale` to exercise concurrent-process coordination.

## Why this matters

The JSON store writes each record independently. A `submitChange` writes the
Change, then the Work, then the Session as three separate files; a crash
between them leaves a partial state. SQLite makes the synchronous operations
listed below atomic. Async service operations that group writes and audits in
`transactionAsync` now receive the same database rollback guarantee. Git and
remote Worker effects remain outside database atomicity.

The multi-record operations in `source.js` are now wrapped in
`store.transaction(...)`:

| Operation | Records written atomically |
|---|---|
| `createProject` | project + policy |
| `createRepository` | project + repository |
| `startSession` | session + work |
| `submitChange` | change + work + session |
| `addEvidence` | evidence + change |
| `makeDecision` | decision + change + work |

Git operations (bare-repo init, fast-forward) remain outside the transaction —
Git owns source and is not part of the SQLite database.

## Schema

A single `source.sqlite` file (WAL mode) with five tables:

```text
records    (path TEXT PRIMARY KEY, json TEXT)   — domain records, keyed by path
meta       (key TEXT PRIMARY KEY, value TEXT)   — ID counters
artifacts  (hash TEXT PRIMARY KEY, bytes BLOB)  — content-addressed evidence
audit      (seq INTEGER PRIMARY KEY, line TEXT) — append-only audit log
rate_limits (key TEXT PRIMARY KEY, count, reset_at) — fixed-window counters
```

The `path` key is the same logical path the JSON store uses on disk
(`orgs/O1/projects/P1/work/W1.json`), so the domain model and on-disk shape are
unchanged — this is a swap behind the boundary, not a redesign.

## Transactions

`transaction(fn)` is re-entrant: nested calls are no-ops (the outermost call
owns `BEGIN`/`COMMIT`). This lets composite operations (e.g. `submitContribution`)
compose transactional steps without nested-transaction errors.

The JSON store's `transaction(fn)` is a no-op wrapper — it keeps the interface
uniform but does **not** provide atomicity. This is a documented limitation, not
a silent claim.

`transactionAsync(fn)` owns the connection across awaited work. Independent async
operations queue behind it; the default admits one active operation and 256
waiters. `new SqliteStore(root, { maxPending })` accepts 0–10,000 waiters. Overflow
uses `DB_ADMISSION_EXHAUSTED` and HTTP 503. Synchronous access from an unrelated
caller fails with `SQLITE_TRANSACTION_BUSY` instead of joining or reading an
uncommitted transaction. Use async methods for concurrent serving paths.

Nested transactions share the outer transaction; they are not savepoints. Await
all operations in the callback. Detached continuations cannot use a completed
transaction context. Synchronous `transaction(fn)` rejects async callbacks and
thenables; use `transactionAsync` for those callbacks. Do not cache a raw database
handle and use it concurrently to bypass store ownership.

Async writer-lock acquisition retries for up to five seconds without blocking
another connection's JavaScript callback. Only acquisition is retried; the
transaction callback is never replayed. SQLite statements still execute
synchronously and this is not a pooled high-concurrency database.

Every 1,000 rate-limit operations, an expiry index supports deleting at most
1,000 expired counters. Active windows are retained. This bounds cleanup work
and removes obsolete clients; it is not a global cap on active client keys.

The prior H2-08 async rollback gap is resolved by this implementation and the
2026-11-30 storage/session regression suite. Historical audit probes describe
the old implementation, not the current guarantee.

## What this delivers vs. what it does not

**Delivers:**

- ACID transactions across records, metadata, artifacts and audits in owned
  synchronous or asynchronous transaction callbacks.
- Single-file durability (WAL, crash-safe).
- The same interface, so `Source`, `CapabilityService`, and `nextId` work
  unchanged.

**Does not deliver (future phase):**

- A normalized relational schema with foreign keys and queryable relationships.
  The path-keyed `records` table does not preclude this; the `storage` boundary
  is where a relational redesign would land.
- High-concurrency pooled request-path I/O. SQLite's synchronous
  `node:sqlite` API is appropriate for local or small multi-process installs;
  large agent fleets should use the Postgres backend.

## Postgres backend

`src/postgres-store.js` provides the production backend. It keeps the
path-keyed compatibility records while also synchronizing normalized tables
for lifecycle entities, capabilities, and relationship junctions. The async
API path uses a native `pg.Pool`, async transactions, and one pooled client per
transaction; the legacy synchronous methods remain available for CLI and
compatibility callers. The same schema provides a durable job queue with
parallel `SKIP LOCKED` claims, lease expiry recovery, and bounded retries for
worker fleets.

Async Work and Change writes replace their normalized relationship sets in
batches of up to 1,000 members per statement. All batches, the compatibility
record, and its replication event commit together. Duplicate members collapse
in the junction tables while the JSON record preserves its array.

Select it with:

```bash
SOURCE_DATABASE_URL='postgres://source:password@db/source' \
  node bin/source.js --store postgres serve --host 0.0.0.0 --port 8790
```

The JSON and SQLite backends remain useful for local development and
single-node deployments. They are not evidence of Postgres production load
capacity.

The live Postgres gate is opt-in because it requires an operator-provided test
database:

```bash
SOURCE_TEST_DATABASE_URL='postgresql://source:password@db/source' npm run test:postgres
```

It creates an isolated temporary schema, exercises 1,000 concurrent async
lifecycle writes and 1,000 concurrent HTTP discovery requests, then removes
the schema. Run the external `npm run load` harness separately from another
host to include network and load-balancer behavior.

## Node version

Follow the supported versions in `package.json`: Node 22.23.4+, 24.22.1+
(within their respective major lines), or 26.12.1+. The backend uses the bundled
`node:sqlite`; it does not install a native SQLite dependency.

## Tests

`tests/store.test.js` and `tests/storage-session-hardening.test.js` cover:

- transaction commit, rollback, and re-entrancy;
- the JSON store's no-op transaction (documented limitation);
- `listJson` direct-child semantics;
- artifact round-trip and dedup;
- the full vertical slice on `SqliteStore`;
- cross-backend equivalence (JSON vs SQLite produce identical stable fields).

## Cross-references

- `11-storage-model.md` — storage principles and the swap boundary.
- `decisions/0002-storage-json.md` — the original JSON hypothesis; this phase
  validates its reversibility.
- `16-mvp-results.md` — item 5 of the next-phase list.

## Bounded read hydration

SQLite implements `readJsonManyAsync(paths)` with one query and one connection
admission for up to 1,000 paths. It returns `{ path, json }` rows in caller order,
deduplicates requested paths, and omits missing records. Paths must be nonempty
strings of at most 1,000 characters. Service callers use `readJsonBatch` to split
larger inventories and restore missing values and duplicates where required.
Bulk reads obey the same transaction ownership and expired-context checks as
single reads; they do not cache records across mutations.

Organization/project directory listing performs direct-name extraction,
deduplication, UTF-16 ordering, cursor filtering and pagination in SQLite.
This bounds returned rows for a page, but still scans matching descendants;
it is not a constant-time directory index. Unlimited listings remain unlimited.
The performance regression tests are in `tests/performance-hydration.test.js`.

The project overview hydrates repository cards through these bounded batches on
SQLite and PostgreSQL. On the JSON store, at most 32 repository reads are in
flight. The page keeps the project's repository order.

SQLite resolves an ID or name against the project inventory in one owned query.
SQLite returns only the first matching repository, preserving inventory
precedence even when names overlap or an earlier name matches a later ID. The
query still evaluates the inventory for large projects.

`writeJsonManyAsync(entries)` accepts 1–1,000 ordered `{ relPath, obj }` entries.
It reuses one upsert statement within the owned transaction. Repeated paths
take their final value from the last entry.

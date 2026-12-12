# Source hardening, December 12, 2026

## Repository and baseline

Source coordinates Git-backed collaboration, durable jobs, verification and
promotion. This pass focused on one-way PostgreSQL metadata replication,
the local Kujo Eval adapter and the Cloudflare Artifacts transport. The
runtime uses Node.js, Git, PostgreSQL, SQLite and the local JSON store.

- Branch `codex/source-hardening-2026-12-12`
- Starting SHA `d901d5b20cf7caa8998024f713bed7fe0e24c6f9`
- Code and regression SHA `94cb83b5109b64d54493ba6dcfb556c2b1a6176d`

The previous hardening topic is the baseline. Separate worktrees hold the
baseline and implementation. Local tests use x86-64 macOS, Node 26.12.1 and
an isolated PostgreSQL 14.20 database. The standard suite and dependency
install ran on the immutable baseline.

## Findings and changes

| ID | Priority | Finding | Change and verification |
|---|---|---|---|
| D12-01 | P0 | Two importers could read the same target cursor and each apply the same batch. | `src/postgres-store.js` locks one source ID per target schema before reading its cursor. A live test runs two importers and confirms that the event is applied once and the cursor advances once. Invalid numeric sequences now fail explicitly. |
| D12-02 | P1 | Each metadata mirror invocation started reading at zero, reloading already processed payloads. | `scripts/replicate-postgres.js` starts from the target's committed cursor. Replay-only batches avoid rewriting it. The paired CLI probe compares source page requests, transferred metadata events and final receipts. |
| D12-03 | P0 | The local Eval adapters could label a contradictory or empty execution valid. Directory ingestion could also save the first artifact before normalization of a later artifact failed. | `src/integrations/kujo.js` checks passing counts, skipped flags and manifest presence. `src/source.js` preflights normalized artifacts and capacity. Tests cover invalid runs and failure before adding any evidence. |
| D12-04 | P1 | Local Eval ingestion read an entire file before applying the Evidence limit and parsed unused diagnostics. A relative runner output directory was resolved in the parent process. | The reader checks the open file and uses a bounded buffer, rejects changed files and retains original valid UTF-8 text. Ingestion reads only the three evidence files. The runner resolves the output under its subprocess working directory. Tests cover limits, raw bytes, unused diagnostics and relative output. |
| D12-05 | P2 | Rejected Artifacts Worker responses could leave unread bodies occupying a connection. | `src/integrations/artifacts.js` cancels the body before returning its existing redacted failure. The test checks that cancellation runs. |
| D12-06 | P0, open | The source metadata feed uses `BIGSERIAL`, while the importer requires contiguous visible events. A rolled-back allocation can leave a permanent gap. | A temporary PostgreSQL 14.20 table allocated sequence 1 in a rolled-back transaction and then committed sequence 2 as the only row. The importer still stops on a gap so it cannot skip a delayed commit. The deployment guide identifies the boundary. A commit-order feed and recovery for existing cursors need a migration design. |
| D12-07 | P1 | The HTTP abort regression could fire its timer before the fixture received a connection and then wait indefinitely for that connection to close. This occurred during local verification under contention. | `tests/client-http.test.js` aborts after the server reaches the intended phase and bounds the test. It still asserts request rejection and socket closure for both stalled headers and a stalled body. |
| D12-08 | P1 | The submission throttling test assumed two real requests would always arrive within a 500 ms rate window. Both local runs exposed that timing dependency. | `tests/client-retry.test.js` controls the clock. The actual HTTP server and limiter enforce the window, and the retry moves the clock by the returned delay. The test still checks the 429, Retry-After and absence of premature mutation. |

## Performance and efficiency

The [paired CLI probe](evidence/hardening-2026-12-12/cdc-probe.mjs) seeded
identical peers at cursor 10,000 with two source updates pending. The
[recorded result](evidence/hardening-2026-12-12/cdc-probe.json) shows source
page requests dropping from two to one and returned event payloads from
502 to two. Both runs applied two events, reported cursor 10,002, and
produced the same target record. The baseline discarded the first page of
500 already-applied events before jumping to the target's cursor.

Eval ingestion now attempts three named evidence files per directory instead
of five evidence and diagnostic files. A full runner call still returns
diagnostics. The file reader rejects oversized artifacts before allocating
their buffer. Production elapsed time, peak memory and model token use were
unmeasured.

## Security and compatibility

The review covered trusted artifact directory inputs, Evidence admission,
credential transport, and metadata predecessor checks. Local evidence now
rejects oversized or unstable files, symbolic links at the artifact filename,
and invalid UTF-8. The stored formats, Source HTTP API, PostgreSQL schema,
environment variables and dependency locks are unchanged. Existing import
sources keep their IDs and cursors. The cursor presumes one stable source per
ID. The Eval runner's result shape is unchanged. Preflight prevents partial
ingestion on input or capacity errors. Existing storage transaction
guarantees still govern write failures.

## Checklist coverage

| Phase | Evidence |
|---|---|
| 0 Repository | Read the app adapters, publication boundary, replication scripts, storage, tests, CI and earlier audits. |
| 1 Baseline | Ran the pinned installation and tests in a detached checkout of the previous topic. |
| 2 Complexity | Reused the metadata cursor lookup inside batch apply and CLI resume, and staged Eval intake before mutations. |
| 3 Runtime | Counted source events and page requests using both versions of the CLI. |
| 4 Resources | Bounded local file reads and retired rejected response bodies. |
| 5 Agent context | Audited Eval result fields and retained raw artifacts. Unused diagnostics stay out of the Evidence intake path. |
| 6 Output | Compared CLI receipts and preserved redacted remote failure messages. |
| 7 Failure semantics | Checked incomplete Eval batches, malformed execution counts, discarded remote bodies and sequence gaps. |
| 8 Security | Reviewed bounded descriptor reads, file type checks and origin/credential boundaries. |
| 9 Concurrency | Verified one target cursor advance under concurrent imports. Kept source feed gap checks. |
| 10 Contracts | Preserved successful CLI receipts, evidence shapes and observed artifact bytes. |
| 11 Dependencies | Audited the existing npm locks. |
| 12 Tests | Added focused Eval, Artifacts and live PostgreSQL cases. |
| 13 CI | Assertions run through existing deterministic and live gates. Probe counts remain reproducible without timing thresholds. |
| 14 Docs | Updated Evidence and standby operating guidance. |
| 15 Agent workflows | Preserved evidence references and diagnostic access. The audited paths use no model prompts or tool registration. |
| 16 Dead weight | Removed eager ingestion of runner-only diagnostics while keeping the runner interface. |
| 17 Implementation | Five commits cover metadata replication, Eval ingestion, Artifacts transport and two HTTP test fixtures. |
| 18 Verification | See the verification receipt. |

## Cross-repository follow-ups and remaining work

No cross-repository changes are required. D12-06 remains open and is relevant
to users of the one-way metadata command. The native PostgreSQL standby
mechanism is separate from this importer. Production topology and capacity
certification remain outside the local fixture.

## Verification receipt

| Check | Result |
|---|---|
| Baseline `npm ci --ignore-scripts` and `npm test` | Installation succeeded. 467 passed and 52 opt-in tests skipped. |
| `node --test tests/kujo-integration.test.js tests/artifacts.test.js` | 26 passed and one external-fixture test skipped. |
| `node --test tests/client-http.test.js tests/client-retry.test.js` | 16 passed, including both synchronized abort cases and controlled throttling. |
| `npm run test:postgres` with `SOURCE_TEST_DATABASE_URL` | 42 passed with zero skips. |
| `npm run test:scale` and `npm run test:cloudflare` | 44 and six passed, respectively. |
| `npm run lint`, `npm run format:check`, `node --check` on the probe, `git diff --check` | Passed. |
| `npm audit --omit=dev --audit-level=high` and `npm audit --prefix cloudflare/artifacts-bootstrap --audit-level=high` | Zero vulnerabilities reported by both. |
| Paired CDC probe | Identical expected final record and CLI receipt. Counts recorded above. |
| Local `npm test` on implementation snapshots | The first run stalled in the abort fixture. Later runs exposed the submission throttling fixture's timing assumption. Three decision tests also hit `ENOSPC` on the host and all nine tests in `tests/decision.test.js` passed with a RAM-backed temporary directory. The focused HTTP tests passed after both corrections. The full hosted run below passed the resulting SHA. |
| Local `npm run test:integration` | 23 passed. The private-load and workflow comparison subprocesses hit their time limits during parallel verification. Individually both passed with the same limits and assertions. |
| [Hosted Source CI run 49015895074](https://github.com/kujolang/source/actions/runs/49015895074) | Both jobs passed on the exact code and test SHA, including deterministic tests, emulated Artifacts, the PostgreSQL 16 fleet, live integration recovery and container writer failover. |

Reproduce the operation counts from the implementation checkout with
installed dependencies in both worktrees and a disposable PostgreSQL
database.

```sh
SOURCE_TEST_DATABASE_URL=postgresql://127.0.0.1:55443/postgres \
  node docs/audits/evidence/hardening-2026-12-12/cdc-probe.mjs /path/to/baseline .
```

# Source read-path hardening, December 12, 2026

## Repository and baseline

Source coordinates Git-backed development, workflow jobs and evidence. This
audit focused on the human repository browser and workflow management reads.
It used Node 26.12.1, disposable PostgreSQL 14.20 and separate case-sensitive
APFS worktrees. The previous replication pass is the starting point.

- Branch `codex/source-read-path-hardening`
- Baseline `6e87674ae681fe5fc19680ffda8da2a80ad6d062`
- Implementation `2f62ef27ad19eb167303d85cb7175c31821c7f65`

## Findings

| ID | Priority | Evidence | Fix |
|---|---|---|---|
| R01 | P0 | Repository contents, history and the displayed tip each resolved a moving ref independently. | Resolve one commit in `src/git.js` and use it for both reads in `src/web.js`. A test checks both readers get the same commit. |
| R02 | P1 | Browser previews could buffer Git output up to the generic Git process cap and expand every text line into multiple DOM elements. Binary content was presented as text. | Cap file and diff reads at 256 KiB, cap rendered text at 2,000 lines, and label binary or oversized content. Keep the original blob readable through Git. Tests cover the size, line, binary and diff paths. |
| R03 | P2 | Sequential Markdown substitutions could apply links or emphasis inside an inline code span. | Use one inline pass with separate handling for structural tokens and literal code. Tests cover a literal link and ordinary links and emphasis. |
| R04 | P0 | The workflow pages requested job data under the definition-read check. The API authorizes queue reads separately. | Check `read_jobs` before accessing queue data in the HTML routes. A definition-only reader can still access the workflow. The test checks it performs no queue query. |
| R05 | P1 | Workflow details fetched an ID-ordered project queue page and then filtered it. An unrelated backlog could hide a workflow's own records. The overview also fetched unused result and payload columns. | Add a PostgreSQL read scoped by project and optionally workflow, ordered by creation time before the 100-row limit. Overview rows use a smaller projection. A live fixture checks ordering, the sparse workflow and project scope. |
| R06 | P1 | The project page loaded up to 1,000 full workflow records for a count and five rows. | List the same bounded IDs and hydrate five records. Preserve the count and first-five ordering. The paired fixture verifies identical HTML. |

## Measurements

The [paired probe](evidence/read-path-2026-12-12/probe.mjs) and
[raw samples](evidence/read-path-2026-12-12/probe.json) record these counts.

| Fixture | Baseline | Implementation |
|---|---:|---:|
| Text preview of a 5,000-line file | 874,517 HTML bytes | 1,627 HTML bytes with an explicit limit |
| Text preview of a two-line file | 2,024 HTML bytes | 2,024 identical HTML bytes |
| Project dashboard with 1,000 workflow records | 1,000 hydrated | 5 hydrated, same dashboard HTML |

The small ordinary file and project HTML remained byte-identical in the
probe. The large file now displays the preview limit and retains identical
Git bytes for a clone or Git inspection. The probe uses the same local Git
fixture and alternating runs across checkouts. Timing samples were
collected under shared host load. The result makes no latency claim.

## Security and compatibility

The read path retains the existing project and repository authorization.
Queue visibility matches the `read_jobs` route contract. Repository content
is escaped in both Markdown and source. The HTTP job API, CLI, schemas,
storage formats and dependency versions are unchanged. A textual preview
may now be unavailable due to the stated limit. Workflow history shows
recent matching jobs rather than the first ID-ordered project page.

## Checklist coverage

| Phases | Evidence |
|---|---|
| 0–1 | Reviewed earlier Git, browser, capability and storage work. Created an immutable baseline and paired fixture. |
| 2–4 | Reused Git subprocess bounds, read one commit snapshot, reduced workflow hydration and projected queue summaries. |
| 5–6 | Reduced browser HTML and unused job payload volume. Machine-facing tool schemas and artifact references were outside the changed routes. |
| 7–9 | Checked unavailable previews, invalid encoding, job-read permission and branch movement at the read boundary. |
| 10–11 | Preserved existing JSON and CLI contracts. Used project dependencies and audited both package locks. |
| 12–13 | Added Git/browser behavior tests, job scope regression and a deterministic count/byte probe. Existing CI runs the tests. |
| 14–16 | Documented browser limits and permission boundaries. Retained complete Git reads and removed eager project workflow hydration. |
| 17–18 | Implemented and verified the scoped fixes. See the receipt below. |

## Remaining work

No new cross-repository changes or confirmed open findings. Production request
latency and sustained database performance were outside the fixture.

## Verification

| Check | Result |
|---|---|
| Baseline `npm ci --ignore-scripts` and `npm test` | Installation passed. 473 passed, 55 opt-in skips and zero failures. |
| `node --test tests/web-ui.test.js tests/performance-hydration.test.js` | 12 passed. |
| Focused PostgreSQL workflow history test | Passed with the disposable test DSN. |
| `npm run test:scale` and `npm run test:cloudflare` | 44 and six passed, respectively. |
| `npm run lint`, `npm run format:check`, `git diff --check`, probe syntax check | Passed. |
| Both npm dependency audits at high severity | Zero vulnerabilities reported. |
| `npm run test:postgres` with the disposable test DSN | 45 passed with zero failures or skips. |
| [Hosted CI run 49028102880](https://github.com/kujolang/source/actions/runs/49028102880) | Both jobs passed on the exact implementation, including Node 22, live PostgreSQL 16, integration recovery and container failover. |
| Implementation `npm test` | 475 passed, 56 opt-in skips and zero failures. An earlier implementation run hit `ECONNRESET` in the native HTTP header time-out fixture. The clean final local run and hosted run passed that test. |
| `npm run test:integration` with the disposable test DSN | 25 passed with zero failures or skips. |
| Paired browser proof | Confirmed the recorded HTML sizes, unchanged small-file and project output, and byte-identical underlying Git blobs. |

Reproduce the paired counts with installed dependencies in each checkout.

```sh
node docs/audits/evidence/read-path-2026-12-12/probe.mjs /path/to/baseline .
```

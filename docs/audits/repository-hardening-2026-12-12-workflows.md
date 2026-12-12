# Source workflow hardening, December 12, 2026

## Repository and baseline

Source coordinates Git-backed development, workflow jobs and evidence. This
pass audited the GitHub YAML import adapter, workflow validation and browser
dispatch admission after the previous repository read-path pass.

- Branch `codex/source-workflow-hardening`
- Baseline `5f7bc1628533b69aa7496b764410faf99b1467e0`
- Implementation `94b68d370ff02aaeea8fc0576852acae86b1950e`

The immutable baseline and implementation used separate local worktrees with
Node 26.12.1. Live checks use PostgreSQL 14.20 on an isolated local cluster.
The paired import probe uses one Git fixture for both revisions.

## Findings and changes

| ID | Priority | Finding | Change and evidence |
|---|---|---|---|
| W01 | P0 | Browser dispatch omitted the configured fanout, depth and per-client admission settings used by the JSON route. | `src/api.js` applies the same dispatch admission bucket and passes the configured job limits. A browser/API contract test exercises the two routes with one shared allowance. |
| W02 | P0 | Imported event filters, matrices and explicit execution controls could be discarded while creating an enabled definition. | `src/integrations/github-actions.js` rejects unsupported controls before storing a workflow. The regression covers branch options, conditions, matrix and continuation directives. |
| W03 | P1 | The Git subprocess used its general read limit even though the YAML parser accepted at most one million characters. This could capture an oversized file before rejecting it. | `src/git.js` accepts an opt-in subprocess byte cap. The import passes a 1,000,000-byte cap, and the adapter verifies its UTF-8 byte budget. A real Git fixture verifies no definition is created for an oversized file. |
| W04 | P0 | A native workflow job ID was checked with an implicitly coercing regular expression. Dependency lookup kept its original type, creating inconsistent identity and dependency behavior. | `src/source.js` requires a safe string when creating a workflow with an explicit ID. Dispatch preserves the identity rules for stored definitions. Tests cover creation and legacy dependency resolution. |
| W05 | P2 | GitHub step records missing a command or declaring more than one could silently produce ambiguous runner input. Diagnostics could also incorporate identifiers before validating them. | Validate the step shape and bounded identifiers during translation, preserving ordinary `run` and `uses` steps. |
| W06 | P2 | The native HTTP telemetry regression could fail on macOS after receiving a complete 408 followed by a TCP reset. | Assert that the native response completed and that diagnostics observed its bytes and timeout. The fixture permits a reset after delivery and bounds its run time. |

## Paired evidence

The [probe](evidence/workflow-2026-12-12/probe.mjs) and
[result](evidence/workflow-2026-12-12/probe.json) used a 1,500,063-byte Git
blob and a 62-byte supported workflow. Both revisions rejected the larger
fixture. The baseline returned all 1,500,063 bytes to the importer before
rejecting it, and the implementation rejected it at the 1,000,000-byte
subprocess capture limit without returning the blob to the parser. Both
produced identical normalized definitions for the supported file. This
measures application return size and configured buffer limit. End-to-end
latency, peak RSS and production queue throughput were unmeasured.

## Security and compatibility

Browser and JSON dispatch keep their public response formats and capabilities.
The browser now honors the same admission and quotas. The supported YAML
subset still produces the same stored records. New imports with unsupported
execution controls receive actionable validation errors. Previously imported
definitions retain their stored shape. Compare older imports with their source
YAML before reusing them because unsupported fields may have been omitted at
translation time. New native workflows use explicit string IDs or receive
positional IDs. Stored workflows retain their dispatch identities. The
existing worker and its execution boundary are unchanged.
Database schemas, dependencies and public configuration names are unchanged.

## Checklist coverage

| Phases | Evidence |
|---|---|
| 0–2 | Reviewed prior audit, workflow shapes, import and dispatch call sites, worker contract, tests, CI and dependencies. Used separate baseline and implementation worktrees. |
| 3–4 | Measured data returned across the Git import seam and bounded capture before parsing. |
| 5–6 | Kept concise validation, stored definitions, idempotent dispatch receipts and existing agent-facing payload formats. |
| 7–9 | Checked pre-write failures, job identity typing, per-client admission, configured queue limits and the existing atomic dispatch boundary. |
| 10–11 | Reviewed HTTP and programmatic contracts. Retained existing package locks and audited them. |
| 12–13 | Added local Git, browser and adapter regressions. Existing deterministic CI runs them. |
| 14–16 | Updated supported subset and queue admission docs. Reused existing Source admission, Git transport and normalization helpers. |
| 17–18 | Committed targeted fixes and reran verification below. |

## Remaining work

No new confirmed unresolved issue or cross-repository change from this pass.
Full GitHub Actions compatibility is outside the Source import contract.

## Verification

| Check | Result |
|---|---|
| Final workflow and web regressions on Node 22.23.4 | 17 passed. |
| Hosted deterministic and release CI on `d7fec4d` | 479 deterministic tests passed with 56 opt-in skips. All 44 scale tests, 45 live PostgreSQL fleet tests, 25 live integration tests, six Cloudflare tests, both demos and the two-container writer failover passed. [Run 49031240274](https://github.com/kujolang/source/actions/runs/49031240274) |
| Follow-up compatibility change | Keeps the baseline dispatch semantics for stored job IDs. The new regression exercises a stored empty job ID and a dependent job referencing its positional ID. |
| Local lint, whitespace and dependency checks | Passed. The root production dependency audit and Cloudflare dependency audit each reported zero vulnerabilities. |
| Concurrent local suite attempts | The native header timeout fixture returned `ECONNRESET` on the baseline and implementation. The corrected fixture passed three consecutive runs each on Node 22.23.4 and 26.12.1, plus the complete telemetry suite. Two local integration benchmark subprocesses and one recovery fixture exceeded their time limits. |
| Hosted integration on `bba0d24`, first attempt | The keyed lost-response benchmark exited with status 1. A direct rerun of that benchmark passed three consecutive times against local PostgreSQL, each recovering exactly one dropped response. [Run 49031973027](https://github.com/kujolang/source/actions/runs/49031973027) |

Reproduce the paired proof with two installed worktrees.

```sh
node docs/audits/evidence/workflow-2026-12-12/probe.mjs /path/to/baseline .
```

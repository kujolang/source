# Source security hardening — 2026-12-09

Repository `kujolang/source`, branch `codex/source-security-2026-12-09`.
Baseline `0d54b8a918398bd8843218f5b5b43c159b2fdfa4` is the verified performance
branch. Final code and regression tests are at
`2628a67e11a794deeba8bf6683e29b30654897e1`. Source provides Git-backed agent
collaboration, workflow scheduling and verification with JSON, SQLite and
PostgreSQL persistence. Git, the isolated action runtime, Artifacts and the
operator-configured secret provider are distinct trust boundaries.

The original checkout contained an uncommitted December 1 security draft.
This branch carries forward its reviewed session, capability and evidence
changes. Its original files and remaining planner, storage and verification
edits are preserved in the original worktree. The baseline and implementation
used separate clean worktrees. The review used static source evidence, ordinary
fixture inputs and behavioral security contracts.

## Findings

| ID | Priority | Boundary and impact | Action and evidence | Status |
|---|---|---|---|---|
| S6-01 | P0 | A supplied session reference could cross the storage or work/principal boundary when recording a change. | Check identifier and membership before mutation. Require an existing session for authenticated HTTP submissions with an explicit session. Bind it to the credential owner. The JSON store rejects absolute paths and parent components. | Fixed |
| S6-02 | P0 | Session bootstrap could lose explicit parent denials or issue a grant with a longer lifetime. | Preserve intended bootstrap delegation, inherit denials and cap expiry. PostgreSQL and SQLite commit the session and grant in one owned transaction. Contract tests verify precedence, authenticated submission and issuance rollback. | Fixed |
| S6-03 | P0 | Browser cookie mutations lacked an explicit same-origin check. TLS responses lacked Secure cookies and credential-bearing responses lacked cache controls. | Reject a foreign or opaque browser origin for login/logout or cookie mutations. Detect TLS directly or via the configured trusted proxy. Set Secure and no-store as appropriate. Tests verify same-origin login, protected page caching, and successful logout. | Fixed |
| S6-04 | P0 | Evidence intake accepted caller attribution in both JSON and management form paths. | Persist the authenticated principal in either path. Tests assert the author recorded by each route. Trusted service importers continue to set their producer. Exact verification receipts retain their separate trust contract. | Fixed |
| S6-05 | P0 | Git admission derived authority from request components separately from the request handed to Git. CGI inherited the service environment. | Validate the smart-HTTP method and service once. Dispatch the same canonical selection. Allowlist CGI host settings. Verify Git clone, fetch and push behavior, plus service selection and subprocess environment contracts. | Fixed |
| S6-06 | P0 | The generic enqueue permission could reach the built-in GitHub Actions handler, whose dispatch path controls workspace and secret allocation. Older queued records could outlive an API correction. | Reserve the built-in kind at both HTTP enqueue routes. Check the persisted scheduler key before workspace or secret allocation at the handler. PostgreSQL returns the existing key to the claiming worker. Verify the key on an actual claimed job and test handler admission with a stub runner. | Fixed |

The ledger uses the hardening skill's priorities. It is a code-supported
assessment of these boundaries, without measured exposure or exploitation.

## Compatibility and operating scope

- No schema, record format, root dependency, or CLI option changes. Worker claim
  results include the existing scheduler key. Already-dispatched workflow jobs
  retain their keys and are admitted by the updated handler.
- Management UI and API callers should create or import a workflow and dispatch it
  when they want GitHub Actions execution. Ordinary custom queued jobs retain
  the generic enqueue APIs. Deploy the updated worker with the updated service
  to apply the worker-side provenance check to older queue entries.
- Browser login requires recognized organization and project IDs. TLS proxies
  preserve Host and overwrite forwarded headers under `trustProxy`. Local HTTP
  and non-browser clients that omit browser metadata remain supported.
- Requests with no session reference still submit changes. Trusted in-process
  service imports can still carry a legacy unresolved reference. Transactional
  stores roll back bootstrap within their owning transaction. JSON retains its
  documented single-process and nontransactional limitations.
- Smart HTTP accepts a supported explicit service on discovery and operation
  paths on RPC. Operators should load hook-specific configuration from
  operator-managed files. Git still owns packfile and ref semantics.
- Existing session grants retain their stored lifetime and policy. Parent
  revocation and child revocation remain independent. Operator-defined hooks,
  handler registrations, secret-provider policy and production proxy settings
  remain part of deployment trust. No cross-repository code change is needed.

## Checklist coverage

| Phase | Evidence and scope |
|---|---|
| 0 Repository | Reviewed service and worker entry points, CI, package locks, prior audits and the security policy. |
| 1 Baseline | Ran unchanged `npm test` on the verified performance commit. |
| 2 Complexity | Reused the existing project transaction and centralized scheduler key construction. |
| 3 Runtime | Reviewed request, Git, worker and DB admission controls. The security pass makes no latency claim. |
| 4 Resources | Worker provenance is checked before workspace and secret admission. Existing payload, response and timeout bounds remain enforced. |
| 5 Agent context | Reviewed capability scope, discovery, evidence intake and workflow dispatch. No model or tool schema change. |
| 6 Output | Credential-bearing browser and HTTP receipts are explicitly non-cacheable. Stored evidence retains its producer and useful diagnostics. |
| 7 Failure semantics | Tests verify failed grant rollback and fail-closed workflow and Git service admission. |
| 8 Security | Reviewed session origin and transport, record paths, authenticated evidence, Git operation scope and environment, workflow-to-worker authority, isolation and deploy-time responsibilities. |
| 9 Concurrency | Session creation and grant issuance use existing project and transaction ownership. Worker checks metadata already supplied from the SQL claim. |
| 10 Contracts | Documented fail-closed changes and additive worker claim metadata. Preserved trusted service import and Git client behavior. |
| 11 Dependencies | Root and Artifacts Worker audits use the already-updated dependency locks. |
| 12 Tests | Added nine security contract tests and a PostgreSQL lease receipt assertion. |
| 13 CI | All tests are discovered by existing scripts. No timing gates added. |
| 14 Docs | Updated the capability, Git transport and workflow operator documentation. |
| 15 Agent workflows | Kept intended work-scoped bootstrap delegation, attributed HTTP evidence and preserved workflow dispatch receipts. |
| 16 Compatibility | Kept legacy trusted import paths and queue keys. No dead-code or dependency removal. |

## Verification

Baseline and final tests used Node 26.12.1 and case-sensitive APFS temporary
directories, with ambient Git credential helpers disabled for fixtures. The
disposable local live-test database used PostgreSQL 14.20.

| Command | Result |
|---|---|
| `npm test` at the baseline commit | 446 passed, 49 opt-in skips, zero failures |
| `npm test` on the final worktree | 455 passed, 49 opt-in skips, zero failures |
| `node --test tests/security-contracts.test.js tests/store.test.js` | 25 passed |
| `npm run test:scale` | 43 passed |
| `npm run test:postgres` against a disposable PostgreSQL database | 37 passed, no skips, including the claimed workflow key assertion |
| `npm run test:integration` against the same local database | 25 passed, zero failures or skips |
| `npm run test:cloudflare` | 6 passed |
| `npm run demo:contest`, `npm run demo:hybrid` | Passed with local/emulated Artifacts transport |
| `npm run lint`, `npm run format:check`, `git diff --check` | Passed |
| `npm audit --omit=dev --audit-level=high`, `npm audit --prefix cloudflare/artifacts-bootstrap --audit-level=high` | Both reported zero findings |
| `npm run test:container` | Local Docker daemon unavailable. The hosted release gate supplies container and PostgreSQL 16 coverage. |

# 22 — Git-Transport Auth

Status: **Implemented.** The smart-HTTP Git transport is now capability-gated
via HTTP Basic auth. Private repositories are actually private; push always
requires a credential.

## What changed

Before this phase, the Git transport was anonymous: `git http-backend` was
invoked with `GIT_HTTP_EXPORT_ALL=1` and each bare repo had
`http.receivepack=true`, so anyone could clone, fetch, or push any repository.

Now the HTTP layer authorizes every Git request before delegating to
`git http-backend`:

| Operation | Public repo | Private repo |
|---|---|---|
| read (clone/fetch, `upload-pack`) | anonymous | `read_source` capability |
| write (push, `receive-pack`) | `git_push` capability | `git_push` capability |

## How it works

1. **Credential format.** Git clients use HTTP Basic auth, not bearer tokens.
   The password field is the capability credential; the username is ignored.
   `basicCredential` (in `auth.js`) extracts it.

2. **Authorization.** `authorizeGit` (in `auth.js`) maps the request to the
   capability model:
   - write → `git_push` action, scoped to `{org, project}`;
   - read on a private repo → `read_source` action, scoped to `{org, project}`;
   - read on a public repo → anonymous (`remoteUser = ''`).

3. **Enforcement point.** Discovery uses `GET /info/refs` with exactly one
   supported `service` parameter. RPC uses `POST /git-upload-pack` or
   `POST /git-receive-pack` with the service selected by the path. Source
   authorizes the canonical operation before reading a request body or
   invoking `git http-backend`. A 401 carries
   `WWW-Authenticate: Basic realm="source"`.

4. **Defense in depth.** `enableReceivePack()` was removed, so
   `git http-backend` itself refuses `receive-pack` unless `REMOTE_USER` is
   set. The HTTP layer sets `REMOTE_USER` to the authenticated principal id
   (or leaves it empty for anonymous public read). Even if the HTTP layer had a
   bug, `git http-backend` would not accept an anonymous push.

   The CGI environment contains request metadata and a limited set of host
   runtime and Git configuration-file settings. Source service environment
   variables and Git repository overrides are excluded. Operator hooks that
   need configuration should load it from an operator-managed file.

## New capability action

`git_push` was added to the canonical action vocabulary (`ACTIONS` in
`auth.js`). It is distinct from `submit_change`: pushing a branch is a
lower-level transport operation, not the submission of a Change. The discovery
manifest (`/.well-known/source`) now advertises it and documents the Basic-auth
scheme under `git_auth`.

## Issuing a Git capability

`Source.issueGitCapability({ orgId, projectId, principalId, push })` issues a
project-scoped capability with `read_source` (always) and `git_push` (opt-in).
The CLI exposes it as:

```text
source git-cap --org O1 --project P1 --principal U1
source git-cap --org O1 --project P1 --principal U1 --read-only
```

Use a credential helper or enter the capability as the password when Git prompts.
Keep credentials out of remote URLs and use HTTPS outside local development:

```text
git clone https://host/git/O1/P1/main.git
```

## Interaction with `source submit`

The `source submit` client (item 3) pushes a contribution ref over HTTP, which
now requires `git_push`. The client accepts a credential (via the `credential`
option or `SOURCE_CREDENTIAL`) and sends it as Basic auth on the push. A
contributor needs a git credential but still does not need to understand Source
concepts — the low-friction onboarding ramp is preserved.

When `source submit` or `source sync` supplies an explicit Source credential,
its Git subprocess disables credential helpers and interactive prompts for that
operation. A rejected capability fails without opening a keychain prompt or
falling back to unrelated credentials. This does not modify Git configuration;
ordinary Git commands and Source operations without an explicit credential keep
their existing helper behavior.

## Protection and transport limits

Source rejects client writes to its internal ref namespace. For repositories
with an integration policy, smart-HTTP also rejects direct updates to the
protected default branch; the evidence-bound broker performs promotion. Policy
activation is an offline administrative operation with writers drained. General
branch-pattern rules and protected-tag policies remain missing. See
`../architecture/evidence-bound-promotion.md` for the current protection boundary.

TLS is supported in process and through a reverse proxy; see
`23-tls-deployment.md`. SSH transport is not implemented.

## Tests

`tests/git-http.test.js` now covers:

- authenticated clone (by id and by name), fetch, and push;
- public repository allows anonymous clone;
- private repository read requires auth (401, with `WWW-Authenticate`);
- push requires auth even for public repositories (401);
- a capability scoped to another org cannot read its repo (403);
- unknown repository / cross-org / path-traversal still 404.

`tests/submit.test.js` exercises the `source submit` flow with a public repo
(anonymous clone) plus a `git_push` credential for the push.

## Cross-references

- `08-identity-capability-model.md` — capability scope and actions.
- `19-capability-auth.md` — the bearer-token API auth (the Git transport uses
  Basic auth over the same capability model).
- `10-git-integration.md` — Git responsibilities vs Source responsibilities.
- `18-source-submit.md` — the contribution client.
- `12-threat-model.md` — Git endpoint abuse, capability replay.
- `16-mvp-results.md` — item 1 of the fresh next-phase list.

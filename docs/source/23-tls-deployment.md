# 23 — TLS + Deployment

Status: **Implemented.** The server can terminate TLS in-process (Node
`https`), and a documented self-host deployment path exists. The transport is
no longer plain-HTTP-only.

## What changed

Before this phase, `source serve` always bound a plain-HTTP server. TLS was a
documented-but-unimplemented deployment requirement (see `12-threat-model.md`
T4/T17 and `16-mvp-results.md`).

Now `createServer`/`startServer` accept a `tls: { key, cert }` option (PEM).
When present, the server is `https.createServer`; otherwise it is plain HTTP.
The CLI exposes this as `--tls-key`/`--tls-cert`, plus `--host` for explicit
binding.

## Two deployment modes

Source sends Git smart-HTTP requests through a server-owned Git environment.
Git's response header block is limited to 32 KiB independently of the configured
packfile response budget. On Unix, a disconnected client or a backend timeout
terminates the isolated Git process group.

### 1. In-process TLS (simple self-host)

`source serve` terminates TLS itself. Suitable for a single-node self-host
where the operator manages a certificate directly.

```bash
source --store postgres serve --host 0.0.0.0 --port 8443 --writer-lease \
  --tls-key /etc/source/tls/privkey.pem \
  --tls-cert /etc/source/tls/fullchain.pem
```

Set `SOURCE_DATABASE_URL` and shared durable Git storage before exposing this listener.
The server binds `127.0.0.1` when `--host` is omitted. An explicit public bind
requires the production safeguards described below.

The Git transport and the API are served over the same HTTPS listener; no
separate configuration is required.

### 2. Reverse-proxy TLS (recommended for production)

`source serve` stays plain HTTP on a loopback or internal address, and a
reverse proxy (nginx, Caddy, HAProxy) terminates TLS and forwards to it. This
is the recommended production shape because the proxy handles certificate
renewal, HTTP/2, and connection limits without Source reimplementing them.

```text
client ──TLS──► reverse proxy ──HTTP──► source serve --host 127.0.0.1 --port 8790
```

Example (Caddy, automatic Let's Encrypt):

```text
source.example.com {
    reverse_proxy 127.0.0.1:8790
}
```

The server exposes `GET /healthz` for liveness and `GET /readyz` for
readiness. The CLI drains connections and closes the selected store on
`SIGTERM`/`SIGINT`, so orchestrators can remove an instance from service before
process termination.

Example (nginx, manual certificate):

```text
server {
    listen 443 ssl;
    server_name source.example.com;
    ssl_certificate     /etc/letsencrypt/live/source.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/source.example.com/privkey.pem;
    location / {
        proxy_pass http://127.0.0.1:8790;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto https;
    }
}
```

## Container deployment

The repository includes a non-root, Node 20.19.5 production image for the Postgres-backed
server. Its default command enables the durable writer lease required for
multi-node exposed serving; the owner defaults to the container hostname and
process ID and can be made stable with `SOURCE_INSTANCE_ID`. It contains Git
and the Postgres client required by the storage
bootstrap/fallback paths, keeps metadata and bare Git objects in separate
mounts, and exposes a container health check:

```bash
docker build -t source:local .
docker volume create source-git
docker run --rm --user root -v source-git:/var/lib/source/git \
  source:local chown 1000:1000 /var/lib/source/git
docker run --read-only --tmpfs /tmp --cap-drop=ALL \
  -p 8790:8790 \
  -e SOURCE_DATABASE_URL='postgresql://source:password@db/source' \
  -v source-data:/var/lib/source/data \
  -v source-git:/var/lib/source/git:rw \
  source:local
```

Use a private network, inject the DSN through the orchestrator's secret
facility, and place the Git volume on storage with documented snapshot and
restore semantics. Initialize shared-volume ownership for the image's numeric
runtime user (`1000`) before starting non-root nodes. The image is a serving
node; action workers remain separate
processes so container execution capacity can be scaled independently.

The repeatable two-node smoke gate is available as `npm run test:container`.
Set `SOURCE_TEST_DATABASE_URL` for host-side cleanup and
`SOURCE_CONTAINER_DATABASE_URL` to a Postgres DSN reachable from containers;
the script verifies both nodes, discovery, shared Git-volume permissions, and
survival after stopping one node.

## Certificate management

- **Let's Encrypt** (ACME) is the default recommendation for public domains;
  Caddy automates this, or `certbot` with nginx.
- **Self-signed** certificates are acceptable only for internal/development
  use; clients must then disable verification (`git -c http.sslVerify=false`),
  which is not a production posture.
- **Private CA** is appropriate for internal self-host deployments where the
  CA is distributed to clients.

Source does not implement ACME itself. Certificate issuance and renewal are
deployment concerns, not product concerns.

## Custom domains

Custom domains are a first-class commercial requirement (MEGA_PROMPT §6). The
deployment boundary already supports them: a hosted customer points
`source.customer.com` at managed Source infrastructure, and the reverse proxy
routes by `Host` header. Source itself is domain-agnostic — no Kujo domain is
hard-coded in the architecture. Domain ownership verification and per-tenant
TLS are deferred to the hosted product (see `12-threat-model.md` T22).

## Self-host deployment path

A minimal self-host:

1. **Install prerequisites** — Node.js ≥ 18 (≥ 22.5 for the SQLite store) and
   `git` on `PATH`.
2. **Initialize the instance** — `source init --name source.example.com`.
3. **Create the org and project** — `source org create …`, `source project
   create …`.
4. **Issue capabilities** — `source cap issue …` / `source git-cap …` for
   agents and contributors (out-of-band, operator-controlled).
5. **Serve** — either in-process TLS or behind a reverse proxy (above).
6. **Back up** — see "Data durability" below.

## Data durability

What is catastrophic to lose (MEGA_PROMPT §41), and the recovery requirement:

| Data | Location | Recovery requirement |
|---|---|---|
| Git objects | `<data>/orgs/*/projects/*/repos/*.git` | Backup the bare repos; Git objects are the canonical source history. |
| Work / Change / Decision records | `<data>/orgs/*/projects/*/{work,changes,decisions}` | Backup the JSON/SQLite store. |
| Identity + audit history | `<data>/principals`, `<data>/audit` | Backup; the audit log is append-only and must not be truncated. |
| Evidence metadata + artifacts | `<data>/orgs/*/projects/*/evidence`, `<data>/artifacts` | Backup; artifacts are content-addressed and immutable. |

The data root is `SOURCE_DATA` (default `.source`). Set `SOURCE_GIT_ROOT` when
Git objects live on a separate shared durable volume; every serving node must
mount the same Git root. A consistent backup of both roots captures
everything. Source includes an executable backup and verification workflow:

```bash
npm run backup -- --data-root "$SOURCE_DATA" --git-root "$SOURCE_GIT_ROOT" \
  --output /var/backups/source --database-url "$SOURCE_DATABASE_URL" --schema source
npm run backup:verify -- --backup /var/backups/source/source-backup-<timestamp>
```

The backup command runs `git fsck` on every bare repository, archives both
filesystem roots, uses `pg_dump` custom format for Postgres, writes SHA-256
checksums, and promotes the staging directory only after all artifacts finish.
Verification checks every checksum, lists every tar archive, and validates the
Postgres dump with `pg_restore --list`; checksum generation and verification
stream archive bytes to avoid loading large backups into process memory.
Operators must schedule the command, replicate completed backup directories
off-host, and periodically perform a
restore drill into an isolated Postgres schema and filesystem root before
declaring recovery readiness.

The executable drill requires a PostgreSQL URL and a backup directory:

```bash
npm run backup:restore-drill -- \
  --backup /var/backups/source/source-backup-<timestamp> \
  --database-url "$SOURCE_DATABASE_URL"
```

It creates a temporary database (the URL must use PostgreSQL URI syntax),
restores the custom dump, extracts both filesystem archives into temporary
roots, runs `git fsck` on every restored bare repository, checks that the
`source` schema was restored, and removes the temporary database and roots in
all completion paths.

For a second Git peer, run the bounded mirror job from a host with access to
both durable roots:

```bash
npm run replicate:git -- \
  --source-root "$SOURCE_GIT_ROOT" \
  --target-root /srv/source-peer/git \
  --concurrency 8
```

Replication transfers Git objects for the sampled refs before validating and
updating each repository. The ref transaction aborts if a ref it would change
has moved at the peer since it was read. Git handles packfiles outside Node.
An authorized deletion that frees a conflicting parent or child ref name
commits first. If the next phase fails, rerun the mirror to finish the update.
The job refuses target-only or divergent refs by default,
which prevents a one-way mirror from silently destroying a peer's write; use
`--allow-deletions` or `--force` only for an intentional reconciliation.
Git mirroring covers Git source state. Async Postgres writes separately
publish a transactional metadata feed
through `PostgresStore.listReplicationEventsAsync({ afterSeq, limit })`. Use
that feed when a deployment needs to project metadata into a separate
consensus or replication service. A deployment with multiple writers still
needs conflict resolution.

For a bounded one-way standby or peer bootstrap, the repository also provides
the resumable importer:

```bash
npm run replicate:postgres -- \
  --source-url "$SOURCE_DATABASE_URL" \
  --target-url "$SOURCE_PEER_DATABASE_URL" \
  --source-id primary-a \
  --batch-size 500
```

The target resumes from its committed cursor for the same source ID and
serializes importers for that ID. It rejects divergent target writes using
per-event predecessor hashes and avoids re-emitting imported events.
Each run takes a short source-side table lock to sample a committed
watermark. The lock waits for earlier inserts to commit or roll back.
After releasing it, the importer reads only through that watermark and
can resume across abandoned sequence numbers using the existing cursor.
The source feed must stay append-only and use its default ascending
`CACHE 1` sequence. Leave the feed intact and retry if acquisition exceeds
the ten-second lock wait. Use native PostgreSQL replication for standby failover.

Before declaring a multi-node deployment ready, verify the database side of the
topology as well:

```bash
npm run check:postgres-replication -- \
  --database-url "$SOURCE_DATABASE_URL" \
  --role primary \
  --min-standbys 1 \
  --max-lag-bytes 67108864
```

The check uses `pg_stat_replication` on a primary and `pg_stat_wal_receiver` on
a standby. It is intentionally a failing gate when the deployment has no
streaming standby; Source does not pretend that an application-level mirror
provides metadata consensus.

Pass `--require-replication` to `source serve` to make `/readyz` enforce the
same requirement continuously. A node whose primary has lost its required
standby then remains out of service until the deployment recovers replication.
When `--replication-role standby` is used, the application node also fences
all mutating HTTP and Git requests while continuing to serve liveness,
readiness, metrics, and read traffic. This prevents an accidentally writable
standby from becoming a split-brain writer during promotion.
The standby role also implicitly enables replication readiness checks, so a
node without a healthy streaming receiver is not advertised as ready even if
`--require-replication` was omitted.

Run the staging failover drill against a real primary/standby or metadata-peer
pair to measure recovery time:

```bash
npm run drill:failover -- \
  --source-url "$SOURCE_DATABASE_URL" \
  --target-url "$SOURCE_PEER_DATABASE_URL" \
  --source-id primary-a \
  --timeout-ms 60000 \
  --max-rto-ms 5000
```

The drill writes a unique sentinel under `replication-drills/`, replays the
transactional feed, verifies the peer can read it, and reports `rtoMs` and the
source sequence. It is intentionally staging-only because it creates a
durable sentinel record; it does not claim consensus or failover promotion.
When `--max-rto-ms` is supplied, the command exits non-zero when the measured
recovery exceeds that SLO, making the drill suitable for a release gate.

### Single-writer fencing

For deployments with more than one application node, use the Postgres writer
lease primitive to prevent an expired or partitioned node from continuing to
mutate the control plane. `PostgresStore.acquireWriterLeaseAsync()` creates or
reacquires a named lease and returns a monotonically increasing fencing token.
Release expires the lease and retains its token so a later acquisition keeps
the sequence across graceful restarts.
The active node must renew it, and wire a guard around the token into the API:

```js
const lease = await store.acquireWriterLeaseAsync({ name: 'primary', owner: process.env.INSTANCE_ID });
const writerLease = {
  assertAsync: () => store.assertWriterLeaseAsync(lease),
  renewAsync: () => store.renewWriterLeaseAsync(lease),
  releaseAsync: () => store.releaseWriterLeaseAsync(lease),
};
const server = await startServer(source, { writerLease });
```

The production CLI wiring acquires and renews this lease before listening:

```bash
source serve --store postgres --database-url "$SOURCE_DATABASE_URL" \
  --writer-lease --writer-owner "$SOURCE_INSTANCE_ID" \
  --writer-lease-name primary --writer-lease-ms 30000
```

The API checks the guard during readiness and before every mutating HTTP
request; a lost lease returns retryable `503` and leaves liveness, metrics, and
read requests available. A deployment must run renewal and stop serving when
`renewAsync()` returns `null`. Fencing is scoped to one Postgres control plane:
it prevents application split-brain, but it is not a consensus algorithm and
does not turn independent databases into a multi-writer topology. Use a
Postgres HA/consensus deployment and the replication gates above for that.

## Security notes

- TLS resolves the "no TLS" remaining risk in `12-threat-model.md` T4
  (capability replay) and T17 (session hijacking) for deployments that enable
  it. Plain HTTP remains the default for local development only.
- TLS keys are read from disk by the operator and are never logged or stored
  in the Source data root.
- The capability credential is still carried as a Basic-auth password over
  the Git transport; TLS is what protects it in transit (see
  `22-git-transport-auth.md`).

## Tests

`tests/tls.test.js` covers:

- the server serves HTTPS when `tls` options are provided (discovery manifest
  over `https`);
- `git clone` works over HTTPS (smart-HTTP + TLS, self-signed cert with
  `http.sslVerify=false`);
- the server still serves plain HTTP without TLS options (reverse-proxy mode).

## Cross-references

- `12-threat-model.md` — T4 (capability replay), T17 (session hijacking), T22
  (custom-domain abuse).
- `22-git-transport-auth.md` — the Git transport that TLS now protects.
- `03-system-architecture.md` — deployment is a boundary, not a product
  feature.
- `16-mvp-results.md` — item 2 of the fresh next-phase list.

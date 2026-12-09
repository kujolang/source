// Source — SQLite store (zero-dependency via node:sqlite).
//
// Same interface as the JSON store (store.js), but backed by a single SQLite
// database file. Provides ACID transactions across records — the JSON store's
// documented gap. Git bare repos remain on the filesystem (Git owns source);
// only Source's domain records, artifacts, and audit log move into SQLite.
//
// Requires Node >= 22.5 (node:sqlite). The JSON store remains the default for
// older runtimes; select this backend explicitly (see cli.js --store).

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { AsyncLocalStorage } from 'node:async_hooks';
import { types } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { Semaphore } from './concurrency.js';

function sleepSync(milliseconds) {
  const signal = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(signal, 0, 0, milliseconds);
}

const upsertRecord = 'INSERT INTO records (path, json) VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET json = excluded.json';

export class SqliteStore {
  constructor(root, { maxPending = 256 } = {}) {
    if (!Number.isSafeInteger(maxPending) || maxPending < 0 || maxPending > 10000) throw new Error('SQLite maxPending must be an integer from 0 to 10000');
    this._context = new AsyncLocalStorage();
    this._admission = new Semaphore({ capacity: 1, queue: maxPending });
    this._owner = null;
    this._rateLimitOps = 0;
    this.root = root;
    this._txDepth = 0;
    fs.mkdirSync(root, { recursive: true });
    this._db = new DatabaseSync(path.join(root, 'source.sqlite'));
    // UTF-16 ordering matches the JSON store's JavaScript sort, including
    // supplementary characters. Used only as a derived index key.
    this.db.function('source_name_key', { deterministic: true }, (value) => {
      const bytes = Buffer.from(value, 'utf16le'); bytes.swap16(); return bytes;
    });
    const schema = `
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS records (
        path TEXT PRIMARY KEY,
        json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS records_logical_name ON records(source_name_key(substr(path, 1, length(path) - 5))) WHERE substr(path, -5) = '.json';
      CREATE INDEX IF NOT EXISTS capabilities_credential ON records(json_extract(json, '$.credential')) WHERE path >= 'capabilities/' AND path < 'capabilities0';
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS artifacts (
        hash TEXT PRIMARY KEY,
        bytes BLOB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        line TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS rate_limits (
        key TEXT PRIMARY KEY,
        count INTEGER NOT NULL,
        reset_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS rate_limits_expiry ON rate_limits(reset_at);
    `;
    for (let attempt = 0; ; attempt += 1) {
      try {
        this.db.exec(schema);
        break;
      } catch (error) {
        const locked = error?.code === 'ERR_SQLITE_ERROR' && /database is locked|SQLITE_BUSY/i.test(String(error.message || error));
        if (!locked || attempt >= 8) throw error;
        sleepSync(Math.min(500, 25 * (2 ** attempt)));
      }
    }
  }

  // --- JSON records -------------------------------------------------------
  readJson(relPath) {
    const row = this.db.prepare('SELECT json FROM records WHERE path = ?').get(relPath);
    return row ? JSON.parse(row.json) : null;
  }

  // One bounded query and connection admission for a hydration batch. Keep
  // caller order and omit missing records, matching the PostgreSQL contract.
  async readJsonManyAsync(relPaths) {
    if (!Array.isArray(relPaths) || relPaths.length > 1000) throw new Error('bulk record read must contain 0-1000 paths');
    const paths = [...new Set(relPaths.map((relPath) => {
      if (typeof relPath !== 'string' || !relPath || relPath.length > 1000) throw new Error('record path is invalid');
      return relPath;
    }))];
    if (!paths.length) return [];
    return this._withConnection(() => this.db.prepare(`
      SELECT records.path, records.json FROM json_each(?) AS requested
      JOIN records ON records.path = requested.value
      ORDER BY CAST(requested.key AS INTEGER)
    `).all(JSON.stringify(paths)).map((row) => ({ path: row.path, json: JSON.parse(row.json) })));
  }

  async findRepositoryAsync(orgId, projectId, repoRef) {
    if (typeof repoRef !== 'string') return null;
    const project = `orgs/${orgId}/projects/${projectId}`;
    // The project inventory is authoritative, including its order when a
    // name is duplicated or collides with a later repository's ID.
    return this._withConnection(() => {
      const row = this.db.prepare(`
        SELECT repo.json FROM records AS project
        CROSS JOIN json_each(project.json, '$.repositories') AS member
        CROSS JOIN records AS repo
        WHERE project.path = ?
          AND repo.path = ? || member.value || '.json'
          AND (json_extract(repo.json, '$.id') = ? OR json_extract(repo.json, '$.name') = ?)
        ORDER BY member.key LIMIT 1
      `).get(`${project}/project.json`, `${project}/repos/`, repoRef, repoRef);
      return row ? JSON.parse(row.json) : null;
    });
  }

  writeJson(relPath, obj) {
    this.db.prepare(upsertRecord).run(relPath, JSON.stringify(obj, null, 2));
  }

  async writeJsonManyAsync(entries) {
    if (!Array.isArray(entries) || entries.length < 1 || entries.length > 1000) {
      throw new Error('bulk record write must contain 1-1000 entries');
    }
    for (const entry of entries) {
      if (!entry || typeof entry.relPath !== 'string' || !entry.relPath || entry.relPath.length > 1000) {
        throw new Error('record path is invalid');
      }
    }
    return this.transactionAsync(() => {
      const stmt = this.db.prepare(upsertRecord);
      // Execute in caller order so repeated paths keep the last value.
      for (const { relPath, obj } of entries) stmt.run(relPath, JSON.stringify(obj, null, 2));
    });
  }

  // List the direct children (record ids, without ".json") of a logical
  // directory. Mirrors the JSON store's readdir of a directory.
  listJson(dirRel, { cursor, limit, includeDirs = false } = {}) {
    const prefix = dirRel.endsWith('/') ? dirRel : `${dirRel}/`;
    if (!includeDirs) {
      const key = 'source_name_key(substr(path, 1, length(path) - 5))';
      const normalized = prefix.slice(0, -1);
      const rows = this.db.prepare(`SELECT substr(path, ?, length(path) - ? - 5) AS name FROM records
        WHERE substr(path, -5) = '.json'
          AND ${key} >= source_name_key(?) AND ${key} < source_name_key(?)
          AND instr(substr(path, ?), '/') = 0
          ${cursor ? `AND ${key} > source_name_key(?)` : ''}
        ORDER BY ${key} ${Number.isInteger(limit) && limit > 0 ? `LIMIT ${Math.min(limit, 1001)}` : ''}`)
        .all([...prefix].length + 1, [...prefix].length, prefix, `${normalized}0`, [...prefix].length + 1, ...(cursor ? [prefix + cursor] : []));
      return rows.map((row) => row.name).filter(Boolean);
    }
    // Project/organization pages need direct names, not every descendant path
    // materialized in JavaScript. Deduplicate and page inside SQLite.
    const rows = this.db.prepare(`WITH children AS (
      SELECT substr(path, ?) AS rest FROM records WHERE path >= ? AND path < ?
    ), names AS (
      SELECT DISTINCT CASE WHEN instr(rest, '/') > 0 THEN substr(rest, 1, instr(rest, '/') - 1)
        WHEN substr(rest, -5) = '.json' THEN substr(rest, 1, length(rest) - 5) END AS name
      FROM children
    ) SELECT name FROM names WHERE name IS NOT NULL AND name != ''
      ${cursor ? "AND source_name_key(COALESCE(name, '')) > source_name_key(?)" : ''}
      ORDER BY source_name_key(COALESCE(name, ''))
      ${Number.isInteger(limit) && limit > 0 ? `LIMIT ${Math.min(limit, 1001)}` : ''}`)
      .all([...prefix].length + 1, prefix, `${prefix.slice(0, -1)}0`, ...(cursor ? [cursor] : []));
    return rows.map((row) => row.name);
  }

  getCapabilityByCredential(credential) {
    const row = this.db.prepare(`SELECT json FROM records WHERE path >= 'capabilities/' AND path < 'capabilities0' AND json_extract(json, '$.credential') = ? LIMIT 1`).get(credential);
    return row ? JSON.parse(row.json) : null;
  }

  async getCapabilityByCredentialAsync(credential) { return this._withConnection(() => this.getCapabilityByCredential(credential)); }

  // --- metadata counters --------------------------------------------------
  getMeta(key) {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return row ? JSON.parse(row.value) : undefined;
  }

  setMeta(key, value) {
    this.db
      .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value));
  }

  // Atomic counter allocation for concurrent API writers.
  nextId(kind, prefix) {
    const key = `counter:${kind}`;
    const row = this.db.prepare(`
      INSERT INTO meta (key, value) VALUES (?, '1')
      ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(meta.value AS INTEGER) + 1 AS TEXT)
      RETURNING value
    `).get(key);
    return `${prefix}${Number(row.value)}`;
  }

  allowRateLimit(key, limit, windowMs, now = Date.now(), cost = 1) {
    const safeCost = Math.min(1000, Math.max(1, Math.trunc(cost)));
    if (++this._rateLimitOps % 1000 === 0) {
      this.db.prepare('DELETE FROM rate_limits WHERE key IN (SELECT key FROM rate_limits WHERE reset_at <= ? ORDER BY reset_at LIMIT 1000)').run(now);
    }
    const row = this.db.prepare(`
      INSERT INTO rate_limits (key, count, reset_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        count = CASE WHEN ? >= rate_limits.reset_at THEN ? ELSE rate_limits.count + ? END,
        reset_at = CASE WHEN ? >= rate_limits.reset_at THEN ? ELSE rate_limits.reset_at END
      RETURNING count
    `).get(key, safeCost, now + windowMs, now, safeCost, safeCost, now, now + windowMs);
    return Number(row.count) <= limit;
  }

  // --- content-addressed artifacts ----------------------------------------
  putArtifact(bytes) {
    const hash = createHash('sha256').update(bytes).digest('hex');
    const rel = path.join('artifacts', hash.slice(0, 2), hash);
    this.db.prepare('INSERT OR IGNORE INTO artifacts (hash, bytes) VALUES (?, ?)').run(hash, bytes);
    return { hash, rel };
  }

  getArtifact(hash) {
    const row = this.db.prepare('SELECT bytes FROM artifacts WHERE hash = ?').get(hash);
    return row ? Buffer.from(row.bytes) : null;
  }

  // --- append-only audit log ----------------------------------------------
  audit(entry) {
    const line = JSON.stringify({ at: new Date().toISOString(), ...entry });
    this.db.prepare('INSERT INTO audit (line) VALUES (?)').run(line);
  }

  readAudit() {
    return this.db
      .prepare('SELECT line FROM audit ORDER BY seq')
      .all()
      .map((r) => JSON.parse(r.line));
  }

  // All public database methods pass through this accessor. An unrelated
  // synchronous caller cannot join or observe an in-flight async transaction.
  get db() {
    const context = this._context.getStore();
    if (context && !context.active) throw new Error('SQLite context is no longer active');
    if (this._owner && (context?.root || context) !== this._owner) {
      throw Object.assign(new Error('SQLite connection is owned by another operation; use the async API'), { code: 'SQLITE_TRANSACTION_BUSY' });
    }
    return this._db;
  }

  async _withConnection(fn) {
    const parent = this._context.getStore();
    if (parent) {
      if (!parent.active) throw new Error('SQLite context is no longer active');
      if (parent.mode === 'sync') throw new Error('synchronous SQLite callbacks cannot use asynchronous operations');
      return fn();
    }
    const release = await this._admission.acquire();
    if (!release) throw Object.assign(new Error('SQLite admission capacity exhausted'), { code: 'DB_ADMISSION_EXHAUSTED' });
    const context = { active: true, mode: 'async' };
    this._owner = context;
    try { return await this._context.run(context, fn); }
    finally { context.active = false; this._owner = null; release(); }
  }

  _syncCallback(fn) {
    if (types.isAsyncFunction(fn)) throw new Error('SQLite transaction requires a synchronous callback; use transactionAsync');
    const parent = this._context.getStore();
    const context = { active: true, mode: 'sync', root: parent?.root || parent };
    try {
      return this._context.run(context, () => {
        const result = fn();
        if (result && typeof result.then === 'function') {
          // Observe the rejected misuse; its inherited context expires below,
          // preventing continuations from writing after rollback.
          Promise.resolve(result).catch(() => {});
          throw new Error('SQLite transaction requires a synchronous callback; use transactionAsync');
        }
        return result;
      });
    } finally { context.active = false; }
  }

  transaction(fn) {
    const db = this.db; // Validate ownership even for nested transactions.
    if (this._txDepth) return this._syncCallback(fn);
    const run = () => {
      let begun = false;
      try {
        db.exec('BEGIN IMMEDIATE'); begun = true; this._txDepth = 1;
        const result = this._syncCallback(fn);
        db.exec('COMMIT'); return result;
      } catch (error) {
        if (begun) db.exec('ROLLBACK');
        throw error;
      } finally { this._txDepth = 0; }
    };
    if (this._context.getStore()) return run();
    const context = { active: true, mode: 'sync' };
    this._owner = context;
    try { return this._context.run(context, run); }
    finally { context.active = false; this._owner = null; }
  }

  async transactionAsync(fn) {
    return this._withConnection(async () => {
      if (this._txDepth) return fn();
      const db = this.db;
      let begun = false;
      try {
        // Never spend the synchronous busy timeout blocking a different async
        // connection's owning callback. Retry only lock acquisition, not work.
        const deadline = performance.now() + 5000;
        for (;;) {
          let busy;
          db.exec('PRAGMA busy_timeout = 0');
          try { db.exec('BEGIN IMMEDIATE'); begun = true; }
          catch (error) {
            if (error?.code !== 'ERR_SQLITE_ERROR' || !/database is locked|SQLITE_BUSY/i.test(error.message)) throw error;
            busy = error;
          } finally { db.exec('PRAGMA busy_timeout = 5000'); }
          if (begun) break;
          if (performance.now() >= deadline) throw busy;
          await delay(10);
        }
        this._txDepth = 1;
        const result = await fn();
        db.exec('COMMIT'); return result;
      } catch (error) {
        if (begun) db.exec('ROLLBACK');
        throw error;
      } finally { this._txDepth = 0; }
    });
  }

  readJsonAsync(...args) { return this._withConnection(() => this.readJson(...args)); }
  listJsonAsync(...args) { return this._withConnection(() => this.listJson(...args)); }
  getMetaAsync(...args) { return this._withConnection(() => this.getMeta(...args)); }
  getArtifactAsync(...args) { return this._withConnection(() => this.getArtifact(...args)); }
  readAuditAsync(...args) { return this._withConnection(() => this.readAudit(...args)); }
  writeJsonAsync(...args) { return this.transactionAsync(() => this.writeJson(...args)); }
  setMetaAsync(...args) { return this.transactionAsync(() => this.setMeta(...args)); }
  nextIdAsync(...args) { return this.transactionAsync(() => this.nextId(...args)); }
  putArtifactAsync(...args) { return this.transactionAsync(() => this.putArtifact(...args)); }
  auditAsync(...args) { return this.transactionAsync(() => this.audit(...args)); }
  allowRateLimitAsync(...args) { return this.transactionAsync(() => this.allowRateLimit(...args)); }
}

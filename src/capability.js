import { readJsonBatch } from './store-batch.js';
// Source — capability issuance and verification.
//
// A capability is a bounded grant of authority. The credential is an opaque
// random reference; authorization is enforced server-side against the grant
// record (scope, allowed/denied, expiry, revocation).

import { createCapability } from './domain.js';
import { nextId, nextIdAsync, randomHex } from './ids.js';
import { createHash } from 'node:crypto';

function hashCredential(credential) {
  return createHash('sha256').update(credential, 'utf8').digest('hex');
}

// Missing or malformed persisted expiry must never create a timeless grant.
export function isExpired(expiresAt, now = Date.now()) {
  const expiry = typeof expiresAt === 'string' ? Date.parse(expiresAt) : NaN;
  return !Number.isFinite(expiry) || expiry <= now;
}

export class CapabilityService {
  constructor(store) {
    this.store = store;
    this._generation = 0;
    this._cache = new Map();
    this._cacheAt = 0;
    this._cacheTtlMs = 5_000;
  }

  _rel(id) {
    return `capabilities/${id}.json`;
  }

  _storageCredential(credential) {
    return this.store.hashCapabilities ? hashCredential(credential) : credential;
  }

  _persisted(cap) {
    return this.store.hashCapabilities ? { ...cap, credential: hashCredential(cap.credential) } : cap;
  }

  _hydrate(cap, credential) {
    return cap && this.store.hashCapabilities ? { ...cap, credential } : cap;
  }

  // Issue a capability. Returns the grant record (including the credential).
  issue({ principalId, scope, allowed = [], denied = [], ttlMs = 4 * 60 * 60 * 1000, expiresAt: expiryLimit }) {
    const id = nextId(this.store, 'capability');
    const credential = randomHex(24);
    const expiresAt = new Date(Math.min(Date.now() + ttlMs, expiryLimit == null ? Infinity : Date.parse(expiryLimit))).toISOString();
    const cap = createCapability({ id, principalId, scope, allowed, denied, expiresAt, credential });
    this.store.writeJson(this._rel(id), this._persisted(cap));
    if (typeof this.store.getCapabilityByCredential !== 'function' && typeof this.store.getCapabilityByCredentialAsync !== 'function') this._cache.set(credential, cap);
    this._generation += 1; this._cacheAt = 0;
    return cap;
  }

  async issueAsync({ principalId, scope, allowed = [], denied = [], ttlMs = 4 * 60 * 60 * 1000, expiresAt: expiryLimit }) {
    const id = await nextIdAsync(this.store, 'capability');
    const credential = randomHex(24);
    const expiresAt = new Date(Math.min(Date.now() + ttlMs, expiryLimit == null ? Infinity : Date.parse(expiryLimit))).toISOString();
    const cap = createCapability({ id, principalId, scope, allowed, denied, expiresAt, credential });
    if (typeof this.store.writeJsonAsync === 'function') await this.store.writeJsonAsync(this._rel(id), this._persisted(cap));
    else this.store.writeJson(this._rel(id), this._persisted(cap));
    if (typeof this.store.getCapabilityByCredential !== 'function' && typeof this.store.getCapabilityByCredentialAsync !== 'function') this._cache.set(credential, cap);
    this._generation += 1; this._cacheAt = 0;
    return cap;
  }

  // Look up a grant by credential. Returns null if unknown.
  lookup(credential) {
    if (!credential) return null;
    if (typeof this.store.getCapabilityByCredential === 'function') {
      return this._hydrate(this.store.getCapabilityByCredential(this._storageCredential(credential)), credential);
    }

    this._refreshCache();
    const cached = this._cache.get(credential);
    if (cached) return cached;
    return null;
  }

  async lookupAsync(credential) {
    if (!credential) return null;
    if (typeof this.store.getCapabilityByCredentialAsync === 'function') {
      const storeLookup = await this.store.getCapabilityByCredentialAsync(this._storageCredential(credential));
      if (storeLookup) {
        return this._hydrate(storeLookup, credential);
      }
      return null;
    }
    if (typeof this.store.getCapabilityByCredential === 'function') return this.lookup(credential);
    const generation = this._generation; const started = Date.now();
    if (Date.now() - this._cacheAt >= this._cacheTtlMs) {
      if (!this._refreshPending) {
        this._refreshPending = (async () => {
          const ids = this.store.listJsonAsync ? await this.store.listJsonAsync('capabilities') : this.store.listJson('capabilities');
          const next = new Map();
          for (const cap of await readJsonBatch(this.store, ids.map((id) => this._rel(id)))) {
            if (cap?.credential) next.set(cap.credential, cap);
          }
          // A local issue/revoke during the scan invalidates its snapshot.
          if (generation !== this._generation) return;
          this._cache = next; this._cacheAt = started;
        })().finally(() => { this._refreshPending = null; });
      }
      await this._refreshPending;
      if (generation !== this._generation || this._cacheAt === 0) return this.lookupAsync(credential);
    }
    return this._cache.get(credential) || null;
  }

  _refreshCache() {
    const now = Date.now();
    if (this._cache.size > 0 && now - this._cacheAt < this._cacheTtlMs) return;

    const next = new Map();
    const ids = this.store.listJson('capabilities');
    for (const id of ids) {
      const cap = this.store.readJson(this._rel(id));
      if (cap && cap.credential) next.set(cap.credential, cap);
    }
    this._cache = next;
    this._cacheAt = now;
  }

  // Verify a credential authorizes an action. Returns {ok, reason, cap}.
  authorize(credential, action) {
    if (!credential) return { ok: false, reason: 'missing credential' };
    const cap = this.lookup(credential);
    if (!cap) return { ok: false, reason: 'unknown credential' };
    if (cap.revoked) return { ok: false, reason: 'revoked' };
    if (isExpired(cap.expiresAt)) {
      return { ok: false, reason: 'expired' };
    }
    if (cap.denied && cap.denied.includes(action)) {
      return { ok: false, reason: `denied: ${action}` };
    }
    if (cap.allowed && cap.allowed.length > 0 && !cap.allowed.includes(action)) {
      return { ok: false, reason: `not allowed: ${action}` };
    }
    return { ok: true, reason: 'authorized', cap };
  }

  async authorizeAsync(credential, action) {
    if (!credential) return { ok: false, reason: 'missing credential' };
    const cap = await this.lookupAsync(credential);
    if (!cap) return { ok: false, reason: 'unknown credential' };
    if (cap.revoked) return { ok: false, reason: 'revoked' };
    if (isExpired(cap.expiresAt)) return { ok: false, reason: 'expired' };
    if (cap.denied && cap.denied.includes(action)) return { ok: false, reason: `denied: ${action}` };
    if (cap.allowed && cap.allowed.length > 0 && !cap.allowed.includes(action)) {
      return { ok: false, reason: `not allowed: ${action}` };
    }
    return { ok: true, reason: 'authorized', cap };
  }

  revoke(id) {
    const cap = this.store.readJson(this._rel(id));
    if (!cap) return false;
    cap.revoked = true;
    this.store.writeJson(this._rel(id), cap);
    this._generation += 1;
    this._cache.delete(cap.credential);
    this._cacheAt = 0;
    return true;
  }
  async revokeAsync(id) {
    const cap = this.store.readJsonAsync ? await this.store.readJsonAsync(this._rel(id)) : this.store.readJson(this._rel(id));
    if (!cap) return false;
    cap.revoked = true;
    if (this.store.writeJsonAsync) await this.store.writeJsonAsync(this._rel(id), cap);
    else this.store.writeJson(this._rel(id), cap);
    this._generation += 1;
    this._cache.delete(cap.credential);
    this._cacheAt = 0;
    return true;
  }

}

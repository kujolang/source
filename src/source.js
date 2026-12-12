import { scopeCovers } from './auth.js';
import { assertJsonBudget } from './json-budget.js';
import { readJsonBatch } from './store-batch.js';
// Source — application service layer.
//
// Wires the store, git, domain, policy, and capability layers into the
// Work → Session → Change → Evidence → Decision → Canonical State lifecycle.
// This is the single source of truth for all mutations; the CLI and API are
// thin clients over it.

import path from 'node:path';
import { access } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Store } from './store.js';
import { GitRepo } from './git.js';
import { artifactsBinding, artifactsFromEnv, checkArtifactsProtection } from './integrations/artifacts.js';
import { CapabilityService, isExpired } from './capability.js';
import {
  createProject,
  createWork,
  createSession,
  createChange,
  createEvidence,
  createDecision,
  createPrincipal,
  transitionWork,
  transitionChange,
  decisionToChangeState,
} from './domain.js';
import { defaultPolicy, evaluateEvidence, interpret, canApprove } from './policy.js';
import { nextId, nextIdAsync, randomHex } from './ids.js';
import { normalizeEvalSummary, normalizeEvalManifest, normalizeEvalRun, readEvalArtifacts } from './integrations/kujo.js';
import { scanSecrets } from './scan.js';
import { IntegrationPlanner, digest } from './integration-planner.js';
import { IntegrationBroker } from './integration-broker.js';
import { VerificationDispatcher } from './verification-dispatcher.js';
import { JobQueue, workflowJobKey } from './job-queue.js';
import { MAX_WORKFLOW_YAML_BYTES, translateGitHubActions } from './integrations/github-actions.js';
import { KeyedSemaphore, Semaphore, mapConcurrent } from './concurrency.js';

const DEFAULT_HUMAN_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_HUMAN_SESSION_ACTIONS = ['read_source', 'read_context', 'accept_change'];
const MAX_CHANGE_REPOSITORIES = 1_000;
const MAX_CHANGE_EVIDENCE = 1_000;
const MAX_CHANGE_DECISIONS = 1_000;
const MAX_PROJECT_REPOSITORIES = 10_000;
const scryptAsync = promisify(scrypt);

export class Source {
  // `store` is optional; defaults to the JSON-file store. Pass a SqliteStore
  // (see sqlite-store.js) for ACID transactions across records.
  constructor(dataRoot, { store, artifacts = artifactsFromEnv(), gitRoot = process.env.SOURCE_GIT_ROOT || dataRoot, maxArtifactBytes = 64 * 1024 * 1024, canonicalRepoConcurrency = 8, canonicalConcurrency = 8, canonicalQueue = 256, maxIntegrationProposals = Number(process.env.SOURCE_MAX_INTEGRATION_PROPOSALS ?? 100) } = {}) {
    if (!Number.isSafeInteger(maxIntegrationProposals) || maxIntegrationProposals < 1 || maxIntegrationProposals > 1000) throw new Error('maxIntegrationProposals must be an integer from 1 to 1000');
    this.maxIntegrationProposals = maxIntegrationProposals;
    this.dataRoot = dataRoot;
    this.artifacts = artifacts;
    this.gitRoot = gitRoot;
    if (!Number.isFinite(Number(maxArtifactBytes))) throw new Error('maxArtifactBytes must be finite');
    this.maxArtifactBytes = Math.min(512 * 1024 * 1024, Math.max(1, Math.trunc(maxArtifactBytes)));
    this.store = store ?? new Store(dataRoot);
    this.capabilities = new CapabilityService(this.store);
    this.jobs = new JobQueue(this.store);
    this.integration = new IntegrationBroker(this);
    this.verification = new VerificationDispatcher(this);
    this.canonicalLocks = new KeyedSemaphore({ capacity: 1, queue: 256, maxKeys: 100_000 });
    this.projectMutationContext = new AsyncLocalStorage();
    const requestedCanonicalConcurrency = Number(canonicalRepoConcurrency);
    this.canonicalRepoConcurrency = Number.isFinite(requestedCanonicalConcurrency)
      ? Math.min(64, Math.max(1, Math.trunc(requestedCanonicalConcurrency)))
      : 8;
    const requestedCanonicalGlobal = Number(canonicalConcurrency);
    const boundedCanonicalGlobal = Number.isFinite(requestedCanonicalGlobal)
      ? Math.min(64, Math.max(1, Math.trunc(requestedCanonicalGlobal)))
      : 8;
    this.canonicalGlobalSlots = new Semaphore({ capacity: boundedCanonicalGlobal, queue: Math.min(10_000, Math.max(0, Math.trunc(Number(canonicalQueue) || 256))) });
  }

  _artifactBytes(artifact) {
    const bytes = Buffer.isBuffer(artifact) ? artifact : Buffer.from(String(artifact), 'utf8');
    if (bytes.length > this.maxArtifactBytes) throw new Error(`evidence artifact exceeds ${this.maxArtifactBytes} byte limit`);
    return bytes;
  }

  _asyncWrite(rel, value) {
    return typeof this.store.writeJsonAsync === 'function' ? this.store.writeJsonAsync(rel, value) : this.store.writeJson(rel, value);
  }

  _asyncWriteMany(entries) {
    if (typeof this.store.writeJsonManyAsync === 'function') return this.store.writeJsonManyAsync(entries.map(([relPath, obj]) => ({ relPath, obj })));
    return this._asyncTransaction(() => Promise.all(entries.map(([relPath, obj]) => this._asyncWrite(relPath, obj))));
  }

  _asyncAudit(entry) {
    return typeof this.store.auditAsync === 'function' ? this.store.auditAsync(entry) : this.store.audit(entry);
  }

  _asyncTransaction(fn) {
    return typeof this.store.transactionAsync === 'function' ? this.store.transactionAsync(fn) : fn();
  }

  async _projectMutationAsync(orgId, projectId, mutate) {
    const parent = this.projectMutationContext.getStore();
    if (parent) {
      if (!parent.active) throw new Error('project mutation context is no longer active');
      if (parent.orgId !== orgId || parent.projectId !== projectId) throw new Error('nested project mutation must remain in the same project');
      // Composite service operations call their mutation steps sequentially.
      // Independent requests have independent async contexts and still contend
      // on the local admission gate and the database's project row lock.
      return mutate();
    }
    const release = await this.canonicalLocks.acquire(`${orgId}:${projectId}`);
    if (!release) {
      const error = new Error('project mutation admission exhausted');
      error.code = 'CANONICAL_ADMISSION_EXHAUSTED';
      throw error;
    }
    try {
      return await this._asyncTransaction(async () => {
        if (typeof this.store.lockProjectAsync === 'function') await this.store.lockProjectAsync(orgId, projectId);
        const context = { orgId, projectId, active: true };
        try { return await this.projectMutationContext.run(context, mutate); }
        finally { context.active = false; }
      });
    } finally { release(); }
  }

  // --- path helpers -----------------------------------------------------
  _orgRel(orgId) {
    return `orgs/${orgId}`;
  }
  _projectRel(orgId, projectId) {
    return `orgs/${orgId}/projects/${projectId}`;
  }
  _repoPath(orgId, projectId, repoId) {
    return path.join(this.gitRoot, this._projectRel(orgId, projectId), 'repos', `${repoId}.git`);
  }

  // --- instance / org / project ----------------------------------------
  initInstance({ name, hosted = false, domains = [] }) {
    if (this.store.readJson('instance.json')) {
      throw new Error('instance already initialized');
    }
    const instance = {
      id: 'instance',
      name,
      hosted,
      domains,
      apiVersion: '1',
      createdAt: new Date().toISOString(),
    };
    this.store.writeJson('instance.json', instance);
    this.store.audit({ event: 'instance.init', name });
    return instance;
  }

  getInstance() {
    return this.store.readJson('instance.json');
  }

  async checkHealthAsync() {
    if (typeof this.store.checkHealthAsync === 'function') await this.store.checkHealthAsync();
    await access(this.dataRoot, fsConstants.R_OK | fsConstants.W_OK);
    await access(this.gitRoot, fsConstants.R_OK | fsConstants.W_OK);
    return true;
  }

  async getInstanceAsync() {
    return typeof this.store.readJsonAsync === 'function' ? this.store.readJsonAsync('instance.json') : this.getInstance();
  }

  createOrg({ name, slug }) {
    const orgId = nextId(this.store, 'org');
    const org = { id: orgId, name, slug, visibility: 'private', createdAt: new Date().toISOString() };
    this.store.writeJson(`${this._orgRel(orgId)}/org.json`, org);
    this.store.audit({ event: 'org.create', orgId, name });
    return org;
  }

  async createOrgAsync({ name, slug }) {
    const id = await nextIdAsync(this.store, 'org');
    const org = { id, name, slug, visibility: 'private', createdAt: new Date().toISOString() };
    const write = typeof this.store.writeJsonAsync === 'function'
      ? (rel, value) => this.store.writeJsonAsync(rel, value)
      : (rel, value) => this.store.writeJson(rel, value);
    const audit = typeof this.store.auditAsync === 'function'
      ? (entry) => this.store.auditAsync(entry)
      : (entry) => this.store.audit(entry);
    const tx = typeof this.store.transactionAsync === 'function'
      ? (fn) => this.store.transactionAsync(fn)
      : (fn) => fn();
    await tx(async () => {
      await write(`${this._orgRel(id)}/org.json`, org);
      await audit({ event: 'org.create', orgId: id, name });
    });
    return org;
  }

  getOrg(orgId) {
    return this.store.readJson(`${this._orgRel(orgId)}/org.json`);
  }

  async getOrgAsync(orgId) {
    const rel = `${this._orgRel(orgId)}/org.json`;
    return typeof this.store.readJsonAsync === 'function' ? this.store.readJsonAsync(rel) : this.getOrg(orgId);
  }

  _orgMemberRel(orgId, principalId) {
    return `${this._orgRel(orgId)}/members/${principalId}.json`;
  }

  addOrgMember({ orgId, principalId, role = 'member' }) {
    if (!['member', 'maintainer', 'admin'].includes(role)) throw new Error(`invalid organization role: ${role}`);
    if (!this.getOrg(orgId)) throw new Error(`org not found: ${orgId}`);
    if (!this.getPrincipal(principalId)) throw new Error(`principal not found: ${principalId}`);
    const membership = { orgId, principalId, role, createdAt: new Date().toISOString() };
    this.store.writeJson(this._orgMemberRel(orgId, principalId), membership);
    this.store.audit({ event: 'org.member.add', orgId, principalId, role });
    return membership;
  }

  async addOrgMemberAsync({ orgId, principalId, role = 'member' }) {
    if (!['member', 'maintainer', 'admin'].includes(role)) throw new Error(`invalid organization role: ${role}`);
    if (!(await this.getOrgAsync(orgId))) throw new Error(`org not found: ${orgId}`);
    if (!(await this.getPrincipalAsync(principalId))) throw new Error(`principal not found: ${principalId}`);
    const membership = { orgId, principalId, role, createdAt: new Date().toISOString() };
    await this._asyncTransaction(async () => {
      await this._asyncWrite(this._orgMemberRel(orgId, principalId), membership);
      await this._asyncAudit({ event: 'org.member.add', orgId, principalId, role });
    });
    return membership;
  }

  getOrgMembership(orgId, principalId) {
    return this.store.readJson(this._orgMemberRel(orgId, principalId));
  }

  async getOrgMembershipAsync(orgId, principalId) {
    const rel = this._orgMemberRel(orgId, principalId);
    return typeof this.store.readJsonAsync === 'function' ? this.store.readJsonAsync(rel) : this.getOrgMembership(orgId, principalId);
  }

  async listOrgMembersAsync(orgId, { limit = 1_000 } = {}) {
    const rel = `${this._orgRel(orgId)}/members`;
    const ids = typeof this.store.listJsonAsync === 'function'
      ? await this.store.listJsonAsync(rel, { limit })
      : this.store.listJson(rel, { limit });
    return (await readJsonBatch(this.store, ids.map((id) => this._orgMemberRel(orgId, id)))).filter(Boolean);
  }

  listOrgs({ cursor, limit } = {}) {
    const ids = this.store.listJson('orgs', { cursor, limit, includeDirs: true });
    return ids.map((id) => this.getOrg(id)).filter(Boolean);
  }

  async listOrgsAsync({ cursor, limit } = {}) {
    const ids = typeof this.store.listJsonAsync === 'function'
      ? await this.store.listJsonAsync('orgs', { cursor, limit, includeDirs: true })
      : this.store.listJson('orgs', { cursor, limit, includeDirs: true });
    return (await readJsonBatch(this.store, ids.map((id) => `orgs/${id}/org.json`))).filter(Boolean);
  }

  createProject({ orgId, slug, name, description = '', visibility = 'private' }) {
    const id = nextId(this.store, 'project');
    const project = createProject({ id, slug, name, description, visibility, ownerOrg: orgId });
    const rel = this._projectRel(orgId, id);
    this.store.transaction(() => {
      this.store.writeJson(`${rel}/project.json`, project);
      this.store.writeJson(`${rel}/policy.json`, defaultPolicy());
    });
    this.store.audit({ event: 'project.create', orgId, projectId: id, name });
    return project;
  }

  async createProjectAsync({ orgId, slug, name, description = '', visibility = 'private' }) {
    const id = await nextIdAsync(this.store, 'project');
    const project = createProject({ id, slug, name, description, visibility, ownerOrg: orgId });
    const rel = this._projectRel(orgId, id);
    await this._asyncTransaction(async () => {
      await this._asyncWriteMany([
        [`${rel}/project.json`, project],
        [`${rel}/policy.json`, defaultPolicy()],
      ]);
      await this._asyncAudit({ event: 'project.create', orgId, projectId: id, name });
    });
    return project;
  }

  getProject(orgId, projectId) {
    return this.store.readJson(`${this._projectRel(orgId, projectId)}/project.json`);
  }

  async getProjectAsync(orgId, projectId) {
    const rel = `${this._projectRel(orgId, projectId)}/project.json`;
    return typeof this.store.readJsonAsync === 'function' ? this.store.readJsonAsync(rel) : this.getProject(orgId, projectId);
  }

  async updateProjectAsync({ orgId, projectId, name, description = '', visibility = 'private' }) {
    return this._projectMutationAsync(orgId, projectId, async () => {
      if (!['private', 'public'].includes(visibility)) throw new Error('invalid project visibility');
      const project = await this.getProjectAsync(orgId, projectId);
      if (!project) throw new Error(`project not found: ${projectId}`);
      project.name = String(name || project.name).slice(0, 200);
      project.description = String(description || '').slice(0, 10_000);
      project.visibility = visibility;
      if (Array.isArray(project.repositories)) {
        const rel = `${this._projectRel(orgId, projectId)}/repos`;
        const repos = (await readJsonBatch(this.store, project.repositories.map(id => `${rel}/${id}.json`))).filter(Boolean);
        for (let offset = 0; offset < repos.length; offset += 1000) {
          const entries = repos.slice(offset, offset + 1000).map(repo => [`${rel}/${repo.id}.json`, { ...repo, visibility }]);
          if (typeof this.store.writeJsonManyAsync === 'function') await this._asyncWriteMany(entries);
          else await mapConcurrent(entries, 32, ([recordPath, value]) => this._asyncWrite(recordPath, value));
        }
      }
      await this._asyncWrite(`${this._projectRel(orgId, projectId)}/project.json`, project);
      await this._asyncAudit({ event: 'project.update', orgId, projectId, visibility });
      return project;
    });
  }

  listProjects(orgId, { cursor, limit } = {}) {
    const ids = this.store.listJson(`${this._orgRel(orgId)}/projects`, { cursor, limit, includeDirs: true });
    return ids.map((id) => this.getProject(orgId, id)).filter(Boolean);
  }

  async listProjectsAsync(orgId, { cursor, limit } = {}) {
    const rel = `${this._orgRel(orgId)}/projects`;
    const ids = typeof this.store.listJsonAsync === 'function'
      ? await this.store.listJsonAsync(rel, { cursor, limit, includeDirs: true })
      : this.store.listJson(rel, { cursor, limit, includeDirs: true });
    return (await readJsonBatch(this.store, ids.map((id) => `${rel}/${id}/project.json`))).filter(Boolean);
  }

  // --- repository -------------------------------------------------------
  createRepository({ orgId, projectId, name, defaultBranch = 'main' }) {
    const project = this.getProject(orgId, projectId);
    if (!project) throw new Error(`project not found: ${projectId}`);
    if (!Array.isArray(project.repositories) || project.repositories.length >= MAX_PROJECT_REPOSITORIES) throw new Error('project repository limit exceeded');
    const id = nextId(this.store, 'repository');
    const repo = {
      id,
      projectId,
      name,
      defaultBranch,
      barePath: this._repoPath(orgId, projectId, id),
      visibility: project.visibility,
      createdAt: new Date().toISOString(),
    };
    const git = new GitRepo(repo.barePath);
    git.init(defaultBranch);
    project.repositories.push(id);
    this.store.transaction(() => {
      this.store.writeJson(`${this._projectRel(orgId, projectId)}/project.json`, project);
      this.store.writeJson(`${this._projectRel(orgId, projectId)}/repos/${id}.json`, repo);
    });
    this.store.audit({ event: 'repository.create', orgId, projectId, repoId: id, name });
    return repo;
  }

  async createRepositoryAsync({ orgId, projectId, name, defaultBranch = 'main' }) {
    return this._projectMutationAsync(orgId, projectId, async () => {
      const project = await this.getProjectAsync(orgId, projectId);
      if (!project) throw new Error(`project not found: ${projectId}`);
      if (!Array.isArray(project.repositories) || project.repositories.length >= MAX_PROJECT_REPOSITORIES) throw new Error('project repository limit exceeded');
      const id = await nextIdAsync(this.store, 'repository');
      const repo = { id, projectId, name, defaultBranch, barePath: this._repoPath(orgId, projectId, id), visibility: project.visibility, createdAt: new Date().toISOString() };
      new GitRepo(repo.barePath).init(defaultBranch);
      project.repositories.push(id);
      await this._asyncTransaction(async () => {
        await this._asyncWrite(`${this._projectRel(orgId, projectId)}/project.json`, project);
        await this._asyncWrite(`${this._projectRel(orgId, projectId)}/repos/${id}.json`, repo);
      });
      await this._asyncAudit({ event: 'repository.create', orgId, projectId, repoId: id, name });
      return repo;
    });
  }

  getRepository(orgId, projectId, repoId) {
    return this._repositoryAtRoot(orgId, projectId, this.store.readJson(`${this._projectRel(orgId, projectId)}/repos/${repoId}.json`));
  }

  _repositoryAtRoot(orgId, projectId, repo) {
    if (!repo) return repo;
    if (![orgId, projectId, repo.id].every(id => typeof id === 'string' && /^[A-Za-z0-9_-]+$/.test(id))) throw new Error('invalid repository location identity');
    // Stored absolute paths describe the creating host, not authority to access
    // that host after restore/failover. All readers use this instance's Git root.
    return { ...repo, barePath: this._repoPath(orgId, projectId, repo.id) };
  }

  async getRepositoryAsync(orgId, projectId, repoId) {
    const rel = `${this._projectRel(orgId, projectId)}/repos/${repoId}.json`;
    const repo = typeof this.store.readJsonAsync === 'function' ? await this.store.readJsonAsync(rel) : this.store.readJson(rel);
    return this._repositoryAtRoot(orgId, projectId, repo);
  }

  async getRepositoriesAsync(orgId, projectId, repoIds) {
    if (typeof this.store.readJsonManyAsync !== 'function') {
      return mapConcurrent(repoIds, 32, (id) => this.getRepositoryAsync(orgId, projectId, id));
    }
    const rel = `${this._projectRel(orgId, projectId)}/repos`;
    const rows = await readJsonBatch(this.store, repoIds.map((id) => `${rel}/${id}.json`));
    return rows.map((repo) => this._repositoryAtRoot(orgId, projectId, repo));
  }

  async updateRepositoryAsync({ orgId, projectId, repoId, name, defaultBranch }) {
    return this._projectMutationAsync(orgId, projectId, async () => {
      const repo = await this.getRepositoryAsync(orgId, projectId, repoId);
      if (!repo) throw new Error(`repository not found: ${repoId}`);
      if (name != null && !/^[A-Za-z0-9._-]{1,120}$/.test(String(name))) throw new Error('invalid repository name');
      if (defaultBranch != null && repo.integrationPolicy) throw new Error('protected integration default branch requires an operator migration');
      if (defaultBranch != null && (repo.artifacts || artifactsBinding(new GitRepo(repo.barePath)))) throw new Error('bound Artifacts default branch is immutable');
      if (defaultBranch != null && !/^[A-Za-z0-9._/-]{1,200}$/.test(String(defaultBranch))) throw new Error('invalid default branch');
      const updated = { ...repo, ...(name == null ? {} : { name: String(name) }), ...(defaultBranch == null ? {} : { defaultBranch: String(defaultBranch) }) };
      await this._asyncWrite(`${this._projectRel(orgId, projectId)}/repos/${repoId}.json`, updated);
      await this._asyncAudit({ event: 'repository.update', orgId, projectId, repoId });
      return updated;
    });
  }

  async bindArtifactsRepositoryAsync({ orgId, projectId, repoId, name, createRemote = false }) {
    return this._projectMutationAsync(orgId, projectId, async () => {
      if (!this.artifacts) throw new Error('Artifacts Worker configuration required');
      const repository = await this.getRepositoryAsync(orgId, projectId, repoId);
      if (!repository) throw new Error('repository not found');
      if (repository.artifacts && repository.artifacts.name !== name) throw new Error('repository already bound to a different Artifacts repository');
      const binding = await this.artifacts.bind(new GitRepo(repository.barePath), name, { createRemote, expectedBinding: repository.artifacts });
      await this._asyncWrite(`${this._projectRel(orgId, projectId)}/repos/${repoId}.json`, { ...repository, artifacts: binding });
      await this._asyncAudit({ event: 'repository.artifacts.bind', orgId, projectId, repoId, name });
      return binding;
    });
  }

  async getArtifactAsync(hash) {
    return typeof this.store.getArtifactAsync === 'function'
      ? this.store.getArtifactAsync(hash)
      : this.getArtifact(hash);
  }

  gitRepo(orgId, projectId, repoId) {
    return this._gitRepoFor(this.getRepository(orgId, projectId, repoId), repoId);
  }

  async gitRepoAsync(orgId, projectId, repoId) {
    return this._gitRepoFor(await this.getRepositoryAsync(orgId, projectId, repoId), repoId);
  }

  async getRepositoryGitAsync(orgId, projectId, repoId) {
    const repo = await this.getRepositoryAsync(orgId, projectId, repoId);
    return repo ? { repo, git: this._gitRepoFor(repo, repoId) } : null;
  }

  _gitRepoFor(repo, repoId) {
    if (!repo) throw new Error(`repository not found: ${repoId}`);
    const git = new GitRepo(repo.barePath);
    git.artifacts = checkArtifactsProtection(git, repo.artifacts);
    return git;
  }

  // Absolute path to the directory containing a project's bare repositories.
  // This is the GIT_PROJECT_ROOT for the smart-HTTP transport.
  reposRoot(orgId, projectId) {
    return path.join(this.gitRoot, this._projectRel(orgId, projectId), 'repos');
  }

  // Resolve a repository by id (R1) or name (main) within a project.
  resolveRepository(orgId, projectId, repoRef) {
    const project = this.getProject(orgId, projectId);
    if (!project) return null;
    for (const id of project.repositories) {
      const repo = this.getRepository(orgId, projectId, id);
      if (repo && (repo.id === repoRef || repo.name === repoRef)) return repo;
    }
    return null;
  }

  async resolveRepositoryAsync(orgId, projectId, repoRef) {
    if (typeof this.store.findRepositoryAsync === 'function') {
      return this._repositoryAtRoot(orgId, projectId, await this.store.findRepositoryAsync(orgId, projectId, repoRef));
    }
    const readJson = typeof this.store.readJsonAsync === 'function'
      ? (rel) => this.store.readJsonAsync(rel)
      : (rel) => this.store.readJson(rel);
    const project = await readJson(`${this._projectRel(orgId, projectId)}/project.json`);
    if (!project) return null;
    if (typeof this.store.readJsonManyAsync === 'function') {
      const rows = await readJsonBatch(this.store, project.repositories.map((id) => `${this._projectRel(orgId, projectId)}/repos/${id}.json`));
      return this._repositoryAtRoot(orgId, projectId, rows.find((repo) => repo && (repo.id === repoRef || repo.name === repoRef)) || null);
    }
    for (const id of project.repositories) {
      const repo = await readJson(`${this._projectRel(orgId, projectId)}/repos/${id}.json`);
      if (repo && (repo.id === repoRef || repo.name === repoRef)) return this._repositoryAtRoot(orgId, projectId, repo);
    }
    return null;
  }

  // --- principals -------------------------------------------------------
  createPrincipal({ type, name, password } = {}) {
    const id = nextId(this.store, 'principal');
    const passwordHash = type === 'human' && password ? this._hashPassword(password) : null;
    const principal = createPrincipal({ id, type, name, passwordHash });
    this.store.writeJson(`principals/${id}.json`, principal);
    this.store.audit({ event: 'principal.create', principalId: id, type, name });
    return this._publicPrincipal(principal);
  }

  async createPrincipalAsync({ type, name, password } = {}) {
    const id = await nextIdAsync(this.store, 'principal');
    const passwordHash = type === 'human' && password ? await this._hashPasswordAsync(password) : null;
    const principal = createPrincipal({ id, type, name, passwordHash });
    await this._asyncTransaction(async () => {
      await this._asyncWrite(`principals/${id}.json`, principal);
      await this._asyncAudit({ event: 'principal.create', principalId: id, type, name });
    });
    return this._publicPrincipal(principal);
  }

  _publicPrincipal(principal) {
    if (!principal) return principal;
    const { passwordHash, ...publicPrincipal } = principal;
    return publicPrincipal;
  }

  _hashPassword(password) {
    if (typeof password !== 'string' || password.length < 12) throw new Error('human password must be at least 12 characters');
    const salt = randomBytes(16);
    return `scrypt$${salt.toString('hex')}$${scryptSync(password, salt, 32).toString('hex')}`;
  }

  async _hashPasswordAsync(password) {
    if (typeof password !== 'string' || password.length < 12) throw new Error('human password must be at least 12 characters');
    const salt = randomBytes(16);
    const hash = await scryptAsync(password, salt, 32);
    return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
  }

  verifyPrincipalPassword(principalId, password) {
    const principal = this.store.readJson(`principals/${principalId}.json`);
    if (!principal?.passwordHash || typeof password !== 'string') return false;
    const [, saltHex, hashHex] = String(principal.passwordHash).split('$');
    if (!saltHex || !hashHex) return false;
    try {
      const actual = scryptSync(password, Buffer.from(saltHex, 'hex'), 32);
      const expected = Buffer.from(hashHex, 'hex');
      return actual.length === expected.length && timingSafeEqual(actual, expected);
    } catch {
      return false;
    }
  }

  async verifyPrincipalPasswordAsync(principalId, password) {
    const principal = await this.getPrincipalAsync(principalId);
    if (!principal?.passwordHash || typeof password !== 'string') return false;
    const [, saltHex, hashHex] = String(principal.passwordHash).split('$');
    if (!saltHex || !hashHex) return false;
    try {
      const actual = await scryptAsync(password, Buffer.from(saltHex, 'hex'), 32);
      const expected = Buffer.from(hashHex, 'hex');
      return actual.length === expected.length && timingSafeEqual(actual, expected);
    } catch {
      return false;
    }
  }

  getPrincipal(id) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,240}$/.test(id)) return null;
    return this.store.readJson(`principals/${id}.json`);
  }

  async getPrincipalAsync(id) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,240}$/.test(id)) return null;
    const rel = `principals/${id}.json`;
    return typeof this.store.readJsonAsync === 'function' ? this.store.readJsonAsync(rel) : this.getPrincipal(id);
  }

  // --- capabilities -----------------------------------------------------
  // Issue a session-scoped capability for an agent working a specific Work item.
  // This is the "temporary session identity" grant: bounded to the org, project,
  // and work, expiring, and denied the authority to accept changes or modify
  // policy.
  _sessionCapabilityOptions({ orgId, projectId, workId, principalId, parentCapability }) {
    if (parentCapability && (parentCapability.principalId !== principalId || parentCapability.revoked || isExpired(parentCapability.expiresAt) || !scopeCovers(parentCapability, { org: orgId, project: projectId, work: workId }))) throw new Error('invalid parent session capability');
    return {
      principalId, scope: { org: orgId, project: projectId, work: workId },
      // start_session deliberately delegates the standard agent actions, but
      // must not erase explicit denials or extend the granting credential.
      allowed: ['read_source', 'read_context', 'submit_change', 'submit_evidence'],
      denied: [...new Set(['accept_change', 'modify_policy', 'publish_release', ...(parentCapability?.denied || [])])],
      ...(parentCapability ? { expiresAt: parentCapability.expiresAt } : {}),
    };
  }

  issueSessionCapability(input) {
    const { orgId, projectId, workId, principalId } = input;
    const cap = this.capabilities.issue(this._sessionCapabilityOptions(input));
    this.store.audit({ event: 'capability.issue', orgId, projectId, workId, principalId, capabilityId: cap.id });
    return cap;
  }

  async issueSessionCapabilityAsync(input) {
    const { orgId, projectId, workId, principalId } = input;
    return this._asyncTransaction(async () => {
      const cap = await this.capabilities.issueAsync(this._sessionCapabilityOptions(input));
      await this._asyncAudit({ event: 'capability.issue', orgId, projectId, workId, principalId, capabilityId: cap.id });
      return cap;
    });
  }

  // Issue a project-scoped capability for Git transport (clone/fetch/push).
  // Read is always granted; push (`git_push`) is opt-in. This is the credential
  // a contributor or agent uses with `git clone`/`git push` over smart HTTP.
  issueGitCapability({ orgId, projectId, principalId, push = true }) {
    const allowed = ['read_source'];
    if (push) allowed.push('git_push');
    const cap = this.capabilities.issue({
      principalId,
      scope: { org: orgId, project: projectId },
      allowed,
    });
    this.store.audit({ event: 'capability.issue', orgId, projectId, principalId, capabilityId: cap.id, kind: 'git' });
    return cap;
  }

  // --- human sessions -------------------------------------------------
  _humanSessionRel(sessionId) {
    return `human-sessions/${sessionId}.json`;
  }

  createHumanSession({
    principalId,
    orgId,
    projectId,
    ttlMs = DEFAULT_HUMAN_SESSION_TTL_MS,
    allowed = DEFAULT_HUMAN_SESSION_ACTIONS,
  }) {
    const principal = this.getPrincipal(principalId);
    if (!principal) throw new Error(`principal not found: ${principalId}`);
    if (principal.type !== 'human') throw new Error(`principal is not human: ${principal.type}`);

    const scope = {};
    if (orgId) scope.org = orgId;
    if (projectId) scope.project = projectId;

    const capability = this.capabilities.issue({
      principalId,
      scope,
      allowed,
      ttlMs,
    });

    const sessionBase = {
      principalId,
      scope,
      credential: capability.credential,
      capabilityId: capability.id,
      createdAt: new Date().toISOString(),
      expiresAt: capability.expiresAt,
    };

    let session;
    if (typeof this.store.createHumanSessionRow === 'function') {
      session = this.store.createHumanSessionRow(principalId, capability.credential, ttlMs);
      session.scope = scope;
      session.capabilityId = capability.id;
      session.credential = capability.credential;
      session.principalId = principalId;
      session.createdAt = session.createdAt || sessionBase.createdAt;
    } else {
      session = {
        id: randomHex(24),
        ...sessionBase,
      };
      this.store.writeJson(this._humanSessionRel(session.id), session);
    }

    this.store.audit({ event: 'human.session.create', principalId, sessionId: session.id, capabilityId: capability.id, scope });
    return { ...session, principal: this._publicPrincipal(principal), capability };
  }

  async createHumanSessionAsync({
    principalId,
    orgId,
    projectId,
    ttlMs = DEFAULT_HUMAN_SESSION_TTL_MS,
    allowed = DEFAULT_HUMAN_SESSION_ACTIONS,
  }) {
    const principal = await this.getPrincipalAsync(principalId);
    if (!principal) throw new Error(`principal not found: ${principalId}`);
    if (principal.type !== 'human') throw new Error(`principal is not human: ${principal.type}`);

    const scope = {};
    if (orgId) scope.org = orgId;
    if (projectId) scope.project = projectId;
    let result;
    await this._asyncTransaction(async () => {
      const capability = await this.capabilities.issueAsync({ principalId, scope, allowed, ttlMs });
      const sessionBase = {
        principalId,
        scope,
        credential: capability.credential,
        capabilityId: capability.id,
        createdAt: new Date().toISOString(),
        expiresAt: capability.expiresAt,
      };
      let session;
      if (typeof this.store.createHumanSessionRowAsync === 'function') {
        session = await this.store.createHumanSessionRowAsync(principalId, capability.credential, ttlMs);
        session.scope = scope;
        session.capabilityId = capability.id;
        session.credential = capability.credential;
        session.principalId = principalId;
        session.createdAt = session.createdAt || sessionBase.createdAt;
        await this._asyncWrite(this._humanSessionRel(session.id), session);
      } else {
        session = { id: randomHex(24), ...sessionBase };
        await this._asyncWrite(this._humanSessionRel(session.id), session);
      }
      await this._asyncAudit({ event: 'human.session.create', principalId, sessionId: session.id, capabilityId: capability.id, scope });
      result = { ...session, principal: this._publicPrincipal(principal), capability };
    });
    return result;
  }

  getHumanSession(sessionId) {
    if (typeof sessionId !== 'string' || !/^[a-f0-9]{48}$/.test(sessionId)) return null;
    const session = typeof this.store.readHumanSession === 'function'
      ? this.store.readHumanSession(sessionId)
      : this.store.readJson(this._humanSessionRel(sessionId));

    if (!session) return null;
    if (!session.credential) {
      this.revokeHumanSession(sessionId);
      return null;
    }

    const capability = this.capabilities.lookup(session.credential);
    if (!capability) {
      this.revokeHumanSession(sessionId);
      return null;
    }
    if (capability.revoked) {
      this.revokeHumanSession(sessionId);
      return null;
    }
    if (isExpired(capability.expiresAt)) {
      this.revokeHumanSession(sessionId);
      return null;
    }

    if (session.revoked) {
      this.revokeHumanSession(sessionId);
      return null;
    }
    if (isExpired(session.expiresAt)) {
      this.revokeHumanSession(sessionId);
      return null;
    }
    return { ...session, scope: capability.scope, capabilityId: capability.id };
  }

  async getHumanSessionAsync(sessionId) {
    if (typeof sessionId !== 'string' || !/^[a-f0-9]{48}$/.test(sessionId)) return null;
    const session = typeof this.store.readHumanSessionAsync === 'function'
      ? await this.store.readHumanSessionAsync(sessionId)
      : (typeof this.store.readJsonAsync === 'function'
        ? await this.store.readJsonAsync(this._humanSessionRel(sessionId))
        : this.getHumanSession(sessionId));
    if (!session) return null;
    const invalidate = async () => {
      await this.revokeHumanSessionAsync(sessionId);
      return null;
    };
    if (!session.credential) return invalidate();
    const capability = await this.capabilities.lookupAsync(session.credential);
    if (!capability || capability.revoked) return invalidate();
    if (isExpired(capability.expiresAt)) return invalidate();
    if (session.revoked || isExpired(session.expiresAt)) return invalidate();
    return { ...session, scope: capability.scope, capabilityId: capability.id };
  }

  revokeHumanSession(sessionId) {
    if (typeof sessionId !== 'string' || !/^[a-f0-9]{48}$/.test(sessionId)) return null;
    return this.store.transaction(() => {
      const rel = this._humanSessionRel(sessionId);
      const session = this.store.readHumanSession ? this.store.readHumanSession(sessionId) : this.store.readJson(rel);
      if (!session) return;
      const cap = session.credential ? this.capabilities.lookup(session.credential) : null;
      if (cap) this.capabilities.revoke(cap.id);
      if (this.store.deleteHumanSession) this.store.deleteHumanSession(sessionId);
      else this.store.writeJson(rel, { ...session, revoked: true });
    });
  }

  async revokeHumanSessionAsync(sessionId) {
    if (typeof sessionId !== 'string' || !/^[a-f0-9]{48}$/.test(sessionId)) return null;
    return this._asyncTransaction(async () => {
      const rel = this._humanSessionRel(sessionId);
      const session = this.store.readHumanSessionAsync ? await this.store.readHumanSessionAsync(sessionId)
        : this.store.readJsonAsync ? await this.store.readJsonAsync(rel) : this.store.readJson(rel);
      if (!session) return;
      const cap = session.credential ? await this.capabilities.lookupAsync(session.credential) : null;
      if (cap) await this.capabilities.revokeAsync(cap.id);
      if (this.store.deleteHumanSessionAsync) await this.store.deleteHumanSessionAsync(sessionId);
      else await this._asyncWrite(rel, { ...session, revoked: true });
    });
  }

  // --- work -------------------------------------------------------------
  createWork({ orgId, projectId, intent, type = 'task', requester, requirements = [], acceptanceConditions = [], requiredEvidence = [], priority = 'medium' }) {
    const id = nextId(this.store, 'work');
    const work = createWork({ id, type, intent, requester, requirements, acceptanceConditions, requiredEvidence, priority });
    this.store.writeJson(`${this._projectRel(orgId, projectId)}/work/${id}.json`, work);
    this.store.audit({ event: 'work.create', orgId, projectId, workId: id, intent });
    return work;
  }

  async createWorkAsync({ orgId, projectId, intent, type = 'task', requester, requirements = [], acceptanceConditions = [], requiredEvidence = [], priority = 'medium' }) {
    const id = await nextIdAsync(this.store, 'work');
    const work = createWork({ id, type, intent, requester, requirements, acceptanceConditions, requiredEvidence, priority });
    await this._asyncTransaction(async () => {
      await this._asyncWrite(`${this._projectRel(orgId, projectId)}/work/${id}.json`, work);
      await this._asyncAudit({ event: 'work.create', orgId, projectId, workId: id, intent });
    });
    return work;
  }

  getWork(orgId, projectId, workId) {
    return this.store.readJson(`${this._projectRel(orgId, projectId)}/work/${workId}.json`);
  }

  async getWorkAsync(orgId, projectId, workId) {
    const rel = `${this._projectRel(orgId, projectId)}/work/${workId}.json`;
    return typeof this.store.readJsonAsync === 'function' ? this.store.readJsonAsync(rel) : this.getWork(orgId, projectId, workId);
  }

  listWork(orgId, projectId, { cursor, limit } = {}) {
    const ids = this.store.listJson(`${this._projectRel(orgId, projectId)}/work`, { cursor, limit });
    return ids.map((id) => this.getWork(orgId, projectId, id)).filter(Boolean);
  }

  async listWorkAsync(orgId, projectId, { cursor, limit } = {}) {
    const rel = `${this._projectRel(orgId, projectId)}/work`;
    const ids = typeof this.store.listJsonAsync === 'function'
      ? await this.store.listJsonAsync(rel, { cursor, limit })
      : this.store.listJson(rel, { cursor, limit });
    return (await readJsonBatch(this.store, ids.map((id) => `${rel}/${id}.json`))).filter(Boolean);
  }

  _saveWork(orgId, projectId, work) {
    this.store.writeJson(`${this._projectRel(orgId, projectId)}/work/${work.id}.json`, work);
  }

  claimWork({ orgId, projectId, workId, principalId }) {
    const work = this.getWork(orgId, projectId, workId);
    if (!work) throw new Error(`work not found: ${workId}`);
    transitionWork(work, 'claimed');
    work.assignee = principalId;
    this._saveWork(orgId, projectId, work);
    this.store.audit({ event: 'work.claim', orgId, projectId, workId, principalId });
    return work;
  }

  async claimWorkAsync({ orgId, projectId, workId, principalId }) {
    const claim = async () => {
      const work = await this.getWorkAsync(orgId, projectId, workId);
      if (!work) throw new Error(`work not found: ${workId}`);
      transitionWork(work, 'claimed');
      work.assignee = principalId;
      await this._asyncWrite(`${this._projectRel(orgId, projectId)}/work/${work.id}.json`, work);
      await this._asyncAudit({ event: 'work.claim', orgId, projectId, workId, principalId });
      return work;
    };
    return this._projectMutationAsync(orgId, projectId, claim);
  }

  assignWork({ orgId, projectId, workId, principalId }) {
    const work = this.getWork(orgId, projectId, workId);
    if (!work) throw new Error(`work not found: ${workId}`);
    work.assignee = principalId;
    this._saveWork(orgId, projectId, work);
    this.store.audit({ event: 'work.assign', orgId, projectId, workId, principalId });
    return work;
  }

  // --- session ----------------------------------------------------------
  startSession({ orgId, projectId, workId, principalId, environment = {}, baseCommit = '' }) {
    const work = this.getWork(orgId, projectId, workId);
    if (!work) throw new Error(`work not found: ${workId}`);
    transitionWork(work, 'in_progress');
    const id = nextId(this.store, 'session');
    const session = createSession({ id, workId, principal: principalId, environment, baseCommit });
    work.sessions.push(id);
    this.store.transaction(() => {
      this.store.writeJson(`${this._projectRel(orgId, projectId)}/sessions/${id}.json`, session);
      this._saveWork(orgId, projectId, work);
    });
    this.store.audit({ event: 'session.start', orgId, projectId, workId, sessionId: id, principalId });
    return session;
  }

  async startSessionAsync({ orgId, projectId, workId, principalId, environment = {}, baseCommit = '' }) {
    return this._projectMutationAsync(orgId, projectId, async () => {
      const work = await this.getWorkAsync(orgId, projectId, workId);
      if (!work) throw new Error(`work not found: ${workId}`);
      transitionWork(work, 'in_progress');
      const id = await nextIdAsync(this.store, 'session');
      const session = createSession({ id, workId, principal: principalId, environment, baseCommit });
      work.sessions.push(id);
      await this._asyncWriteMany([
        [`${this._projectRel(orgId, projectId)}/sessions/${id}.json`, session],
        [`${this._projectRel(orgId, projectId)}/work/${work.id}.json`, work],
      ]);
      await this._asyncAudit({ event: 'session.start', orgId, projectId, workId, sessionId: id, principalId });
      return session;
    });
  }

  async startSessionWithCapabilityAsync(input) {
    const { orgId, projectId } = input;
    return this._projectMutationAsync(orgId, projectId, async () => {
      this._sessionCapabilityOptions(input);
      const session = await this.startSessionAsync(input);
      const capability = await this.issueSessionCapabilityAsync(input);
      return { ...session, capability };
    });
  }

  getSession(orgId, projectId, sessionId) {
    return this.store.readJson(`${this._projectRel(orgId, projectId)}/sessions/${sessionId}.json`);
  }

  completeSession({ orgId, projectId, sessionId, result }) {
    const session = this.getSession(orgId, projectId, sessionId);
    if (!session) throw new Error(`session not found: ${sessionId}`);
    session.endedAt = new Date().toISOString();
    session.result = result;
    this.store.writeJson(`${this._projectRel(orgId, projectId)}/sessions/${sessionId}.json`, session);
    this.store.audit({ event: 'session.complete', orgId, projectId, sessionId, result });
    return session;
  }

  // --- change -----------------------------------------------------------
  submitChange({ orgId, projectId, workId, sessionId, authenticatedPrincipalId, baseCommit = '', headCommit = '', repositories = [], repositoryChanges = null }) {
    if (!Array.isArray(repositories) || (repositoryChanges != null && !Array.isArray(repositoryChanges)) || repositories.length > MAX_CHANGE_REPOSITORIES || (repositoryChanges && repositoryChanges.length > MAX_CHANGE_REPOSITORIES)) throw new Error('change repository limit exceeded');
    if (sessionId != null && (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,240}$/.test(sessionId))) throw new Error('invalid submission session');
    const session = sessionId ? this.getSession(orgId, projectId, sessionId) : null;
    if ((sessionId && authenticatedPrincipalId != null && !session) || (session && (session.workId !== workId || (authenticatedPrincipalId != null && session.principal !== authenticatedPrincipalId)))) throw new Error('submission session does not belong to this work and principal');
    const work = this.getWork(orgId, projectId, workId);
    if (!work) throw new Error(`work not found: ${workId}`);
    transitionWork(work, 'submitted');
    const id = nextId(this.store, 'change');
    const change = createChange({ id, workId, sessionId, baseCommit, headCommit, repositories, repositoryChanges });
    work.changes.push(id);
    if (session) session.changes.push(id);
    this.store.transaction(() => {
      this.store.writeJson(`${this._projectRel(orgId, projectId)}/changes/${id}.json`, change);
      this._saveWork(orgId, projectId, work);
      if (session) this.store.writeJson(`${this._projectRel(orgId, projectId)}/sessions/${sessionId}.json`, session);
    });
    this.store.audit({ event: 'change.submit', orgId, projectId, workId, changeId: id, baseCommit, headCommit });
    return change;
  }

  async submitChangeAsync({ orgId, projectId, workId, sessionId, authenticatedPrincipalId, baseCommit = '', headCommit = '', repositories = [], repositoryChanges = null }) {
    return this._projectMutationAsync(orgId, projectId, async () => {
      if (!Array.isArray(repositories) || (repositoryChanges != null && !Array.isArray(repositoryChanges)) || repositories.length > MAX_CHANGE_REPOSITORIES || (repositoryChanges && repositoryChanges.length > MAX_CHANGE_REPOSITORIES)) throw new Error('change repository limit exceeded');
      if (sessionId != null && (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,240}$/.test(sessionId))) throw new Error('invalid submission session');
      const session = sessionId
        ? (typeof this.store.readJsonAsync === 'function'
          ? await this.store.readJsonAsync(`${this._projectRel(orgId, projectId)}/sessions/${sessionId}.json`)
          : this.getSession(orgId, projectId, sessionId))
        : null;
      if ((sessionId && authenticatedPrincipalId != null && !session) || (session && (session.workId !== workId || (authenticatedPrincipalId != null && session.principal !== authenticatedPrincipalId)))) throw new Error('submission session does not belong to this work and principal');
      const work = await this.getWorkAsync(orgId, projectId, workId);
      if (!work) throw new Error(`work not found: ${workId}`);
      transitionWork(work, 'submitted');
      const id = await nextIdAsync(this.store, 'change');
      const change = createChange({ id, workId, sessionId, baseCommit, headCommit, repositories, repositoryChanges });
      work.changes.push(id);

      if (session) session.changes.push(id);
      const writes = [
        [`${this._projectRel(orgId, projectId)}/changes/${id}.json`, change],
        [`${this._projectRel(orgId, projectId)}/work/${work.id}.json`, work],
      ];
      if (session) writes.push([`${this._projectRel(orgId, projectId)}/sessions/${sessionId}.json`, session]);
      await this._asyncWriteMany(writes);
      await this._asyncAudit({ event: 'change.submit', orgId, projectId, workId, changeId: id, baseCommit, headCommit });
      return change;
    });
  }

  getChange(orgId, projectId, changeId) {
    return this.store.readJson(`${this._projectRel(orgId, projectId)}/changes/${changeId}.json`);
  }

  async getChangeAsync(orgId, projectId, changeId) {
    const rel = `${this._projectRel(orgId, projectId)}/changes/${changeId}.json`;
    return typeof this.store.readJsonAsync === 'function' ? this.store.readJsonAsync(rel) : this.getChange(orgId, projectId, changeId);
  }

  listChanges(orgId, projectId) {
    const ids = this.store.listJson(`${this._projectRel(orgId, projectId)}/changes`);
    return ids.map((id) => this.getChange(orgId, projectId, id)).filter(Boolean);
  }

  async listChangesAsync(orgId, projectId, { cursor, limit = 1_000 } = {}) {
    const rel = `${this._projectRel(orgId, projectId)}/changes`;
    const ids = typeof this.store.listJsonAsync === 'function'
      ? await this.store.listJsonAsync(rel, { cursor, limit })
      : this.store.listJson(rel, { cursor, limit });
    return (await readJsonBatch(this.store, ids.map((id) => `${rel}/${id}.json`))).filter(Boolean);
  }

  _saveChange(orgId, projectId, change) {
    this.store.writeJson(`${this._projectRel(orgId, projectId)}/changes/${change.id}.json`, change);
  }

  // Integration snapshots use source-owned Change records, never caller-supplied
  // Git heads. The async project lock also coordinates with Postgres peers.
  async planIntegrationAsync({ orgId, projectId, repoId, changeIds }) {
    if (![orgId, projectId, repoId].every((id) => /^[A-Za-z0-9_-]+$/.test(id))) throw new Error('invalid integration scope');
    if (!Array.isArray(changeIds) || !changeIds.length || changeIds.length > this.maxIntegrationProposals || new Set(changeIds).size !== changeIds.length || !changeIds.every((id) => /^[A-Za-z0-9_-]+$/.test(id))) throw new Error(`expected 1-${this.maxIntegrationProposals} distinct change IDs`);
    const readSnapshot = async () => {
      const repo = await this.getRepositoryAsync(orgId, projectId, repoId);
      if (!repo) throw new Error('integration repository not found');
      if (repo.artifacts) throw new Error('Artifacts candidate assembly requires remote reconciliation; not enabled');
      const policy = await this.getPolicyAsync(orgId, projectId);
      const changes = await readJsonBatch(this.store, changeIds.map((id) => `${this._projectRel(orgId, projectId)}/changes/${id}.json`));
      const proposals = changes.map((change, index) => {
        if (!change) throw new Error(`change not found: ${changeIds[index]}`);
        if (change.repositoryChanges.length !== 1 || change.repositoryChanges[0].repoId !== repoId) throw new Error('integration currently requires single-repository changes in the selected repository');
        return { id: changeIds[index], ...change.repositoryChanges[0], decisionState: change.decisionState };
      });
      const planner = new IntegrationPlanner(repo.barePath, { maxProposals: this.maxIntegrationProposals });
      const baseCommit = await planner.git(['rev-parse', `refs/heads/${repo.defaultBranch}`]);
      return { repo, policy, proposals, baseCommit };
    };
    const initial = await this._projectMutationAsync(orgId, projectId, readSnapshot);
    const { repo, policy, proposals, baseCommit } = initial;
    const policyHash = digest({ project: policy, integration: repo.integrationPolicy || null });
    const planner = new IntegrationPlanner(repo.barePath, { maxProposals: this.maxIntegrationProposals });
    const report = await planner.assemble({ baseCommit, proposals,
      context: { orgId, projectId, repoId, branch: repo.defaultBranch, policyHash },
      exclusivePaths: policy.integration?.exclusivePaths ?? ['migrations/', 'generated/'],
      dependencyGroups: policy.integration?.dependencyGroups ?? [],
    });
    return this._projectMutationAsync(orgId, projectId, async () => {
      if (digest(await readSnapshot()) !== digest(initial)) throw new Error('integration inputs changed during assembly; replan');
      const snapshot = { ...report, orgId, projectId, repoId, branch: repo.defaultBranch, policyHash };
      if (report.candidate) await this._asyncWrite(`${this._projectRel(orgId, projectId)}/integration/${repoId}/${report.candidate.id}.json`, snapshot);
      await this._asyncAudit({ event: 'integration.plan', orgId, projectId, repoId, candidateId: report.candidate?.id || null, accepted: report.candidate?.proposals.map((p) => p.id) || [], rejected: report.rejected, conflicts: report.conflicts });
      return snapshot;
    });
  }

  async getIntegrationAsync({ orgId, projectId, repoId, candidateId }) {
    if (![orgId, projectId, repoId].every((id) => /^[A-Za-z0-9_-]+$/.test(id)) || !/^[a-f0-9]{64}$/.test(candidateId)) throw new Error('invalid integration identity');
    const rel = `${this._projectRel(orgId, projectId)}/integration/${repoId}/${candidateId}.json`;
    return typeof this.store.readJsonAsync === 'function' ? this.store.readJsonAsync(rel) : this.store.readJson(rel);
  }

  // --- evidence ---------------------------------------------------------
  addEvidence({ orgId, projectId, changeId, subject, claim, type, producer, artifact = null, result = null, provenance = {}, environment = {}, sourceRevision = null, validity = 'valid' }) {
    const change = this.getChange(orgId, projectId, changeId);
    if (!change) throw new Error(`change not found: ${changeId}`);
    if (change.evidence.length >= MAX_CHANGE_EVIDENCE) throw new Error('change evidence limit exceeded');
    const id = nextId(this.store, 'evidence');
    let artifactRef = null;
    if (artifact != null) {
      const bytes = this._artifactBytes(artifact);
      artifactRef = this.store.putArtifact(bytes);
    }
    const evidence = createEvidence({ id, subject, claim, type, producer, artifactRef, result, provenance, environment, sourceRevision, validity });
    change.evidence.push(id);
    this.store.transaction(() => {
      this.store.writeJson(`${this._projectRel(orgId, projectId)}/evidence/${id}.json`, evidence);
      this._saveChange(orgId, projectId, change);
    });
    this.store.audit({ event: 'evidence.add', orgId, projectId, changeId, evidenceId: id, type, claim, validity });
    return evidence;
  }

  async addEvidenceAsync({ orgId, projectId, changeId, subject, claim, type, producer, artifact = null, result = null, provenance = {}, environment = {}, sourceRevision = null, validity = 'valid' }) {
    return this._projectMutationAsync(orgId, projectId, async () => {
      const change = await this.getChangeAsync(orgId, projectId, changeId);
      if (!change) throw new Error(`change not found: ${changeId}`);
      if (change.evidence.length >= MAX_CHANGE_EVIDENCE) throw new Error('change evidence limit exceeded');
      const id = await nextIdAsync(this.store, 'evidence');
      let artifactRef = null;
      if (artifact != null) {
        const bytes = this._artifactBytes(artifact);
        artifactRef = typeof this.store.putArtifactAsync === 'function' ? await this.store.putArtifactAsync(bytes) : this.store.putArtifact(bytes);
      }
      const evidence = createEvidence({ id, subject, claim, type, producer, artifactRef, result, provenance, environment, sourceRevision, validity });
      change.evidence.push(id);
      await this._asyncWriteMany([
        [`${this._projectRel(orgId, projectId)}/evidence/${id}.json`, evidence],
        [`${this._projectRel(orgId, projectId)}/changes/${change.id}.json`, change],
      ]);
      await this._asyncAudit({ event: 'evidence.add', orgId, projectId, changeId, evidenceId: id, type, claim, validity });
      return evidence;
    });
  }

  getEvidence(orgId, projectId, evidenceId) {
    return this.store.readJson(`${this._projectRel(orgId, projectId)}/evidence/${evidenceId}.json`);
  }

  async getEvidenceAsync(orgId, projectId, evidenceId) {
    const rel = `${this._projectRel(orgId, projectId)}/evidence/${evidenceId}.json`;
    return typeof this.store.readJsonAsync === 'function' ? this.store.readJsonAsync(rel) : this.getEvidence(orgId, projectId, evidenceId);
  }

  async getEvidenceManyAsync(orgId, projectId, evidenceIds) {
    return (await readJsonBatch(this.store, evidenceIds.map(id => `${this._projectRel(orgId, projectId)}/evidence/${id}.json`))).filter(Boolean);
  }

  listEvidence(orgId, projectId) {
    const ids = this.store.listJson(`${this._projectRel(orgId, projectId)}/evidence`);
    return ids.map((id) => this.getEvidence(orgId, projectId, id)).filter(Boolean);
  }

  async listEvidenceAsync(orgId, projectId, { cursor, limit = 1_000 } = {}) {
    const rel = `${this._projectRel(orgId, projectId)}/evidence`;
    const ids = typeof this.store.listJsonAsync === 'function'
      ? await this.store.listJsonAsync(rel, { cursor, limit })
      : this.store.listJson(rel, { cursor, limit });
    return (await readJsonBatch(this.store, ids.map((id) => `${rel}/${id}.json`))).filter(Boolean);
  }

  getArtifact(hash) {
    return this.store.getArtifact(hash);
  }

  // Ingest a normalized Evidence descriptor (from a Kujo adapter or any other
  // producer) plus its original artifact. The descriptor carries subject, claim,
  // type, result, provenance, and validity; the artifact is preserved verbatim.
  ingestEvidence({ orgId, projectId, changeId, producer, descriptor, artifact = null }) {
    return this.addEvidence({
      orgId,
      projectId,
      changeId,
      subject: descriptor.subject,
      claim: descriptor.claim,
      type: descriptor.type,
      producer,
      artifact,
      result: descriptor.result,
      provenance: descriptor.provenance,
      environment: descriptor.environment ?? {},
      sourceRevision: descriptor.sourceRevision ?? null,
      validity: descriptor.validity ?? 'valid',
    });
  }

  // Ingest a Kujo Eval output directory as first-class Evidence. Reads
  // summary.json, artifact-manifest.json, and last_run.json, normalizes each,
  // and preserves the original artifacts content-addressed. Returns the list of
  // created Evidence records.
  ingestEvalEvidence({ orgId, projectId, changeId, producer, artifactsDir }) {
    const a = readEvalArtifacts(artifactsDir, { maxBytes: this.maxArtifactBytes, includeDiagnostics: false });
    const entries = [
      [a.summary, a.summaryRaw, normalizeEvalSummary],
      [a.manifest, a.manifestRaw, normalizeEvalManifest],
      [a.lastRun, a.lastRunRaw, normalizeEvalRun],
    ].filter(([, raw]) => raw !== null).map(([data, artifact, normalize]) => {
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('expected an Eval artifact object');
      return { descriptor: normalize(data), artifact };
    });
    if (!entries.length) return [];
    const change = this.getChange(orgId, projectId, changeId);
    if (!change) throw new Error(`change not found: ${changeId}`);
    if (change.evidence.length + entries.length > MAX_CHANGE_EVIDENCE) throw new Error('change evidence limit exceeded');
    return entries.map((entry) => this.ingestEvidence({ orgId, projectId, changeId, producer, ...entry }));
  }

  // --- policy -----------------------------------------------------------
  getPolicy(orgId, projectId) {
    return this.store.readJson(`${this._projectRel(orgId, projectId)}/policy.json`) ?? defaultPolicy();
  }

  async getPolicyAsync(orgId, projectId) {
    const rel = `${this._projectRel(orgId, projectId)}/policy.json`;
    const policy = typeof this.store.readJsonAsync === 'function' ? await this.store.readJsonAsync(rel) : this.getPolicy(orgId, projectId);
    return policy ?? defaultPolicy();
  }

  // Evaluate a Change's evidence against policy. Transitions submitted -> in_review.
  evaluateChange({ orgId, projectId, changeId }) {
    const change = this.getChange(orgId, projectId, changeId);
    if (!change) throw new Error(`change not found: ${changeId}`);
    const policy = this.getPolicy(orgId, projectId);
    const evidenceList = change.evidence.map((id) => this.getEvidence(orgId, projectId, id)).filter(Boolean);
    const evaluation = evaluateEvidence(policy, evidenceList);
    const interpretation = interpret(evaluation);
    if (change.reviewState === 'pending') {
      transitionChange(change, 'in_review');
      this._saveChange(orgId, projectId, change);
    }
    this.store.audit({ event: 'policy.evaluate', orgId, projectId, changeId, ok: evaluation.ok, missing: evaluation.missing.length });
    return { evaluation, interpretation, change };
  }

  async evaluateChangeAsync({ orgId, projectId, changeId }) {
    return this._projectMutationAsync(orgId, projectId, async () => {
      const change = await this.getChangeAsync(orgId, projectId, changeId);
      if (!change) throw new Error(`change not found: ${changeId}`);
      const policy = await this.getPolicyAsync(orgId, projectId);
      const evidenceList = await this.getEvidenceManyAsync(orgId, projectId, change.evidence);
      const evaluation = evaluateEvidence(policy, evidenceList);
      const interpretation = interpret(evaluation);
      if (change.reviewState === 'pending') {
        transitionChange(change, 'in_review');
        await this._asyncWrite(`${this._projectRel(orgId, projectId)}/changes/${change.id}.json`, change);
      }
      await this._asyncAudit({ event: 'policy.evaluate', orgId, projectId, changeId, ok: evaluation.ok, missing: evaluation.missing.length });
      return { evaluation, interpretation, change };
    });
  }

  // --- decision ---------------------------------------------------------
  makeDecision({ orgId, projectId, changeId, decision, decider, reasoning = '' }) {
    const change = this.getChange(orgId, projectId, changeId);
    if (!change) throw new Error(`change not found: ${changeId}`);
    if ((change.decisions || []).length >= MAX_CHANGE_DECISIONS) throw new Error('change decision limit exceeded');
    const policy = this.getPolicy(orgId, projectId);
    const deciderPrincipal = this.getPrincipal(decider);
    if (!deciderPrincipal) throw new Error(`principal not found: ${decider}`);

    // Approval authority: only a principal of the required type may accept.
    if (decision === 'accepted' && !canApprove(policy, deciderPrincipal.type)) {
      throw new Error(`principal type ${deciderPrincipal.type} may not accept (policy requires human)`);
    }

    // Evidence must be satisfied before acceptance.
    if (decision === 'accepted') {
      const evidenceList = change.evidence.map((id) => this.getEvidence(orgId, projectId, id)).filter(Boolean);
      const evaluation = evaluateEvidence(policy, evidenceList);
      if (!evaluation.ok) {
        throw new Error(`cannot accept: missing evidence (${evaluation.missing.map((m) => m.type).join(', ')})`);
      }
    }

    const id = nextId(this.store, 'decision');
    const evidenceSnapshot = change.evidence.map((eid) => {
      const e = this.getEvidence(orgId, projectId, eid);
      return e ? { id: eid, integrity: e.integrity } : null;
    }).filter(Boolean);
    const decisionRecord = createDecision({
      id,
      changeId,
      decision,
      decider,
      authority: 'policy',
      policyRef: policy.id,
      evidenceSnapshot,
      reasoning,
      sourceState: change.headCommit,
      sourceStates: change.repositoryChanges,
    });

    // A Decision may be made directly (without a prior evaluate step); ensure
    // the Change has entered review before recording the terminal state.
    if (change.reviewState === 'pending') {
      transitionChange(change, 'in_review');
    }
    change.decisionState = decisionToChangeState(decision);
    if (decision === 'accepted') transitionChange(change, 'approved');
    else if (decision === 'rejected') transitionChange(change, 'rejected');
    else if (decision === 'revision_requested') transitionChange(change, 'changes_requested');
    if (!change.decisions) change.decisions = [];
    if (!change.decisions.includes(id)) change.decisions.push(id);

    const work = this.getWork(orgId, projectId, change.workId);
    if (work) {
      work.decisions.push(id);
      // Work must pass through in_review before a terminal decision state.
      if (work.status === 'submitted') {
        transitionWork(work, 'in_review');
      }
      if (decision === 'accepted') transitionWork(work, 'accepted');
      else if (decision === 'rejected') transitionWork(work, 'rejected');
      else if (decision === 'revision_requested') transitionWork(work, 'revision_requested');
    }

    // The Decision, Change, and Work records are written atomically.
    this.store.transaction(() => {
      this.store.writeJson(`${this._projectRel(orgId, projectId)}/decisions/${id}.json`, decisionRecord);
      this._saveChange(orgId, projectId, change);
      if (work) this._saveWork(orgId, projectId, work);
    });

    this.store.audit({ event: 'decision.make', orgId, projectId, changeId, decisionId: id, decision, decider });
    return decisionRecord;
  }

  async makeDecisionAsync({ orgId, projectId, changeId, decision, decider, reasoning = '' }) {
    return this._projectMutationAsync(orgId, projectId, async () => {
      const change = await this.getChangeAsync(orgId, projectId, changeId);
      if (!change) throw new Error(`change not found: ${changeId}`);
      if ((change.decisions || []).length >= MAX_CHANGE_DECISIONS) throw new Error('change decision limit exceeded');
      const policy = await this.getPolicyAsync(orgId, projectId);
      const deciderPrincipal = await this.getPrincipalAsync(decider);
      if (!deciderPrincipal) throw new Error(`principal not found: ${decider}`);
      if (decision === 'accepted' && !canApprove(policy, deciderPrincipal.type)) {
        throw new Error(`principal type ${deciderPrincipal.type} may not accept (policy requires human)`);
      }
      const evidenceList = await this.getEvidenceManyAsync(orgId, projectId, change.evidence);
      if (decision === 'accepted') {
        const evaluation = evaluateEvidence(policy, evidenceList);
        if (!evaluation.ok) throw new Error(`cannot accept: missing evidence (${evaluation.missing.map((m) => m.type).join(', ')})`);
      }
      const id = await nextIdAsync(this.store, 'decision');
      const evidenceSnapshot = evidenceList.map((e) => ({ id: e.id, integrity: e.integrity }));
      const decisionRecord = createDecision({
        id, changeId, decision, decider, authority: 'policy', policyRef: policy.id,
        evidenceSnapshot, reasoning, sourceState: change.headCommit, sourceStates: change.repositoryChanges,
      });
      if (change.reviewState === 'pending') transitionChange(change, 'in_review');
      change.decisionState = decisionToChangeState(decision);
      if (decision === 'accepted') transitionChange(change, 'approved');
      else if (decision === 'rejected') transitionChange(change, 'rejected');
      else if (decision === 'revision_requested') transitionChange(change, 'changes_requested');
      if (!change.decisions) change.decisions = [];
      if (!change.decisions.includes(id)) change.decisions.push(id);
      const work = await this.getWorkAsync(orgId, projectId, change.workId);
      if (work) {
        work.decisions.push(id);
        if (work.status === 'submitted') transitionWork(work, 'in_review');
        if (decision === 'accepted') transitionWork(work, 'accepted');
        else if (decision === 'rejected') transitionWork(work, 'rejected');
        else if (decision === 'revision_requested') transitionWork(work, 'revision_requested');
      }
      const writes = [
        [`${this._projectRel(orgId, projectId)}/decisions/${id}.json`, decisionRecord],
        [`${this._projectRel(orgId, projectId)}/changes/${change.id}.json`, change],
      ];
      if (work) writes.push([`${this._projectRel(orgId, projectId)}/work/${work.id}.json`, work]);
      await this._asyncWriteMany(writes);
      await this._asyncAudit({ event: 'decision.make', orgId, projectId, changeId, decisionId: id, decision, decider });
      return decisionRecord;
    });
  }

  getDecision(orgId, projectId, decisionId) {
    return this.store.readJson(`${this._projectRel(orgId, projectId)}/decisions/${decisionId}.json`);
  }

  async getDecisionAsync(orgId, projectId, decisionId) {
    const rel = `${this._projectRel(orgId, projectId)}/decisions/${decisionId}.json`;
    return typeof this.store.readJsonAsync === 'function' ? this.store.readJsonAsync(rel) : this.getDecision(orgId, projectId, decisionId);
  }

  async getDecisionManyAsync(orgId, projectId, decisionIds = []) {
    if (!Array.isArray(decisionIds) || decisionIds.length > MAX_CHANGE_DECISIONS) throw new Error('change decisions exceed the bounded read limit');
    const uniqueIds = [...new Set(decisionIds)];
    const rel = `${this._projectRel(orgId, projectId)}/decisions`;
    return (await readJsonBatch(this.store, uniqueIds.map((id) => `${rel}/${id}.json`))).filter(Boolean);
  }

  // --- canonical state update (on accept) -------------------------------
  // Fast-forward each repository in the Change to its head commit, guarded by
  // the base commit (TOCTOU). Returns {ok, reason} for a single-repo update
  // (repoId provided) or {ok, results} for a multi-repo update (repoId omitted).
  updateCanonicalState({ orgId, projectId, changeId, repoId = null }) {
    if (typeof this.store.lockProject === 'function' && typeof this.store.transaction === 'function' && !this._canonicalSyncLockHeld) {
      this._canonicalSyncLockHeld = true;
      try {
        return this.store.transaction(() => {
          this.store.lockProject(orgId, projectId);
          return this.updateCanonicalState({ orgId, projectId, changeId, repoId });
        });
      } finally {
        this._canonicalSyncLockHeld = false;
      }
    }
    const change = this.getChange(orgId, projectId, changeId);
    if (!change) throw new Error(`change not found: ${changeId}`);
    if (change.decisionState !== 'accepted') {
      throw new Error(`change not accepted (state: ${change.decisionState})`);
    }

    let targets;
    if (repoId) {
      const match = change.repositoryChanges.find((r) => r.repoId === repoId);
      if (match) {
        targets = [match];
      } else if (change.repositoryChanges.length === 0) {
        // Legacy single-repo change: the repository is implied by repoId and the
        // base/head are the top-level fields.
        targets = [{ repoId, baseCommit: change.baseCommit, headCommit: change.headCommit }];
      } else {
        targets = [];
      }
    } else {
      targets = change.repositoryChanges;
    }
    if (targets.length === 0) throw new Error('no repository changes to update');

    if (targets.some((t) => this.getRepository(orgId, projectId, t.repoId)?.integrationPolicy)) throw new Error('protected repository requires integration broker promotion');
    if (targets.some((t) => this.gitRepo(orgId, projectId, t.repoId).artifacts)) throw new Error('Artifacts repositories require asynchronous canonical promotion');
    const results = [];
    for (const t of targets) {
      const git = this.gitRepo(orgId, projectId, t.repoId);
      if (!git.hasCommit(t.headCommit)) {
        results.push({ repoId: t.repoId, ok: false, reason: 'head commit not present in repository' });
        continue;
      }
      const branch = git.defaultBranch();
      const result = git.fastForward(t.baseCommit, t.headCommit, branch);
      this.store.audit({ event: 'canonical.update', orgId, projectId, changeId, repoId: t.repoId, branch, ...result });
      results.push({ repoId: t.repoId, ...result });
    }

    const ok = results.every((r) => r.ok);
    if (ok) {
      const work = this.getWork(orgId, projectId, change.workId);
      if (work && work.status === 'accepted') {
        transitionWork(work, 'closed');
        this._saveWork(orgId, projectId, work);
      }
    }

    if (repoId) return results[0];
    return { ok, results };
  }

  // --- credential scanning ----------------------------------------------
  // Scan a Change's diff (across all its repositories) for credentials.
  // Returns an array of { name, count } findings (redacted — no values).
  scanChangeSecrets({ orgId, projectId, changeId }) {
    const change = this.getChange(orgId, projectId, changeId);
    if (!change) throw new Error(`change not found: ${changeId}`);
    const findings = [];
    for (const rc of change.repositoryChanges) {
      const git = this.gitRepo(orgId, projectId, rc.repoId);
      const diff = git.diff(rc.baseCommit, rc.headCommit);
      findings.push(...scanSecrets(diff));
    }
    return findings;
  }

  // --- contribution flow -------------------------------------------------
  // The low-friction path for a developer who knows Git but not Source:
  // clone → modify → `source submit`. Creates contribution Work, a Session, a
  // Change against the exact base state, deterministic footprint evidence, a
  // deterministic credential scan, and evaluates policy. Returns the full
  // lifecycle for inspection.
  submitContribution({ orgId, projectId, repoRef, baseCommit, headCommit, intent = '', contributorName = 'contributor', principalId = null }) {
    const repo = this.resolveRepository(orgId, projectId, repoRef);
    if (!repo) throw new Error(`repository not found: ${repoRef}`);
    const git = this._gitRepoFor(repo, repo.id);
    if (!git.hasCommit(headCommit)) throw new Error('head commit not present in repository');
    if (baseCommit && !git.hasCommit(baseCommit)) throw new Error('base commit not present in repository');
    if (baseCommit === headCommit) throw new Error('no changes to submit (base == head)');
    const changed = git.changedFiles(baseCommit, headCommit);
    const findings = scanSecrets(git.diff(baseCommit, headCommit));
    const nonEmpty = changed.length > 0;
    const footprintArtifact = this._artifactBytes(JSON.stringify({ changedFiles: changed, nonEmpty }));

    // Contributor identity: a human principal (no auth in the MVP).
    const principal = principalId ? this.getPrincipal(principalId) : this.createPrincipal({ type: 'human', name: contributorName });
    if (!principal) throw new Error(`principal not found: ${principalId}`);

    // Contribution Work → claim → Session → Change.
    const work = this.createWork({
      orgId,
      projectId,
      intent: intent || `Contribution to ${repo.name}`,
      type: 'contribution',
      requester: principal.id,
    });
    this.claimWork({ orgId, projectId, workId: work.id, principalId: principal.id });
    const session = this.startSession({ orgId, projectId, workId: work.id, principalId: principal.id, baseCommit });
    const change = this.submitChange({ orgId, projectId, workId: work.id, sessionId: session.id, baseCommit, headCommit, repositories: [repo.id] });

    // Deterministic footprint evidence from the preflight Git reads.
    const footprint = this.addEvidence({
      orgId,
      projectId,
      changeId: change.id,
      subject: 'change footprint',
      claim: 'change is non-empty',
      type: 'test',
      producer: principal.id,
      artifact: footprintArtifact,
      result: { status: nonEmpty ? 'pass' : 'fail' },
      validity: nonEmpty ? 'valid' : 'invalid',
    });

    // Deterministic credential scan of the diff. If findings exist, record a
    // `security` evidence with validity 'invalid' so the finding is visible in
    // the Change's evidence chain (detective control; the maintainer's Decision
    // remains the gate).
    let securityEvidence = null;
    if (findings.length > 0) {
      securityEvidence = this.addEvidence({
        orgId,
        projectId,
        changeId: change.id,
        subject: 'credential scan',
        claim: 'no credentials in change',
        type: 'security',
        producer: principal.id,
        artifact: JSON.stringify({ findings }),
        result: { status: 'fail', findings },
        validity: 'invalid',
      });
    }

    // Evaluate policy. The footprint evidence is real but does not satisfy the
    // project's full required evidence (tests/eval); the maintainer's
    // verification service fills those. Missing evidence is visible here.
    const evaluation = this.evaluateChange({ orgId, projectId, changeId: change.id });

    return {
      work,
      session,
      change,
      evidence: footprint,
      securityEvidence,
      findings,
      evaluation: evaluation.evaluation,
      interpretation: evaluation.interpretation,
    };
  }

  async updateCanonicalStateAsync({ orgId, projectId, changeId, repoId = null }) {
    const change = await this.getChangeAsync(orgId, projectId, changeId);
    if (!change) throw new Error(`change not found: ${changeId}`);
    if (change.decisionState !== 'accepted') throw new Error(`change not accepted (state: ${change.decisionState})`);
    let targets;
    if (repoId) {
      const match = change.repositoryChanges.find((r) => r.repoId === repoId);
      targets = match ? [match] : (change.repositoryChanges.length === 0 ? [{ repoId, baseCommit: change.baseCommit, headCommit: change.headCommit }] : []);
    } else targets = change.repositoryChanges;
    if (targets.length === 0) throw new Error('no repository changes to update');
    const releaseGlobal = await this.canonicalGlobalSlots.acquire();
    if (!releaseGlobal) {
      const error = new Error('canonical update admission exhausted');
      error.code = 'CANONICAL_ADMISSION_EXHAUSTED';
      throw error;
    }
    const release = await this.canonicalLocks.acquire(`${orgId}:${projectId}`);
    if (!release) {
      releaseGlobal();
      const error = new Error('canonical update admission exhausted');
      error.code = 'CANONICAL_ADMISSION_EXHAUSTED';
      throw error;
    }
    try {
      const apply = async () => {
        const current = await this.getChangeAsync(orgId, projectId, changeId);
        if (!current || current.decisionState !== 'accepted') throw new Error('change is no longer accepted');
        const prepared = await mapConcurrent(targets, this.canonicalRepoConcurrency, async (target) => {
          const repository = await this.getRepositoryAsync(orgId, projectId, target.repoId);
          if (repository?.integrationPolicy) throw new Error('protected repository requires integration broker promotion');
          return { target, git: this._gitRepoFor(repository, target.repoId) };
        });
        const results = await mapConcurrent(prepared, this.canonicalRepoConcurrency, async ({ target, git }) => {
          if (!(await git.hasCommitAsync(target.headCommit))) {
            return { repoId: target.repoId, ok: false, reason: 'head commit not present in repository' };
          }
          const branch = await git.defaultBranchAsync();
          const binding = git.artifacts;
          const result = binding
            ? (this.artifacts ? await this.artifacts.promote(git, binding, target.baseCommit, target.headCommit)
              : { ok: false, reason: 'Artifacts Worker configuration required; local fallback refused' })
            : await git.fastForwardAsync(target.baseCommit, target.headCommit, branch);
          await this._asyncAudit({ event: 'canonical.update', orgId, projectId, changeId, repoId: target.repoId, branch, ...result });
          return { repoId: target.repoId, ...result };
        });
        const ok = results.every((result) => result.ok);
        if (ok) {
          const work = await this.getWorkAsync(orgId, projectId, change.workId);
          if (work && work.status === 'accepted') {
            transitionWork(work, 'closed');
            await this._asyncTransaction(() => this._asyncWrite(`${this._projectRel(orgId, projectId)}/work/${work.id}.json`, work));
          }
        }
        return repoId ? results[0] : { ok, results };
      };
      if (typeof this.store.lockProjectAsync === 'function' && typeof this.store.transactionAsync === 'function') {
        return await this.store.transactionAsync(async () => {
          await this.store.lockProjectAsync(orgId, projectId);
          return apply();
        });
      }
      return await apply();
    } finally {
      release();
      releaseGlobal();
    }
  }

  async scanChangeSecretsAsync({ orgId, projectId, changeId }) {
    const change = await this.getChangeAsync(orgId, projectId, changeId);
    if (!change) throw new Error(`change not found: ${changeId}`);
    const findingsByTarget = await mapConcurrent(change.repositoryChanges, this.canonicalRepoConcurrency, async (target) => {
      const git = await this.gitRepoAsync(orgId, projectId, target.repoId);
      return scanSecrets(await git.diffAsync(target.baseCommit, target.headCommit));
    });
    return findingsByTarget.flat();
  }

  _submissionRel({ orgId, projectId, principalId, submissionKey }) {
    if (typeof this.store.lockProjectAsync !== 'function' || typeof this.store.transactionAsync !== 'function') {
      throw Object.assign(new Error('recoverable submissions require PostgreSQL'), { code: 'SUBMISSION_STORE_UNSUPPORTED' });
    }
    if (!principalId) throw new Error('recoverable submissions require an authenticated principal');
    if (typeof submissionKey !== 'string' || !/^[A-Za-z0-9._:-]{1,200}$/.test(submissionKey)) throw new Error('invalid submission key');
    return `${this._projectRel(orgId, projectId)}/submissions/${digest({ principalId, submissionKey })}.json`;
  }

  async getSubmissionAsync(input) {
    const rel = this._submissionRel(input);
    const receipt = await this.store.readJsonAsync(rel);
    return receipt?.result || null;
  }

  async submitContributionAsync({ orgId, projectId, repoRef, baseCommit, headCommit, intent = '', contributorName = 'contributor', principalId = null, submissionKey = null }) {
    if (submissionKey !== null) {
      const rel = this._submissionRel({ orgId, projectId, principalId, submissionKey });
      return this._projectMutationAsync(orgId, projectId, async () => {
        const repo = await this.resolveRepositoryAsync(orgId, projectId, repoRef);
        if (!repo) throw new Error(`repository not found: ${repoRef}`);
        const requestHash = digest({ version: 1, repoId: repo.id, baseCommit, headCommit, intent, contributorName, principalId });
        const prior = await this.store.readJsonAsync(rel);
        if (prior) {
          if (prior.requestHash !== requestHash) throw Object.assign(new Error('submission key already identifies a different request'), { code: 'SUBMISSION_KEY_CONFLICT' });
          return prior.result;
        }
        const result = await this.submitContributionAsync({ orgId, projectId, repoRef: repo.id, baseCommit, headCommit, intent, contributorName, principalId });
        result.submission = { version: 1, requestHash, committed: true };
        await this._asyncWrite(rel, { version: 1, orgId, projectId, principalId, requestHash, result });
        await this._asyncAudit({ event: 'submission.commit', orgId, projectId, principalId, requestHash, changeId: result.change.id });
        return result;
      });
    }
    const repo = await this.resolveRepositoryAsync(orgId, projectId, repoRef);
    if (!repo) throw new Error(`repository not found: ${repoRef}`);
    const git = this._gitRepoFor(repo, repo.id);
    if (!(await git.hasCommitAsync(headCommit))) throw new Error('head commit not present in repository');
    if (baseCommit && !(await git.hasCommitAsync(baseCommit))) throw new Error('base commit not present in repository');
    if (baseCommit === headCommit) throw new Error('no changes to submit (base == head)');
    const changed = await git.changedFilesAsync(baseCommit, headCommit);
    const findings = scanSecrets(await git.diffAsync(baseCommit, headCommit));
    const nonEmpty = changed.length > 0;
    const footprintArtifact = this._artifactBytes(JSON.stringify({ changedFiles: changed, nonEmpty }));

    const principal = principalId
      ? await this.getPrincipalAsync(principalId)
      : await this.createPrincipalAsync({ type: 'human', name: contributorName });
    if (!principal) throw new Error(`principal not found: ${principalId}`);
    const work = await this.createWorkAsync({ orgId, projectId, intent: intent || `Contribution to ${repo.name}`, type: 'contribution', requester: principal.id });
    await this.claimWorkAsync({ orgId, projectId, workId: work.id, principalId: principal.id });
    const session = await this.startSessionAsync({ orgId, projectId, workId: work.id, principalId: principal.id, baseCommit });
    const change = await this.submitChangeAsync({ orgId, projectId, workId: work.id, sessionId: session.id, baseCommit, headCommit, repositories: [repo.id] });
    const footprint = await this.addEvidenceAsync({
      orgId, projectId, changeId: change.id, subject: 'change footprint', claim: 'change is non-empty', type: 'test', producer: principal.id,
      artifact: footprintArtifact, result: { status: nonEmpty ? 'pass' : 'fail' }, validity: nonEmpty ? 'valid' : 'invalid',
    });
    let securityEvidence = null;
    if (findings.length > 0) {
      securityEvidence = await this.addEvidenceAsync({
        orgId, projectId, changeId: change.id, subject: 'credential scan', claim: 'no credentials in change', type: 'security', producer: principal.id,
        artifact: JSON.stringify({ findings }), result: { status: 'fail', findings }, validity: 'invalid',
      });
    }
    const evaluation = await this.evaluateChangeAsync({ orgId, projectId, changeId: change.id });
    return { work, session, change, evidence: footprint, securityEvidence, findings, evaluation: evaluation.evaluation, interpretation: evaluation.interpretation };
  }

  // --- audit ------------------------------------------------------------
  queryWorkGraph(orgId, projectId, workId) {
    if (typeof this.store.queryWorkGraph === 'function') {
      return this.store.queryWorkGraph(orgId, projectId, workId);
    }

    const work = this.getWork(orgId, projectId, workId);
    if (!work) return null;
    const requester = this.getPrincipal(work.requester);

    const changes = this.listChanges(orgId, projectId)
      .filter((c) => c.workId === workId)
      .map((change) => {
        const session = change.sessionId ? this.getSession(orgId, projectId, change.sessionId) : null;
        return {
          id: change.id,
          change,
          session: session
            ? {
                id: session.id,
                principal: this.getPrincipal(session.principal)
                  ? {
                      id: session.principal,
                      name: this.getPrincipal(session.principal).name,
                    }
                  : null,
              }
            : null,
          evidence: change.evidence
            .map((id) => ({ id, evidence: this.getEvidence(orgId, projectId, id) }))
            .filter((entry) => entry.evidence)
            .map((entry) => ({ id: entry.id, evidence: entry.evidence })),
          decisions: (change.decisions || [])
            .map((id) => ({ id, decision: this.getDecision(orgId, projectId, id) }))
            .filter((entry) => entry.decision)
            .map((entry) => ({ id: entry.id, decision: entry.decision })),
        };
      });

    return {
      work,
      workId,
      requester,
      changes,
    };
  }

  queryPrincipalActivity(orgId, projectId, principalId) {
    if (typeof this.store.queryChangesForPrincipal === 'function') {
      return this.store.queryChangesForPrincipal(orgId, projectId, principalId);
    }

    const evidence = [];
    for (const change of this.listChanges(orgId, projectId)) {
      for (const evidenceId of change.evidence || []) {
        const e = this.getEvidence(orgId, projectId, evidenceId);
        if (e?.producer === principalId) {
          evidence.push({ id: e.id, workId: change.workId, changeId: change.id, evidence: e });
        }
      }
    }

    const decisions = this.store.listJson(`${this._projectRel(orgId, projectId)}/decisions`).map((decisionId) => {
      const d = this.getDecision(orgId, projectId, decisionId);
      if (!d || d.decider !== principalId) return null;
      const change = this.getChange(orgId, projectId, d.changeId);
      return change ? { id: d.id, changeId: d.changeId, decision: d } : null;
    }).filter(Boolean);

    return { principalId, evidence, decisions };
  }

  _workflowRel(orgId, projectId, workflowId) {
    return `${this._projectRel(orgId, projectId)}/workflows/${workflowId}.json`;
  }

  _validateWorkflow({ name, triggers, jobs }, { legacyJobIds = false } = {}) {
    if (typeof name !== 'string' || name.length < 1 || name.length > 160) throw new Error('workflow name must be 1-160 characters');
    if (!Array.isArray(triggers) || triggers.length < 1 || triggers.length > 32 || triggers.some((event) => typeof event !== 'string' || !/^[A-Za-z0-9_.:-]{1,120}$/.test(event))) {
      throw new Error('workflow triggers must contain 1-32 safe event names');
    }
    if (!Array.isArray(jobs) || jobs.length < 1 || jobs.length > 100) throw new Error('workflow jobs must contain 1-100 steps');
    const jobIdList = jobs.map((job, index) => {
      const jobId = job?.payload?.jobId;
      return legacyJobIds ? (jobId || String(index)) : (jobId ?? String(index));
    });
    const jobIds = new Set(jobIdList);
    if (jobIds.size !== jobIdList.length) throw new Error('workflow job IDs must be unique');
    const edges = new Map();
    for (const [index, job] of jobs.entries()) {
      if (!job || typeof job.kind !== 'string' || !/^[A-Za-z0-9_.:-]{1,120}$/.test(job.kind)) throw new Error('workflow job kinds must be safe event names');
      const jobId = jobIdList[index];
      if ((!legacyJobIds && typeof jobId !== 'string') || !/^[A-Za-z0-9_.:-]{1,120}$/.test(jobId)) throw new Error('workflow job IDs must be safe event names');
      assertJsonBudget(job.payload ?? {}, { maxBytes: 16 * 1024, label: 'workflow job payload' });
      const needs = job.payload?.needs == null ? [] : Array.isArray(job.payload.needs) ? job.payload.needs : [job.payload.needs];
      if (needs.length > 100 || needs.some((dependency) => typeof dependency !== 'string' || !jobIds.has(dependency))) {
        throw new Error(`workflow job dependencies are invalid at index ${index}`);
      }
      edges.set(jobId, needs);
    }
    const visiting = new Set();
    const visited = new Set();
    const visit = (id) => {
      if (visiting.has(id)) throw new Error('workflow job dependencies contain a cycle');
      if (visited.has(id)) return;
      visiting.add(id);
      for (const dependency of edges.get(id) || []) visit(dependency);
      visiting.delete(id);
      visited.add(id);
    };
    for (const id of jobIds) visit(id);
  }

  async createWorkflowAsync({ orgId, projectId, name, triggers, jobs, enabled = true, source = null }) {
    this._validateWorkflow({ name, triggers, jobs });
    const id = await nextIdAsync(this.store, 'workflow');
    const workflow = {
      id,
      orgId,
      projectId,
      name,
      version: 1,
      triggers: [...new Set(triggers)],
      jobs: jobs.map((job) => ({ kind: job.kind, payload: job.payload ?? {} })),
      enabled: enabled !== false,
      source,
      createdAt: new Date().toISOString(),
    };
    await this._asyncTransaction(async () => {
      await this._asyncWrite(this._workflowRel(orgId, projectId, id), workflow);
      await this._asyncAudit({ event: 'workflow.create', orgId, projectId, workflowId: id, name, triggers: workflow.triggers });
    });
    return workflow;
  }

  async importGitHubWorkflowAsync({ orgId, projectId, repoId, ref = 'HEAD', path: workflowPath }) {
    if (!repoId || typeof workflowPath !== 'string' || !/^\.github\/workflows\/[^/]+\.ya?ml$/.test(workflowPath)) {
      throw new Error('workflow path must be a .github/workflows/*.yml file');
    }
    // Resolve through the project membership index before constructing any
    // repository path. Besides supporting repository names, this prevents a
    // caller-controlled `repoId` from escaping the project with `..` segments.
    const repo = await this.resolveRepositoryAsync(orgId, projectId, repoId);
    if (!repo) throw new Error(`repository not found: ${repoId}`);
    let raw;
    try {
      raw = await new GitRepo(repo.barePath).showFileAsync(ref, workflowPath, { maxBytes: MAX_WORKFLOW_YAML_BYTES });
    } catch (error) {
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Error('workflow YAML exceeds the Git import byte limit');
      throw error;
    }
    const translated = translateGitHubActions(raw, { path: workflowPath, repoId, ref });
    return this.createWorkflowAsync({ orgId, projectId, ...translated });
  }

  async getWorkflowAsync(orgId, projectId, workflowId) {
    const rel = this._workflowRel(orgId, projectId, workflowId);
    return typeof this.store.readJsonAsync === 'function' ? this.store.readJsonAsync(rel) : this.store.readJson(rel);
  }

  async _listWorkflowIdsAsync(orgId, projectId, options) {
    const rel = `${this._projectRel(orgId, projectId)}/workflows`;
    return typeof this.store.listJsonAsync === 'function'
      ? this.store.listJsonAsync(rel, options)
      : this.store.listJson(rel, options);
  }

  async listWorkflowsAsync(orgId, projectId, { cursor, limit } = {}) {
    const ids = await this._listWorkflowIdsAsync(orgId, projectId, { cursor, limit });
    return (await readJsonBatch(this.store, ids.map((id) => this._workflowRel(orgId, projectId, id)))).filter(Boolean);
  }

  async getWorkflowOverviewAsync(orgId, projectId) {
    const ids = await this._listWorkflowIdsAsync(orgId, projectId, { limit: 1000 });
    const paths = ids.slice(0, 5).map(id => this._workflowRel(orgId, projectId, id));
    return { count: ids.length, workflows: (await readJsonBatch(this.store, paths)).filter(Boolean) };
  }

  async dispatchWorkflowAsync({ orgId, projectId, workflowId = null, event, eventId = null, payload = {}, maxQueueDepth = 100_000, maxWorkflowJobs = 1_000 }) {
    if (typeof event !== 'string' || !/^[A-Za-z0-9_.:-]{1,120}$/.test(event)) throw new Error('event must be a safe event name');
    assertJsonBudget(payload, { maxBytes: 64 * 1024, label: 'event payload' });
    const safeMaxWorkflowJobs = Number.isInteger(maxWorkflowJobs) && maxWorkflowJobs > 0 ? Math.min(maxWorkflowJobs, 100_000) : 1_000;
    const resolvedEventId = eventId ?? randomHex(16);
    if (typeof resolvedEventId !== 'string' || resolvedEventId.length < 1 || resolvedEventId.length > 120) throw new Error('eventId must be a string of 1-120 characters');
    // Preflight the complete catalog before any queue mutation. Keep only
    // matching definitions, bounded by the aggregate job budget.
    const workflows = [];
    let dispatchedJobCount = 0;
    let cursor;
    do {
      const page = workflowId
        ? [await this.getWorkflowAsync(orgId, projectId, workflowId)].filter(Boolean)
        : await this.listWorkflowsAsync(orgId, projectId, { cursor, limit: 1000 });
      for (const workflow of page) {
        if (!workflow.enabled || !workflow.triggers.includes(event)) continue;
        this._validateWorkflow(workflow, { legacyJobIds: true });
        dispatchedJobCount += workflow.jobs.length;
        if (dispatchedJobCount > safeMaxWorkflowJobs) throw new Error('workflow dispatch fanout exceeds configured limit');
        workflows.push(workflow);
      }
      if (workflowId || page.length < 1000) break;
      cursor = page.at(-1).id;
    } while (true);
    // PostgreSQL keeps every workflow batch and its dispatch audit in one
    // transaction, including queue-capacity and later-batch failures.
    return this._asyncTransaction(async () => {
      const runs = [];
      for (const workflow of workflows) {
        const jobKeys = new Map(workflow.jobs.map((definition, step) => [definition.payload?.jobId || String(step), workflowJobKey(orgId, projectId, workflow.id, resolvedEventId, step)]));
        const definitions = workflow.jobs.map((definition, step) => ({
            kind: definition.kind,
            payload: { workflowId: workflow.id, workflowVersion: workflow.version, event, eventId: resolvedEventId, step, input: payload, parameters: definition.payload },
            orgId,
            projectId,
            maxQueueDepth,
            dedupeKey: workflowJobKey(orgId, projectId, workflow.id, resolvedEventId, step),
            dependsOn: (Array.isArray(definition.payload?.needs) ? definition.payload.needs : definition.payload?.needs ? [definition.payload.needs] : []).map((dependency) => jobKeys.get(dependency)).filter(Boolean),
        }));
        const jobs = typeof this.store.enqueueJobsAsync === 'function'
          ? await this.jobs.enqueueBatch({ jobs: definitions, maxQueueDepth })
          : await Promise.all(definitions.map((definition) => this.jobs.enqueue(definition)));
        runs.push({ workflowId: workflow.id, version: workflow.version, jobs });
      }
      await this._asyncAudit({ event: 'workflow.dispatch', orgId, projectId, workflowEvent: event, eventId: resolvedEventId, workflowCount: runs.length });
      return { event, eventId: resolvedEventId, workflows: runs };
    });
  }

  readAudit() {
    return this.store.readAudit();
  }
}

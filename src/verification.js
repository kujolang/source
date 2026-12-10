// Exact-candidate verification contracts. Hashing proves identity/integrity;
// trusted service authorization (not the hash) establishes who may attest.
import { planVerification } from './impact-planner.js';
import { gateAdapters } from './integrations/control-tools.js';
import { digest } from './integration-planner.js';

const hash = /^[a-f0-9]{64}$/;
const oid = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const text = (value) => typeof value === 'string' && value.length > 0 && value.length <= 4096;
const map = (value) => value && typeof value === 'object' && !Array.isArray(value);

function indexVerificationPolicy(policy) {
  if (!map(policy) || !text(policy.version) || !text(policy.securityPolicyVersion) || !Array.isArray(policy.checks) || !policy.checks.length || policy.checks.length > 100) throw new Error('verification policy requires version, security policy version and 1-100 checks');
  const definitions = new Map();
  for (const check of policy.checks) {
    if (!text(check.id) || definitions.has(check.id) || !text(check.version)) throw new Error('invalid or duplicate check identity');
    definitions.set(check.id, check);
    if (check.priority != null && (!Number.isInteger(check.priority) || check.priority < -100 || check.priority > 100)) throw new Error('invalid verification priority');
    if (check.maxAttempts != null && (!Number.isInteger(check.maxAttempts) || check.maxAttempts < 1 || check.maxAttempts > 100)) throw new Error('invalid verification retry limit');
    if (check.dependsOn != null && (!Array.isArray(check.dependsOn) || check.dependsOn.length > 100 || !check.dependsOn.every(text) || new Set(check.dependsOn).size !== check.dependsOn.length)) throw new Error('invalid verification dependencies');
    if (check.adapter != null && !gateAdapters.includes(check.adapter)) throw new Error('unsupported or context-only verification adapter');
    if (check.tier != null && ![0, 1, 2, 3].includes(check.tier)) throw new Error('invalid verification tier');
    if (check.optionalByImpact != null && typeof check.optionalByImpact !== 'boolean') throw new Error('invalid applicability flag');
    if (!Array.isArray(check.command) || !check.command.length || !check.command.every(text)) throw new Error('check requires an explicit command argument array');
    if (!map(check.toolVersions) || !Object.keys(check.toolVersions).length || !Object.values(check.toolVersions).every(text)) throw new Error('check requires pinned tool versions');
    if (!text(check.environment) || !map(check.inputs) || !map(check.externalState)) throw new Error('check requires environment, input and external-state identities');
    if (typeof check.deterministic !== 'boolean' || !Number.isSafeInteger(check.maxAgeMs) || check.maxAgeMs <= 0 || check.maxAgeMs > 7 * 24 * 60 * 60 * 1000) throw new Error('invalid verification reuse lifetime');
    if (!Array.isArray(check.producers) || !check.producers.length || !check.producers.every(text)) throw new Error('check requires trusted producer identities');
  }
  const visited = new Set(); const visiting = new Set();
  const visit = (id) => {
    if (visited.has(id)) return;
    if (visiting.has(id)) throw new Error('verification dependency cycle');
    const check = definitions.get(id);
    if (!check) throw new Error('unknown verification dependency');
    visiting.add(id);
    for (const dependency of check.dependsOn || []) visit(dependency);
    visiting.delete(id); visited.add(id);
  };
  for (const id of definitions.keys()) visit(id);
  return definitions;
}

export function validateVerificationPolicy(policy) {
  indexVerificationPolicy(policy);
  return policy;
}

function exactCandidate(candidate) {
  if (!candidate || !hash.test(candidate.id) || !oid.test(candidate.headCommit) || !oid.test(candidate.tree)) throw new Error('invalid exact candidate identity');
  return { id: candidate.id, commit: candidate.headCommit, tree: candidate.tree };
}

function requiredCheck(definitions, checkId) {
  const check = definitions.get(checkId);
  if (!check) throw new Error('check is not required by active policy');
  return check;
}

function checkIdentity(candidate, policyHash, check) {
  return digest({ version: 1, candidate, policy: policyHash, check });
}

export function verificationIdentity(candidate, policy, checkId) {
  const definitions = indexVerificationPolicy(policy);
  const subject = exactCandidate(candidate);
  const check = requiredCheck(definitions, checkId);
  return checkIdentity(subject, digest(policy), check);
}

// Share policy validation and hashing within one dispatch. Each identity
// still binds the exact candidate, full policy digest and check definition.
export function verificationIdentities(candidate, policy, checkIds) {
  const definitions = indexVerificationPolicy(policy);
  const subject = exactCandidate(candidate);
  const policyHash = digest(policy);
  return new Map(checkIds.map(id => [id, checkIdentity(subject, policyHash, requiredCheck(definitions, id))]));
}

export function createVerificationReceipt({ candidate, policy, checkId, producer, execution, artifactRef, jobRef = null, now = Date.now() }) {
  const definitions = indexVerificationPolicy(policy);
  const subject = exactCandidate(candidate);
  const check = requiredCheck(definitions, checkId);
  const policyHash = digest(policy);
  const identity = checkIdentity(subject, policyHash, check);
  if (!producer || producer.type !== 'service' || !check.producers.includes(producer.id)) throw new Error('untrusted verification producer');
  if (!execution || execution.identity !== identity || execution.commit !== candidate.headCommit || execution.tree !== candidate.tree) throw new Error('execution does not identify the exact candidate');
  if (execution.environment !== check.environment || digest(execution.command) !== digest(check.command) || digest(execution.inputs) !== digest(check.inputs) || digest(execution.toolVersions) !== digest(check.toolVersions) || digest(execution.externalState) !== digest(check.externalState)) throw new Error('execution inputs differ from verification policy');
  if (!['pass', 'fail', 'cancelled', 'timeout'].includes(execution.status) || !Number.isSafeInteger(execution.durationMs) || execution.durationMs < 0) throw new Error('invalid execution outcome');
  if (!Number.isSafeInteger(execution.startedAt) || !Number.isSafeInteger(execution.finishedAt) || execution.finishedAt < execution.startedAt || execution.finishedAt > now || now - execution.startedAt > check.maxAgeMs) throw new Error('execution time is invalid or expired');
  if (!artifactRef || !hash.test(artifactRef.hash)) throw new Error('original execution artifact is required');
  const receipt = {
    version: 1, identity, candidateId: candidate.id, commit: candidate.headCommit, tree: candidate.tree,
    policyHash, checkId, producer: producer.id, execution, artifactRef,
    recordedAt: now, expiresAt: execution.startedAt + check.maxAgeMs,
    provenance: 'authorized-service-attestation',
    ...(jobRef ? { jobRef } : {}),
  };
  const { recordedAt, ...identityFields } = receipt;
  return { ...receipt, id: digest(identityFields) };
}

export function evaluateVerification({ candidate, policy, receipts, now = Date.now(), forReuse = false }) {
  validateVerificationPolicy(policy);
  const plan = planVerification(candidate, policy);
  const selected = new Set(plan.checks.map((check) => check.id));
  const subject = exactCandidate(candidate);
  const policyHash = digest(policy);
  const byIdentity = new Map();
  // Hash each attestation once, scoped to this evaluation (never a trust cache).
  for (const receipt of receipts) {
    const { id, recordedAt, ...content } = receipt;
    if (id !== digest(content) || receipt.candidateId !== candidate.id || receipt.commit !== candidate.headCommit || receipt.tree !== candidate.tree || receipt.policyHash !== policyHash || receipt.provenance !== 'authorized-service-attestation') continue;
    if (!byIdentity.has(receipt.identity)) byIdentity.set(receipt.identity, []);
    byIdentity.get(receipt.identity).push(receipt);
  }
  const checks = policy.checks.filter((check) => selected.has(check.id)).map((check) => {
    const identity = checkIdentity(subject, policyHash, check);
    if (forReuse && !check.deterministic) return { checkId: check.id, satisfied: false, reason: 'environment-dependent check must rerun' };
    // Select the same first element as the stable precedence sort without
    // allocating/sorting every historical execution for this check.
    let latest;
    for (const receipt of byIdentity.get(identity) || []) {
      if (!check.producers.includes(receipt.producer)) continue;
      if (!latest || (latest.execution.finishedAt - receipt.execution.finishedAt || Number(receipt.execution.status === 'pass') - Number(latest.execution.status === 'pass') || latest.recordedAt - receipt.recordedAt || receipt.id.localeCompare(latest.id)) < 0) latest = receipt;
    }
    if (!latest) return { checkId: check.id, satisfied: false, reason: 'no receipt for exact candidate, policy and inputs' };
    if (latest.expiresAt <= now) return { checkId: check.id, satisfied: false, reason: 'receipt expired' };
    if (latest.execution.status !== 'pass') return { checkId: check.id, satisfied: false, reason: `latest execution ${latest.execution.status}`, receiptId: latest.id };
    return { checkId: check.id, satisfied: true, reason: forReuse ? 'identical deterministic verification identity remains valid' : 'exact candidate verified', receiptId: latest.id };
  });
  return { ok: checks.length > 0 && checks.every((check) => check.satisfied), checks, plan };
}

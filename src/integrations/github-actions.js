// Translate a bounded, data-only subset of GitHub Actions YAML into Source's
// workflow contract. Parsing never executes `run`, `uses`, expressions, or
// repository code; those remain untrusted step data for an isolated worker.

import yaml from 'js-yaml';
import { GITHUB_ACTION_JOB_KIND } from '../job-queue.js';
import { assertJsonBudget } from '../json-budget.js';

const EVENT_NAMES = new Set(['push', 'pull_request', 'workflow_dispatch', 'schedule', 'issues', 'issue_comment', 'release']);
export const MAX_WORKFLOW_YAML_BYTES = 1_000_000;

function rejectControls(value, label, controls) {
  const unsupported = controls.find(key => Object.hasOwn(value, key));
  if (unsupported) throw new Error(`${label} uses unsupported GitHub Actions control: ${unsupported}`);
}

function safeText(value, label, max = 16 * 1024) {
  if (typeof value !== 'string' || value.length > max) throw new Error(`${label} must be a bounded string`);
  return value;
}

function normalizeTriggers(value) {
  const raw = typeof value === 'string' ? [value] : Array.isArray(value) ? value : value && typeof value === 'object' ? Object.keys(value) : [];
  const triggers = [...new Set(raw.map((event) => safeText(event, 'workflow event', 120)))];
  if (!triggers.length || triggers.some((event) => !EVENT_NAMES.has(event))) throw new Error('workflow must use at least one supported GitHub event');
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [event, options] of Object.entries(value)) {
      if (options !== null && (!options || typeof options !== 'object' || Array.isArray(options) || Object.keys(options).length)) {
        throw new Error(`GitHub Actions event options are unsupported: ${event}`);
      }
    }
  }
  return triggers;
}

export function translateGitHubActions(raw, { path = '.github/workflows/workflow.yml', repoId = null, ref = 'HEAD' } = {}) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > MAX_WORKFLOW_YAML_BYTES) throw new Error('workflow YAML must be a bounded UTF-8 string');
  let document;
  try {
    document = yaml.load(raw, { schema: yaml.JSON_SCHEMA });
  } catch {
    throw new Error('invalid GitHub Actions YAML');
  }
  assertJsonBudget(document, { maxBytes: MAX_WORKFLOW_YAML_BYTES, label: 'expanded workflow YAML' });
  if (!document || typeof document !== 'object' || Array.isArray(document)) throw new Error('workflow YAML must be an object');
  rejectControls(document, 'workflow', ['concurrency', 'defaults']);
  const triggers = normalizeTriggers(document.on);
  if (!document.jobs || typeof document.jobs !== 'object' || Array.isArray(document.jobs)) throw new Error('workflow YAML must define jobs');
  const jobs = Object.entries(document.jobs);
  if (!jobs.length || jobs.length > 100) throw new Error('workflow YAML must define 1-100 jobs');
  const translated = jobs.map(([jobId, definition]) => {
    if (!/^[A-Za-z0-9_.:-]{1,120}$/.test(jobId)) throw new Error('GitHub Actions job IDs must be safe names');
    if (!definition || typeof definition !== 'object' || Array.isArray(definition)) throw new Error(`job ${jobId} must be an object`);
    rejectControls(definition, 'job', ['if', 'uses', 'strategy', 'concurrency', 'environment', 'defaults', 'timeout-minutes', 'continue-on-error']);
    if (Array.isArray(definition.needs) && definition.needs.length > 100) throw new Error(`job ${jobId} has too many needs dependencies`);
    if (!Array.isArray(definition.steps) || !definition.steps.length) throw new Error(`job ${jobId} must define steps`);
    const steps = definition.steps;
    if (steps.length > 100) throw new Error(`job ${jobId} has too many steps`);
    const boundedSteps = steps.map((step) => {
      if (!step || typeof step !== 'object' || Array.isArray(step)) throw new Error(`job ${jobId} contains an invalid step`);
      rejectControls(step, 'step', ['if', 'working-directory', 'shell', 'env', 'timeout-minutes', 'continue-on-error']);
      const hasRun = Object.hasOwn(step, 'run');
      const hasUses = Object.hasOwn(step, 'uses');
      const command = hasRun ? step.run : step.uses;
      if (hasRun === hasUses || typeof command !== 'string' || !command.length)
        throw new Error(`job ${jobId} steps require exactly one nonempty run or uses field`);
      return {
        name: typeof step.name === 'string' ? step.name.slice(0, 240) : undefined,
        uses: typeof step.uses === 'string' ? safeText(step.uses, 'workflow action reference', 500) : undefined,
        run: typeof step.run === 'string' ? safeText(step.run, 'workflow run step') : undefined,
        with: step.with && typeof step.with === 'object' ? step.with : undefined,
      };
    });
    return {
      kind: GITHUB_ACTION_JOB_KIND,
      payload: {
        jobId,
        runsOn: typeof definition['runs-on'] === 'string' ? safeText(definition['runs-on'], 'workflow runs-on', 120) : 'self-hosted',
        needs: Array.isArray(definition.needs) ? definition.needs : definition.needs || [],
        permissions: definition.permissions && typeof definition.permissions === 'object' ? definition.permissions : {},
        env: definition.env && typeof definition.env === 'object' ? definition.env : {},
        steps: boundedSteps,
      },
    };
  });
  const name = typeof document.name === 'string' && document.name ? document.name.slice(0, 160) : path.split('/').at(-1);
  return {
    name,
    triggers,
    jobs: translated,
    source: { provider: 'github-actions', repoId, ref, path },
  };
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { Source } from '../src/source.js';
const source = (store = {}) => new Source('/unused', { store });
import { SecretLeaseBroker } from '../src/action-runner.js';
import { createServer } from '../src/api.js';

test('nonfinite resource limits cannot disable admission or byte caps', () => {
  for (const value of [NaN, Infinity, -Infinity]) {
    assert.throws(() => new Source('/unused', { store: {}, maxArtifactBytes: value }), /maxArtifactBytes/);
    for (const key of ['maxActiveLeases', 'leaseMs']) assert.throws(() => new SecretLeaseBroker({ identity: 'a', resolve: async () => ({}), audit: () => {}, [key]: value }), new RegExp(key));
    for (const key of ['maxJsonBodyBytes','maxGitBodyBytes','maxGitResponseBytes','maxJobPayloadBytes','maxJobQueueDepth','maxWorkflowJobs','maxChunkedGitBodyBytes','maxConnections']) assert.throws(() => createServer(source(), { [key]: value }), new RegExp(key));
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

for (const [command, numericOption] of [
  ['replicate-postgres', 'batch-size'],
  ['failover-drill', 'timeout-ms'],
]) {
  test(`${command} fails closed on malformed options without disclosing values`, () => {
    const run = (...args) => spawnSync(process.execPath, [`scripts/${command}.js`, ...args], { encoding: 'utf8', timeout: 5000 });
    const connections = ['--source-url', 'postgresql://fixture.invalid/source', '--target-url', 'postgresql://fixture.invalid/peer'];
    assert.match(run('--help').stdout, /^Usage:/);
    for (const [args, reason] of [
      [['--source-url', connections[1]], /source-url and --target-url are required/],
      [[...connections, '--dry-run'], /invalid replication options/],
      [[...connections, '--source-url', connections[1]], /duplicate replication option/],
      [[...connections, `--${numericOption}`, '0'], /must be a positive integer/],
      [[...connections, 'postgresql://user:fixture-secret@fixture.invalid/db'], /invalid replication options/],
    ]) {
      const result = run(...args);
      assert.equal(result.status, 1);
      assert.match(result.stderr, reason);
      assert.doesNotMatch(result.stderr, /fixture-secret/);
    }
  });
}

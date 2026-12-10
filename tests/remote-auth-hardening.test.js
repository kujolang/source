import test from 'node:test';
import assert from 'node:assert/strict';
import { authenticatedGit } from '../src/remote.js';

test('explicit Source credentials disable ambient helper and interactive authentication', async () => {
  const run = authenticatedGit('fixture', 'https://source.invalid/git/O/P/R.git', '.', { runGit: async (args, _cwd, { env }) => {
    assert.ok(args.includes('credential.helper='));
    assert.ok(args.includes('core.askPass='));
    assert.equal(env.GIT_TERMINAL_PROMPT, '0');
    assert.equal(env.GIT_ASKPASS, '');
    assert.equal(env.SSH_ASKPASS, '');
    return 'ok';
  } });
  assert.equal(await run(['ls-remote']), 'ok');
});

test('HTTP authentication rejection never invokes an ambient Git credential helper', async t => {
  const { createServer: httpServer } = await import('node:http');
  const { mkdtemp, writeFile, access, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { default: path } = await import('node:path');
  const { git } = await import('../src/remote.js');
  const root = await mkdtemp(path.join(tmpdir(), 'source-auth-helper-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const helper = path.join(root, 'helper');
  const marker = path.join(root, 'invoked');
  await writeFile(helper, '#!/bin/sh\nprintf invoked > "$SOURCE_HELPER_MARKER"\n', { mode: 0o700 });
  const server = httpServer((_req, res) => { res.writeHead(401, { 'www-authenticate': 'Basic realm="source"' }); res.end(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/git/O/P/R.git`;
  const run = authenticatedGit('invalid-fixture', url, root, {
    runGit: (args, cwd, options) => git(args, cwd, { ...options, env: { ...options.env, SOURCE_HELPER_MARKER: marker, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: helper } }),
  });
  await assert.rejects(run(['ls-remote', url]), /check credentials/);
  await assert.rejects(access(marker), { code: 'ENOENT' });
});

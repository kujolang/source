import { freshSource, seedRepo } from "../../tests/helpers.js";
import { startServer } from "../../src/api.js";
import { git } from "../../src/remote.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import assert from "node:assert/strict";
export async function demo() {
  const { src, org, project, human, agent, dir } = freshSource();
  let server, cwd;
  try {
    const seed = seedRepo(src, org.id, project.id);
    cwd = seed.work;
    const target = src.createRepository({
      orgId: org.id,
      projectId: project.id,
      name: "secondary",
    });
    server = await startServer(src, { port: 0, host: "127.0.0.1" });
    const url =
      "http://127.0.0.1:" +
      server.address().port +
      "/git/" +
      org.id +
      "/" +
      project.id +
      "/" +
      target.id +
      ".git";
    const run = (...args) => git(args, cwd);
    async function cli(principal, ...args) {
      const cap = src.capabilities.issue({
        principalId: principal.id,
        scope: { org: org.id, project: project.id },
        allowed:
          principal === agent
            ? ["read_source", "git_push", "submit_change"]
            : ["read_source", "git_push"],
      });
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [resolve("../../bin/source.js"), "--store", "json", ...args],
        { cwd, env: { ...process.env, SOURCE_CREDENTIAL: cap.credential } },
      );
      return JSON.parse(stdout);
    }
    const origin = "git@github.com:example/project.git";
    await run("branch", "--set-upstream-to=origin/main", "main");
    await run("remote", "set-url", "origin", origin);
    await run("tag", "v1");
    await run("branch", "release");
    const result = await cli(human, "sync", "--url", url);
    assert.equal(result.remote, "source");
    const refs = ["main", "release", "v1"];
    for (const ref of refs)
      assert.equal(await git(["rev-parse", ref], target.barePath), seed.head);
    const upstream = await run("rev-parse", "--abbrev-ref", "main@{upstream}");
    assert.equal(upstream, "origin/main");
    await run("switch", "-c", "docs");
    writeFileSync(cwd + "/README.md", "# Review guide\n");
    await run("add", "README.md");
    await run("commit", "-m", "Document review");
    const proposal = await cli(agent, "submit", "--intent", "Document review");
    const { work, session, change, evidence } = proposal;
    assert.equal(session.principal, agent.id);
    assert.equal(change.headCommit, await run("rev-parse", "HEAD"));
    assert.ok(
      src.gitRepo(org.id, project.id, target.id).hasCommit(change.headCommit),
    );
    assert.equal(change.sessionId, session.id);
    assert.ok(
      src.getWork(org.id, project.id, work.id).changes.includes(change.id),
    );
    assert.ok(
      src
        .getChange(org.id, project.id, change.id)
        .evidence.includes(evidence.id),
    );
    assert.equal(await git(["rev-parse", "main"], target.barePath), seed.head);
    assert.equal(await run("remote", "get-url", "origin"), origin);
    return {
      sync: { origin, remote: result.remote, upstream, refs },
      submit: {
        work: work.id,
        session: session.id,
        change: change.id,
        evidence: evidence.id,
        mainUnchanged: true,
      },
    };
  } finally {
    if (server) {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    }
    for (const path of [cwd, dir])
      if (path) rmSync(path, { recursive: true, force: true });
  }
}

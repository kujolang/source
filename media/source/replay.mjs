import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
const file = process.argv.find((x) => x.endsWith("/report.json"));
const read = (f) => JSON.parse(readFileSync(f, "utf8"));
const saved = process.argv.includes("--record") ? null : read("proof.json");
let proof = saved;
if (file) {
  const report = read(file);
  assert.ok(
    report.ok &&
      report.overlapMs > 0 &&
      !report.llmAgents &&
      report.profile === "local-scripted-clients",
  );
  const root = dirname(file);
  const {
    finalCommit,
    finalSettings,
    recovery,
    decisions,
    approvals,
    profile,
  } = report;
  const clients = report.clients.map(
    ({
      label,
      workId,
      sessionId,
      changeId,
      head,
      unauthorizedApprovalStatus,
    }) => ({
      label,
      workId,
      sessionId,
      changeId,
      head: head.slice(0, 8),
      unauthorizedApprovalStatus,
    }),
  );
  const git = (name) =>
    execFileSync("git", ["show", finalCommit + ":" + name], {
      cwd: join(root, "agent-pages"),
      encoding: "utf8",
    });
  assert.deepEqual(JSON.parse(git("settings.json")), finalSettings);
  const docs = git("README.md").trim().split("\n").at(-1);
  proof = {
    profile,
    approvals,
    clients,
    recovery,
    decisions,
    before: read(join(root, "seed/settings.json")),
    finalSettings,
    docs,
    finalCommit: finalCommit.slice(0, 8),
  };
}
assert.ok(proof);
assert.deepEqual(
  proof.clients.map((c) => c.label),
  ["agent-theme", "agent-docs", "agent-pages"],
);
assert.ok(proof.clients.every((c) => c.unauthorizedApprovalStatus === 403));
assert.deepEqual(
  proof.recovery.map((r) => [r.staleRejected, r.mergeConflict]),
  [
    [true, false],
    [true, true],
  ],
);
assert.deepEqual(
  proof.clients.slice(1).map((c) => c.changeId),
  proof.recovery.map((r) => r.originalChange),
);
assert.deepEqual(proof.before, { theme: "light", pageSize: 10 });
assert.deepEqual(proof.finalSettings, { theme: "dark", pageSize: 20 });
assert.equal(proof.docs, "Changes require evidence and review.");
assert.equal(proof.decisions.length, 3);
if (!saved) writeFileSync("proof.json", JSON.stringify(proof, null, 2) + "\n");
else if (file)
  for (const k of ["profile", "approvals", "before", "finalSettings", "docs"])
    assert.deepEqual(proof[k], saved[k]);
console.log(
  "Verified scripted proposals, stale revisions, conflict recovery and final files",
);

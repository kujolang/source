import { demo } from "./demo.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const root = "../../docs/validation/benchmarks/agents-250-repos-";
const run = read(root + "10-telemetry.json"),
  hot = read(root + "1-header-timeouts.json");
assert.ok(JSON.stringify(hot).includes("ERR_HTTP_REQUEST_TIMEOUT"));
assert.equal(run.raw.proposals.length, 250);
const {
  sourceRevision,
  date,
  agents,
  repositories,
  profile,
  correctness,
  comparison,
  concurrency,
} = run;
assert.deepEqual(
  [
    run.status,
    agents,
    concurrency.agentProcesses,
    repositories,
    hot.status,
    hot.repositories,
    hot.phase,
  ],
  ["passed", 250, 250, 10, "failed", 1, "submission"],
);
assert.ok(
  correctness.allProposalsRetained &&
    correctness.baselineTreeEquality &&
    correctness.exactVerifiedPromotion,
);
assert.deepEqual(
  [
    comparison.sourceChecks,
    comparison.baselineChecks,
    comparison.checksAvoided,
  ],
  [10, 250, 240],
);
const proposals = run.raw.proposals
  .map(
    ({
      index,
      repoIndex,
      workId,
      sessionId,
      changeId,
      evidenceId,
      headCommit,
    }) => ({
      index,
      repoIndex,
      workId,
      sessionId,
      changeId,
      evidenceId,
      commit: headCommit.slice(0, 8),
    }),
  )
  .sort((a, b) => a.index - b.index);
assert.equal(new Set(proposals.map((p) => p.commit)).size, 250);
for (let i = 0; i < 10; i++)
  assert.equal(proposals.filter((p) => p.repoIndex === i).length, 25);
const proof = {
  sourceRevision,
  date,
  agents,
  repositories,
  profile,
  correctness,
  comparison,
  singleRepo: { status: hot.status, phase: hot.phase },
  proposals,
  ...(await demo()),
};
assert.deepEqual(proof.submit, {
  work: "W1",
  session: "S1",
  change: "C1",
  evidence: "E1",
  mainUnchanged: true,
});
if (process.argv.includes("--record"))
  writeFileSync("proof.json", JSON.stringify(proof, null, 2) + "\n");
assert.deepEqual(read("proof.json"), proof);
console.log(
  "Verified both benchmark reports, 250 linked proposals, secondary sync and local agent submission",
);

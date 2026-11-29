import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { evaluateVerification, createVerificationReceipt, verificationIdentity } from '../../../../src/verification.js';
import { planVerification } from '../../../../src/impact-planner.js';
const results = { verification: [], impact: [] };
const summary = times => ({ samplesMs: times, medianMs: [...times].sort((a,b)=>a-b)[2] });
for (const checks of [1, 10, 50, 100]) {
  const now = Date.now(), candidate = { id: 'a'.repeat(64), headCommit: 'b'.repeat(40), tree: 'c'.repeat(40) };
  const policy = { version: '1', securityPolicyVersion: '1', checks: Array.from({length: checks}, (_,i)=>({ id:`check${i}`, version:'1', command:['node','--test'], toolVersions:{node:process.version}, environment:'fixture', inputs:{}, externalState:{}, deterministic:true, maxAgeMs:3600000, producers:['service'] })) };
  const identities=policy.checks.map(c=>verificationIdentity(candidate,policy,c.id));
  const receipts=Array.from({length:1000},(_,i)=>{
    const index=i%checks, check=policy.checks[index];
    return createVerificationReceipt({candidate,policy,checkId:check.id,producer:{id:'service',type:'service'},now,artifactRef:{hash:'d'.repeat(64)},execution:{identity:identities[index],commit:candidate.headCommit,tree:candidate.tree,command:check.command,toolVersions:check.toolVersions,environment:check.environment,inputs:{},externalState:{},status:'pass',startedAt:now-2000+i,finishedAt:now-1999+i,durationMs:1}});
  });
  const expected=evaluateVerification({candidate,policy,receipts,now}); assert.equal(expected.ok,true);
  const times=[];
  for(let i=0;i<5;i++){const at=performance.now();assert.deepEqual(evaluateVerification({candidate,policy,receipts,now}),expected);times.push(performance.now()-at);}
  let visits=0;
  const observed=receipts.map(r=>Object.defineProperty({...r},'version',{enumerable:true,get(){visits++;return r.version;}}));
  assert.deepEqual(evaluateVerification({candidate,policy,receipts:observed,now}),expected);
  assert.equal(visits,checks*1000);
  results.verification.push({checks,receipts:1000,receiptVersionReads:visits,...summary(times)});
}
for(const edges of [50,100,200]){
  const name=i=>`unit/${String(i).padStart(5,'0')}/`;
  const chain=Array.from({length:edges},(_,i)=>({from:name(i+1),to:name(i)}));
  const candidate={proposals:[{files:[{from:name(0)+'file.js',to:name(0)+'file.js'}]}]};
  const base={checks:[{id:'pre',tier:0},{id:'combined',tier:2},{id:'optional',tier:1,optionalByImpact:true,paths:[name(edges)]}]};
  const measure=dependencies=>{
    const policy={...base,impact:{version:'1',complete:true,coverage:['unit/'],dependencies}};
    const expected=planVerification(candidate,policy);assert.equal(expected.conservative,false);assert.equal(expected.affected.length,edges+1);
    const times=[];for(let i=0;i<5;i++){const at=performance.now();assert.deepEqual(planVerification(candidate,policy),expected);times.push(performance.now()-at);}
    let visits=0;
    const observed=dependencies.map(e=>({...e,get to(){visits++;return e.to;}}));
    assert.deepEqual(planVerification(candidate,{...policy,impact:{...policy.impact,dependencies:observed}}),expected);
    return {...summary(times),edgeTargetReads:visits,selected:expected.checks.map(c=>c.id),affected:expected.affected};
  };
  const forward=measure(chain), reverse=measure([...chain].reverse()); assert.deepEqual(forward.affected,reverse.affected);assert.deepEqual(forward.selected,reverse.selected);
  delete forward.affected;delete reverse.affected;
  results.impact.push({edges,forward,reverse});
}
writeFileSync(process.argv[2],JSON.stringify({node:process.version,method:'five warm samples; real pure functions; accessor counts measured separately from timings; same logical dependency closure in both orders',...results},null,2)+'\n',{flag:'wx'});

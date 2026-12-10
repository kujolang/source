import { PostgresStore } from '../../../../src/postgres-store.js';
import assert from 'node:assert/strict';
import { writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { freshSource, seedRepo } from '../../../../tests/helpers.js';
import { verificationIdentity } from '../../../../src/verification.js';
import { IntegrationPlanner } from '../../../../src/integration-planner.js';
const f=freshSource();let cwd;const originalGit=IntegrationPlanner.prototype.git;
const result={};
assert.ok(process.env.SOURCE_TEST_DATABASE_URL, 'disposable database required');
const pg=new PostgresStore({dsn:process.env.SOURCE_TEST_DATABASE_URL,schema:`perf_broker_${process.pid}`});
pg.migrateFromStore(f.src.store);f.src.store=pg;
try{
 const {src,org,project,human,service,agent}=f;const seeded=seedRepo(src,org.id,project.id);cwd=seeded.work;
 const git=(...args)=>execFileSync('git',args,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
 const scope={orgId:org.id,projectId:project.id,repoId:seeded.repo.id,principalId:human.id};
 const check={id:'verify',version:'1',command:['node','--test'],toolVersions:{node:process.version},environment:'fixture',inputs:{},externalState:{},deterministic:true,maxAgeMs:3600000,producers:[service.id]};
 const policy={version:'1',securityPolicyVersion:'1',checks:[check]};await src.integration.configure({...scope,policy});
 writeFileSync(path.join(cwd,'new'),'new');git('add','.');git('commit','-m','new');git('push','origin','HEAD:refs/heads/proposal');
 const work=src.createWork({...scope,intent:'fixture',requester:agent.id});src.claimWork({...scope,workId:work.id,principalId:agent.id});
 const session=src.startSession({...scope,workId:work.id,principalId:agent.id,baseCommit:seeded.head});
 const change=src.submitChange({...scope,workId:work.id,sessionId:session.id,repositories:[seeded.repo.id],baseCommit:seeded.head,headCommit:git('rev-parse','HEAD')});
 const report=await src.planIntegrationAsync({...scope,changeIds:[change.id]});const input={...scope,candidateId:report.candidate.id};
 const now=Date.now()-1000;
 for(let i=0;i<16;i++)await src.integration.record({...input,principalId:service.id,checkId:check.id,output:'same output',execution:{identity:verificationIdentity(report.candidate,policy,check.id),commit:report.candidate.headCommit,tree:report.candidate.tree,command:check.command,toolVersions:check.toolVersions,environment:check.environment,inputs:{},externalState:{},status:'pass',startedAt:now+i,finishedAt:now+i+1,durationMs:1}});
 const originalRead=src.store.readJsonAsync.bind(src.store);let calls,gitCalls,batches;
 const originalBatch=pg.readJsonManyAsync.bind(pg);pg.readJsonManyAsync=async paths=>{batches.push(paths.length);return originalBatch(paths);};
 src.store.readJsonAsync=async rel=>{calls.push(rel);return originalRead(rel);};
 IntegrationPlanner.prototype.git=async function(...args){gitCalls++;return originalGit.apply(this,args);};
 for(const operation of ['evaluate','status','accept']){
  calls=[];gitCalls=0;batches=[];const value=await src.integration[operation](input);
  if(operation==='evaluate')assert.equal(value.ok,true);
  result[operation]={bulkReadSizes:[...batches],jsonReads:calls.length,receiptReads:calls.filter(p=>p.includes('/receipts/')).length,proposalReads:calls.filter(p=>p.endsWith(`/changes/${change.id}.json`)).length,gitSubprocesses:gitCalls};
 }
 // Hold actual planner assembly to demonstrate the lock's lifetime, not latency.
 const originalAssemble=IntegrationPlanner.prototype.assemble;let entered,release;
 const reached=new Promise(r=>{entered=r;});const held=new Promise(r=>{release=r;});
 IntegrationPlanner.prototype.assemble=async function(...args){entered();await held;return originalAssemble.apply(this,args);};
 try{
  const planning=src.planIntegrationAsync({...scope,changeIds:[change.id]});await reached;
  let sameEntered=false,otherEntered=false;
  const same=src._projectMutationAsync(org.id,project.id,async()=>{sameEntered=true;});
  await src._projectMutationAsync(org.id,'OtherProject',async()=>{otherEntered=true;});
  await new Promise(setImmediate);assert.equal(sameEntered,true);assert.equal(otherEntered,true);
  result.lock={sameProjectMutationBlockedDuringAssembly:false,otherProjectProceeds:true};
  release();await planning;await same;assert.equal(sameEntered,true);
 }finally{release?.();IntegrationPlanner.prototype.assemble=originalAssemble;}
 writeFileSync(process.argv[2],JSON.stringify(result,null,2)+'\n',{flag:'wx'});
}finally{await pg.pool.query(`DROP SCHEMA "${pg.schema}" CASCADE`);await pg.closeAsync();IntegrationPlanner.prototype.git=originalGit;rmSync(f.dir,{recursive:true,force:true});if(cwd)rmSync(cwd,{recursive:true,force:true});}

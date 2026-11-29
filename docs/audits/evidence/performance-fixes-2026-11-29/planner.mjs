import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { IntegrationPlanner } from '../../../../src/integration-planner.js';
const results=[];
for(const [shape,count] of [['independent',12],['chain',12],['chain',24]]){
 const root=mkdtempSync(path.join(tmpdir(),'source-planner-probe-'));const cwd=path.join(root,'work'),bare=path.join(root,'repo.git');mkdirSync(cwd);
 const git=(...args)=>execFileSync('git',args,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
 try{
  git('init','--bare',bare);git('init','-b','main');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
  writeFileSync(path.join(cwd,'base'),'base');git('add','.');git('commit','-m','base');const base=git('rev-parse','HEAD');git('push',bare,'HEAD:refs/heads/main');
  const proposals=[];let previous=base;
  for(let i=0;i<count;i++){
   const parent=shape==='chain'?previous:base;git('checkout','--detach',parent);writeFileSync(path.join(cwd,`file${i}`),String(i));git('add','.');git('commit','-m',`change${i}`);const head=git('rev-parse','HEAD');git('push',bare,`HEAD:refs/heads/proposal${i}`);
   proposals.push({id:`P${String(i).padStart(3,'0')}`,baseCommit:parent,headCommit:head});previous=head;
  }
  const planner=new IntegrationPlanner(bare);const original=planner.git.bind(planner);const commands={};
  planner.git=async(...args)=>{const key=args[0].slice(0,args[0][0]==='merge-base'?2:1).join(' ');commands[key]=(commands[key]||0)+1;return original(...args);};
  const report=await planner.assemble({baseCommit:base,proposals});assert.equal(report.candidate.proposals.length,count);assert.deepEqual(report.conflicts,[]);assert.deepEqual(report.rejected,[]);
  for(const p of proposals)git('--git-dir',bare,'merge-base','--is-ancestor',p.headCommit,report.candidate.headCommit);
  results.push({shape,count,commands,allProposalsRetained:true});
 }finally{rmSync(root,{recursive:true,force:true});}
}
writeFileSync(process.argv[2],JSON.stringify({node:process.version,method:'real Git; count assembly subprocesses only; setup and correctness ancestry checks excluded; no throughput claim',results},null,2)+'\n',{flag:'wx'});

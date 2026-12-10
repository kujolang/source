import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, openSync, writeSync, closeSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../../../../src/store.js';
import { CapabilityService } from '../../../../src/capability.js';
import { exportCandidate } from '../../../../src/candidate-executor.js';
import { digest } from '../../../../src/integration-planner.js';
const root=mkdtempSync(path.join(tmpdir(),'source-resource-probe-'));const result={};
try{
 const store=new Store(path.join(root,'store'));
 for(let i=0;i<1000;i++)store.writeJson(`capabilities/C${i}.json`,{id:`C${i}`,credential:`fixture-${i}`});
 const caps=new CapabilityService(store);let reads=0;const original=store.readJson.bind(store);store.readJson=p=>{reads++;return original(p);};
 assert.equal((await caps.lookupAsync('fixture-0')).id,'C0');const cold=reads;reads=0;
 assert.equal((await caps.lookupAsync('fixture-0')).id,'C0');const warm=reads;reads=0;caps._cacheAt=0;
 assert.equal((await caps.lookupAsync('fixture-0')).id,'C0');
 result.capabilities={grants:1000,coldSynchronousRecordReads:cold,warmRecordReads:warm,expiredRefreshSynchronousReads:reads};
 const cwd=path.join(root,'repo'),workspace=path.join(root,'export');mkdirSync(cwd);mkdirSync(workspace);
 const git=(...args)=>execFileSync('git',args,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
 git('init','-b','main');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
 const fd=openSync(path.join(cwd,'large.bin'),'w');const chunk=Buffer.alloc(1024*1024,120);for(let i=0;i<64;i++)writeSync(fd,chunk);closeSync(fd);
 git('add','.');git('commit','-m','fixture');const candidate={headCommit:git('rev-parse','HEAD'),tree:git('rev-parse','HEAD^{tree}')};candidate.id=digest(candidate);
 global.gc?.();const before=process.memoryUsage();let peakExternal=before.external;
 const timer=setInterval(()=>{peakExternal=Math.max(peakExternal,process.memoryUsage().external);},5);
 let exported;try{exported=await exportCandidate({repository:path.join(cwd,'.git'),candidate,workspace});}finally{clearInterval(timer);}
 const after=process.memoryUsage();peakExternal=Math.max(peakExternal,after.external);
 assert.equal(statSync(path.join(workspace,'large.bin')).size,64*1024*1024);
 result.export={...exported,baselineExternalBytes:before.external,observedPeakExternalBytes:peakExternal,externalDeltaBytes:peakExternal-before.external,method:'single 64 MiB regular file; periodic external memory sampling plus post-call sample; one process; --expose-gc before export; sampling may miss peaks; not an RSS or concurrency benchmark'};
 writeFileSync(process.argv[2],JSON.stringify(result,null,2)+'\n',{flag:'wx'});
}finally{rmSync(root,{recursive:true,force:true});}

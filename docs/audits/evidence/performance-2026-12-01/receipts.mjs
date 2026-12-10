import { pathToFileURL } from 'node:url';
import path from 'node:path';
const {digest}=await import(pathToFileURL(path.resolve('src/integration-planner.js')));
const {verificationIdentity,evaluateVerification}=await import(pathToFileURL(path.resolve('src/verification.js')));
const candidate={id:'a'.repeat(64),headCommit:'b'.repeat(40),tree:'c'.repeat(40)};
const check={id:'check',version:'1',command:['test'],toolVersions:{node:'26'},environment:'test',inputs:{},externalState:{},deterministic:true,maxAgeMs:60000,producers:['service']};
const policy={version:'1',securityPolicyVersion:'1',checks:[check]};
const identity=verificationIdentity(candidate,policy,'check');
let comparisons=0;
let seed=123;const receipts=Array.from({length:10000},(_,i)=>{seed=(seed*1664525+1013904223)>>>0;const content={version:1,identity,candidateId:candidate.id,commit:candidate.headCommit,tree:candidate.tree,policyHash:digest(policy),checkId:'check',producer:'service',execution:{finishedAt:seed%10000,status:i%3?'pass':'fail'},expiresAt:60000,provenance:'authorized-service-attestation'};return{...content,id:digest(content),recordedAt:i};});
const nativeSort=Array.prototype.sort;Array.prototype.sort=function(fn){return nativeSort.call(this,fn&&((a,b)=>{if(a?.execution&&b?.execution)comparisons++;return fn(a,b);}));};
try{const trials=[];for(let i=0;i<7;i++){comparisons=0;const start=performance.now();const result=evaluateVerification({candidate,policy,receipts,now:20000});trials.push({ms:performance.now()-start,receiptSortComparisons:comparisons,result});}console.log(JSON.stringify({node:process.version,trials},null,2));}finally{Array.prototype.sort=nativeSort;}

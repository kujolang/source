import { mkdtempSync,rmSync } from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
const root=process.cwd();
const {SqliteStore}=await import(pathToFileURL(path.join(root,'src/sqlite-store.js')));
const {readJsonBatch}=await import(pathToFileURL(path.join(root,'src/store-batch.js')));
const {Source}=await import(pathToFileURL(path.join(root,'src/source.js')));
const {renderProjectAsync}=await import(pathToFileURL(path.join(root,'src/web.js')));
const dir=mkdtempSync(path.join(tmpdir(),'source-perf-dec1-'));
const store=new SqliteStore(dir);
try {
 const paths=Array.from({length:1000},(_,i)=>`records/${i}.json`);
 store.transaction(()=>paths.forEach((p,i)=>store.writeJson(p,{i,text:'x'.repeat(128)})));
 let prepares=0,admissions=0;
 const prepare=store.db.prepare.bind(store.db);store.db.prepare=(...a)=>{prepares++;return prepare(...a);};
 const acquire=store._admission.acquire.bind(store._admission);store._admission.acquire=(...a)=>{admissions++;return acquire(...a);};
 const trials=[];
 for(let n=0;n<7;n++){prepares=admissions=0;const start=performance.now();const rows=await readJsonBatch(store,paths);trials.push({ms:performance.now()-start,prepares,admissions,rows:rows.length,sum:rows.reduce((a,r)=>a+r.i,0)});}
 let active=0,peak=0;const ids=Array.from({length:1000},(_,i)=>`R${i}`);
 const src={getProjectAsync:async()=>({id:'P1',name:'p',slug:'p',repositories:ids}),listWorkAsync:async()=>[],listChangesAsync:async()=>[],listWorkflowsAsync:async()=>[],getRepositoryAsync:async(o,p,id)=>{peak=Math.max(peak,++active);await new Promise(r=>setImmediate(r));active--;return{id,name:id,defaultBranch:'main',visibility:'private'};}};
 const html=await renderProjectAsync(src,'O1','P1');
 let dactive=0,dpeak=0; const fake={readJsonAsync:async p=>{dpeak=Math.max(dpeak,++dactive);await new Promise(r=>setImmediate(r));dactive--;return{id:p};}};
 const source=new Source(dir,{store:fake});const decisions=await source.getDecisionManyAsync('O1','P1',ids);
 console.log(JSON.stringify({node:process.version,sqlite:trials,web:{peak,cards:(html.match(/source-repo-card__top/g)||[]).length},decisions:{peak:dpeak,count:decisions.length}},null,2));
}finally{store.db.close();rmSync(dir,{recursive:true,force:true});}

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import { SqliteStore } from '../src/sqlite-store.js';
import { Source } from '../src/source.js';
import { CapabilityService } from '../src/capability.js';
function fixture(t) { const root = mkdtempSync(path.join(tmpdir(), 'source-hardening-nov30-')); const store = new SqliteStore(root); t.after(() => { store.db.close(); rmSync(root, {recursive:true,force:true}); }); return { store, root, src:new Source(root,{store}) }; }
test('SQLite async creation rolls back every record on audit failure', async t => {
 const {store,src}=fixture(t); const org=src.createOrg({name:'o',slug:'o'}); const project=src.createProject({orgId:org.id,name:'p',slug:'p'});
 const count=()=>store.db.prepare('SELECT count(*) AS n FROM records').get().n; const before=count(); store.audit=()=>{throw Error('audit fault');};
 for(const create of [()=>src.createOrgAsync({name:'x',slug:'x'}),()=>src.createProjectAsync({orgId:org.id,name:'x',slug:'x'}),()=>src.createPrincipalAsync({type:'agent',name:'x'}),()=>src.createWorkflowAsync({orgId:org.id,projectId:project.id,name:'x',triggers:['push'],jobs:[{kind:'test'}]})]) {await assert.rejects(create(),/audit fault/);assert.equal(count(),before);}
});
test('SQLite serializes independent async work and excludes unrelated synchronous access', async t=>{
 const {store}=fixture(t); const entered=Promise.withResolvers(), gate=Promise.withResolvers();
 const first=store.transactionAsync(async()=>{await store.writeJsonAsync('first.json',{n:1});entered.resolve();await gate.promise;throw Error('rollback');});
 const rejection=assert.rejects(first,/rollback/);await entered.promise;
 try {assert.throws(()=>store.writeJson('outsider.json',{}),{code:'SQLITE_TRANSACTION_BUSY'});assert.throws(()=>store.readJson('first.json'),{code:'SQLITE_TRANSACTION_BUSY'});}finally{gate.resolve();}
 const second=store.writeJsonAsync('second.json',{n:2});await Promise.all([rejection,second]);assert.equal(store.readJson('first.json'),null);assert.deepEqual(store.readJson('second.json'),{n:2});assert.equal(store.readJson('outsider.json'),null);
});
test('SQLite nested async transactions compose and detached contexts expire',async t=>{
 const {store}=fixture(t);const gate=Promise.withResolvers();let detached;
 await store.transactionAsync(async()=>{store.writeJson('sync.json',{});await store.transactionAsync(async()=>{await store.writeJsonAsync('nested.json',{});});detached=gate.promise.then(()=>store.writeJsonAsync('late.json',{}));});
 gate.resolve();await assert.rejects(detached,/no longer active/);assert.equal(store.readJson('late.json'),null);assert.deepEqual(store.readJson('nested.json'),{});
});
test('SQLite synchronous transaction refuses asynchronous callbacks without committing writes',async t=>{
 const {store}=fixture(t);assert.throws(()=>store.transaction(async()=>{store.writeJson('bad.json',{});await turn();store.writeJson('late.json',{});}),/synchronous/);await turn();assert.equal(store.readJson('bad.json'),null);assert.equal(store.readJson('late.json'),null);
});
test('SQLite recovers transaction ownership after BEGIN fails',t=>{
 const {store}=fixture(t);const exec=store.db.exec.bind(store.db);let fail=true;store.db.exec=sql=>{if(fail&&sql.startsWith('BEGIN')){fail=false;throw Error('begin fault');}return exec(sql);};
 assert.throws(()=>store.transaction(()=>store.writeJson('a.json',{})),/begin fault/);assert.throws(()=>store.transaction(()=>{store.writeJson('b.json',{});throw Error('rollback');}),/rollback/);assert.equal(store.readJson('b.json'),null);
});
test('SQLite competing async connections make progress without blocking the owning callback',async t=>{
 const {store,root}=fixture(t);const other=new SqliteStore(root);t.after(()=>other.db.close());const entered=Promise.withResolvers(),gate=Promise.withResolvers();
 const first=store.transactionAsync(async()=>{await store.writeJsonAsync('a.json',{});entered.resolve();await gate.promise;});await entered.promise;const second=other.transactionAsync(()=>other.writeJsonAsync('b.json',{}));await turn();gate.resolve();await Promise.all([first,second]);assert.deepEqual(store.readJson('b.json'),{});
});
test('SQLite rate cleanup removes only bounded expired rows and keeps active budgets',t=>{
 const {store}=fixture(t);store.transaction(()=>{const insert=store.db.prepare('INSERT INTO rate_limits VALUES (?,1,1)');for(let i=0;i<2000;i++)insert.run(`old-${i}`);});
 for(let i=0;i<1000;i++)store.allowRateLimit('active',1000,10000,100);assert.equal(store.db.prepare("SELECT count(*) AS n FROM rate_limits WHERE key LIKE 'old-%'").get().n,1000);
 assert.equal(store.allowRateLimit('active',1000,10000,100),false);for(let i=0;i<999;i++)store.allowRateLimit('active',1000,10000,100);assert.equal(store.db.prepare('SELECT count(*) AS n FROM rate_limits').get().n,1);
});
test('capability authorization fails closed on missing, malformed and exact-boundary expiry',async t=>{
 t.mock.timers.enable({apis:['Date'],now:100000});let expiresAt;const cap={allowed:['read_source'],denied:[],credential:'x'};const svc=new CapabilityService({getCapabilityByCredential:()=>({...cap,expiresAt}),getCapabilityByCredentialAsync:async()=>({...cap,expiresAt})});
 for(const value of [undefined,null,'invalid',new Date(100000).toISOString()]){expiresAt=value;assert.equal(svc.authorize('x','read_source').ok,false);assert.equal((await svc.authorizeAsync('x','read_source')).ok,false);}expiresAt=new Date(100001).toISOString();assert.equal(svc.authorize('x','read_source').ok,true);
});
test('session capability issuance rolls back grant when its audit fails',async t=>{
 const {store,src}=fixture(t);store.audit=()=>{throw Error('audit fault');};await assert.rejects(src.issueSessionCapabilityAsync({orgId:'O1',projectId:'P1',workId:'W1',principalId:'U1'}),/audit fault/);assert.deepEqual(store.listJson('capabilities'),[]);
});
test('large evidence retrieval preserves every requested ID with bounded batch admission',async()=>{
 const sizes=[];const src=new Source('/unused',{store:{readJsonManyAsync:async paths=>{sizes.push(paths.length);assert.ok(paths.length<=1001,'native batch limit');return paths.map(path=>({path,json:{id:path.split('/').at(-1).slice(0,-5)}}));}}});
 const ids=Array.from({length:2505},(_,i)=>`E${i}`);const rows=await src.getEvidenceManyAsync('O1','P1',ids);assert.deepEqual(rows.map(x=>x.id),ids);assert.deepEqual(sizes,[1000,1000,505]);
});
test('human logout revokes the bearer capability for sync and async callers',async t=>{
 const {src}=fixture(t);const human=src.createPrincipal({type:'human',name:'person'});
 for(const asyncMode of [false,true]){const session=await src.createHumanSessionAsync({principalId:human.id});assert.equal((await src.capabilities.authorizeAsync(session.credential,'read_source')).ok,true);if(asyncMode)await src.revokeHumanSessionAsync(session.id);else src.revokeHumanSession(session.id);assert.equal((await src.capabilities.authorizeAsync(session.credential,'read_source')).ok,false);assert.equal(await src.getHumanSessionAsync(session.id),null);}
});
test('human sessions fail closed on missing or malformed persisted expiry',async t=>{
 const {src,store}=fixture(t);const human=src.createPrincipal({type:'human',name:'person'});
 for(const asyncMode of [false,true])for(const expiresAt of [undefined,'invalid']){const session=await src.createHumanSessionAsync({principalId:human.id});store.writeJson(`human-sessions/${session.id}.json`,{...store.readJson(`human-sessions/${session.id}.json`),expiresAt});assert.equal(asyncMode?await src.getHumanSessionAsync(session.id):src.getHumanSession(session.id),null);}
});
test('SQLite async admission bounds queued work and releases capacity on failure',async t=>{
 const root=mkdtempSync(path.join(tmpdir(),'source-hardening-nov30-'));const store=new SqliteStore(root,{maxPending:1});t.after(()=>{store.db.close();rmSync(root,{recursive:true,force:true});});const entered=Promise.withResolvers(),gate=Promise.withResolvers();
 const first=store.transactionAsync(async()=>{entered.resolve();await gate.promise;throw Error('first failed');});const rejected=assert.rejects(first,/first failed/);await entered.promise;const second=store.writeJsonAsync('ok.json',{});
 try{await assert.rejects(store.writeJsonAsync('overflow.json',{}),{code:'DB_ADMISSION_EXHAUSTED'});}finally{gate.resolve();}await Promise.all([rejected,second]);assert.deepEqual(store.readJson('ok.json'),{});assert.equal(store.readJson('overflow.json'),null);await store.writeJsonAsync('next.json',{});
});
test('SQLite async transactions roll back artifacts, metadata and audits with records',async t=>{
 const {store}=fixture(t);let ref;await assert.rejects(store.transactionAsync(async()=>{await store.setMetaAsync('count',1);ref=await store.putArtifactAsync(Buffer.from('test'));await store.auditAsync({event:'test'});await store.writeJsonAsync('test.json',{});throw Error('rollback');}),/rollback/);assert.equal(store.getMeta('count'),undefined);assert.equal(store.getArtifact(ref.hash),null);assert.deepEqual(store.readAudit(),[]);assert.equal(store.readJson('test.json'),null);
});
test('SQLite concurrent read-modify-write transactions retain every update',async t=>{
 const {store}=fixture(t);await store.writeJsonAsync('counter.json',{n:0});await Promise.all(Array.from({length:20},()=>store.transactionAsync(async()=>{const row=await store.readJsonAsync('counter.json');await turn();await store.writeJsonAsync('counter.json',{n:row.n+1});})));assert.equal(store.readJson('counter.json').n,20);
});
test('evidence fallback bounds active reads without losing records',async()=>{
 let active=0,peak=0;const src=new Source('/unused',{store:{readJsonAsync:async path=>{peak=Math.max(peak,++active);await turn();active--;return{id:path.split('/').at(-1).slice(0,-5)};}}});const ids=Array.from({length:1000},(_,i)=>`E${i}`);assert.deepEqual((await src.getEvidenceManyAsync('O1','P1',ids)).map(x=>x.id),ids);assert.ok(peak<=32);
});
test('work, membership and artifact-binding metadata roll back with failed audits', async t => {
  const { src, store } = fixture(t);
  const org = src.createOrg({ name: 'o', slug: 'o' });
  const project = src.createProject({ orgId: org.id, name: 'p', slug: 'p' });
  const principal = src.createPrincipal({ type: 'agent', name: 'a' });
  const rel = `orgs/${org.id}/projects/${project.id}`;
  store.writeJson(`${rel}/repos/R1.json`, { id: 'R1', name: 'repo', barePath: '/unused' });
  src.artifacts = { bind: async () => ({ name: 'bound' }) };
  store.audit = () => { throw Error('audit fault'); };
  await assert.rejects(src.createWorkAsync({ orgId: org.id, projectId: project.id, intent: 'test', requester: principal.id }), /audit fault/);
  assert.deepEqual(store.listJson(`${rel}/work`), []);
  await assert.rejects(src.addOrgMemberAsync({ orgId: org.id, principalId: principal.id, role: 'admin' }), /audit fault/);
  assert.equal(await src.getOrgMembershipAsync(org.id, principal.id), null);
  await assert.rejects(src.bindArtifactsRepositoryAsync({ orgId: org.id, projectId: project.id, repoId: 'R1', name: 'bound' }), /audit fault/);
  assert.equal(store.readJson(`${rel}/repos/R1.json`).artifacts, undefined);
});

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { PostgresStore } from '../../../../src/postgres-store.js';
assert.ok(process.env.SOURCE_TEST_DATABASE_URL, 'disposable database required');
const store = new PostgresStore({dsn:process.env.SOURCE_TEST_DATABASE_URL,schema:`perf_artifacts_${process.pid}`});
const results=[];
try {
 for(const size of [1024*1024,8*1024*1024]) {
  const bytes=Buffer.alloc(size,120);for(let i=0;i<256;i++)bytes[i]=i;
  const hash=createHash('sha256').update(bytes).digest('hex');
  const legacyWrite=async()=>{await store._runAsync(`INSERT INTO ${store._qualified('artifacts')} (hash,bytes) VALUES ('${hash}',decode('${bytes.toString('hex')}','hex')) ON CONFLICT (hash) DO UPDATE SET bytes=EXCLUDED.bytes`);};
  const legacyRead=async()=>{const rows=await store._fetchJsonRowsAsync(`SELECT encode(bytes,'base64') AS bytes FROM ${store._qualified('artifacts')} WHERE hash='${hash}'`);return Buffer.from(rows[0].bytes,'base64');};
  const nativeWrite=()=>store.putArtifactAsync(bytes),nativeRead=()=>store.getArtifactAsync(hash);
  await legacyWrite();assert.deepEqual(await legacyRead(),bytes);await nativeWrite();assert.deepEqual(await nativeRead(),bytes);
  const samples={legacyWrite:[],nativeWrite:[],legacyRead:[],nativeRead:[]};
  for(let round=0;round<7;round++) {
   const operations=round%2?[['nativeWrite',nativeWrite],['legacyWrite',legacyWrite],['nativeRead',nativeRead],['legacyRead',legacyRead]]:[['legacyWrite',legacyWrite],['nativeWrite',nativeWrite],['legacyRead',legacyRead],['nativeRead',nativeRead]];
   for(const [name,fn] of operations){const start=performance.now();const value=await fn();samples[name].push(performance.now()-start);if(name.endsWith('Read'))assert.deepEqual(value,bytes);}
  }
  results.push({bytes:size,samplesMs:samples,medianMs:Object.fromEntries(Object.entries(samples).map(([k,v])=>[k,[...v].sort((a,b)=>a-b)[3]]))});
 }
 writeFileSync(process.argv[2],JSON.stringify({method:'7 alternating paired rounds after warmup, local PG14 socket; byte equivalence including all 256 values; legacy query shape matches 20c777e; not network throughput',results},null,2)+'\n',{flag:'wx'});
} finally {await store.pool.query(`DROP SCHEMA "${store.schema}" CASCADE`);await store.closeAsync();}

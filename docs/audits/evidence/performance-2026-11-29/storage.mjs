import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SqliteStore } from '../../../../src/sqlite-store.js';
import { PostgresStore } from '../../../../src/postgres-store.js';
import { Source } from '../../../../src/source.js';
const dir=mkdtempSync(path.join(tmpdir(),'source-perf-review-'));
const sqlite=new SqliteStore(dir);
const results={};let pg;
try{
 const prefix='orgs/O1/projects/P1/work/';
 sqlite.db.exec('BEGIN');
 const insert=sqlite.db.prepare('INSERT INTO records(path,json) VALUES (?,?)');
 for(let i=0;i<20000;i++)insert.run(`${i<5000?prefix:'unrelated/'}W${String(i).padStart(6,'0')}.json`,JSON.stringify({id:`W${i}`}));
 sqlite.db.exec('COMMIT; ANALYZE');
 results.sqlitePlan=sqlite.db.prepare('EXPLAIN QUERY PLAN SELECT path FROM records WHERE substr(path, 1, length(?)) = ?').all(prefix,prefix);
 assert.equal(sqlite.listJson(prefix,{limit:10}).length,10);
 results.sqlite={totalRecords:20000,matchingRecords:5000,returned:10};
 assert.ok(process.env.SOURCE_TEST_DATABASE_URL,'disposable database required');
 pg=new PostgresStore({dsn:process.env.SOURCE_TEST_DATABASE_URL,schema:`perf_review_${process.pid}`});
 const table=pg._qualified('records');
 await pg.pool.query(`INSERT INTO ${table}(path,kind,json) SELECT CASE WHEN n<5000 THEN '${prefix}' ELSE 'unrelated/' END || 'W' || lpad(n::text,6,'0') || '.json','work',jsonb_build_object('id','W'||n) FROM generate_series(0,19999)n`);
 await pg.pool.query(`ANALYZE ${table}`);
 results.postgresPagePlan=(await pg.pool.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) '+pg._listJsonQuery(prefix,{limit:10}))).rows[0]['QUERY PLAN'];
 assert.equal((await pg.listJsonAsync(prefix,{limit:10})).length,10);
 const source=new Source(dir,{store:pg});
 try{await source.listWorkAsync('O1','P1');assert.fail('expected bulk read limit');}catch(e){assert.match(e.message,/bulk record read/);results.defaultWorkListError=e.message;}
 const bytes=Buffer.alloc(1024*1024,120);const artifact=await pg.putArtifactAsync(bytes);
 assert.deepEqual(await pg.getArtifactAsync(artifact.hash),bytes);
 results.artifactEncoding=(await pg.pool.query(`SELECT octet_length(bytes) raw_bytes, octet_length(encode(bytes,'base64')) encoded_bytes, octet_length(quote_literal(bytes)) sql_literal_bytes FROM ${pg._qualified('artifacts')} WHERE hash=$1`,[artifact.hash])).rows[0];
 // Inspect the real claim query under a backlog while rolling back each claim.
 const jobs=pg._qualified('jobs');
 await pg.pool.query(`INSERT INTO ${jobs}(id,kind,payload,status,org_id,project_id) SELECT 'J'||n,'fixture','{}','queued','O1','P'||(n%10) FROM generate_series(1,20000)n`);
 await pg.pool.query(`ANALYZE ${jobs}`);
 let sql;const original=pg._runJsonCommandAsync;pg._runJsonCommandAsync=async query=>{sql=query;return [];};
 await pg.claimJobsAsync({workerId:'probe',limit:1});pg._runJsonCommandAsync=original;
 const client=await pg.pool.connect();
 try{await client.query('BEGIN');results.claimOnePlan=(await client.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) '+sql)).rows[0]['QUERY PLAN'];await client.query('ROLLBACK');}finally{client.release();}
 results.queue={queued:20000,claimLimit:1};
 writeFileSync(process.argv[2],JSON.stringify({node:process.version,postgres:(await pg.pool.query('SHOW server_version')).rows[0].server_version,...results},null,2)+'\n',{flag:'wx'});
}finally{
 sqlite.db.close();if(pg){await pg.pool.query(`DROP SCHEMA "${pg.schema}" CASCADE`);await pg.closeAsync();}rmSync(dir,{recursive:true,force:true});
}

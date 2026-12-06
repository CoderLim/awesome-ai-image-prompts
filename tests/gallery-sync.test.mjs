import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { exportGallery, eligible } from '../scripts/export-gallery.mjs';
import { reviewStatus } from '../scripts/governance.mjs';
import { runSync, deletionPlan, ensureCreatedAt, galleryUpsert, buildSyncPlan, isValidResolvedMedia, hasValidResolvedMedia, createCloud } from '../scripts/sync-gallery.mjs';

const record=(id,extra={})=>({id,media_type:'image',media:[{type:'image',role:'output',originalUrl:'https://raw.githubusercontent.com/example/'+id+'.png'}],...extra});
const resolved=m=>{
  const digest=createHash('sha256').update(m.originalUrl).digest('hex');
  return {...m,key:'images/originals/'+digest+'.png',thumbnailKey:'images/thumbnails/v1/'+digest+'.webp',width:10,height:20};
};
const remote=(r,media=r.media.map(resolved))=>({...r,tags:JSON.stringify(r.tags??[]),author:JSON.stringify(r.author??null),media:JSON.stringify(media),updated_at:123});
const existing=(id,type='image')=>({id,media_type:type,media:JSON.stringify([{originalUrl:'https://raw.githubusercontent.com/example/'+id+'.png',key:'old/'+id}])});
const snapshot=(records,pending=[])=>({mediaType:'image',records,pending,approved:records.length,published:records.length});
function fake(rows=[],{failMedia=false,failWrite=false}={}){
  const data=new Map(rows.map(r=>[r.id,r])),calls=[];
  const io={
    async list(t){return [...data.values()].filter(r=>r.media_type===t);},
    async assertNoCollisions(rs,t){if(rs.some(r=>data.has(r.id)&&data.get(r.id).media_type!==t))throw Error('collision');},
    async remove(ids,t){calls.push(['delete',ids]);for(const id of ids)if(data.get(id)?.media_type===t)data.delete(id);},
    async purgeWithdrawn(rs){calls.push(['purge',rs.map(r=>r.id)]);},
    async prepare(m,old,force){calls.push(['media',m.originalUrl,Boolean(old),force]);if(failMedia)throw Error('download failed');return resolved(m);},
    async upsert(rs,t,{preserveUpdatedAt=false}={}){calls.push(['upsert',rs.map(r=>r.id),preserveUpdatedAt]);if(failWrite)throw Error('D1 failed');for(const r of rs)data.set(r.id,{...remote(r,r.media),updated_at:preserveUpdatedAt?data.get(r.id)?.updated_at:456});}
  };
  return {data,calls,io};
}
test('real source export publishes approved cases only with cleared publicationStatus',()=>{
  const result=exportGallery();
  const ids=new Set(result.records.map(r=>r.id));
  assert.equal(ids.size,result.records.length);
  assert.equal(result.published,result.approved);
  assert.equal(result.records.length,result.approved);
  assert.equal(result.records.length+result.pending.length,result.canonical);
  assert.equal(result.total,result.approved+result.pending.length+result.rejected);
  const raw=fs.readdirSync('data/index').filter(f=>f.endsWith('.json')).flatMap(f=>JSON.parse(fs.readFileSync('data/index/'+f,'utf8')));
  const byId=new Map(raw.map(r=>[r.id,r]));
  const report=JSON.parse(fs.readFileSync('data/governance/report.json','utf8'));
  assert.equal(result.approved,report.approved);
  assert.equal(result.published,report.published);
  assert.equal(report.published,report.approved);
  for(const r of result.records){
    assert.equal(r.author.publicationStatus,'cleared');
    const rawRecord=byId.get(r.id), v=rawRecord.sourceMeta?.ownerSuppliedExamples?.displayVariant;
    assert.equal(r.prompt,(v?.prompt??rawRecord.prompt).original);
    if(v){
      assert.deepEqual(r.media,v.sourcePreview.images.map(m=>({type:'image',role:m.role,originalUrl:m.url})));
      assert.equal(r.author.name,rawRecord.provenance.originalSource.author);
      assert.equal(r.model,v.model);
      assert.match(r.author.modifications,/owner-supplied English prompt variant/);
    }
    assert.equal(r.media_type,'image');
    assert(r.media.length);
  }
  assert(!eligible({visible:false}));
  assert.equal(reviewStatus({visible:false}),'rejected');
  assert.equal(reviewStatus({visible:true,sourceMeta:{review:{qualityStatus:'recommended'}}}),'approved');
  assert.equal(reviewStatus({visible:true,sourceMeta:{},provenance:{collectedFrom:[{sourceId:'evolink'}]}}),'pending');
});
test('migration supports image and video and rejects invalid JSON',()=>{
  const db=new DatabaseSync(':memory:');
  db.exec(fs.readFileSync('migrations/0001_prompts.sql','utf8'));
  const insert=db.prepare('INSERT INTO prompts(id,media_type,slug,title,prompt,category,input_mode,source_url,updated_at) VALUES(?,?,?,?,?,?,?,?,?)');
  for(const type of ['image','video'])insert.run(type,type,type,type,'p','other','unknown','https://example.com',1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM prompts').get().n,2);
  assert.throws(()=>db.exec("UPDATE prompts SET media='invalid'"));
  db.close();
});
test('upsert, update, restore and delete; other media type is untouched; repeat converges',async()=>{
  const {data,calls,io}=fake([existing('old'),existing('keep'),existing('video','video')]);
  const s=snapshot([record('keep',{featured:1}),record('new')]);
  await runSync(s,io,{allowLarge:true});
  assert(!data.has('old'));assert.equal(data.get('keep').featured,1);assert(data.has('new'));assert(data.has('video'));
  assert(calls.findIndex(c=>c[0]==='upsert')<calls.findIndex(c=>c[0]==='delete'&&c[1].includes('old')));
  await runSync(s,io);
  assert.equal(data.size,3);
  await runSync(snapshot([...s.records,record('old')]),io);
  assert(data.has('old'));
});
test('media and D1 errors never perform ordinary stale deletion',async()=>{
  for(const opts of [{failMedia:true},{failWrite:true}]){
    const {data,io}=fake([existing('old'),existing('keep')],opts);
    await assert.rejects(runSync(snapshot([record('keep')]),io,{allowLarge:true}));
    assert(data.has('old'));
  }
});
test('dry-run has no write or media processing; mass deletion protected',async()=>{
  const {data,calls,io}=fake([existing('old')]);
  await runSync(snapshot([]),io,{dryRun:true});
  assert.equal(calls.length,0);
  await assert.rejects(runSync(snapshot([]),io),/Large ordinary deletion/);
  assert(data.has('old'));
  assert(deletionPlan([existing('old')],[],false).blocked);
});
test('cross-type ID collision rejected before writes',async()=>{
  const {data,calls,io}=fake([existing('collision','video')]);
  await assert.rejects(runSync(snapshot([record('collision')]),io),/collision/);
  assert.equal(calls.length,0);assert.equal(data.get('collision').media_type,'video');
});
test('limited upsert can skip stale deletion',async()=>{
  const {data,calls,io}=fake([existing('old'),existing('keep')]);
  await runSync(snapshot([record('keep'),record('new')]),io,{skipDelete:true});
  assert(data.has('old'));
  assert(data.has('keep'));
  assert(data.has('new'));
  assert(!calls.some(c=>c[0]==='delete'));
});

test('legacy migration is idempotent and first insertion time survives repeated syncs',async()=>{
  const db=new DatabaseSync(':memory:');
  db.exec(fs.readFileSync('migrations/0001_prompts.sql','utf8'));
  db.prepare('INSERT INTO prompts(id,media_type,slug,title,prompt,category,input_mode,source_url,updated_at) VALUES(?,?,?,?,?,?,?,?,?)').run('legacy','image','legacy','legacy','p','other','unknown','https://example.com',999);
  const query=async(sql,params=[])=>sql.startsWith('PRAGMA')?db.prepare(sql).all(...params):(db.prepare(sql).run(...params),[]);
  await ensureCreatedAt(query);await ensureCreatedAt(query);
  const row=id=>({id,media_type:'image',slug:id,title:id,prompt:'p',category:'other',tags:[],input_mode:'unknown',media:[],author:null,source_url:'https://example.com',featured:0});
  const upsert=(ids,time)=>{const {sql,values}=galleryUpsert(ids.map(row),time);db.prepare(sql).run(...values);};
  upsert(['legacy','new-a'],1000);
  upsert(['legacy','new-a','new-b'],2000);
  assert.deepEqual(db.prepare('SELECT id,created_at,updated_at FROM prompts ORDER BY created_at DESC,id ASC').all().map(r=>({...r})),[
    {id:'new-b',created_at:2000,updated_at:2000},{id:'new-a',created_at:1000,updated_at:2000},{id:'legacy',created_at:0,updated_at:2000}
  ]);
  db.close();
});

const callsOf=(calls,type)=>calls.filter(c=>c[0]===type);
test('unchanged, metadata and featured rank edits are incremental with resolved media preserved',async()=>{
  const a=record('a',{prompt:'original',featured:1,featured_rank:1,tags:['a'],author:{name:'n',rights:{a:1,b:2}}});
  const b=record('b',{prompt:'b',featured:1,featured_rank:2});
  const c=record('c',{prompt:'c'});
  const {data,calls,io}=fake([remote(a),remote(b),remote(c)]);
  await runSync(snapshot([{...a,author:{rights:{b:2,a:1},name:'n'}},b,c]),io);
  assert.deepEqual(calls,[]);
  const changed=[{...a,prompt:'new',featured:0,featured_rank:null},{...b,featured_rank:1},c];
  await runSync(snapshot(changed),io);
  assert.deepEqual(callsOf(calls,'media'),[]);
  assert.deepEqual(callsOf(calls,'upsert').flatMap(c=>c[1]).sort(),['a','b']);
  assert.deepEqual(JSON.parse(data.get('a').media),a.media.map(resolved));
  assert.equal(data.get('a').updated_at,456);
  assert.equal(data.get('c').updated_at,123);
  calls.length=0;
  await runSync(snapshot(changed),io);
  assert.deepEqual(calls,[]);
});
test('URL changes, new rows, shared URLs and duplicate multiplicity only prepare missing media',async()=>{
  const a=record('a'), b=record('b');
  const shared=a.media[0], fresh=b.media[0];
  const {data,calls,io}=fake([remote(a)]);
  const records=[{...a,media:[shared,fresh]},record('b',{media:[fresh,shared,shared]})];
  await runSync(snapshot(records),io);
  assert.deepEqual(callsOf(calls,'media').map(c=>c[1]),[fresh.originalUrl]);
  assert.deepEqual(JSON.parse(data.get('b').media),[fresh,shared,shared].map(resolved));
  calls.length=0;
  await runSync(snapshot(records),io);
  assert.deepEqual(calls,[]);
});
test('role and order changes reuse record-local media and preserve multiplicity',async()=>{
  const a=record('a'), x=a.media[0], y=record('b').media[0];
  const before={...a,media:[x,y,x]};
  const after={...a,media:[{...y,role:'input'},x,{...x,role:'source-media'}]};
  const {data,calls,io}=fake([remote(before)]);
  await runSync(snapshot([after]),io);
  assert.deepEqual(callsOf(calls,'media'),[]);
  assert.deepEqual(JSON.parse(data.get('a').media),after.media.map(resolved));
  assert.equal(data.get('a').updated_at,456);
  assert.equal(buildSyncPlan([{...after,media:[x,y]}],[data.get('a')]).mediaUpdated.length,1);
});
test('invalid resolved media is repaired without changing business timestamp; cache ignores corrupt rows',async()=>{
  const a=record('a'), b=record('b',{media:a.media});
  const good=resolved(a.media[0]);
  const bad={...good,thumbnailKey:'broken'};
  assert(isValidResolvedMedia(good));
  for(const m of [bad,{...good,key:'bad'},{...good,width:0},{...good,height:1.5},{...good,type:'video'}])assert(!isValidResolvedMedia(m));
  assert(!hasValidResolvedMedia([good], [a.media[0],a.media[0]]));
  const {data,calls,io}=fake([remote(a),remote(b,[bad])]);
  await runSync(snapshot([a,b]),io);
  assert.deepEqual(callsOf(calls,'media'),[]);
  assert.deepEqual(callsOf(calls,'upsert'),[['upsert',['b'],true]]);
  assert.equal(data.get('b').updated_at,123);
  assert.deepEqual(JSON.parse(data.get('b').media),[good]);
});
test('malformed media and business JSON are not unchanged',async()=>{
  const a=record('a'), b=record('b');
  const {data,calls,io}=fake([{...remote(a),media:'invalid'},{...remote(b),tags:'invalid'}]);
  await runSync(snapshot([a,b]),io);
  assert.deepEqual(callsOf(calls,'media').map(c=>c[1]),[a.media[0].originalUrl]);
  assert.deepEqual(JSON.parse(data.get('a').media),a.media.map(resolved));
  assert.deepEqual(JSON.parse(data.get('b').tags),[]);
});
test('force refresh processes shared URL once, dry run is read only, unchanged result skips writes',async()=>{
  const a=record('a'), b=record('b',{media:a.media});
  const {calls,io}=fake([remote(a),remote(b)]);
  await runSync(snapshot([a,b]),io,{dryRun:true,forceMedia:true});
  assert.deepEqual(calls,[]);
  await runSync(snapshot([a,b]),io,{forceMedia:true});
  assert.deepEqual(callsOf(calls,'media'),[['media',a.media[0].originalUrl,false,true]]);
  assert.deepEqual(callsOf(calls,'upsert'),[]);
});
test('final verification rejects successful-looking but missing or stale business writes',async()=>{
  const a=record('a',{prompt:'old'});
  const {io}=fake([remote(a)]);
  io.upsert=async()=>{};
  await assert.rejects(runSync(snapshot([{...a,prompt:'new'}]),io),/Final D1/);
});
test('cloud prepare reuses locally valid media without network or AWS configuration',async()=>{
  const m=record('a').media[0], old=resolved(m);
  const cloud=createCloud({CLOUDFLARE_ACCOUNT_ID:'test',D1_DATABASE_ID:'test',CLOUDFLARE_API_TOKEN:'test'});
  assert.deepEqual(await cloud.prepare({...m,role:'input'},old,false),{...old,role:'input'});
});
test('pure derived upsert preserves updated_at and created_at in actual SQL',async()=>{
  const db=new DatabaseSync(':memory:');
  db.exec(fs.readFileSync('migrations/0001_prompts.sql','utf8'));
  await ensureCreatedAt(async(sql,params=[])=>sql.startsWith('PRAGMA')?db.prepare(sql).all(...params):(db.prepare(sql).run(...params),[]));
  const row={...record('a'),slug:'a',title:'a',prompt:'p',category:'other',tags:[],input_mode:'unknown',author:null,source_url:'https://example.com',featured:0};
  for(const [time,opts] of [[1000,{}],[2000,{preserveUpdatedAt:true}]]){
    const {sql,values}=galleryUpsert([row],time,opts);db.prepare(sql).run(...values);
  }
  assert.deepEqual({...db.prepare('SELECT created_at,updated_at FROM prompts').get()},{created_at:1000,updated_at:1000});
  db.close();
});
test('force refresh with changed derived media preserves updated_at and converges',async()=>{
  const a=record('a'), {data,calls,io}=fake([remote(a)]);
  const fresh=resolved({...a.media[0],originalUrl:record('new-content').media[0].originalUrl});
  io.prepare=async(m,old,force)=>{
    calls.push(['media',m.originalUrl,Boolean(old),force]);
    return {...fresh,...m};
  };
  await runSync(snapshot([a]),io,{forceMedia:true});
  assert.deepEqual(callsOf(calls,'upsert'),[['upsert',['a'],true]]);
  assert.equal(data.get('a').updated_at,123);
  assert.equal(JSON.parse(data.get('a').media)[0].key,fresh.key);
  calls.length=0;
  await runSync(snapshot([a]),io);
  assert.deepEqual(calls,[]);
});
test('failed partial media sync resumes from actual D1 state and does not delete until complete',async()=>{
  const keep=record('keep'), next=record('next'), last=record('last');
  const {data,calls,io}=fake([remote(keep),existing('stale')]);
  const prepare=io.prepare;
  io.prepare=async(m,old,force)=>{
    if(m.originalUrl===last.media[0].originalUrl)throw Error('temporary media failure');
    return prepare(m,old,force);
  };
  const target=snapshot([{...keep,prompt:'changed'},next,last]);
  await assert.rejects(runSync(target,io,{allowLarge:true}),/Media sync incomplete/);
  assert(data.has('next'));assert(data.has('stale'));assert(!data.has('last'));
  assert(!calls.some(c=>c[0]==='delete'));
  calls.length=0;io.prepare=prepare;
  await runSync(target,io,{allowLarge:true});
  assert.deepEqual(callsOf(calls,'media').map(c=>c[1]),[last.media[0].originalUrl]);
  assert.deepEqual(callsOf(calls,'upsert').flatMap(c=>c[1]),['last']);
  assert(!data.has('stale'));
});
test('real cloud D1 adapter through mocked REST and SQLite: no-op and metadata edit make zero R2 calls',async(t)=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(fs.readFileSync('migrations/0001_prompts.sql','utf8'));
  const query=async(sql,params=[])=>sql.startsWith('PRAGMA')?db.prepare(sql).all(...params):(db.prepare(sql).run(...params),[]);
  await ensureCreatedAt(query);
  const a={...record('a'),slug:'a',title:'a',prompt:'old',category:'other',tags:['x'],input_mode:'unknown',author:{name:'a'},source_url:'https://example.com',featured:0};
  const {sql,values}=galleryUpsert([{...a,media:a.media.map(resolved)}],1000);
  db.prepare(sql).run(...values);
  const queries=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert(url.startsWith('https://api.cloudflare.com/'));
    const {sql,params}=JSON.parse(options.body);
    queries.push(sql);
    const statement=db.prepare(sql);
    const results=/^(SELECT|PRAGMA)/.test(sql)?statement.all(...params):(statement.run(...params),[]);
    return new Response(JSON.stringify({success:true,result:[{success:true,results}]}));
  });
  const cloud=createCloud({CLOUDFLARE_ACCOUNT_ID:'test',D1_DATABASE_ID:'test',CLOUDFLARE_API_TOKEN:'test'});
  await runSync(snapshot([a]),cloud);
  assert(queries.every(sql=>sql.startsWith('SELECT')));
  assert.equal(cloud.stats.upsertBatches,0);
  queries.length=0;
  await runSync(snapshot([{...a,prompt:'new'}]),cloud);
  assert.equal(queries.filter(sql=>sql.startsWith('INSERT')).length,1);
  assert.equal(cloud.stats.upsertedRows,1);
  assert.equal(cloud.stats.r2HeadCalls+cloud.stats.r2PutCalls+cloud.stats.downloads,0);
  const row=db.prepare('SELECT * FROM prompts').get();
  assert.equal(row.prompt,'new');assert.equal(row.created_at,1000);assert(row.updated_at>1000);
  assert.deepEqual(JSON.parse(row.media),a.media.map(resolved));
  queries.length=0;
  await runSync(snapshot([{...a,prompt:'new'}]),cloud);
  assert(queries.every(sql=>sql.startsWith('SELECT')));
});

import { exportGallery } from './export-gallery.mjs';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify, isDeepStrictEqual } from 'node:util';
const exec=promisify(execFile);
const columns=['id','media_type','slug','title','description','prompt','category','tags','input_mode','model','media','author','source_url','featured','featured_rank','updated_at','created_at'];
const hosts=new Set(['raw.githubusercontent.com','pbs.twimg.com','pub-62cf7640cd0f4066b60933bd2e9b85ef.r2.dev','cdn.prompthero.com','img.prompthero.com']);
const maxBytes=25*1024*1024;
const hash=b=>createHash('sha256').update(b).digest('hex');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function retry(fn) {
  for(let i=0;;i++) try{return await fn();}catch(e){if(!e.retryable||i===2)throw e;await sleep(500*2**i);}
}
function required(env,k){if(!env[k])throw Error('Missing configuration: '+k);return env[k];}
// Legacy rows have no reliable first-insert timestamp. Zero is an unknown baseline.
export async function ensureCreatedAt(query) {
  const schema=await query('PRAGMA table_info(prompts)');
  if(!schema.some(c=>c.name==='created_at'))await query('ALTER TABLE prompts ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0');
  await query('CREATE INDEX IF NOT EXISTS prompts_type_created ON prompts(media_type,created_at DESC,id)');
}
export function galleryUpsert(rows,time,{preserveUpdatedAt=false}={}) {
  const values=rows.flatMap(r=>columns.map(c=>c==='updated_at'||c==='created_at'?time:['tags','media','author'].includes(c)?JSON.stringify(r[c]):r[c]??null));
  const sql='INSERT INTO prompts ('+columns.join(',')+') VALUES '+rows.map(()=> '('+columns.map(()=>'?').join(',')+')').join(',')+
    ' ON CONFLICT(id) DO UPDATE SET '+columns.filter(c=>!['id','media_type','created_at'].includes(c)&&!(preserveUpdatedAt&&c==='updated_at')).map(c=>c+'=excluded.'+c).join(',')+
    ' WHERE prompts.media_type=excluded.media_type';
  return {sql,values};
}
export function deletionPlan(existing, records, allowLarge=false) {
  const ids=new Set(records.map(r=>r.id));
  const stale=existing.filter(r=>!ids.has(r.id));
  const blocked=!allowLarge && stale.length>0 && (records.length===0||stale.length/existing.length>0.2);
  return {stale,blocked};
}
const originalKeyPattern=/^images\/originals\/([a-f0-9]{64})\.(?:jpg|png|webp|gif)$/;
const thumbnailKeyPattern=/^images\/thumbnails\/v1\/([a-f0-9]{64})\.webp$/;
const businessColumns=columns.filter(c=>!['media','created_at','updated_at'].includes(c));
const invalidJSON=Symbol('invalid JSON');
function parseJSON(value) {
  if(typeof value!=='string')return value;
  try{return JSON.parse(value);}catch{return invalidJSON;}
}
function allowedMediaUrl(value) {
  if(typeof value!=='string')return false;
  try{
    const url=new URL(value);
    return url.protocol==='https:'&&!url.username&&!url.password&&!url.port&&hosts.has(url.hostname);
  }catch{return false;}
}
export function isValidResolvedMedia(m,source=m) {
  if(!m||!source||m.type!=='image'||m.type!==source.type||m.originalUrl!==source.originalUrl||!allowedMediaUrl(m.originalUrl))return false;
  const original=typeof m.key==='string'&&m.key.match(originalKeyPattern);
  const thumb=typeof m.thumbnailKey==='string'&&m.thumbnailKey.match(thumbnailKeyPattern);
  return Boolean(original&&thumb&&original[1]===thumb[1]&&Number.isInteger(m.width)&&m.width>0&&Number.isInteger(m.height)&&m.height>0);
}
function mediaIdentity(m){return JSON.stringify([m.type,m.originalUrl]);}
function mediaArray(value) {
  const parsed=parseJSON(value);
  return Array.isArray(parsed)?parsed:null;
}
function mediaQueues(media) {
  const result=new Map();
  for(const m of media??[]){
    if(!isValidResolvedMedia(m))continue;
    const key=mediaIdentity(m);
    if(!result.has(key))result.set(key,[]);
    result.get(key).push(m);
  }
  return result;
}
function takeMedia(queues,m){return queues.get(mediaIdentity(m))?.shift();}
export function hasValidResolvedMedia(remoteMedia,sourceMedia) {
  const remote=mediaArray(remoteMedia);
  if(!remote||remote.length!==sourceMedia.length||!remote.every(m=>isValidResolvedMedia(m)))return false;
  const queues=mediaQueues(remote);
  return sourceMedia.every(m=>Boolean(takeMedia(queues,m)));
}
function projectMedia(media) {
  const parsed=mediaArray(media);
  if(!parsed||parsed.some(m=>!m||typeof m.type!=='string'||typeof m.originalUrl!=='string'||typeof m.role!=='string'))return invalidJSON;
  return parsed.map(({type,role,originalUrl})=>({type,role,originalUrl}));
}
function normalizeBusiness(r) {
  const normalized={};
  for(const c of businessColumns){
    let value=r[c]??null;
    if(c==='tags')value=parseJSON(r[c]??[]);
    if(c==='author')value=parseJSON(value);
    if(c==='featured')value=r[c]===true?1:r[c]===false?0:r[c]??0;
    normalized[c]=value;
  }
  normalized.media=projectMedia(r.media);
  return normalized;
}
function equalBusiness(source,remote) {
  const a=normalizeBusiness(source),b=normalizeBusiness(remote);
  if(Object.values(b).includes(invalidJSON)||!Array.isArray(b.tags))return false;
  return isDeepStrictEqual(a,b);
}
function mergeMedia(old,m){return {...old,type:m.type,role:m.role,originalUrl:m.originalUrl};}
export function buildSyncPlan(records,existing,{forceMedia=false,allowLarge=false}={}) {
  const remoteById=new Map(existing.map(row=>[row.id,row]));
  const {stale,blocked}=deletionPlan(existing,records,allowLarge);
  const plan={inserted:[],metadataUpdated:[],mediaUpdated:[],unchanged:[],deleted:stale,blocked};
  for(const source of records){
    const remote=remoteById.get(source.id);
    if(!remote){plan.inserted.push({source,businessChanged:true});continue;}
    const businessChanged=!equalBusiness(source,remote);
    const entry={source,remote,businessChanged};
    if(forceMedia||!hasValidResolvedMedia(remote.media,source.media))plan.mediaUpdated.push(entry);
    else if(businessChanged)plan.metadataUpdated.push(entry);
    else plan.unchanged.push(entry);
  }
  return plan;
}
const planGroups=['inserted','metadataUpdated','mediaUpdated','unchanged','deleted'];
function planCounts(plan){return Object.fromEntries(planGroups.map(k=>[k,plan[k].length]));}
export async function runSync(snapshot,io,{dryRun=false,allowLarge=false,forceMedia=false,skipDelete=false}={}) {
  const started=Date.now();
  const {mediaType,records}=snapshot;
  if(mediaType!=='image')throw Error('Only image sync is implemented');
  if(new Set(records.map(r=>r.id)).size!==records.length||records.some(r=>r.media_type!==mediaType))throw Error('Invalid export');
  const counts={prepareCalls:0,reusedMedia:0,upserted:0,deleted:0,failedMedia:0};
  const phase=(name,details={})=>console.log(JSON.stringify({phase:name,elapsedMs:Date.now()-started,...details}));
  let success=false;
  try{
    phase('export',{sourceCommit:process.env.SOURCE_COMMIT??null,type:mediaType,published:records.length,pending:snapshot.pending?.length,dryRun,skipDelete,forceMedia});
    const existing=await io.list(mediaType);
    await io.assertNoCollisions(records,mediaType);
    phase('read',{existing:existing.length});
    const plan=buildSyncPlan(records,existing,{forceMedia,allowLarge});
    phase('plan',{...planCounts(plan),blocked:plan.blocked,skipDelete});
    if(dryRun){success=true;return {stale:plan.deleted.length,blocked:plan.blocked,...planCounts(plan)};}
    if(!skipDelete&&plan.blocked)throw Error('Large ordinary deletion blocked; inspect export and explicitly approve');
    const cache=new Map(),fresh=new Map();
    for(const r of existing)for(const m of mediaArray(r.media)??[]){
      if(isValidResolvedMedia(m)&&!cache.has(mediaIdentity(m)))cache.set(mediaIdentity(m),m);
    }
    const changed=[],repairs=[],failures=[];
    const work=[...plan.metadataUpdated,...plan.mediaUpdated,...plan.inserted];
    const metadata=new Set(plan.metadataUpdated);
    for(const [index,entry] of work.entries()){
      const {source,remote,businessChanged}=entry;
      try{
        const queues=mediaQueues(mediaArray(remote?.media));
        const media=[];
        for(const m of source.media){
          const id=mediaIdentity(m);
          let resolved=forceMedia?fresh.get(id):takeMedia(queues,m);
          if(!resolved&&!forceMedia&&!metadata.has(entry))resolved=cache.get(id);
          if(resolved)counts.reusedMedia++;
          else{
            if(metadata.has(entry))throw Error('Missing valid resolved media for metadata update');
            counts.prepareCalls++;
            resolved=await io.prepare(m,undefined,forceMedia);
            if(!isValidResolvedMedia(resolved,m))throw Error('Invalid prepared media');
            (forceMedia?fresh:cache).set(id,resolved);
          }
          media.push(mergeMedia(resolved,m));
        }
        if(businessChanged)changed.push({...source,media});
        else if(!isDeepStrictEqual(media,mediaArray(remote.media)))repairs.push({...source,media});
      }catch(e){failures.push(source.id);counts.failedMedia++;console.error('Media failed: '+source.id+' '+e.message);}
      if((index+1)%25===0||index+1===work.length)phase('prepare-progress',{processed:index+1,total:work.length,...counts,...io.stats});
    }
    for(const [rows,preserveUpdatedAt] of [[changed,false],[repairs,true]]){
      if(!rows.length)continue;
      await io.upsert(rows,mediaType,{preserveUpdatedAt});
      counts.upserted+=rows.length;
    }
    if(failures.length)throw Error('Media sync incomplete; ordinary deletion skipped ('+failures.length+')');
    if(!skipDelete&&plan.deleted.length){
      await io.remove(plan.deleted.map(r=>r.id),mediaType);
      counts.deleted=plan.deleted.length;
    }
    phase('apply',{...counts,...io.stats});
    const final=await io.list(mediaType);
    const remaining=buildSyncPlan(records,final);
    const mismatch=[...remaining.inserted,...remaining.metadataUpdated,...remaining.mediaUpdated].map(e=>e.source.id);
    if(!skipDelete)mismatch.push(...remaining.deleted.map(r=>r.id));
    phase('verify',{...planCounts(remaining),final:final.length,matched:mismatch.length===0,examples:mismatch.slice(0,10)});
    if(mismatch.length)throw Error('Final D1 state mismatch: '+mismatch.slice(0,10).join(', '));
    success=true;
    return {upserted:counts.upserted,deleted:counts.deleted};
  }finally{
    phase('summary',{success,...counts,...io.stats});
  }
}
export function createCloud(env=process.env) {
  const account=required(env,'CLOUDFLARE_ACCOUNT_ID'),db=required(env,'D1_DATABASE_ID'),token=required(env,'CLOUDFLARE_API_TOKEN');
  const bucket=env.R2_BUCKET;
  const endpoint='https://'+account+'.r2.cloudflarestorage.com';
  const stats={d1QueryCalls:0,upsertBatches:0,upsertedRows:0,r2HeadCalls:0,r2PutCalls:0,downloads:0};
  const query=async(sql,params=[])=>retry(async()=>{
    stats.d1QueryCalls++;
    let response;
    try{response=await fetch('https://api.cloudflare.com/client/v4/accounts/'+encodeURIComponent(account)+'/d1/database/'+encodeURIComponent(db)+'/query',{
      method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      body:JSON.stringify({sql,params}),signal:AbortSignal.timeout(60000)
    });}catch(e){throw Object.assign(Error('D1 network error'),{retryable:true});}
    if(response.status===429||response.status>=500)throw Object.assign(Error('D1 HTTP '+response.status),{retryable:true});
    const body=await response.json();
    if(!response.ok||!body.success||!body.result?.every(x=>x.success))throw Error('D1 query failed: '+JSON.stringify(body.errors??[]).slice(0,500));
    return body.result.flatMap(x=>x.results??[]);
  });
  const aws=async(args)=>{
    required(env,'R2_BUCKET');required(env,'AWS_ACCESS_KEY_ID');required(env,'AWS_SECRET_ACCESS_KEY');
    if(args[0]==='head-object')stats.r2HeadCalls++;
    if(args[0]==='put-object')stats.r2PutCalls++;
    return exec('aws',['--endpoint-url',endpoint,'--region','auto','--no-cli-pager','s3api',...args],{
      env:{...env,AWS_RETRY_MODE:'standard',AWS_MAX_ATTEMPTS:'3',AWS_REQUEST_CHECKSUM_CALCULATION:'WHEN_REQUIRED',AWS_RESPONSE_CHECKSUM_VALIDATION:'WHEN_REQUIRED'},timeout:120000});
  };
  const known=new Set();
  const head=async(key)=>{
    if(!/^images\/(?:originals\/[a-f0-9]{64}\.(?:jpg|png|webp|gif)|thumbnails\/v1\/[a-f0-9]{64}\.webp)$/.test(key??''))return false;
    if(known.has(key))return true;
    try{await aws(['head-object','--bucket',bucket,'--key',key]);known.add(key);return true;}
    catch(e){if(/\(404\)|Not Found|NoSuchKey/.test(e.stderr??''))return false;throw Error('R2 HEAD failed');}
  };
  const upload=async(key,file,mime)=>{
    if(await head(key))return;
    await aws(['put-object','--bucket',bucket,'--key',key,'--body',file,'--content-type',mime]);
    if(!await head(key))throw Error('Uploaded object not found');
  };
  const list=async(type)=>{
    const rows=[];let cursor='';
    for(;;){const page=await query('SELECT '+columns.filter(c=>c!=='created_at').join(',')+' FROM prompts WHERE media_type=? AND id>? ORDER BY id LIMIT 200',[type,cursor]);
      rows.push(...page);if(page.length<200)return rows;cursor=page.at(-1).id;}
  };
  const remove=async(ids,type)=>{
    for(let i=0;i<ids.length;i+=80){const part=ids.slice(i,i+80);
      await query('DELETE FROM prompts WHERE media_type=? AND id IN ('+part.map(()=>'?').join(',')+')',[type,...part]);}
  };
  return {
    list,remove,stats,
    async assertNoCollisions(records,type){
      for(let i=0;i<records.length;i+=80){const ids=records.slice(i,i+80).map(r=>r.id);
        const found=await query('SELECT id FROM prompts WHERE media_type<>? AND id IN ('+ids.map(()=>'?').join(',')+')',[type,...ids]);
        if(found.length)throw Error('Cross-type ID collision: '+found[0].id);}
    },
    async upsert(rows,type,{preserveUpdatedAt=false}={}){
      await ensureCreatedAt(query);
      const time=Date.now();
      for(let i=0;i<rows.length;i+=5){
        const batch=rows.slice(i,i+5);
        const {sql,values}=galleryUpsert(batch,time,{preserveUpdatedAt});
        stats.upsertBatches++;
        await query(sql,values);
        stats.upsertedRows+=batch.length;
      }
    },
    async purgeWithdrawn(rows){
      // Durable manual remediation is necessary if a delete fails after D1 removal.
      // Log keys before attempting deletion, so operators can safely retry.
      const remaining=[...await list('image'),...await list('video')];
      const refs=new Set(remaining.flatMap(r=>JSON.parse(r.media).flatMap(m=>[m.key,m.thumbnailKey])));
      const keys=new Set(rows.flatMap(r=>JSON.parse(r.media).flatMap(m=>[m.key,m.thumbnailKey])).filter(k=>k&&!refs.has(k)));
      console.log('Withdrawal unreferenced keys: '+JSON.stringify([...keys]));
      for(const key of keys){
        if(await head(key)){await aws(['delete-object','--bucket',bucket,'--key',key]);known.delete(key);if(await head(key))throw Error('Withdrawal object still exists: '+key);}
      }
    },
    async prepare(m,old,force){
      if(!force&&isValidResolvedMedia(old,m))return mergeMedia(old,m);
      const url=new URL(m.originalUrl);
      if(url.protocol!=='https:'||url.username||url.password||url.port||!hosts.has(url.hostname))throw Error('Unapproved media host');
      const bytes=await retry(async()=>{
        stats.downloads++;
        let response;
        try{response=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(60000)});}
        catch{throw Object.assign(Error('Media network error'),{retryable:true});}
        if(response.status===429||response.status>=500)throw Object.assign(Error('Media HTTP '+response.status),{retryable:true});
        if(!response.ok||!response.body)throw Error('Media HTTP '+response.status);
        if(Number(response.headers.get('content-length'))>maxBytes){await response.body.cancel();throw Error('Media too large');}
        const chunks=[];let size=0;
        for await(const chunk of response.body){size+=chunk.length;if(size>maxBytes)throw Error('Media too large');chunks.push(chunk);}
        return Buffer.concat(chunks);
      });
      const digest=hash(bytes),dir=await mkdtemp(path.join(tmpdir(),'prompt-media-'));
      try{
        const original=path.join(dir,'original'),thumb=path.join(dir,'thumb.webp');
        await writeFile(original,bytes);
        const python=[
          'from PIL import Image,ImageOps',
          'import sys,json,warnings',
          'Image.MAX_IMAGE_PIXELS=40000000',
          'warnings.simplefilter("error",Image.DecompressionBombWarning)',
          'with Image.open(sys.argv[1]) as im:',
          ' fmt=im.format',
          ' assert fmt in ("JPEG","PNG","WEBP","GIF"), "Unsupported image format"',
          ' im.verify()',
          'with Image.open(sys.argv[1]) as im:',
          ' im.load()',
          ' im=ImageOps.exif_transpose(im)',
          ' w,h=im.size',
          ' im.thumbnail((640,640),Image.Resampling.LANCZOS)',
          ' im.convert("RGBA" if "A" in im.getbands() or "transparency" in im.info else "RGB").save(sys.argv[2],"WEBP",quality=82)',
          ' print(json.dumps({"format":fmt,"width":w,"height":h}))'
        ].join('\n');
        const {stdout}=await exec('python3',['-c',python,original,thumb],{timeout:60000});
        const info=JSON.parse(stdout);
        const ext={JPEG:'jpg',PNG:'png',WEBP:'webp',GIF:'gif'}[info.format];
        if(!ext)throw Error('Unsupported image format');
        const key='images/originals/'+digest+'.'+ext,thumbnailKey='images/thumbnails/v1/'+digest+'.webp';
        await upload(key,original,'image/'+(ext==='jpg'?'jpeg':ext));
        await upload(thumbnailKey,thumb,'image/webp');
        return {...m,key,thumbnailKey,width:info.width,height:info.height};
      }finally{await rm(dir,{recursive:true,force:true});}
    }
  };
}

if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  const raw=process.argv.slice(2);
  const flags=new Set();
  let limit=null;
  for(const a of raw){
    if(a.startsWith('--limit=')){
      limit=Number(a.slice('--limit='.length));
      if(!Number.isInteger(limit)||limit<=0)throw Error('Invalid --limit');
      continue;
    }
    if(['--dry-run','--allow-large-delete','--force-media-refresh','--export-only','--skip-delete'].includes(a)){flags.add(a);continue;}
    throw Error('Unknown argument: '+a);
  }
  const snapshot=exportGallery();
  if(limit!==null){
    snapshot.records=snapshot.records.slice(0,limit);
    snapshot.published=snapshot.records.length;
    flags.add('--skip-delete');
  }
  console.log(JSON.stringify({total:snapshot.total,canonical:snapshot.canonical,approved:snapshot.approved,published:snapshot.published,pending:snapshot.pending.length,rejected:snapshot.rejected,limit,skipDelete:flags.has('--skip-delete')}));
  if(!flags.has('--export-only'))await runSync(snapshot,createCloud(),{dryRun:flags.has('--dry-run'),allowLarge:flags.has('--allow-large-delete'),forceMedia:flags.has('--force-media-refresh'),skipDelete:flags.has('--skip-delete')});
}

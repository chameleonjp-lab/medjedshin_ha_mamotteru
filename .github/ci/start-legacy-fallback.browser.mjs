import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';

const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE||'playwright');
const browser=await chromium.launch({args:['--no-sandbox','--use-angle=swiftshader','--enable-unsafe-swiftshader']});
const root=new URL('../../',import.meta.url);
const base='https://medjed-legacy.test';
const rpcOrigin='https://medjed-fake-rpc.test';
const createdAt=Date.parse('2026-12-10T14:59:59Z');
const dbName='medjed-legacy-pending:v1';
const source=await readFile(new URL('ranking-client.js',root),'utf8');
assert.match(source,/const batchEnabled = false;/);
const isolatedSource=source.replace(/https:\/\/[a-z0-9]+\.supabase\.co/g,rpcOrigin);
assert.ok(isolatedSource!==source&&!isolatedSource.includes('.supabase.co'));

const mime={html:'text/html',js:'text/javascript',json:'application/json',png:'image/png',webp:'image/webp'};
const headers={'Access-Control-Allow-Origin':base,'Access-Control-Allow-Headers':'content-type,apikey,accept',
 'Access-Control-Allow-Methods':'POST,OPTIONS','Access-Control-Expose-Headers':'Retry-After'};

async function waitFor(probe,message){
 for(let i=0;i<160;i++){if(await probe())return;await new Promise(r=>setTimeout(r,50));}
 assert.fail(message);
}
const readRows=page=>page.evaluate(name=>new Promise(resolve=>{
 const opening=indexedDB.open(name);
 opening.onupgradeneeded=()=>opening.transaction.abort();
 opening.onerror=()=>resolve([]);
 opening.onsuccess=()=>{
  const db=opening.result;
  const q=db.transaction('pending','readonly').objectStore('pending').getAll();
  q.onsuccess=()=>{db.close();resolve(q.result);};
  q.onerror=()=>{db.close();resolve([]);};
 };
}),dbName);

try {
 for (const [name, late, denyAfterSave] of [['',false,false],['Fixture Player',false,false],['',true,false],['',false,true]]) {
  const context=await browser.newContext({serviceWorkers:'block',locale:'ja-JP',viewport:{width:900,height:700}});
  const sent=[], unrelated=[];
  let releaseFirst;
  const firstResponse=new Promise(resolve=>{releaseFirst=resolve;});
  try {
   await context.addInitScript(({t,late,denyAfterSave})=>{
    const phase=new URLSearchParams(location.search).get('phase');
    Date.now=()=>t+(phase==='early'?65000:phase==='recover'?125000:0);
    const put=Storage.prototype.setItem;
    Storage.prototype.setItem=function(k,v){
     if(k.startsWith('medjed_ranking_pending_v1:')&&(!denyAfterSave||window.rejectPendingUpdates))throw new DOMException('test storage denied','QuotaExceededError');
     return put.call(this,k,v);
    };
    // Keep the original response in flight while two separately opened fixture tabs advance time.
    if (late && phase==='start') {
     const timeout=window.setTimeout;
     window.setTimeout=(fn,delay,...args)=>timeout(fn,delay===8000?30000:delay,...args);
    }
    const timer=window.setInterval;
    window.setInterval=(fn,delay,...args)=>delay===5000?0:timer(fn,delay,...args);
   },{t:createdAt,late,denyAfterSave});
   await context.route('**/*',async route=>{
    const rq=route.request(),url=new URL(rq.url());
    if(url.origin===base&&rq.method()==='GET'){
     const f=url.pathname==='/'?'index.html':url.pathname.slice(1);
     if(!/^(?:index\.html|localization\.js|translations\.js|ranking-client\.js|(?:assets|vendor)\/[\w./-]+)$/.test(f)||f.includes('..'))return route.abort();
     try{return await route.fulfill({contentType:mime[f.split('.').at(-1)]||'application/octet-stream',body:f==='ranking-client.js'?isolatedSource:await readFile(new URL(f,root))});}
     catch(e){if(e.code!=='ENOENT')throw e;return route.fulfill({status:404});}
    }
    const rpc=url.pathname.match(/^\/rest\/v1\/rpc\/(medjed_stats_v1|medjed_start_v1)$/)?.[1];
    if(url.origin!==rpcOrigin||!rpc||!['POST','OPTIONS'].includes(rq.method())){
     if(rq.method()==='POST')unrelated.push(url.pathname);
     return route.abort('blockedbyclient');
    }
    if(rq.method()==='OPTIONS')return route.fulfill({status:204,headers});
    if(rpc==='medjed_stats_v1')return route.fulfill({json:[{total_play_count:17}],headers});
    sent.push(rq.postDataJSON());
    if(sent.length===1){
     if(denyAfterSave){
      await rq.frame().page().evaluate(id=>{
       if(!localStorage.getItem('medjed_ranking_pending_v1:'+id))throw Error('initial save must exist');
       window.rejectPendingUpdates=true;
      },sent[0].p_run_id);
     }
     if(late) await firstResponse;
     return route.fulfill({status:503,body:'fixture temporary failure',headers:{...headers,'Retry-After':'120'}});
    }
    return route.fulfill({json:'accepted',headers});
   });
   const open=async phase=>{
    const p=await context.newPage();
    await p.goto(base+'/?graphics=light&phase='+phase);
    await waitFor(()=>p.locator('#btn-play').isEnabled(),'actual game initializes');
    return p;
   };
   const start=await open('start');
   assert.equal(sent.length,0);
   assert.deepEqual(await readRows(start),[]);
   await start.locator('#player-name').fill(name);
   await start.locator('#btn-play').click();
   await start.locator('#hud-root').waitFor({state:'visible'});
   await waitFor(async()=>{
    const [row]=await readRows(start);
    return sent.length===1 && row && (late || row.retryNotBefore===createdAt+120000);
   },'production OFF must retain the start despite failed LocalStorage and preserve the deadline after 503');
   const [saved]=await readRows(start);
   assert.equal(saved.createdAt,createdAt);
   assert.equal(saved.name,name);
   assert.equal(saved.id,sent[0].p_run_id);
   if(!late){
    await start.close();
    const tooEarly=await open('early');
    await tooEarly.evaluate(()=>MedjedRanking.flush());
    assert.equal(sent.length,1,'no background resend before Retry-After expires');
    await tooEarly.close();
   }

   const tabs=await Promise.all([open('recover'),open('recover')]);
   await waitFor(async()=>sent.length===2 && (await readRows(tabs[0])).length===0,
    'concurrent reloads recover and consume exactly one pending receipt');
   assert.deepEqual(sent[1],sent[0],'old RPC preserves the exact start identity and name');
   if(late){
    const response=start.waitForResponse(r=>r.url().endsWith('/medjed_start_v1')&&r.status()===503);
    releaseFirst();
    await response;
    await start.evaluate(()=>MedjedRanking.flush());
    assert.deepEqual(await readRows(start),[],'a late 503 cannot restore an already-consumed backup');
   }
   await Promise.all(tabs.map(p=>p.evaluate(()=>MedjedRanking.flush())));
   assert.equal(sent.length,2,'accepted receipt is no longer replayable');
   assert.deepEqual(unrelated,[],'no batch, score or other API was contacted');
  } finally { releaseFirst(); await context.close(); }
 }
 console.log('Actual legacy Medjed entry: guest and named starts persist after storage/network failure; deadline and same-ID concurrent replay verified.');
} finally { await browser.close(); }

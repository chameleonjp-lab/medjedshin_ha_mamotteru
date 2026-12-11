import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
const engines=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const engine=process.argv[2] || 'chromium';
const off=await readFile(new URL('../../ranking-client.js',import.meta.url),'utf8');
const on=off.replace('const batchEnabled = false;', 'const batchEnabled = true;');
assert.notEqual(on,off);
const browser=await engines[engine].launch(engine==='chromium'?{...(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{}),args:['--no-sandbox']}:undefined);
const origin='https://medjed-recovery.test';
const at=Date.parse('2026-12-10T14:59:59Z');
const dbName='medjed-start-receipts:v2';
let enabled=true;
const packets=[];
async function wait(check,msg){
 for(let i=0;i<100;i++){
  const v=await check();
  if(v)return v;
  await new Promise(r=>setTimeout(r,25));
 }
 assert.fail(msg);
}
try{
 const ctx=await browser.newContext({serviceWorkers:'block'});
 await ctx.addInitScript(({at})=>{
  window.fixtureNow=at;
  Date.now=()=>window.fixtureNow;
  const put=Storage.prototype.setItem;
  Storage.prototype.setItem=function(key,val){
    if(key.includes('pending')||key.includes('batch'))throw new DOMException('local journal blocked','QuotaExceededError');
    return put.call(this,key,val);
  };
  const set=window.setInterval;
  window.setInterval=(fn,delay,...args)=>delay===5000?0:set(fn,delay,...args);
 },{at});
 await ctx.route('**/*',r=>{
  const url=new URL(r.request().url());
  if(url.origin===origin&&url.pathname==='/ranking.js')return r.fulfill({contentType:'text/javascript',body:enabled?on:off});
  if(url.origin===origin)return r.fulfill({contentType:'text/html',body:'<script src="/ranking.js"></script>'});
  if(url.pathname==='/rest/v1/rpc/medjed_start_batch_v1'){
   const body=r.request().postDataJSON();
   packets.push(body);
   return r.fulfill({json:{status:'accepted',accepted_through:body.p_from}});
  }
  return r.abort('blockedbyclient');
 });
 const state=page=>page.evaluate(name=>new Promise((yes,no)=>{
  const req=indexedDB.open(name);
  req.onupgradeneeded=()=>req.transaction.abort();
  req.onerror=()=>no(req.error);
  req.onsuccess=()=>{
   const db=req.result;
   const q=db.transaction('meta','readonly').objectStore('meta').get('s');
   q.onsuccess=()=>{db.close();yes(q.result);};q.onerror=()=>{db.close();no(q.error);};
  };
 }),dbName);
 const a=await ctx.newPage();
 await a.goto(origin+'/');
 const ids=await a.evaluate(()=>{
  const first=MedjedRanking.start('').id;
  fixtureNow+=2000;
  const second=MedjedRanking.start('').id;
  return [first,second];
 });
 await wait(async()=> (await state(a).catch(()=>null))?.last===2,'Both starts reach IndexedDB');
 await a.evaluate(async t=>{fixtureNow=t;await MedjedRanking.flush();},at+60001);
 assert.deepEqual(packets[0].p_runs.map(r=>[r.run_id,r.play_day]),[[ids[0],'2026-12-10'],[ids[1],'2026-12-11']]);
 assert.equal((await state(a)).ack,1);
 assert.equal(await a.evaluate(()=>Object.keys(localStorage).some(k=>/pending|batch/.test(k))),false);
 await a.close();
 enabled=false;
 const b=await ctx.newPage();
 await b.goto(origin+'/');
 await b.evaluate(async t=>{fixtureNow=t;await MedjedRanking.flush();},at+240000);
 assert.equal(packets.length,2,'the first OFF flush recovers the remaining IndexedDB-only receipt');
 assert.deepEqual(packets[1].p_runs.map(r=>[r.run_id,r.play_day]),[[ids[1],'2026-12-11']]);
 assert.equal((await state(b)).ack,2);
 await b.evaluate(async()=>{await MedjedRanking.flush();});
 assert.equal(packets.length,2);
 const empty=await browser.newContext({serviceWorkers:'block'});
 await empty.route('**/*',r=>{
  const url=new URL(r.request().url());
  if(url.origin===origin&&url.pathname==='/ranking.js')return r.fulfill({contentType:'text/javascript',body:off});
  if(url.origin===origin)return r.fulfill({contentType:'text/html',body:'<script src="/ranking.js"></script>'});
  return r.abort('blockedbyclient');
 });
 const idle=await empty.newPage();
 await idle.goto(origin+'/');
 await idle.evaluate(async()=>{await MedjedRanking.flush();await MedjedRanking.flush();});
 assert.equal(await idle.evaluate(async name=>(await indexedDB.databases()).some(db=>db.name===name),dbName),false,'no journal side-effect for an empty profile');
 await empty.close();
 for(const [status,withDate,headerVisible,expectedMs] of [[429,false,true,600000],[503,true,true,600000],[429,false,false,30000]]) {
  const isolated=await browser.newContext({serviceWorkers:'block'});
  try{
   await isolated.addInitScript(at=>{
    window.fixtureNow=at;Date.now=()=>window.fixtureNow;
    Math.random=()=>0.5;
    const set=window.setInterval;
    window.setInterval=(fn,delay,...args)=>delay===5000?0:set(fn,delay,...args);
   },at);
   let isOn=true;
   const sent=[];
   const cors={'access-control-allow-origin':origin,'access-control-allow-methods':'POST,OPTIONS',
    'access-control-allow-headers':'apikey,content-type',...(headerVisible?{'access-control-expose-headers':'Retry-After'}:{})};
   await isolated.route('**/*',r=>{
    const u=new URL(r.request().url());
    if(u.origin===origin&&u.pathname==='/ranking.js')return r.fulfill({contentType:'text/javascript',body:isOn?on:off});
    if(u.origin===origin)return r.fulfill({contentType:'text/html',body:'<script src="/ranking.js"></script>'});
    if(u.pathname==='/rest/v1/rpc/medjed_start_batch_v1'){
     if(r.request().method()==='OPTIONS')return r.fulfill({status:204,headers:cors});
     assert.equal(r.request().method(),'POST');
     const body=r.request().postDataJSON();
     sent.push(body);
     if(sent.length===1)return r.fulfill({status,headers:{...cors,'Retry-After':withDate?new Date(at+660000+999).toUTCString():'600'},body:'busy'});
     return r.fulfill({headers:cors,json:{status:'accepted',accepted_through:body.p_from+body.p_runs.length-1}});
    }
    return r.abort('blockedbyclient');
   });
   const add=await isolated.newPage();
   await add.goto(origin+'/');
   const id=await add.evaluate(()=>MedjedRanking.start('').id);
   await wait(async()=> (await state(add).catch(()=>null))?.last===1,'Start reaches IndexedDB');
   const flush=(p,t)=>p.evaluate(async t=>{fixtureNow=t;await MedjedRanking.flush();},t);
   await flush(add,at+60000);
   assert.equal(sent.length,1);
   assert.equal((await state(add)).ack,0);
   await add.close();
   isOn=false;
   const restore=await isolated.newPage();
   await restore.goto(origin+'/');
   await flush(restore,at+60000+expectedMs-1);
   assert.equal(sent.length,1,'The old day must remain pending until the HTTP wait elapses after reopening');
   const sibling=await isolated.newPage();
   await sibling.goto(origin+'/');
   await Promise.all([flush(restore,at+60000+expectedMs),flush(sibling,at+60000+expectedMs)]);
   assert.equal(sent.length,2);
   assert.deepEqual(sent[1],sent[0]);
   assert.equal(sent[1].p_runs[0].run_id,id);
   assert.equal(sent[1].p_runs[0].play_day,'2026-12-10');
   assert.equal((await state(restore)).ack,1);
   await flush(restore,at+900000);
   assert.equal(sent.length,2);
  }finally{await isolated.close();}
 }
 for (const status of [429,503]) {
  const legacy=await browser.newContext({serviceWorkers:'block'});
  try {
   const calls=[];
   await legacy.addInitScript(({ at })=>{
    window.fixtureNow=at;
    Date.now=()=>window.fixtureNow;
    const interval=window.setInterval;
    window.setInterval=(fn,delay,...args)=>delay===5000?0:interval(fn,delay,...args);
   },{at});
   await legacy.route('**/*',r=>{
    const url=new URL(r.request().url());
    if(url.origin===origin&&url.pathname==='/ranking.js')return r.fulfill({contentType:'text/javascript',body:off});
    if(url.origin===origin)return r.fulfill({contentType:'text/html',body:'<script src="/ranking.js"></script>'});
    const kind=url.pathname.split('/').at(-1);
    if(!['medjed_start_v1','medjed_finish_v1'].includes(kind))return r.abort('blockedbyclient');
    const headers={'access-control-allow-origin':origin,'access-control-allow-headers':'apikey,content-type',
      'access-control-allow-methods':'POST,OPTIONS','access-control-expose-headers':'Retry-After'};
    if(r.request().method()==='OPTIONS')return r.fulfill({status:204,headers});
    calls.push([kind,r.request().postDataJSON()]);
    if(calls.length===1)return r.fulfill({status,body:'fixture busy',headers:{
     ...headers,'retry-after':status===429?'600':new Date(at+600000).toUTCString(),
    }});
    return r.fulfill({headers,json:kind==='medjed_start_v1'?'accepted':true});
   });
   const old=await legacy.newPage();
   await old.goto(origin+'/');
   const original=await old.evaluate(async()=>{
    const run=MedjedRanking.start('Fixture');
    await MedjedRanking.send(run).catch(()=>{});
    return run;
   });
   assert.equal(original.retryNotBefore,at+600000);
   await old.close();
   const reopened=await legacy.newPage();
   await reopened.goto(origin+'/');
   await reopened.evaluate(async ({original,t})=>{
    fixtureNow=t;
    const run=JSON.parse(localStorage.getItem('medjed_ranking_pending_v1:'+original.id));
    MedjedRanking.finish(run,20,1,false);
    await MedjedRanking.send(run).catch(()=>{});
    await MedjedRanking.flush();
   },{original,t:at+599999});
   assert.equal(calls.length,1,'Neither a result click nor background replay may shorten the wait');
   await reopened.evaluate(async ({id,t})=>{
    fixtureNow=t;
    const run=JSON.parse(localStorage.getItem('medjed_ranking_pending_v1:'+id));
    await MedjedRanking.send(run);
   },{id:original.id,t:at+600000});
   assert.deepEqual(calls.map(([kind])=>kind),['medjed_start_v1','medjed_start_v1','medjed_finish_v1']);
   assert.deepEqual(calls[1],calls[0]);
   assert.equal(calls[2][1].p_run_id,original.id);
   assert.equal(await reopened.evaluate(id=>localStorage.getItem('medjed_ranking_pending_v1:'+id),original.id),null);
  }finally{await legacy.close();}
 }
 console.log(engine+': legacy 429/503 waits survive reopening and result requests without changing the original start ID');
 const overlap=await browser.newContext({serviceWorkers:'block'});
 try {
  const calls=[];
  let reply;
  const waitForLate=new Promise(resolve=>{reply=resolve;});
  await overlap.addInitScript(({at})=>{
   window.fixtureNow=at;
   Date.now=()=>window.fixtureNow;
   const interval=window.setInterval;
   window.setInterval=(fn,delay,...args)=>delay===5000?0:interval(fn,delay,...args);
  },{at});
  await overlap.route('**/*',async r=>{
   const url=new URL(r.request().url());
   if(url.origin===origin&&url.pathname==='/ranking.js')return r.fulfill({contentType:'text/javascript',body:off});
   if(url.origin===origin)return r.fulfill({contentType:'text/html',body:'<script src="/ranking.js"></script>'});
   const kind=url.pathname.split('/').at(-1);
   if(!['medjed_start_v1','medjed_finish_v1'].includes(kind))return r.abort('blockedbyclient');
   const headers={'access-control-allow-origin':origin,'access-control-allow-headers':'apikey,content-type',
     'access-control-allow-methods':'POST,OPTIONS','access-control-expose-headers':'Retry-After'};
   if(r.request().method()==='OPTIONS')return r.fulfill({status:204,headers});
   calls.push([kind,r.request().postDataJSON()]);
   if(calls.length===1){
    await waitForLate;
    return r.fulfill({status:503,body:'late failure',headers:{...headers,'retry-after':'600'}});
   }
   return r.fulfill({headers,json:kind==='medjed_start_v1'?'accepted':true});
  });
  const owner=await overlap.newPage(),sibling=await overlap.newPage();
  await owner.goto(origin+'/');
  const original=await owner.evaluate(()=>window.original=MedjedRanking.start('Fixture'));
  await sibling.goto(origin+'/');
  await sibling.evaluate(original=>{window.pendingSend=MedjedRanking.send(original).catch(()=>null);},original);
  await wait(()=>calls.length===1,'Earlier tab has an in-flight start');
  await owner.evaluate(async()=>{
    MedjedRanking.finish(window.original,20,1,false);
    await MedjedRanking.send(window.original);
  });
  const stored=()=>owner.evaluate(id=>localStorage.getItem('medjed_ranking_pending_v1:'+id),original.id);
  assert.equal(await stored(),null,'An accepted result consumes its pending receipt');
  reply();
  await sibling.evaluate(()=>window.pendingSend);
  assert.equal(await stored(),null,'The late 503 must not bring the consumed receipt back');
  await sibling.evaluate(async t=>{fixtureNow=t;await MedjedRanking.flush();},at+600001);
  assert.deepEqual(calls.map(([kind])=>kind),['medjed_start_v1','medjed_start_v1','medjed_finish_v1']);
  assert.deepEqual(calls[0],calls[1]);
 }finally{await overlap.close();}
 console.log(engine+': a late failure cannot resurrect a consumed legacy receipt across tabs');
 console.log(engine+': numeric, HTTP-date and hidden Retry-After cases keep the exact receipt across closing, rollout OFF, two tabs and JST midnight');
 console.log(engine+': OFF reopened persisted partial receipt without replaying the accepted start');
}finally{await browser.close();}

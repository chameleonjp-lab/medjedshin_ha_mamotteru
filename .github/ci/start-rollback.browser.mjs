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
 console.log(engine+': OFF reopened persisted partial receipt without replaying the accepted start');
}finally{await browser.close();}

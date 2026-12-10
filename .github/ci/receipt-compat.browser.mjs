import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
const browsers=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const engine=process.argv[2] || 'chromium';
assert.ok(['chromium','webkit'].includes(engine));
const source=(await readFile(new URL('../../ranking-client.js',import.meta.url),'utf8')).replace('  async function playCount()', '  window.makeBox=(dbName,diagnosticsEnabled)=>createReceiptOutbox({dbName,diagnosticsEnabled,indexedDB,keyRange:IDBKeyRange,uuid:()=>crypto.randomUUID()});\n  async function playCount()');
const browser=await browsers[engine].launch(engine==='chromium'?{...(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{}),args:['--no-sandbox']}:undefined);
try{
 const ctx=await browser.newContext({serviceWorkers:'block'});
 const outside=[];
 await ctx.route('**/*',r=>{const u=new URL(r.request().url());if(u.origin!=='https://medjed.test'){outside.push(u.origin);return r.abort('blockedbyclient');}
 if(u.pathname==='/candidate.js')return r.fulfill({body:source,contentType:'application/javascript'});
 return r.fulfill({body:'<script src="/candidate.js"></script>',contentType:'text/html'});});
 const p=await ctx.newPage(),q=await ctx.newPage();
 for(const page of [p,q]) await page.goto('https://medjed.test/');
 const id=n=>'903b30ac-d0b2-43c2-b05f-'+String(n).padStart(12,'0');
 const day=Date.parse('2026-12-07T14:59:00Z');
 const choose=(page,spec)=>page.evaluate(([name,on])=>{window.box=makeBox(name,on)},spec);
 const append=(page,n,t)=>page.evaluate(([id,playerId,createdAt])=>box.append({id,playerId,createdAt,name:'fixture',clientVersion:'medjedshin_ha_mamotteru-20261126-01'}),[id(n),id(99),t]);
 const claim=(page,t,owner,force=false)=>page.evaluate(s=>box.claim(...s),[t,force,owner]);
 const settle=(page,packet,response,t)=>page.evaluate(([p,r,t])=>box.settle(p,r,t,()=>.5),[packet,response,t]);
 const status=(page,n)=>page.evaluate(id=>box.getStatus(id),id(n));
 const invalid=(ack,slot)=>({status:'invalid',reason:'receipt_conflict_or_day_before_rollout',rejection_kind:'day_before_rollout',accepted_through:ack,rejected_slot:slot});
 await choose(p,['rotation',false]);await choose(q,['rotation',true]);
 await append(p,1,day);await append(p,2,day-86400000);await append(p,3,day+61000);
 const legacy=await claim(p,day+62000,'legacy');
 assert.equal(legacy.rows.length,3);
 await settle(p,legacy,{status:'invalid',reason:'receipt_conflict_or_day_before_rollout',accepted_through:0},day+62001);
 assert.equal(await claim(p,day+120000,'legacy-reopened'),null);
 const upgraded=await claim(q,day+123000,'new');
 assert.deepEqual(upgraded.rows.map(x=>x.id),[id(1),id(2),id(3)]);
 await settle(q,upgraded,invalid(0,2),day+123001);
 assert.equal(await claim(q,day+182000,'closing',true),null);
 const prefix=await claim(q,day+184000,'prefix');
 assert.deepEqual(prefix.rows.map(x=>x.id),[id(1)]);
 await settle(q,prefix,{status:'accepted',accepted_through:1},day+184001);
 const hold=await claim(q,day+245000,'hold');
 await settle(q,hold,invalid(1,2),day+245001);
 assert.deepEqual(await status(q,2),{known:true,accepted:false,held:'day_before_rollout'});
 await q.reload();await choose(q,['rotation',true]);
 await append(q,2,day-86400000);
 const post=await claim(q,day+306000,'valid');
 assert.notEqual(post.producer,upgraded.producer);
 assert.equal(post.first-post.slotBase,1);
 assert.deepEqual(post.rows.map(x=>[x.id,x.day,x.playerId,x.name]),[[id(3),'2026-12-08',id(99),'fixture']]);
 await settle(q,hold,{status:'accepted',accepted_through:2},day+306001);
 assert.deepEqual(await status(q,3),{known:true,accepted:false,held:null});
 await settle(q,post,{status:'accepted',accepted_through:1},day+306002);
 assert.equal((await status(q,3)).accepted,true);
 assert.equal(await claim(q,day+370000,'empty'),null);
 await choose(q,['held-last',true]);
 await append(q,4,day-86400000);
 const single=await claim(q,day+500000,'single');
 await settle(q,single,{...invalid(0,1),retry_after_seconds:120},day+500001);
 assert.equal((await status(q,4)).accepted,false);
 await append(q,5,day+1000); // A previously open tab delivers a valid older journal now.
 assert.equal(await claim(q,day+500002,'fast',true),null);
 assert.equal(await claim(q,day+620000,'almost'),null);
 const delayed=await claim(q,day+620001,'delayed');
 assert.equal(delayed.first-delayed.slotBase,1);
 assert.deepEqual(delayed.rows.map(x=>x.id),[id(5)]);
 console.log('Old halted v1 upgraded, prefix accepted, held ID not ranked, valid named suffix preserved, stale replay ignored.');
 await choose(q,['partial-progress',true]);
 for(let n=100;n<138;n++) await append(q,n,day);
 let t=day+700000;
 let frame=await claim(q,t,'partial-a');
 assert.equal(frame.rows.length,30);
 await settle(q,frame,{status:'accepted',accepted_through:1,retry_after_seconds:90},t);
 assert.equal(await claim(q,t+89999,'early',true),null);
 t+=90000;
 frame=await claim(q,t,'partial-b');
 assert.equal(frame.first,2);
 await settle(q,frame,{status:'accepted',accepted_through:2},t);
 assert.equal(await claim(q,t+59999,'interval',true),null);
 t+=60000;
 frame=await claim(q,t,'partial-c');
 assert.ok(frame,'positive partial ACK must not escalate the normal one-minute interval');
 assert.equal(frame.first,3);
 await settle(q,frame,{status:'accepted',accepted_through:3},t);
 assert.ok(await claim(q,t+60000,'partial-d'),'repeated positive partial ACKs must not grow the retry interval');
 await choose(q,['no-progress',true]);
 for(let n=200;n<238;n++) await append(q,n,day);
 t+=240000;
 frame=await claim(q,t,'zero-initial');
 await settle(q,frame,{status:'accepted',accepted_through:2},t);
 t+=60000;
 frame=await claim(q,t,'zero-start');
 for (const interval of [60000,120000,240000]) {
  await settle(q,frame,{status:'accepted',accepted_through:2},t);
  assert.equal(await claim(q,t+interval-1,'no-progress-early',true),null);
  t+=interval;
  if (interval===120000) {
   await q.reload(); await choose(q,['no-progress',true]);
  }
  frame=await claim(q,t,'no-progress-next');
  assert.ok(frame,'retry deadline survives reopening');
  assert.equal(frame.first,3);
  assert.equal(frame.rows[0].id,id(202));
 }
 await settle(q,frame,{status:'accepted',accepted_through:3},t);
 frame=await claim(q,t+60000,'progress-resets-backoff');
 assert.equal(frame.first,4);
 assert.equal(frame.rows[0].id,id(203));
 assert.equal((await status(q,202)).accepted,true);
 assert.equal((await status(q,203)).accepted,false);
 console.log('Partial ACK pacing, server floor, zero-progress retry and unsent receipts verified.');

 for (const [variant,response,expected] of [
  ['valid',{status:'invalid',reason:'receipt_conflict',accepted_through:1,rejection_kind:'receipt_conflict',rejected_slot:2},[true,false,false]],
  ['mismatch',{status:'invalid',reason:'receipt_conflict',accepted_through:2,rejection_kind:'receipt_conflict',rejected_slot:2},[false,false,false]],
  ['out-of-bounds',{status:'invalid',reason:'receipt_conflict',accepted_through:3,rejection_kind:'receipt_conflict',rejected_slot:4},[false,false,false]],
  ['undocumented',{status:'invalid',reason:'receipt_conflict',accepted_through:1},[false,false,false]],
 ]) {
  await choose(q,['mixed-server-ack-'+variant,true]);
  for(const n of [401,402,403]) await append(q,n,day);
  const packet=await claim(q,day+700000,'mixed-'+variant);
  await settle(q,packet,response,day+700001);
  await q.reload();await choose(q,['mixed-server-ack-'+variant,true]);
  const statuses=await Promise.all([401,402,403].map(n=>status(q,n)));
  assert.deepEqual(statuses.map(s=>s.known),[true,true,true]);
  assert.deepEqual(statuses.map(s=>s.accepted),expected,variant+' committed-prefix acknowledgement');
  if (variant==='valid') {
   assert.equal(statuses[1].held,'receipt_conflict');
   assert.equal(await claim(q,day+760000,'too-early',true),null);
   const follow=await claim(q,day+760001,'other-tab-retry');
   assert.ok(follow,'independent suffix should remain sendable');
   assert.notEqual(follow.producer,packet.producer);
   assert.equal(follow.first-follow.slotBase,1);
   assert.deepEqual(follow.rows.map(r=>[r.id,r.day,r.playerId,r.name]),[[id(403),'2026-12-07',id(99),'fixture']]);
   await settle(q,packet,{status:'accepted',accepted_through:3},day+760001);
   assert.equal((await status(q,403)).accepted,false);
   await settle(q,follow,{status:'accepted',accepted_through:1},day+760002);
   assert.equal((await status(q,403)).accepted,true);
   assert.deepEqual(await status(q,402),{known:true,accepted:false,held:'receipt_conflict'});
  } else {
   assert.equal(await claim(q,day+900000,'cannot-replay-conflict',true),null);
  }
 }

 await choose(q,['conflict-first',true]);
 await append(q,501,day);
 await append(q,502,day+61_000);
 const firstConflict=await claim(q,day+900000,'first-conflict');
 await settle(q,firstConflict,{status:'invalid',reason:'receipt_conflict',accepted_through:0,rejection_kind:'receipt_conflict',rejected_slot:1,retry_after_seconds:90},day+900001);
 assert.equal((await status(q,501)).held,'receipt_conflict');
 assert.equal(await claim(q,day+990000,'before-server-floor',true),null);
 const afterFirst=await claim(q,day+990001,'after-server-floor');
 assert.equal(afterFirst.first-afterFirst.slotBase,1);
 assert.deepEqual(afterFirst.rows.map(row=>[row.id,row.day]),[[id(502),'2026-12-08']]);
 await settle(q,afterFirst,{status:'accepted',accepted_through:1},day+990002);
 assert.equal((await status(q,502)).accepted,true);
 assert.equal((await status(q,501)).accepted,false);
 console.log('Mixed committed prefix and receipt conflict: only a verified prefix unlocks ranking.');

 await choose(q,['rollback-reader',true]);
 await append(q,601,day);await append(q,602,day+61000);
 const initialRollback=await claim(q,day+150000,'before-rollback');
 await settle(q,initialRollback,{status:'accepted',accepted_through:1},day+150001);
 await q.reload();
 const staleError=await q.evaluate(() => new Promise(resolve=>{
  const opening=indexedDB.open('rollback-reader',1);
  opening.onerror=()=>resolve(opening.error.name);
  opening.onsuccess=()=>{opening.result.close();resolve('opened')};
 }));
 assert.equal(staleError,'VersionError','legacy bundles require the compatible reader');
 await q.close();
 const reopened=await ctx.newPage();
 await reopened.goto('https://medjed.test/');
 await choose(reopened,['rollback-reader',false]);
 assert.equal((await status(reopened,601)).accepted,true);
 assert.equal((await status(reopened,602)).accepted,false);
 const resumed=await claim(reopened,day+210001,'after-rollback');
 assert.equal(resumed.producer,initialRollback.producer);
 assert.deepEqual(resumed.rows.map(r=>[r.id,r.day]),[[id(602),'2026-12-08']]);
 await settle(reopened,resumed,{status:'accepted',accepted_through:2},day+210002);
 assert.equal((await status(reopened,602)).accepted,true);
 assert.equal(await claim(reopened,day+300000,'no-duplicate'),null);
 assert.equal(await reopened.evaluate(async now=>box.claimLegacy(now),day+300000),true);
 assert.deepEqual(outside,[],'compatibility fixture must not request external origins');
 console.log('Versionless OFF reader can recover both journals after a v2 open; stale v1 still fails safely.');
}finally{await browser.close();}

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';

const {chromium,webkit}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE||'playwright');
const engine=process.argv.includes('webkit')?webkit:chromium;
const browser=await engine.launch({
  ...(process.env.BROWSER_PATH?{executablePath:process.env.BROWSER_PATH}:{}),
  ...(engine===chromium?{args:['--no-sandbox']}:{}),
});
const base='https://medjed-dual-storage.test';
const source=await readFile(new URL('../../ranking-client.js',import.meta.url),'utf8');
assert.match(source,/const batchEnabled = false;/);
const isolated=source.replace(/https:\/\/[a-z0-9]+\.supabase\.co/g,base);
assert.notEqual(isolated,source);
assert.ok(!isolated.includes('.supabase.co'));
const at=Date.parse('2026-12-31T23:59:59+09:00');
try {
  for (const mode of ['refused','stalled','conflict','consumed']) {
    const ctx=await browser.newContext({serviceWorkers:'block'});
    const writes=[],unexpected=[];
    try {
      await ctx.addInitScript(({at,mode})=>{
        const phase=location.search.slice(1);
        window.clock=at+(phase==='recover'?125000:0);
        Date.now=()=>window.clock;
        window.allowStore=phase!=='start';
        const nativeSet=Storage.prototype.setItem;
        Storage.prototype.setItem=function(k,v){
          if(!window.allowStore&&k.startsWith('medjed_ranking_pending_v1:'))throw Error('fixture LocalStorage denial');
          return nativeSet.call(this,k,v);
        };
        const originalIdb=window.indexedDB;
        if(phase==='start')Object.defineProperty(window,'indexedDB',{get(){
          if(window.recoverInFirstTab)return originalIdb;
          if(mode==='stalled')return {open(){window.openStalled=true;return {};}};
          throw Error('fixture IndexedDB denial');
        }});
        Object.defineProperty(Navigator.prototype,'onLine',{get:()=>phase==='recover'||window.recoverInFirstTab===true});
        const timer=window.setInterval;
        window.setInterval=(cb,ms,...args)=>ms===5000?0:timer(cb,ms,...args);
      },{at,mode});
      await ctx.route('**/*',r=>{
        const q=r.request(),u=new URL(q.url());
        if(u.origin===base&&u.pathname==='/')return r.fulfill({contentType:'text/html',body:'<!doctype html><script src="/ranking-client.js"></script>'});
        if(u.origin===base&&u.pathname==='/ranking-client.js')return r.fulfill({contentType:'text/javascript',body:isolated});
        if(u.origin===base&&u.pathname==='/favicon.ico')return r.fulfill({status:204});
        if(u.origin===base&&q.method()==='POST'&&u.pathname.startsWith('/rest/v1/rpc/')){
          const name=u.pathname.split('/').at(-1);
          if(name==='medjed_start_v1'||name==='medjed_finish_v1'){
            writes.push([name,q.postDataJSON()]);
            return r.fulfill({json:name==='medjed_start_v1'?'accepted':true});
          }
        }
        unexpected.push(u.href);
        return r.abort();
      });
      const open=async phase=>{const p=await ctx.newPage();await p.goto(base+'/?'+phase);return p;};
      const current=await open('start');
      const run=await current.evaluate(mode=>{
        const run=MedjedRanking.start(mode==='stalled'?'確認用':'');
        if(run.name)MedjedRanking.finish(run,91,3,false);
        return run;
      },mode);
      const key='medjed_ranking_pending_v1:'+run.id;
      assert.equal(await current.evaluate(k=>localStorage.getItem(k),key),null);
      if(mode==='stalled')await current.waitForFunction(()=>window.openStalled);
      await current.evaluate(t=>{window.clock=t+5000;window.allowStore=true;},at);
      const sibling=mode==='conflict'?await open('observer'):mode==='consumed'?await open('recover'):null;
      const read=p=>p.evaluate(k=>JSON.parse(localStorage.getItem(k)),key);
      const save=()=>current.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pagehide')));
      if(mode==='conflict'){
        const other={...run,createdAt:at-1};
        await sibling.evaluate(({key,other})=>localStorage.setItem(key,JSON.stringify(other)),{key,other});
        await save();
        assert.deepEqual(await read(sibling),other);
        await current.close();
      }else{
        await save();
        const saved=await read(current);
        assert.ok(saved,'recovered primary must protect original receipt before close');
        assert.equal(saved.id,run.id);
        assert.equal(saved.createdAt,at);
        assert.equal(saved.name,run.name);
        assert.deepEqual(saved.result,run.result);
        if(mode==='consumed'){
          await sibling.evaluate(()=>MedjedRanking.flush());
          assert.equal(writes.length,1,'the sibling actually acknowledged the start');
          assert.equal(await read(current),null,'sibling removed the acknowledged receipt');
          await save();
          assert.equal(await read(current),null,'do not recreate the consumed primary receipt');
          await current.evaluate(async t=>{
            window.clock=t+300000;
            window.recoverInFirstTab=true;
            await MedjedRanking.flush();
          },at);
          assert.equal(writes.length,1,'recovering IndexedDB later must not resend the in-memory shadow');
          await current.close();
        }else{
          await current.close();
          assert.equal(writes.length,0,'closing offline sends nothing');
          const tabs=await Promise.all([open('recover'),open('recover')]);
          await Promise.all(tabs.map(p=>p.evaluate(()=>MedjedRanking.flush())));
          assert.deepEqual(writes.map(([name])=>name),run.name?['medjed_start_v1','medjed_finish_v1']:['medjed_start_v1']);
          assert.ok(writes.every(([,body])=>body.p_run_id===run.id&&body.p_player_id===run.playerId));
          assert.equal(await read(tabs[0]),null);
          const n=writes.length;
          await Promise.all(tabs.map(p=>p.evaluate(()=>MedjedRanking.flush())));
          assert.equal(writes.length,n);
        }
      }
      assert.deepEqual(unexpected,[]);
      console.log(engine.name(),mode,'passed');
    }finally{await ctx.close();}
  }

  {
    const ctx=await browser.newContext({serviceWorkers:'block'});
    const requests=[], unexpected=[];
    try {
      await ctx.addInitScript(at=>{
        window.clock=at;
        Date.now=()=>window.clock;
        if(location.search==='?no-idb')Object.defineProperty(window,'indexedDB',{get(){
          throw Error('fixture IndexedDB denial on reload');
        }});
        const timer=window.setInterval;
        window.setInterval=(cb,ms,...args)=>ms===5000?0:timer(cb,ms,...args);
      },at);
      await ctx.route('**/*',r=>{
        const q=r.request(),u=new URL(q.url());
        if(u.origin!==base){unexpected.push(u.href);return r.abort();}
        if(u.pathname==='/')return r.fulfill({contentType:'text/html',body:'<!doctype html><script src="/ranking-client.js"></script>'});
        if(u.pathname==='/ranking-client.js')return r.fulfill({contentType:'text/javascript',body:isolated});
        if(u.pathname==='/favicon.ico')return r.fulfill({status:204});
        if(u.pathname==='/rest/v1/rpc/medjed_start_v1'&&q.method()==='POST'){
          requests.push(q.postDataJSON());
          return r.fulfill({json:'accepted'});
        }
        unexpected.push(u.href);
        return r.abort();
      });
      const open=async mode=>{const p=await ctx.newPage();await p.goto(base+'/?'+mode);return p;};
      const initial=await open('healthy');
      const runs=await initial.evaluate(()=>{
        const first=MedjedRanking.start('');
        window.clock+=1;
        return [first,MedjedRanking.start('')];
      });
      await initial.close();
      const tabs=await Promise.all([open('no-idb'),open('healthy')]);
      assert.ok(await tabs[0].evaluate(()=>typeof navigator.locks?.request==='function'),'fixture requires real Web Locks');
      const time=async delta=>Promise.all(tabs.map(p=>p.evaluate(t=>{window.clock=t;},at+delta)));
      const flush=p=>p.evaluate(()=>MedjedRanking.flush());
      await time(120000);
      await tabs[0].evaluate(()=>{
        window.originalFixtureSetItem=Storage.prototype.setItem;
        Storage.prototype.setItem=function(key,value){
          if(key==='medjed:legacy-replay:v1')throw Error('fixture refuses durable retry lease');
          return window.originalFixtureSetItem.call(this,key,value);
        };
      });
      await flush(tabs[0]);
      assert.deepEqual(requests,[],'without durable cross-tab coordination, do not send');
      assert.deepEqual(await tabs[0].evaluate(ids=>ids.map(id=>
        JSON.parse(localStorage.getItem('medjed_ranking_pending_v1:'+id))?.id),runs.map(r=>r.id)),
        runs.map(r=>r.id),'refusing coordination does not remove either saved start');
      await tabs[0].evaluate(()=>{Storage.prototype.setItem=window.originalFixtureSetItem;});
      await flush(tabs[0]);
      assert.deepEqual(requests.map(r=>r.p_run_id),[runs[0].id],'only the original due start may be restored without IndexedDB');
      await time(179999);
      await Promise.all(tabs.map(flush));
      assert.deepEqual(requests.map(r=>r.p_run_id),[runs[0].id],'healthy and degraded tabs must share the deadline');
      await time(180000);
      await Promise.all(tabs.map(flush));
      assert.deepEqual(requests.map(r=>r.p_run_id),runs.map(r=>r.id),'one request per window, no replay of the acknowledged row');
      for(let i=0;i<2;i++)assert.equal(requests[i].p_player_id,runs[i].playerId);
      assert.deepEqual(unexpected,[]);
      console.log(engine.name(),'legacy retry without IndexedDB and shared Web Locks deadline passed');
    }finally{await ctx.close();}
  }
}finally{await browser.close();}

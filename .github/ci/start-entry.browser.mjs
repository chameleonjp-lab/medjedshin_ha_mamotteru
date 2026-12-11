import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({args:['--no-sandbox','--use-angle=swiftshader','--enable-unsafe-swiftshader']});
const root = new URL('../../', import.meta.url);
const origin = 'https://medjed-entry.test';
const dbName = 'medjed-start-receipts:v2';
const firstTime = Date.parse('2026-12-10T14:59:59Z');
const source = await readFile(new URL('ranking-client.js', root), 'utf8');
const enrolled = source.replace('const batchEnabled = false;', 'const batchEnabled = true;');
assert.notEqual(enrolled, source, 'production candidate stays OFF');
let useEnrollment = true;
const sent = [];
const otherWrites = [];
const type = {html:'text/html',js:'text/javascript',json:'application/json',png:'image/png',jpg:'image/jpeg',webp:'image/webp',svg:'image/svg+xml'};
const cors = {'Access-Control-Allow-Origin': origin,'Access-Control-Allow-Methods':'GET,POST,OPTIONS','Access-Control-Allow-Headers':'apikey,content-type'};

async function expectPoll(probe, expected, message) {
  for (let i=0; i<120; i++) {
    if (Object.is(await probe(), expected)) return;
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  assert.fail(message);
}

try {
  const context = await browser.newContext({serviceWorkers:'block', locale:'ja-JP', viewport:{width:900,height:700}});
  await context.addInitScript(time => {
    const reopen = new URLSearchParams(location.search).has('returning');
    Date.now = () => time + (reopen ? 65_000 : 0);
    const setItem=Storage.prototype.setItem;
    Storage.prototype.setItem=function(key,value) {
      if (/^medjed_ranking_(?:batch_)?pending_v1:/.test(key)) throw new DOMException('fixture denies journal','QuotaExceededError');
      return setItem.call(this,key,value);
    };
    // Only code that really runs on page entry may recover. No 5s interval or test-triggered flush.
    const setIntervalOriginal=window.setInterval;
    window.setInterval=(fn,delay,...args)=>delay===5000?0:setIntervalOriginal(fn,delay,...args);
  },firstTime);
  await context.route('**/*',async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === origin && request.method() === 'GET') {
      const path = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      if (path === 'ranking-client.js') return route.fulfill({contentType:'text/javascript',body:useEnrollment?enrolled:source});
      if (!/^(?:index\.html|localization\.js|translations\.js|(?:vendor|assets)\/[\w./-]+)$/.test(path) || path.includes('..')) return route.abort();
      try {
        return await route.fulfill({contentType:type[path.split('.').at(-1)] || 'application/octet-stream',body:await readFile(new URL(path,root))});
      } catch(error) { if (error.code !== 'ENOENT') throw error; return route.fulfill({status:404}); }
    }
    const rpc = url.pathname.match(/^\/rest\/v1\/rpc\/(medjed_stats_v1|medjed_start_batch_v1)$/)?.[1];
    if (!rpc || !['OPTIONS','POST'].includes(request.method())) {
      if (request.method() === 'POST') otherWrites.push(url.pathname);
      return route.abort('blockedbyclient');
    }
    if (request.method() === 'OPTIONS') return route.fulfill({status:204,headers:cors});
    if (rpc === 'medjed_stats_v1') return route.fulfill({json:[{total_play_count:17}],headers:cors});
    const body=request.postDataJSON();
    sent.push(body);
    return route.fulfill({json:{status:'accepted',accepted_through:body.p_from},headers:cors});
  });
  const state=page=>page.evaluate(name=>new Promise(resolve=>{
    const req=indexedDB.open(name);
    req.onupgradeneeded=()=>req.transaction.abort();
    req.onerror=()=>resolve(null);
    req.onsuccess=()=>{
      const db=req.result;
      if(!db.objectStoreNames.contains('meta')){db.close();resolve(null);return;}
      const tx=db.transaction(['meta','entries'],'readonly');
      const meta=tx.objectStore('meta').get('s');
      const entries=tx.objectStore('entries').getAll();
      tx.oncomplete=()=>{db.close();resolve(meta.result?{...meta.result,entries:entries.result}:null);};
      tx.onerror=tx.onabort=()=>{db.close();resolve(null);};
    };
  }),dbName);
  const page=await context.newPage();
  await page.goto(origin+'/?graphics=light');
  await expectPoll(()=>page.locator('#title-play-count-value').textContent(),'17','homepage count uses only the isolated fixture');
  await expectPoll(()=>page.locator('#btn-play').isEnabled(),true,'actual game initialized');
  assert.equal(sent.length,0,'opening the title does not send or count a start');
  assert.equal(await state(page),null,'opening the title does not create a start receipt');
  await page.locator('#player-name').fill('');
  await page.locator('#btn-play').click();
  await page.locator('#hud-root').waitFor({state:'visible'});
  await expectPoll(async()=> (await state(page))?.last,1,'actual start stored one receipt');
  assert.equal(sent.length,0,'no immediate send before the coalescing interval');
  assert.equal(await page.evaluate(()=>Object.keys(localStorage).some(key=>/^medjed_ranking_(?:batch_)?pending_v1:/.test(key))),false);
  const [saved] = (await state(page)).entries;
  assert.match(saved.id,/^[a-f0-9-]{36}$/);
  await context.setOffline(true);
  await page.close();
  assert.equal(sent.length,0,'closing offline did not transmit');
  useEnrollment=false;
  await context.setOffline(false);
  const returning=await context.newPage();
  await returning.goto(origin+'/?graphics=light&returning=1');
  await returning.locator('#title-screen').waitFor({state:'visible'});
  await expectPoll(async()=> (await state(returning))?.ack,1,'page entry recovers pending receipt with enrollment OFF');
  assert.equal(sent.length,1,'exactly one packet after reopening');
  assert.equal(sent[0].p_runs.length,1);
  assert.equal(sent[0].p_runs[0].run_id,saved.id);
  assert.equal(sent[0].p_runs[0].play_day,'2026-12-10','reopening crossed midnight but preserves origin day');
  assert.equal((await state(returning)).last,1,'returning to title did not count a second play');
  assert.deepEqual((await state(returning)).entries.map(({id,seq})=>[id,seq]),[[saved.id,1]],'keep the accepted ID so a later result still has a receipt');
  await returning.close();
  const again=await context.newPage();
  await again.goto(origin+'/?graphics=light&returning=1');
  await expectPoll(()=>again.locator('#title-play-count-value').textContent(),'17','second reopening initialized');
  const acknowledged=await state(again);
  assert.equal(acknowledged.ack,1,'accepted cursor survives another close and reopen');
  assert.equal(acknowledged.last,1);
  assert.deepEqual(acknowledged.entries.map(({id,seq})=>[id,seq]),[[saved.id,1]]);
  assert.equal(sent.length,1,'second reopening does not replay an acknowledged start');
  assert.deepEqual(otherWrites,[]);
  console.log('Actual Medjed entry: title 0, start 1, entry OFF recovers IndexedDB-only receipt once, preserving JST date.');
} finally {
  await browser.close();
}

(() => {
  'use strict';

  const endpoint = 'https://mlpnjgezrnhdxsxolyzj.supabase.co/rest/v1/rpc/';
  const apiKey = 'sb_publishable_drzcy0v97knU6FgjqSgBHw_0A9XPdFM';
  const clientVersion = 'medjedshin_ha_mamotteru-20261126-01';
  const nameKey = 'medjed_player_name_v1';
  const playerKey = 'medjed_player_id_v1';
  const pendingPrefix = 'medjed_ranking_pending_v1:';
  const batchPrefix = 'medjed_ranking_batch_pending_v1:';
  // Enable only after the receiver and both dated readers are verified.
  const batchEnabled = false;
  // Enable separately only after verifying the compatible receiver.
  const batchDiagnosticsEnabled = false;
  let batchPromise;
  let background;
  let nextOutboxProbeAt = 0;
  const receiptDb = 'medjed-start-receipts:v2';
  let replayingOld;
  const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  const forbiddenNameCharacters = /[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069]/u;
  const starting = new Map();
  const finishing = new Map();

  function get(key) {
    try { return localStorage.getItem(key); } catch { return null; }
  }

  function set(key, value) {
    try { localStorage.setItem(key, value); return true; } catch { return false; }
  }

  // The batch journal is not an outlet for starts owned by the legacy RPC.
  // Use a separate journal only if the legacy LocalStorage write fails.
  const legacyBackupName = 'medjed-legacy-pending:v1';
  const legacyShadow = new Map();
  const localRecovery = new Map();
  const legacyWrites = new Map();
  let legacyCache;
  let legacyOpen;
  let legacyOpenCreates=false;
  let nextBackupProbeAt=0;
  const backupOnDisk=new Set();

  function openLegacyBackup(create) {
    if (legacyCache) return Promise.resolve(legacyCache);
    if (legacyOpen) return create&&!legacyOpenCreates ? legacyOpen.then(db=>db??openLegacyBackup(true)) : legacyOpen;
    legacyOpenCreates=create;
    legacyOpen=new Promise(resolve => {
      try {
        const opening = indexedDB.open(legacyBackupName);
        opening.onupgradeneeded = () => {
          if (!create) opening.transaction.abort();
          else opening.result.createObjectStore('pending');
        };
        opening.onblocked = opening.onerror = () => resolve(null);
        opening.onsuccess = () => {
          const db = opening.result;
          if (!db.objectStoreNames.contains('pending')) { db.close(); resolve(null); return; }
          db.onversionchange = () => { db.close(); legacyCache = undefined; };
          legacyCache = db;
          resolve(db);
        };
      } catch { resolve(null); }
    }).finally(()=>{legacyOpen=undefined;});
    return legacyOpen;
  }

  function sameLegacyStart(a,b) {
    return !!a && !!b && a.id === b.id && a?.playerId === b?.playerId &&
      a?.createdAt === b?.createdAt && a?.clientVersion === b?.clientVersion &&
      a?.name === b?.name && !a?.batch && !b?.batch;
  }
  function mergePending(run,prior) {
    return {...run, started: run.started || prior?.started === true,
      retryNotBefore: Math.max(run.retryNotBefore ?? 0, prior?.retryNotBefore ?? 0) || undefined,
      result: run.result ?? prior?.result, terminal: run.terminal ?? prior?.terminal};
  }

  function queueLegacyBackup(row,key,op) {
    const pending = Promise.resolve(legacyWrites.get(key)).then(async () => {
      const db = await openLegacyBackup(op==='create');
      if (!db) return false;
      return new Promise(resolve => {
        try {
          const tx=db.transaction('pending','readwrite');
          const store=tx.objectStore('pending');
          let changed=false;
          const check=store.get(key);
          check.onsuccess=()=>{
            const old=check.result;
            if (op==='create' && !sameLegacyStart(row,legacyShadow.get(key))) return;
            if (old && !sameLegacyStart(row,old)) return;
            if (op==='remove') { if(old) store.delete(key); changed=true; }
            else if (old || op==='create') { store.put(mergePending(row,old),key); changed=true; }
          };
          tx.oncomplete=()=>resolve(changed);
          tx.onabort=tx.onerror=()=>resolve(false);
        } catch { resolve(false); }
      });
    }).catch(()=>false);
    legacyWrites.set(key,pending);
    void pending.then(ok=>{
      if(legacyWrites.get(key)===pending) legacyWrites.delete(key);
      if(ok) {
        if(op==='remove') backupOnDisk.delete(key);
        else backupOnDisk.add(key);
        localRecovery.delete(key);
      }
      if(!ok && op==='create' && legacyShadow.get(key)?.id===row.id) {
        window.dispatchEvent(new Event('medjedstartstorageblocked'));
      }
    });
    return pending;
  }

  async function readLegacyBackups() {
    await Promise.all(legacyWrites.values());
    if (!legacyCache && !legacyShadow.size && Date.now()<nextBackupProbeAt) return;
    const db=await openLegacyBackup(false);
    if(!db) { nextBackupProbeAt=Date.now()+60_000; return; }
    return new Promise(resolve=>{
      try {
        const tx=db.transaction('pending','readonly');
        const q=tx.objectStore('pending').getAll();
        tx.oncomplete=()=>{
          const persisted=new Set();
          for (const row of q.result) {
            if (row?.batch || !uuidPattern.test(row?.id) || !uuidPattern.test(row?.playerId) ||
                !validName(row.name) || !Number.isSafeInteger(row.createdAt)) continue;
            const key=pendingKey(row);
            persisted.add(key);
            const live=legacyShadow.get(key);
            if(!live || sameLegacyStart(row,live)) legacyShadow.set(key,mergePending(row,live));
          }
          for(const key of backupOnDisk) if(!persisted.has(key)&&!legacyWrites.has(key)) {
            backupOnDisk.delete(key); legacyShadow.delete(key);
          }
          for(const key of persisted) backupOnDisk.add(key);
          resolve();
        };
        tx.onabort=tx.onerror=()=>resolve();
      } catch { resolve(); }
    });
  }

  async function forgetPending(run,key) {
    localRecovery.delete(key);
    try { localStorage.removeItem(key); } catch {}
    const saved=legacyShadow.get(key);
    if (saved && sameLegacyStart(run,saved)) {
      legacyShadow.delete(key);
      await queueLegacyBackup(run,key,'remove');
    }
  }

  function validName(name) {
    return typeof name === 'string' && [...name].length <= 20 && !forbiddenNameCharacters.test(name);
  }

  let playerId = get(playerKey);
  function start(name) {
    if (!uuidPattern.test(playerId || '')) {
      const existing = get(playerKey);
      playerId = uuidPattern.test(existing || '') ? existing : crypto.randomUUID();
      set(playerKey, playerId);
    }
    set(nameKey, name);
    const run = {
      id: crypto.randomUUID(), playerId, name, clientVersion, createdAt: Date.now(), started: false,
      batch: batchEnabled,
    };
    storePending(run,true);
    if (run.batch) void enqueueBatch(run).catch(() => {});
    return run;
  }

  function finish(run, score, wave, cleared) {
    run.result = { score, wave, cleared };
    storePending(run);
  }

  function pendingKey(run) {return (run.batch ? batchPrefix : pendingPrefix) + run.id;}
  // Protect fresh starts while there is still a live tab. Do not migrate
  // old journal rows or recreate a primary receipt another tab consumed.
  function recoverLegacyPrimary() {
    for (const [key, written] of localRecovery) {
      const run = legacyShadow.get(key);
      if (!run || backupOnDisk.has(key)) { localRecovery.delete(key); continue; }
      try {
        const raw = localStorage.getItem(key);
        if (written && raw === null) {
          localRecovery.delete(key);
          legacyShadow.delete(key);
          continue;
        }
        const prior = raw === null ? null : JSON.parse(raw);
        if (raw !== null && !sameLegacyStart(run,prior)) continue;
        if (set(key,JSON.stringify(mergePending(run,prior)))) localRecovery.set(key,true);
      } catch { /* a read or write can still be refused */ }
    }
  }
  function storePending(run, fresh = false) {
    const key = pendingKey(run);
    const prior = readPending(key);
    // Another tab may have stored an accepted receipt or a recorded finish.
    const record=mergePending(run,prior);
    const shadow=legacyShadow.get(key);
    const stored=!shadow && set(key,JSON.stringify(record));
    // Writes may be refused after an initial LocalStorage save. Promote only
    // the same still-pending receipt, not a row already consumed by another tab.
    const needsBackup = !stored && !shadow && (fresh || sameLegacyStart(run,prior));
    if (!run.batch && (needsBackup || sameLegacyStart(run,shadow))) {
      legacyShadow.set(key,record);
      if (fresh && needsBackup && !prior) localRecovery.set(key,false);
      void queueLegacyBackup(record,key,needsBackup?'create':'update');
    }
  }

  // Receipt-preserving sender for Medjed; keeps the canonical player/UUID/name receipt.
  const uuidV4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
  const max = 2147483647;
  const minute = 60_000;
  const request = q => new Promise((yes,no)=>{q.onsuccess=()=>yes(q.result);q.onerror=()=>no(q.error);});
  function playDayJst(t) {
    if (!Number.isFinite(t) || t<0 || t>253402214399999) throw new TypeError('Invalid start timestamp');
    return new Date(t + 9*60*minute).toISOString().slice(0,10);
  }
  function createReceiptOutbox({indexedDB, keyRange, uuid, dbName=receiptDb, diagnosticsEnabled=batchDiagnosticsEnabled}) {
    let opening;
    const open = async () => {
      if (!opening) {
        opening = (async () => {
          // With diagnostics disabled, read the existing schema rather than downgrading it.
          const q = diagnosticsEnabled ? indexedDB.open(dbName,2) : indexedDB.open(dbName);
          q.onupgradeneeded=event=>{
            const db=q.result;
            if (event.oldVersion === 1) {
              const meta=q.transaction.objectStore('meta');
              const current=meta.get('s');
              current.onsuccess=()=>{
                const state=current.result;
                if (state?.terminal !== 'receipt_conflict_or_day_before_rollout') return;
                delete state.terminal;
                state.failures=Math.max(state.failures,1);
                meta.put(state,'s');
              };
              return;
            }
            db.createObjectStore('meta');
            db.createObjectStore('entries',{keyPath:'seq'}).createIndex('id','id',{unique:true});
          };
          const db=await request(q);
          db.onversionchange=()=>{db.close();opening=undefined;};
          return db;
        })();
      }
      try { return await opening; } catch (e) { opening=undefined; throw e; }
    };
    async function tx(work) {
      const transaction=(await open()).transaction(['meta','entries'],'readwrite');
      const done=new Promise((yes,no)=>{
        transaction.oncomplete=yes;
        transaction.onabort=()=>no(transaction.error??new Error('Start transaction aborted'));
      });
      const action=work(transaction.objectStore('meta'),transaction.objectStore('entries'))
        .catch(e=>{try {transaction.abort();} catch {} throw e;});
      return (await Promise.all([action,done]))[0];
    }
    return {
      claimLegacy(now) {
        return tx(async m => {
          const state=await request(m.get('legacy-replay'));
          if((state?.due??0)>now) return false;
          await request(m.put({due:now+minute,failures:state?.failures??0},'legacy-replay'));
          return true;
        });
      },
      settleLegacy(now, failed) {
        return tx(async m => {
          const state=await request(m.get('legacy-replay'));
          if(!state) return;
          const failures=failed ? Math.min(5,state.failures+1) : 0;
          await request(m.put({due:now+Math.min(15*minute,minute*2**failures),failures},'legacy-replay'));
        });
      },
      append(run) {
        const id=run.id, startedAt=run.createdAt;
        if (typeof id!=='string' || !uuidV4.test(id)) throw new TypeError('Invalid receipt UUID');
        const day=playDayJst(startedAt);
        return tx(async(m,e)=>{
          const old=await request(e.index('id').get(id)); if(old){
            if(old.playerId!==run.playerId || old.name!==run.name ||
               old.version!==run.clientVersion || old.day!==day) throw new Error('Receipt identity conflict');
            return old;
          }
          const meta=await request(m.get('s'))??{producer:uuid(),last:0,ack:0,due:0,failures:0};
          if(!uuidV4.test(meta.producer)||meta.last>=max) throw new Error('Invalid or exhausted receipt stream');
          if(meta.last===meta.ack) {
          // A late journal entry keeps the receiver's wait after a retained receipt.
          meta.due=meta.failures>0?Math.max(meta.due,startedAt+minute):startedAt+minute;
        }
          const row={seq:++meta.last,id,day,playerId:run.playerId,name:run.name,version:run.clientVersion};
          await request(e.add(row));await request(m.put(meta,'s'));return row;
        });
      },
      getStatus(id) {
        return tx(async (m,e)=>{
          const row=await request(e.index('id').get(id)); if(!row) return {known:false,accepted:false};
          const meta=await request(m.get('s'));return {known:true,accepted:row.seq<=meta.ack && !row.held,held:row.held??null};
        });
      },
      claim(now,force,owner) {
        return tx(async(m,e)=>{
          const meta=await request(m.get('s'));
          if(!meta || meta.last<=meta.ack || meta.terminal || meta.leaseUntil>now ||
              (meta.due>now && (!force || meta.failures>0))) return null;
          // Closing/background sends keep the interval after an accepted batch.
          if(force!=='named-result' && Number.isSafeInteger(meta.lastAcceptedAt) && now<meta.lastAcceptedAt+minute) return null;
          const first=meta.ack+1;
          const range=meta.retryPrefixThrough===undefined ? keyRange.lowerBound(first) :
            keyRange.bound(first,meta.retryPrefixThrough);
          const rows=await request(e.getAll(range,30));
          if(rows.length===0 || rows[0].seq!==first ||
              rows.some((row,i)=>row.seq!==first+i)) throw new Error('Start journal has a sequence gap');
          meta.owner=owner;meta.leaseUntil=now+20_000;
          await request(m.put(meta,'s'));return {owner,producer:meta.producer,first,slotBase:meta.slotBase??0,rows};
        });
      },
      settle(sent, data, now, random) {
        return tx(async(m,e)=>{
          const s=await request(m.get('s'));if(!s||s.owner!==sent.owner||s.producer!==sent.producer) return false;
          s.owner=null;s.leaseUntil=0;
          const translated=value=>Number.isSafeInteger(value) && value>=0 ? value+(s.slotBase??0) : NaN;
          const ack=translated(data?.accepted_through);
          const rejected=translated(data?.rejected_slot);
          const dayRejected=diagnosticsEnabled && data?.status==='invalid' &&
            data.reason==='receipt_conflict_or_day_before_rollout' && data.rejection_kind==='day_before_rollout';
          if (dayRejected && ack===s.ack && rejected===s.ack+1 && sent.rows[0]?.seq===rejected) {
            // Keep the original receipt but do not classify it as accepted or unlock a result.
            await request(e.put({...sent.rows[0],held:'day_before_rollout'}));
            s.slotBase=rejected;
            s.ack=rejected;
            s.producer=uuid();
            delete s.retryPrefixThrough;
            s.failures=1;
            s.due=Math.max(now+minute,retryAt(now,1,data,random));
            await request(m.put(s,'s'));
            return false;
          }
          if (dayRejected && Number.isSafeInteger(rejected) && rejected>s.ack+1 &&
              rejected<=sent.rows.at(-1).seq && Number.isSafeInteger(ack) && ack>=s.ack && ack<rejected) {
            s.retryPrefixThrough=rejected-1;
            s.failures=1;
            s.due=Math.max(now+minute,retryAt(now,1,data,random));
            await request(m.put(s,'s'));
            return false;
          }
          if(data?.status==='accepted' && Number.isSafeInteger(ack) && ack>=s.ack && ack<=sent.rows.at(-1).seq) {
            const progressed=ack>s.ack; const complete=ack>=s.last;
            const partial=ack<sent.rows.at(-1).seq;
            if(progressed) s.lastAcceptedAt=now;
            s.ack=ack;
            if(s.retryPrefixThrough===ack) delete s.retryPrefixThrough;
            s.failures=partial?(progressed?1:s.failures+1):0;
            s.due=complete?0:partial?retryAt(now,s.failures,data,random):now+minute;
            await request(m.put(s,'s'));return progressed;
          }
          if(data?.status==='invalid'&&['invalid_input','slot_conflict','receipt_conflict',
            'receipt_conflict_or_day_before_rollout'].includes(data.reason)) {
            // Only the diagnosed, immediately rejected entry may be held.
            // Rotate the sequence, not the individual IDs, dates, or identities.
            if (diagnosticsEnabled && data.reason==='receipt_conflict' &&
                data.rejection_kind==='receipt_conflict' && Number.isSafeInteger(ack) &&
                ack>=s.ack && rejected===ack+1 && sent.rows[0]?.seq===s.ack+1 &&
                sent.rows.some(row=>row.seq===rejected)) {
              const blocked=sent.rows.find(row=>row.seq===rejected);
              await request(e.put({...blocked,held:'receipt_conflict'}));
              if (ack>s.ack) s.lastAcceptedAt=now;
              s.slotBase=rejected;
              s.ack=rejected;
              s.producer=uuid();
              delete s.retryPrefixThrough;
              s.failures=1;
              s.due=Math.max(now+minute,retryAt(now,1,data,random));
              await request(m.put(s,'s'));
              return false;
            }
            s.terminal=data.reason;await request(m.put(s,'s'));return false;
          }
          s.failures++;s.due=retryAt(now,s.failures,data,random);
          await request(m.put(s,'s'));return false;
        });
      },
    };
  }
  function retryAt(now, attempt, data, random) {
    const jitter=0.75+Math.max(0,Math.min(1,random()))*0.5;
    const given=Number(data?.retry_after_seconds);
    return now+Math.max(jitter*Math.min(15*minute,15_000*2**Math.min(6,attempt)),
      Number.isFinite(given)?Math.min(3600,Math.max(0,given))*1000:0,
      data?.status==='disabled'?5*minute:0);
  }
  function createReceiptBatchClient({outbox,transport,uuid,now=Date.now,online=()=>true,random=Math.random,onError=()=>{}}) {
    let active;
    async function flush(force=false) {
      if(active||!online()) return active;
      active=(async()=>{
        const sent=await outbox.claim(now(),force,uuid()); if(!sent) return false;
        let reply;
        try {
          reply=await transport({
            p_producer_id:sent.producer,p_from:sent.first-sent.slotBase,
            p_runs:sent.rows.map(x=>({run_id:x.id,player_id:x.playerId,
              display_name:x.name||null,client_version:x.version,play_day:x.day}))
          });
        } catch { reply={status:'retry'}; }
        return outbox.settle(sent,reply,now(),random);
      })().catch(error=>{onError(error);return false;}).finally(()=>{active=undefined;});
      return active;
    }
    return {
      append:outbox.append,getStatus:outbox.getStatus,flush,
      claimLegacy:outbox.claimLegacy,settleLegacy:outbox.settleLegacy,
      async ensureReceipt(id) {
        for(let i=0;i<2;i++){
          const status=await outbox.getStatus(id);
          if(status.accepted || !status.known || status.held) return status.accepted;
          if(!await flush('named-result')) break;
        }
        return (await outbox.getStatus(id)).accepted;
      }
    };
  }

  function getBatch() {
    if (!batchPromise) batchPromise = Promise.resolve().then(() => {
      const uuid = () => crypto.randomUUID();
      return createReceiptBatchClient({
        outbox:createReceiptOutbox({indexedDB, keyRange:IDBKeyRange, uuid}),
        transport: payload => rpc('medjed_start_batch_v1',payload,true),
        uuid, online: () => navigator.onLine !== false,
      });
    }).catch(error => {batchPromise = undefined; throw error;});
    return batchPromise;
  }
  async function enqueueBatch(run) {
    const batch = await getBatch();
    await batch.append(run);
    return batch;
  }

  function readPending(key) {
    try {
      const local=JSON.parse(get(key));
      const backup=legacyShadow.get(key);
      if(local && backup) return sameLegacyStart(local,backup)?mergePending(local,backup):local;
      return local??backup??null;
    } catch { return null; }
  }

  // Missing is different from an unreadable or conflicting journal. A late
  // HTTP response must not recreate a receipt another tab already consumed.
  function legacyJournal(run, key) {
    try {
      const raw = localStorage.getItem(key);
      if (raw === null) {
        const backup=legacyShadow.get(key);
        return backup?(sameLegacyStart(run,backup)?backup:null):false;
      }
      const row = JSON.parse(raw);
      const backup=legacyShadow.get(key);
      return sameLegacyStart(run,row) ? (sameLegacyStart(row,backup)?mergePending(row,backup):row) : null;
    } catch {
      const backup=legacyShadow.get(key);
      return sameLegacyStart(run,backup)?backup:null;
    }
  }

  function retryAfterSeconds(raw) {
    const value = raw?.trim();
    if (!value) return;
    const date = /^(?:[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT|[A-Za-z]+, \d{2}-[A-Za-z]{3}-\d{2} \d{2}:\d{2}:\d{2} GMT|[A-Za-z]{3} [A-Za-z]{3} {1,2}\d{1,2} \d{2}:\d{2}:\d{2} \d{4})$/;
    const delay = /^\d+$/.test(value) ? Number(value) :
      date.test(value) ? Math.ceil((Date.parse(value.endsWith(' GMT') ? value : value + ' GMT') - Date.now())/1000) : NaN;
    if(Number.isFinite(delay))return Math.min(3600,Math.max(0,delay));
  }

  async function rpc(route, data = {}, keepalive = false) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(endpoint + route, {
        method: 'POST',
        headers: { apikey: apiKey, 'Content-Type': 'application/json' },
        credentials: 'omit',
        redirect: 'error',
        signal: controller.signal,
        keepalive,
        body: JSON.stringify(data),
      });
      if ((route === 'medjed_start_batch_v1' || route === 'medjed_start_v1') && (response.status === 429 || response.status === 503)) {
        const delay = retryAfterSeconds(response.headers.get('Retry-After'));
        if(delay !== undefined) {
          // An admission delay without a cursor proves no receipt was accepted.
          void response.body?.cancel().catch(() => {});
          if (route === 'medjed_start_batch_v1') return {status:'retry',retry_after_seconds:delay};
          throw Object.assign(new Error('Start receipt temporarily deferred'), {
            retryable: true, retryNotBefore: Date.now()+delay*1000,
          });
        }
      }
      if (!response.ok) throw Object.assign(new Error('Ranking request failed'), {
        // Gateway/configuration responses do not prove that a saved play is invalid.
        retryable: true,
      });
      return await response.json();
    } catch (error) {
      if (typeof error.retryable !== 'boolean') error.retryable = true;
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  function once(inFlight, id, action) {
    if (!inFlight.has(id)) {
      inFlight.set(id, action().finally(() => inFlight.delete(id)));
    }
    return inFlight.get(id);
  }

  async function send(run, urgent = true) {
    const key = pendingKey(run);
    const before = run.batch ? null : legacyJournal(run, key);
    try {
      if (!run.batch) {
        const durable = before;
        if (durable?.started === true) run.started = true;
        const retryNotBefore = Math.max(run.retryNotBefore ?? 0, durable?.retryNotBefore ?? 0);
        if (!run.started && retryNotBefore > Date.now()) {
          throw Object.assign(new Error('Start receipt still deferred'), {retryable:true, retryNotBefore});
        }
      }
      if (!run.started) {
        await once(starting, run.id, async () => {
          if (run.batch) {
            const batch = await enqueueBatch(run);
            const status=await batch.getStatus(run.id);
            if (status.held) throw Object.assign(new Error('Start retained for review: '+status.held), {retryable:false});
            const accepted = status.accepted ||
              (urgent && !!run.result && !!run.name && await batch.ensureReceipt(run.id));
            if (!accepted) throw Object.assign(new Error('Start queued for batching'), {retryable:true});
          } else {
          const state = await rpc('medjed_start_v1', {
            p_run_id: run.id, p_player_id: run.playerId, p_display_name: run.name || null, p_client_version: run.clientVersion,
          });
          if (state !== 'accepted' && state !== 'duplicate') {
            throw Object.assign(new Error('Start was not accepted'), { retryable: state !== 'invalid' });
          }
          }
          window.dispatchEvent(new Event('medjedstartrecorded'));
        });
        run.started = true;
      }
      if (run.result && run.name) {
        storePending(run);
        const { score, wave, cleared } = run.result;
        const accepted = await once(finishing, run.id, () => rpc('medjed_finish_v1', {
          p_run_id: run.id, p_player_id: run.playerId, p_score: score, p_wave: wave, p_cleared: cleared,
        }));
        if (accepted !== true) throw Object.assign(new Error('Result was not accepted'), { retryable: false });
        await forgetPending(run,key);
      } else if (!run.name || !readPending(key)?.result) {
        await forgetPending(run,key);
      }
    } catch (error) {
      if (error.retryable === false) storePending({...run, terminal: true});
      else if (!run.batch && Number.isSafeInteger(error.retryNotBefore)) {
        run.retryNotBefore = Math.max(run.retryNotBefore ?? 0, error.retryNotBefore);
        const active = legacyJournal(run, key);
        if (active && !active.started && !active.terminal) {
          storePending({...active, retryNotBefore:run.retryNotBefore});
        } else if (before === false && active === false) {
          // The original write may have failed; keep the live unpublished run.
          storePending(run);
        }
      }
      throw error;
    }
  }

  function pendingEntries(prefix) {
    let keys;
    try { keys = Object.keys(localStorage).filter(key => key.startsWith(prefix)); } catch { keys=[]; }
    if(prefix===pendingPrefix) keys=[...new Set([...keys,...legacyShadow.keys()])];
    return keys.flatMap(key => {
      const run = readPending(key);
      if (!run || run.terminal === true || key !== pendingKey(run) || !uuidPattern.test(run.id) ||
          !uuidPattern.test(run.playerId) || !validName(run.name) ||
          !Number.isFinite(run.createdAt) || (run.retryNotBefore ?? 0) > Date.now()) return [];
      return [run];
    });
  }
  function hasStoredBatchStarts() {
    return new Promise(resolve => {
      let opening;
      try { opening = indexedDB.open(receiptDb); } catch { resolve(false); return; }
      // Do not create the journal in browsers that never enrolled a start.
      opening.onupgradeneeded = () => opening.transaction.abort();
      opening.onerror = opening.onblocked = () => resolve(false);
      opening.onsuccess = () => {
        const db = opening.result;
        if (!db.objectStoreNames.contains('meta')) { db.close(); resolve(false); return; }
        const tx = db.transaction('meta', 'readonly');
        const query = tx.objectStore('meta').get('s');
        tx.onabort = tx.onerror = () => { db.close(); resolve(false); };
        tx.oncomplete = () => {
          const row = query.result;
          db.close();
          resolve(Number.isSafeInteger(row?.last) && Number.isSafeInteger(row?.ack) && row.last > row.ack && !row.terminal);
        };
      };
    });
  }
  async function flushBatch(closing = false) {
    if (background) return background;
    const pending = pendingEntries(batchPrefix);
    if (!batchPromise && !pending.length && Date.now() < nextOutboxProbeAt) return;
    background = (async () => {
      if (!batchPromise && !pending.length) {
        nextOutboxProbeAt = Date.now() + 60_000;
        if (!await hasStoredBatchStarts()) return;
      }
      const batch = await getBatch();
      for (const run of pending) if (!run.started) {
        try {await batch.append(run);} catch { /* leave the initial journal intact */ }
      }
      await batch.flush(closing);
      if (!closing) for (const run of pending) {
        try {await send(run, false);} catch { /* retained for next confirmation */ }
      }
    })().catch(() => {}).finally(() => {background = undefined;});
    return background;
  }
  const legacyReplayGate = 'medjed:legacy-replay:v1';
  function readLegacyReplayGate() {
    try {
      const raw=localStorage.getItem(legacyReplayGate);
      const row=raw===null?{due:0,failures:0}:JSON.parse(raw);
      if(Number.isSafeInteger(row?.due)&&row.due>=0&&
         Number.isInteger(row?.failures)&&row.failures>=0&&row.failures<=5)return row;
    } catch {}
    return null;
  }
  function setLegacyReplayGate(due,failures) {
    try {
      const value=JSON.stringify({due,failures});
      localStorage.setItem(legacyReplayGate,value);
      return localStorage.getItem(legacyReplayGate)===value;
    } catch {return false;}
  }
  async function replayLegacyWithGate(next,locked) {
    const key=pendingKey(next);
    let active=readPending(key);
    const now=Date.now();
    if(!sameLegacyStart(next,active)||active.terminal||(active.retryNotBefore??0)>now)return;
    const localGate=locked?readLegacyReplayGate():null;
    if((localGate?.due??0)>now)return;
    let outbox;
    try {
      const batch=await getBatch();
      // Refusal is authoritative; only an unavailable IndexedDB is eligible
      // for the fallback while we exclusively hold the cross-tab Web Lock.
      if(!await batch.claimLegacy(now))return;
      outbox=batch;
    } catch {
      if(!localGate)return;
    }
    const reserved=localGate&&setLegacyReplayGate(now+minute,localGate.failures);
    if(!outbox&&!reserved)return;
    let failed=false;
    try {
      active=readPending(key);
      if(sameLegacyStart(next,active)&&!active.terminal&&(active.retryNotBefore??0)<=Date.now())await send(active,false);
    } catch (error) {
      failed=error.retryable!==false;
      if(failed){
        active=readPending(key);
        if(sameLegacyStart(next,active)&&!active.terminal)storePending({
          ...active,retryNotBefore:Math.max(active.retryNotBefore??0,Date.now()+2*minute),
        });
      }
    } finally {
      const finished=Date.now();
      if(reserved){
        const failures=failed?Math.min(5,localGate.failures+1):0;
        setLegacyReplayGate(finished+Math.min(15*minute,minute*2**failures),failures);
      }
      if(outbox)await outbox.settleLegacy(finished,failed);
    }
  }
  async function replayOld() {
    if (replayingOld || navigator.onLine === false) return replayingOld;
    replayingOld = (async () => {
      await readLegacyBackups();
      const [next] = pendingEntries(pendingPrefix).filter(run => run.createdAt <= Date.now()-minute).sort((a,b) => a.createdAt-b.createdAt);
      if (!next) return;
      const locks=navigator.locks;
      if(locks?.request) {
        return locks.request(legacyReplayGate,{ifAvailable:true},lock=>lock&&replayLegacyWithGate(next,true));
      }
      return replayLegacyWithGate(next,false);
    })().catch(() => {}).finally(() => { replayingOld = undefined; });
    return replayingOld;
  }
  async function flush() {
    recoverLegacyPrimary();
    await Promise.all([flushBatch(), replayOld()]);
  }
  window.addEventListener('pagehide', () => { recoverLegacyPrimary(); void flushBatch(true); });
  document.addEventListener('visibilitychange', () => {
    recoverLegacyPrimary();
    void flushBatch(document.visibilityState === 'hidden');
  });
  setInterval(() => void flush(), 5000);

  async function playCount() {
    const [stats] = await rpc('medjed_stats_v1');
    const count = stats?.total_play_count;
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid play count');
    return count;
  }

  async function boardTop30() {
    return rpc('medjed_board_v1', { p_offset: 0, p_limit: 30 });
  }

  window.MedjedRanking = {
    start, finish, send, flush, playCount, boardTop30, validName,
    hasPlayed() { return uuidPattern.test(get(playerKey) || ''); },
    savedName() { const name = get(nameKey) || ''; return validName(name) ? name : ''; },
  };
})();

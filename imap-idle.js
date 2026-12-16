"use strict";
const {createHash}=require("node:crypto");
const {ImapFlow}=require("imapflow");
const {endpoint}=require("./imap");
const {jitterSeconds}=require("./rate-limit");

// An IDLE socket only signals work. The regular scheduler remains the sole
// background reader and owns the UID cursor, rate limits and notifications.
function createIdle({validate,current,resolve=endpoint,Client=ImapFlow,now=Date.now}){
  const slots=new Map(),retry=new Map(),pending=new Set();
  let offset=0,rotateAt=0;
  const stats={connected:0,waiting:0,fallback:0};
  // Item 14: a couple of sync failures no longer evict the account from
  // the IDLE pool; only a persistently failing account falls back to
  // polling until it recovers.
  function eligible(a){
    return a.provider==="imap"&&!a.needsSetup&&a.readEnabled!==false&&a.syncEnabled!==false&&
      ["idle","failed"].includes(a.syncStatus)&&(a.syncFailures||0)<=2&&!!a.lastSyncAt;
  }
  // Folders watched per account. "JUNK" is a sentinel resolved through the
  // server's special-use flags, since the real junk folder name varies.
  function foldersOf(a){
    const raw=Array.isArray(a.idleFolders)&&a.idleFolders.length?a.idleFolders:["INBOX","JUNK"];
    return [...new Set(raw.filter(f=>typeof f==="string"&&f.length<=200&&!/[\r\n\0]/.test(f)))].slice(0,3);
  }
  function drop(id){
    const slot=slots.get(id);
    slots.delete(id);
    try{slot?.client?.close();}catch{}
  }
  function stop(){
    for(const id of slots.keys())drop(id);
    retry.clear();pending.clear();
    stats.connected=stats.waiting=stats.fallback=0;
  }
  function start(a,key,userId,folder="INBOX"){
    const id=a.id+"|"+folder,slot={key,since:now(),accountId:a.id,folder};
    slots.set(id,slot);
    const live=()=>slots.get(id)===slot;
    function fail(){
      if(!live())return;
      const count=slot.ready&&now()-slot.since>60000?1:Math.min(7,(retry.get(id)?.count||0)+1);
      retry.set(id,{count,after:now()+1000*jitterSeconds(Math.min(1800,30*2**(count-1)))});
      drop(id);
    }
    function authorized(){
      if(!live())return false;
      const fresh=current(userId,a);
      if(!fresh||!eligible(fresh)||fresh.username!==a.username||fresh.password!==a.password||fresh.imapHost!==a.imapHost||fresh.imapPort!==a.imapPort||fresh.imapSecurity!==a.imapSecurity||fresh.imapFamily!==a.imapFamily){
        drop(id);pending.delete(a.id);return false;
      }
      validate(fresh);
      return true;
    }
    async function listen(){
      const target=await resolve(a.imapHost,{port:a.imapPort||993,security:a.imapSecurity||"tls",family:a.imapFamily||4});
      if(!authorized())return;
      const client=slot.client=new Client({...target,port:target.port||a.imapPort||993,auth:{user:a.username,pass:a.password},
        disableCompression:true,disableAutoIdle:true,logger:false,connectionTimeout:10000,
        greetingTimeout:10000,socketTimeout:1500000,maxLiteralSize:65536});
      client.on("error",fail);client.on("close",fail);
      await client.connect();
      if(!authorized()){client.close();return;}
      if(!client.capabilities.has("IDLE"))return fail();
      let mailbox=folder;
      if(folder==="JUNK"){
        const boxes=typeof client.list==="function"?await client.list().catch(()=>[]):[];
        mailbox=boxes.find(box=>box.specialUse==="\\Junk")?.path;
        if(!mailbox){ // No junk folder on this server: park this slot quietly.
          retry.set(id,{count:7,after:now()+21600000});drop(id);return;
        }
      }
      await client.mailboxOpen(mailbox,{readOnly:true});
      if(!authorized()){client.close();return;}
      client.on("exists",event=>{
        if(live()&&event.count>event.prevCount)pending.add(a.id);
      });
      slot.ready=true;
      // A normally-ended IDLE (server timeout / DONE) re-enters IDLE on the
      // same connection instead of counting as a failure with backoff.
      while(live()&&authorized()){
        await client.idle();
        if(!live())return;
        slot.since=now();
      }
      fail();
    }
    listen().catch(fail);
  }
  function reconcile(entries,limit){
    if(!limit)return stop();
    const pool=new Map();
    // Extra folders only watch when connection capacity remains after
    // every eligible account's INBOX; otherwise INBOX rotation wins.
    const eligibleCount=entries.filter(({account:a})=>eligible(a)).length;
    for(const {account:a,userId} of entries){
      if(!eligible(a))continue;
      try{validate(a);}catch{continue;}
      const key=createHash("sha256").update(JSON.stringify([userId,a.username,a.imapHost,a.imapPort,a.imapSecurity,a.imapFamily,a.password])).digest("hex");
      for(const folder of foldersOf(a))if(folder==="INBOX"||eligibleCount<limit)pool.set(a.id+"|"+folder,{a,key,userId,folder});
    }
    for(const id of retry.keys())if(!pool.has(id))retry.delete(id);
    for(const id of pending)if(![...pool.values()].some(entry=>entry.a.id===id))pending.delete(id);
    const candidates=[...pool.keys()].sort((x,y)=>
      (pool.get(x).folder==="INBOX"?0:1)-(pool.get(y).folder==="INBOX"?0:1)||x.localeCompare(y));
    if(now()>=rotateAt){
      if(rotateAt&&candidates.length>limit)offset+=limit;
      rotateAt=now()+1200000;
    }
    const pos=offset%(candidates.length||1);
    const chosen=candidates.slice(pos).concat(candidates.slice(0,pos))
      .filter(id=>!(retry.get(id)?.after>now())).slice(0,limit);
    for(const [id,slot] of slots){
      if(!chosen.includes(id)||slot.key!==pool.get(id).key||now()-slot.since>=(slot.ready?1200000:45000))drop(id);
    }
    for(const id of chosen)if(!slots.has(id)){
      const {a,key,userId,folder}=pool.get(id);
      start(a,key,userId,folder);
    }
    stats.connected=[...slots.values()].filter(s=>s.ready).length;
    stats.waiting=slots.size-stats.connected;
    const slotted=new Set([...slots.values()].map(slot=>slot.accountId));
    stats.fallback=[...new Set([...pool.values()].map(entry=>entry.a.id))].filter(id=>!slotted.has(id)).length;
  }
  function due(a){
    return pending.has(a.id)&&eligible(a)&&now()-Date.parse(a.lastSyncAt)>=5000;
  }
  return {stop,reconcile,stats,due,consume:id=>pending.delete(id),foldersOf};
}
module.exports={createIdle};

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
  function eligible(a){
    return a.provider==="imap"&&!a.needsSetup&&a.readEnabled!==false&&a.syncEnabled!==false&&
      a.syncStatus==="idle"&&!a.syncFailures&&!!a.lastSyncAt;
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
  function start(a,key,userId){
    const id=a.id,slot={key,since:now()};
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
        drop(id);pending.delete(id);return false;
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
      await client.mailboxOpen("INBOX",{readOnly:true});
      if(!authorized()){client.close();return;}
      client.on("exists",event=>{
        if(live()&&event.count>event.prevCount)pending.add(id);
      });
      slot.ready=true;
      await client.idle();
      fail();
    }
    listen().catch(fail);
  }
  function reconcile(entries,limit){
    if(!limit)return stop();
    const pool=new Map();
    for(const {account:a,userId} of entries){
      if(!eligible(a))continue;
      try{validate(a);}catch{continue;}
      const key=createHash("sha256").update(JSON.stringify([userId,a.username,a.imapHost,a.imapPort,a.imapSecurity,a.imapFamily,a.password])).digest("hex");
      pool.set(a.id,{a,key,userId});
    }
    for(const id of retry.keys())if(!pool.has(id))retry.delete(id);
    for(const id of pending)if(!pool.has(id))pending.delete(id);
    const candidates=[...pool.keys()].sort();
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
      const {a,key,userId}=pool.get(id);
      start(a,key,userId);
    }
    stats.connected=[...slots.values()].filter(s=>s.ready).length;
    stats.waiting=slots.size-stats.connected;
    stats.fallback=pool.size-slots.size;
  }
  function due(a){
    return pending.has(a.id)&&eligible(a)&&now()-Date.parse(a.lastSyncAt)>=5000;
  }
  return {stop,reconcile,stats,due,consume:id=>pending.delete(id)};
}
module.exports={createIdle};

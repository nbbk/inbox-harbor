const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {defaults,poll,delaySeconds}=require('../system-sync');
test('Owner sync settings enforce access, optimistic revision, reset and undo',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ih-system-sync-'));
  process.env.DATA_DIR=dir;
  process.env.INBOXHARBOR_ADMIN_TOKEN='sync-test-token';
  const {app,__auth,closeStorage}=require('../server');
  const server=app.listen(0,'127.0.0.1');
  await new Promise(r=>server.once('listening',r));
  t.after(async()=>{await new Promise(r=>server.close(r));closeStorage();fs.rmSync(dir,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+server.address().port;
  const owner=await __auth.bootstrapOwner('owner@example.com','strong test password');
  const session=u=>'inboxharbor_session='+__auth.createSession(u);
  const mine=session(owner);
  async function call(cookie,data,status=200){
    const res=await fetch(base+'/api/v1/system/sync',{method:data?'PUT':'GET',headers:{cookie,origin:base,'content-type':'application/json',connection:'close'},body:JSON.stringify(data)});
    const json=await res.json();
    assert.equal(res.status,status,JSON.stringify(json));
    const {values,revision,canUndo}=json;
    return {values,revision,canUndo};
  }
  const values={enabled:false,concurrency:2,minSeconds:60,maxRetrySeconds:1800};
  const save={action:'save',revision:0,values};
  for(const role of ['admin','user']){
    const email=role+'@example.com';
    await __auth.acceptInvitation(__auth.createInvitation(owner,email,role),email,'strong test password');
    const cookie=session(__auth.db.prepare('SELECT * FROM users WHERE email=?').get(email));
    await call(cookie,undefined,403);
    await call(cookie,save,403);
  }
  for(const invalid of [{enabled:"false"},{concurrency:16},{minSeconds:5},{maxRetrySeconds:40},{extra:1}]){
    await call(mine,{...save,values:{...values,...invalid}},400);
  }
  assert.deepEqual(await call(mine),{values:defaults,revision:0,canUndo:false});
  for(const idleMaxSeconds of [-1,59,3601,"120",true])await call(mine,{...save,idleMaxSeconds},400);
  const readWatch=async()=> (await (await fetch(base+'/api/v1/system/sync',{headers:{cookie:mine}})).json()).imapIdleEnabled;
  assert.equal(await readWatch(),true); // IDLE defaults on (item 14)
  await call(mine,{...save,imapIdleEnabled:'yes'},400);
  const saved=await call(mine,{...save,idleMaxSeconds:300,imapIdleEnabled:true});
  assert.equal(await readWatch(),true);
  const idle=async()=> (await (await fetch(base+'/api/v1/system/sync',{headers:{cookie:mine}})).json()).idleMaxSeconds;
  assert.equal(await idle(),300);
  assert.deepEqual(saved,{values,revision:1,canUndo:true});
  await call(mine,{...save,values:defaults},409);
  await call(mine,{action:'undo',revision:0},409);
  assert.deepEqual(await call(mine),saved);
  const reset=await call(mine,{action:'reset',revision:saved.revision});
  assert.equal(await idle(),0);assert.equal(await readWatch(),true); // reset returns to default-on
  assert.deepEqual(reset,{values:defaults,revision:2,canUndo:true});
  const restored=await call(mine,{action:'undo',revision:reset.revision});
  assert.equal(await idle(),300);
  assert.equal(await readWatch(),true);
  assert.deepEqual(restored,{values,revision:3,canUndo:false});
  await call(mine,{action:'undo',revision:3},409);
  assert.deepEqual(await call(mine),restored);
  const {runBackgroundPoll,setSyncCoreForTest,__storage}=require("../server");
  const {UserRepository,listAllAccountsWithUser}=require("../repository");
  const users=__storage.db.prepare("SELECT id FROM users").all();
  for(const user of users){
    const address=user.id+"@example.org";
    new UserRepository(__storage,user.id).insert("accounts",{username:address,provider:"google",syncEnabled:true},{address,provider:"google"});
  }
  const queue=listAllAccountsWithUser(__storage);
  const calls=[];
  setSyncCoreForTest(async account=>{
    calls.push(account.id);
    const later=queue[1];
    __storage.db.prepare("UPDATE users SET enabled=0 WHERE id=?").run(later.userId);
    const last=queue[2];
    new UserRepository(__storage,last.userId).update("accounts",last.account.id,{...last.account,nextSyncAt:new Date(Date.now()+60000).toISOString()});
    return [];
  });
  await call(mine,{action:"save",revision:3,values:{...defaults,concurrency:1}});
  await runBackgroundPoll();
  assert.deepEqual(calls,[queue[0].account.id]);
  setSyncCoreForTest(null);
});
test("bounded workers preserve successful events and isolate retry errors",async()=>{
  const values={...defaults,concurrency:2,minSeconds:120,maxRetrySeconds:300};
  assert.equal(delaySeconds({pollIntervalSeconds:60},values),120);
  assert.equal(delaySeconds({syncFailures:3},values),300);
  assert.equal(delaySeconds({pollIntervalSeconds:900,syncFailures:2},values),900);
  const control={settings:()=>values,metrics:{active:0}};
  let peak=0,retries=0,scans=0;
  const events=[];
  const deps={
    list:()=>{scans++;return Array.from({length:8},(_,id)=>({userId:"member",account:{id,syncEnabled:id!==7,needsSetup:id===6}}));},
    sync:async(_,id)=>{
      peak=Math.max(peak,control.metrics.active);
      await new Promise(r=>setImmediate(r));
      if(id===2)throw Error("sensitive");
      return {notifiableMails:[{id}]};
    },
    notify:async rows=>events.push(...rows),
    retry:async()=>{retries++;throw Error("sensitive");}
  };
  await Promise.all([poll(control,deps),poll(control,deps)]);
  assert.equal(peak,2);
  assert.equal(events.length,5);
  assert.equal(control.metrics.last.failed,1);
  assert.equal(control.metrics.last.finished,5);
  assert.equal(control.metrics.active,0);
  assert.equal(control.metrics.running,false);
  assert.deepEqual(control.metrics.last.issues,["retry"]);
  assert.ok(!JSON.stringify(control.metrics).includes("sensitive"));
  values.enabled=false;
  await poll(control,deps);
  assert.equal(scans,1);
  assert.equal(retries,2);
});

test('adaptive schedule uses only complete empty fetches and preserves retry and polling floors',t=>{
  const {schedule}=require('../system-sync');
  const now=1700000000000;
  t.mock.method(Date,'now',()=>now);
  const a={syncStatus:'idle',pollIntervalSeconds:60,syncFailures:0};
  const tick=(result={mails:[]},limit=200)=>{
    schedule(a,defaults,limit,result);
    return (Date.parse(a.nextSyncAt)-now)/1000;
  };
  assert.deepEqual(Array.from({length:7},()=>tick()),[60,60,120,120,120,200,200]);
  assert.equal(tick({mails:[{}]}),60);
  for(const result of [{bootstrap:true,mails:[]},{complete:false,mails:[]}]){
    a.emptyPolls=6;
    assert.equal(tick(result),60);
    assert.equal(a.emptyPolls,0);
  }
  a.emptyPolls=6;a.syncStatus='failed';a.syncFailures=3;
  const jittered=tick();assert.ok(jittered>=360&&jittered<=480,String(jittered));
  assert.equal(a.idleDelaySeconds,0);
  a.syncStatus='idle';a.syncFailures=0;a.emptyPolls=6;
  assert.equal(tick({mails:[]},0),60);
  a.pollIntervalSeconds=900;
  assert.equal(tick(),900);
});

test("IDLE is bounded, read-only, coalesced and falls back to polling",async()=>{
  const {EventEmitter}=require("node:events");
  const {createIdle}=require("../imap-idle");
  const clients=[];
  let now=Date.now(),supported=true;
  class Client extends EventEmitter{
    constructor(options){super();clients.push(this);this.options=options;this.capabilities=new Set(supported?["IDLE"]:[]);}
    async connect(){}
    async mailboxOpen(path,opts){this.opened={path,opts};}
    idle(){return new Promise(resolve=>this.finish=resolve);}
    close(){this.closed=true;this.finish?.();this.emit("close");}
  }
  const pool=createIdle({current:(_,a)=>a,validate:a=>{if(a.invalid)throw Error();},resolve:async()=>({secure:true}),Client,now:()=>now});
  const entries=["a","b","c"].map(id=>({userId:id,account:{id,username:id,password:"fixture",provider:"imap",syncStatus:"idle",lastSyncAt:new Date(now).toISOString(),nextSyncAt:new Date(now+3600000).toISOString()}}));
  const tick=async(rows=entries)=>{pool.reconcile(rows,1);await new Promise(r=>setImmediate(r));};
  await tick();await tick();
  assert.equal(clients.length,1);
  assert.deepEqual(clients[0].opened,{path:"INBOX",opts:{readOnly:true}});
  assert.deepEqual(pool.stats,{connected:1,waiting:0,fallback:2});
  const a=entries[0].account;
  const signal=()=>clients[0].emit("exists",{count:2,prevCount:1});
  signal();signal();assert.equal(pool.due(a),false);now+=5000;
  assert.equal(pool.due({...a,syncFailures:1}),true); // few failures stay in IDLE pool
  assert.equal(pool.due({...a,syncFailures:3}),false);
  assert.equal(pool.due({...a,syncEnabled:false}),false);
  const calls=[];
  const run=()=>poll({settings:()=>defaults,metrics:{active:0}},{
    list:()=>entries,wake:pool.due,sync:async(user,id)=>{calls.push(id);pool.consume(id);return {notifiableMails:[]};},retry:async()=>{}
  });
  await run();await run();assert.deepEqual(calls,["a"]);
  clients[0].emit("error",Error("offline"));signal();assert.equal(pool.due(a),false);
  await tick();assert.equal(clients[1].options.auth.user,"b");
  entries[1].account.syncEnabled=false;supported=false;
  await tick();assert.equal(clients[1].closed,true);assert.equal(clients[2].closed,true);
  await tick();assert.equal(clients.length,3);
  a.nextSyncAt=null;await run();assert.deepEqual(calls,["a","a"]);
  now+=31000;supported=true;await tick();assert.equal(clients.length,4);
  a.invalid=true;await tick();assert.equal(clients[3].closed,true);
  pool.stop();assert.ok(clients.every(c=>c.closed));
});

test("IDLE rechecks account consent after DNS even before the next scan",async()=>{
  let finish,allowed=true,opened=0;
  const account={id:"a",provider:"imap",username:"a@example.org",password:"fixture",syncStatus:"idle",lastSyncAt:new Date().toISOString()};
  const pool=require("../imap-idle").createIdle({
    validate(){},resolve:()=>new Promise(r=>finish=r),current:()=>allowed?account:null,
    Client:class{constructor(){opened++;}}
  });
  pool.reconcile([{userId:"member",account}],1);
  allowed=false;finish({});
  await new Promise(r=>setImmediate(r));
  assert.equal(opened,0);
  pool.stop();
});

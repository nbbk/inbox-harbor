'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {once}=require('node:events');
test('retention defaults off, checks consent and restores safely',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ih-retention-'));
  process.env.DATA_DIR=dir;
  process.env.INBOXHARBOR_ADMIN_TOKEN='retention-test';
  const {app,__auth:auth,__storage:storage,__retention:control,closeStorage}=require('../server');
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{await new Promise(r=>server.close(r));closeStorage();fs.rmSync(dir,{recursive:true,force:true});});
  const password='retention test password';
  const owner=await auth.bootstrapOwner('owner@example.test',password);
  const session=u=>'inboxharbor_session='+auth.createSession(u);
  const mine=session(owner),base='http://127.0.0.1:'+server.address().port;
  const url='/api/v1/system/retention',db=storage.db;
  const call=async(method='GET',body,status=200,cookie=mine,target=url)=>{
    const res=await fetch(base+target,{method,headers:{cookie,origin:base,'content-type':'application/json'},body:JSON.stringify(body)});
    const json=await res.json();
    assert.equal(res.status,status,JSON.stringify(json));return json;
  };
  const day=86400000;
  const put=db.prepare('INSERT INTO mail_trash VALUES(?,?,?,?)');
  for(let i=0;i<101;i++)put.run(owner.id,'old'+i,Date.now()-100*day,storage.encrypt({}));
  put.run(owner.id,'recent',Date.now(),storage.encrypt({}));
  const repo=new (require('../repository').UserRepository)(storage,owner.id);
  repo.insert('messages',{subject:'keep'});
  repo.insert('tombstones',{}, {mail_id:'marker'});
  assert.equal(control.tick(),0);
  const initial=await call();assert.equal(initial.enabled,false);
  const data={action:'save',enabled:true,days:90,revision:initial.revision};
  for(const role of ['admin','user']){
    const email=role+'@example.test';
    await auth.acceptInvitation(auth.createInvitation(owner,email,role),email,password);
    const cookie=session(db.prepare('SELECT * FROM users WHERE email=?').get(email));
    await call('GET',undefined,403,cookie);
    await call('PUT',data,403,cookie);
    await call('POST',data,403,cookie,url+'/preview');
  }
  await call('POST',{...data,days:29},400,mine,url+'/preview');
  const preview=()=>call('POST',data,200,mine,url+'/preview');
  const first=await preview();assert.equal(first.eligible,101);
  assert.equal(control.tick(),0);
  await call('PUT',data,400);
  const confirm={...data,ticket:first.ticket,confirm:true,currentPassword:password};
  await call('PUT',{...confirm,currentPassword:'wrong password'},403);
  put.run(owner.id,'extra',Date.now()-200*day,storage.encrypt({}));
  await call('PUT',confirm,409);
  const active=await call('PUT',{...confirm,ticket:(await preview()).ticket});
  assert.equal(active.enabled,true);
  assert.equal(control.tick(),0);
  const snap=require('../snapshot'),file=path.join(dir,'sample.ihb'),dest=path.join(dir,'restore');
  await snap.run({dir,file,key:storage.key,source:storage.dbPath});
  await snap.restore(file,dest,storage.key);
  const restored=new DatabaseSync(path.join(dest,'inboxharbor.db'),{readOnly:true});
  try{assert.equal(restored.prepare("SELECT value FROM instance_settings WHERE key='trash_retention_v1'").get(),undefined);}
  finally{restored.close();}
  const clock=t.mock.method(Date,'now',()=>active.startAt+1);
  assert.equal(control.tick(),100);assert.equal(control.tick(),2);assert.equal(control.tick(),0);
  clock.mock.restore();
  assert.equal(db.prepare('SELECT id FROM mail_trash').get().id,'recent');
  assert.equal(repo.list('messages').length,1);
  assert.equal(repo.list('tombstones').length,1);
  const off=await call('PUT',{action:'undo',revision:active.revision});
  assert.equal(off.enabled,false);
  assert.equal(control.tick(),0);
});

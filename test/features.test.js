const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {UserRepository}=require('../repository');
test('Owner features protect direct requests, notifications and existing share URLs',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ih-features-'));
  process.env.DATA_DIR=dir; process.env.INBOXHARBOR_ADMIN_TOKEN='features-test-token';
  const {app,__auth,__storage,getOrCreateShare,pushTenantNotifications,closeStorage}=require('../server');
  const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
  t.after(async()=>{await new Promise(r=>server.close(r));closeStorage();fs.rmSync(dir,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+server.address().port,url='/api/v1/system/features';
  const pass='strong test password',owner=await __auth.bootstrapOwner('owner@example.com',pass);
  const session=u=>'inboxharbor_session='+__auth.createSession(u),mine=session(owner);
  async function call(cookie,method='GET',route=url,data,status=200){
    const res=await fetch(base+route,{method,headers:{cookie,origin:base,'content-type':'application/json',connection:'close'},body:JSON.stringify(data)});
    assert.equal(res.status,status,method+' '+route);
    if(status===200)return res.json();
  }
  const upgrade='/api/v1/system/upgrade';
  await call('','GET',upgrade,undefined,401);
  await call('','POST',upgrade,{},401);
  assert.equal((await call(mine,'GET',upgrade)).phase,'disabled');
  await call(mine,'POST',upgrade,{},409);
  const cross=await fetch(base+upgrade,{method:'POST',headers:{cookie:mine,origin:'https://other.example.org',connection:'close','content-type':'application/json'},body:'{}'});
  assert.equal(cross.status,403);
  const {values,revision}=await call(mine);
  const off=Object.fromEntries(Object.keys(values).map(k=>[k,false]));
  const body={values:off,revision};let member;
  for(const role of ['admin','user']){
    const email=role+'@example.com';
    await __auth.acceptInvitation(__auth.createInvitation(owner,email,role),email,pass);
    const cookie=session(__auth.db.prepare('SELECT * FROM users WHERE email=?').get(email));
    await call(cookie,'GET',upgrade,undefined,403);
    await call(cookie,'POST',upgrade,{},403);
    for(const method of ['GET','POST']){
      const mismatch=await fetch(base+'/api/mails',{method,headers:{origin:base,cookie,'X-InboxHarbor-User':owner.id,connection:'close'}});
      assert.equal(mismatch.status,401);
      assert.equal((await mismatch.json()).sessionChanged,true);
    }
    if(role==='user')member=cookie;
    await call(cookie,'GET',url,undefined,403);
    await call(cookie,'PUT',url,body,403);
  }
  const repo=new UserRepository(__storage,owner.id);
  const mail={subject:"Demo",content:"sample",account:"owner@example.com",receivedAt:new Date().toISOString()};
  mail.id=repo.insert("messages",mail);
  const share=getOrCreateShare(owner.id,mail.id);
  const publicURL=base+"/shared/mail/"+share.token;
  assert.equal((await fetch(publicURL)).status,200);
  await call(mine,'PUT',url,{revision,values:{...off,extra:false}},400);
  const saved=await call(mine,'PUT',url,body);
  assert.deepEqual(saved.values,off);
  assert.equal(saved.revision,revision+1);
  await call(mine,'PUT',url,{values,revision},409);
  assert.equal((await fetch(publicURL)).status,404);
  assert.equal(__storage.db.prepare("SELECT access_count FROM share_links WHERE id=?").get(share.id).access_count,1);
  for(const route of ['/api/mails/send','/api/accounts/send-test-mail','/api/mails/missing/share-links','/api/v1/notifications/bark/test','/api/accounts/csv','/api/accounts/imap','/api/auth/invitations/accept'])await call(member,'POST',route,{},403);
  for(const provider of ["google","microsoft"])await call(member,"POST","/api/accounts/add",{username:provider+"@example.com",provider},403);
  await call(mine,'POST','/api/auth/invitations',{email:'new@example.com',role:'user'},403);
  await call(member,'DELETE','/api/auth/me',{currentPassword:pass},403);
  await call(member,'GET','/api/auth/me');
  const channel={type:"bark",enabled:true,config:{deviceKey:"example"}};
  repo.insert("channels",channel,{type:channel.type});
  let calls=0;
  const notify=()=>pushTenantNotifications([{userId:owner.id,mail}],{sendFn:async()=>{calls++;},messageForFn:data=>{assert.ok(!String(data.appUrl).includes("/shared/mail/"));return {};}});
  await notify();
  assert.equal(calls,0);
  const next=await call(mine,'PUT',url,{values:{...off,notifications:true},revision:saved.revision});
  await notify();
  assert.equal(calls,1);
  await call(mine,'PUT',url,{action:"reset",revision:next.revision});
  assert.equal((await fetch(publicURL)).status,200);
  assert.deepEqual((await call(mine)).values,values);
});

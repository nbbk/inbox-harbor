const test=require("node:test");
const assert=require("node:assert/strict");
const imap=require("../imap");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const example={username:"demo@gmail.com",imapHost:"imap.gmail.com",smtpHost:"smtp.gmail.com",password:"test-only-secret",sendEnabled:true};
test("pin validated IPv4 and TLS identity; prevent preset overrides and private destinations",async()=>{
  imap.validate(example,new Map());
  assert.throws(()=>imap.validate({...example,smtpHost:"bad.example.org"},new Map()));
  assert.throws(()=>imap.parseRules("gmail.com wrong.example.com"));
  assert.deepEqual(imap.presets["yahoo.com"],["imap.mail.yahoo.com","smtp.mail.yahoo.com"]);
  for(const bad of ["127.0.0.1","169.254.169.254","10.1.1.1","::1","192.168.1.1","100.64.1.1"])
    await assert.rejects(imap.endpoint(example.imapHost,async()=>["8.8.8.8",bad]));
  const config=await imap.endpoint(example.imapHost,async()=>["8.8.8.8"]);
  assert.equal(config.host,"8.8.8.8");
  assert.equal(config.tls.servername,example.imapHost);
  assert.equal(config.tls.rejectUnauthorized,true);
});
test("IMAP retry keeps UID checkpoint on missing or truncated body and decodes MIME",async()=>{
  const box={uidValidity:9n,uidNext:24,exists:20};
  const source=Buffer.from("From: sender@example.org\r\nReply-To: Team <reply@example.org>\r\nMessage-ID: <a@test.org>\r\nIn-Reply-To: <b@test.org>\r\nSubject: Test\r\n\r\nHello");
  const client={fetchAll:async range=>{
    assert.equal(range,"6:20");
    return [{uid:23,size:source.length}];
  }};
  for(const response of [false,{source:source.subarray(1)}]){
    client.fetchOne=async()=>response;
    await assert.rejects(imap.readBatch(example,client,box,()=>({})));
    assert.equal(example.syncCursor,undefined);
  }
  client.fetchOne=async()=>({source});
  const result=await imap.readBatch(example,client,box,()=>({}));
  assert.equal(result.bootstrap,true);
  assert.equal(result.mails[0].replyTo,"reply@example.org");
  assert.deepEqual(result.mails[0].threadRefs,['<a@test.org>','<b@test.org>']);
  assert.match(result.mails[0].content,/Hello/);
  assert.deepEqual(result.cursor,{uid:23,validity:"9"});
  const next=await imap.readBatch({...example,syncCursor:result.cursor},client,box);
  assert.deepEqual(next.mails,[]);
});
test("verify does not persist; credentials stay private and SMTP honors permission",async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"ih-imap-"));
  process.env.DATA_DIR=dir;
  process.env.INBOXHARBOR_ADMIN_TOKEN="imap-test-token";
  const {app,__auth,closeStorage}=require("../server");
  const owner=await __auth.bootstrapOwner("owner@example.org","strong test password");
  const cookie="inboxharbor_session="+__auth.createSession(owner);
  const server=app.listen(0,"127.0.0.1");
  await new Promise(r=>server.once("listening",r));
  const base="http://127.0.0.1:"+server.address().port;
  const call=(url,data,method=data?"POST":"GET")=>fetch(base+url,{method,headers:{cookie,origin:base,"content-type":"application/json",connection:"close"},body:JSON.stringify(data)});
  t.mock.method(imap,"verify",async()=>true);
  t.mock.method(imap,"smtp",async(a,msg,check)=>{assert.equal(a.password,example.password);assert.ok(check());});
  try{
    const url="/api/accounts/imap";
    assert.equal((await call(url,{...example,verifyOnly:true})).status,200);
    assert.equal((await(await call("/api/accounts")).json()).accounts.length,0);
    const saved=await(await call(url,{...example,verifyOnly:false})).json();
    assert.ok(saved.accountId);
    const list=await(await call("/api/accounts")).json();
    assert.equal(list.accounts[0].provider,"imap");
    assert.ok(!JSON.stringify(list).includes(example.password));
    const repo=new (require('../repository').UserRepository)(require('../server').__storage,owner.id);
    const parentMailId=repo.insert('messages',{account:example.username,provider:'imap',sender:'recipient@example.org',subject:'Original',content:'Original',receivedAt:new Date().toISOString()},{account_id:saved.accountId});
    const msg={parentMailId,accountId:saved.accountId,to:"recipient@example.org",subject:"test",body:"body"};
    for(const to of ["a@example.org,b@example.org","a@example.org;hidden",["a@example.org"],"a@example.org\r\nBcc:x@example.org"])
      assert.equal((await call("/api/mails/send",{...msg,to})).status,400);
    const draft=await (await call('/api/v1/drafts',msg)).json();
    const outgoing={...msg,draftId:draft.id,revision:draft.revision};
    assert.equal((await call('/api/mails/send',{...outgoing,to:'changed@example.org'})).status,409);
    assert.equal((await call('/api/mails/send',outgoing)).status,200);
    assert.equal((await call('/api/v1/drafts/'+draft.id)).status,404);
    assert.equal((await call('/api/mails/send',outgoing)).status,409);
    const thread=()=>call('/api/mails/'+parentMailId+'/thread').then(r=>r.json());
    assert.equal((await thread()).total,1);
    assert.equal((await thread()).items[0].subject,'test');
    const uncertain=await (await call('/api/v1/drafts',msg)).json();
    const count=()=>__auth.db.prepare('SELECT count(*) n FROM mail_messages').get().n;
    const before=count();
    const audit=t.mock.method(__auth,'audit',()=>{throw Error('disk failure');});
    const failed=await call('/api/mails/send',{...msg,draftId:uncertain.id,revision:uncertain.revision});
    audit.mock.restore();
    assert.equal(failed.status,500);
    assert.match((await failed.json()).message,/勿重复发送/);
    assert.equal(count(),before);
    assert.equal((await call('/api/v1/drafts/'+uncertain.id)).status,200);
    const {__outbox,__storage}=require('../server');
    const queueUrl='/api/v1/outbox',due=Date.now()+600000;
    const schedule=async (subject,offset=0)=>{
      const d=await (await call('/api/v1/drafts',{...msg,subject})).json();
      const data={...msg,subject,due:due+offset,confirm:true,draftId:d.id,revision:d.revision};
      const res=await call(queueUrl,data);
      assert.equal((await call(queueUrl,data)).status,409);
      assert.equal(res.status,201);
      return (await res.json()).id;
    };
    assert.equal((await call(queueUrl,{...msg,due})).status,400);
    const network=t.mock.method(globalThis,'fetch',async()=>{throw Error('response lost');});
    await assert.rejects(require('../server').__sendOnce('https://example.invalid',{method:'POST'}),/response lost/);
    assert.equal(network.mock.calls.length,1);
    network.mock.restore();
    const cancelled=await schedule("cancel-me");
    assert.equal((await call(queueUrl+'/'+cancelled+'/cancel',{state:'pending'})).status,200);
    await schedule("restored");
    require('../scheduled-send').suspendOutbox(__storage.db);
    await schedule("once");
    await schedule("blocked",5000);
    for(const action of ['move','restore']){
      assert.equal((await call('/api/v1/trash/'+action,{ids:[parentMailId]})).status,200);
    }
    assert.equal((await call('/api/mails/'+parentMailId+'/thread')).status,404);
    const restoredId=repo.list('messages').find(m=>m.payload.threadLocalId===parentMailId).id;
    assert.notEqual(restoredId,parentMailId);
    await __outbox.tick(due-1);
    assert.equal(imap.smtp.mock.calls.length,2);
    await Promise.all([__outbox.tick(due),__outbox.tick(due)]);
    assert.equal(imap.smtp.mock.calls.at(-1).arguments[1].subject,"once");
    await call("/api/accounts/"+saved.accountId+"/permissions",{sendEnabled:false},"PUT");
    assert.equal((await call("/api/mails/send",msg)).status,403);
    const savedAgain=await (await call('/api/v1/drafts',msg)).json();
    assert.equal((await call('/api/mails/send',{...msg,draftId:savedAgain.id,revision:savedAgain.revision})).status,403);
    assert.equal((await call('/api/v1/drafts/'+savedAgain.id)).status,200);
    await __outbox.tick(due+6000);
    await __outbox.tick(due+7000);
    assert.equal(imap.smtp.mock.calls.length,3);
    assert.equal((await (await call('/api/mails/'+restoredId+'/thread')).json()).total,2);
    assert.deepEqual((await (await call(queueUrl)).json()).items.map(x=>x.state),['uncertain','blocked']);
  }finally{await new Promise(r=>server.close(r));closeStorage();fs.rmSync(dir,{force:true,recursive:true});}
});

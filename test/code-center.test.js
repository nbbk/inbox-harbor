const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {describe}=require("../code-center");
const {UserRepository}=require("../repository");
const receivedAt="2026-01-02T00:00:00.000Z";
test("mixed codes, explicit expiry, sender boundaries and non-code exclusions",()=>{
  const item=content=>describe({content,receivedAt,sender:"A <notify@alerts.github.com>"}, "mail");
  assert.equal(item("验证码为 A8Q19B，5分钟内有效").code,"A8Q19B");
  assert.equal(item("验证码为 A8Q19B，5分钟内有效").expiresAt,"2026-01-02T00:05:00.000Z");
  assert.equal(item("Your login code is 012345. Expires in 45 seconds").expiresAt,"2026-01-02T00:00:45.000Z");
  assert.equal(item("Your code is 012345").code,"012345");
  assert.equal(item("Your code is 123456").platform,"GitHub");
  assert.equal(item("OTP 543210").expiresAt,null);
  assert.equal(item("OTP 543210 valid for 10 minutes. Expires in 5 minutes").expiresAt,null);
  assert.equal(item("invoice 123456"),null);
  assert.equal(item("Security code reminder. Password: 123456"),null);
  assert.equal(item("Your one-time password is 042357").code,"042357");
  assert.equal(describe({receivedAt,content:"OTP 123456",sender:"notify@github.com <person@example.org>"}).platform,"example.org");
  assert.equal(describe({receivedAt,direction:"sent",content:"OTP 123456"}),null);
  assert.equal(describe({receivedAt,content:"OTP 123456",sender:"a@notgithub.com"}).platform,"notgithub.com");
});
test("code summaries and source are private, mailbox scoped and omit raw links until requested",async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"ih-codes-"));
  process.env.DATA_DIR=dir;
  process.env.INBOXHARBOR_ADMIN_TOKEN="codes-test-token";
  const {app,__auth,__storage,closeStorage}=require("../server");
  const owner=await __auth.bootstrapOwner("codes@example.org","strong test password");
  const email="member@example.org";
  await __auth.acceptInvitation(__auth.createInvitation(owner,email,"user"),email,"strong test password");
  const member=__auth.db.prepare("SELECT * FROM users WHERE email=?").get(email);
  const server=app.listen(0,"127.0.0.1");
  await new Promise(r=>server.once("listening",r));
  t.after(async()=>{await new Promise(r=>server.close(r));closeStorage();fs.rmSync(dir,{force:true,recursive:true});});
  const base="http://127.0.0.1:"+server.address().port+"/api/v1/codes";
  const call=(user,suffix="")=>fetch(base+suffix,{headers:{cookie:user?"inboxharbor_session="+__auth.createSession(user):"",connection:"close"}});
  const repo=new UserRepository(__storage,member.id);
  const account="test@example.org";
  const id=repo.insert("accounts",{username:account,provider:"google"},{address:account,provider:"google"});
  const key=repo.insert("messages",{account,receivedAt,content:"private text",links:["https://example.org/verify?secret=token","http://unsafe.example/verify","https://foo@unsafe.example/login","javascript:alert(1)"]},{account_id:id});
  assert.equal((await call(null)).status,401);
  assert.equal((await call(owner,"?accountId="+id)).status,400);
  assert.equal((await call(owner,"/"+key+"/source")).status,404);
  assert.deepEqual((await(await call(owner)).json()).items,[]);
  const res=await call(member,"?accountId="+id);
  assert.match(res.headers.get("cache-control"),/no-store/);
  const {items}=await res.json();
  assert.equal(items.length,1);
  assert.deepEqual(items[0].domains,["example.org"]);
  assert.doesNotMatch(JSON.stringify(items),/private text|secret|unsafe/);
  const source=await(await call(member,"/"+key+"/source")).json();
  assert.deepEqual(source.links,["https://example.org/verify?secret=token"]);

  const rules=[{domain:"alerts.example.org",keyword:"取件号",length:6}];
  const ruleApi=(user,body)=>fetch(base.replace(/codes$/,"code-rules"),{
    method:body?"PUT":"GET",headers:{cookie:"inboxharbor_session="+__auth.createSession(user),connection:"close","Content-Type":"application/json"},
    body:body&&JSON.stringify(body)
  });
  const customKey=repo.insert("messages",{account,receivedAt,sender:"X <a@alerts.example.org>",content:"取件号：A12B45，5分钟内有效"},{account_id:id});
  assert.equal((await call(member,"/"+customKey+"/source")).status,404);
  for(const invalid of [[{...rules[0],domain:"*.example.org"}],[{...rules[0],length:3}],Array(21).fill(rules[0])]){
    assert.equal((await ruleApi(member,{revision:0,rules:invalid})).status,400);
  }
  const saved=await ruleApi(member,{revision:0,rules});
  assert.equal(saved.status,200);
  const {revision}=await saved.json();
  assert.equal((await ruleApi(member,{revision:0,rules:[]})).status,409);
  assert.deepEqual((await(await ruleApi(owner)).json()).rules,[]);
  assert.deepEqual((await(await ruleApi(member)).json()).rules,rules);
  assert.ok(!__storage.db.prepare("SELECT payload FROM code_rules WHERE user_id=?").get(member.id).payload.includes("取件号"));
  const match=(await(await call(member)).json()).items.find(i=>i.id===customKey);
  assert.equal(match.code,"A12B45");
  assert.equal(match.custom,true);
  assert.equal(match.expiresAt,"2026-01-02T00:05:00.000Z");
  assert.equal((await call(member,"/"+customKey+"/source")).status,200);
  assert.equal((await call(owner,"/"+customKey+"/source")).status,404);
  assert.equal((await ruleApi(member,{revision,rules:[]})).status,200);
  assert.equal((await call(member,"/"+customKey+"/source")).status,404);
});
test("custom codes use literal keywords and exact sender domains",()=>{
  const check=(content,sender="a@example.org")=>describe({receivedAt,content,sender},"id",[{domain:"example.org",keyword:"Key.*",length:6}]);
  assert.equal(check("Key.*: 001234").code,"001234");
  for(const value of ["Key.*: 0012345","Key.*: ABCDEF","KeyXY 001234","https://site.org/Key.*:001234","Key.*: 012345-123"])assert.equal(check(value),null);
  assert.equal(check("Key.*: 001234","a@example.org <other@evil.example.org>"),null);
});

const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {UserRepository}=require('../repository');
test('organize selected accounts atomically inside one tenant',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ih-organize-'));
  process.env.DATA_DIR=dir;
  process.env.INBOXHARBOR_ADMIN_TOKEN='organize-test-token';
  const {app,__auth,__storage,closeStorage}=require('../server');
  const server=app.listen(0,'127.0.0.1');
  await new Promise(r=>server.once('listening',r));
  t.after(async()=>{await new Promise(r=>server.close(r));closeStorage();fs.rmSync(dir,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+server.address().port;
  const owner=await __auth.bootstrapOwner('owner@example.com','strong test password');
  const email='member@example.com';
  await __auth.acceptInvitation(__auth.createInvitation(owner,email,'user'),email,'strong test password');
  const member=__auth.db.prepare('SELECT * FROM users WHERE email=?').get(email);
  const cookie=u=>'inboxharbor_session='+__auth.createSession(u);
  const mine=cookie(member), other=cookie(owner);
  async function call(cookie,method,suffix='',data,status=200){
    const res=await fetch(base+'/api/accounts'+suffix,{method,headers:{cookie,origin:base,'content-type':'application/json',connection:'close'},body:JSON.stringify(data)});
    const json=await res.json();
    assert.equal(res.status,status,JSON.stringify(json));
    assert.ok(!JSON.stringify(json).includes("sensitive-value"));
    return json;
  }
  function add(user,username){
    return new UserRepository(__storage,user.id).insert("accounts",{username,provider:"google",note:"sensitive-value",syncEnabled:true},{address:username,provider:"google"});
  }
  const a=add(member,'alpha@example.com'),b=add(member,'bravo@example.com'),c=add(member,'charlie@example.com'),foreign=add(owner,'delta@example.com');
  const changes={groupName:'工作',remark:'测试备注',tags:['提醒','工作'],pinned:true,sortOrder:3,syncEnabled:false};
  async function read(auth,id){
    const account=(await call(auth,'GET')).accounts.find(row=>row.id===id);
    assert.ok(account);
    return Object.fromEntries(Object.keys(changes).map(k=>[k,account[k]]));
  }
  const put=(ids,changes,status)=>call(mine,'PUT','/organize',{ids,changes},status);
  const beforeC=await read(mine,c),beforeForeign=await read(other,foreign);
  const repo=new UserRepository(__storage,member.id);
  const version=repo.get("accounts",a).updated_at;
  await put([a],{remark:"first edit"},200);
  assert.equal(repo.get("accounts",a).updated_at,version);
  await put([a,b],changes,200);
  for(const id of [a,b])assert.deepEqual(await read(mine,id),changes);
  assert.deepEqual(await read(mine,c),beforeC);
  await put([a,foreign],{remark:'invalid',syncEnabled:true},404);
  assert.deepEqual(await read(mine,a),changes);
  assert.deepEqual(await read(other,foreign),beforeForeign);
  await put([a],{remark:'invalid',password:'must-reject'},400);
  await put([],{pinned:false},400);
  await put([a,a],{pinned:false},400);
  assert.deepEqual(await read(mine,a),changes);
  await put([a],{pinned:false,syncEnabled:true},200);
  assert.deepEqual(await read(mine,a),{...changes,pinned:false,syncEnabled:true});
  assert.deepEqual(await read(mine,b),changes);
  assert.equal(repo.get("accounts",a).payload.note,"sensitive-value");
  repo.delete("accounts",a);
  assert.equal(__storage.db.prepare("SELECT count(*) n FROM account_organization WHERE account_id=?").get(a).n,0);
});

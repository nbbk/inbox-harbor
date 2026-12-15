const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {code,encode,match}=require('../totp');
test("RFC 6238 Appendix B SHA-1 vectors and replay window",()=>{
  const bytes=Buffer.from("12345678901234567890");
  assert.equal(encode(bytes),"GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  for(const [sec,expected] of [[59,"94287082"],[1111111109,"07081804"],[1111111111,"14050471"],[1234567890,"89005924"],[2000000000,"69279037"],[20000000000,"65353130"]]){
    const step=Math.floor(sec/30),value=expected.slice(-6);
    assert.equal(code(bytes,step),value);
    assert.equal(match(bytes.toString("base64"),value,-1,sec*1000),step);
    assert.equal(match(bytes.toString("base64"),value,step,sec*1000),-1);
  }
});
function decode(text){
  const bits=[...text].map(c=>"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5,"0")).join("");
  return Buffer.from(bits.match(/.{8}/g).map(s=>parseInt(s,2)));
}
test("TOTP enrollment, password gate, replay rejection and recovery",async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"ih-totp-"));
  process.env.DATA_DIR=dir;process.env.INBOXHARBOR_ADMIN_TOKEN="test-totp-token";
  process.env.AUTH_RATE_LIMIT="20";
  const {app,__auth:auth,closeStorage}=require("../server");
  const email="otp@example.com",password="fixture password safe";
  const user=await auth.bootstrapOwner(email,password);
  const server=app.listen(0,"127.0.0.1");await new Promise(r=>server.once("listening",r));
  const base="http://127.0.0.1:"+server.address().port;
  const call=(url,body,cookie="")=>fetch(base+"/api/auth/"+url,{method:body?"POST":"GET",headers:{cookie,"content-type":"application/json",connection:"close"},body:body?JSON.stringify(body):undefined});
  const session=()=>"inboxharbor_session="+auth.createSession(user);
  const first=session(),other=session();
  const setup=(action,otp,cookie=first)=>call("totp",{currentPassword:password,action,otp},cookie);
  const login=otp=>call("login",{email,password,otp});
  try{
    assert.equal((await call("totp")).status,401);
    const start=await setup("start");
    assert.match(start.headers.get("cache-control"),/no-store/);
    const {secret}=await start.json();
    const bytes=decode(secret),step=Math.floor(Date.now()/30000);
    const initial=code(bytes,step);
    assert.equal((await setup("enable",initial,other)).status,400);
    const {recoveryCodes}=await (await setup("enable",initial)).json();
    assert.equal(recoveryCodes.length,8);
    assert.ok(!auth.setting("user:"+user.id+":totp").includes(bytes.toString("base64")));
    assert.equal((await call("totp",null,other)).status,401);
    const challenge=await login();
    assert.equal(challenge.headers.get("set-cookie"),null);
    assert.deepEqual(await challenge.json(),{requiresTotp:true});
    assert.equal((await login("invalid")).status,401);
    const results=await Promise.all([login(code(bytes,step+1)),login(code(bytes,step+1))]);
    assert.deepEqual(results.map(r=>r.status).sort(),[200,401]);
    const next=results.find(r=>r.ok).headers.get("set-cookie").split(";")[0];
    assert.equal((await setup("disable",code(bytes,step+1),next)).status,400);
    for(const otp of [undefined,"invalid",code(bytes,step+1)]){
      const attempt=await call("recovery/regenerate",{currentPassword:password,otp},next);
      assert.equal(attempt.status,400);
    }
    const reset=code=>call("recovery/reset",{email,code,newPassword:"replacement safe password"});
    assert.equal((await reset(user.recoveryCodes[0])).status,400);
    assert.equal((await reset(recoveryCodes[0])).status,200);
    assert.equal((await call("totp",null,next)).status,401);
    const restored=await call("login",{email,password:"replacement safe password"});
    assert.ok(restored.headers.get("set-cookie"));
    assert.equal(auth.setting("user:"+user.id+":totp"),null);
  }finally{server.closeAllConnections();await new Promise(r=>server.close(r));closeStorage();fs.rmSync(dir,{recursive:true,force:true});}
});

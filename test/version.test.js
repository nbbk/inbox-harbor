const test = require("node:test");
const assert = require("node:assert/strict");
const { checkVersion, registerVersion } = require("../version-check");
const latest = "a1".repeat(20);
const older = "b2".repeat(20);

for (const [revision, status] of [[latest,"current"],[older,"available"],["","unknown"],["unknown","unknown"]]) {
  test("version check " + status + " " + revision, async () => {
    const result = await checkVersion({revision, fetchImpl: async (url,options) => {
      assert.equal(url,"https://api.github.com/repos/nbbk/inbox-harbor/commits/main");
      assert.equal(options.redirect,"error");
      return Response.json({sha:latest});
    }});
    assert.deepEqual(result,{status,latest});
  });
}
for (const [name,fetchImpl] of [
  ["offline",async()=>{throw Error("offline");}],
  ["rate limit",async()=>Response.json({sha:latest},{status:403})],
  ["pending",async()=>Response.json({sha:latest},{status:202})],
  ["malformed",async()=>new Response("{")],
  ["missing",async()=>Response.json({})],
  ["invalid",async()=>Response.json({sha:"x".repeat(40)})],
  ["short",async()=>Response.json({sha:latest.slice(1)})]
]) test("version unavailable " + name, async () => {
  assert.deepEqual(await checkVersion({revision:older,fetchImpl}),{status:"unavailable"});
});

test("only owner can check, local lookup stays offline and concurrent checks share one call", async t => {
  let handler, calls = 0;
  t.mock.method(globalThis,"fetch",async()=>{ calls++; return Response.json({sha:latest}); });
  registerVersion({get(path,callback){assert.equal(path,"/api/v1/system/version");handler=callback;}});
  async function query(role,check) {
    const res = {set(){},status(code){this.code=code;return this;},json(body){this.body=body;}};
    await handler({user:{role},query:{check}},res);
    return res;
  }
  for(const role of ["admin","user"]) assert.equal((await query(role,"1")).code,403);
  assert.equal((await query("owner")).body.version,require("../package.json").version);
  for(const role of ["admin","user"])for(const check of ["release","preflight"])assert.equal((await query(role,check)).code,403);
  assert.equal(calls,0);
  await Promise.all([query("owner","1"),query("owner","1")]);
  assert.equal((await query("owner","1")).body.latest,latest);
  assert.equal(calls,1);
});

const {checkRelease,capacity}=require('../version-check');
test('stable releases compare numerically and pin the tag namespace',async()=>{
  const item=tag_name=>({tag_name,draft:false,prerelease:false,body:'a'.repeat(5000)});
  const rows=[item('v1.2.3'),item('v1.10.0'),item('../unsafe'),{...item('v9.0.0'),draft:true},{...item('v8.0.0'),prerelease:true}];
  const fetchImpl=async(url,options)=>{
    assert.equal(options.redirect,'error');
    if(url.endsWith('releases?per_page=100'))return Response.json(rows);
    assert.ok(url.endsWith('/commits/refs%2Ftags%2Fv1.10.0'));
    return Response.json({sha:latest});
  };
  const release=await checkRelease({version:'1.2.3',revision:older,fetchImpl});
  assert.equal(release.tag,'v1.10.0');
  assert.equal(release.state,'newer');
  assert.equal(release.notes.length,4000);
  assert.equal((await checkRelease({version:'1.10.0',revision:latest,fetchImpl})).state,'current');
  assert.equal((await checkRelease({version:'1.10.0',revision:older,fetchImpl})).state,'different');
  assert.equal((await checkRelease({version:'2.0.0',revision:older,fetchImpl})).state,'older');
  for(const [status,json,state] of [[200,[],'empty'],[200,[item('bad')],'unknown'],[404,{},'unavailable'],[403,{},'unavailable']]){
    assert.equal((await checkRelease({fetchImpl:async()=>Response.json(json,{status})})).state,state);
  }
});
test('snapshot capacity accounts for WAL, logical pages, reserve and unknown free space',()=>{
  const disk={database:100,wal:60,free:33554752};
  assert.equal(capacity(disk,110).sufficient,true);
  assert.equal(capacity(disk,161).sufficient,false);
  assert.equal(capacity({...disk,free:null},160).sufficient,null);
  assert.equal(capacity({...disk,database:null},160).sufficient,null);
});

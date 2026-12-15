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
  assert.equal(calls,0);
  await Promise.all([query("owner","1"),query("owner","1")]);
  assert.equal((await query("owner","1")).body.latest,latest);
  assert.equal(calls,1);
});

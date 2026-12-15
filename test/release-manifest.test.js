'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const crypto=require('node:crypto'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {verify,sign,schema,assess}=require('../release-manifest');
const {checkRelease,preflight}=require('../version-check');
const {Storage}=require('../storage');
const pair=()=>crypto.generateKeyPairSync('ed25519',{publicKeyEncoding:{type:'spki',format:'pem'},privateKeyEncoding:{type:'pkcs8',format:'pem'}});
const {privateKey,publicKey}=pair(),revision='a'.repeat(40),digest='sha256:'+'b'.repeat(64);
const body=sign('1.2.3',revision,digest,privateKey);
const input={body,tag:'v1.2.3',revision,publicKey};
test('release metadata binds exact code, version and image with locally pinned key',async()=>{
  const verified=verify(input);
  assert.equal(verified.status,'verified');
  assert.equal(verified.manifest.digest,digest);
  assert.equal(verify({...input,body:'notes'}).status,'unsigned');
  assert.equal(verify({...input,publicKey:null}).status,'untrusted');
  for(const patch of [{publicKey:pair().publicKey},{tag:'v1.2.4'},{revision:'c'.repeat(40)},{body:body+'\n'+body},{body:body.slice(0,-3)+'!'}])
    assert.equal(verify({...input,...patch}).status,'invalid');
  const encoded=Buffer.from(JSON.stringify({...verified.manifest,image:'example.org/untrusted'}));
  const forged='inboxharbor-release-v1:'+encoded.toString('base64url')+'.'+crypto.sign(null,encoded,privateKey).toString('base64url');
  assert.equal(verify({...input,body:forged}).status,'invalid');
  const env={schema,platform:'linux',arch:'x64',version:'1.0.0'};
  assert.equal(assess(verified,env).compatible,true);
  for(const patch of [{schema:schema-1},{arch:'arm64'},{platform:'win32'},{version:'1.2.3'},{version:'2.0.0'}])
    assert.equal(assess(verified,{...env,...patch}).compatible,false);
  const result=await checkRelease({version:env.version,schema,publicKey,fetchImpl:async url=>Response.json(url.includes('releases?')?
    [{draft:false,prerelease:false,tag_name:input.tag,body:'notes\n'+body}]:{sha:revision})});
  assert.equal(result.notes,'notes');
  assert.equal(result.signature.status,'verified');
  assert.equal(result.signature.digest,digest);
});
test('published schema matches fresh migrations and live preflight',async t=>{
  const pkg=require('../package.json'),lock=require('../package-lock.json');
  assert.equal(pkg.version,lock.version);assert.equal(pkg.version,lock.packages[''].version);
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ih-release-'));
  const store=new Storage(dir,{key:Buffer.alloc(32,42)});
  t.after(()=>{store.close();fs.rmSync(dir,{recursive:true,force:true});});
  assert.equal((await preflight(store)).schema,schema);
  assert.deepEqual(store.db.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map(r=>r.version),Array.from({length:schema},(_,i)=>i+1));
});

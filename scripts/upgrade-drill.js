'use strict';
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs');
const {execFileSync}=require('node:child_process');
const {operations,upgrade}=require('../upgrade-host');
async function drill(){
  assert.equal(process.env.GITHUB_ACTIONS,'true');
  assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted');
  assert.ok(process.env.RUNNER_TEMP&&process.cwd().startsWith(process.env.RUNNER_TEMP+'/'));
  const docker=(...args)=>execFileSync('docker',args,{encoding:'utf8'}).trim();
  const compose=(...args)=>docker('compose','-f','compose.yaml','-f','compose.upgrade.yaml',...args);
  assert.equal(docker('volume','ls','-q','--filter','name=^inboxharbor-data$'),'');
  process.env.INBOXHARBOR_ADMIN_TOKEN=crypto.randomBytes(32).toString('hex');
  // This is a disposable git archive, never the runner's checkout.
  assert.equal(fs.existsSync('.git'),false);
  const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim();
  git('init','-q','-b','main');
  git('add','.');
  git('-c','user.name=Drill','-c','user.email=ci@example.invalid','commit','-qm','fixture');
  process.env.INBOXHARBOR_REVISION=git('rev-parse','HEAD');
  process.env.INBOXHARBOR_MASTER_KEY=crypto.randomBytes(32).toString('hex');
  for(const [file,content] of [['compose.override.yaml','services: {}'],['.env','COMPOSE_FILE=compose.yaml:compose.upgrade.yaml']]){
    fs.writeFileSync(file,content,{flag:'wx'});
    try{
      for(const script of ['start-linux.sh','update-linux.sh']){
        const result=require('node:child_process').spawnSync('sh',['scripts/'+script],{encoding:'utf8'});
        assert.equal(result.status,1);
        assert.match(result.stderr,/自定义 Compose/);
      }
    }finally{fs.unlinkSync(file);}
  }
  console.log('Overrides and dotenv Compose selection refused before first container');
  // Do not log the output of the credentials command.
  execFileSync('sh',['scripts/start-linux.sh'],{env:{...process.env,INBOXHARBOR_REVISION:'unknown'},stdio:['ignore','ignore','inherit']});
  const initial=await operations.inspect();
  assert.equal(initial.revision,process.env.INBOXHARBOR_REVISION);
  // Local disposable remote: exercise a fast-forward without any GitHub write.
  const remote=fs.mkdtempSync(process.env.RUNNER_TEMP+'/ih-origin-');
  git('clone','-q','--bare','.',remote);
  git('remote','add','origin',remote);
  git('-c','user.name=Drill','-c','user.email=ci@example.invalid','commit','-q','--allow-empty','-m','update fixture');
  const newer=git('rev-parse','HEAD');
  git('push','-q','origin','main');
  git('switch','-q','-c','previous',initial.revision);
  git('branch','-m','main','fixture-tip');
  git('branch','-m','main');
  execFileSync('sh',['scripts/update-linux.sh'],{stdio:['ignore','ignore','inherit']});
  assert.equal((await operations.inspect()).revision,newer);
  console.log('Source fast-forward and healthy update passed');
  const source=await operations.inspect();
  const drillRestore=require('./restore-login-drill');
  const fixture=await drillRestore.seed();
  const backup='manual-'+Date.now()+'-'+crypto.randomBytes(12).toString('hex')+'.ihb';
  docker('exec',source.cid,'node','-e',
    "const dir='/data/online-backups';require('fs').mkdirSync(dir,{recursive:true,mode:0o700});require('./snapshot').run({dir,key:Buffer.from(process.env.INBOXHARBOR_MASTER_KEY,'hex'),source:'/data/inboxharbor.db',file:dir+'/'+process.argv[1]}).catch(()=>process.exit(1))",backup);
  await drillRestore.advance(fixture);
  await drillRestore.roundTrip(fixture,source,backup,docker);
  compose('up','-d','--no-build','--wait','--wait-timeout','100');
  const old=await operations.inspect();
  for(const script of ['start-linux.sh','update-linux.sh']){
    const result=require('node:child_process').spawnSync('sh',['scripts/'+script],{encoding:'utf8'});
    assert.equal(result.status,1);
    assert.match(result.stderr,/受控升级|升级器状态/);
    assert.equal((await operations.inspect()).cid,old.cid);
  }
  console.log('Source deployment health, revision and managed container guards passed');
  // Only this temporary checkout gets the candidate version and signing key.
  const {checkRelease}=require('../version-check');
  const {prefix,image}=require('../release-manifest');
  const version=(Number(old.version.split('.')[0])+1)+'.0.0';
  for(const path of ['package.json','package-lock.json']){
    const pkg=JSON.parse(fs.readFileSync(path,'utf8'));
    pkg.version=version;
    if(pkg.packages)pkg.packages[''].version=version;
    fs.writeFileSync(path,JSON.stringify(pkg,null,2)+'\n');
  }
  git('add','package.json','package-lock.json');
  git('-c','user.name=Drill','-c','user.email=ci@example.invalid','commit','-qm','signed candidate');
  const target=git('rev-parse','HEAD');
  const metadata=fs.mkdtempSync(process.env.RUNNER_TEMP+'/ih-build-')+'/metadata.json';
  docker('buildx','build','--load','--metadata-file',metadata,'--build-arg',
    'INBOXHARBOR_REVISION='+target,'-t','inboxharbor:candidate','.');
  const build=JSON.parse(fs.readFileSync(metadata,'utf8'));
  const digest=build['containerimage.digest'];
  assert.match(digest,/^sha256:[a-f0-9]{64}$/);
  const id=docker('image','inspect','--format','{{.Id}}','inboxharbor:candidate');
  // Containerd image stores report the index as the ID. Classic stores
  // expose a config ID and may instead associate the index via RepoDigests.
  const refs=JSON.parse(docker('image','inspect','--format','{{json .RepoDigests}}','inboxharbor:candidate'))||[];
  assert.ok(id===digest||refs.some(ref=>ref.endsWith('@'+digest))||
    id===build['containerimage.config.digest'],'Buildx output does not match loaded candidate');
  assert.notEqual(id,old.id);
  const {privateKey,publicKey}=crypto.generateKeyPairSync('ed25519',{
    privateKeyEncoding:{type:'pkcs8',format:'pem'},publicKeyEncoding:{type:'spki',format:'pem'}
  });
  const signed=execFileSync(process.execPath,['release-manifest.js',target,digest],{
    encoding:'utf8',env:{RELEASE_SIGNING_KEY:privateKey,RELEASE_PUBLIC_KEY:publicKey}
  }).trim();
  const release=(body,sha=target)=>running=>checkRelease({...running,publicKey,fetchImpl:async url=>{
    const api='https://api.github.com/repos/nbbk/inbox-harbor/';
    if(url===api+'releases?per_page=100')return Response.json([{draft:false,prerelease:false,tag_name:'v'+version,body}]);
    if(url===api+'commits/refs%2Ftags%2Fv'+version)return Response.json({sha});
    throw Error('Unexpected release query');
  }});
  const [encoded,sig]=signed.slice(prefix.length).split('.');
  const other='sha256:'+crypto.randomBytes(32).toString('hex');
  const tampered=prefix+Buffer.from(Buffer.from(encoded,'base64url').toString().replace(digest,other)).toString('base64url')+'.'+sig;
  for(const [read,requested,status] of [
    [release(tampered),other,'invalid'],[release(signed,initial.revision),digest,'invalid'],
    [release('No signed manifest'),digest,'unsigned'],[release(signed),other,'verified']
  ]){
    const phases=[];
    assert.equal((await read(old)).signature.status,status);
    await upgrade({digest:requested,backup},r=>phases.push(r.phase),{inspect:async()=>old,release:read});
    assert.deepEqual(phases,['checking','failed']);
  }
  assert.equal((await operations.inspect()).cid,old.cid);
  console.log('Signed manifest tampering, wrong tag revision, unsigned release and digest mismatch refused before pull');
  const rollback='inboxharbor:rollback-'+old.id.slice(7);
  async function exercise(fail){
    const phases=[];
    let switched=false;
    await upgrade({digest,backup},r=>phases.push(r.phase),{
      ...operations,release:release('CI candidate\n'+signed),
      prepare:async(ref,previous,tag)=>{
        assert.equal(ref,image+'@'+digest);
        assert.equal(previous.id,old.id);
        assert.equal(tag,rollback);
        docker('tag',previous.id,tag);
        return id;
      },
      activate:async(ref,expected)=>{
        if(ref===image+'@'+digest){
          const local='inboxharbor:rollback-'+id.slice(7);
          docker('tag',id,local);
          await operations.activate(local,expected);
          switched=true;
          if(fail)throw Error('simulated failure after healthy switch');
        }else await operations.activate(ref,expected);
      }
    });
    assert.equal(switched,true,JSON.stringify(phases));
    assert.deepEqual(phases,['checking','pulling','verifying','switching',...(fail?['rollback','reverted']:['complete'])]);
  }
  await exercise(false);
  assert.equal((await operations.inspect()).version,version);
  await operations.activate(rollback,old);
  console.log('Signed candidate version, revision, schema, health and explicit rollback passed');
  await exercise(true);
  const restored=await operations.inspect();
  assert.equal(restored.id,old.id);
  assert.equal(restored.revision,old.revision);
  assert.notEqual(restored.cid,old.cid);
  await operations.verifyBackup(restored,backup);
  assert.ok(fs.existsSync('compose.active.yaml'));
  console.log('Docker switch, rollback and encrypted snapshot recheck passed');
  await drillRestore.verify(fixture,restored.cid,old.id,backup);
  // Reuse the exact image built from the checked-out revision, never its data volume.
  console.log(docker('run','--rm','--network=none','--read-only','--no-healthcheck',
    '--tmpfs','/tmp:rw,nosuid,nodev,size=128m,mode=1777','--cpus=1','--memory=512m','--memory-swap=512m',
    '-e','IH_RESOURCE_DRILL=isolated',old.id,'node','scripts/resource-drill.js'));
}
drill().catch(error=>{console.error(error.message);process.exitCode=1;});

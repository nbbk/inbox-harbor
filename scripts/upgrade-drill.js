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
  const target='b'.repeat(40);
  const digest='sha256:'+'c'.repeat(64);
  const states=[];
  let changed=false;
  await upgrade({digest,backup},r=>states.push(r.phase),{
    ...operations,
    release:async()=>({state:'newer',tag:'v9.0.0',sha:target,signature:{status:'verified',compatible:true,digest}}),
    prepare:async(ref,previous,rollback)=>{
      docker('tag',previous.id,rollback);
      docker('build','--build-arg','INBOXHARBOR_REVISION='+target,'-t','inboxharbor:candidate','.');
      return docker('image','inspect','--format','{{.Id}}','inboxharbor:candidate');
    },
    activate:async(ref,expected)=>{
      if(ref.startsWith('ghcr.io/')){
        const candidate='inboxharbor:rollback-'+expected.id.slice(7);
        docker('tag',expected.id,candidate);
        await operations.activate(candidate,{...expected,version:old.version});
        changed=true;
        throw Error('simulated failure after healthy switch');
      }
      await operations.activate(ref,expected);
    }
  });
  assert.equal(changed,true,JSON.stringify(states));
  assert.equal(states.at(-1),'reverted');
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

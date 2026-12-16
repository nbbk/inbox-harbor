'use strict';
const fs=require('node:fs'),http=require('node:http'),path=require('node:path');
const {promisify}=require('node:util'),exec=promisify(require('node:child_process').execFile);
const {checkRelease}=require('./version-check');
const {image,schema}=require('./release-manifest');
const root=__dirname,state=path.join(root,'.upgrade-state.json');
const socket='/run/inboxharbor-updater/control.sock';
const hash=/^sha256:[a-f0-9]{64}$/;
const backup=/^manual-\d{13}-[a-f0-9]{24}\.ihb$/;
const ensure=value=>{if(!value)throw Error('Upgrade guard');};
async function docker(...args){
  const result=await exec('docker',args,{cwd:root,timeout:300000,maxBuffer:1024*1024});
  return result.stdout.trim();
}
const compose=(...args)=>docker('compose','-f','compose.yaml','-f','compose.upgrade.yaml',...args);
async function inspect(){
  const cid=await compose('ps','-q','inboxharbor');
  ensure(/^[a-f0-9]{64}$/.test(cid));
  const info=JSON.parse(await docker('inspect','--format','{{json .}}',cid));
  ensure(info.State.Health?.Status==='healthy'&&hash.test(info.Image));
  ensure(info.Mounts.some(m=>m.Destination==='/data'&&m.Name==='inboxharbor-data'));
  const details=JSON.parse(await docker('exec',cid,'node','-e',
    "const db=new (require('node:sqlite').DatabaseSync)('/data/inboxharbor.db',{readOnly:true});console.log(JSON.stringify({version:require('./package.json').version,schema:db.prepare('SELECT max(version) n FROM schema_migrations').get().n,revision:process.env.INBOXHARBOR_REVISION}))"));
  return {...details,cid,id:info.Image};
}
async function verifyBackup(container,name){
  ensure(backup.test(name));
  await docker('exec',container.cid,'node','-e',
    "const dir='/data/online-backups',key=process.env.INBOXHARBOR_MASTER_KEY?require('./storage').decodeMasterKey(process.env.INBOXHARBOR_MASTER_KEY):require('fs').readFileSync('/data/inboxharbor.key');require('./snapshot').run({dir,key,file:dir+'/'+process.argv[1]}).catch(()=>process.exit(1))",name);
}
function atomic(file,value){
  const tmp=file+'.tmp';
  fs.writeFileSync(tmp,value,{mode:0o600,flush:true});
  fs.renameSync(tmp,file);
  const fd=fs.openSync(root,'r');
  try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
}
async function activate(ref,expected){
  ensure(/^inboxharbor:rollback-[a-f0-9]{64}$/.test(ref)||
    (ref.startsWith(image+'@')&&hash.test(ref.slice(image.length+1))));
  ensure(hash.test(expected.id));
  if(ref.startsWith('inboxharbor:'))ensure(ref==='inboxharbor:rollback-'+expected.id.slice(7));
  ensure(await docker('image','inspect','--format','{{.Id}}',ref)===expected.id);
  atomic(path.join(root,'compose.active.yaml'),JSON.stringify({services:{inboxharbor:{image:ref}}}));
  await docker('compose','-f','compose.yaml','-f','compose.upgrade.yaml','-f','compose.active.yaml',
    'up','-d','--no-build','--pull','never','--wait','--wait-timeout','120','inboxharbor');
  const live=await inspect();
  ensure(live.id===expected.id&&live.schema===expected.schema&&live.version===expected.version&&
    live.revision===expected.revision);
}
const operations={
  inspect,verifyBackup,activate,
  async release(old){
    return checkRelease({...old,publicKey:fs.readFileSync(path.join(root,'release-public.pem'),'utf8')});
  },
  async prepare(ref,old,rollback){
    await docker('pull',ref);
    const id=await docker('image','inspect','--format','{{.Id}}',ref);
    ensure(hash.test(id));
    await docker('tag',old.id,rollback);
    return id;
  }
};
async function recover(record,save,ops=operations){
  const {old,rollback}=record;
  save({...record,phase:'rollback'});
  try{
    await ops.activate(rollback,old);
    save({phase:'reverted'});
  }catch{save({...record,phase:'emergency'});}
}
async function upgrade(input,save,ops=operations){
  let record,reason='request';
  try{
    ensure(typeof input.digest==='string'&&typeof input.backup==='string'&&hash.test(input.digest)&&backup.test(input.backup));
    reason='instance';
    save({phase:'checking'});
    const old=await ops.inspect();
    ensure(old.schema===schema&&/^\d+\.\d+\.\d+$/.test(old.version)&&hash.test(old.id));
    reason='release';
    const release=await ops.release(old);
    ensure(release.state==='newer'&&release.signature?.status==='verified'&&
      release.signature.compatible&&release.signature.digest===input.digest);
    const rollback='inboxharbor:rollback-'+old.id.slice(7);
    const ref=image+'@'+input.digest;
    reason='image';
    save({phase:'pulling'});
    const id=await ops.prepare(ref,old,rollback);
    reason='backup';
    save({phase:'verifying'});
    await ops.verifyBackup(old,input.backup);
    reason='changed';
    ensure((await ops.inspect()).cid===old.cid);
    record={old,rollback,phase:'switching'};
    save(record);
    await ops.activate(ref,{id,version:release.tag.slice(1),revision:release.sha,schema});
    save({phase:'complete'});
  }catch{
    if(record)await recover(record,save,ops);
    else save({phase:'failed',reason});
  }
}
function start(){
  const read=()=>fs.existsSync(state)?JSON.parse(fs.readFileSync(state,'utf8')):{phase:'idle'};
  const save=data=>atomic(state,JSON.stringify({...data,at:Date.now()}));
  let busy=false;
  async function listen(){
    const previous=read();
    if(['switching','rollback'].includes(previous.phase))await recover(previous,save);
    else if(['checking','pulling','verifying'].includes(previous.phase))save({phase:'failed',reason:'interrupted'});
    fs.rmSync(socket,{force:true});
    const server=http.createServer((req,res)=>{
      const status=read();
      if(req.method==='GET'&&req.url==='/status')return res.end(JSON.stringify({phase:status.phase,at:status.at,reason:status.reason}));
      if(req.method!=='POST'||req.url!=='/install'||!(Number(req.headers['content-length'])<=512))return res.writeHead(400).end();
      let body='';
      req.on('data',chunk=>{body+=chunk;});
      req.on('end',()=>{
        if(busy||read().phase==='emergency')return res.writeHead(409).end();
        let input;
        try{input=JSON.parse(body);ensure(typeof input.digest==='string'&&typeof input.backup==='string'&&hash.test(input.digest)&&backup.test(input.backup));}
        catch{return res.writeHead(400).end();}
        busy=true;
        res.writeHead(202).end();
        upgrade(input,save).catch(()=>process.exit(1)).finally(()=>{busy=false;});
      });
    });
    server.listen(socket,()=>fs.chmodSync(socket,0o660));
  }
  listen().catch(()=>process.exit(1));
}
if(require.main===module)start();
module.exports={upgrade,recover,operations};

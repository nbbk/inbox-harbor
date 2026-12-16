'use strict';
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {pipeline}=require('node:stream/promises');
const {DatabaseSync,backup}=require('node:sqlite');
const {parentPort,workerData,isMainThread}=require('node:worker_threads');
const {fail}=require('./backup-diagnostics');

function cipher(header,key,open){
  if(header.toString('hex',0,4)!=='49484231'||key.length!==32)throw fail('verify','FORMAT','Invalid archive');
  const sub=crypto.hkdfSync('sha256',key,header.subarray(4,20),'InboxHarbor snapshot v1',32);
  const ctx=(open?crypto.createDecipheriv:crypto.createCipheriv)('aes-256-gcm',sub,header.subarray(20));
  ctx.setAAD(header);
  return ctx;
}
function space(dir,size){
  const stat=fs.statfsSync(dir);
  if(stat.bavail*stat.bsize<size+32*1024*1024)throw fail('prepare','SPACE','Insufficient space');
}
async function unpack(file,target,key,mark=()=>{}){
  mark('verify');
  const size=fs.lstatSync(file).size;
  if(size<=48||!fs.lstatSync(file).isFile())throw fail('verify','FORMAT','Invalid file');
  space(path.dirname(target),size);
  const header=Buffer.alloc(32),tag=Buffer.alloc(16);
  const fd=fs.openSync(file,'r');
  try{
    if(fs.readSync(fd,header,0,32,0)!==32||fs.readSync(fd,tag,0,16,size-16)!==16)throw fail('verify','FORMAT','Truncated');
  }finally{fs.closeSync(fd);}
  const decrypt=cipher(header,key,true);
  decrypt.setAuthTag(tag);
  await pipeline(fs.createReadStream(file,{start:32,end:size-17}),decrypt,
    fs.createWriteStream(target,{flags:'wx',mode:0o600}));
  mark('check');
  const db=new DatabaseSync(target,{readOnly:true});
  try{
    if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok'||db.prepare('PRAGMA foreign_key_check').get())throw fail('check','INTEGRITY','Invalid DB');
    return {...db.prepare('SELECT (SELECT count(*) FROM users) users,(SELECT count(*) FROM mail_accounts) accounts,(SELECT count(*) FROM mail_messages) messages').get()};
  }finally{db.close();}
}
function sanitize(target){

    const db=new DatabaseSync(target);
    try{
      if(db.prepare('PRAGMA journal_mode=DELETE').get().journal_mode!=='delete')throw fail('sanitize','INTEGRITY','Journal active');
      db.exec("PRAGMA foreign_keys=ON;BEGIN;DELETE FROM sessions;DELETE FROM invitations;DELETE FROM share_links;DELETE FROM recovery_codes;DELETE FROM instance_settings WHERE key IN ('backup_schedule','backup_dav','trash_retention_v1');COMMIT;");
      require('./scheduled-send').suspendOutbox(db);
      return counts(db);
    }finally{db.close();}
}
function ownerAccess(db,key){
  const {Storage}=require('./storage');
  const owner=db.prepare("SELECT id FROM users WHERE role='owner' AND enabled=1").get();
  if(!owner)return null;
  const row=db.prepare("SELECT value FROM instance_settings WHERE key=?").get("user:"+owner.id+":totp");
  if(!row)return {id:owner.id,secret:null};
  try{
    const data=Storage.prototype.decrypt.call({key},row.value);
    if(data.id!==owner.id||!Number.isSafeInteger(data.last)||typeof data.secret!=="string"||
        Buffer.from(data.secret,"base64").length!==20||Buffer.from(data.secret,"base64").toString("base64")!==data.secret)throw Error();
    return {id:owner.id,secret:data.secret};
  }catch{return {invalid:true};}
}
function compareAccess(current,backup){
  if(!backup)return "missing";
  if(backup.invalid)return "invalid";
  if(!current||current.invalid||backup.id!==current.id)return "different-owner";
  if(backup.secret!==current.secret)return backup.secret?"changed":"removed";
  return backup.secret?"same":"none";
}
function counts(db){
  const outbox=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='scheduled_mail'").get();
  return {...db.prepare(`SELECT
    (SELECT max(version) FROM schema_migrations) AS schemaVersion,
    (SELECT count(*) FROM users) AS users,
    (SELECT count(*) FROM users WHERE enabled=1 AND role='owner') AS owners,
    (SELECT count(*) FROM users u JOIN instance_settings i ON i.key='user:'||u.id||':totp') AS totp,
    (SELECT count(*) FROM users u JOIN instance_settings i ON i.key='user:'||u.id||':totp' WHERE u.enabled=1 AND u.role='owner') AS ownerTotp,
    ${outbox?"(SELECT count(*) FROM scheduled_mail WHERE state IN ('pending','sending'))":"0"} AS scheduled,
    ${outbox?"(SELECT count(*) FROM scheduled_mail WHERE state='uncertain')":"0"} AS uncertain,
    (SELECT count(*) FROM mail_accounts) AS accounts,
    (SELECT count(*) FROM mail_messages) AS messages,
    (SELECT count(*) FROM notification_channels) AS channels,
    (SELECT count(*) FROM sessions) AS sessions,
    (SELECT count(*) FROM invitations) AS invitations,
    (SELECT count(*) FROM share_links) AS shares,
    (SELECT count(*) FROM recovery_codes) AS codes,
    (SELECT count(*) FROM instance_settings WHERE key='backup_schedule') AS schedules,
    (SELECT count(*) FROM instance_settings WHERE key='backup_dav' AND value!='') AS dav`).get()};
}
// Native SQLite may retry a busy step internally without rejecting backup().
function progressGuard(clock=()=>performance.now()){
  let best=Infinity,last=clock();
  return ({remainingPages})=>{
    const now=clock();
    if(remainingPages<best){best=remainingPages;last=now;}
    else if(now-last>=10000)throw Object.assign(Error('Snapshot stalled'),{code:'SQLITE_BUSY'});
  };
}
async function run({dir,file,key,source,preview},mark=()=>{}){
  mark('prepare');
  const tmp=fs.mkdtempSync(path.join(dir,'.stage-'));
  try{
    const check=path.join(tmp,'check.db');
    if(preview){
      await unpack(file,check,key,mark);
      mark('preview');
      const before=new DatabaseSync(check,{readOnly:true});
      let summary,access;
      try{summary=counts(before);access=ownerAccess(before,key);}finally{before.close();}
      const restored=sanitize(check);
      const live=new DatabaseSync(preview,{readOnly:true});
      try{live.exec('PRAGMA busy_timeout=3000;BEGIN');
        const current=counts(live);
        const ownerCheck=compareAccess(ownerAccess(live,key),access);
        return {summary,restored,current,ownerCheck};}finally{live.close();}
    }
    if(!source)return await unpack(file,check,key,mark);
    const plain=path.join(tmp,'snapshot.db'),out=path.join(tmp,'encrypted');
    mark('snapshot');
    for(let attempt=0;attempt<3;attempt++){
      const target=path.join(tmp,'copy-'+attempt);
      try{
        const db=new DatabaseSync(source,{readOnly:true});
        try{
          db.exec('PRAGMA busy_timeout=3000');
          space(dir,2*db.prepare('PRAGMA page_size').get().page_size*db.prepare('PRAGMA page_count').get().page_count);
          await backup(db,target,{rate:128,progress:progressGuard()});
        }finally{db.close();}
        fs.renameSync(target,plain);
        break;
      }catch(error){
        if(attempt===2||require('./backup-diagnostics').classify(error,'snapshot')!=='BUSY')throw error;
        fs.rmSync(target,{force:true});
        await new Promise(resolve=>setTimeout(resolve,150*(attempt+1)));
      }
    }
    mark('encrypt');
    const header=Buffer.concat([Buffer.from('IHB1'),crypto.randomBytes(28)]);
    const encrypt=cipher(header,key,false);
    fs.writeFileSync(out,header,{flag:'wx',mode:0o600});
    await pipeline(fs.createReadStream(plain),encrypt,fs.createWriteStream(out,{flags:'a'}));
    fs.appendFileSync(out,encrypt.getAuthTag(),{flush:true});
    fs.unlinkSync(plain);
    const summary=await unpack(out,check,key,mark);
    mark('publish');
    fs.renameSync(out,file);
    if(process.platform!=='win32'){
      const fd=fs.openSync(dir,'r');
      try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    }
    return summary;
  }finally{
    try{fs.rmSync(tmp,{recursive:true,force:true});}
    catch(error){mark('cleanup');throw error;}
  }
}
async function restore(file,dir,key){
  fs.mkdirSync(dir,{mode:0o700});
  try{
    const target=path.join(dir,'.restore-'+crypto.randomUUID());
    await unpack(file,target,key);
    const summary=sanitize(target);
    fs.renameSync(target,path.join(dir,'inboxharbor.db'));
    return summary;
  }catch(e){fs.rmSync(dir,{recursive:true,force:true});throw e;}
}
if(!isMainThread&&workerData?.snapshotJob){
  let stage='worker';
  run(workerData,value=>{stage=value;}).then(summary=>parentPort.postMessage({summary})).catch(error=>{
    const at=error.diagStage||stage;
    parentPort.postMessage({stage:at,code:require('./backup-diagnostics').classify(error,at)});
    process.exitCode=1;
  });
}else if(require.main===module){
  const [file,dir,keyPath]=process.argv.slice(2);
  Promise.resolve().then(()=>restore(file,dir,keyPath?fs.readFileSync(keyPath):require('./storage').decodeMasterKey(process.env.INBOXHARBOR_MASTER_KEY)))
    .then(console.log).catch(()=>{console.error('恢复失败，请检查备份、原主密钥、磁盘空间和目标目录（必须不存在）');process.exitCode=1;});
}
module.exports={restore,run,progressGuard};

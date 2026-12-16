'use strict';
const fs=require('node:fs'),path=require('node:path');
const {randomBytes}=require('node:crypto');
const {Worker}=require('node:worker_threads');
const {classify,describe,recent}=require('./backup-diagnostics');
const {meta}=require('./settings-meta');
const {verifyPassword}=require('./auth');
const snapshotRestore=require('./snapshot-restore');
const pattern=/^(manual|auto)-(\d{13})-[a-f0-9]{24}\.ihb$/;
function registerBackups(app,storage,auth){
  const url='/api/v1/system/backups',dir=path.join(storage.directory,'online-backups');
  const dav=require("./backup-dav").service(storage,auth);
  let active,timer,stopped=false,retryAt=0;
  const defaults={intervalHours:0,keep:7};
  const valid=v=>[0,6,12,24,168].includes(v?.intervalHours)&&Number.isInteger(v.keep)&&v.keep>=1&&v.keep<=30;
  const values=({intervalHours,keep})=>({intervalHours,keep});
  function readSchedule(){
    const raw=auth.setting('backup_schedule');
    const data=raw?JSON.parse(raw):defaults;
    const revision=data.revision??0;
    if(!valid(data)||!Number.isSafeInteger(revision)||revision<0)throw Error('Invalid backup schedule');
    const updatedAt=Number.isSafeInteger(data.updatedAt)?data.updatedAt:null;
    return {settings:values(data),policy:{revision,defaults,source:raw?'site':'default',
      updatedAt,
      previous:valid(data.previous)?values(data.previous):null,
      meta:meta({source:raw?'site':'default',defaults,updatedAt,effect:'next-cycle',effectiveAt:updatedAt})}};
  }
  const settings=()=>readSchedule().settings;
  function ensure(){
    fs.mkdirSync(dir,{recursive:true,mode:0o700});
    const stat=fs.lstatSync(dir);
    if(!stat.isDirectory()||(process.platform!=='win32'&&(stat.mode&0o077)))throw Error('Unsafe directory');
  }
  function list(){
    ensure();
    return fs.readdirSync(dir).filter(id=>pattern.test(id)).flatMap(id=>{
      const stat=fs.lstatSync(path.join(dir,id));
      return stat.isFile()&&stat.nlink===1?[{id,bytes:stat.size,created:Number(pattern.exec(id)[2])}]:[];
    }).sort((a,b)=>b.created-a.created);
  }
  function recordFailure(actor,action,id,detail){
    const {stage,code}=detail;
    console.warn('Backup failed',action,stage,code);
    try{auth.audit(actor,action+'.failed','instance',id,{stage,code});}
    catch{console.warn('Backup audit unavailable');}
    return Object.assign(Error(detail.message),{detail});
  }
  function job(actor,kind,existing){
    let stage='prepare',published=false;
    const id=existing||kind+'-'+Date.now()+'-'+randomBytes(12).toString('hex')+'.ihb';
    const action='backup.'+kind;
    active=new Promise((resolve,reject)=>{
      ensure();
      stage='worker';
      const worker=new Worker(require.resolve('./snapshot'),{workerData:{
        snapshotJob:true,preview:kind==='preview'?storage.dbPath:null,dir,file:path.join(dir,id),key:storage.key,source:existing?null:storage.dbPath
      }});
      let result;
      worker.once('message',data=>{result=data;});
      worker.once('error',()=>{result=null;});
      worker.once('exit',code=>{
        if(!code&&result?.summary)return resolve(result.summary);
        reject(Object.assign(Error('Backup failed'),
          {workerReport:result?.stage?describe(result.stage,result.code):describe('worker','WORKER')}));
      });
    }).then(async summary=>{
      published=kind==='manual'||kind==='auto';
      let remoteFailed=false;
      stage='upload';
      if(kind==='upload')await dav.upload(actor,path.join(dir,id),id,false);
      if(kind==='auto'){
        try{await dav.upload(actor,path.join(dir,id),id,true);}
        catch{remoteFailed=true;}
      }
      if(kind==='auto'){
        stage='rotate';
        const {keep}=settings();
        if(Number.isInteger(keep)&&keep>=1&&keep<=30){
          for(const old of list().filter(x=>x.id.startsWith('auto-')&&x.id!==id).slice(keep-1))
            fs.unlinkSync(path.join(dir,old.id));
        }
      }
      stage='audit';
      if(remoteFailed){
        auth.audit(actor,'backup.auto.local','instance',id);
        stage='upload';
        throw Error('Remote verification failed');
      }
      auth.audit(actor,action,'instance',id);
      return kind==='preview'?{success:true,id,...summary}:{success:true,id,summary};
    }).catch(error=>{
      const report=error.workerReport;
      const failure=recordFailure(actor,action,id,report?describe(report.stage,report.code):describe(stage,classify(error,stage)));
      if(published&&stage==='audit')failure.detail={...failure.detail,publishedId:id,
        message:'加密包已生成并校验，但审计写入失败。请核对备份列表和数据库状态，勿重复提交。'};
      throw failure;
    }).finally(()=>{active=null;});
    return active;
  }
  function route(fn){
    return async(req,res)=>{
      res.set('Cache-Control','private, no-store');
      if(req.user?.role!=='owner')return res.status(403).json({message:'仅限 Owner'});
      if(stopped||active&&req.method!=='GET')return res.status(409).json({message:'任务进行中，请稍后重试'});
      try{
        if(req.params.id&&!req.path.includes('/webdav/remote/')&&!list().some(x=>x.id===req.params.id))
          return res.status(404).json({message:'备份不存在'});
        await fn(req,res);
      }catch(error){
        if(!res.headersSent)res.status(500).json(error.detail||describe('prepare',classify(error,'prepare')));
      }
    };
  }
  app.get(url+'/webdav',route((req,res)=>res.json(dav.view())));
  app.put(url+'/webdav',route((req,res)=>{
    try{res.json(dav.save(req.body||{},req.user));}
    catch{res.status(400).json({message:'请填写 HTTPS 公网域名目录、用户名和应用密码，仅支持 443 端口'});}
  }));
  app.delete(url+'/webdav',route((req,res)=>res.json(dav.save(null,req.user))));
  app.post(url+'/:id/upload',route(async(req,res)=>{
    if(!dav.view().configured)return res.status(400).json({message:'请先配置 WebDAV'});
    try{res.json(await job(req.user,'upload',req.params.id));}
    catch(error){res.status(502).json(error.detail||describe('upload','DAV'));}
  }));
  app.get(url+'/webdav/remote',route(async(req,res)=>{
    if(!dav.view().configured)return res.status(400).json({message:'请先配置 WebDAV'});
    try{res.json({success:true,...await dav.list(req.user)});}
    catch(error){res.status(502).json(describe(error.diagStage||'list',classify(error,error.diagStage||'list')));}
  }));
  app.post(url+'/webdav/remote/:id/download',route(async(req,res)=>{
    if(!dav.view().configured)return res.status(400).json({message:'请先配置 WebDAV'});
    try{
      const download=await dav.download(req.user,req.params.id,dir);
      const verified=await job(req.user,'verify',req.params.id);
      res.json({success:true,download,summary:verified.summary});
    }catch(error){
      res.status(502).json(error.detail||describe(error.diagStage||'download',classify(error,error.diagStage||'download')));
    }
  }));
  async function stageRestore(req,res,id){
    if(req.body?.confirm!==true)
      return res.status(400).json({message:'恢复会在重启时替换当前数据库，请确认后再暂存。'});
    const owner=storage.db.prepare("SELECT * FROM users WHERE id=? AND role='owner' AND enabled=1").get(req.user.id);
    if(!owner||!(await verifyPassword(req.body.currentPassword,owner.password_hash)))
      return res.status(403).json({message:'当前密码错误'});
    if(snapshotRestore.pendingState(storage.directory))
      return res.status(409).json({message:'已有暂存恢复等待重启，请先取消或重启应用。'});
    try{
      const preview=await job(req.user,'preview',id);
      const preRestore=await job(req.user,'manual');
      const pending=snapshotRestore.stagePendingRestore(storage.directory,path.join(dir,id),id,req.user.id);
      auth.audit(req.user,'backup.restore.staged','instance',id,{preRestoreBackupId:preRestore.id});
      res.json({success:true,staged:true,restartRequired:true,pending,
        preview:{summary:preview.summary,restored:preview.restored,ownerCheck:preview.ownerCheck},
        preRestoreBackupId:preRestore.id,
        message:'恢复已暂存：重启服务后将替换当前数据库。恢复后会话、邀请、分享链接与 WebDAV 配置会被清除，需重新登录并重新配置。'});
    }catch(error){
      try{auth.audit(req.user,'backup.restore.failed','instance',id,
        {stage:error.diagStage||'restore',code:classify(error,error.diagStage||'restore')});}catch{}
      res.status(502).json(error.detail||describe(error.diagStage||'restore',classify(error,error.diagStage||'restore')));
    }
  }
  app.post(url+'/webdav/remote/:id/restore',route(async(req,res)=>{
    if(!dav.view().configured)return res.status(400).json({message:'请先配置 WebDAV'});
    try{await dav.download(req.user,req.params.id,dir);}
    catch(error){return res.status(502).json(describe(error.diagStage||'download',classify(error,error.diagStage||'download')));}
    await stageRestore(req,res,req.params.id);
  }));
  app.post(url+'/:id/restore',route(async(req,res)=>stageRestore(req,res,req.params.id)));
  app.get(url+'/restore/pending',route((req,res)=>
    res.json({success:true,pending:snapshotRestore.pendingState(storage.directory)})));
  app.delete(url+'/restore/pending',route((req,res)=>{
    const cancelled=snapshotRestore.cancelPendingRestore(storage.directory);
    if(cancelled)auth.audit(req.user,'backup.restore.cancelled','instance',null);
    res.json({success:true,cancelled});
  }));
  // Display the same eligibility times used by the scheduler. A busy worker can delay a tick.
  function plan(items,config,now){
    const latest=items.find(x=>x.id.startsWith('auto-'));
    const lastAt=latest?.created??null;
    const nextAt=config.intervalHours
      ? Math.max(retryAt,latest?lastAt+config.intervalHours*3600000:now) : null;
    let remote;
    try{remote=dav.automaticState(latest?.id);}
    catch{remote={state:'unavailable'};}
    const pendingAt=remote.state==='pending'?Math.max(retryAt,remote.after):null;
    const uploadAt=pendingAt!==null && nextAt!==null && Math.max(now,pendingAt)<nextAt ? pendingAt : null;
    return {lastAt,nextAt,uploadAt,remote:remote.state,verifiedAt:remote.at??null,asOf:now};
  }
  app.get(url,route((req,res)=>{
    const items=list(),{settings:config,policy}=readSchedule();
    res.json({success:true,items,settings:config,policy,busy:!!active,failures:recent(storage.db),schedule:plan(items,config,Date.now())});
  }));
  app.put(url,route((req,res)=>{
    const input=req.body||{}, {action='save',revision}=input;
    if(!['save','reset','undo'].includes(action)||(action==='save'&&!valid(input)))
      return res.status(400).json({message:'操作、间隔或保留份数无效'});
    const db=storage.db;
    db.exec('BEGIN IMMEDIATE');
    let result;
    try{
      const before=readSchedule();
      if(revision!==before.policy.revision || (action==='undo'&&!before.policy.previous)){
        db.exec('ROLLBACK');
        return res.status(409).json({code:'SCHEDULE_CHANGED',message:'备份计划已变更，请重新读取后再操作。'});
      }
      const next=action==='reset'?defaults:action==='undo'?before.policy.previous:values(input);
      if(action!=='undo'&&next.intervalHours===before.settings.intervalHours&&next.keep===before.settings.keep){
        db.exec('ROLLBACK');
        return res.json({success:true,...before});
      }
      const record={...next,revision:revision+1,updatedAt:Date.now(),
        previous:action==='undo'?null:before.settings};
      auth.setSetting('backup_schedule',JSON.stringify(record));
      auth.audit(req.user,'backup.schedule','instance',null,{...next,action,revision:record.revision});
      result=readSchedule();
      db.exec('COMMIT');
    }catch(error){
      db.exec('ROLLBACK');
      throw error;
    }
    retryAt=0;
    res.json({success:true,...result});
  }));
  app.post(url,route(async(req,res)=>res.json(await job(req.user,'manual'))));
  app.post(url+'/:id/preview',route(async(req,res)=>res.json(await job(req.user,'preview',req.params.id))));
  app.post(url+'/:id/verify',route(async(req,res)=>res.json(await job(req.user,'verify',req.params.id))));
  app.get(url+'/:id/download',route((req,res)=>{
    const id=req.params.id;
    auth.audit(req.user,'backup.download','instance',id);
    res.download(path.resolve(dir,id),id,{cacheControl:false,dotfiles:'allow'},err=>{
      if(err&&!res.headersSent)res.status(500).end();
    });
  }));
  async function tick(){
    if(stopped||active||Date.now()<retryAt)return;
    try{
      const config=settings();
      if(!config.intervalHours)return;
      const items=list(),now=Date.now();
      const {nextAt,uploadAt}=plan(items,config,now);
      if(nextAt<=now)await job('system','auto');
      else if(uploadAt!==null && uploadAt<=now){
        const last=items.find(x=>x.id.startsWith('auto-'));
        await job('system','upload',last.id);
      }
    }catch(error){
      if(!error.detail)recordFailure('system','backup.auto',null,describe('schedule',classify(error,'schedule')));
      retryAt=Date.now()+900000;
      console.warn('自动备份未完成，15 分钟后重试');
    }
  }
  return {beforeUpgrade(actor){
    if(stopped||active)throw Error('Busy');
    return job(actor,'manual');
  },retry(actor,kind,id){
    if(stopped||active)throw Object.assign(Error('Busy'),{code:'TASK_BUSY'});
    if(kind==='upload')return job(actor,'upload',id);
    return job(actor,'manual');
  },davPending:()=>dav.pending(),busy:()=>!!active,tick,start(){timer=setInterval(tick,60000).unref();},stop(){stopped=true;clearInterval(timer);return active?.catch(()=>{});}};
}
module.exports={registerBackups};

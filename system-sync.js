"use strict";
const defaults=Object.freeze({enabled:true,concurrency:5,minSeconds:30,maxRetrySeconds:3600});
const key="system_sync_v1";
function valid(v){
  const within=(n,min,max)=>Number.isInteger(n)&&n>=min&&n<=max;
  return v && Object.keys(v).every(k=>Object.hasOwn(defaults,k)) &&
    typeof v.enabled==="boolean" && within(v.concurrency,1,15) &&
    within(v.minSeconds,30,3600) && within(v.maxRetrySeconds,v.minSeconds,86400);
}
function schedule(account,settings,idleMaxSeconds,result){
  const base=Math.max(settings.minSeconds,Number(account.pollIntervalSeconds)||60);
  const empty=idleMaxSeconds>base&&account.syncStatus==="idle"&&!account.syncFailures&&
    result?.mails?.length===0&&!result.bootstrap&&result.complete!==false;
  account.emptyPolls=empty?Math.min(6,Math.max(0,Number(account.emptyPolls)||0)+1):0;
  const factor=account.emptyPolls>=6?4:account.emptyPolls>=3?2:1;
  const delay=factor>1?Math.min(idleMaxSeconds,base*factor):delaySeconds(account,settings);
  account.idleDelaySeconds=factor>1?delay:0;
  account.nextSyncAt=new Date(Date.now()+1000*delay).toISOString();
}
function delaySeconds(account,settings){
  const base=Math.max(settings.minSeconds, Number(account.pollIntervalSeconds)||60);
  const failures=Math.max(0,Math.min(12,Number(account.syncFailures)||0));
  return Math.min(Math.max(base,settings.maxRetrySeconds),base*2**failures);
}
async function runBatch(jobs,limit,run,report,metrics){
  let index=0;
  async function worker(){
    while(index<jobs.length){
      const job=jobs[index++];
      metrics.active++;
      try{
        const result=await run(job);
        if(result.stale||result.account?.syncStatus==="failed")report.failed++;
        else report.finished++;
      }catch{report.failed++;}
      finally{metrics.active--;}
    }
  }
  await Promise.all(Array.from({length:Math.min(limit,jobs.length)},worker));
}
function registerSync(app,auth){
  function read(){
    const raw=auth.setting(key);
    if(!raw)return {values:defaults,revision:0,source:"default"};
    const data=JSON.parse(raw);
    if(!valid(data.values)||!Number.isSafeInteger(data.revision))throw Error("无效同步配置");
    return data;
  }
  // Keep the v1 settings JSON readable by older versions after rollback.
  const idleKey="system_sync_idle_v1";
  function idleFor(revision){
    const saved=JSON.parse(auth.setting(idleKey,"null")||"null");
    return saved?.revision===revision?saved:{limit:0,previous:0};
  }
  let current=read(),idle=idleFor(current.revision);
  const metrics={running:false,active:0,last:null};
  function output(){
    const {values,source,revision,updatedAt,previous}=current;
    return {success:true,imapIdleEnabled:idle.watch===true,idleMaxSeconds:idle.limit,defaults,values,source,revision,updatedAt,canUndo:!!previous,metrics};
  }
  function owner(req,res,next){
    res.set("Cache-Control","no-store");
    if(req.user?.role!=="owner")return res.status(403).json({success:false,message:"仅站点所有者可管理全站同步"});
    next();
  }
  app.get("/api/v1/system/sync",owner,(req,res)=>res.json(output()));
  app.put("/api/v1/system/sync",owner,(req,res)=>{
    const {action,revision,values,idleMaxSeconds,imapIdleEnabled}=req.body||{};
    if(action==="save"&&imapIdleEnabled!==undefined&&typeof imapIdleEnabled!=="boolean")
      return res.status(400).json({message:"请检查 IMAP IDLE 开关"});
    if(action==="save"&&idleMaxSeconds!==undefined&&idleMaxSeconds!==0&&
      (!Number.isInteger(idleMaxSeconds)||idleMaxSeconds<values?.minSeconds||idleMaxSeconds>3600))
      return res.status(400).json({message:"空闲上限须为 0 或介于最短同步间隔和 3600 秒之间"});
    if(!["reset","undo","save"].includes(action)||(action==="save"&&!valid(values)))
      return res.status(400).json({success:false,message:"参数无效，重试上限不能小于最短同步间隔。"});
    auth.db.exec("BEGIN IMMEDIATE");
    try{
      const before=read();
      if(revision!==before.revision||(action==="undo"&&!before.previous)){
        auth.db.exec("ROLLBACK");
        return res.status(409).json({success:false,message:"设置已变化，请重新读取后再操作。"});
      }
      const next=action==="undo"?before.previous:{values:action==="reset"?defaults:values,source:action==="reset"?"default":"owner"};
      const saved={...next,revision:revision+1,updatedAt:new Date().toISOString(),
        previous:action==="undo"?null:{values:before.values,source:before.source}};
      const prior=idleFor(before.revision);
      const nextIdle={revision:saved.revision,limit:action==="undo"?prior.previous:action==="reset"?0:(idleMaxSeconds??prior.limit),previous:action==="undo"?0:prior.limit};
      nextIdle.watch=action==="undo"?prior.previousWatch===true:action==="reset"?false:(imapIdleEnabled??prior.watch===true);
      nextIdle.previousWatch=prior.watch===true;
      auth.setSetting(idleKey,JSON.stringify(nextIdle));
      auth.setSetting(key,JSON.stringify(saved));
      auth.audit(req.user,"sync.settings."+action,"instance",null,{revision:saved.revision,values:saved.values,imapIdleEnabled:nextIdle.watch,idleMaxSeconds:nextIdle.limit});
      auth.db.exec("COMMIT");
      current=saved;idle=nextIdle;
    }catch{
      auth.db.exec("ROLLBACK");
      return res.status(500).json({success:false,message:"保存失败，未更改同步设置。"});
    }
    res.json(output());
  });
  return {watching:()=>current.values.enabled&&idle.watch===true,settings:()=>current.values,idleLimit:()=>idle.limit,metrics};
}

async function poll(control,{list,sync,notify,retry,wake}){
  const {metrics}=control;
  if(metrics.running)return;
  metrics.running=true;
  const started=Date.now(),settings=control.settings();
  const report={startedAt:new Date(started).toISOString(),enabled:settings.enabled,total:0,finished:0,failed:0,issues:[]};
  try{
    if(settings.enabled){
      const jobs=list().filter(({account:a})=>!a.needsSetup&&a.readEnabled!==false&&a.syncEnabled!==false&&
        (!a.nextSyncAt||Date.parse(a.nextSyncAt)<=started||wake?.(a)));
      report.total=jobs.length;
      const events=[];
      await runBatch(jobs,settings.concurrency,async({userId,account})=>{
        const result=await sync(userId,account.id);
        for(const mail of result.notifiableMails)events.push({userId,mail});
        return result;
      },report,metrics);
      if(events.length)try{await notify(events);}catch{report.issues.push("notify");}
    }
  }catch{report.issues.push("scan");}
  try{await retry();}catch{report.issues.push("retry");}
  finally{
    report.durationMs=Date.now()-started;
    if(report.total||report.issues.length)metrics.last=report;
    metrics.checkedAt=new Date().toISOString();
    metrics.running=false;
  }
}
module.exports={schedule,registerSync,delaySeconds,poll,defaults};

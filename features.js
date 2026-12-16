"use strict";
const {meta}=require("./settings-meta");
const defaults=Object.freeze({automation:true,lookupApi:true,scheduledSend:true,profileExport:true,downloads:true,sending:true,sharing:true,notifications:true,invitations:true,selfDelete:true,csvImport:true,google:true,microsoft:true,imap:true});
const valid=v=>v&&typeof v==="object"&&!Array.isArray(v)&&Object.keys(v).length===Object.keys(defaults).length&&Object.keys(defaults).every(k=>typeof v[k]==="boolean");
function registerFeatures(app,auth){
  const key="site_features_v1";
  const read=()=>{
    const raw=auth.setting(key);
    if(!raw)return {revision:0,values:defaults};
    const parsed=JSON.parse(raw);
    // Keep the original v1 values shape on disk so earlier releases can boot.
    parsed.values={automation:parsed.automation??true,lookupApi:parsed.lookupApi??true,scheduledSend:parsed.scheduledSend??true,profileExport:parsed.profileExport??true,downloads:parsed.downloads??true,...parsed.values};
    if(parsed.previous)parsed.previous={automation:parsed.previousAutomation??true,lookupApi:parsed.previousLookupApi??true,scheduledSend:parsed.previousScheduledSend??true,profileExport:parsed.previousProfileExport??true,downloads:parsed.previousDownloads??true,...parsed.previous};
    if(parsed.previous&&!valid(parsed.previous))parsed.previous=null;
    if(!valid(parsed.values)||!Number.isSafeInteger(parsed.revision))throw Error("功能开关配置异常");
    return parsed;
  };
  let current=read(),scheduleEpoch=0;
  const enabled=name=>current.values[name]===true&&(name!=="scheduledSend"||current.values.automation);
  const automaticNotifications=()=>enabled("automation")&&enabled("notifications");
  const guard=name=>(req,res,next)=>enabled(name)?next():res.status(403).json({success:false,message:"站点所有者已暂停此功能，请联系站点管理员。"});
  const post=(route,name)=>app.post(route,guard(name));
  post("/api/auth/invitations","invitations");
  post("/api/auth/invitations/accept","invitations");
  app.delete("/api/auth/me",guard("selfDelete"));
  post("/api/mails/send","sending");
  post("/api/v1/outbox","scheduledSend");
  post("/api/v1/outbox","sending");
  post("/api/accounts/send-test-mail","sending");
  post("/api/mails/:id/share-links","sharing");
  app.get("/shared/mail/:token",(req,res,next)=>enabled("sharing")?next():res.status(404).set("Cache-Control","no-store").send("Not found"));
  post("/api/v1/notifications/:type/test","notifications");
  post("/api/accounts/export-profiles","profileExport");
  post("/api/accounts/csv","csvImport");
  post("/api/accounts/imap","imap");
  function owner(req,res,next){
    res.set("Cache-Control","no-store");
    if(req.user?.role!=="owner")return res.status(403).json({success:false,message:"仅 Owner 可管理站点功能"});
    next();
  }
  const output=()=>({success:true,values:current.values,defaults,revision:current.revision,previous:current.previous||null,canUndo:!!current.previous,updatedAt:current.updatedAt||null,
    source:current.revision?'site':'default',
    meta:meta({source:current.revision?'site':'default',defaults,updatedAt:current.updatedAt||null})});
  app.get("/api/v1/system/features",owner,(req,res)=>res.json(output()));
  app.put("/api/v1/system/features",owner,(req,res)=>{
    const {action="save",values:input,revision}=req.body||{};
    const values=input&&typeof input==="object"&&!Array.isArray(input)?{automation:current.values.automation,lookupApi:current.values.lookupApi,scheduledSend:current.values.scheduledSend,profileExport:current.values.profileExport,...input}:input;
    if(!["save","reset","undo"].includes(action)||(action==="save"&&!valid(values)))
      return res.status(400).json({success:false,message:"请提交完整且有效的开关设置。"});
    auth.db.exec("BEGIN IMMEDIATE");
    try{
      const before=read();
      if(before.revision!==revision||(action==="undo"&&!before.previous)){
        auth.db.exec("ROLLBACK");
        return res.status(409).json({success:false,message:"设置已更新，请重新读取。"});
      }
      const next=action==="undo"?before.previous:action==="reset"?defaults:values;
      const record={values:next,revision:revision+1,updatedAt:new Date().toISOString(),previous:action==="undo"?null:before.values};
      const {automation,lookupApi,scheduledSend,profileExport,downloads,...valuesV1}=next;
      const {automation:previousAutomation,lookupApi:previousLookupApi,scheduledSend:previousScheduledSend,profileExport:previousProfileExport,downloads:previousDownloads,...previousV1}=before.values;
      auth.setSetting(key,JSON.stringify({...record,automation,previousAutomation,lookupApi,previousLookupApi,scheduledSend,previousScheduledSend,profileExport,previousProfileExport,downloads,previousDownloads,values:valuesV1,previous:record.previous?previousV1:null}));
      const suspend=!next.automation||!next.scheduledSend||!next.sending;
      const blocked=suspend?auth.db.prepare("UPDATE scheduled_mail SET state='blocked' WHERE state='pending'").run().changes:0;
      auth.audit(req.user,"features."+action,"instance",null,{revision:record.revision,values:next,blocked});
      auth.db.exec("COMMIT");
      if(suspend)scheduleEpoch++;
      current=record;
    }catch{
      auth.db.exec("ROLLBACK");
      return res.status(500).json({success:false,message:"保存未完成。"});
    }
    res.json(output());
  });
  return {enabled,automaticNotifications,scheduleEpoch:()=>scheduleEpoch,values:()=>current.values};
}
module.exports={registerFeatures};

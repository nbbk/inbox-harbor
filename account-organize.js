"use strict";
const {UserRepository}=require("./repository");
const limits={groupName:40,remark:120};
function clean(value,max){
  if(typeof value!=="string" || /[\u0000-\u001f\u007f]/.test(value) || [...value].length>max) throw Error();
  return value.trim();
}
function normalize(body){
  const {ids,changes}=body;
  if(!Array.isArray(ids)||!ids.length||ids.length>100||new Set(ids).size!==ids.length||
    ids.some(id=>typeof id!=="string"||!id.trim()||id.length>100)) throw Error();
  if(!changes||typeof changes!=="object"||Array.isArray(changes)||!Object.keys(changes).length) throw Error();
  const patch={};
  for(const [key,value] of Object.entries(changes)){
    if(Object.hasOwn(limits,key)) patch[key]=clean(value,limits[key]);
    else if(key==="tags"&&Array.isArray(value)&&value.length<=10)
      patch.tags=[...new Set(value.map(v=>clean(v,24)).filter(Boolean))];
    else if(key==="sortOrder"&&Number.isInteger(value)&&value>=0&&value<=9999) patch.sortOrder=value;
    else if(["pinned","syncEnabled","notificationsEnabled"].includes(key)&&typeof value==="boolean") patch[key]=value;
    else throw Error();
  }
  return {ids,patch};
}
function withOrganization(storage,userId,accounts){
  const rows=storage.db.prepare("SELECT account_id,payload FROM account_organization WHERE user_id=?").all(userId);
  const settings=new Map(rows.map(row=>[row.account_id,storage.decrypt(row.payload)]));
  return accounts.map(account=>({...account,...settings.get(account.id)}));
}
function muted(storage,user,account){
  if(!account)return false;
  const row=storage.db.prepare("SELECT payload FROM account_organization WHERE user_id=? AND account_id=?").get(user,account);
  return !!row&&storage.decrypt(row.payload).notificationsEnabled===false;
}
function cancelQueued(db,user,ids){
  const selected=new Set(ids);
  const write=db.prepare("UPDATE notification_deliveries SET status=? WHERE user_id=? AND id=?");
  const rows=db.prepare("SELECT d.id,d.status,m.account_id FROM notification_deliveries d JOIN mail_messages m ON m.id=d.message_id AND m.user_id=d.user_id WHERE d.user_id=?").all(user);
  for(const row of rows){
    if(!selected.has(row.account_id))continue;
    let meta;
    try{meta=JSON.parse(row.status);}catch{continue;}
    if(meta?.state==="sending")meta.cancelRetry=true;
    else if(meta?.state==="pending"||(meta?.state==="failed"&&meta.attempts<3)){
      Object.assign(meta,{state:"skipped",deferredReason:null,skippedReason:"account_muted",nextRetryAt:null,updatedAt:new Date().toISOString()});
    }else continue;
    write.run(JSON.stringify(meta),user,row.id);
  }
}
function registerOrganize(app,storage,auth){
  storage.db.exec(`CREATE TABLE IF NOT EXISTS account_organization(
    user_id TEXT NOT NULL, account_id TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY(user_id,account_id),
    FOREIGN KEY(account_id,user_id) REFERENCES mail_accounts(id,user_id) ON DELETE CASCADE
  )`);
  app.post("/api/accounts/export-profiles",(req,res)=>{
    res.set("Cache-Control","private, no-store");
    const ids=req.body?.ids;
    if(!Array.isArray(ids)||!ids.length||ids.length>100||new Set(ids).size!==ids.length||
       ids.some(id=>typeof id!=="string"||!id.trim()||id.length>100))
      return res.status(400).json({message:"请选择 1–100 个不同的邮箱"});
    // Never read the credentials payload when exporting mailbox profiles.
    const read=storage.db.prepare("SELECT a.address,a.provider,o.payload FROM mail_accounts a LEFT JOIN account_organization o ON o.user_id=a.user_id AND o.account_id=a.id WHERE a.user_id=? AND a.id=?");
    const rows=ids.map(id=>read.get(req.user.id,id));
    if(rows.some(row=>!row))return res.status(404).json({message:"部分邮箱不可用，请刷新列表后重试"});
    const profiles=rows.map(row=>{
      const {groupName,remark,tags,pinned,sortOrder}=row.payload?storage.decrypt(row.payload):{};
      return {username:row.address,provider:row.provider,groupName,remark,tags,pinned,sortOrder};
    });
    auth.audit(req.user,"accounts.exported","mail_account",null,{count:profiles.length});
    res.json({success:true,profiles});
  });
  app.put("/api/accounts/organize",(req,res)=>{
    let input;
    try {input=normalize(req.body);}
    catch {return res.status(400).json({success:false,message:"请选择 1–100 个不同邮箱，并检查备注、标签和排序值。"});}
    const {ids,patch}=input;
    const repo=new UserRepository(storage,req.user.id);
    storage.db.exec("BEGIN IMMEDIATE");
    try {
      const rows=ids.map(id=>repo.get("accounts",id));
      if(rows.some(row=>!row)){
        storage.db.exec("ROLLBACK");
        return res.status(404).json({success:false,message:"部分账户不存在，未修改任何邮箱。请刷新后重试。"});
      }
      if(patch.syncEnabled===true && rows.some(row=>row.payload.needsSetup)){
        storage.db.exec("ROLLBACK");
        return res.status(409).json({success:false,message:"选中项包含未连接的邮箱，请先完成连接。"});
      }
      const {syncEnabled,...metadata}=patch;
      const read=storage.db.prepare("SELECT payload FROM account_organization WHERE user_id=? AND account_id=?");
      const write=storage.db.prepare("INSERT INTO account_organization(user_id,account_id,payload) VALUES(?,?,?) ON CONFLICT(user_id,account_id) DO UPDATE SET payload=excluded.payload");
      for(const row of rows){
        if(Object.keys(metadata).length){
          const old=read.get(req.user.id,row.id);
          const value={...(old?storage.decrypt(old.payload):{}),...metadata};
          write.run(req.user.id,row.id,storage.encrypt(value));
        }
        if(syncEnabled!==undefined && syncEnabled!==row.payload.syncEnabled){
          const next={...row.payload,syncEnabled};
          if(syncEnabled) next.nextSyncAt=null;
          if(!repo.updateIfUnchanged("accounts",row.id,next,{},row.updated_at)) throw Error();
        }
      }
      if(metadata.notificationsEnabled===false)cancelQueued(storage.db,req.user.id,ids);
      auth.audit(req.user,"accounts.organized","mail_account",null,{count:ids.length,fields:Object.keys(patch)});
      storage.db.exec("COMMIT");
    } catch {
      storage.db.exec("ROLLBACK");
      return res.status(409).json({success:false,message:"更改未保存，请刷新账户后重试。"});
    }
    res.json({success:true,count:ids.length});
  });
}
module.exports={muted,registerOrganize,normalize,withOrganization};

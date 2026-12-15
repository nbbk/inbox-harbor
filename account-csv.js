"use strict";
const {UserRepository}=require("./repository");
const {normalize}=require("./account-organize");
const {normalizeProvider}=require("./providers");
const {enforceQuota}=require("./tenant-state");
const crypto=require("node:crypto");

function parseCsv(csv){
  if(typeof csv!=="string"||Buffer.byteLength(csv)>65536||csv.includes("\ufffd"))throw Error();
  const lines=csv.replace(/^\ufeff/,"").split(/\r\n|\n|\r/);
  if(lines.shift()!=="username,provider,groupName,remark,tags") throw Error();
  const records=[];
  for(const [i,line] of lines.entries()){
    if(!line.trim())continue;
    if(records.length>=100)throw Error();
    const fields=[];
    let value="",quoted=false,closed=false,bad=false;
    for(let j=0;j<line.length;j++){
      const c=line[j];
      if(quoted){
        if(c!=='"')value+=c;
        else if(line[j+1]==='"'){value+='"';j++;}
        else {quoted=false;closed=true;}
      }else if(c===","){fields.push(value);value="";closed=false;}
      else if(closed){bad=true;break;}
      else if(c==='"'){if(value){bad=true;break;}quoted=true;}
      else value+=c;
    }
    fields.push(value);
    records.push({line:i+2,fields:bad||quoted||fields.length!==5?null:fields.map(x=>x.trim())});
  }
  if(!records.length)throw Error();
  return records;
}
function plan(storage,userId,records,servers,enabled=()=>true){
  const addresses=storage.db.prepare("SELECT address FROM mail_accounts WHERE user_id=?").all(userId);
  const seen=new Set(addresses.map(row=>row.address.toLowerCase()));
  const limit=storage.db.prepare("SELECT mail_account_limit n FROM quotas WHERE user_id=?").get(userId)?.n;
  let free=Number.isInteger(limit)&&limit>=0 ? Math.max(0,limit-addresses.length):Infinity;
  return records.map(({line,fields})=>{
    const error=message=>({line,state:"error",message});
    if(!fields)return error("需 5 列，请检查逗号与引号");
    const [username,provider,groupName,remark,tags]=fields.map((x,i)=>i<2?x.toLowerCase():x);
    if(username.length>254||!/^[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(username))return error("邮箱地址格式错误");
    if(!["google","microsoft","imap"].includes(provider)||normalizeProvider(provider,username)!==provider)return error("请检查服务商，QQ 和网易邮箱请选择 imap");
    if(!enabled(provider))return error("站点已暂停新增此类邮箱");
    const domain=username.split("@")[1];
    const imapHost=provider==="imap"&&Object.hasOwn(servers,domain)?servers[domain][0]:null;
    if(provider==="imap"&&!imapHost)return error("此域名尚未配置 IMAP 服务器");
    if(seen.has(username))return {line,username,state:"duplicate",message:"已有或重复地址，跳过"};
    let metadata;
    try{metadata=normalize({ids:["preview"],changes:{groupName,remark,tags:tags.split(/[|，]/).filter(Boolean)}}).patch;}
    catch{return error("分组、备注或标签格式超限");}
    seen.add(username);
    if(!free)return error("超出可用邮箱配额");
    free--;
    return {line,username,provider,imapHost,metadata,state:"ready",message:provider==="imap"?"待填写专用密码":"待授权"};
  });
}
function registerCsv(app,storage,auth,servers,enabled){
  app.post("/api/accounts/csv",(req,res)=>{
    let records;
    try{records=parseCsv(req.body?.csv);}
    catch{return res.status(400).json({success:false,message:"请使用模板表头及 UTF-8 编码，填写 1–100 行，文件不超过 64 KiB。"});}
    const uid=req.user.id,db=storage.db;
    const rows=plan(storage,uid,records,servers(),enabled);
    const digest=crypto.createHash("sha256").update(JSON.stringify([uid,rows])).digest("hex");
    const ready=rows.filter(r=>r.state==="ready");
    res.set("Cache-Control","no-store");
    if(req.body.confirm!==true)return res.json({success:true,rows,digest});
    if(req.body.digest!==digest||!ready.length)return res.status(409).json({success:false,message:"预览已变化或没有可导入项，请重新选择文件。"});
    const repo=new UserRepository(storage,uid);
    db.exec("BEGIN IMMEDIATE");
    try{
      const save=db.prepare("INSERT INTO account_organization(user_id,account_id,payload) VALUES(?,?,?)");
      for(const {username,provider,imapHost,metadata} of ready){
        enforceQuota(storage,uid,"accounts");
        const pending=provider==="imap";
        const account={username,provider,oauthGeneration:0,status:"pending",readEnabled:true,sendEnabled:false,
          syncEnabled:!pending,syncStatus:"pending",syncFailures:0,pollIntervalSeconds:pending?120:60,
          nextSyncAt:null,lastSyncAt:null,lastSyncError:null,mailCount:0,createdAt:new Date().toISOString(),
          password:"",note:"",...(pending?{imapHost,needsSetup:true}:{})};
        const id=repo.insert("accounts",account,{provider,address:username});
        save.run(uid,id,storage.encrypt(metadata));
      }
      auth.audit(req.user,"accounts.csv","mail_account",null,{count:ready.length});
      db.exec("COMMIT");
    }catch{
      db.exec("ROLLBACK");
      return res.status(409).json({success:false,message:"本次导入已回滚，请检查配额并重新预览。"});
    }
    res.json({success:true,count:ready.length});
  });
}
module.exports={parseCsv,plan,registerCsv};

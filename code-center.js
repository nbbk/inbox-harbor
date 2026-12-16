"use strict";

function expiry(text,received){
  const durations=new Set();
  for(const match of text.matchAll(/(?:valid\s+for|expires?\s+in|有效期(?:为)?)\s*(\d{1,3})\s*(minutes?|mins?|seconds?|secs?|hours?|分钟|秒|小时)(?![a-z])|(\d{1,3})\s*(分钟|秒|小时)(?:内有效|后失效|后过期)/gi)){
    const unit=(match[2]||match[4]).toLowerCase();
    const ms=Number(match[1]||match[3])*(/^(h|小时)/.test(unit)?3600000:/^(s|秒)/.test(unit)?1000:60000);
    if(ms>0 && ms<=86400000) durations.add(ms);
  }
  return durations.size===1?new Date(received+[...durations][0]).toISOString():null;
}
function platform(sender){
  const address=String(sender||"").trim();
  if((address.match(/</g)||[]).length>1)return "未知来源";
  const mailbox=address.match(/<([^<>]+)>$/)?.[1]||address;
  const host=mailbox.match(/^[^<>\s@]+@([a-z0-9.-]+\.[a-z]{2,})$/i)?.[1]?.toLowerCase();
  if(!host)return "未知来源";
  for(const [domain,name] of [["google.com","Google"],["github.com","GitHub"],["microsoft.com","Microsoft"],["accountprotection.microsoft.com","Microsoft"],["apple.com","Apple"],["paypal.com","PayPal"]]){
    if(host===domain||host.endsWith("."+domain))return name;
  }
  return host;
}
function readRules(storage,uid){
  const row=storage.db.prepare("SELECT payload FROM code_rules WHERE user_id=?").get(uid);
  return row?storage.decrypt(row.payload):{revision:0,rules:[]};
}
function normalizeRules(list){
  if(!Array.isArray(list)||list.length>20)throw Error();
  return list.map(entry=>{
    const domain=entry.domain.trim().toLowerCase(),keyword=entry.keyword.trim(),length=entry.length;
    if(domain.length>253||!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)||
       keyword.length<2||keyword.length>40||/[\p{C}]/u.test(keyword)||!Number.isInteger(length)||length<4||length>10)throw Error();
    return {domain,keyword,length};
  });
}
function customCode(sender,plain,rules){
  if(!rules.length)return "";
  const host=String(sender||"").trim().match(/^(?:[^<>]*<([^<>\s@]+)@([a-z0-9.-]+)>|[^<>\s@]+@([a-z0-9.-]+))$/i);
  if(!host)return "";
  const domain=(host[2]||host[3]).toLowerCase();
  const safe=plain.replace(/(?:密码|口令|password|secret|token)[ \t:：=为是]+[^\s]+/gi," ");
  for(const rule of rules){
    if(domain!==rule.domain)continue;
    let pos=0;
    while((pos=safe.indexOf(rule.keyword,pos))!==-1){
      pos+=rule.keyword.length;
      const value=safe.slice(pos,pos+24).match(/^[ \t:：=为是-]{0,10}([a-z0-9]{4,10})(?![a-z0-9_-])/i)?.[1];
      if(value?.length===rule.length&&/\d/.test(value))return value;
    }
  }
  return "";
}
function describe(mail,id,rules=[]){
  if(mail.direction==="sent")return null;
  const received=Date.parse(mail.receivedAt);
  if(!Number.isFinite(received))return null;
  const text=String(mail.subject||"").slice(0,500)+"\n"+String(mail.content||mail.preview||"").slice(0,8192);
  const plain=text.replace(/(?<!one[ -]time )\bpassword\b(?:\s+is)?[ :：]+[^\s]+/gi," ").replace(/https?:\/\/[^\s]+/gi," ");
  const context=/(?:验证码|校验码|动态码|安全码|安全代码|登录码|一次性密码|\botp\b|\bpin\b|verification code|security code|one[ -]time (?:passcode|password|code)|login code|sign[ -]in code|your (?:\w+ )?code)/i;
  const valid=value=>typeof value==="string" && /^(?:[a-z0-9]{4,10}|[a-z0-9]{3,4}[- ][a-z0-9]{3,4})$/i.test(value)&&/\d/.test(value);
  const custom=customCode(mail.sender,plain,rules);
  let code=custom;
  if(!code&&context.test(plain)){
    const direct=plain.match(/(?:验证码|校验码|动态码|安全码|安全代码|登录码|一次性密码|\botp\b|\bpin\b|\bcode\b|\bpasscode\b|\bone[ -]time password\b)(?:\s*(?:is|为|是))?[\s:：-]{0,10}(\d{3}[- ]\d{3}|[a-z0-9]{3,4}-[a-z0-9]{3,4}|[a-z0-9]{4,10})(?![a-z0-9])/i)?.[1];
    if(valid(direct))code=direct;
    else if(valid(mail.code)&&plain.includes(mail.code))code=mail.code;
    else code=plain.match(/\b\d{4,8}\b/)?.[0]||"";
  }
  const domains=new Set();
  for(const raw of (Array.isArray(mail.links)?mail.links:[]).slice(0,8)){
    try{
      const url=new URL(raw);
      if(url.protocol==="https:"&&!url.username&&!url.password&&/(verify|confirm|activate|reset|login|auth)/i.test(url.pathname+url.search))domains.add(url.hostname);
    }catch{}
  }
  if(!code&&!domains.size)return null;
  return {id,custom:!!custom,account:mail.account,platform:platform(mail.sender),code,receivedAt:new Date(received).toISOString(),
    expiresAt:code?expiry(plain,received):null,domains:[...domains]};
}
function recentCodes(storage,uid,account){
  const rows=storage.db.prepare("SELECT id,payload FROM mail_messages WHERE user_id=? "+
    (account?"AND account_id=? ":"")+"ORDER BY created_at DESC,rowid DESC LIMIT 500").iterate(...(account?[uid,account.id]:[uid]));
  const junk=require('./junk-rules').matcher(storage,uid);
  const items=[],rules=readRules(storage,uid).rules;
  for(const row of rows){
    const mail=storage.decrypt(row.payload);
    if(junk(mail))continue;
    const item=describe(mail,row.id,rules);
    if(item)items.push(item);
  }
  items.sort((a,b)=>b.receivedAt.localeCompare(a.receivedAt));
  return items;
}
function registerCodes(app,storage){
  const db=storage.db,path="/api/v1/code-rules";
  db.exec("CREATE TABLE IF NOT EXISTS code_rules(user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,payload TEXT NOT NULL)");
  app.get(path,(req,res)=>res.set("Cache-Control","private, no-store").json(readRules(storage,req.user.id)));
  app.put(path,(req,res)=>{
    const uid=req.user.id;
    let rules;
    try{rules=normalizeRules(req.body.rules);}catch{return res.status(400).json({message:"请填写完整发件域名、2–40 字关键词及 4–10 位码长，最多 20 条"});}
    const value={rules,revision:require("node:crypto").randomUUID()};
    db.exec("BEGIN IMMEDIATE");
    try{
      if(req.body.revision!==readRules(storage,uid).revision){
        db.exec("ROLLBACK");return res.status(409).json({message:"规则已变化，请重新打开核对"});
      }
      db.prepare("INSERT OR REPLACE INTO code_rules(user_id,payload) VALUES(?,?)").run(uid,storage.encrypt(value));
      db.exec("COMMIT");
    }catch(e){db.exec("ROLLBACK");throw e;}
    res.set("Cache-Control","private, no-store").json(value);
  });
  app.get("/api/v1/codes/:id/source",(req,res)=>{
    res.set("Cache-Control","private, no-store");
    const row=storage.db.prepare("SELECT payload FROM mail_messages WHERE user_id=? AND id=?").get(req.user.id,req.params.id);
    const mail=row&&storage.decrypt(row.payload);
    const item=mail&&!require('./junk-rules').matcher(storage,req.user.id)(mail)&&describe(mail,req.params.id,readRules(storage,req.user.id).rules);
    if(!item)return res.status(404).json({success:false,message:"邮件不存在或已移除"});
    const links=[];
    for(const raw of (Array.isArray(mail.links)?mail.links:[]).slice(0,8)){
      try{
        const url=new URL(raw);
        if(url.protocol==="https:"&&!url.username&&!url.password&&item.domains.includes(url.hostname)&&/(verify|confirm|activate|reset|login|auth)/i.test(url.pathname+url.search))links.push(url.href);
      }catch{}
    }
    res.json({success:true,subject:mail.subject,sender:mail.sender,content:mail.content||mail.preview,links});
  });
  app.get("/api/v1/codes",(req,res)=>{
    res.set("Cache-Control","private, no-store");
    const uid=req.user.id;
    const accounts=storage.db.prepare("SELECT id,address FROM mail_accounts WHERE user_id=? ORDER BY address").all(uid);
    const selected=req.query.accountId;
    const account=accounts.find(a=>a.id===selected);
    if(selected&&!account)return res.status(400).json({success:false,message:"请重新选择邮箱"});
    const items=recentCodes(storage,uid,account);
    res.json({success:true,accounts,items:items.slice(0,100)});
  });
}
module.exports={recentCodes,describe,expiry,registerCodes};

"use strict";
const key = "quota_groups_v1";
const { meta } = require("./settings-meta");
function read(db) {
  const row = db.prepare("SELECT value FROM instance_settings WHERE key=?").get(key);
  return row ? JSON.parse(row.value) : {revision:0,groups:[]};
}
function effective(db,id) {
  const raw = db.prepare("SELECT mail_account_limit,notification_limit FROM quotas WHERE user_id=?").get(id);
  const group = read(db).groups.find(g=>g.members.includes(id));
  const limit = (a,b) => a==null ? b??null : b==null ? a : Math.min(a,b);
  return {user_id:id,mail_account_limit:limit(raw?.mail_account_limit,group?.accounts),
    notification_limit:limit(raw?.notification_limit,group?.notifications)};
}
function forget(db,id) {
  const data=read(db);
  const group=data.groups.find(g=>g.members.includes(id));
  if(!group)return;
  group.members=group.members.filter(x=>x!==id);
  data.revision++;
  db.prepare("UPDATE instance_settings SET value=? WHERE key=?").run(JSON.stringify(data),key);
}
function validate(groups,users) {
  if(!Array.isArray(groups)||groups.length>100)throw Error("最多设置 100 个用户组");
  const names=new Set(), ids=new Set(users.filter(u=>u.role!=="owner").map(u=>u.id));
  const valid=n=>n===null||(Number.isInteger(n)&&n>=0&&n<=100000);
  return groups.map(g=>{
    const name=typeof g?.name==="string"?g.name.trim():"";
    if(!name||name.length>40||/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(name)||names.has(name.toLowerCase()))throw Error("组名需为 1–40 字且不能重复");
    names.add(name.toLowerCase());
    if(!valid(g.accounts)||!valid(g.notifications))throw Error("配额需为 0–100000 的整数或留空");
    if(!Array.isArray(g.members)||g.members.some(id=>!ids.delete(id)))throw Error("成员不存在、重复分组或包含 Owner，请重新核对");
    return {name,accounts:g.accounts,notifications:g.notifications,members:g.members};
  });
}
function register(app,auth) {
  const url="/api/v1/quota-groups";
  const owner=(req,res,next)=>req.user?.role==="owner"?next():res.status(403).json({message:"仅 Owner 可管理配额组"});
  app.get(url,owner,(req,res)=>{
    const data=read(auth.db),defaults={groups:[]},source=data.revision?"site":"default";
    res.set("Cache-Control","no-store").json({...data,defaults,source,
      meta:meta({source,defaults,updatedAt:data.updatedAt||null}),
      users:auth.listUsers().filter(u=>u.role!=="owner").map(({id,email})=>({id,email}))});
  });
  app.put(url,owner,(req,res)=>{
    const db=auth.db;
    db.exec("BEGIN IMMEDIATE");
    try {
      const {revision}=read(db);
      if(req.body?.revision!==revision){
        db.exec("ROLLBACK");
        return res.status(409).json({message:"分组已变更，请重新加载后核对"});
      }
      let groups;
      try {groups=validate(req.body.groups,auth.listUsers());}
      catch(error){db.exec("ROLLBACK");return res.status(400).json({message:error.message});}
      const next={revision:revision+1,groups,updatedAt:new Date().toISOString()};
      auth.setSetting(key,JSON.stringify(next));
      auth.audit(req.user,"instance.quota_groups.updated","instance",null,{revision:next.revision,count:groups.length});
      db.exec("COMMIT");
      const defaults={groups:[]};
      res.json({...next,defaults,source:"site",
        meta:meta({source:"site",defaults,updatedAt:next.updatedAt})});
    } catch(error) {
      if(db.isTransaction)db.exec("ROLLBACK");
      res.status(500).json({message:"配额组保存失败，请重新加载核对"});
    }
  });
}
module.exports={register,effective,forget};

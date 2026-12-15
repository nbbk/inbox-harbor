"use strict";
const {hashToken}=require("./auth");
function label(ua=""){
  const browser=/Edg(e|A|iOS)?\//i.test(ua)?"Edge":/Firefox\/|FxiOS\//i.test(ua)?"Firefox":
    /Chrome\/|CriOS\//i.test(ua)?"Chrome":/Safari\//i.test(ua)?"Safari":"未知浏览器";
  const os=/iPhone|iPad|iPod/i.test(ua)?"iOS":/Android/i.test(ua)?"Android":/Windows/i.test(ua)?"Windows":
    /Macintosh/i.test(ua)?"macOS":/Linux/i.test(ua)?"Linux":"未知系统";
  return browser+" · "+os;
}
function register(app,auth,token){
  const db=auth.db;
  db.exec("CREATE TABLE IF NOT EXISTS session_devices(session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, device TEXT NOT NULL)");
  const path="/api/auth/sessions";
  app.get(path,(req,res)=>{
    const sessions=db.prepare(
      "SELECT s.id, s.created_at AS createdAt, s.last_seen_at AS lastSeenAt, s.expires_at AS expiresAt, "+
      "s.token_hash=? AS current, COALESCE(d.device,'未知设备') AS device "+
      "FROM sessions s LEFT JOIN session_devices d ON d.session_id=s.id "+
      "WHERE s.user_id=? AND s.expires_at>? ORDER BY current DESC,s.last_seen_at DESC"
    ).all(hashToken(token(req)),req.user.id,new Date().toISOString());
    res.set("Cache-Control","private, no-store").json({sessions:sessions.map(s=>({...s,current:!!s.current}))});
  });
  app.delete(path+"/:id",(req,res)=>{
    const others=req.params.id==="others";
    db.exec("BEGIN IMMEDIATE");
    try{
      const now=new Date().toISOString();
      const current=db.prepare("SELECT id FROM sessions WHERE user_id=? AND token_hash=? AND expires_at>?")
        .get(req.user.id,hashToken(token(req)),now);
      if(!current){db.exec("ROLLBACK");return res.status(401).json({message:"请重新登录"});}
      const {changes}=db.prepare("DELETE FROM sessions WHERE user_id=? AND id<>? AND expires_at>?"+(others?"":" AND id=?"))
        .run(req.user.id,current.id,now,...(others?[]:[req.params.id]));
      if(!others&&!changes){db.exec("ROLLBACK");return res.status(404).json({message:"该登录已失效或不可撤销，请刷新列表"});}
      if(changes)auth.audit(req.user,others?"session.others_revoked":"session.revoked","user",req.user.id,{count:changes});
      db.exec("COMMIT");
      res.json({count:changes});
    }catch{
      if(db.isTransaction)db.exec("ROLLBACK");
      res.status(500).json({message:"撤销失败，请刷新列表核对"});
    }
  });
}
module.exports={register,label};

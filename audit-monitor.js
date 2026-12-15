"use strict";
const categories={
  security:["session","password","totp","recovery","login","bootstrap"],
  members:["user","invite","quota"],
  system:["instance","backup","upgrade","sync"],
  mailbox:["account","mail","imap","rule","share","notification"]
};
function invalid(){throw new RangeError("审计查询参数无效");}
function query(db,q){
  const where=[],args=[];
  const add=(expr,...values)=>{where.push(expr);args.push(...values);};
  if(q.category){
    if(typeof q.category!=="string"||!Object.hasOwn(categories,q.category))invalid();
    const names=categories[q.category];
    add("substr(a.action,1,instr(a.action||'.','.')-1) IN ("+names.map(()=>"?").join(",")+")",...names);
  }
  if(q.actor){
    if(typeof q.actor!=="string"||q.actor.length>128)invalid();
    add("a.actor_user_id=?",q.actor);
  }
  if(q.action){
    if(typeof q.action!=="string"||!/^[a-z0-9_.-]{1,100}$/i.test(q.action))invalid();
    add("a.action=?",q.action);
  }
  if(q.since){
    if(typeof q.since!=="string"||!Number.isFinite(Date.parse(q.since))||new Date(q.since).toISOString()!==q.since)invalid();
    add("a.created_at>=?",q.since);
  }
  if(q.before){
    if(typeof q.before!=="string"||q.before.length>180)invalid();
    const [date,id,...extra]=q.before.split("|");
    if(extra.length||!id||!Number.isFinite(Date.parse(date))||new Date(date).toISOString()!==date)invalid();
    add("(a.created_at,a.id)<(?,?)",date,id);
  }
  if(q.limit!==undefined&&(typeof q.limit!=="string"||!/^\d{1,9}$/.test(q.limit)))invalid();
  const limit=Math.min(200,Number(q.limit)||100);
  const events=db.prepare(
    "SELECT a.id,a.action,a.target_type,a.created_at,u.email AS actor_email,"+
    "CASE WHEN a.actor_user_id IS NULL THEN 'system' WHEN u.id IS NULL THEN 'deleted' ELSE 'user' END AS actor_kind "+
    "FROM audit_events a LEFT JOIN users u ON u.id=a.actor_user_id "+
    (where.length?"WHERE "+where.join(" AND "):"")+
    " ORDER BY a.created_at DESC,a.id DESC LIMIT ?"
  ).all(...args,limit+1);
  const more=events.length>limit;
  if(more)events.pop();
  const last=events.at(-1);
  return {events,next:more?last.created_at+"|"+last.id:null};
}
function register(app,auth){
  auth.db.exec("CREATE INDEX IF NOT EXISTS idx_audit_time_id ON audit_events(created_at DESC,id DESC)");
  app.get("/api/auth/audit",(req,res)=>{
    if(!["owner","admin"].includes(req.user?.role))return res.status(403).json({success:false});
    res.set("Cache-Control","private, no-store");
    try{res.json({success:true,...query(auth.db,req.query)});}
    catch(error){
      const bad=error instanceof RangeError;
      res.status(bad?400:500).json({success:false,message:bad?"审计查询参数无效":"暂时无法读取审计记录"});
    }
  });
}
module.exports={register,query};

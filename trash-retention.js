'use strict';
const {verifyPassword}=require('./auth');
const {randomUUID}=require('node:crypto');
const {meta}=require('./settings-meta');
const DAY=86400000, key='trash_retention_v1';
const defaults={enabled:false,days:90};
const valid=v=>typeof v?.enabled==='boolean'&&Number.isInteger(v.days)&&v.days>=30&&v.days<=3650;
function register(app,auth,check,readToken){
  const db=auth.db,url='/api/v1/system/retention';
  db.exec('CREATE INDEX IF NOT EXISTS idx_trash_expiry ON mail_trash(removed)');
  function read(){
    const raw=auth.setting(key);
    if(!raw)return {...defaults,revision:0};
    const data=JSON.parse(raw);
    if(!valid(data)||typeof data.revision!=='string'||(data.enabled&&!Number.isSafeInteger(data.startAt)))throw Error('Invalid retention settings');
    return data;
  }
  const preview=new Map();
  const count=days=>db.prepare('SELECT count(*) n FROM mail_trash WHERE removed>0 AND removed<=?').get(Date.now()-days*DAY).n;
  function output(){
    const {enabled,days,revision,previous,startAt,last,updatedAt}=read();
    const source=revision===0?'default':'site';
    return {enabled,days,revision,previous,startAt,last,defaults,source,updatedAt:updatedAt||null,
      // Cleanup only starts at startAt (24h after enabling); disabling and
      // day-count changes apply immediately to future ticks.
      meta:meta({source,defaults,updatedAt:updatedAt||null,
        effect:enabled?'scheduled':'immediate',effectiveAt:enabled?startAt:(updatedAt||null)})};
  }
  app.get('/api/v1/trash-retention',(req,res)=>{
    const {enabled,days,startAt}=read();
    res.set('Cache-Control','no-store').json({enabled,days,startAt});
  });
  app.use(url,(req,res,next)=>{
    res.set('Cache-Control','private, no-store');
    if(req.user?.role!=='owner')return res.status(403).json({message:'仅 Owner 可管理回收站保留策略'});
    next();
  });
  app.get(url,(req,res)=>res.json(output()));
  function target(body,state){
    if(body?.action==='undo')return state.previous;
    if(body?.action==='reset')return defaults;
    if(body?.action==='save')return {enabled:body.enabled,days:body.days};
  }
  app.post(url+'/preview',(req,res)=>{
    const state=read(),value=target(req.body,state);
    if(!valid(value))return res.status(400).json({message:'请选择 30 至 3650 天或有效的撤销操作'});
    if(req.body.revision!==state.revision)return res.status(409).json({message:'设置已变化，请重新读取'});
    const ticket=randomUUID(),eligible=count(value.days);
    preview.set(req.user.id,{...value,eligible,revision:state.revision,ticket,expires:Date.now()+600000});
    res.json({...value,ticket,eligible});
  });
  app.put(url,(req,res,next)=>{
    const value=target(req.body,read());
    if(!valid(value))return res.status(400).json({message:'保留策略无效'});
    if(value.enabled)return check(req,res,next);
    next();
  },async(req,res)=>{
    const {action,revision,currentPassword,ticket,confirm}=req.body;
    const proposed=target(req.body,read());
    let owner;
    if(proposed?.enabled){
      owner=db.prepare("SELECT * FROM users WHERE id=? AND role='owner' AND enabled=1").get(req.user.id);
      if(!owner||!(await verifyPassword(currentPassword,owner.password_hash)))return res.status(403).json({message:'当前密码错误'});
    }
    db.exec('BEGIN IMMEDIATE');
    try{
      const before=read(),value=target(req.body,before);
      const proof=preview.get(req.user.id);
      if(revision!==before.revision||!valid(value)||(value.enabled&&(!owner||confirm!==true||!proof||
        proof.ticket!==ticket||proof.revision!==revision||proof.days!==value.days||!proof.enabled||
        proof.expires<=Date.now()||proof.eligible!==count(value.days)))){
        db.exec('ROLLBACK');return res.status(409).json({message:'设置或影响范围已变化，请重新预览并确认'});
      }
      if(owner)auth.assertCurrent(owner,readToken(req));
      const saved={...value,revision:randomUUID(),previous:action==='undo'?null:{enabled:before.enabled,days:before.days},
        startAt:value.enabled?Date.now()+DAY:null,last:before.last||null,updatedAt:new Date().toISOString()};
      auth.setSetting(key,JSON.stringify(saved));
      auth.audit(req.user,'retention.'+action,'instance',null,{enabled:value.enabled,days:value.days});
      db.exec('COMMIT');preview.delete(req.user.id);
    }catch{
      db.exec('ROLLBACK');return res.status(409).json({message:'未保存，请核对会话和设置'});
    }
    res.json(output());
  });
  function tick(){
    db.exec('BEGIN IMMEDIATE');
    try{
      const state=read(),now=Date.now();
      let removed=0;
      if(state.enabled&&state.startAt<=now){
        removed=db.prepare('DELETE FROM mail_trash WHERE rowid IN (SELECT rowid FROM mail_trash WHERE removed>0 AND removed<=? ORDER BY removed LIMIT 100)').run(now-state.days*DAY).changes;
        if(removed||!state.last||now-state.last.at>=3600000){
          state.last={at:now,removed};
          auth.setSetting(key,JSON.stringify(state));
          if(removed)auth.audit(null,'retention.purge','instance',null,{count:removed,days:state.days});
        }
      }
      db.exec('COMMIT');return removed;
    }catch(error){db.exec('ROLLBACK');throw error;}
  }
  let timer;
  return {tick,start(){
    if(!timer)timer=setInterval(()=>{try{tick();}catch{console.warn('Retention check failed');}},60000).unref();
  },stop(){clearInterval(timer);timer=null;preview.clear();}};
}
module.exports={register};

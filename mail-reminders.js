'use strict';
const {randomUUID}=require('node:crypto');
function register(app,storage){
  const db=storage.db,path='/api/v1/reminders';
  db.exec('CREATE TABLE IF NOT EXISTS mail_reminders(user_id TEXT NOT NULL,mail_id TEXT NOT NULL,due_at INTEGER NOT NULL,revision TEXT NOT NULL,PRIMARY KEY(user_id,mail_id),FOREIGN KEY(mail_id,user_id) REFERENCES mail_messages(id,user_id) ON DELETE CASCADE); CREATE INDEX IF NOT EXISTS idx_reminder_due ON mail_reminders(user_id,due_at)');
  const summary=user=>{
    const serverTime=Date.now();
    return {...db.prepare('SELECT count(*) AS total,count(CASE WHEN due_at<=? THEN 1 END) AS due,min(CASE WHEN due_at>? THEN due_at END) AS next FROM mail_reminders WHERE user_id=?').get(serverTime,serverTime,user),serverTime};
  };
  app.get(path+'/summary',(req,res)=>res.set('Cache-Control','no-store').json(summary(req.user.id)));
  app.get(path,(req,res)=>{
    const user=req.user.id;
    const items=db.prepare('SELECT r.mail_id AS mailId,r.revision,r.due_at AS dueAt,m.payload FROM mail_reminders r JOIN mail_messages m ON m.id=r.mail_id AND m.user_id=r.user_id WHERE r.user_id=? ORDER BY r.due_at,r.mail_id').iterate(user);
    const out=[];
    for(const {payload,...row} of items){
      const mail=storage.decrypt(payload);
      out.push({...row,subject:mail.subject||'',account:mail.account||''});
    }
    res.set('Cache-Control','no-store').json({items:out,...summary(user)});
  });
  app.get(path+'/:id/mail',(req,res)=>{
    const row=db.prepare('SELECT m.payload FROM mail_reminders r JOIN mail_messages m ON m.id=r.mail_id AND m.user_id=r.user_id WHERE r.user_id=? AND r.mail_id=?').get(req.user.id,req.params.id);
    if(!row)return res.status(404).json({message:'提醒已移除'});
    const {subject,sender,account,recipient,receivedAt,content}=storage.decrypt(row.payload);
    res.set('Cache-Control','no-store').json({id:req.params.id,subject,sender,account,recipient,receivedAt,content});
  });
  for(const method of ['put','delete'])app[method](path+'/:id',(req,res)=>{
    const user=req.user.id,id=req.params.id,{revision,dueAt}=req.body||{};
    const now=Date.now();
    if(!db.prepare('SELECT 1 FROM mail_messages WHERE id=? AND user_id=?').get(id,user))return res.status(404).json({message:'邮件不存在或已移除'});
    if(method==='put'&&(!Number.isSafeInteger(dueAt)||dueAt<=now||dueAt>now+366*86400000))
      return res.status(400).json({message:'请选择未来 366 天内的时间'});
    const conflict=()=>res.status(409).json({message:'提醒已变化，请重新打开后再操作'});
    const version=randomUUID();
    let change;
    if(method==='put'&&revision===0){
      change=db.prepare('INSERT OR IGNORE INTO mail_reminders SELECT ?,?,?,? WHERE (SELECT count(*) FROM mail_reminders WHERE user_id=?)<200').run(user,id,dueAt,version,user);
      if(!change.changes&&summary(user).total>=200)return res.status(409).json({message:'最多保留 200 个提醒，请先完成部分提醒'});
    }else{
      if(typeof revision!=='string')return conflict();
      change=method==='put'?db.prepare('UPDATE mail_reminders SET due_at=?,revision=? WHERE user_id=? AND mail_id=? AND revision=?').run(dueAt,version,user,id,revision):
        db.prepare('DELETE FROM mail_reminders WHERE user_id=? AND mail_id=? AND revision=?').run(user,id,revision);
    }
    if(!change.changes)return conflict();
    res.json({revision:method==='put'?version:0,...summary(user)});
  });
  return summary;
}
module.exports={register};

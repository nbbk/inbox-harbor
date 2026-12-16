'use strict';
const {randomUUID,createHash}=require('node:crypto');
const digest=value=>'trash:'+createHash('sha256').update(value).digest('hex');
function registerTrash(app,storage,auth,identity,fingerprint){
  const db=storage.db,url='/api/v1/trash';
  db.exec('CREATE TABLE IF NOT EXISTS mail_trash(user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,id TEXT NOT NULL,removed INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(user_id,id)); CREATE INDEX IF NOT EXISTS trash_date ON mail_trash(user_id,removed DESC,id)');
  function unpack(row){
    const data=storage.decrypt(row.payload);
    if(data.user!==row.user_id||data.id!==row.id)throw Error('Invalid trash record');
    return data;
  }
  function atomic(fn){
    db.exec('BEGIN IMMEDIATE');
    try{const result=fn();db.exec('COMMIT');return result;}
    catch(e){db.exec('ROLLBACK');throw e;}
  }
  function move(actor,ids){
    const user=actor.id;
    return atomic(()=>{
      const rows=ids.map(id=>db.prepare('SELECT * FROM mail_messages WHERE user_id=? AND id=?').get(user,id));
      if(rows.some(row=>!row))return false;
      for(const row of rows){
        const mail=storage.decrypt(row.payload);
        const sourceId=String(mail.sourceId||mail.providerMessageId||mail.id||row.id);
        const normalized={...mail,id:row.id,sourceId};
        const source=identity(normalized,row.account_id||mail.accountId);
        const markers=[];
        const msgidKey=require('./mail-threads').messageIdKey(normalized,row.account_id||mail.accountId);
        for(const value of [row.id,source.sourceKey,digest(fingerprint(normalized)),...(msgidKey?[digest(msgidKey)]:[])]){
          const marker=randomUUID();
          if(db.prepare('INSERT OR IGNORE INTO mail_tombstones(id,user_id,mail_id,created_at) VALUES(?,?,?,?)')
            .run(marker,user,value,new Date().toISOString()).changes)markers.push(marker);
        }
        const data={user,id:row.id,account:row.account_id,created:row.created_at,mail:{...mail,sourceId,sourceKey:source.sourceKey,providerMessageId:sourceId},markers};
        db.prepare('INSERT INTO mail_trash VALUES(?,?,?,?)').run(user,row.id,Date.now(),storage.encrypt(data));
        db.prepare('DELETE FROM share_links WHERE user_id=? AND mail_id=?').run(user,row.id);
        db.prepare('UPDATE notification_deliveries SET message_id=NULL WHERE user_id=? AND message_id=?').run(user,row.id);
        db.prepare('DELETE FROM mail_messages WHERE user_id=? AND id=?').run(user,row.id);
      }
      auth.audit(actor,'trash.move','mail',null,{count:ids.length});
      return true;
    });
  }
  app.use(url,(req,res,next)=>{
    res.set('Cache-Control','private, no-store');
    if(!req.user)return res.status(401).end();
    next();
  });
  app.get(url,(req,res)=>{
    const user=req.user.id;
    const total=db.prepare('SELECT count(*) n FROM mail_trash WHERE user_id=?').get(user).n;
    const pages=Math.max(1,Math.ceil(total/20));
    const page=Math.min(pages,Math.max(1,parseInt(req.query.page,10)||1));
    const items=db.prepare('SELECT * FROM mail_trash WHERE user_id=? ORDER BY removed DESC,id LIMIT 20 OFFSET ?').all(user,(page-1)*20).map(row=>{
      const {mail}=unpack(row);
      return {id:row.id,removed:row.removed,subject:mail.subject,account:mail.account,sender:mail.sender};
    });
    res.json({items,total,page,pages});
  });
  for(const action of ['move','restore','purge'])app.post(url+'/'+action,(req,res)=>{
    const ids=req.body?.ids,user=req.user.id;
    if(!Array.isArray(ids)||!ids.length||ids.length>100||new Set(ids).size!==ids.length||
      ids.some(id=>typeof id!=='string'||!id||id.length>256)||(action==='purge'&&req.body.confirm!==true))
      return res.status(400).json({message:'请选择有效邮件并确认操作'});
    const ok=action==='move'?move(req.user,ids):atomic(()=>{
      const rows=ids.map(id=>db.prepare('SELECT * FROM mail_trash WHERE user_id=? AND id=?').get(user,id));
      if(rows.some(row=>!row))return false;
      for(const row of rows){
        if(action==='restore'){
          const data=unpack(row);
          const account=data.account&&db.prepare('SELECT id FROM mail_accounts WHERE user_id=? AND id=?').get(user,data.account);
          db.prepare('INSERT INTO mail_messages(id,user_id,account_id,payload,created_at) VALUES(?,?,?,?,?)')
            .run(randomUUID(),user,account?.id||null,storage.encrypt({...data.mail,threadLocalId:data.mail.threadLocalId||row.id}),data.created);
          for(const marker of data.markers)db.prepare('DELETE FROM mail_tombstones WHERE user_id=? AND id=?').run(user,marker);
        }
        db.prepare('DELETE FROM mail_trash WHERE user_id=? AND id=?').run(user,row.id);
      }
      auth.audit(req.user,'trash.'+action,'mail',null,{count:ids.length});
      return true;
    });
    if(!ok)return res.status(404).json({message:'邮件已变更，请刷新后重试'});
    res.json({success:true,count:ids.length});
  });
  return {move};
}
module.exports={registerTrash,digest};

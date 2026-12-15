'use strict';
const {createHash}=require('node:crypto');
const {projectMail}=require('./tenant-state');
const {prepareMail,pagePrepared,queryMails}=require('./mail-utils');
const digest=value=>createHash('sha256').update(value).digest('base64url');

function createPager(storage){
  const db=storage.db;
  const list=db.prepare('SELECT id,payload FROM mail_messages WHERE user_id=? ORDER BY created_at DESC');
  const revision=db.prepare('SELECT payload FROM junk_rules WHERE user_id=?');
  let cache,timer;
  function clear(){clearTimeout(timer);cache=null;}
  function page(user,tenant,query,unread,starred){
    const rules=tenant.rules,junk=require('./junk-rules').matcher(storage,user);
    const matches=m=>(unread===null||!m.isRead===unread)&&(starred===null||!!m.isStarred===starred);
    if(query.q||query.from||query.to||query.account)
      return queryMails(tenant.mails.filter(matches),query,rules,junk);
    const key=digest(JSON.stringify([user,rules,revision.get(user)?.payload]));
    if(cache?.key!==key||Date.now()-cache.created>=1800000){
      clear();cache={key,created:Date.now(),rows:new Map()};
    }
    clearTimeout(timer);timer=setTimeout(clear,300000).unref();
    const next=new Map(),metadata=[];
    // The caller holds a read transaction through projection and hydration.
    // Never cache body, subject, addresses, code or decrypted credential fields.
    for(const row of list.iterate(user)){
      const hash=digest(row.payload);
      let entry=cache.rows.get(row.id);
      if(entry?.hash!==hash){
        const m=prepareMail(projectMail(tenant.repo.decode('messages',row)),rules,junk);
        const meta={id:row.id,receivedAt:m.receivedAt,direction:m.direction==='sent'?'sent':'received',
          category:m.category,junkReason:m.junkReason,isRead:!!m.isRead,isStarred:!!m.isStarred,
          isPinned:!!m.isPinned,code:m.code&&m.code!=='未发现验证码'?'yes':''};
        entry={hash,meta};
      }
      if(next.size<20000)next.set(row.id,entry);
      if(matches(entry.meta))metadata.push(entry.meta);
    }
    cache.rows=next;
    const result=pagePrepared(metadata,query);
    result.mails=result.mails.map(({id})=>prepareMail(projectMail(tenant.repo.get('messages',id)),rules,junk));
    return result;
  }
  function read(...args){
    db.exec('BEGIN');
    try{
      const value=page(...args);
      db.exec('COMMIT');
      return value;
    }catch(e){db.exec('ROLLBACK');throw e;}
  }
  return {read,clear};
}
module.exports={createPager};

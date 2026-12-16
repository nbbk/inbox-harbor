'use strict';
const {createHash}=require('node:crypto');
const {projectMail}=require('./tenant-state');
const {prepareMail,pagePrepared,parseMailQuery,matchesMailMeta,matchesMailText,mailFacets,sortMailsNewestFirst}=require('./mail-utils');
const digest=value=>createHash('sha256').update(value).digest('base64url');
const MAX_CACHED_USERS=4;
const MAX_CACHED_ROWS=20000;

/* Mail list paging (items 33/35).
 * Metadata (never body/subject/addresses/code) is cached per user and
 * validated by the trigger-maintained mail_list_versions counter plus the
 * classification rules, so repeat pages neither scan nor hash ciphertext.
 * Text/account filters still need decrypted fields (payloads are encrypted
 * at rest), but rows are pre-filtered on metadata (category/date/direction/
 * read/starred/code presence) and, for an exact account match, on the
 * account_id column, so only candidate rows are decrypted, one at a time,
 * and only the returned page is fully prepared. */
function createPager(storage){
  const db=storage.db;
  const list=db.prepare('SELECT id,account_id,payload FROM mail_messages WHERE user_id=? ORDER BY created_at DESC');
  const revision=db.prepare('SELECT payload FROM junk_rules WHERE user_id=?');
  let versionStmt=null;
  try{versionStmt=db.prepare('SELECT version FROM mail_list_versions WHERE user_id=?');}catch{versionStmt=null;}
  const caches=new Map(); // userId -> {key,metadata,byId,created}
  let timer;
  function clear(){clearTimeout(timer);caches.clear();}
  function touch(user){
    clearTimeout(timer);timer=setTimeout(clear,300000).unref();
    const entry=caches.get(user);
    if(entry){caches.delete(user);caches.set(user,entry);}
    return entry;
  }
  function metadataFor(user,tenant,rules,junk){
    const version=versionStmt?versionStmt.get(user)?.version??0:null;
    const key=digest(JSON.stringify([rules,revision.get(user)?.payload,version]));
    let entry=touch(user);
    if(entry?.key===key&&Date.now()-entry.created<1800000)return entry;
    const metadata=[],byId=new Map();
    for(const row of list.iterate(user)){
      const m=prepareMail(projectMail(tenant.repo.decode('messages',row)),rules,junk);
      const meta={id:row.id,accountId:row.account_id,receivedAt:m.receivedAt,
        direction:m.direction==='sent'?'sent':'received',category:m.category,
        junkReason:m.junkReason,isRead:!!m.isRead,isStarred:!!m.isStarred,
        isPinned:!!m.isPinned,code:m.code&&m.code!=='未发现验证码'?'yes':''};
      metadata.push(meta);
      if(byId.size<MAX_CACHED_ROWS)byId.set(row.id,meta);
    }
    entry={key,created:Date.now(),metadata,byId};
    caches.set(user,entry);
    while(caches.size>MAX_CACHED_USERS)caches.delete(caches.keys().next().value);
    return entry;
  }
  function page(user,tenant,query,unread,starred){
    const rules=tenant.rules,junk=require('./junk-rules').matcher(storage,user);
    const parsed=parseMailQuery(query);
    const matches=m=>(unread===null||!m.isRead===unread)&&(starred===null||!!m.isStarred===starred);
    const entry=metadataFor(user,tenant,rules,junk);
    const hydrate=ids=>ids.map(id=>prepareMail(projectMail(tenant.repo.get('messages',id)),rules,junk));
    if(!parsed.q&&!parsed.from&&!parsed.to&&!parsed.account){
      const result=pagePrepared(entry.metadata.filter(matches),query);
      result.mails=hydrate(result.mails.map(({id})=>id));
      return result;
    }
    // Filtered: decrypt only metadata candidates. An account filter that
    // exactly matches known account addresses also narrows by account_id;
    // substring-only matches fall back to checking the decrypted field.
    const accountIds=parsed.account?new Set(tenant.accounts
      .filter(a=>String(a.username||'').toLowerCase()===parsed.account).map(a=>a.id)):null;
    const candidates=entry.metadata.filter(meta=>matches(meta)&&matchesMailMeta(meta,parsed)&&
      (!accountIds?.size||accountIds.has(meta.accountId)));
    const candidateIds=new Set(candidates.map(meta=>meta.id));
    const found=[];
    for(const row of list.iterate(user)){
      if(!candidateIds.has(row.id))continue;
      const mail=projectMail(tenant.repo.decode('messages',row));
      if(matchesMailText(mail,parsed))found.push(entry.byId.get(row.id)||{id:row.id,receivedAt:mail.receivedAt,isPinned:!!mail.isPinned});
    }
    const ordered=sortMailsNewestFirst(found).sort((a,b)=>Number(Boolean(b.isPinned))-Number(Boolean(a.isPinned)));
    const total=ordered.length,totalPages=Math.max(1,Math.ceil(total/parsed.pageSize));
    const start=(parsed.page-1)*parsed.pageSize;
    return {mails:hydrate(ordered.slice(start,start+parsed.pageSize).map(({id})=>id)),
      pagination:{page:parsed.page,pageSize:parsed.pageSize,total,totalPages},
      facets:mailFacets(entry.metadata)};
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

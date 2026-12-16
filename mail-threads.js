'use strict';

// Keep native provider identifiers, RFC references and local reply IDs disjoint.
function imapLinks(message){
  const refs=[message.messageId,message.inReplyTo,...[message.references].flat().slice(-40)];
  return [...new Set(refs.filter(id=>typeof id==='string'&&/^<[^<>\s@]{1,240}@[^<>\s@]{1,240}>$/.test(id)))];
}

// Account-scoped RFC Message-ID identity used for incremental-sync dedupe
// (survives IMAP uidValidity changes and provider id churn) and tombstones.
function messageIdKey(mail,accountId){
  const {validMessageId}=require('./outgoing-mail');
  const id=validMessageId(mail?.messageId);
  if(!id)return null;
  return `${accountId||mail.accountId||''}:${mail.provider||''}:msgid:${id.toLowerCase()}`;
}

function conversation(mails,root){
  if(!root.accountId)return [root];
  const index=new Map(),seen=new Set([root]),queue=[root];
  function keys(m){
    const result=['local:'+(m.threadLocalId||m.id)];
    if(m.parentMailId)result.push('local:'+m.parentMailId);
    for(const ref of m.threadRefs||[])result.push('ref:'+ref);
    const {validMessageId}=require('./outgoing-mail');
    for(const ref of [m.messageId,m.inReplyTo,...(m.references||[])])
      if(validMessageId(ref))result.push('ref:'+validMessageId(ref));
    if(m.nativeThread)result.push('native:'+m.nativeThread);
    return result;
  }
  for(const m of mails){
    if(m.accountId!==root.accountId||m.provider!==root.provider)continue;
    for(const key of keys(m)){
      if(!index.has(key))index.set(key,[]);
      index.get(key).push(m);
    }
  }
  for(const m of queue){
    for(const key of keys(m)){
      for(const other of index.get(key)||[]){
        if(!seen.has(other)){seen.add(other);queue.push(other);}
      }
      index.delete(key);
    }
  }
  return queue.sort((a,b)=>(Date.parse(b.receivedAt)||0)-(Date.parse(a.receivedAt)||0)||a.id.localeCompare(b.id));
}

function registerThreads(app,storage,loadTenantState,publicMail){
  app.get('/api/mails/:id/thread',(req,res)=>{
    res.set('Cache-Control','no-store');
    if(!req.user)return res.status(401).end();
    const tenant=loadTenantState(storage,req.user.id);
    const root=tenant.mails.find(m=>m.id===req.params.id);
    if(!root)return res.status(404).json({message:'邮件已不存在'});
    const all=conversation(tenant.mails,root).filter(m=>m!==root);
    const offset=Math.max(0,parseInt(req.query.offset,10)||0);
    const items=all.slice(offset,offset+10).map(m=>{
      const {id,subject,sender,recipient,receivedAt,content}=publicMail(m,tenant.rules);
      return {id,subject,sender,recipient,receivedAt,content};
    });
    res.json({items,total:all.length});
  });
}
module.exports={imapLinks,conversation,registerThreads,messageIdKey};

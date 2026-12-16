'use strict';
const {randomUUID}=require('node:crypto');
const {UserRepository}=require('./repository');

function suspendOutbox(db){
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='scheduled_mail'").get())
    db.exec("UPDATE scheduled_mail SET state='uncertain' WHERE state IN ('pending','sending')");
}

function registerOutbox(app,storage,auth,features,withDraft,deliver,valid){
  const db=storage.db,url='/api/v1/outbox';
  db.exec("CREATE TABLE IF NOT EXISTS scheduled_mail(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,due INTEGER NOT NULL,state TEXT NOT NULL,payload TEXT NOT NULL); CREATE INDEX IF NOT EXISTS scheduled_due ON scheduled_mail(state,due)");
  function account(user,id){
    if(!features.enabled('scheduledSend')||!features.enabled('sending')||!db.prepare('SELECT id FROM users WHERE id=? AND enabled=1').get(user))return;
    const a=new UserRepository(storage,user).get('accounts',id)?.payload;
    if(!a?.sendEnabled||a.needsSetup)return;
    if(a.provider==='imap')return a;
    const scope={google:'https://www.googleapis.com/auth/gmail.send',microsoft:'Mail.Send'}[a.provider];
    if(scope&&String(a.providerScopes).split(/\s+/).includes(scope))return a;
  }
  function unpack(row){
    const data=storage.decrypt(row.payload);
    if(data.user!==row.user_id||data.id!==row.id||data.due!==row.due)throw Error('Outbox mismatch');
    return data;
  }
  function transaction(fn){
    db.exec('BEGIN IMMEDIATE');
    try{const result=fn();db.exec('COMMIT');return result;}
    catch(e){db.exec('ROLLBACK');throw e;}
  }
  app.use(url,(req,res,next)=>{
    res.set('Cache-Control','no-store');
    if(!req.user)return res.status(401).end();
    next();
  });
  app.get(url,(req,res)=>{
    const items=db.prepare('SELECT * FROM scheduled_mail WHERE user_id=? ORDER BY due').all(req.user.id).map(row=>{
      const {sender,values:{subject,to}}=unpack(row);
      return {id:row.id,due:row.due,state:row.state,sender,subject,to};
    });
    res.json({items,paused:!features.enabled('scheduledSend')||!features.enabled('sending')});
  });
  app.post(url,withDraft((req,res,clear)=>{
    const user=req.user.id,{accountId,to,subject,body,due,confirm}=req.body||{};
    const now=Date.now();
    let normalized;
    try{
      // Reply/forward may omit subject/body; deliverMail fills them from the
      // original message, so validate with placeholders in that case.
      const effective={...req.body};
      if(effective.forwardOfMailId||effective.parentMailId){
        if(!String(effective.subject||'').trim())effective.subject='(转发)';
        if(!String(effective.body||'').trim()&&!String(effective.htmlBody||'').trim())effective.body='(转发)';
      }
      normalized=require('./outgoing-mail').normalizeOutgoing(effective);
    }catch{normalized=null;}
    if(!clear||confirm!==true||!Number.isSafeInteger(due)||due<now+10000||due>now+90*86400000||
       typeof accountId!=='string'||!normalized)
      return res.status(400).json({message:'请检查邮件内容并确认 10 秒至 90 天内的发送时间'});
    const a=account(user,accountId);
    if(!a)return res.status(403).json({message:'请检查发信权限'});
    const id=randomUUID(),values={accountId,...require('./outgoing-mail').outgoingToStored(normalized),
      // Keep the caller's original subject/body so reply/forward defaults are
      // still derived from the original message at delivery time.
      subject:typeof subject==='string'?subject:'',body:typeof body==='string'?body:'',
      htmlBody:typeof req.body.htmlBody==='string'?req.body.htmlBody:''};
    const saved=transaction(()=>{
      if(db.prepare('SELECT count(*) n FROM scheduled_mail WHERE user_id=?').get(user).n>=30)return false;
      db.prepare("INSERT INTO scheduled_mail VALUES(?,?,?,'pending',?)").run(id,user,due,storage.encrypt({user,id,due,values,sender:a.username,provider:a.provider}));
      if(clear&&clear().changes!==1)throw Error('Draft changed');
      auth.audit(req.user,'mail.scheduled','scheduled_mail',id,{due});
      return true;
    });
    if(!saved)return res.status(409).json({message:'定时发件箱已满（30 封）'});
    res.status(201).json({id,message:'已预约，可在定时发件箱查看或取消'});
  }));
  app.post(url+'/:id/cancel',(req,res)=>{
    const user=req.user.id;
    const message=transaction(()=>{
      const row=db.prepare('SELECT * FROM scheduled_mail WHERE user_id=? AND id=?').get(user,req.params.id);
      if(!row||row.state==='sending'||row.state!==req.body?.state)return '状态已变化，请重新打开定时发件箱';
      if(db.prepare('SELECT count(*) n FROM mail_drafts WHERE user_id=?').get(user).n>=50)return '草稿箱已满，请先清理草稿';
      const id=randomUUID(),{values}=unpack(row);
      db.prepare('INSERT INTO mail_drafts(user_id,id,revision,updated_at,payload) VALUES(?,?,1,?,?)').run(user,id,Date.now(),storage.encrypt({user,id,revision:1,values}));
      db.prepare('DELETE FROM scheduled_mail WHERE id=?').run(row.id);
      auth.audit(req.user,'mail.unscheduled','scheduled_mail',row.id,{state:row.state});
    });
    if(message)return res.status(409).json({message});
    res.json({success:true});
  });

  let timer,running,stopped=false;
  async function drain(clock){
    for(let i=0;i<20&&!stopped;i++){
      const now=clock();
      const row=db.prepare("UPDATE scheduled_mail SET state='sending' WHERE id=(SELECT id FROM scheduled_mail WHERE state='pending' AND due<=? ORDER BY due LIMIT 1) RETURNING *").get(now);
      if(!row)return;
      let state='uncertain';
      try{
        if(now-row.due>600000){state='expired';continue;}
        const {values,sender,provider}=unpack(row),user={id:row.user_id};
        const a=account(user.id,values.accountId);
        if(!a||a.username!==sender||a.provider!==provider){state='blocked';continue;}
        const response={status(code){if(code===403||code===400)state='blocked';return this;},json(){}};
        const epoch=features.scheduleEpoch();
        const stillScheduled=()=>features.scheduleEpoch()===epoch&&features.enabled('scheduledSend')&&features.enabled('sending');
        await deliver({user,body:values,stillScheduled},response,()=>db.prepare("DELETE FROM scheduled_mail WHERE id=? AND state='sending'").run(row.id));
      }catch{state='uncertain';}
      finally{
        db.prepare("UPDATE scheduled_mail SET state=? WHERE id=? AND state='sending'").run(state,row.id);
      }
    }
  }
  function tick(now){
    return running ||= drain(now===undefined?Date.now:()=>now).finally(()=>{running=null;});
  }
  return {tick,start(){
    db.exec("UPDATE scheduled_mail SET state='uncertain' WHERE state='sending'");
    timer=setInterval(()=>tick().catch(()=>console.error('Outbox unavailable')),10000).unref();
  },stop(){stopped=true;clearInterval(timer);return running;}};
}
module.exports={registerOutbox,suspendOutbox};

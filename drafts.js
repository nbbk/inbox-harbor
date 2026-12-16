'use strict';
const {randomUUID}=require('node:crypto');
const {UserRepository}=require('./repository');
const fields=['accountId','to','cc','bcc','subject','body','htmlBody'];
const extraFields=['parentMailId','forwardOfMailId','mode','attachments'];
function registerDrafts(app,storage){
  const db=storage.db,url='/api/v1/drafts',sending=new Set();
  db.exec('CREATE TABLE IF NOT EXISTS mail_drafts(user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,id TEXT NOT NULL,revision INTEGER NOT NULL,updated_at INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(user_id,id))');
  const read=db.prepare('SELECT * FROM mail_drafts WHERE user_id=? AND id=?');
  const remove=db.prepare('DELETE FROM mail_drafts WHERE user_id=? AND id=? AND revision=?');
  const conflict=res=>res.status(409).json({message:'草稿已更改、删除或正在发送。请另存副本或重新打开。'});
  const key=(user,id)=>user+':'+id;
  function unpack(row){
    const record=storage.decrypt(row.payload);
    if(record.user!==row.user_id||record.id!==row.id||record.revision!==row.revision)throw Error('Draft mismatch');
    return {...record.values,id:row.id,revision:row.revision,updatedAt:row.updated_at};
  }
  app.use(url,(req,res,next)=>{
    res.set('Cache-Control','no-store');
    if(!req.user)return res.status(401).end();
    next();
  });
  app.get(url,(req,res)=>{
    const rows=db.prepare('SELECT * FROM mail_drafts WHERE user_id=? ORDER BY updated_at DESC').iterate(req.user.id);
    const items=[];
    for(const row of rows){
      const {id,revision,updatedAt,to,subject}=unpack(row);
      items.push({id,revision,updatedAt,to,subject});
    }
    res.json({items});
  });
  app.get(url+'/:id',(req,res)=>{
    const row=read.get(req.user.id,req.params.id);
    if(!row)return res.status(404).json({message:'未找到草稿'});
    res.json(unpack(row));
  });
  function save(req,res){
    const user=req.user.id,id=req.params.id||randomUUID(),data=req.body||{};
    const values=Object.fromEntries(fields.map(k=>[k,data[k]??'']));
    for(const k of ['parentMailId','forwardOfMailId']){
      if(data[k]!==undefined){
        if(typeof data[k]!=='string'||data[k].length>200)return res.status(400).json({message:'原信标识无效'});
        values[k]=data[k];
      }
    }
    if(data.mode!==undefined){
      if(!['new','reply','forward'].includes(data.mode))return res.status(400).json({message:'写信模式无效'});
      values.mode=data.mode;
    }
    if(data.attachments!==undefined){
      try{values.attachments=require('./outgoing-mail').normalizeAttachments(data.attachments)
        .map(({filename,contentType,contentBase64})=>({filename,contentType,contentBase64}));}
      catch(e){return res.status(400).json({message:e.message});}
    }
    if(fields.some(k=>typeof values[k]!=='string')||values.body.length>100000||values.htmlBody.length>200000||values.subject.length>200||
      values.to.length>2000||values.cc.length>2000||values.bcc.length>2000||/[\r\n\0]/.test(values.to+values.cc+values.bcc+values.subject)||
      !['to','cc','bcc','subject','body','htmlBody'].some(k=>values[k].trim())&&!values.attachments?.length)
      return res.status(400).json({message:'请输入收件人、主题或正文，检查内容长度'});
    if(values.accountId&&(!new UserRepository(storage,user).get('accounts',values.accountId)))
      return res.status(400).json({message:'发件账户不可用，请重新选择'});
    if(sending.has(key(user,id)))return conflict(res);
    const revision=req.params.id?data.revision+1:1;
    if(req.params.id&&(!Number.isSafeInteger(data.revision)||data.revision<1))return conflict(res);
    const payload=storage.encrypt({user,id,revision,values}),updatedAt=Date.now();
    if(req.params.id){
      if(!db.prepare('UPDATE mail_drafts SET payload=?,revision=?,updated_at=? WHERE user_id=? AND id=? AND revision=?')
        .run(payload,revision,updatedAt,user,id,data.revision).changes)return conflict(res);
    }else{
      if(db.prepare('SELECT count(*) n FROM mail_drafts WHERE user_id=?').get(user).n>=50)
        return res.status(409).json({message:'已达 50 份草稿，请清理旧草稿'});
      db.prepare('INSERT INTO mail_drafts VALUES (?,?,?,?,?)').run(user,id,revision,updatedAt,payload);
    }
    res.json({id,revision,updatedAt});
  }
  app.post(url,save);
  app.put(url+'/:id',save);
  app.delete(url+'/:id',(req,res)=>{
    const user=req.user.id,id=req.params.id,revision=req.body?.revision;
    if(!Number.isSafeInteger(revision)||sending.has(key(user,id))||!remove.run(user,id,revision).changes)return conflict(res);
    res.json({success:true});
  });
  return handler=>async(req,res)=>{
    const {draftId:id,revision}=req.body||{};
    if(id===undefined)return handler(req,res);
    const user=req.user.id;
    if(typeof id!=='string'||!Number.isSafeInteger(revision)||sending.has(key(user,id)))return conflict(res);
    const row=read.get(user,id);
    if(!row||revision!==row.revision)return conflict(res);
    const draft=unpack(row);
    const normExtra=(src,k)=>k==='mode'?(src[k]||'new'):k==='attachments'?(src[k]||[]):(src[k]??null);
    const sameExtra=extraFields.every(k=>JSON.stringify(normExtra(draft,k))===JSON.stringify(normExtra(req.body,k)));
    if(!sameExtra||fields.some(k=>(draft[k]??'')!==(req.body[k]??'')))return conflict(res);
    sending.add(key(user,id));
    try{
      await handler(req,res,()=>remove.run(user,id,revision));
    }finally{sending.delete(key(user,id));}
  };
}
module.exports={registerDrafts};

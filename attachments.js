'use strict';
const {UserRepository}=require('./repository');
const {createHash}=require('node:crypto');
const limit=8*1024*1024;

function gmailParts(payload){
  const stack=[payload],files=[];
  while(stack.length){
    const part=stack.pop();
    if(!part)continue;
    if(part.filename&&part.body){
      files.push({name:part.filename,size:part.body.size,id:part.body.attachmentId,data:part.body.data});
    }else if(Array.isArray(part.parts)){
      for(let i=part.parts.length-1;i>=0;i--)stack.push(part.parts[i]);
    }
  }
  return files;
}
function segment(value){
  if(typeof value!=='string'||!value||value.length>4096||value==='.'||value==='..'||/[\x00-\x20]/.test(value))throw Error();
  return encodeURIComponent(value);
}
async function read(url,token,json=true){
  const response=await fetch(url,{headers:{Authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(30000)});
  if(!response.ok){await response.body?.cancel();throw Error();}
  let size=0;
  const parts=[];
  for await(const chunk of response.body){
    size+=chunk.length;
    if(size>(json?limit*1.5:limit))throw Error();
    parts.push(chunk);
  }
  const data=Buffer.concat(parts);
  return json?JSON.parse(data.toString()):data;
}
async function remoteFiles(a,source,services){
  if(a.provider==='imap')return services.imap.attachments(services.checkedImap(a),source);
  const google=a.provider==='google';
  const prefix=google?'mail_gmail_':'mail_';
  if(!source.startsWith(prefix)||(!google&&a.provider!=='microsoft'))throw Error();
  const id=segment(source.slice(prefix.length));
  const verified=await (google?services.verifyGoogleAccount:services.verifyMicrosoftAccount)(a);
  if(verified.status!=='active'||!verified.accessToken)throw Error();
  const token=verified.accessToken;
  if(google){
    const url='https://gmail.googleapis.com/gmail/v1/users/me/messages/'+id;
    const message=await read(url+'?format=full',token);
    return gmailParts(message.payload).map(file=>({...file,load:async()=>{
      const data=file.id?(await read(url+'/attachments/'+segment(file.id),token)).data:file.data;
      if(typeof data!=='string')throw Error();
      return Buffer.from(data,'base64url');
    }}));
  }
  const url='https://graph.microsoft.com/v1.0/me/messages/'+id+'/attachments';
  const result=await read(url+'?$select=id,name,size,isInline&$top=100',token);
  if(result['@odata.nextLink'])throw Error();
  return result.value.filter(x=>x['@odata.type']==='#microsoft.graph.fileAttachment')
    .map(x=>({name:x.name,id:x.id,size:x.size,load:()=>read(url+'/'+segment(x.id)+'/$value',token,false)}));
}
function describe(file,index){
  const name=String(file.name||'attachment').toWellFormed().replace(/[\x00-\x1f\x7f<>:"/\\|?*\u202a-\u202e\u2066-\u2069]/g,'_')
    .slice(0,150).toWellFormed().replace(/^[. ]+|[. ]+$/g,'')||'attachment';
  const size=file.size;
  const key=createHash('sha256').update(JSON.stringify([index,file.id,file.name,size])).digest('hex');
  return {name,size,key,available:Number.isSafeInteger(size)&&size>=0&&size<=limit};
}
function registerAttachments(app,storage,features,auth,services){
  const busy=new Set(),path='/api/mails/:id/attachments';
  async function handle(req,res){
    res.set({'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; sandbox"});
    if(!req.user)return res.status(401).end();
    const user=req.user.id,repo=new UserRepository(storage,user);
    const current=()=>{
      if(!features.enabled('downloads')||!storage.db.prepare('SELECT id FROM users WHERE id=? AND enabled=1').get(user))return;
      const row=repo.get('messages',req.params.id),mail=row?.payload;
      if(!row?.account_id||!mail.hasAttachments||mail.direction==='sent')return;
      const a=repo.get('accounts',row.account_id)?.payload;
      if(!a||a.needsSetup||a.readEnabled===false||a.provider!==mail.provider||a.username!==mail.account)return;
      const source=mail.sourceId||mail.providerMessageId;
      if(typeof source!=='string'||!source)return;
      return {a,source,identity:JSON.stringify([row.account_id,source,a.provider,a.username,a.oauthGeneration,a.imapHost])};
    };
    if(!features.enabled('downloads'))return res.status(403).json({message:'站点已暂停附件下载'});
    const initial=current();
    if(!initial)return res.status(404).json({message:'邮件不可用，请检查原邮箱与读取权限'});
    if(busy.has(user)||busy.size>=4)return res.status(429).json({message:'正在读取附件，请稍后重试'});
    busy.add(user);
    try{
      const files=await remoteFiles(initial.a,initial.source,services);
      if(current()?.identity!==initial.identity)return res.status(403).end();
      const items=files.map(describe);
      if(req.params.index===undefined)return res.json({items});
      const index=Number(req.params.index),item=items[index];
      if(!item||req.query.key!==item.key)return res.status(409).json({message:'附件已变更，请重新加载'});
      if(!item.available)return res.status(413).end();
      const data=await files[index].load();
      if(!Buffer.isBuffer(data)||data.length>limit||data.length!==item.size)throw Error();
      if(current()?.identity!==initial.identity)return res.status(403).end();
      auth.audit(req.user,'attachment.download','mail',req.params.id,{bytes:data.length});
      res.set('Content-Disposition',"attachment; filename=\"attachment\"; filename*=UTF-8''"+encodeURIComponent(item.name).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16)));
      res.type('application/octet-stream').send(data);
    }catch{
      res.status(502).json({message:'附件读取失败或超出限制，请在原邮箱查看'});
    }finally{busy.delete(user);}
  }
  app.get(path,handle);
  app.get(path+'/:index',handle);
}
module.exports={registerAttachments,gmailParts,remoteFiles,describe};

'use strict';
const {randomUUID}=require('node:crypto');
const {UserRepository}=require('./repository');

function registerTemplates(app,storage,auth){
  const url='/api/v1/compose-templates';
  const key=id=>'user:'+id+':compose';
  function read(user){
    const raw=auth.setting(key(user));
    if(!raw)return {revision:0,items:[]};
    const data=storage.decrypt(raw);
    if(data.user!==user)throw Error('Template owner mismatch');
    return {revision:data.revision,items:data.items};
  }
  app.use(url,(req,res,next)=>{
    res.set('Cache-Control','private, no-store');
    if(!req.user)return res.status(401).end();
    next();
  });
  app.get(url,(req,res)=>res.json(read(req.user.id)));
  function change(req,res){
    const user=req.user.id,data=read(user);
    const {revision,kind,name,body,subject='',accountId=''}=req.body||{};
    if(revision!==data.revision)return res.status(409).json({message:'其他窗口已修改签名或模板，请复制当前内容后重新打开。'});
    const id=req.params.id||randomUUID();
    const index=data.items.findIndex(x=>x.id===id);
    if(req.params.id&&index<0)return res.status(404).json({message:'未找到该条目'});
    if(req.method==='DELETE')data.items.splice(index,1);
    else{
      if(!['signature','template'].includes(kind)||[name,subject,body,accountId].some(v=>typeof v!=='string')||
        !name.trim()||name.length>50||subject.length>200||!body.trim()||body.length>(kind==='signature'?2000:10000)||
        /[\x00-\x1f\x7f]/.test(name+subject)||body.includes('\0')||accountId.length>128||
        (kind==='signature'?subject!=='':accountId!==''))
        return res.status(400).json({message:'请检查名称、主题、正文与长度限制'});
      if(accountId&&!new UserRepository(storage,user).get('accounts',accountId))
        return res.status(400).json({message:'关联邮箱不可用，请重新选择'});
      if(index<0&&data.items.length>=30)return res.status(400).json({message:'签名和模板合计最多 30 条'});
      const item={id,kind,name:name.trim(),subject,body:body.replace(/\r\n?/g,'\n'),accountId};
      if(index<0)data.items.push(item);
      else data.items[index]=item;
    }
    data.revision++;
    auth.setSetting(key(user),storage.encrypt({...data,user}));
    res.json(data);
  }
  app.post(url,change);
  app.put(url+'/:id',change);
  app.delete(url+'/:id',change);
}
module.exports={registerTemplates};

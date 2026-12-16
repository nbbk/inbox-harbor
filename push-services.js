'use strict';
const {randomUUID}=require('node:crypto');
const https=require('node:https');
const {meta}=require('./settings-meta');
const {endpoint}=require('./imap');
const types=['ntfy','gotify'];
const supports=type=>types.includes(type);
const key='push_services_v1';
function address(value){
  if(value==='')return '';
  if(typeof value!=='string'||!/^https:\/\/[a-z0-9.-]+(?::443)?(?:\/[a-z0-9_-]+)*\/?$/i.test(value)||value.length>512)throw Error('请填写公网 HTTPS 地址，不含令牌、查询参数或自定义端口');
  const u=new URL(value);
  if(!/^([a-z0-9-]+\.)+[a-z]{2,63}$/.test(u.hostname))throw Error('请使用公网域名');
  return u.href.replace(/\/$/,'');
}
const defaults={ntfy:{url:""},gotify:{url:""}};
function read(auth){
  return JSON.parse(auth.setting(key,'{"revision":0,"ntfy":{"url":"","id":""},"gotify":{"url":"","id":""}}'));
}
function view(auth){
  const data=read(auth);
  const source=data.revision?'site':'default';
  return {...data,defaults,source,
    meta:meta({source,defaults,updatedAt:data.updatedAt||null})};
}
function register(app,auth){
  const path='/api/v1/system/push-services';
  app.use(path,(req,res,next)=>{
    res.set('Cache-Control','no-store');
    if(req.user?.role!=='owner')return res.status(403).json({message:'仅 Owner 可设置推送服务'});
    next();
  });
  app.get(path,(req,res)=>res.json(view(auth)));
  app.put(path,(req,res)=>{
    const current=read(auth);
    if(req.body?.revision!==current.revision)return res.status(409).json({message:'配置已变更，请刷新'});
    const next={revision:current.revision+1,updatedAt:new Date().toISOString()};
    try{
      for(const type of types){
        const url=address(req.body[type]);
        next[type]=url===current[type].url?current[type]:{url,id:randomUUID()};
      }
    }catch{return res.status(400).json({message:'请填写公网 HTTPS 域名，可含路径前缀，限 443 端口，不含令牌、查询参数或片段'});}
    auth.db.exec('BEGIN IMMEDIATE');
    try{
      auth.setSetting(key,JSON.stringify(next));
      auth.audit(req.user,'push.services.updated','instance',null,{revision:next.revision,ntfy:!!next.ntfy.url,gotify:!!next.gotify.url});
      auth.db.exec('COMMIT');
    }catch(e){auth.db.exec('ROLLBACK');throw e;}
    res.json(view(auth));
  });
}
function bind(auth,channel,old){
  const {type,enabled}=channel;
  const service=read(auth)[type];
  if(!service.url||service.id!==channel.serviceId)throw Error('推送服务已变更，请刷新页面并重新配置');
  const previous=old?.type===type&&old.serviceId===service.id?old.config:{};
  const fields=channel.config||{};
  if(Object.keys(fields).some(k=>k!=='token'&&!(type==='ntfy'&&k==='topic')))throw Error('推送地址由 Owner 统一设置');
  const config={...previous,...fields};
  if(old&&old.serviceId!==service.id&&enabled&&!fields.token&&!fields.topic)throw Error('服务已更换，请重新输入凭据');
  return {...channel,serviceId:service.id,config};
}
function resolve(auth,channel){
  if(!supports(channel.type))return channel;
  const service=read(auth)[channel.type];
  if(!service.url||service.id!==channel.serviceId)throw Error('推送服务已变更');
  return {...channel,serverUrl:service.url,stillCurrent:()=>read(auth)[channel.type].id===service.id};
}
function validate(type,config,enabled){
  if((config.token!==undefined&&(!/^[\x21-\x7e]{1,1024}$/.test(config.token)||typeof config.token!=='string'))||
    (type==='gotify'&&enabled&&!config.token))throw Error('请检查应用令牌');
  if(type==='ntfy'&&(enabled||config.topic!==undefined)&&
    (typeof config.topic!=='string'||!/^[a-zA-Z0-9_-]{1,64}$/.test(config.topic)))throw Error('ntfy 主题需为 1–64 位字母、数字、下划线或短横线');
}
async function publish(channel,message,lookup,request=https.request){
  const {type,config}=channel;
  validate(type,config,true);
  const u=new URL(address(channel.serverUrl)+'/');
  const pin=await endpoint(u.hostname,lookup);
  if(channel.stillCurrent&&!channel.stillCurrent())throw Error('推送服务已变更');
  const ntfy=type==='ntfy';
  const data=Buffer.from(JSON.stringify({title:message.title,message:message.content,...(ntfy?{topic:config.topic}:{priority:5})}));
  const headers={Host:u.hostname,'Content-Type':'application/json','Content-Length':data.length};
  if(config.token)headers[ntfy?'Authorization':'X-Gotify-Key']=(ntfy?'Bearer ':'')+config.token;
  return new Promise((resolve,reject)=>{
    const req=request({method:'POST',hostname:pin.host,...pin.tls,agent:false,headers,path:u.pathname+(ntfy?'':'message'),signal:AbortSignal.timeout(10000)},res=>{
      res.on('error',reject);
      if(res.statusCode<200||res.statusCode>=300){res.destroy();return reject(Error('Push HTTP '+res.statusCode));}
      let size=0;
      const chunks=[];
      res.on('data',chunk=>{
        if((size+=chunk.length)>65536)return res.destroy(Error('Push response too large'));
        chunks.push(chunk);
      });
      res.on('end',()=>{
        try{
          const out=JSON.parse(Buffer.concat(chunks).toString());
          if(!out.id||(ntfy&&out.topic!==config.topic))throw Error();
          resolve();
        }catch{reject(Error('Invalid push response'));}
      });
    });
    req.on('error',reject);
    req.end(data);
  });
}
module.exports={register,read,supports,bind,resolve,validate,publish,address};

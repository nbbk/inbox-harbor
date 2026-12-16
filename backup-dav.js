'use strict';
const https=require('node:https');
const fs=require('node:fs');
const {pipeline}=require('node:stream/promises');
const {createHash}=require('node:crypto');
const {endpoint}=require('./imap');

function config(input){
  const {url,username,password,automatic}=input||{};
  if(typeof url!=='string'||url.length>2048||/[?#\\\s]/.test(url)||!/^https:\/\//i.test(url))throw Error();
  const u=new URL(url);
  if(u.username||u.password||u.port||!/^([a-z0-9-]+\.)+[a-z]{2,63}$/.test(u.hostname))throw Error();
  if(typeof username!=='string'||!username.trim()||username.length>256||/[:\r\n\0]/.test(username)||
     typeof password!=='string'||!password||password.length>1024||/[\r\n\0]/.test(password)||typeof automatic!=='boolean')throw Error();
  if(!u.pathname.endsWith('/'))u.pathname+='/';
  return {url:u.href,username,password,automatic};
}
async function transfer(settings,file,id,lookup,request=https.request){
  const {url,username,password}=config(settings);
  const u=new URL(url);
  const pin=await endpoint(u.hostname,lookup);
  const stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.nlink!==1||stat.size<=48)throw Error();
  const signal=AbortSignal.timeout(300000);
  const options={hostname:pin.host,...pin.tls,agent:false,path:u.pathname+id,signal};
  const headers={Host:u.hostname,Authorization:'Basic '+Buffer.from(username+':'+password).toString('base64')};
  let local=createHash('sha256'),remote=createHash('sha256');
  async function send(method){
    let req,conflict;
    const response=new Promise((resolve,reject)=>{
      const extra=method==='PUT'?{'If-None-Match':'*','Content-Length':stat.size,'Content-Type':'application/octet-stream'}:{'Cache-Control':'no-cache'};
      req=request({...options,method,headers:{...headers,...extra}},res=>{
        if(method==='PUT'&&res.statusCode===412)conflict=res;
        resolve(res);
      });
      req.once('error',reject);
      req.setTimeout(30000,()=>req.destroy(Error('Timeout')));
    });
    if(!req)return response;
    try{
      if(method==='GET'){req.end();return await response;}
      const stream=fs.createReadStream(file,{flags:fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW});
      const [res]=await Promise.all([response,pipeline(stream,async function*(chunks){
        for await(const chunk of chunks){local.update(chunk);yield chunk;}
      },req,{signal})]);
      return res;
    }catch(error){
      req.destroy();
      if(conflict&&!signal.aborted)return conflict;
      throw error;
    }
  }
  const put=await send('PUT');
  put.destroy();
  // A previous conditional PUT may have succeeded before its verification failed.
  // Never replace the remote object. Accept a conflict only after exact readback.
  if(![200,201,204,412].includes(put.statusCode))throw Error();
  if(put.statusCode===412){
    // The peer may reject the PUT before consuming the request body.
    local=createHash('sha256');
    let bytes=0;
    for await(const chunk of fs.createReadStream(file,{flags:fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW,signal})){
      bytes+=chunk.length;
      local.update(chunk);
    }
    if(bytes!==stat.size)throw Error();
  }
  const get=await send('GET');
  let size=0;
  try{
    if(get.statusCode!==200)throw Error();
    for await(const chunk of get){
      size+=chunk.length;
      if(size>stat.size)throw Error();
      remote.update(chunk);
    }
  }finally{get.destroy();}
  if(size!==stat.size||remote.digest('hex')!==local.digest('hex'))throw Error();
}
function service(storage,auth){
  const read=()=>{
    const raw=auth.setting('backup_dav');
    return raw?storage.decrypt(raw):null;
  };
  function view(){
    const data=read();
    if(!data)return {configured:false};
    const {url,username,automatic,last}=data;
    return {configured:true,url,username,automatic,last};
  }
  function save(input,actor){
    const data=input?config(input):null;
    auth.setSetting('backup_dav',data?storage.encrypt(data):'');
    auth.audit(actor,data?'backup.dav.save':'backup.dav.remove','instance');
    return view();
  }
  async function upload(actor,file,id,auto){
    const data=read();
    if(auto&&!data?.automatic)return;
    if(!data)throw Error();
    let ok=false;
    try{
      await module.exports.transfer(data,file,id);
      ok=true;
    }finally{
      data.last={ok,id,at:Date.now()};
      if(auto || data.pending?.id===id){
        if(ok)delete data.pending;
        else data.pending={id,after:Date.now()+15*60*1000};
      }
      auth.setSetting('backup_dav',storage.encrypt(data));
      auth.audit(actor,ok?'backup.dav.verified':'backup.dav.failed','instance',id);
    }
  }
  function automaticState(latestId){
    const data=read();
    if(!data?.automatic)return {state:'off'};
    if(!latestId)return {state:'waiting'};
    if(data.pending?.id===latestId && Number.isSafeInteger(data.pending.after))
      return {state:'pending',after:data.pending.after};
    if(data.last?.id===latestId && data.last.ok)return {state:'verified',at:data.last.at};
    return {state:'unknown'};
  }
  return {view,save,upload,automaticState};
}
module.exports={service,transfer,config};

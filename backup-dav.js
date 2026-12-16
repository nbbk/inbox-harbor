'use strict';
const https=require('node:https');
const fs=require('node:fs');
const {pipeline}=require('node:stream/promises');
const {createHash}=require('node:crypto');
const {endpoint}=require('./imap');
const {meta}=require('./settings-meta');
const {classify}=require('./backup-diagnostics');
const backupPattern=/^(manual|auto)-(\d{13})-[a-f0-9]{24}\.ihb$/;
const MAX_REMOTE_BYTES=4*1024*1024*1024;
function httpError(stage,status){
  return Object.assign(Error('WebDAV HTTP '+status),{httpStatus:status,diagStage:stage});
}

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
  if(![200,201,204,412].includes(put.statusCode))throw httpError('upload',put.statusCode);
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
    if(get.statusCode!==200)throw httpError('upload',get.statusCode);
    for await(const chunk of get){
      size+=chunk.length;
      if(size>stat.size)throw Error();
      remote.update(chunk);
    }
  }finally{get.destroy();}
  if(size!==stat.size||remote.digest('hex')!==local.digest('hex'))
    throw Object.assign(Error('Remote readback mismatch'),{diagStage:'upload',diagCode:'DAV_CONFLICT'});
}
async function davRequest(settings,method,suffix,extraHeaders,lookup,request=https.request,body){
  const {url,username,password}=config(settings);
  const u=new URL(url);
  const pin=await endpoint(u.hostname,lookup);
  const signal=AbortSignal.timeout(300000);
  return new Promise((resolve,reject)=>{
    const req=request({hostname:pin.host,...pin.tls,agent:false,path:u.pathname+suffix,signal,method,
      headers:{Host:u.hostname,Authorization:'Basic '+Buffer.from(username+':'+password).toString('base64'),...extraHeaders}},resolve);
    req.once('error',reject);
    req.setTimeout(30000,()=>req.destroy(Error('Timeout')));
    req.end(body);
  });
}
// List backup packages in the configured remote directory (item 06).
// Only names matching the local backup pattern are returned; anything else
// in the directory is ignored rather than offered for restore.
async function listRemote(settings,lookup,request){
  const body='<?xml version="1.0" encoding="utf-8"?><propfind xmlns="DAV:"><prop><getcontentlength/><getlastmodified/><resourcetype/></prop></propfind>';
  const res=await davRequest(settings,'PROPFIND','',
    {Depth:'1','Content-Type':'application/xml; charset=utf-8','Content-Length':Buffer.byteLength(body)},lookup,request,body);
  let text='';
  try{
    if(![200,207].includes(res.statusCode))throw httpError('list',res.statusCode);
    for await(const chunk of res){
      text+=chunk;
      if(text.length>4*1024*1024)throw Object.assign(Error('Remote listing too large'),{diagStage:'list',diagCode:'FORMAT'});
    }
  }finally{res.destroy();}
  const items=[];
  for(const block of text.split(/<(?:[a-z0-9]+:)?response[ >]/i).slice(1)){
    const href=/<(?:[a-z0-9]+:)?href>([^<]+)</i.exec(block)?.[1];
    if(!href)continue;
    let name;
    try{name=decodeURIComponent(href.replace(/\/+$/,'').split('/').pop());}catch{continue;}
    if(!backupPattern.test(name))continue;
    const size=Number(/<(?:[a-z0-9]+:)?getcontentlength>(\d+)</i.exec(block)?.[1]);
    const modified=/<(?:[a-z0-9]+:)?getlastmodified>([^<]+)</i.exec(block)?.[1];
    const at=modified?Date.parse(modified):NaN;
    items.push({id:name,bytes:Number.isSafeInteger(size)?size:null,
      created:Number(backupPattern.exec(name)[2]),modifiedAt:Number.isNaN(at)?null:at});
    if(items.length>=1000)break;
  }
  return items.sort((a,b)=>b.created-a.created);
}
// Download one remote package into `dest` (which must not exist yet),
// verifying size cap and the IHB1 archive header before publishing it.
async function downloadRemote(settings,id,dest,lookup,request){
  if(!backupPattern.test(id))throw Object.assign(Error('Invalid backup id'),{diagStage:'download',diagCode:'FORMAT'});
  const res=await davRequest(settings,'GET',id,{'Cache-Control':'no-cache'},lookup,request);
  const part=dest+'.part-'+require('node:crypto').randomBytes(6).toString('hex');
  try{
    if(res.statusCode!==200)throw httpError('download',res.statusCode);
    const hash=createHash('sha256');
    let size=0;
    const out=require('node:fs').createWriteStream(part,{flags:'wx',mode:0o600});
    await pipeline(res,async function*(chunks){
      for await(const chunk of chunks){
        size+=chunk.length;
        if(size>MAX_REMOTE_BYTES)throw Object.assign(Error('Remote backup too large'),{diagStage:'download',diagCode:'FORMAT'});
        hash.update(chunk);
        yield chunk;
      }
    },out);
    const fd=fs.openSync(part,'r');
    const head=Buffer.alloc(4);
    try{fs.readSync(fd,head,0,4,0);}finally{fs.closeSync(fd);}
    if(size<=48||head.toString('ascii')!=='IHB1')
      throw Object.assign(Error('Invalid remote file'),{diagStage:'download',diagCode:'FORMAT'});
    fs.renameSync(part,dest);
    return {id,bytes:size,sha256:hash.digest('hex')};
  }catch(error){
    res.destroy();
    fs.rmSync(part,{force:true});
    if(!error.diagStage)error.diagStage='download';
    throw error;
  }
}
function service(storage,auth){
  const read=()=>{
    const raw=auth.setting('backup_dav');
    return raw?storage.decrypt(raw):null;
  };
  function view(){
    const data=read();
    const defaults={configured:false,automatic:false};
    if(!data)return {configured:false,meta:meta({source:'unset',defaults})};
    const {url,username,automatic,last,updatedAt}=data;
    return {configured:true,url,username,automatic,last,
      meta:meta({source:'site',defaults,updatedAt:updatedAt||null})};
  }
  function save(input,actor){
    const data=input?{...config(input),updatedAt:Date.now()}:null;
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
  async function list(actor){
    const data=read();
    if(!data)throw Object.assign(Error('WebDAV not configured'),{diagStage:'list',diagCode:'DAV'});
    const items=await module.exports.listRemote(data);
    return {items};
  }
  async function download(actor,id,dir){
    const data=read();
    if(!data)throw Object.assign(Error('WebDAV not configured'),{diagStage:'download',diagCode:'DAV'});
    const dest=require('node:path').join(dir,id);
    if(fs.existsSync(dest))return {id,exists:true};
    try{
      const result=await module.exports.downloadRemote(data,id,dest);
      auth.audit(actor,'backup.dav.downloaded','instance',id,{bytes:result.bytes});
      return {...result,exists:false};
    }catch(error){
      try{auth.audit(actor,'backup.download.failed','instance',id,
        {stage:error.diagStage||'download',code:classify(error,error.diagStage||'download')});}catch{}
      throw error;
    }
  }
  function pending(){
    const data=read();
    return data?.pending?.id?{id:data.pending.id,after:data.pending.after||null}:null;
  }
  return {view,save,upload,automaticState,list,download,pending};
}
module.exports={service,transfer,config,listRemote,downloadRemote,backupPattern};

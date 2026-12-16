'use strict';
const http=require('node:http');
const {checkRelease,preflight}=require('./version-check');
const {verifyPassword}=require('./auth');
function control(input){
  return new Promise((resolve,reject)=>{
    const body=input?JSON.stringify(input):'';
    const req=http.request({socketPath:'/run/inboxharbor-updater/control.sock',
      method:input?'POST':'GET',path:input?'/install':'/status',
      headers:{'Content-Length':Buffer.byteLength(body)},signal:AbortSignal.timeout(5000)},res=>{
      let text='';
      res.on('error',reject);
      res.on('data',chunk=>{text+=chunk;});
      res.on('end',()=>{
        try{
          if(res.statusCode!==(input?202:200))throw Error();
          resolve(input?{}:JSON.parse(text));
        }catch(e){reject(e);}
      });
    });
    req.on('error',reject);req.end(body);
  });
}
const allowed=phase=>['idle','failed','complete','reverted'].includes(phase);
function registerUpgrade(app,storage,auth,backups,wait,token,client=control){
  const url='/api/v1/system/upgrade';
  const enabled=process.env.INBOXHARBOR_UPDATER==='1';
  let running=false;
  function owner(req,res,next){
    res.set('Cache-Control','no-store');
    if(req.user?.role!=='owner')return res.status(403).json({message:'仅限 Owner'});
    next();
  }
  app.get(url,owner,async(req,res)=>{
    if(!enabled)return res.json({phase:'disabled'});
    try{
      const {phase,at,reason}=await client();
      if(!['idle','checking','pulling','verifying','switching','rollback','failed','complete','reverted','emergency'].includes(phase))return res.json({phase:'offline'});
      const failure=!running&&phase==='failed'&&['request','instance','release','image','backup','changed','interrupted'].includes(reason)?reason:undefined;
      res.json({phase:running?'preparing':phase,at:Number.isSafeInteger(at)&&at>0&&at<=8640000000000000?at:undefined,failure,ready:!running&&allowed(phase)});
    }catch{res.json({phase:'offline'});}
  });
  app.post(url,owner,async(req,res)=>{
    const fail=(code,message)=>res.status(code).json({message});
    if(!enabled)return fail(409,'未启用独立升级服务');
    if(running)return fail(409,'已有任务正在进行');
    const {password,digest}=req.body||{};
    if(typeof password!=='string'||password.length>512||typeof digest!=='string'||!/^sha256:[a-f0-9]{64}$/.test(digest))
      return fail(400,'请输入密码并重新检查版本');
    if(wait(req,'upgrade',req.user.id))return fail(429,'请稍后重试');
    running=true;
    try{
      const current=()=>auth.db.prepare("SELECT password_hash FROM users WHERE id=? AND role='owner' AND enabled=1").get(req.user.id)?.password_hash;
      const hash=current();
      if(!hash||!await verifyPassword(password,hash))return fail(403,'密码验证失败');
      if(!allowed((await client()).phase))return fail(409,'请先处理当前升级任务');
      const info=await preflight(storage);
      if(!info.nodeSupported||info.queryOnly||!info.capacity.sufficient)return fail(409,'本机预检未通过');
      const release=await checkRelease({version:require('./package.json').version,schema:info.schema,
        revision:process.env.INBOXHARBOR_REVISION,publicKey:process.env.INBOXHARBOR_RELEASE_PUBLIC_KEY});
      if(release.state!=='newer'||release.signature?.status!=='verified'||!release.signature.compatible||
        release.signature.digest!==digest)return fail(409,'目标版本、签名或兼容性检查未通过');
      const {id}=await backups.beforeUpgrade(req.user);
      if(hash!==current()||auth.session(token(req))?.id!==req.user.id)return fail(403,'登录已变化，请重新验证');
      auth.audit(req.user,'upgrade.request','instance',id,{digest});
      await client({digest,backup:id});
      res.status(202).json({success:true});
    }catch{fail(503,'升级请求未确认，请检查备份与升级服务状态');}
    finally{running=false;}
  });
}
module.exports={registerUpgrade};

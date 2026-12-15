'use strict';
const fs=require('node:fs'),path=require('node:path');
const {randomBytes}=require('node:crypto');
const {Worker}=require('node:worker_threads');
const pattern=/^(manual|auto)-(\d{13})-[a-f0-9]{24}\.ihb$/;
function registerBackups(app,storage,auth){
  const url='/api/v1/system/backups',dir=path.join(storage.directory,'online-backups');
  const dav=require("./backup-dav").service(storage,auth);
  let active,timer,stopped=false,retryAt=0;
  const settings=()=>JSON.parse(auth.setting('backup_schedule','{"intervalHours":0,"keep":7}'));
  function ensure(){
    fs.mkdirSync(dir,{recursive:true,mode:0o700});
    const stat=fs.lstatSync(dir);
    if(!stat.isDirectory()||(process.platform!=='win32'&&(stat.mode&0o077)))throw Error('Unsafe directory');
  }
  function list(){
    ensure();
    return fs.readdirSync(dir).filter(id=>pattern.test(id)).flatMap(id=>{
      const stat=fs.lstatSync(path.join(dir,id));
      return stat.isFile()&&stat.nlink===1?[{id,bytes:stat.size,created:Number(pattern.exec(id)[2])}]:[];
    }).sort((a,b)=>b.created-a.created);
  }
  function job(actor,kind,existing){
    ensure();
    const id=existing||kind+'-'+Date.now()+'-'+randomBytes(12).toString('hex')+'.ihb';
    const action='backup.'+kind;
    active=new Promise((resolve,reject)=>{
      const worker=new Worker(require.resolve('./snapshot'),{workerData:{
        snapshotJob:true,preview:kind==='preview'?storage.dbPath:null,dir,file:path.join(dir,id),key:storage.key,source:existing?null:storage.dbPath
      }});
      let summary;
      worker.once('message',result=>{summary=result;});
      worker.once('error',()=>{summary=null;});
      worker.once('exit',code=>!code&&summary?resolve(summary):reject(Error('Backup failed')));
    }).then(async summary=>{
      if(kind==='upload')await dav.upload(actor,path.join(dir,id),id,false);
      if(kind==='auto'){
        try{await dav.upload(actor,path.join(dir,id),id,true);}
        catch{console.warn('WebDAV 上传未验证，请检查后台异地备份状态');}
      }
      if(kind==='auto'){
        const {keep}=settings();
        if(Number.isInteger(keep)&&keep>=1&&keep<=30){
          for(const old of list().filter(x=>x.id.startsWith('auto-')&&x.id!==id).slice(keep-1))
            fs.unlinkSync(path.join(dir,old.id));
        }
      }
      auth.audit(actor,action,'instance',id);
      return kind==='preview'?{success:true,id,...summary}:{success:true,id,summary};
    }).catch(error=>{
      auth.audit(actor,action+'.failed','instance',id);
      throw error;
    }).finally(()=>{active=null;});
    return active;
  }
  function route(fn){
    return async(req,res)=>{
      res.set('Cache-Control','private, no-store');
      if(req.user?.role!=='owner')return res.status(403).json({message:'仅限 Owner'});
      if(stopped||active&&req.method!=='GET')return res.status(409).json({message:'任务进行中，请稍后重试'});
      try{
        if(req.params.id&&!list().some(x=>x.id===req.params.id))return res.status(404).json({message:'备份不存在'});
        await fn(req,res);
      }catch{
        if(!res.headersSent)res.status(500).json({message:'操作失败，请检查备份完整性、目录权限、可用空间和主密钥'});
      }
    };
  }
  app.get(url+'/webdav',route((req,res)=>res.json(dav.view())));
  app.put(url+'/webdav',route((req,res)=>{
    try{res.json(dav.save(req.body||{},req.user));}
    catch{res.status(400).json({message:'请填写 HTTPS 公网域名目录、用户名和应用密码，仅支持 443 端口'});}
  }));
  app.delete(url+'/webdav',route((req,res)=>res.json(dav.save(null,req.user))));
  app.post(url+'/:id/upload',route(async(req,res)=>{
    if(!dav.view().configured)return res.status(400).json({message:'请先配置 WebDAV'});
    try{res.json(await job(req.user,'upload',req.params.id));}
    catch{res.status(502).json({message:'上传或校验失败，请检查备份、目录、读写权限及是否已存在同名文件'});}
  }));
  app.get(url,route((req,res)=>res.json({success:true,items:list(),settings:settings(),busy:!!active})));
  app.put(url,route((req,res)=>{
    const {intervalHours,keep}=req.body||{};
    if(![0,6,12,24,168].includes(intervalHours)||!Number.isInteger(keep)||keep<1||keep>30)
      return res.status(400).json({message:'间隔或保留份数无效'});
    auth.setSetting('backup_schedule',JSON.stringify({intervalHours,keep}));
    auth.audit(req.user,'backup.schedule','instance',null,{intervalHours,keep});
    retryAt=0;
    res.json({success:true});
  }));
  app.post(url,route(async(req,res)=>res.json(await job(req.user,'manual'))));
  app.post(url+'/:id/preview',route(async(req,res)=>res.json(await job(req.user,'preview',req.params.id))));
  app.post(url+'/:id/verify',route(async(req,res)=>res.json(await job(req.user,'verify',req.params.id))));
  app.get(url+'/:id/download',route((req,res)=>{
    const id=req.params.id;
    auth.audit(req.user,'backup.download','instance',id);
    res.download(path.resolve(dir,id),id,{cacheControl:false,dotfiles:'allow'},err=>{
      if(err&&!res.headersSent)res.status(500).end();
    });
  }));
  async function tick(){
    if(stopped||active||Date.now()<retryAt)return;
    try{
      const {intervalHours}=settings();
      if(!intervalHours)return;
      const last=list().find(x=>x.id.startsWith('auto-'));
      if(!last||Date.now()-last.created>=intervalHours*3600000)await job('system','auto');
    }catch{
      retryAt=Date.now()+900000;
      console.warn('自动备份未完成，15 分钟后重试');
    }
  }
  return {beforeUpgrade(actor){
    if(stopped||active)throw Error('Busy');
    return job(actor,'manual');
  },tick,start(){timer=setInterval(tick,60000).unref();},stop(){stopped=true;clearInterval(timer);return active?.catch(()=>{});}};
}
module.exports={registerBackups};

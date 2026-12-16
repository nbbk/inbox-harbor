const { readLegalSettings, registerLegalRoutes } = require('./legal');
const { meta: settingsMeta } = require('./settings-meta');
const MAX_LOGO_BYTES = 128 * 1024;
function validateLogo(value) {
  if (value === '') return '';
  if (typeof value !== 'string' || value.length > Math.ceil(MAX_LOGO_BYTES / 3) * 4 + 40) throw new Error('Logo 最大为 128 KB');
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) throw new Error('Logo 仅支持 PNG、JPEG 或 WebP 图片');
  const bytes = Buffer.from(match[2], 'base64');
  if (bytes.length > MAX_LOGO_BYTES || bytes.toString('base64') !== match[2]) throw new Error('Logo 图片编码无效或超过 128 KB');
  const valid = match[1] === 'png'
    ? bytes.length >= 24 && bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
    : match[1] === 'jpeg'
      ? bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 && bytes.at(-2) === 255 && bytes.at(-1) === 217
      : bytes.length >= 16 && bytes.toString('ascii',0,4) === 'RIFF' && bytes.toString('ascii',8,12) === 'WEBP';
  if (!valid) throw new Error('Logo 图片格式与内容不匹配');
  return value;
}
const DEFAULT_SITE_NAME = 'InboxHarbor';
function validateSiteName(value) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) throw new Error('站点名称必须为文本，且不能包含控制字符');
  const name = value.trim();
  if ([...name].length > 60) throw new Error('站点名称最多 60 个字符');
  return name || DEFAULT_SITE_NAME;
}
function readSiteName(auth) {
  return auth.setting('branding_site_name', DEFAULT_SITE_NAME) || DEFAULT_SITE_NAME;
}
function registerBrandingRoutes(app, auth) {
  require('./pwa').register(app,auth,readSiteName);
  const helpPath="/api/v1/site-help";
  const readHelp=()=>JSON.parse(auth.setting("site_help_v1",'{"revision":0,"member":"","owner":""}'));
  const helpDefaults={member:"",owner:""};
  app.get(helpPath,(req,res)=>{
    if(!req.user)return res.sendStatus(401);
    const data=readHelp();
    res.set("Cache-Control","private, no-store").json(req.user.role==="owner"
      ?{...data,defaults:helpDefaults,source:data.revision?"site":"default",
        meta:settingsMeta({source:data.revision?"site":"default",defaults:helpDefaults,updatedAt:data.updatedAt||null})}
      :{member:data.member});
  });
  app.put(helpPath,(req,res)=>{
    if(req.user?.role!=="owner")return res.status(403).json({message:"仅 Owner 可以修改帮助"});
    const {revision,member,owner}=req.body||{};
    if(!Number.isSafeInteger(revision)||[member,owner].some(text=>typeof text!=="string"||text.length>4000||/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(text)))
      return res.status(400).json({message:"每份说明最多 4000 个字符，请移除控制字符"});
    const next={revision:revision+1,member:member.trim(),owner:owner.trim(),updatedAt:new Date().toISOString()};
    auth.db.exec("BEGIN IMMEDIATE");
    try {
      if(readHelp().revision!==revision){
        auth.db.exec("ROLLBACK");
        return res.status(409).json({message:"说明已更新，请先复制草稿，再重新加载核对"});
      }
      auth.setSetting("site_help_v1",JSON.stringify(next));
      auth.audit(req.user,"instance.help.updated","instance",null,{revision:next.revision,hasMember:!!next.member,hasOwner:!!next.owner});
      auth.db.exec("COMMIT");
    } catch {
      auth.db.exec("ROLLBACK");
      return res.status(500).json({message:"帮助保存失败，请重新加载核对"});
    }
    res.set("Cache-Control","no-store").json(next);
  });
  const readNotice = () => JSON.parse(auth.setting("site_notice",'{"revision":0,"text":""}'));
  const noticeView=(ownerView)=>{const data=readNotice();
    if(!ownerView)return {text:data.text,revision:data.revision};
    const defaults={text:""};
    return {...data,defaults,source:data.revision?"site":"default",
      meta:settingsMeta({source:data.revision?"site":"default",defaults,updatedAt:data.updatedAt||null})};};
  app.get("/api/v1/notice",(req,res)=>{
    res.set("Cache-Control","no-store").json(noticeView(req.user?.role==="owner"));
  });
  app.put("/api/v1/notice",(req,res)=>{
    if(req.user?.role!=="owner")return res.status(403).json({message:"仅 Owner 可以发布公告"});
    const body=req.body;
    if(typeof body?.text!=="string"||!Number.isSafeInteger(body.revision)||
       [...body.text].length>500||/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(body.text))
      return res.status(400).json({message:"公告最多 500 个字符，请移除控制字符"});
    const text=body.text.trim();
    try {
      auth.db.exec("BEGIN IMMEDIATE");
      try {
        const current=readNotice();
        if(current.revision!==body.revision){
          auth.db.exec("ROLLBACK");
          return res.status(409).json({message:"公告已变更，请重新加载并核对后再发布"});
        }
        const next={text,revision:current.revision+1,updatedAt:new Date().toISOString()};
        auth.setSetting("site_notice",JSON.stringify(next));
        auth.audit(req.user,text?"instance.notice.published":"instance.notice.removed","instance",null,{revision:next.revision});
        auth.db.exec("COMMIT");
        return res.json(noticeView(true));
      } catch(error){auth.db.exec("ROLLBACK");throw error;}
    } catch {return res.status(500).json({message:"公告保存失败，请重新加载后核对"});}
  });
  registerLegalRoutes(app, auth, readSiteName);
  const read = () => ({ success: true, logoDataUrl: auth.setting('branding_logo', ''), siteName: readSiteName(auth), legal: readLegalSettings(auth) });
  app.get('/api/auth/branding', (req,res) => { res.set('Cache-Control','no-store'); res.json(read()); });
  const keys={siteName:'branding_site_name',logoDataUrl:'branding_logo'};
  const validate={siteName:validateSiteName,logoDataUrl:validateLogo};
  function field(name,value){
    const key=keys[name];
    const meta=JSON.parse(auth.setting(key+'_history','{}'));
    const digest=require('node:crypto').createHash('sha256').update(value).digest('hex');
    const current=meta.digest===digest;
    const configured=auth.setting(key)!==null;
    const fieldDefaults={siteName:DEFAULT_SITE_NAME,logoDataUrl:''};
    return {revision:(meta.version||'initial')+':'+digest,configured,
      updatedAt:current?meta.updatedAt:null,canUndo:current&&typeof meta.previous==='string',
      source:configured?'site':'default',defaults:{[name]:fieldDefaults[name]},
      meta:settingsMeta({source:configured?'site':'default',defaults:{[name]:fieldDefaults[name]},
        updatedAt:current?meta.updatedAt:null})};
  }
  function details(){
    const state=read();
    state.fields=Object.fromEntries(Object.keys(keys).map(k=>[k,field(k,state[k])]));
    return state;
  }
  function owner(req,res,next){
    res.set('Cache-Control','no-store');
    if(req.user?.role!=='owner')return res.status(403).json({success:false,message:'仅 Owner 可以管理站点品牌'});
    next();
  }
  app.get('/api/v1/branding',owner,(req,res)=>res.json(details()));
  app.put('/api/v1/branding',owner,(req,res)=>{
    const body=req.body||{};
    const undo=Object.hasOwn(body,'undo');
    const fields=Object.keys(keys).filter(k=>Object.hasOwn(body,k));
    if(undo&&!fields.length&&typeof body.undo==='string'&&Object.hasOwn(keys,body.undo))fields.push(body.undo);
    else if(undo||!fields.length)return res.status(400).json({message:'请提供站点名称或 Logo'});
    const values={};
    try{
      if(!undo)for(const k of fields)values[k]=validate[k](body[k]);
    }catch(error){return res.status(400).json({message:error.message});}
    try{
      auth.db.exec('BEGIN IMMEDIATE');
      const before=details();
      for(const k of fields){
        const meta=before.fields[k];
        if(body.revisions?.[k]!==meta.revision||(undo&&!meta.canUndo)){
          auth.db.exec('ROLLBACK');
          return res.status(409).json({code:'BRAND_CONFLICT',message:'品牌设置已变化，请重新读取并核对。'});
        }
        if(undo)values[k]=validate[k](JSON.parse(auth.setting(keys[k]+'_history')).previous);
      }
      const changed=fields.filter(k=>before[k]!==values[k]);
      for(const k of changed){
        auth.setSetting(keys[k],values[k]);
        auth.setSetting(keys[k]+'_history',JSON.stringify({
          digest:require('node:crypto').createHash('sha256').update(values[k]).digest('hex'),
          version:require('node:crypto').randomUUID(),updatedAt:new Date().toISOString(),
          previous:undo?null:before[k]
        }));
      }
      if(changed.length)auth.audit(req.user,'instance.branding.updated','instance',null,
        {logoChanged:changed.includes('logoDataUrl'),nameChanged:changed.includes('siteName'),undo});
      const result=details();
      auth.db.exec('COMMIT');
      res.json(result);
    }catch{
      if(auth.db.isTransaction)auth.db.exec('ROLLBACK');
      res.status(500).json({message:'品牌设置保存失败，请重新读取后核对。'});
    }
  });
}
module.exports = { registerBrandingRoutes, validateLogo, validateSiteName, readSiteName };

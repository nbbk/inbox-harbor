const express = require("express");
const fs = require("fs");
const path = require("path");
const tls = require("tls");
const http = require("http");
const https = require("https");
const crypto = require("crypto");
const {
  CHANNELS,
  publicConfig,
  send,
  sendAll,
  messageFor,
  createShareToken,
  verifyShareToken,
  notificationDeliveryKey,
  clearOAuthSecrets,
  validateChannelPolicy,
} = require("./notifications");
const { Storage } = require("./storage");
const { AuthService } = require("./auth");
const { BoundedAuthRateLimiter } = require("./auth-rate-limiter");
const { loadOrCreateAdminToken } = require("./instance-config");
const { acquireInstanceLock, dataDirectory } = require("./instance-lock");
const { loadTenantState, enforceQuota } = require("./tenant-state");
const { accountHealth, safeFailure, isoTime } = require("./health-status");
const { registerBrandingRoutes, readSiteName: brandingReadSiteName } = require("./branding");
const readSiteName = brandingReadSiteName || ((auth) => auth.setting("branding_site_name", "InboxHarbor") || "InboxHarbor");
const { DEFAULT_POLICY, normalizePolicy, isQuiet, quietEndsAt, explainMatches, matchingChannelIds, dedupeKey } = require("./notification-policy");
const { UserRepository, listAllAccountsWithUser } = require("./repository");
const { recoverInterruptedRestore } = require("./migration-service");
const {
  detectProvider,
  normalizeProvider,
  supportsOAuth,
  validateOAuthIdentity,
} = require("./providers");
const {
  resolveConnectorConfig,
  toPublicConnectorConfig,
  updateStoredConnectorConfig,
} = require("./connector-config");
const {
  cleanMailText,
  getGmailBody,
  MAIL_CATEGORIES,
  publicMail,
  sortMailsNewestFirst,
} = require("./mail-utils");
const {
  clearGmailBootstrap,
  fetchGmailIncremental,
  fetchMicrosoftDelta,
  getPendingGmailBootstrap,
  stageGmailBootstrap,
} = require("./mail-sync");

const app = express();
// Item 26: every JSON error also carries a stable code; the front end maps
// it to English while `message` keeps the detailed Chinese text.
const ihErrors=require("./public/error-messages.js");
app.use((req,res,next)=>{
  const json=res.json.bind(res);
  res.json=(body)=>{
    if(body&&typeof body==="object"&&!body.code&&!body.reason&&(res.statusCode>=400||body.success===false))
      body={...body,code:ihErrors.classify(res.statusCode,body.message||body.error?.label)};
    return json(body);
  };
  next();
});
if(process.env.TRUST_PROXY==='true')app.set('trust proxy',1);
const PORT = process.env.PORT || 5555;
const HOST = process.env.HOST || "127.0.0.1";
const DATA_DIR = dataDirectory(process.env.DATA_DIR || __dirname);
// The executable path must claim ownership before reading keys, opening SQLite or
// migrating schema. Requiring this module for tests deliberately stays lock-free.
let activeServer = null;
let leaseExitHandler = (code) => process.exit(code), leaseLossStopping = false;
function lockOptions(options = {}) { return { ...options, onLost: stopAfterLeaseLoss }; }
function stopAfterLeaseLoss(error) { if (leaseLossStopping) return; leaseLossStopping = true; console.error(`InboxHarbor 已失去 DATA_DIR 租约：${error.message}`); clearInterval(backgroundPollTimer); shutdown(activeServer, () => leaseExitHandler(1)); }
let instanceLock = require.main === module ? acquireInstanceLock(DATA_DIR, lockOptions()) : null;
if (instanceLock) recoverInterruptedRestore(DATA_DIR);
if (instanceLock) require("./snapshot-restore").applyPendingSnapshotRestore(DATA_DIR);
const adminCredential = loadOrCreateAdminToken(DATA_DIR);
const ADMIN_TOKEN = adminCredential.token;
let authService;
function readSessionToken(req){return (req.get('cookie')||'').match(/(?:^|;\s*)inboxharbor_session=([^;]+)/)?.[1]||'';}
const authLimiter=new BoundedAuthRateLimiter({limit:Math.max(1,Number(process.env.AUTH_RATE_LIMIT)||5),globalLimit:Math.max(20,Number(process.env.AUTH_RATE_LIMIT)||5)});
function authWait(req,scope,identity){return authLimiter.consume(scope,req.ip,identity).retryAfter;}
function sameOrigin(req){const origin=req.get('origin');if(!origin)return true;const hostOrigin=`${req.protocol}://${req.get('host')}`;try{return origin===hostOrigin||origin===new URL(PUBLIC_BASE_URL||hostOrigin).origin;}catch{return origin===hostOrigin;}}
if (adminCredential.created) {
  console.log("\n🔑 首次启动已生成管理口令（已持久保存）：");
  console.log(`   ${ADMIN_TOKEN}`);
  console.log("   忘记时运行：npm run credentials\n");
}

// InboxHarbor is deliberately local-first. Do not expose this service to a LAN.
// Compose endpoints accept base64 attachments (10 MiB decoded cap in
// outgoing-mail.js); everything else keeps the tight default limit.
app.use(["/api/mails/send","/api/v1/outbox","/api/v1/drafts"],express.json({ limit: "16mb" }));
app.use(express.json({ limit: "512kb" }));
app.use(express.urlencoded({ extended: true, limit: "512kb" }));
app.post('/api/auth/bootstrap', async (req,res) => { try { if ((req.get('authorization')||'').replace(/^Bearer\s+/i,'') !== ADMIN_TOKEN) return res.status(403).json({success:false,message:'需要紧急恢复口令'}); const user=await authService.bootstrapOwner(req.body.email,req.body.password);res.json({success:true,user}); } catch(e){res.status(400).json({success:false,message:e.message});} });
app.post('/api/auth/login', async (req,res) => { if(!sameOrigin(req))return res.status(403).json({success:false,message:'跨站写操作已被拒绝'});const wait=authWait(req,'login',String(req.body.email||'').trim());if(wait){res.set('Retry-After',String(wait));return res.status(429).json({success:false,message:'尝试过于频繁'});}try { const result=await authService.login(req.body.email,req.body.password,require('./session-devices').label(req.get('user-agent')),req.body.otp);if(result.requiresTotp)return res.set('Cache-Control','no-store').json({requiresTotp:true});authLimiter.clearIdentity('login',req.ip,req.body.email);res.cookie('inboxharbor_session',result.token,{httpOnly:true,sameSite:'lax',secure:process.env.NODE_ENV==='production',path:'/'});res.json({success:true,user:result.user}); }catch(e){if(e.code==='KDF_BUSY')return res.status(429).json({success:false,message:e.message});res.status(401).json({success:false,message:e.message});} });
app.post('/api/auth/logout',(req,res)=>{if(!sameOrigin(req))return res.status(403).json({success:false,message:'跨站写操作已被拒绝'});authService.logout(readSessionToken(req));res.clearCookie('inboxharbor_session',{path:'/'});res.json({success:true});});
app.use("/api", (req, res, next) => {
  if(['/auth/config','/auth/register','/auth/invitations/accept','/auth/recovery/reset','/auth/branding'].includes(req.path))return next();
  const supplied = (req.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const left = Buffer.from(supplied);
  const right = Buffer.from(ADMIN_TOKEN);
  // The emergency token is deliberately not a normal-business credential.
  if(req.path.startsWith('/v1/recovery/')&&supplied&&left.length===right.length&&crypto.timingSafeEqual(left,right))return next();
  const session=authService?.session(readSessionToken(req));
  // This optional assertion can only narrow access. Authentication always uses the cookie.
  const expected=req.get('X-InboxHarbor-User');
  if(session&&expected!==undefined&&expected!==session.id)
    return res.status(401).json({success:false,sessionChanged:true,message:'登录账号已切换，请重新登录'});
  if(session){req.user=session;return next();}
  res.status(401).json({ success: false, message: "请输入本机访问口令" });
});
app.use('/api',(req,res,next)=>{if(['GET','HEAD','OPTIONS'].includes(req.method)||!req.user||sameOrigin(req))return next();return res.status(403).json({success:false,message:'跨站写操作已被拒绝'});});
app.get("/shared/legacy/:id", (req, res) => {
  return res.status(410).send('旧共享链接已停用，请创建新的安全共享链接。');
  const mail = gData.mails.find((item) => item.id === req.params.id);
  if (!mail || !verifyShareToken(ADMIN_TOKEN, req.params.id, req.query.expires, req.query.token)) return res.status(404).send("共享邮件不存在或链接已失效");
  const safe = publicMail(mail);
  res.send("<!doctype html><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>" + escapeHtml(safe.subject || "邮件") + "</title><body style=\"margin:0;background:#f4f8fa;padding:24px;font-family:Arial;color:#17324d\"><main style=\"max-width:760px;margin:auto;background:#fff;border:1px solid #dbe7ec;border-radius:14px;padding:28px\"><div style=\"color:#147ea8;font-weight:700\">InboxHarbor · 共享邮件</div><h1>" + escapeHtml(safe.subject || "无主题") + "</h1><p><b>" + escapeHtml(safe.sender || "未知发件人") + "</b><br>所属账户：" + escapeHtml(safe.account || "未知账户") + "<br>接收时间：" + escapeHtml(safe.receivedAt || "") + "</p><hr><h3>邮件正文</h3><div style=\"white-space:pre-wrap;line-height:1.8\">" + escapeHtml(safe.content) + "</div></main></body>");
});
app.use(require("./static-assets").createStatic(path.join(__dirname, "public"))); // gzip + ETag (item 34)

const DATA_FILE = path.join(DATA_DIR, "data.json");
const storage = new Storage(DATA_DIR);
authService = new AuthService(storage);
require('./session-devices').register(app,authService,readSessionToken);
const pushServices=require('./push-services');
pushServices.register(app,authService);
const features=require("./features").registerFeatures(app,authService);
registerBrandingRoutes(app, authService);
require("./quota-groups").register(app,authService);
require("./version-check").registerVersion(app,storage);
const syncPolicy=require("./system-sync");
const syncControl=syncPolicy.registerSync(app,authService);
require("./diagnostics").registerDiagnostics(app,storage,syncControl);
const backupControl=require("./online-backup").registerBackups(app,storage,authService);
require("./upgrade-api").registerUpgrade(app,storage,authService,backupControl,authWait,readSessionToken);
const junkRules=require('./junk-rules');
junkRules.register(app,storage);
require("./code-center").registerCodes(app,storage);
require("./account-organize").registerOrganize(app,storage,authService);
app.get('/api/auth/config',(req,res)=>res.json({success:true,features:features.values(),ownerInitialized:authService.setting('owner_initialized','0')==='1',allowPublicRegistration:authService.setting('allow_public_registration','false')==='true',user:authService.session(readSessionToken(req))}));
app.get('/api/auth/me',(req,res)=>{if(!req.user)return res.status(401).json({success:false,message:'未登录'});res.json({success:true,user:req.user});});
function sensitiveCheck(req,res,next){
  res.set('Cache-Control','no-store');
  if(!req.user)return res.sendStatus(401);
  const wait=authWait(req,'sensitive',req.user.id);
  if(wait){
    res.set('Retry-After',String(wait));
    return res.status(429).json({success:false,message:'验证过于频繁，请在 '+wait+' 秒后重试'});
  }
  if(typeof req.body?.currentPassword!=='string'||req.body.currentPassword.length>1024)
    return res.status(400).json({success:false,message:'请输入当前密码'});
  next();
}
require('./totp').register(app,authService,sensitiveCheck,readSessionToken);
require("./key-rotation").registerKeyRotation(app,storage,authService,sensitiveCheck,(actor)=>backupControl.beforeUpgrade(actor));
app.post('/api/auth/change-password',sensitiveCheck,async(req,res)=>{if(!req.user)return res.status(401).json({success:false});try{await authService.changePassword(req.user.id,req.body.currentPassword,req.body.newPassword,readSessionToken(req));res.clearCookie('inboxharbor_session',{path:'/'});res.json({success:true,message:'密码已更新，请重新登录'});}catch(e){res.status(e.code==='KDF_BUSY'?429:400).json({success:false,message:e.code==='ERR_SQLITE_ERROR'?'操作失败，请稍后重试':e.message});}});
app.post('/api/auth/recovery/reset',async(req,res)=>{if(!sameOrigin(req))return res.status(403).json({success:false,message:'跨站写操作已被拒绝'});const wait=authWait(req,'recovery',req.body.email);if(wait){res.set('Retry-After',String(wait));return res.status(429).json({success:false,message:'请求过于频繁'});}try{await authService.resetWithRecoveryCode(req.body.email,req.body.code,req.body.newPassword);res.json({success:true,message:'密码已重置，请登录'});}catch(e){res.status(e.code==='KDF_BUSY'?429:400).json({success:false,message:e.code==='KDF_BUSY'?e.message:'邮箱或恢复码错误'});}});
app.post('/api/auth/recovery/regenerate',sensitiveCheck,async(req,res)=>{if(!req.user)return res.status(401).json({success:false});try{const codes=await authService.regenerateRecoveryCodes(req.user.id,req.body.currentPassword,readSessionToken(req),req.body.otp);res.json({success:true,recoveryCodes:codes});}catch(e){res.status(e.code==='KDF_BUSY'?429:400).json({success:false,message:e.code==='ERR_SQLITE_ERROR'?'操作失败，请稍后重试':e.message});}});
app.post('/api/auth/register',async(req,res)=>{const wait=authWait(req,'register',req.body.email);if(wait){res.set('Retry-After',String(wait));return res.status(429).json({success:false});}try{const user=await authService.register(req.body.email,req.body.password);res.json({success:true,user});}catch(e){res.status(e.code==='KDF_BUSY'?429:400).json({success:false,message:e.message});}});
app.post('/api/auth/invitations/accept',async(req,res)=>{const wait=authWait(req,'invite',req.body.token||req.body.email);if(wait){res.set('Retry-After',String(wait));return res.status(429).json({success:false});}try{const user=await authService.acceptInvitation(req.body.token,req.body.email,req.body.password);res.json({success:true,user});}catch(e){res.status(e.code==='KDF_BUSY'?429:400).json({success:false,message:e.message});}});
app.get('/api/auth/users',(req,res)=>{if(!req.user||!['owner','admin'].includes(req.user.role))return res.status(403).json({success:false});res.json({success:true,users:authService.listUsers()});});
app.get('/api/auth/invitations',(req,res)=>{if(!req.user||!['owner','admin'].includes(req.user.role))return res.status(403).json({success:false});res.json({success:true,invitations:authService.listInvitations()});});
require('./audit-monitor').register(app,authService);
const registrationPath='/api/auth/settings/public-registration';
function registrationState(){
  const raw=authService.setting('allow_public_registration');
  const enabled=raw==='true';
  const meta=JSON.parse(authService.setting('registration_history_v1','{}'));
  const current=meta.enabled===enabled;
  const updatedAt=current?meta.updatedAt||null:null;
  return {success:true,enabled,defaultEnabled:false,configured:raw!==null,
    revision:(meta.revision||'initial')+':'+String(raw),updatedAt,
    defaults:{enabled:false},source:raw!==null?'site':'default',
    meta:require('./settings-meta').meta({source:raw!==null?'site':'default',defaults:{enabled:false},updatedAt}),
    previous:current&&typeof meta.previous==='boolean'?meta.previous:null};
}
function registrationOwner(req,res,next){
  res.set('Cache-Control','no-store');
  if(req.user?.role!=='owner')return res.status(403).json({success:false});
  next();
}
app.get(registrationPath,registrationOwner,(req,res)=>res.json(registrationState()));
app.put(registrationPath,registrationOwner,(req,res)=>{
  const {action='save',enabled:input,revision}=req.body||{};
  if(!['save','reset','undo'].includes(action)||(action==='save'&&typeof input!=='boolean'))
    return res.status(400).json({success:false,message:'请检查公开注册设置。'});
  const db=authService.db;
  db.exec('BEGIN IMMEDIATE');
  try{
    const state=registrationState();
    if(revision!==state.revision||(action==='undo'&&state.previous===null)){
      db.exec('ROLLBACK');
      return res.status(409).json({success:false,code:'REGISTRATION_CONFLICT',message:'公开注册设置已变化，请重新读取。'});
    }
    const enabled=action==='undo'?state.previous:action==='reset'?false:input;
    if(action!=='undo'&&enabled===state.enabled){
      db.exec('COMMIT');
      return res.json(state);
    }
    authService.setSetting('allow_public_registration',String(enabled));
    authService.setSetting('registration_history_v1',JSON.stringify({enabled,previous:action==='undo'?null:state.enabled,
      revision:crypto.randomUUID(),updatedAt:new Date().toISOString()}));
    authService.audit(req.user,'instance.public_registration.updated','instance',null,{enabled,action,previous:state.enabled});
    const result=registrationState();
    db.exec('COMMIT');
    res.json(result);
  }catch{
    if(db.isTransaction)db.exec('ROLLBACK');
    res.status(500).json({success:false,message:'公开注册设置未保存。'});
  }
});
app.post('/api/auth/invitations',(req,res)=>{if(!req.user||!['owner','admin'].includes(req.user.role))return res.status(403).json({success:false});if(req.user.role!=='owner'&&req.body.role==='admin')return res.status(403).json({success:false,message:'只有 Owner 可邀请管理员'});try{const token=authService.createInvitation(req.user,req.body.email,req.body.role||'user',req.body.ttlHours);res.json({success:true,token});}catch(e){res.status(400).json({success:false,message:e.message});}});
app.delete('/api/auth/invitations/:id',(req,res)=>{if(!req.user||!['owner','admin'].includes(req.user.role))return res.status(403).json({success:false});try{authService.revokeInvitation(req.user,req.params.id);res.json({success:true});}catch(e){res.status(400).json({success:false,message:e.message});}});
app.patch('/api/auth/users/:id',(req,res)=>{if(!req.user||!['owner','admin'].includes(req.user.role))return res.status(403).json({success:false});try{authService.setUser(req.user,req.params.id,req.body);res.json({success:true});}catch(e){res.status(400).json({success:false,message:e.message});}});
app.delete('/api/auth/users/:id',sensitiveCheck,async(req,res)=>{if(!req.user||req.user.role!=='owner')return res.status(403).json({success:false});try{await authService.deleteUser(req.user,req.params.id,req.body.currentPassword,readSessionToken(req));res.json({success:true});}catch(e){res.status(e.code==='KDF_BUSY'?429:400).json({success:false,message:e.code==='ERR_SQLITE_ERROR'?'操作失败，请稍后重试':e.message});}});
app.get('/api/auth/users/:id/quota',(req,res)=>{if(!req.user||(!['owner','admin'].includes(req.user.role)&&req.user.id!==req.params.id))return res.status(403).json({success:false});res.json({success:true,quota:authService.quota(req.params.id)});});
app.put('/api/auth/users/:id/quota',(req,res)=>{if(!req.user||req.user.role!=='owner')return res.status(403).json({success:false});authService.setQuota(req.user,req.params.id,req.body||{});res.json({success:true,quota:authService.quota(req.params.id)});});
app.post('/api/auth/logout-all',(req,res)=>{if(!req.user)return res.status(401).json({success:false});authService.logoutAll(req.user.id);res.clearCookie('inboxharbor_session',{path:'/'});res.json({success:true});});
app.delete('/api/auth/me',sensitiveCheck,async(req,res)=>{if(!req.user)return res.status(401).json({success:false});try{await authService.deleteOwnAccount(req.user.id,req.body.currentPassword,readSessionToken(req),()=>features.enabled('selfDelete'));res.clearCookie('inboxharbor_session',{path:'/'});res.json({success:true});}catch(e){res.status(e.code==='KDF_BUSY'?429:400).json({success:false,message:e.code==='ERR_SQLITE_ERROR'?'操作失败，请稍后重试':e.message});}});

// Default Credentials & Telegram Defaults
let GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
let GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || "";
let MICROSOFT_CLIENT_ID = process.env.MICROSOFT_CLIENT_ID || "";
let PUBLIC_BASE_URL = `http://localhost:${PORT}`;

function applyConnectorConfig() {
  const effective = resolveConnectorConfig(
    gData.connectorConfig,
    process.env,
    PORT,
  );
  MICROSOFT_CLIENT_ID = effective.microsoftClientId;
  GOOGLE_CLIENT_ID = effective.googleClientId;
  GOOGLE_CLIENT_SECRET = effective.googleClientSecret;
  PUBLIC_BASE_URL = effective.publicBaseUrl;
}
function publicConnectorConfig() {
  return toPublicConnectorConfig(
    {
      microsoftClientId: MICROSOFT_CLIENT_ID,
      googleClientId: GOOGLE_CLIENT_ID,
      googleClientSecret: GOOGLE_CLIENT_SECRET,
      publicBaseUrl: PUBLIC_BASE_URL,
    },
    process.env,
    gData.connectorConfig,
  );
}

// Global In-Memory Deduplication Set for TELEGRAM PUSHES ONLY
const globalPushedFingerprints = new Set();
const googleOAuthTransactions = new Map();
const microsoftOAuthTransactions = new Map();
const accountSyncFlights = new Map();
const deliverySendFlights = new Map();

function pruneOAuthTransactions(now = Date.now()) {
  for (const [key, transaction] of googleOAuthTransactions) {
    if (transaction.expiresAt < now) googleOAuthTransactions.delete(key);
  }
  for (const [key, transaction] of microsoftOAuthTransactions) {
    if (transaction.expiresAt < now) microsoftOAuthTransactions.delete(key);
  }
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

// SINGLE SHARED IN-MEMORY DATA STORE (PREVENTS CONCURRENT OVERWRITES)
let gData = {
  accounts: [],
  mails: [],
  tgConfig: {
    token: "",
    chatId: "",
    enabled: false,
    autoPollInterval: 5,
  },
  notificationConfig: { includeFullBody: false, shareLinkDays: 30, channels: [] },
  notificationDeliveries: [],
  connectorConfig: {},
  pushedMailIds: [],
  clearedMailIds: [], // Track cleared mail IDs and fingerprints so they NEVER reappear!
  classificationRules: [],
};

function parseDeliveryStatus(value) { try { const parsed = JSON.parse(value || '{}'); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}; } catch { return {}; } }
function availablePushChannel(channel){
  return !pushServices.supports(channel.type)||pushServices.read(authService)[channel.type].id===channel.serviceId;
}
const browserAlerts=require('./browser-alerts').registerAlerts(app,storage,{
  enabled:name=>name==="notifications"?features.automaticNotifications():features.enabled(name)
},readSessionToken,readTenantNotificationPolicy);
function notificationPolicyKey(userId) { return `user:${userId}:notificationPolicy`; }
function readTenantNotificationPolicy(userId, tenant) {
  const row = storage.db.prepare('SELECT value FROM instance_settings WHERE key=?').get(notificationPolicyKey(userId));
  if (!row) return normalizePolicy(DEFAULT_POLICY);
  try {
    // References are checked on writes. Keep stale references in the allowlist:
    // deleting an account/channel must never broaden delivery or disable quiet hours.
    const value = JSON.parse(row.value);
    const rules = Array.isArray(value.rules) ? value.rules : [];
    return normalizePolicy(value, { accountIds: new Set(rules.map(r => r?.accountId).filter(Boolean)), channelIds: new Set(rules.flatMap(r => Array.isArray(r?.channelIds) ? r.channelIds : [])) });
  } catch {
    return { ...DEFAULT_POLICY, rules: [{ enabled: true, channelIds: [] }] };
  }
}
function dedupeSettingKey(userId) { return `user:${userId}:notificationDedupe`; }
function mutateDedupe(userId, callback) {
  storage.db.exec('BEGIN IMMEDIATE');
  try {
    const row = storage.db.prepare('SELECT value FROM instance_settings WHERE key=?').get(dedupeSettingKey(userId));
    let entries = {}; try { entries = row ? JSON.parse(row.value) : {}; } catch {}
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) entries = {};
    const result = callback(entries);
    storage.db.prepare('INSERT OR REPLACE INTO instance_settings (key,value) VALUES (?,?)').run(dedupeSettingKey(userId), JSON.stringify(entries));
    storage.db.exec('COMMIT'); return result;
  } catch (error) { storage.db.exec('ROLLBACK'); throw error; }
}
function deliveryDedupeKey(channelId,mail){
  return channelId+':'+crypto.createHash('sha256').update(dedupeKey(mail)).digest('hex');
}
function duplicateState(prior,minutes,now){
  if(!prior||!minutes)return null;
  const elapsed=now-Number(prior.at||0);
  if(prior.state==='delivered'&&elapsed<minutes*60000)return 'duplicate';
  if(prior.state==='sending'&&elapsed<120000)return 'sending';
  return null;
}
function claimDedupe(userId, key, minutes, now) {
  if (!key || !minutes) return { duplicate: false, inFlight: false };
  return mutateDedupe(userId, (entries) => {
    for (const [entryKey, entry] of Object.entries(entries)) if (!entry || now - Number(entry.at || 0) > 2 * 3600000) delete entries[entryKey];
    const reason=duplicateState(entries[key],minutes,now);
    if(reason)return {duplicate:true,inFlight:reason==='sending'};
    const claimId = crypto.randomUUID(); entries[key] = { state: 'sending', at: now, claimId }; return { duplicate: false, inFlight: false, claimId };
  });
}
function settleDedupe(userId, key, ok, now, claimId) {
  if (!key || !claimId) return;
  mutateDedupe(userId, (entries) => {
    if (entries[key]?.claimId !== claimId) return;
    if (ok) entries[key] = { state: 'delivered', at: now }; else delete entries[key];
  });
}
function deferTenantDelivery(userId, channelId, mail, now, retryAt, reason, key = null) {
  // Durable outbox row precedes every dedupe claim, including a first send.
  storage.db.exec('BEGIN IMMEDIATE');
  try {
    const row = storage.db.prepare('SELECT id,status FROM notification_deliveries WHERE user_id=? AND channel_id=? AND message_id=?').get(userId, channelId, mail.id);
    const prior = row ? parseDeliveryStatus(row.status) : { attempts: 0 };
    const meta = { ...prior, state: 'pending', nextRetryAt: retryAt, deferredReason: reason, skippedReason: null, dedupeKey: key, updatedAt: new Date(now).toISOString() };
    delete meta.claimId; delete meta.claimedAt;
    if (row) storage.db.prepare('UPDATE notification_deliveries SET status=? WHERE id=? AND user_id=?').run(JSON.stringify(meta), row.id, userId);
    else storage.db.prepare('INSERT INTO notification_deliveries VALUES (?,?,?,?,?,?)').run(crypto.randomUUID(), userId, channelId, mail.id, JSON.stringify(meta), new Date(now).toISOString());
    storage.db.exec('COMMIT');
  } catch (error) { storage.db.exec('ROLLBACK'); throw error; }
}
function recordDeduplicatedDelivery(userId, channelId, mail, now, key, reason='deduplicated') {
  const row = storage.db.prepare('SELECT id,status FROM notification_deliveries WHERE user_id=? AND channel_id=? AND message_id=?').get(userId, channelId, mail.id);
  const prior = row ? parseDeliveryStatus(row.status) : { attempts: 0 };
  const meta = { ...prior, state: 'skipped', nextRetryAt: null, deferredReason: null, skippedReason: reason, dedupeKey: key, updatedAt: new Date(now).toISOString() };
  if (row) storage.db.prepare('UPDATE notification_deliveries SET status=? WHERE id=? AND user_id=? AND status=?').run(JSON.stringify(meta), row.id, userId,row.status);
}
function claimTenantDelivery(userId, channelId, messageId, now, claimTtlMs = 120000, dedupeValue = null, dedupeClaimId = null) {
  storage.db.exec('BEGIN IMMEDIATE');
  try {
    let row = storage.db.prepare('SELECT * FROM notification_deliveries WHERE user_id=? AND channel_id=? AND message_id=?').get(userId, channelId, messageId);
    let meta = row ? parseDeliveryStatus(row.status) : { state: 'pending', attempts: 0 };
    const retryAt = Number(meta.nextRetryAt || 0);
    const leaseUntil = Number(meta.claimedAt || 0) + claimTtlMs;
    if (meta.state === 'delivered' || meta.state === 'skipped' || (meta.state === 'pending' && retryAt > now) || (meta.state === 'failed' && (Number(meta.attempts || 0) >= 3 || retryAt > now)) || (meta.state === 'sending' && (Number(meta.attempts || 0) >= 3 || leaseUntil > now))) {
      storage.db.exec('COMMIT'); return null;
    }
    meta = { ...meta, state: 'sending', attempts: Number(meta.attempts || 0) + 1, nextRetryAt: null, claimedAt: now, claimId: crypto.randomUUID(), dedupeKey: dedupeValue, dedupeClaimId, deferredReason: null, updatedAt: new Date(now).toISOString(), error: null };
    if (row) storage.db.prepare('UPDATE notification_deliveries SET status=? WHERE id=? AND user_id=?').run(JSON.stringify(meta), row.id, userId);
    else {
      const id = crypto.randomUUID();
      storage.db.prepare('INSERT INTO notification_deliveries VALUES (?,?,?,?,?,?)').run(id, userId, channelId, messageId, JSON.stringify(meta), new Date(now).toISOString());
      row = { id };
    }
    storage.db.exec('COMMIT'); return { id: row.id, meta };
  } catch (error) { storage.db.exec('ROLLBACK'); throw error; }
}
function finishTenantDelivery(userId, delivery, ok, now, failure = null) {
  storage.db.exec('BEGIN IMMEDIATE');
  try {
    const row = storage.db.prepare('SELECT status FROM notification_deliveries WHERE id=? AND user_id=?').get(delivery.id, userId);
    const meta = row && parseDeliveryStatus(row.status);
    if (!meta || meta.claimId !== delivery.meta.claimId) { storage.db.exec('COMMIT'); return false; }
    meta.state = ok ? 'delivered' : 'failed';
    const attempts = Number(meta.attempts || 0);
    meta.nextRetryAt = ok || attempts >= 3 ? null : now + Math.min(900000, 30000 * 2 ** (attempts - 1));
    meta.updatedAt = new Date(now).toISOString();
    meta.error = ok ? null : safeFailure(failure);
    if(!ok&&meta.cancelRetry){meta.state='skipped';meta.skippedReason='account_muted';meta.nextRetryAt=null;}
    delete meta.claimId; delete meta.claimedAt;
    storage.db.prepare('UPDATE notification_deliveries SET status=? WHERE id=? AND user_id=?').run(JSON.stringify(meta), delivery.id, userId);
    storage.db.exec('COMMIT');
    settleDedupe(userId, meta.dedupeKey, ok, now, meta.dedupeClaimId);
    return true;
  } catch (error) { storage.db.exec('ROLLBACK'); throw error; }
}
function recordTenantTestDelivery(userId, channelId, type, ok, failure = null) {
  const now = new Date().toISOString();
  const status = {
    kind: "test",
    state: ok ? "delivered" : "failed",
    attempts: 1,
    channelType: type,
    updatedAt: now,
    nextRetryAt: null,
    error: ok ? null : safeFailure(failure),
  };
  storage.db.prepare("INSERT INTO notification_deliveries VALUES (?,?,?,?,?,?)").run(
    crypto.randomUUID(), userId, channelId || null, null, JSON.stringify(status), now,
  );
}

const accountMuted=(uid,id)=>require("./account-organize").muted(storage,uid,id);
async function pushTenantNotifications(events, deps = {}) {
  if(!features.automaticNotifications())return;
  const now = deps.now || Date.now(), sendFn = deps.sendFn || send, messageFn = deps.messageForFn || messageFor, claimTtlMs = deps.claimTtlMs || 120000;
  for (const { userId, mail } of events || []) {
    if (!userId || !mail?.id) continue;
    const user = storage.db.prepare('SELECT id,role,enabled FROM users WHERE id=?').get(userId);
    if (!user?.enabled) continue;
    const accountId=storage.db.prepare("SELECT account_id FROM mail_messages WHERE user_id=? AND id=?").get(userId,mail.id)?.account_id||mail.accountId;
    const muted=accountMuted(userId,accountId);
    if(muted||junkRules.matcher(storage,userId)(mail)){
      if(mail.__retryChannelId){
        const status=storage.db.prepare('SELECT status FROM notification_deliveries WHERE user_id=? AND channel_id=? AND message_id=?').get(userId,mail.__retryChannelId,mail.id);
        if(status&&status.status===mail.__retryStatus)recordDeduplicatedDelivery(userId,mail.__retryChannelId,mail,now,null,muted?'account_muted':'local_junk');
      }
      continue;
    }
    const tenant = loadTenantState(storage, userId);
    const policy = readTenantNotificationPolicy(userId, tenant);
    const directChannelId = mail.__retryChannelId;
    const matchedIds=directChannelId?null:new Set(matchingChannelIds(policy,mail,tenant.channels));
    const candidates = directChannelId
      ? tenant.channels.filter((channel) => channel.enabled && channel.id === directChannelId)
      : tenant.channels.filter((channel) => matchedIds.has(channel.id));
    for (const channel of candidates) {
      if(accountMuted(userId,accountId)||junkRules.matcher(storage,userId)(mail))break;
      if(!availablePushChannel(channel))continue;
      if(!features.automaticNotifications())return;
      const user=storage.db.prepare('SELECT id,role FROM users WHERE id=? AND enabled=1').get(userId);
      if(!user)break;
      if(!storage.db.prepare('SELECT 1 FROM mail_messages WHERE user_id=? AND id=?').get(userId,mail.id))break;
      const flightKey = `${userId}:${channel.id}:${mail.id}`;
      if (deliverySendFlights.has(flightKey)) continue;
      const existing = storage.db.prepare('SELECT status FROM notification_deliveries WHERE user_id=? AND channel_id=? AND message_id=?').get(userId, channel.id, mail.id);
      const prior = existing ? parseDeliveryStatus(existing.status) : {};
      if (['delivered','skipped'].includes(prior.state) || Number(prior.attempts || 0) >= 3 ||
          (prior.state === 'sending' && Number(prior.claimedAt || 0) + claimTtlMs > now) ||
          (['pending','failed'].includes(prior.state) && Number(prior.nextRetryAt || 0) > now)) continue;
      const key = policy.dedupeMinutes ? deliveryDedupeKey(channel.id,mail) : null;
      if (isQuiet(policy, now)) {
        deferTenantDelivery(userId, channel.id, mail, now, quietEndsAt(policy, now), 'quiet_hours', key);
        continue;
      }
      deferTenantDelivery(userId, channel.id, mail, now, now, 'dedupe_retry', key);
      const dedupeClaim = claimDedupe(userId, key, policy.dedupeMinutes, now);
      if (dedupeClaim.duplicate) {
        if (dedupeClaim.inFlight) deferTenantDelivery(userId, channel.id, mail, now, now + 120000, 'dedupe_retry', key);
        else recordDeduplicatedDelivery(userId, channel.id, mail, now, key);
        continue;
      }
      const delivery = claimTenantDelivery(userId, channel.id, mail.id, now, claimTtlMs, key, dedupeClaim.claimId);
      if (!delivery) { settleDedupe(userId, key, false, now, dedupeClaim.claimId); continue; }
      const flight = (async () => {
        let ok = false, failure = null;
        try {
          // Earlier channels may have awaited network I/O. Resolve consent again.
          const row=tenant.repo.get('channels',channel.id);
          if(!row?.payload?.enabled||row.type!==channel.type)throw Error('Channel unavailable');
          const current=pushServices.resolve(authService,{...row.payload,id:row.id,type:row.type});
          const {disclosure,notificationInput}=require('./notifications');
          validateChannelPolicy(current,user.role);
          const share=disclosure(current)==='link'&&features.enabled("sharing")&&
            getOrCreateShare(userId,mail.id,Number(authService.setting('user:'+userId+':shareLinkDays'))||30);
          const url=share?PUBLIC_BASE_URL+'/shared/mail/'+share.token:PUBLIC_BASE_URL;
          await sendFn(current,messageFn(notificationInput(current,mail,readSiteName(authService),url)),user.role);
          ok = true;
        } catch (e) {
          failure = e;
          authService.audit(userId, 'notification.delivery.failed', 'notification_channel', channel.id, { type: channel.type });
        } finally {
          finishTenantDelivery(userId, delivery, ok, now, failure);
        }
      })().finally(() => { if (deliverySendFlights.get(flightKey) === flight) deliverySendFlights.delete(flightKey); });
      deliverySendFlights.set(flightKey, flight);
      await flight;
    }
  }
}
async function retryTenantNotifications(deps = {}) {
  if(!features.automaticNotifications())return;
  const now = deps.now || Date.now();
  const rows = storage.db.prepare('SELECT d.user_id,d.channel_id,d.message_id,d.status,m.payload FROM notification_deliveries d JOIN mail_messages m ON m.id=d.message_id AND m.user_id=d.user_id JOIN users u ON u.id=d.user_id AND u.enabled=1').all();
  const events = [];
  for (const row of rows) {
    const meta = parseDeliveryStatus(row.status);
    const sendingExpired = meta.state === 'sending' && Number(meta.attempts || 0) < 3 && Number(meta.claimedAt || 0) + (deps.claimTtlMs || 120000) <= now;
    if(sendingExpired&&meta.cancelRetry){
      recordDeduplicatedDelivery(row.user_id,row.channel_id,{id:row.message_id},now,null,'account_muted');
      continue;
    }
    const deferredDue = meta.state === 'pending' && ['quiet_hours', 'dedupe_retry'].includes(meta.deferredReason) && Number(meta.nextRetryAt || 0) <= now;
    if ((meta.state === 'failed' && Number(meta.attempts || 0) < 3 && Number(meta.nextRetryAt || 0) <= now) || sendingExpired || deferredDue) events.push({ userId: row.user_id, mail: { ...storage.decrypt(row.payload), id: row.message_id, __retryChannelId: row.channel_id, __retryStatus:row.status, __dedupeKey: meta.dedupeKey || null } });
  }
  await pushTenantNotifications(events, { ...deps, now });
}
function loadDataFromDisk() {
  try {
    const parsed = storage.load(gData, DATA_FILE);
    gData.accounts = parsed.accounts || [];
    gData.mails = parsed.mails || [];
    if (parsed.tgConfig) gData.tgConfig = parsed.tgConfig;
    if (parsed.notificationConfig)
      gData.notificationConfig = parsed.notificationConfig;
    gData.notificationDeliveries = Array.isArray(parsed.notificationDeliveries)
      ? parsed.notificationDeliveries
      : [];
    if (parsed.connectorConfig) gData.connectorConfig = parsed.connectorConfig;
    applyConnectorConfig();
    gData.tgConfig.autoPollInterval = 1;
    gData.pushedMailIds = parsed.pushedMailIds || [];
    gData.clearedMailIds = parsed.clearedMailIds || [];
    gData.classificationRules = Array.isArray(parsed.classificationRules)
      ? parsed.classificationRules
      : [];

    gData.pushedMailIds.forEach((id) => globalPushedFingerprints.add(id));
    gData.clearedMailIds.forEach((id) => globalPushedFingerprints.add(id));

    gData.accounts.forEach((acc) => {
      acc.provider = normalizeProvider(acc.provider, acc.username);
      acc.readEnabled = acc.readEnabled !== false;
      acc.sendEnabled = acc.sendEnabled === true;
      acc.syncStatus = acc.syncStatus || (acc.status === "active" ? "idle" : "pending");
      acc.syncCursor = acc.syncCursor || null;
      acc.lastSyncAt = acc.lastSyncAt || null;
      acc.lastSyncError = acc.lastSyncError || null;
      acc.syncFailures = Number.isInteger(acc.syncFailures) ? acc.syncFailures : 0;
      acc.syncEnabled = acc.syncEnabled !== false;
      acc.pollIntervalSeconds = Math.max(30, Number(acc.pollIntervalSeconds) || 60);
      acc.nextSyncAt = acc.nextSyncAt || null;
    });
    return gData;
  } catch (err) {
    throw new Error(`无法加载 InboxHarbor 加密存储：${err.message}`);
  }
}

function saveDataToDisk() {
  gData.pushedMailIds = Array.from(globalPushedFingerprints);
  storage.save(gData);
}

// Decode RFC 2047 MIME Header Strings (e.g. =?UTF-8?B?...?=)
function decodeMimeHeader(headerStr) {
  if (!headerStr) return "";
  try {
    return headerStr.replace(
      /=\?([^?]+)\?([BQ])\?([^?]+)\?=/gi,
      (match, charset, encoding, text) => {
        if (encoding.toUpperCase() === "B") {
          return Buffer.from(text, "base64").toString("utf8");
        } else if (encoding.toUpperCase() === "Q") {
          return text.replace(/=([0-9A-F]{2})/gi, (m, hex) =>
            String.fromCharCode(parseInt(hex, 16)),
          );
        }
        return match;
      },
    );
  } catch (e) {
    return headerStr;
  }
}

// Proxy-aware Fetch for Google & Telegram APIs with Fast 1.5s Timeout
function fetchViaHttpProxy(targetUrl, options, proxyHost, proxyPort) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const req = http.request({
      host: proxyHost,
      port: proxyPort,
      method: "CONNECT",
      path: parsed.hostname + ":443",
    });

    req.on("connect", (res, socket) => {
      if (res.statusCode !== 200)
        return reject(new Error("Proxy status " + res.statusCode));

      const tlsSocket = tls.connect(
        { socket: socket, servername: parsed.hostname },
        () => {
          let reqPath = parsed.pathname + parsed.search;
          let method = options && options.method ? options.method : "GET";
          let headers = Object.assign(
            {
              Host: parsed.hostname,
              "User-Agent": "NodeMailManager/1.0",
              Connection: "close",
            },
            options && options.headers ? options.headers : {},
          );

          let bodyData = options && options.body ? options.body : "";
          if (bodyData && typeof bodyData === "string") {
            headers["Content-Length"] = Buffer.byteLength(bodyData);
          }

          const clientReq = https.request(
            {
              hostname: parsed.hostname,
              path: reqPath,
              method: method,
              headers: headers,
              createConnection: () => tlsSocket,
            },
            (resResp) => {
              let chunks = [];
              resResp.on("data", (chunk) => chunks.push(chunk));
              resResp.on("end", () => {
                const text = Buffer.concat(chunks).toString("utf8");
                let data = null;
                try {
                  data = JSON.parse(text);
                } catch (e) {
                  data = { text };
                }
                resolve({
                  ok: resResp.statusCode >= 200 && resResp.statusCode < 300,
                  status: resResp.statusCode,
                  json: async () => data,
                  text: async () => text,
                });
              });
            },
          );

          clientReq.on("error", (err) =>
            reject(new Error("clientReq err: " + err.message)),
          );
          if (bodyData) clientReq.write(bodyData);
          clientReq.end();
        },
      );

      tlsSocket.on("error", (err) =>
        reject(new Error("tlsSocket err: " + err.message)),
      );
    });

    req.on("error", (err) =>
      reject(new Error("proxy req err: " + err.message)),
    );
    req.setTimeout(1500, () => {
      req.destroy();
      reject(new Error("Proxy connection timeout"));
    });
    req.end();
  });
}

// Memory Cache for Last Known Working Proxy Port
let cachedWorkingProxyPort = null;

async function smartProxyFetch(url, options = {}) {
  const proxyPorts = [10809, 10808, 7890, 7891, 1080];

  // Try cached working proxy port FIRST for sub-second instant response
  if (cachedWorkingProxyPort) {
    try {
      const resp = await fetchViaHttpProxy(
        url,
        options,
        "127.0.0.1",
        cachedWorkingProxyPort,
      );
      if (resp && resp.status) {
        return resp;
      }
    } catch (err) {
      cachedWorkingProxyPort = null;
    }
  }

  // Iterate other ports with 1.5s fast timeout
  for (let port of proxyPorts) {
    try {
      const resp = await fetchViaHttpProxy(url, options, "127.0.0.1", port);
      if (resp && resp.status) {
        cachedWorkingProxyPort = port;
        return resp;
      }
    } catch (err) {}
  }

  // Fallback to direct fetch
  try {
    return await fetch(url, options);
  } catch (e) {
    await new Promise((r) => setTimeout(r, 100));
    return await fetch(url, options);
  }
}

// Clean invariant fingerprint including Message ID / Code to distinguish multiple verification codes in the same thread
function getMailFingerprint(mail) {
  if (!mail) return "";
  const accStr = (mail.account || "").toLowerCase().trim();
  const subjectStr = decodeMimeHeader(mail.subject || "")
    .trim()
    .toLowerCase();
  const senderStr = decodeMimeHeader(mail.sender || "")
    .toLowerCase()
    .trim();
  const mailId = String(mail.sourceId || mail.providerMessageId || mail.id || "").trim();
  const codeStr =
    mail.code && mail.code !== "未发现验证码" ? mail.code.trim() : "";
  return `fp_${accStr}___${senderStr}___${subjectStr}___${codeStr}___${mailId}`;
}

function mailSourceIdentity(mail, accountId) {
  const sourceId = String(mail?.sourceId || mail?.providerMessageId || mail?.id || '');
  return { sourceId, sourceKey: mail?.sourceKey || `${accountId || mail?.accountId || ''}:${mail?.provider || ''}:${sourceId}` };
}

// Strict Telegram Push Deduplication Fingerprint by Account + Code to prevent duplicate pushes of same code
function getMailPushFingerprint(mail) {
  if (!mail) return "";
  const accStr = (mail.account || "").toLowerCase().trim();
  const codeStr =
    mail.code && mail.code !== "未发现验证码" ? mail.code.trim() : "";
  const subjectStr = decodeMimeHeader(mail.subject || "")
    .trim()
    .toLowerCase()
    .replace(/【垃圾箱】/g, "");
  if (codeStr) {
    return `tg_push_${accStr}___${codeStr}`;
  }
  return `tg_push_${accStr}___${subjectStr}___${mail.id || ""}`;
}

// --- TELEGRAM BOT PUSH SYSTEM ---

async function sendTelegramMessage(text, customToken, customChatId) {
  const cfg = gData.tgConfig || {};
  const token = customToken || cfg.token || "";
  const chatId = customChatId || cfg.chatId || "";

  if (!token || !chatId) {
    return { ok: false, error: "Telegram Token 或 Chat ID 未配置" };
  }

  const url = `https://api.telegram.org/bot${token}/sendMessage`;

  // Try 1: Markdown mode
  const paramsMd = new URLSearchParams();
  paramsMd.append("chat_id", chatId);
  paramsMd.append("text", text);
  paramsMd.append("parse_mode", "Markdown");

  try {
    const resp = await smartProxyFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: paramsMd.toString(),
    });

    const resJson = await resp.json();
    if (resJson.ok) {
      return { ok: true };
    }

    // Try 2: Plain Text Fallback
    const plainText = text.replace(/[*_]/g, "");
    const paramsPlain = new URLSearchParams();
    paramsPlain.append("chat_id", chatId);
    paramsPlain.append("text", plainText);

    const respPlain = await smartProxyFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: paramsPlain.toString(),
    });
    const resPlain = await respPlain.json();
    if (resPlain.ok) {
      return { ok: true };
    } else {
      return {
        ok: false,
        error: resPlain.description || "Telegram 接口返回错误",
      };
    }
  } catch (err) {
    return { ok: false, error: `TG 网络异常: ${err.message}` };
  }
}

async function checkAndPushNewMailsToTelegram(newMails) {
  if (
    (gData.notificationConfig.channels || []).some(
      (channel) => channel.enabled && channel.type === "telegram",
    )
  )
    return;
  if (!gData.tgConfig || !gData.tgConfig.enabled) return;

  let pushCount = 0;
  const nowTime = Date.now();
  const ONE_DAY_MS = 24 * 60 * 60 * 1000;

  for (let mail of newMails) {
    const pushFp = getMailPushFingerprint(mail);
    const rawId = mail.id || "";

    // Ignore old historical emails (older than 24h) for TG push
    const mailTime = mail.receivedAt
      ? new Date(mail.receivedAt).getTime()
      : nowTime;
    if (nowTime - mailTime > ONE_DAY_MS) {
      globalPushedFingerprints.add(pushFp);
      if (rawId) globalPushedFingerprints.add(rawId);
      continue;
    }

    // Strict Push Deduplication by Account + Code
    if (
      globalPushedFingerprints.has(pushFp) ||
      (rawId && globalPushedFingerprints.has(rawId))
    ) {
      continue;
    }

    // PRE-LOCK IMMEDIATELY BEFORE ASYNC NETWORK CALL TO PREVENT CONCURRENT DOUBLE PUSH
    globalPushedFingerprints.add(pushFp);
    if (rawId) globalPushedFingerprints.add(rawId);

    const providerTag =
      mail.provider === "google" ? "🔴 谷歌 Gmail" : "🔷 微软 Outlook";
    const hasCode = mail.code && mail.code !== "未发现验证码";
    const codeDisplay = hasCode
      ? `\`${mail.code}\`  *(点击数字复制)*`
      : "`未发现验证码`";

    let linkDisplay = "无";
    if (mail.links && mail.links.length > 0) {
      linkDisplay = mail.links
        .map((l, idx) => `[点击打开验证链接 ${idx + 1}](${l})`)
        .join("\n");
    }

    const cleanSubject = decodeMimeHeader(mail.subject || "无主题").replace(
      /[*_`]/g,
      "",
    );
    const cleanSender = decodeMimeHeader(mail.sender || "System").replace(
      /[*_`]/g,
      "",
    );
    const cleanAccount = (mail.account || "").replace(/[*_`]/g, "");

    // Template 1
    const msg =
      `🔑 *验证码*： ${codeDisplay}\n` +
      `━━━━━━━━━━━━━━━━━━\n` +
      `👤 *接收账号*: \`${cleanAccount}\` (${providerTag})\n` +
      `📩 *发 件 人*: \`${cleanSender}\` \n` +
      `📋 *邮件主题*: *${cleanSubject}*\n` +
      `⏰ *接收时间*: ${new Date(mail.receivedAt).toLocaleString()}\n` +
      `🔗 *快捷链接*: ${linkDisplay}`;

    const res = await sendTelegramMessage(msg);
    if (res.ok) {
      pushCount++;
    } else {
      // Revert lock if sending failed completely
      globalPushedFingerprints.delete(pushFp);
      if (rawId) globalPushedFingerprints.delete(rawId);
    }
  }

  saveDataToDisk();
  if (pushCount > 0)
    console.log(`🎉 成功推送到 Telegram ${pushCount} 封最新模板一邮件！`);
}

function clearCachedOAuthToken(acc) {
  // A token minted before a permission or credential change may have old scopes.
  delete acc._cachedToken;
  delete acc._cachedExpiresAt;
  delete acc._cachedOAuthGeneration;
}

function parseCredentials(acc) {
  let clientId = GOOGLE_CLIENT_ID;
  let clientSecret = GOOGLE_CLIENT_SECRET;
  let refreshToken = "";

  if (acc.provider === "microsoft") {
    clientId = MICROSOFT_CLIENT_ID;
    clientSecret = "";
  }

  if (acc.note) {
    const parts = acc.note.split("----");
    if (parts.length >= 3) {
      clientId = parts[0].trim();
      clientSecret = parts[1].trim();
      refreshToken = parts.slice(2).join("----").trim();
    } else if (parts.length === 2 && parts[0].includes("-")) {
      clientId = parts[0].trim();
      refreshToken = parts[1].trim();
    } else if (acc.note.startsWith("M.")) {
      refreshToken = acc.note.trim();
    } else {
      refreshToken = parts[0].trim();
    }
  }

  return { clientId, clientSecret, refreshToken };
}

// Verify Microsoft Account with 1-hour Token Memory Cache
async function verifyMicrosoftAccount(acc) {
  if (
    acc._cachedToken &&
    acc._cachedExpiresAt &&
    acc._cachedOAuthGeneration === Number(acc.oauthGeneration || 0) &&
    Date.now() < acc._cachedExpiresAt
  ) {
    return { status: "active", accessToken: acc._cachedToken, error: null };
  }

  const { clientId, refreshToken } = parseCredentials(acc);

  if (!refreshToken) {
    return {
      status: "invalid",
      error: "请点击右侧【授权】连接微软账号",
      accessToken: null,
    };
  }

  try {
    const params = new URLSearchParams();
    params.append("client_id", clientId);
    params.append("grant_type", "refresh_token");
    params.append("refresh_token", refreshToken);
    params.append(
      "scope",
      `openid profile email https://graph.microsoft.com/Mail.Read${acc.sendEnabled ? " https://graph.microsoft.com/Mail.Send" : ""} offline_access`,
    );

    const resp = await fetch(
      "https://login.microsoftonline.com/common/oauth2/v2.0/token",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      },
    );

    const data = await resp.json();

    if (resp.ok && data.access_token) {
      acc._cachedToken = data.access_token;
      acc._cachedOAuthGeneration = Number(acc.oauthGeneration || 0);
      acc._cachedExpiresAt =
        Date.now() +
        (data.expires_in ? (data.expires_in - 120) * 1000 : 3400 * 1000);
      if (data.refresh_token) acc.note = data.refresh_token;
      if (data.scope) acc.providerScopes = data.scope;
      return {
        status: "active",
        accessToken: data.access_token,
        newRefreshToken: data.refresh_token || refreshToken,
        error: null,
      };
    } else {
      return {
        status: "invalid",
        error:
          data.error_description ||
          data.error ||
          "Token 被撤销，请重新点击【授权】",
        accessToken: null,
        retryAfterSeconds: require("./rate-limit").retryAfterFromHeaders(resp.headers),
        rateLimited: resp.status === 429,
      };
    }
  } catch (err) {
    return {
      status: "invalid",
      error: `网络通信异常: ${err.message}`,
      accessToken: null,
    };
  }
}

// Verify Google Gmail Account with 1-hour Token Memory Cache
async function verifyGoogleAccount(acc) {
  if (
    acc._cachedToken &&
    acc._cachedExpiresAt &&
    acc._cachedOAuthGeneration === Number(acc.oauthGeneration || 0) &&
    Date.now() < acc._cachedExpiresAt
  ) {
    return { status: "active", accessToken: acc._cachedToken, error: null };
  }

  const { clientId, clientSecret, refreshToken } = parseCredentials(acc);
  let networkFailure = false, retryAfterSeconds = null;

  if (refreshToken) {
    try {
      const params = new URLSearchParams();
      params.append("client_id", clientId || GOOGLE_CLIENT_ID);
      if (clientSecret || GOOGLE_CLIENT_SECRET) {
        params.append("client_secret", clientSecret || GOOGLE_CLIENT_SECRET);
      }
      params.append("refresh_token", refreshToken);
      params.append("grant_type", "refresh_token");

      const resp = await smartProxyFetch(
        "https://oauth2.googleapis.com/token",
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: params.toString(),
        },
      );

      const data = await resp.json();
      if (resp.ok && data.access_token) {
        if (data.scope) acc.providerScopes = data.scope;
        acc._cachedToken = data.access_token;
        acc._cachedOAuthGeneration = Number(acc.oauthGeneration || 0);
        acc._cachedExpiresAt =
          Date.now() +
          (data.expires_in ? (data.expires_in - 120) * 1000 : 3400 * 1000);
        return {
          status: "active",
          accessToken: data.access_token,
          error: null,
        };
      }
      if (resp.status === 429 || resp.status >= 500) networkFailure = true;
      if (resp.status === 429) retryAfterSeconds = require("./rate-limit").retryAfterFromHeaders(resp.headers);
    } catch (err) {
      networkFailure = true;
    }
  }

  return {
    status: "invalid",
    error: networkFailure ? "网络通信异常" : "请点击右侧【授权】连接谷歌账号",
    accessToken: null,
    retryAfterSeconds,
    rateLimited: retryAfterSeconds !== null,
  };
}

// Smart Code & Link Extraction with matchAll iterator
function extractCodeAndLinks(subject, bodyText, rawContent) {
  const combined =
    (subject || "") + " \n " + (bodyText || "") + " \n " + (rawContent || "");
  let code = null;
  let codeType = "";

  const stopWords = new Set([
    "for",
    "the",
    "with",
    "your",
    "from",
    "have",
    "this",
    "that",
    "here",
    "ready",
    "next",
    "stay",
    "cool",
    "launch",
    "updates",
  ]);

  // Global iterator to avoid subject header false positive match traps
  const contextMatches = [
    ...combined.matchAll(
      /(?:验证码|动态码|安全码|安全代码|PIN|OTP|code|verify|verification)[:：\s]*([A-Z0-9]{4,8})\b/gi,
    ),
  ];
  for (let match of contextMatches) {
    if (match && match[1]) {
      const val = match[1].trim();
      if (!stopWords.has(val.toLowerCase()) && !/^[a-zA-Z]+$/.test(val)) {
        code = val;
        codeType = "智能识别码";
        break;
      }
    }
  }

  if (!code) {
    const match6 = combined.match(/\b(\d{6})\b/);
    if (match6) {
      code = match6[1];
      codeType = "6位数字码";
    }
  }

  if (!code) {
    const matchFlex = combined.match(/\b(\d{4,8})\b/);
    if (matchFlex) {
      code = matchFlex[1];
      codeType = `${code.length}位数字码`;
    }
  }

  if (!code) {
    const matchAlpha = combined.match(/\b([A-Z0-9]{3,4}[- ][A-Z0-9]{3,4})\b/i);
    if (matchAlpha && !matchAlpha[1].toLowerCase().includes("http")) {
      code = matchAlpha[1];
      codeType = "字母数字混合码";
    }
  }

  const linkRegex =
    /(https?:\/\/[^\s"'<>]+?(?:verify|confirm|activate|login|auth|token|reset|action|click)[^\s"'<>]*)/gi;
  const rawLinks = combined.match(linkRegex) || [];
  const uniqueLinks = [...new Set(rawLinks)].slice(0, 3);

  return {
    code: code || "未发现验证码",
    codeType: code ? codeType : "",
    links: uniqueLinks,
  };
}

async function fetchMicrosoftMails(acc, accessToken) {
  const mails = [];
  try {
    const result = await fetchMicrosoftDelta({
      accessToken,
      cursor: acc.syncCursor,
      fetchImpl: fetch,
      bootstrap:
        acc.syncBootstrap === true ||
        !acc.syncCursor ||
        (acc.syncBootstrap === undefined && !String(acc.syncCursor).includes("$deltatoken")),
    });
    for (const item of result.messages) {
      const rawContent = item.body?.content || "";
      const cleanBody = cleanMailText(rawContent);
      const cleanSubject = decodeMimeHeader(item.subject || "无主题");
      const cleanSender = decodeMimeHeader(
        item.from?.emailAddress?.address || "System",
      );
      const extracted = extractCodeAndLinks(cleanSubject, cleanBody, rawContent);

      mails.push({
        id: "mail_" + item.id,
        nativeThread:item.conversationId,
        messageId: require("./outgoing-mail").validMessageId(item.internetMessageId),
        account: acc.username,
        provider: "microsoft",
        sender: cleanSender,
        ...(item.replyTo?.length?{replyTo:item.replyTo.length===1?item.replyTo[0]?.emailAddress?.address||"":""}:{}),
        recipient: (item.toRecipients || []).map((entry) => entry.emailAddress?.address).filter(Boolean).join(", "),
        cc: (item.ccRecipients || []).map((entry) => entry.emailAddress?.address).filter(Boolean),
        subject: cleanSubject,
        content: cleanBody || "无正文内容",
        preview: item.bodyPreview || cleanBody.substr(0, 100),
        code: extracted.code,
        codeType: extracted.codeType,
        links: extracted.links,
        hasAttachments: item.hasAttachments === true,
        attachments: [],
        isRead: item.isRead === true,
        importance: item.importance || "normal",
        receivedAt: item.receivedDateTime || new Date().toISOString(),
      });
    }
    return { mails, cursor: result.cursor, bootstrap: result.bootstrap, complete: result.complete };
  } catch (error) {
    const wrapped = new Error(`Microsoft 取件失败：${error.message}`);
    wrapped.status = error.status; wrapped.reason = error.reason;
    wrapped.retryAfterSeconds = error.retryAfterSeconds; wrapped.rateLimited = error.rateLimited;
    throw wrapped;
  }
}

async function fetchGoogleMails(acc, accessToken, persistBootstrap) {
  if (accessToken) {
    const mails = [];
    try {
      const pendingBootstrap = getPendingGmailBootstrap(acc);
      const incremental = pendingBootstrap
        ? pendingBootstrap
        : await fetchGmailIncremental({
            accessToken,
            cursor: acc.syncCursor,
            fetchImpl: smartProxyFetch,
          });
      if (!pendingBootstrap && stageGmailBootstrap(acc, incremental)) {
        // Commit this checkpoint before detail requests. A transient detail failure
        // can then replay the exact batch rather than advancing the baseline.
        if (typeof persistBootstrap === 'function') await persistBootstrap(acc);
      }
      for (const msg of incremental.messageIds.map((id) => ({ id }))) {
        const detailResp = await smartProxyFetch(
            `https://gmail.googleapis.com/gmail/v1/users/me/messages/${msg.id}?format=full`,
            {
              headers: { Authorization: `Bearer ${accessToken}` },
            },
        );
        if (detailResp?.status === 404) continue;
        if (!detailResp || !detailResp.ok) {
          const detailError = new Error(`Gmail 邮件详情接口返回 HTTP ${detailResp?.status || "网络错误"}`);
          detailError.status = detailResp?.status;
          throw require("./rate-limit").annotateRateLimit(detailError,
            { headers: detailResp?.headers, rateLimited: detailResp?.status === 429 });
        }

          if (detailResp && detailResp.ok) {
            const item = await detailResp.json();
            const labelIds = item.labelIds || [];
            if (!labelIds.includes("INBOX") && !labelIds.includes("SPAM")) continue;
            const headers = item.payload?.headers || [];
            const rawSubject =
              headers.find((h) => h.name.toLowerCase() === "subject")?.value ||
              "";
            const rawFrom =
              headers.find((h) => h.name.toLowerCase() === "from")?.value || "";
            const rawTo = headers.find((h) => h.name.toLowerCase() === "to")?.value || "";
            const rawCc = headers.find((h) => h.name.toLowerCase() === "cc")?.value || "";
            const dateHeader = headers.find(
              (h) => h.name.toLowerCase() === "date",
            );
            const snippet = item.snippet || "";

            // Decode Full Payload Body HTML/Text
            const fullPayloadBody = getGmailBody(item.payload);
            const cleanBody = cleanMailText(fullPayloadBody || snippet);

            const cleanSubject = decodeMimeHeader(rawSubject) || "无主题";
            const replies=headers.filter(h=>h.name.toLowerCase()==="reply-to");
            const cleanSender = decodeMimeHeader(rawFrom) || "Google System";

            const isSpam = labelIds.includes("SPAM");
            const prefix = isSpam ? "【垃圾箱】" : "";

            // Run extractCodeAndLinks on full body content + subject + snippet
            const extracted = extractCodeAndLinks(
              cleanSubject,
              cleanBody,
              snippet,
            );

            let validTime = new Date().toISOString();
            if (dateHeader && dateHeader.value) {
              const d = new Date(dateHeader.value);
              if (!isNaN(d.getTime())) validTime = d.toISOString();
            }

            const headerValue = (name) => headers.find((h) => h.name.toLowerCase() === name)?.value || "";
            const { validMessageId } = require("./outgoing-mail");
            mails.push({
              id: "mail_gmail_" + item.id,
              nativeThread:item.threadId,
              messageId: validMessageId(headerValue("message-id")),
              inReplyTo: validMessageId(headerValue("in-reply-to")),
              references: headerValue("references").split(/\s+/).map(validMessageId).filter(Boolean).slice(-20),
              account: acc.username,
              provider: "google",
              sender: cleanSender,
              ...(replies.length?{replyTo:replies.length===1?replies[0].value||"":""}:{}),
              recipient: decodeMimeHeader(rawTo),
              cc: decodeMimeHeader(rawCc).split(",").map((value) => value.trim()).filter(Boolean),
              subject: prefix + cleanSubject,
              content: cleanBody || snippet || "无正文内容",
              preview: snippet.substr(0, 100),
              code: extracted.code,
              codeType: extracted.codeType,
              links: extracted.links,
              hasAttachments: require("./attachments").gmailParts(item.payload).length>0,
              attachments: (item.payload?.parts || []).filter((part) => part.filename).map((part) => ({ name: part.filename, mimeType: part.mimeType || "application/octet-stream", size: part.body?.size || 0 })),
              isRead: !labelIds.includes("UNREAD"),
              receivedAt: validTime,
            });
          }
      }
      return {
        mails,
        cursor: incremental.cursor,
        bootstrap: incremental.bootstrap,
        clearBootstrapPending: incremental.bootstrap === true,
      };
    } catch (error) {
      const wrapped = new Error(`Google 取件失败：${error.message}`);
      wrapped.status = error.status; wrapped.reason = error.reason;
      wrapped.retryAfterSeconds = error.retryAfterSeconds; wrapped.rateLimited = error.rateLimited;
      throw wrapped;
    }
  }

  return { mails: [], cursor: acc.syncCursor || null };
}

function hasCurrentSendAuthorization(userId, snapshot) {
  if(!features.enabled("sending")||!storage.db.prepare("SELECT id FROM users WHERE id=? AND enabled=1").get(userId))return false;
  const current = new UserRepository(storage, userId).get("accounts", snapshot.id)?.payload;
  // Refresh can await user actions. Recheck only authorization fields so a
  // concurrent sync checkpoint cannot invalidate an otherwise permitted send.
  return current?.sendEnabled === true && !current.needsSetup &&
    (current.provider!=="imap"||(current.password===snapshot.password&&current.smtpHost===snapshot.smtpHost)) &&
    current.provider === snapshot.provider && current.username === snapshot.username &&
    Number(current.oauthGeneration || 0) === Number(snapshot.oauthGeneration || 0) &&
    current.note === snapshot.note && current.providerScopes === snapshot.providerScopes;
}

async function mailSendFailure(response, provider) {
  const providerStatus = Number.isInteger(response.status) && response.status >= 100 && response.status <= 599
    ? response.status : null;
  const messages = {
    send_permission_missing: "邮件服务未授予发信权限，请在账户页重新授权并允许发信。",
    provider_authorization_invalid: "邮件服务授权已失效，请在账户页重新授权后重试。",
    provider_api_disabled: "Gmail API 未启用，请在 Google Cloud 项目中启用后重试。",
    provider_policy_denied: "邮箱组织策略禁止此应用访问 Gmail，请联系组织管理员。",
    provider_access_denied: "微软拒绝发信，请检查发信授权及邮箱或组织的访问限制。",
    provider_rate_limited: "邮件服务的发信或请求配额已达上限，请稍后重试。",
  };
  let reason = providerStatus === 401 ? "provider_authorization_invalid"
    : providerStatus === 429 ? "provider_rate_limited" : "provider_error";
  if (providerStatus === 403) {
    // Provider messages, metadata and unknown codes can contain credentials or
    // mail content. Only exact, known machine codes select fixed local copy.
    try {
      const data = await response.json();
      const error = data?.error;
      const codes = provider === "google"
        ? [...(Array.isArray(error?.errors) ? error.errors : []), ...(Array.isArray(error?.details) ? error.details : [])].map((item) => item?.reason)
        : [error?.code];
      const allowed = provider === "google" ? {
        insufficientPermissions: "send_permission_missing",
        ACCESS_TOKEN_SCOPE_INSUFFICIENT: "send_permission_missing",
        accessNotConfigured: "provider_api_disabled",
        SERVICE_DISABLED: "provider_api_disabled",
        domainPolicy: "provider_policy_denied",
        dailyLimitExceeded: "provider_rate_limited",
        rateLimitExceeded: "provider_rate_limited",
        userRateLimitExceeded: "provider_rate_limited",
      } : {
        ErrorAccessDenied: "provider_access_denied",
        Authorization_RequestDenied: "provider_access_denied",
        accessDenied: "provider_access_denied",
      };
      const code = codes.find((item) => typeof item === "string" && Object.hasOwn(allowed, item));
      if (code) reason = allowed[code];
    } catch {}
  }
  const retryAfterSeconds = require("./rate-limit").retryAfterFromHeaders(response.headers);
  return { reason, providerStatus, ...(retryAfterSeconds !== null ? { retryAfterSeconds } : {}),
    message: messages[reason] || `邮件服务返回 HTTP ${providerStatus || "未知"}` };
}

async function sendMicrosoftMail(accessToken, targetEmail, testCode, testLink) {
  const mailPayload = {
    message: {
      subject: `【测试验证码】您的登录验证码是 ${testCode}`,
      body: {
        contentType: "Text",
        content: `尊敬的用户：\n\n您正在发起本地测试校验，您的 6 位数字验证码为：${testCode}\n\n如果您需要完成账号激活或验证，请点击下方测试确认链接：\n${testLink}\n\n该验证码有效期为 10 分钟。`,
      },
      toRecipients: [
        {
          emailAddress: {
            address: targetEmail,
          },
        },
      ],
    },
  };

  const resp = await fetch("https://graph.microsoft.com/v1.0/me/sendMail", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(mailPayload),
  });

  if (!resp.ok) {
    const failure = await mailSendFailure(resp, "microsoft");
    return { ok: false, error: failure.message, reason: failure.reason, providerStatus: failure.providerStatus };
  }

  return { ok: true };
}

async function sendGoogleMail(accessToken, targetEmail, testCode, testLink) {
  const subject = `【测试验证码】您的登录验证码是 ${testCode}`;
  const content = `您好！\r\n\r\n您的 6 位数字验证码为：${testCode}\r\n\r\n测试确认链接：${testLink}`;
  const raw = Buffer.from(
    `To: ${targetEmail}\r\nSubject: ${subject}\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${content}`,
  ).toString("base64url");
  const resp = await smartProxyFetch(
    "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ raw }),
    },
  );
  if (!resp.ok) {
    const failure = await mailSendFailure(resp, "google");
    return { ok: false, error: failure.message, reason: failure.reason, providerStatus: failure.providerStatus };
  }
  return { ok: true };
}

function parseImportText(text) {
  const lines = text.split(/\r?\n/);
  const accounts = [];

  for (let line of lines) {
    line = line.trim();
    if (!line) continue;

    let parts = line.includes("----")
      ? line.split("----")
      : line.includes(",")
        ? line.split(",")
        : [line];
    const username = parts[0] ? parts[0].trim() : "";

    if (username) {
      accounts.push({
        id: "acc_" + Date.now() + "_" + Math.random().toString(36).substr(2, 6),
        username: username,
        password: "",
        note: "",
        provider: detectProvider(username),
        status: "pending",
        lastChecked: new Date().toISOString(),
        mailCount: 0,
        createdAt: new Date().toISOString(),
        readEnabled: true,
        sendEnabled: false,
      });
    }
  }
  return accounts;
}

// --- MICROSOFT OFFICIAL DEVICE CODE FLOW ---

const pausedOAuthMessage = "站点已暂停此连接器的新授权，请联系站点管理员。";
function oauthLinkPaused(account) {
  return (account.provider === "google" || account.provider === "microsoft") &&
    !features.enabled(account.provider) && !parseCredentials(account).refreshToken;
}
function rejectPausedLink(res) {
  return res.status(403).json({success:false,message:pausedOAuthMessage});
}

app.post("/api/auth/microsoft/device-code", async (req, res) => {
  pruneOAuthTransactions();
  if (!MICROSOFT_CLIENT_ID)
    return res.status(503).json({
      success: false,
      message: "未配置 MICROSOFT_CLIENT_ID，无法发起 Microsoft OAuth。",
    });
  const tenant = loadTenantState(storage, req.user.id); const requested = tenant.accounts.find((a) => a.id === req.body.accountId);
  if (!requested)
    return res.status(404).json({ success: false, message: "账号不存在" });
  if (requested.provider !== "microsoft")
    return res.status(400).json({
      success: false,
      message: "该账号未选择 Microsoft OAuth 连接器。",
    });
  if (oauthLinkPaused(requested)) return rejectPausedLink(res);
  const clientId = MICROSOFT_CLIENT_ID;
  const params = new URLSearchParams();
  params.append("client_id", clientId);
  params.append(
    "scope",
    `openid profile email https://graph.microsoft.com/Mail.Read${features.enabled("sending") && requested && requested.sendEnabled ? " https://graph.microsoft.com/Mail.Send" : ""} offline_access`,
  );

  try {
    const resp = await fetch(
      "https://login.microsoftonline.com/common/oauth2/v2.0/devicecode",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      },
    );

    const data = await resp.json();
    if (resp.ok && data.user_code && data.device_code) {
      if (oauthLinkPaused(requested)) return rejectPausedLink(res);
      microsoftOAuthTransactions.set(data.device_code, {
        userId: req.user.id, sessionHash: crypto.createHash('sha256').update(readSessionToken(req)).digest('hex'),
        accountId: requested.id, oauthGeneration: Number(requested.oauthGeneration || 0),
        clientId,
        expiresAt: Date.now() + Number(data.expires_in || 600) * 1000,
      });
      res.json({
        success: true,
        userCode: data.user_code,
        deviceCode: data.device_code,
        verificationUri:
          data.verification_uri || "https://microsoft.com/devicelogin",
        expiresIn: data.expires_in,
      });
    } else {
      res.status(400).json({
        success: false,
        message: data.error_description || "发起微软设备码失败",
      });
    }
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post("/api/auth/microsoft/poll-device-token", async (req, res) => {
  pruneOAuthTransactions();
  const { deviceCode } = req.body;
  if (!deviceCode)
    return res.status(400).json({ success: false, message: "缺失 deviceCode" });
  const transaction = microsoftOAuthTransactions.get(deviceCode);
  if (!transaction)
    return res.status(400).json({
      success: false,
      message: "Microsoft 授权事务不存在或已经结束。",
    });
  if (transaction.expiresAt < Date.now()) {
    microsoftOAuthTransactions.delete(deviceCode);
    return res
      .status(400)
      .json({ success: false, message: "Microsoft 授权事务已过期。" });
  }
  if (transaction.userId !== req.user.id || transaction.sessionHash !== crypto.createHash('sha256').update(readSessionToken(req)).digest('hex')) return res.status(403).json({success:false,message:'OAuth 事务不属于当前会话'});
  const tenant = loadTenantState(storage, req.user.id); const targetAcc = tenant.accounts.find(
    (account) => account.id === transaction.accountId,
  );
  if (!targetAcc || targetAcc.provider !== "microsoft") {
    microsoftOAuthTransactions.delete(deviceCode);
    return res.status(409).json({
      success: false,
      message: "原 Microsoft 账户不存在或连接器已改变。",
    });
  }

  if (oauthLinkPaused(targetAcc)) {
    microsoftOAuthTransactions.delete(deviceCode);
    return rejectPausedLink(res);
  }
  if (!transaction.clientId)
    return res
      .status(503)
      .json({ success: false, message: "未配置 MICROSOFT_CLIENT_ID。" });
  const clientId = transaction.clientId;
  const params = new URLSearchParams();
  params.append("grant_type", "urn:ietf:params:oauth:grant-type:device_code");
  params.append("client_id", clientId);
  params.append("device_code", deviceCode);

  try {
    const resp = await fetch(
      "https://login.microsoftonline.com/common/oauth2/v2.0/token",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
        signal: AbortSignal.timeout(15000),
      },
    );

    const tokenData = await resp.json();

    if (resp.ok && (tokenData.access_token || tokenData.refresh_token)) {
      let userEmail = "";

      // Try 1: Parse ID Token JWT Payload (preferred_username)
      if (tokenData.id_token) {
        try {
          const parts = tokenData.id_token.split(".");
          const payload = JSON.parse(
            Buffer.from(parts[1], "base64").toString("utf8"),
          );
          if (payload.preferred_username)
            userEmail = payload.preferred_username;
          else if (payload.email) userEmail = payload.email;
          else if (payload.upn) userEmail = payload.upn;
        } catch {}
      }

      // Try 2: Fetch /v1.0/me API
      if (!userEmail) {
        try {
          const userResp = await fetch("https://graph.microsoft.com/v1.0/me", {
            headers: { Authorization: `Bearer ${tokenData.access_token}` },
          });
          const userData = await userResp.json();
          if (userData.userPrincipalName)
            userEmail = userData.userPrincipalName;
          else if (userData.mail) userEmail = userData.mail;
        } catch (e) {}
      }

      const latestTenant = loadTenantState(storage, transaction.userId);
      const latestAcc = latestTenant.accounts.find((account) => account.id === transaction.accountId);
      if (!latestAcc || latestAcc.provider !== "microsoft" || Number(latestAcc.oauthGeneration || 0) !== Number(transaction.oauthGeneration || 0)) {
        microsoftOAuthTransactions.delete(deviceCode);
        return res.status(409).json({ success: false, status: "failed", error: "账户授权配置已变更，请重新发起授权。" });
      }
      if (oauthLinkPaused(latestAcc)) {
        microsoftOAuthTransactions.delete(deviceCode);
        return rejectPausedLink(res);
      }
      const identity = validateOAuthIdentity(latestTenant.accounts, latestAcc, userEmail);
      if (!identity.ok) {
        microsoftOAuthTransactions.delete(deviceCode);
        return res.status(409).json({ success: false, status: "failed", error: identity.reason });
      }
      const refreshToken = tokenData.refresh_token || "";
      latestAcc.username = identity.identity;
      latestAcc.status = "active";
      latestAcc.note = refreshToken;
      latestAcc.providerScopes = tokenData.scope || latestAcc.providerScopes || "";
      clearCachedOAuthToken(latestAcc);
      latestAcc.lastChecked = new Date().toISOString();
      const expected = latestAcc.storageUpdatedAt; delete latestAcc.storageUpdatedAt; delete latestAcc.storageCreatedAt;
      if (!latestTenant.repo.updateIfUnchanged('accounts', latestAcc.id, latestAcc, { provider: latestAcc.provider, address: latestAcc.username }, expected)) {
        microsoftOAuthTransactions.delete(deviceCode);
        return res.status(409).json({ success: false, status: "failed", error: "账户在授权完成时已变更，请重新授权。" });
      }
      microsoftOAuthTransactions.delete(deviceCode);
      res.json({
        success: true,
        status: "completed",
        account: publicAccount(latestAcc),
      });
    } else {
      if (tokenData.error === "authorization_pending") {
        res.json({ success: true, status: "pending" });
      } else {
        microsoftOAuthTransactions.delete(deviceCode);
        res.json({
          success: false,
          status: "failed",
          error: tokenData.error_description || tokenData.error,
        });
      }
    }
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// --- GOOGLE OAUTH BROWSER FLOW ---

app.get("/api/auth/google/url", (req, res) => {
  pruneOAuthTransactions();
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET)
    return res.status(503).json({
      success: false,
      message:
        "未配置 GOOGLE_CLIENT_ID 或 GOOGLE_CLIENT_SECRET，无法发起 Google OAuth。",
    });
  const accountId = String(req.query.id || "");
  const tenant = loadTenantState(storage, req.user.id); const account = tenant.accounts.find((item) => item.id === accountId);
  if (!account)
    return res.status(404).json({ success: false, message: "账号不存在" });
  if (account.provider !== "google")
    return res
      .status(400)
      .json({ success: false, message: "该账号未选择 Google OAuth 连接器。" });
  if (oauthLinkPaused(account)) return rejectPausedLink(res);
  const state = crypto.randomBytes(24).toString("base64url");
  const verifier = crypto.randomBytes(48).toString("base64url");
  const challenge = crypto
    .createHash("sha256")
    .update(verifier)
    .digest("base64url");
  const scope = `https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/userinfo.email${features.enabled("sending") && account.sendEnabled ? " https://www.googleapis.com/auth/gmail.send" : ""}`;
  const redirectUri = `${PUBLIC_BASE_URL}/auth/google/callback`;
  googleOAuthTransactions.set(state, {
    userId: req.user.id, sessionHash: crypto.createHash('sha256').update(readSessionToken(req)).digest('hex'),
    accountId, oauthGeneration: Number(account.oauthGeneration || 0),
    verifier,
    clientId: GOOGLE_CLIENT_ID,
    clientSecret: GOOGLE_CLIENT_SECRET,
    redirectUri,
    expiresAt: Date.now() + 10 * 60 * 1000,
  });
  const url = `https://accounts.google.com/o/oauth2/v2/auth?response_type=code&client_id=${encodeURIComponent(GOOGLE_CLIENT_ID)}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${encodeURIComponent(scope)}&access_type=offline&prompt=consent&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&state=${encodeURIComponent(state)}`;
  res.json({ success: true, url });
});

app.get("/auth/google/login", (req, res) => {
  res.status(410).json({
    success: false,
    message: "此入口已弃用，请通过受保护的 /api/auth/google/url 创建授权链接。",
  });
});

app.get("/auth/google/callback", async (req, res) => {
  const { code, state, error } = req.query;
  const transaction = googleOAuthTransactions.get(state);
  googleOAuthTransactions.delete(state);
  if (!transaction || transaction.expiresAt < Date.now())
    return res
      .status(400)
      .send("这里是 Google OAuth 回调地址，不是登录页面。请勿直接打开；请把它复制到 Google 控制台的 Authorized redirect URIs。需要授权邮箱时，请回到本站的邮箱账户并点击“授权”。");
  const callbackSession = readSessionToken(req);
  const callbackUser = callbackSession && authService.session(callbackSession);
  if (!callbackSession || !callbackUser || callbackUser.id !== transaction.userId || transaction.sessionHash !== crypto.createHash('sha256').update(callbackSession).digest('hex')) return res.status(403).send('OAuth 授权会话不匹配。');

  if (error || !code) {
    return res.send(`
      <div style="font-family: sans-serif; text-align: center; padding: 50px; background: #0f172a; color: #ef4444;">
        <h2>❌ 谷歌登录授权取消或失败</h2>
        <p>${escapeHtml(error || "未接收到 Authorization Code")}</p>
        <button onclick="window.close()" style="padding: 10px 20px; background: #334155; color: #fff; border: none; border-radius: 6px; cursor: pointer;">关闭窗口</button>
      </div>
    `);
  }

  try {
    const params = new URLSearchParams();
    params.append("code", code);
    if (!features.enabled("google")) {
      const linked = loadTenantState(storage, transaction.userId).accounts.find(a=>a.id===transaction.accountId);
      if (!linked || linked.provider!=="google" || oauthLinkPaused(linked)) return res.status(403).send(pausedOAuthMessage);
    }
    params.append("client_id", transaction.clientId);
    params.append("client_secret", transaction.clientSecret);
    params.append("redirect_uri", transaction.redirectUri);
    params.append("grant_type", "authorization_code");
    params.append("code_verifier", transaction.verifier);

    const tokenResp = await smartProxyFetch(
      "https://oauth2.googleapis.com/token",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      },
    );

    const tokenData = await tokenResp.json();

    if (tokenResp.ok && (tokenData.access_token || tokenData.refresh_token)) {
      let userEmail = "";
      try {
        const userResp = await smartProxyFetch(
          "https://www.googleapis.com/oauth2/v2/userinfo",
          {
            headers: { Authorization: `Bearer ${tokenData.access_token}` },
          },
        );
        const userData = await userResp.json();
        if (userData.email) userEmail = userData.email;
      } catch (e) {}

      const tenant = loadTenantState(storage, transaction.userId); const targetAcc = tenant.accounts.find(
        (a) => a.id === transaction.accountId,
      );
      if (!targetAcc || targetAcc.provider !== "google") {
        return res
          .status(409)
          .send(
            "原 Google 账户已不存在或服务商已变更，请回到本站重新添加并授权。",
          );
      }

      const latestTenant = loadTenantState(storage, transaction.userId);
      const latestAcc = latestTenant.accounts.find((account) => account.id === transaction.accountId);
      if (!latestAcc || latestAcc.provider !== "google" || Number(latestAcc.oauthGeneration || 0) !== Number(transaction.oauthGeneration || 0)) {
        return res.status(409).send("账户授权配置已变更，请重新发起授权。");
      }
      if (oauthLinkPaused(latestAcc)) return res.status(403).send(pausedOAuthMessage);
      const identity = validateOAuthIdentity(latestTenant.accounts, latestAcc, userEmail);
      if (!identity.ok)
        return res.status(409).send(escapeHtml(identity.reason));

      const refreshToken = tokenData.refresh_token || parseCredentials(latestAcc).refreshToken;
      latestAcc.username = identity.identity;
      latestAcc.status = "active";
      latestAcc.note = refreshToken;
      latestAcc.providerScopes = tokenData.scope || latestAcc.providerScopes || "";
      clearCachedOAuthToken(latestAcc);
      latestAcc.lastChecked = new Date().toISOString();
      const expected = latestAcc.storageUpdatedAt; delete latestAcc.storageUpdatedAt; delete latestAcc.storageCreatedAt;
      if (!latestTenant.repo.updateIfUnchanged('accounts', latestAcc.id, latestAcc, { provider: latestAcc.provider, address: latestAcc.username }, expected)) {
        return res.status(409).send("账户在授权完成时已变更，请重新授权。");
      }

      res.send(`
        <div style="font-family: sans-serif; text-align: center; padding: 50px; background: #0f172a; color: #10b981;">
          <h2>🎉 谷歌 OAuth2 授权成功！</h2>
          <p style="color: #cbd5e1;">已绑定邮箱，即将返回收件港检查同步状态： <strong>${escapeHtml(userEmail)}</strong></p>
          <script>
            try {
              sessionStorage.setItem("ih-authorized", JSON.stringify({
                userId: ${JSON.stringify(transaction.userId).replace(/</g, "\\u003c")},
                accountId: ${JSON.stringify(latestAcc.id).replace(/</g, "\\u003c")},
                at: Date.now()
              }));
            } catch {}
            setTimeout(() => window.location.replace("/"), 1000);
          </script>
        </div>
      `);
    } else {
      res.send(`
        <div style="font-family: sans-serif; text-align: center; padding: 50px; background: #0f172a; color: #ef4444;">
          <h2>❌ 令牌兑换失败</h2>
          <p>${escapeHtml(tokenData.error_description || tokenData.error || "无法由 Authorization Code 换取 Token")}</p>
        </div>
      `);
    }
  } catch (err) {
    res.send(
      `<div style="font-family: sans-serif; text-align: center; padding: 50px; background: #0f172a; color: #ef4444;"><h2>❌ 网络请求失败</h2><p>${escapeHtml(err.message)}</p></div>`,
    );
  }
});

// --- REST API ENDPOINTS ---

function attentionRequired(account,health){
  return !account.needsSetup&&account.status!=="pending"&&
    ["network","authorization","permission","configuration","sync_failed"].includes(health.state);
}
app.get("/api/v1/account-health",(req,res)=>{
  const accounts=loadTenantState(storage,req.user.id).accounts;
  const count=accounts.filter(a=>attentionRequired(a,accountHealth(a))).length;
  res.set("Cache-Control","private, no-store").json({success:true,count});
});
function publicAccount(account) {
  const {
    password,
    note,
    accessToken,
    refreshToken,
    token,
    _cachedToken,
    _cachedExpiresAt,
    _cachedOAuthGeneration,
    errorDetail,
    lastSyncError,
    ...safe
  } = account;
  const health=accountHealth(account);
  return { ...safe, oauthLinkPaused:oauthLinkPaused(account), health, attentionRequired:attentionRequired(account,health) };
}

app.get("/api/tg/config", (req, res) => res.status(410).json({ success: false, message: "旧 Telegram 配置接口已停用，请使用通知渠道设置。" }));

app.post("/api/tg/config", (req, res) => res.status(410).json({ success: false, message: "旧 Telegram 配置接口已停用，请使用通知渠道设置。" }));

app.post("/api/tg/test", (req, res) => res.status(410).json({ success: false, message: "旧 Telegram 测试接口已停用，请使用通知渠道测试。" }));

app.get("/api/stats", (req, res) => {
  const tenant = loadTenantState(storage, req.user.id), accounts = tenant.accounts, mails = tenant.mails;
  const msCount = accounts.filter(
    (a) => (a.provider || detectProvider(a.username)) === "microsoft",
  ).length;
  const ggCount = accounts.filter(
    (a) => (a.provider || detectProvider(a.username)) === "google",
  ).length;

  res.json({
    totalAccounts: accounts.length,
    activeAccounts: accounts.filter((a) => a.status === "active").length,
    invalidAccounts: accounts.filter((a) => a.status === "invalid")
      .length,
    microsoftAccounts: msCount,
    googleAccounts: ggCount,
    totalMails: mails.length,
    totalCodes: mails.filter((m) => m.code && m.code !== "未发现验证码")
      .length,
    syncFailures: accounts.filter((account) => account.syncStatus === "failed").length,
    notificationFailures: storage.db.prepare("SELECT count(*) AS count FROM notification_deliveries WHERE user_id=? AND status LIKE '%\"state\":\"failed\"%'").get(req.user.id).count,
    lastSuccessfulSyncAt: accounts.map((account) => account.lastSyncAt).filter(Boolean).sort().at(-1) || null,
  });
});

require('./account-aliases').register(app,storage,authService);
app.get("/api/accounts", (req, res) => {
  const accounts = require("./account-organize").withOrganization(storage,req.user.id,loadTenantState(storage, req.user.id).accounts.map(publicAccount));
  res.json({ success: true, accounts });
});

app.put("/api/accounts/:id/permissions", (req, res) => {
  const tenant = loadTenantState(storage, req.user.id); const account = tenant.accounts.find((a) => a.id === req.params.id);
  if (!account)
    return res.status(404).json({ success: false, message: "账号不存在" });
  if(req.body.sendEnabled===true&&!features.enabled("sending"))return res.status(403).json({success:false,message:"全站发信已暂停"});
  if(account.needsSetup)return res.status(409).json({success:false,message:"请先完成邮箱连接。"});
  if(account.provider==="imap" && req.body.sendEnabled===true && !account.smtpHost) return res.status(400).json({success:false,message:"此连接未配置 SMTP，请在连接时勾选发信。"});
  const oauthPermissionChanged =
    (typeof req.body.readEnabled === "boolean" && req.body.readEnabled !== account.readEnabled) ||
    (typeof req.body.sendEnabled === "boolean" && req.body.sendEnabled !== account.sendEnabled);
  if (typeof req.body.readEnabled === "boolean")
    account.readEnabled = req.body.readEnabled;
  if (typeof req.body.sendEnabled === "boolean")
    account.sendEnabled = req.body.sendEnabled;
  if (oauthPermissionChanged) {
    account.oauthGeneration = Number(account.oauthGeneration || 0) + 1;
    clearCachedOAuthToken(account);
  }
  if (typeof req.body.syncEnabled === "boolean")
    account.syncEnabled = req.body.syncEnabled;
  if (req.body.pollIntervalSeconds !== undefined) {
    const interval = Number(req.body.pollIntervalSeconds);
    if (!Number.isFinite(interval) || interval < 30 || interval > 3600)
      return res.status(400).json({ success: false, message: "同步间隔必须为 30–3600 秒" });
    account.pollIntervalSeconds = Math.round(interval);
  }
  tenant.repo.update('accounts', account.id, account, { provider: account.provider, address: account.username });
  res.json({
    success: true,
    account: publicAccount(account),
    message: "权限已保存；变更发信权限后请重新授权。",
  });
});

app.post("/api/accounts/:id/revoke", (req, res) => {
  const tenant = loadTenantState(storage, req.user.id); const account = tenant.accounts.find((item) => item.id === req.params.id);
  if (!account)
    return res.status(404).json({ success: false, message: "账号不存在" });
  if(account.provider==="imap") return res.status(400).json({success:false,message:"请在服务商处撤销专用密码。"});
  clearOAuthSecrets(account);
  clearCachedOAuthToken(account);
  account.oauthGeneration = Number(account.oauthGeneration || 0) + 1;
  account.status = "pending";
  account.syncStatus = "pending";
  account.lastSyncError = "授权已由用户撤销";
  account.nextSyncAt = null;
  tenant.repo.update('accounts', account.id, account, { provider: account.provider, address: account.username });
  authService.audit(req.user, 'account.oauth.revoked', 'mail_account', account.id, {});
  res.json({ success: true, account: publicAccount(account) });
});

app.get("/api/v1/notification-rules", (req, res) => {
  const tenant = loadTenantState(storage, req.user.id);
  res.json({ success: true, policy: readTenantNotificationPolicy(req.user.id, tenant), behavior: { matching: "启用规则的条件按 AND 匹配；多条命中规则合并渠道且每封邮件每渠道只投递一次。", disabledRules: "全部规则关闭时使用所有启用渠道。", quietHours: "免打扰期间创建待投递记录，结束后自动恢复。", dedupe: "仅抑制同渠道且此前投递成功的相同内容；不会合并不同邮件正文。" } });
});
app.post("/api/v1/notification-rules/preview",(req,res)=>{
  res.set("Cache-Control","private, no-store");
  if(!req.user)return res.status(401).end();
  const repo=new UserRepository(storage,req.user.id);
  const accounts=new Set(repo.list("accounts").map(row=>row.id));
  const channels=repo.list("channels").map(row=>({id:row.id,enabled:row.payload.enabled&&availablePushChannel({...row.payload,type:row.type})}));
  const {policy:input,sample,mailId,at}=req.body||{};
  let policy;
  try{
    policy=normalizePolicy(input,{accountIds:accounts,channelIds:new Set(channels.map(c=>c.id))});
  }catch(error){
    return res.status(400).json({message:error instanceof TypeError?"请检查通知规则格式":error.message});
  }
  const now=at??Date.now();
  if(!Number.isSafeInteger(now)||now<0||now>4102444800000)return res.status(400).json({message:"预览时间无效"});
  let mail;
  if(mailId!==undefined){
    const row=typeof mailId==="string"&&repo.get("messages",mailId);
    if(!row||row.payload.direction==="sent")return res.status(404).json({message:"当前邮件不可用"});
    mail={...row.payload,accountId:row.account_id||row.payload.accountId};
  }else{
    if(!sample||typeof sample!=="object"||Array.isArray(sample)||
      (sample.accountId&&!accounts.has(sample.accountId))||
      Object.entries({sender:254,subject:300,content:4000}).some(([k,n])=>typeof sample[k]!=="string"||sample[k].length>n))
      return res.status(400).json({message:"请检查模拟邮件及邮箱账户"});
    mail={accountId:sample.accountId||null,sender:sample.sender,subject:sample.subject,content:sample.content};
  }
  const match=explainMatches(policy,mail,channels);
  const muted=accountMuted(req.user.id,mail.accountId);
  const quiet=isQuiet(policy,now),paused=!features.automaticNotifications();
  let entries={};
  if(policy.dedupeMinutes){
    try{entries=JSON.parse(authService.setting(dedupeSettingKey(req.user.id),'{}'))||{};}catch{}
  }
  const junkReason=junkRules.matcher(storage,req.user.id)(mail);
  const outcomes=match.channelIds.map(id=>{
    const prior=policy.dedupeMinutes&&entries[deliveryDedupeKey(id,mail)];
    const state=muted?'account_muted':junkReason?'local_junk':paused?'paused':quiet?'quiet':duplicateState(prior?.at>now?null:prior,policy.dedupeMinutes,now)||'candidate';
    return {id,state};
  });
  res.json({success:true,...match,muted,junkReason,paused,quiet,at:now,outcomes,dedupeMinutes:policy.dedupeMinutes});
});
app.put("/api/v1/notification-rules", (req, res) => {
  const tenant = loadTenantState(storage, req.user.id);
  try {
    const policy = normalizePolicy(req.body || {}, { accountIds: new Set(tenant.accounts.map((account) => account.id)), channelIds: new Set(tenant.channels.map((channel) => channel.id)) });
    storage.db.prepare("INSERT OR REPLACE INTO instance_settings (key,value) VALUES (?,?)").run(notificationPolicyKey(req.user.id), JSON.stringify(policy));
    authService.audit(req.user, "notification.policy.updated", "notification_policy", null, { rules: policy.rules.length });
    res.json({ success: true, policy });
  } catch (error) { res.status(400).json({ success: false, message: error.message }); }
});

app.get("/api/v1/notifications", (req, res) => {
  const tenant = loadTenantState(storage, req.user.id);
  const setting = storage.db.prepare('SELECT value FROM instance_settings WHERE key=?').get(`user:${req.user.id}:shareLinkDays`);
  const shareLinkDays = setting ? Math.min(365, Math.max(1, Number(setting.value) || 30)) : 30;
  res.json({
    success: true,
    catalog: CHANNELS,
    pushServices:pushServices.read(authService),
    configuration: publicConfig({ includeFullBody: true, shareLinkDays, channels: tenant.channels }),
  });
});

app.get("/api/v1/notifications/deliveries", (req, res) => {
  const state = String(req.query.state || "").trim().toLowerCase();
  if (state && !["pending", "sending", "delivered", "failed", "skipped"].includes(state))
    return res.status(400).json({ success: false, message: "无效的投递状态" });
  const positiveInt = (value, fallback, max) => {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, max) : fallback;
  };
  const page = positiveInt(req.query.page, 1, Number.MAX_SAFE_INTEGER);
  const pageSize = positiveInt(req.query.pageSize || req.query.limit, 30, 100);
  // status is historical JSON and may be malformed in old databases. Parse it
  // defensively instead of relying on JSON text matching in SQL.
  const allRows = storage.db.prepare("SELECT d.id,d.channel_id,d.message_id,d.status,d.created_at,c.type AS channel_type,m.payload AS message_payload FROM notification_deliveries d LEFT JOIN notification_channels c ON c.id=d.channel_id AND c.user_id=d.user_id LEFT JOIN mail_messages m ON m.id=d.message_id AND m.user_id=d.user_id WHERE d.user_id=? ORDER BY d.created_at DESC").all(req.user.id);
  const matchingRows = state
    ? allRows.filter((row) => parseDeliveryStatus(row.status).state === state)
    : allRows;
  const total = matchingRows.length;
  const rows = matchingRows.slice((page - 1) * pageSize, page * pageSize);
  const deliveries = rows.map((row) => {
    const meta = parseDeliveryStatus(row.status);
    let storedMail = null;
    try { storedMail = row.message_payload ? storage.decrypt(row.message_payload) : null; } catch {}
    const failed = meta.state === "failed";
    const isTest = meta.kind === "test";
    return {
      id: row.id,
      kind: isTest ? "test" : "mail",
      state: ["pending", "sending", "delivered", "failed", "skipped"].includes(meta.state) ? meta.state : "pending",
      attempts: Number.isFinite(Number(meta.attempts)) ? Math.max(0, Number(meta.attempts)) : 0,
      createdAt: isoTime(row.created_at),
      updatedAt: isoTime(meta.updatedAt) || isoTime(row.created_at),
      nextRetryAt: isTest || Number(meta.attempts || 0) >= 3 ? null : isoTime(meta.nextRetryAt),
      channelType: Object.hasOwn(CHANNELS, row.channel_type || meta.channelType || "") ? (row.channel_type || meta.channelType) : "unknown",
      mail: storedMail ? { id: row.message_id, subject: String(storedMail.subject || ""), sender: String(storedMail.sender || ""), account: String(storedMail.account || ""), receivedAt: isoTime(storedMail.receivedAt) } : null,
      error: failed ? safeFailure(meta.error?.code || meta.error || "delivery_failed") : null,
      deferredReason: meta.deferredReason || meta.skippedReason || null,
      deliveryNote: "渠道接受不代表终端已读。",
    };
  });
  res.json({ success: true, deliveries, total, page, pageSize });
});

function requireConnectorOwner(req, res) {
  if (req.user?.role === "owner") return true;
  res.status(403).json({ success: false, message: "仅 Owner 可以管理连接器配置" });
  return false;
}
app.get("/api/v1/connectors/status", (req, res) => {
  const configuration = publicConnectorConfig();
  res.json({
    success: true,
    providers: {
      google: { configured: Boolean(configuration.google.clientIdConfigured && configuration.google.clientSecretConfigured) },
      microsoft: { configured: Boolean(configuration.microsoft.configured) },
    },
  });
});
app.get("/api/v1/connectors", (req, res) => {
  if (!requireConnectorOwner(req, res)) return;
  res.json({ success: true, configuration: publicConnectorConfig() });
});
app.put("/api/v1/connectors", (req, res) => {
  if (!requireConnectorOwner(req, res)) return;
  try {
    const previous = gData.connectorConfig;
    const candidate = updateStoredConnectorConfig(
      gData.connectorConfig,
      req.body || {},
    );
    resolveConnectorConfig(candidate, process.env, PORT);
    gData.connectorConfig = candidate;
    try {
      saveDataToDisk();
    } catch (error) {
      gData.connectorConfig = previous;
      throw error;
    }
    applyConnectorConfig();
    res.json({ success: true, configuration: publicConnectorConfig() });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
});

function connectorCheck(req, res) {
  if (!requireConnectorOwner(req, res)) return;
  const configuration = publicConnectorConfig();
  const microsoftReady = configuration.microsoft.configured;
  const googleReady = configuration.google.clientIdConfigured && configuration.google.clientSecretConfigured;
  const results = {
    microsoft: { ready: microsoftReady, checked: "local_configuration_only", message: microsoftReady ? "本地 Client ID 格式可用于发起逐邮箱授权。" : "请填写 Microsoft Client ID。" },
    google: { ready: googleReady, checked: "local_configuration_only", message: googleReady ? "本地 Client ID 与 Secret 已配置；请在 Google 控制台核对回调地址。" : "请同时填写 Google Client ID 与 Client Secret。" },
  };
  results.microsoft.checks = [{label:"Client ID 已配置",ok:!!configuration.microsoft.configured}];
  results.google.checks = [
    {label:"Client ID 已配置",ok:!!configuration.google.clientIdConfigured},
    {label:"Client Secret 已配置（不回显）",ok:!!configuration.google.clientSecretConfigured},
    {label:"回调地址已生成",ok:!!configuration.googleCallbackUrl,detail:configuration.googleCallbackUrl},
  ];
  res.json({ success: true, ready: microsoftReady || googleReady, results, configuration, limitations: ["未向 Microsoft 或 Google 发起网络请求。", "不会验证 OAuth 同意屏、Google 发布状态、测试用户、管理员同意或现有授权有效性。", "响应不包含 Client Secret、refresh token 或 access token。"] });
}
app.get("/api/v1/connectors/check", connectorCheck);
app.post("/api/v1/connectors/check", connectorCheck);

app.put("/api/v1/notifications", (req, res) => {
  try {
    const tenant = loadTenantState(storage, req.user.id);
    const incoming = Array.isArray(req.body.channels) ? req.body.channels : [];
    const previous = tenant.channels;
    const channels = incoming.filter(c=>c.id||c.enabled||Object.keys(c.config||{}).length).map((channel, index) => {
      if (!Object.hasOwn(CHANNELS, channel.type))
        throw new Error(`未知通知渠道: ${channel.type}`);
      const old = previous.find(
        (item) => item.id === channel.id || item.type === channel.type,
      );
      if(old&&old.type!==channel.type)throw Error('渠道类型已变更');
      const disclosure=channel.disclosure??'private';
      if(!['private','summary','link'].includes(disclosure))throw Error('通知内容选项无效');
      if(disclosure!=='private'&&channel.confirmDisclosure!==true)throw Error('请确认向该渠道公开邮件信息');
      const bound=pushServices.supports(channel.type)?pushServices.bind(authService,channel,old):null;
      return validateChannelPolicy({
        ...(bound?{serviceId:bound.serviceId}:{}),
        disclosure,
        id: old?.id || channel.id || `${channel.type}_${Date.now()}_${index}`,
        type: channel.type,
        enabled: channel.enabled === true,
        config: bound?bound.config:{ ...(old?.config || {}), ...(channel.config || {}) },
      }, req.user.role);
    });
    const shareLinkDays = Math.min(365, Math.max(1, Number(req.body.shareLinkDays) || 30));
    // Keep service-bound rows when an older client or disabled service hides the card.
    for(const old of previous)if(pushServices.supports(old.type)&&!channels.some(c=>c.type===old.type))channels.push(old);
    const quota = authService.quota(req.user.id).notification_limit;
    const counted=c=>!pushServices.supports(c.type)||availablePushChannel(c)&&(c.enabled||Object.keys(c.config||{}).length);
    if (Number.isInteger(quota) && quota >= 0) {
      const existing=new Set(previous.filter(counted).map(c=>c.id));
      const next=channels.filter(counted);
      if(next.length>quota && next.some(c=>!existing.delete(c.id)))throw new Error('已达到当前账户配额');
    }
    storage.db.exec('BEGIN IMMEDIATE');
    try{
    for (const channel of channels) { const old = previous.find((item) => item.id === channel.id); if (old) tenant.repo.update('channels', old.id, channel, { type: channel.type }); else channel.id = tenant.repo.insert('channels', channel, { type: channel.type }); }
    for (const old of previous) if (!channels.some((item) => item.id === old.id)) tenant.repo.delete('channels', old.id);
    storage.db.prepare('INSERT OR REPLACE INTO instance_settings (key,value) VALUES (?,?)').run(`user:${req.user.id}:shareLinkDays`, String(shareLinkDays));
    authService.audit(req.user, 'notification.channels.updated', 'notification_channel', null, { count: channels.length,summary:channels.filter(c=>c.disclosure==='summary').length,link:channels.filter(c=>c.disclosure==='link').length });
    storage.db.exec('COMMIT');
    }catch(error){storage.db.exec('ROLLBACK');throw error;}
    res.json({
      success: true,
      configuration: publicConfig({ includeFullBody: true, shareLinkDays, channels }),
    });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
});

app.post("/api/v1/notifications/:type/test", async (req, res) => {
  const type = req.params.type;
  if (!Object.hasOwn(CHANNELS, type))
    return res.status(404).json({ success: false, message: "通知渠道不存在" });
  const tenant = loadTenantState(storage, req.user.id);
  const saved = tenant.channels.find((item) => item.type === type);
  const channel = {
    type,
    enabled: true,
    config: { ...(saved?.config || {}), ...(req.body.config || {}) },
  };
  try {
    const candidate=pushServices.supports(type)?pushServices.resolve(authService,pushServices.bind(authService,{
      type,enabled:true,serviceId:req.body.serviceId,config:req.body.config
    },saved)):channel;
    const validatedChannel = validateChannelPolicy(candidate, req.user.role);
    await send(
      validatedChannel,
      messageFor({
        subject: `${readSiteName(authService)} 通知测试`,
        account: "local@inboxharbor.app",
        sender: readSiteName(authService),
        siteName: readSiteName(authService),
        content: `${readSiteName(authService)} 的渠道连接正常。新邮件通知内容取决于此渠道已保存的隐私设置。`,
      }), req.user.role,
    );
    recordTenantTestDelivery(req.user.id, saved?.id, type, true);
    authService.audit(req.user, "notification.channel.tested", "notification_channel", saved?.id || null, { type });
    res.json({ success: true, message: `${CHANNELS[type].name} 测试成功` });
  } catch (error) {
    recordTenantTestDelivery(req.user.id, saved?.id, type, false, error);
    const safe = safeFailure(error);
    res.status(400).json({ success: false, message: safe.label, error: safe });
  }
});

// Session-only compatibility endpoint. Do not expose message links or raw payloads.
const lookupLimiter=new BoundedAuthRateLimiter({limit:30,globalLimit:30,maxEntries:4096});
const lookupSiteLimiter=new BoundedAuthRateLimiter({limit:600,globalLimit:600});
app.get("/api/accounts/lookup",(req,res)=>{
  res.set("Cache-Control","private, no-store");
  if(!features.enabled("lookupApi"))return res.status(403).json({success:false,message:"站点已关闭快捷查询 API"});
  const user=req.user.id;
  // Requests over an individual's allowance must not exhaust the site budget.
  const retryAfter=lookupLimiter.consume("lookup",user,user).retryAfter||
    lookupSiteLimiter.consume("lookup","site","site").retryAfter;
  if(retryAfter)return res.set("Retry-After",String(retryAfter)).status(429).json({success:false,message:"查询过于频繁，请稍后重试"});
  const raw=req.query.username??req.query.email;
  if(typeof raw!=="string"||!raw.trim()||raw.length>254||req.query.username!==undefined&&req.query.email!==undefined)
    return res.status(400).json({success:false,message:"请填写一个邮箱地址"});
  const query=raw.trim().toLowerCase();
  const matches=storage.db.prepare("SELECT id,address,provider FROM mail_accounts WHERE user_id=?").all(user)
    .filter(row=>(query.includes("@")?row.address:row.address.split("@")[0]).toLowerCase()===query);
  if(!matches.length)return res.json({success:true,found:false,message:"未找到邮箱"});
  if(matches.length>1)return res.status(400).json({success:false,message:"匹配到多个邮箱，请填写完整地址"});
  const {id,address:username,provider}=matches[0];
  const {status}=new UserRepository(storage,user).get("accounts",id).payload;
  const cleared=new Set(loadTenantState(storage,user).tombstones);
  const latest=require("./code-center").recentCodes(storage,user,{id})
    .find(item=>item.code&&item.code!=="707070"&&!cleared.has(item.id)&&!cleared.has(item.code));
  const valid=latest&&(!latest.expiresAt||Date.parse(latest.expiresAt)>Date.now());
  res.json({success:true,found:true,account:{id,username,provider,status},latestCode:valid?{
    code:latest.code,codeType:/^\d+$/.test(latest.code)?latest.code.length+"位数字码":"字母数字混合码",receivedAt:latest.receivedAt,expiresAt:latest.expiresAt,links:[],domains:latest.domains
  }:null});
});

app.get("/api/export-ms-txt", (req, res) => {
  res.status(410).json({
    success: false,
    message: "为保护本机凭据，明文账号密码导出已移除。",
  });
});

// Import Accounts Endpoint with Smart Upsert (Updates existing accounts if username matches)
app.post("/api/accounts/import", (req, res) => {
  res.status(410).json({
    success: false,
    message:
      "旧导入接口已停用，请在邮箱账户页批量添加，并明确选择 Google 或 Microsoft。",
  });
});

app.post("/api/accounts/add-outlook-tool", (req, res) =>
  res.status(410).json({
    success: false,
    message:
      "旧添加接口已停用，请使用 /api/accounts/add 并明确选择 Microsoft。",
  }),
);

const imap = require("./imap");
const imapRules = () => imap.parseRules(authService.setting("imap_servers",""));
function checkedImap(account) {
  const cfg = imap.validate(account,imapRules());
  // Fill port/security/family from the preset or owner rule so connections
  // (and IDLE) always use the approved endpoint, including accounts saved
  // before these fields existed.
  account.imapPort = cfg.imap.port; account.imapSecurity = cfg.imap.security; account.imapFamily = cfg.imap.family;
  if (cfg.smtp) { account.smtpPort = cfg.smtp.port; account.smtpSecurity = cfg.smtp.security; account.smtpFamily = cfg.smtp.family; }
  return account;
}
app.get("/api/v1/imap-servers",(req,res)=>{
  const raw=authService.setting("imap_servers");
  const ownerView=req.user.role==="owner";
  res.json({success:true,servers:{...imap.presets,...Object.fromEntries(imapRules())},
    rules:ownerView?raw||"":undefined,
    ...(ownerView?{defaults:{rules:""},source:raw?"site":"default",
      meta:require('./settings-meta').meta({source:raw?"site":"default",defaults:{rules:""},
        updatedAt:authService.setting("imap_servers_updated_at")||null})}:{})});
});
app.put("/api/v1/imap-servers",(req,res)=>{
  if(req.user.role!=="owner") return res.status(403).json({success:false,message:"仅 Owner 可以管理服务器"});
  try { imap.parseRules(req.body.rules); }
  catch { return res.status(400).json({success:false,message:"请按每行一个邮箱域名、IMAP 主机、可选 SMTP 主机填写，主机可带 :端口 与 /tls、/starttls（可加 6 表示优先 IPv6），如 imap.example.org:143/starttls。不可覆盖预设或重复域名。"}); }
  authService.setSetting("imap_servers",req.body.rules.trim().toLowerCase());
  authService.setSetting("imap_servers_updated_at",new Date().toISOString());
  authService.audit(req.user,"imap.servers.updated","instance",null,{});
  res.json({success:true,defaults:{rules:""},source:"site",
    meta:require('./settings-meta').meta({source:"site",defaults:{rules:""},
      updatedAt:authService.setting("imap_servers_updated_at")})});
});
require("./account-csv").registerCsv(app,storage,authService,()=>({...imap.presets,...Object.fromEntries(imapRules())}),features.enabled);
const imapProbes=new Map();
app.post("/api/accounts/imap",async(req,res)=>{
  const userId=req.user.id, input=req.body||{};
  const now=Date.now();
  for(const [id,state] of imapProbes) if(state.until<=now&&!state.busy) imapProbes.delete(id);
  const state=imapProbes.get(userId)||{until:now+60000,count:0};
  if(state.busy||state.count>=6) return res.status(429).json({success:false,message:"连接测试过于频繁，请稍后重试"});
  const username=String(input.username||"").trim().toLowerCase();
  const sendEnabled=input.sendEnabled===true;
  if(sendEnabled&&!features.enabled("sending"))return res.status(403).json({success:false,message:"全站发信已暂停"});
  const account={username,provider:"imap",password:input.password,imapHost:input.imapHost,
    imapPort:input.imapPort,imapSecurity:input.imapSecurity,imapFamily:input.imapFamily,
    smtpHost:sendEnabled?input.smtpHost:"",smtpPort:sendEnabled?input.smtpPort:undefined,
    smtpSecurity:sendEnabled?input.smtpSecurity:undefined,smtpFamily:sendEnabled?input.smtpFamily:undefined,
    sendEnabled,readEnabled:true,syncEnabled:true,
    status:"active",syncStatus:"pending",syncFailures:0,pollIntervalSeconds:120,mailCount:0,
    createdAt:new Date().toISOString(),lastChecked:new Date().toISOString()};
  if(username.endsWith("@gmail.com")&&typeof account.password==="string") account.password=account.password.replace(/ /g,"");
  const repo=new UserRepository(storage,userId);
  const pending=input.pendingId && typeof input.pendingId==="string" ? repo.get("accounts",input.pendingId) : null;
  if(input.pendingId && (!pending || pending.payload.needsSetup!==true || pending.provider!=="imap" ||
    pending.address!==username || pending.payload.imapHost!==input.imapHost))
    return res.status(409).json({success:false,message:"待连接邮箱已变化，请刷新后重试。"});
  try {checkedImap(account);if(!pending)enforceQuota(storage,userId,"accounts");}
  catch {return res.status(400).json({success:false,message:"请检查账户配额、邮箱地址、专用密码及后台允许的服务器。"});}
  if(!pending && loadTenantState(storage,userId).accounts.some(a=>a.username.toLowerCase()===username))
    return res.status(409).json({success:false,message:"此邮箱已添加，请勿重复绑定。"});
  state.busy=true;state.count++;imapProbes.set(userId,state);
  try {
    await imap.verify(account);
    if(!features.enabled("imap")||(sendEnabled&&!features.enabled("sending")))return res.status(403).json({success:false,message:"站点功能设置已变更"});
    checkedImap(account);
    if(input.verifyOnly!==false) return res.json({success:true});
    let accountId;
    if(pending){
      accountId=pending.id;
      account.createdAt=pending.payload.createdAt;
      if(!repo.updateIfUnchanged("accounts",accountId,account,{},pending.updated_at))
        return res.status(409).json({success:false,message:"邮箱已发生变动，请刷新后重试。"});
    }else{
      enforceQuota(storage,userId,"accounts");
      accountId=repo.insert("accounts",account,{provider:"imap",address:username});
    }
    authService.audit(req.user,"imap.connected","mail_account",accountId,{sendEnabled});
    res.json({success:true,accountId});
  } catch {
    res.status(422).json({success:false,message:"未能连接或保存，请核对专用密码、IMAP 服务及 SMTP 发信设置。"});
  } finally {state.busy=false;}
});

app.post("/api/accounts/add", (req, res) => {
  const tenant = loadTenantState(storage, req.user.id);
  const username = String(req.body.username || "")
    .trim()
    .toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(username))
    return res
      .status(400)
      .json({ success: false, message: "请输入有效邮箱地址" });
  const existing = tenant.accounts.find(
    (item) => item.username.toLowerCase() === username,
  );
  if (existing)
    return res.json({
      success: true,
      account: publicAccount(existing),
      existing: true,
    });
  const requestedProvider = String(req.body.provider || "");
  const provider = requestedProvider
    ? normalizeProvider(requestedProvider, username)
    : detectProvider(username);
  if (!supportsOAuth(provider))
    return res.status(400).json({
      success: false,
      message: "当前版本仅支持 Google 与 Microsoft 邮箱。",
    });
  if(!features.enabled(provider))return res.status(403).json({success:false,message:"已暂停新增此类邮箱"});
  const account = {
    username,
    provider,
    oauthGeneration: 0,
    status: "pending",
    readEnabled: true,
    sendEnabled: false,
    syncEnabled: true,
    syncStatus: "pending",
    syncFailures: 0,
    pollIntervalSeconds: 60,
    nextSyncAt: null,
    lastSyncAt: null,
    lastSyncError: null,
    mailCount: 0,
    lastChecked: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    password: "",
    note: "",
  };
  try { enforceQuota(storage, req.user.id, 'accounts'); account.id = tenant.repo.insert('accounts', account, { provider, address: username }); } catch (error) { return res.status(400).json({ success: false, message: error.message }); }
  res.json({ success: true, account: publicAccount(account) });
});

app.post("/api/accounts/add-gmail-tool", (req, res) =>
  res.status(410).json({
    success: false,
    message: "旧添加接口已停用，请使用 /api/accounts/add 并明确选择 Google。",
  }),
);

app.post("/api/accounts/update-password", (req, res) => {
  res.status(410).json({
    success: false,
    message: "InboxHarbor 不保存邮箱密码，请使用 OAuth 授权。",
  });
});

app.delete("/api/accounts/:id", (req, res) => {
  const tenant = loadTenantState(storage, req.user.id); const account = tenant.accounts.find((item) => item.id === req.params.id);
  if (!account) return res.status(404).json({ success: false, message: '账号不存在' }); clearOAuthSecrets(account); tenant.repo.update('accounts', account.id, account, { provider: account.provider, address: account.username }); tenant.repo.delete('accounts', account.id); res.json({ success: true });
});

app.post("/api/accounts/batch-delete", (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids)) return res.status(400).json({ success: false });

  const tenant = loadTenantState(storage, req.user.id); tenant.accounts.filter((account) => ids.includes(account.id)).forEach((account) => { clearOAuthSecrets(account); tenant.repo.update('accounts', account.id, account, { provider: account.provider, address: account.username }); tenant.repo.delete('accounts', account.id); });
  res.json({ success: true });
});

app.post("/api/accounts/check-status", async (req, res) => {
  const tenant = loadTenantState(storage, req.user.id);
  const { ids } = req.body;
  const now = new Date().toISOString();

  const targetAccounts = tenant.accounts.filter(
    (acc) =>
      !acc.needsSetup && acc.readEnabled !== false &&
      (!ids || ids.length === 0 || ids.includes(acc.id)),
  );
  let checkedCount = 0;

  for (let acc of targetAccounts) {
    if (acc.provider !== "imap" && !supportsOAuth(acc.provider)) {
      acc.status = "unsupported";
      acc.errorDetail = "该服务商连接器暂未接入";
      acc.lastChecked = now;
      checkedCount++;
      continue;
    }
    let result;
    if (acc.provider === "imap") {
      try { await imap.verify(checkedImap(acc)); result={status:"active"}; } catch {result={status:"error",error:"邮箱连接失败"};}
    } else if (acc.provider === "google") {
      result = await verifyGoogleAccount(acc);
    } else {
      result = await verifyMicrosoftAccount(acc);
    }

    acc.status = result.status;
    acc.errorDetail = result.error;
    acc.lastChecked = now;
    checkedCount++;
  }

  for (const account of targetAccounts) {
    const expectedUpdatedAt = account.storageUpdatedAt; delete account.storageUpdatedAt; delete account.storageCreatedAt;
    tenant.repo.updateIfUnchanged('accounts', account.id, account, { provider: account.provider, address: account.username }, expectedUpdatedAt);
  }
  res.json({
    success: true,
    checkedCount,
    accounts: tenant.accounts.map(publicAccount),
  });
});

function mergeFetchedMails(acc, dataStore, fetched, bootstrap) {
  const newMails = [];
  const existingSourceKeys = new Set(dataStore.mails.map((mail) => mail.sourceKey || mailSourceIdentity(mail, mail.accountId).sourceKey));
  const existingFps = new Set(dataStore.mails.map((mail) => getMailFingerprint(mail)));
  const clearedSet = new Set(dataStore.clearedMailIds || []);
  // RFC Message-ID identity, scoped to this account: catches the same mail
  // reappearing under a new provider id (IMAP uidValidity change, Gmail
  // history reset, Graph delta replay) without suppressing another
  // account's copy of the same message.
  const { messageIdKey } = require('./mail-threads');
  const existingMessageIds = new Set(dataStore.mails
    .filter((mail) => !mail.accountId || mail.accountId === acc.id)
    .map((mail) => messageIdKey(mail, acc.id)).filter(Boolean));
  for (const mail of [...fetched].sort((a, b) => new Date(b.receivedAt) - new Date(a.receivedAt))) {
    const identity = mailSourceIdentity(mail, acc.id);
    mail.sourceId = identity.sourceId; mail.providerMessageId = identity.sourceId; mail.sourceKey = identity.sourceKey;
    const fingerprint = getMailFingerprint(mail);
    // Raw source ids remain read-only compatibility for old tombstones. New writes
    // use sourceKey, which includes the local account id and cannot cross-suppress.
    const msgidKey = messageIdKey(mail, acc.id);
    if (existingSourceKeys.has(identity.sourceKey) || existingFps.has(fingerprint) ||
        (msgidKey && (existingMessageIds.has(msgidKey) || clearedSet.has(require('./mail-trash').digest(msgidKey)))) ||
        clearedSet.has(identity.sourceId) || clearedSet.has(identity.sourceKey) || clearedSet.has(fingerprint) || clearedSet.has(require('./mail-trash').digest(fingerprint))) continue;
    dataStore.mails.unshift(mail);
    if (!bootstrap && mail.folder!=="junk") newMails.push(mail); // junk-folder mail never notifies
    existingSourceKeys.add(identity.sourceKey);
    existingFps.add(fingerprint);
    if (msgidKey) existingMessageIds.add(msgidKey);
  }
  dataStore.mails = sortMailsNewestFirst(dataStore.mails).slice(0, 200);
  return newMails;
}

// Single-account incremental fetcher core; accountSyncFlights supplies the single-flight lock.
async function processSingleAccountFetchCore(acc, dataStore) {
  if (acc.readEnabled === false || acc.syncEnabled === false) return [];
  let completedFetch;
  acc.syncStatus = "syncing";
  acc.lastSyncError = null;
  if (acc.provider !== "imap" && !supportsOAuth(acc.provider)) {
    acc.status = "unsupported";
    acc.errorDetail = "该服务商连接器暂未接入";
    acc.lastChecked = new Date().toISOString();
    acc.syncStatus = "failed";
    acc.lastSyncError = acc.errorDetail;
    acc.syncFailures=(acc.syncFailures||0)+1;
    syncPolicy.schedule(acc,syncControl.settings(),syncControl.idleLimit());
    return [];
  }
  let verify = acc.provider === "imap" ? {status:"active"} :
    acc.provider === "google"
      ? await verifyGoogleAccount(acc)
      : await verifyMicrosoftAccount(acc);
  acc.status = verify.status;
  acc.errorDetail = verify.error;
  acc.lastChecked = new Date().toISOString();

  const newMails = [];
  if (verify.status === "active") {
    try {
    const fetchResult = acc.provider === "imap" ? await imap.fetchMail(checkedImap(acc),extractCodeAndLinks) :
      acc.provider === "google"
        ? await fetchGoogleMails(acc, verify.accessToken, dataStore.persistAccount)
        : await fetchMicrosoftMails(acc, verify.accessToken);
    const fetched = fetchResult.mails;

    newMails.push(...mergeFetchedMails(acc, dataStore, fetched, fetchResult.bootstrap));
      completedFetch=fetchResult;
      acc.mailCount = (acc.mailCount || 0) + newMails.length;
      acc.syncStatus = "idle";
      acc.syncFailures = 0;
      acc.rateLimitedUntil = null;
      acc.lastSyncAt = new Date().toISOString();
      acc.syncCursor = fetchResult.cursor || acc.syncCursor || null;
      acc.syncBootstrap = fetchResult.bootstrap === true && fetchResult.complete !== true;
      if (fetchResult.clearBootstrapPending === true) {
        clearGmailBootstrap(acc);
      }
    } catch (error) {
      acc.syncStatus = "failed";
      acc.syncFailures = (acc.syncFailures || 0) + 1;
      acc.retryAfterSeconds = require("./rate-limit").retryAfterFromError(error) ?? undefined;
      acc.lastSyncError = acc.provider === "imap" ? "IMAP 同步失败，请检查专用密码和服务器设置" : error.message || "同步失败";
    }
  } else {
    acc.syncStatus = "failed";
    acc.syncFailures = (acc.syncFailures || 0) + 1;
    acc.retryAfterSeconds = verify.retryAfterSeconds ?? undefined;
    acc.lastSyncError = verify.error || "授权无效";
  }
  syncPolicy.schedule(acc,syncControl.settings(),syncControl.idleLimit(),completedFetch);
  return newMails;
}

function processSingleAccountFetch(acc, dataStore) {
  const flightKey = `${dataStore.userId || 'legacy'}:${acc.id}`;
  if (accountSyncFlights.has(flightKey)) return accountSyncFlights.get(flightKey);
  const flight = processSingleAccountFetchCore(acc, dataStore).finally(() => {
    if (accountSyncFlights.get(flightKey) === flight) accountSyncFlights.delete(flightKey);
  });
  accountSyncFlights.set(flightKey, flight);
  return flight;
}
let syncCoreForTest = processSingleAccountFetchCore;

// The only tenant sync write path. Followers share this promise and never apply a
// second write, which prevents cursor rollback and duplicate bootstrap records.
function syncAndPersistAccount(userId, accountId) {
  const flightKey = `${userId}:${accountId}`;
  // Followers reuse the persistence result but never publish its event list.
  // Manual and background callers therefore cannot both schedule delivery.
  if (accountSyncFlights.has(flightKey)) return accountSyncFlights.get(flightKey).then((result) => ({ ...result, persistedNewMails: [], notifiableMails: [], follower: true }));
  const flight = (async () => {
    const tenant = loadTenantState(storage, userId);
    const account = tenant.accounts.find((item) => item.id === accountId);
    if (!account) throw new Error('账号不存在或不属于当前用户');
    const before = new Set(tenant.mails.map((mail) => mail.sourceKey || mailSourceIdentity(mail, mail.accountId).sourceKey));
    const persistAccount = (checkpoint) => {
      const expected = checkpoint.storageUpdatedAt;
      if (!tenant.repo.updateIfUnchanged('accounts', checkpoint.id, checkpoint, { provider: checkpoint.provider, address: checkpoint.username }, expected)) throw new Error('账户在同步期间已变更');
      const committed = tenant.repo.get('accounts', checkpoint.id);
      checkpoint.storageUpdatedAt = committed.updated_at;
      checkpoint.storageCreatedAt = committed.created_at;
    };
    const notifiableMails = await syncCoreForTest(account, { userId, mails: tenant.mails, clearedMailIds: tenant.tombstones, persistAccount });
    const current = tenant.repo.get('accounts', accountId);
    if (!current || current.updated_at !== account.storageUpdatedAt) return { persistedNewMails: [], notifiableMails: [], account: current ? { ...current.payload, id: current.id } : null, stale: true };
    const persistedNewMails = tenant.mails.filter((mail) => !before.has(mail.sourceKey || mailSourceIdentity(mail, account.id).sourceKey));
    const storedBySourceId = new Map(), expectedUpdatedAt = account.storageUpdatedAt;
    delete account.storageUpdatedAt; delete account.storageCreatedAt;
    storage.db.exec('BEGIN IMMEDIATE');
    try {
      for (const mail of persistedNewMails) {
        const identity = mailSourceIdentity(mail, account.id);
        mail.sourceId = identity.sourceId; mail.providerMessageId = identity.sourceId; mail.sourceKey = identity.sourceKey; mail.accountId = account.id;
        const storedId = tenant.repo.insert('messages', mail, { account_id: account.id });
        mail.id = storedId; storedBySourceId.set(identity.sourceId, mail);
      }
      if (!tenant.repo.updateIfUnchanged('accounts', account.id, account, { provider: account.provider, address: account.username }, expectedUpdatedAt)) throw new Error('账户在同步期间已变更');
      storage.db.exec('COMMIT');
    } catch (error) { storage.db.exec('ROLLBACK'); throw error; }
    try{
      const fresh=new Set(notifiableMails.map(mail=>mailSourceIdentity(mail,account.id).sourceId));
      const junk=junkRules.matcher(storage,userId);
      if(!accountMuted(userId,account.id))browserAlerts.publish(userId,persistedNewMails.filter(mail=>fresh.has(mail.sourceId)&&!junk(mail)));
    }catch{console.warn('Browser alert unavailable');}
    return { persistedNewMails, notifiableMails: notifiableMails.map((mail) => storedBySourceId.get(mailSourceIdentity(mail, account.id).sourceId) || mail), account };
  })().finally(() => { if (accountSyncFlights.get(flightKey) === flight) accountSyncFlights.delete(flightKey); });
  accountSyncFlights.set(flightKey, flight); return flight;
}

async function summarizeManualSync(userId, account) {
  try {
    const result = await syncAndPersistAccount(userId, account.id);
    const refreshed = loadTenantState(storage, userId).accounts.find((item) => item.id === account.id) || result.account || account;
    const health = accountHealth(refreshed);
    return {
      accountId: account.id,
      ok: result.stale !== true && health.state === "normal",
      stale: result.stale === true,
      newMailCount: result.notifiableMails?.length || 0,
      archivedCount: result.persistedNewMails?.length || 0,
      joinedSync: result.follower === true,
      health,
      mails: result.notifiableMails || [],
    };
  } catch (error) {
    // Persist a generic marker only. The original provider response may contain
    // credentials, host names, or account-specific data and is never returned.
    try {
      const tenant = loadTenantState(storage, userId);
      const current = tenant.accounts.find((item) => item.id === account.id);
      if (current) {
        const expected = current.storageUpdatedAt;
        const failure = safeFailure(error, "sync_failed");
        const toStore = { ...current, syncStatus: "failed", syncFailures: Number(current.syncFailures || 0) + 1, lastSyncError: failure.code, lastChecked: new Date().toISOString() };
        syncPolicy.schedule(toStore,syncControl.settings(),syncControl.idleLimit());
        delete toStore.storageUpdatedAt;
        delete toStore.storageCreatedAt;
        tenant.repo.updateIfUnchanged("accounts", current.id, toStore, { provider: toStore.provider, address: toStore.username }, expected);
      }
    } catch {}
    const refreshed = loadTenantState(storage, userId).accounts.find((item) => item.id === account.id) || account;
    return { accountId: account.id, ok: false, stale: false, newMailCount: 0, health: accountHealth(refreshed), mails: [] };
  }
}

app.post("/api/accounts/fetch-mail", async (req, res) => {
  const tenant = loadTenantState(storage, req.user.id);
  const { ids } = req.body || {};
  if (ids !== undefined && (!Array.isArray(ids) || ids.some(id => typeof id !== "string"))) return res.status(400).json({ success: false, message: "请选择有效的邮箱账户" });
  const selectedAccounts = tenant.accounts.filter(
    (acc) => !ids || ids.length === 0 || ids.includes(acc.id),
  );
  const summaries = selectedAccounts
    .filter((account) => account.needsSetup || account.readEnabled === false || account.syncEnabled === false)
    .map((account) => ({ accountId: account.id, ok: false, skipped: true, stale: false, newMailCount: 0, health: accountHealth(account) }));
  const targetAccounts = selectedAccounts.filter(
    (account) => !account.needsSetup && account.readEnabled !== false && account.syncEnabled !== false,
  );
  const newMailsAll = [];

  // A single bad provider response must not hide completed work from other
  // accounts. Batches keep the existing concurrency ceiling.
  const batchSize = 15;
  for (let i = 0; i < targetAccounts.length; i += batchSize) {
    const batchResults = await Promise.all(
      targetAccounts.slice(i, i + batchSize).map((acc) => summarizeManualSync(req.user.id, acc)),
    );
    for (const summary of batchResults) {
      const { mails, ...publicSummary } = summary;
      summaries.push(publicSummary);
      newMailsAll.push(...mails);
    }
  }

  if (newMailsAll.length > 0) {
    await pushTenantNotifications(newMailsAll.map((mail) => ({ userId: req.user.id, mail })));
  }

  const attemptedCount = summaries.filter((item) => !item.skipped).length;
  const succeededCount = summaries.filter((item) => !item.skipped && item.ok).length;
  res.json({
    success: true,
    fetchedCount: newMailsAll.length,
    mails: newMailsAll,
    attemptedCount,
    succeededCount,
    failedCount: attemptedCount - succeededCount,
    skippedCount: summaries.length - attemptedCount,
    results: summaries,
  });
});

app.post("/api/accounts/send-test-mail", async (req, res) => {
  const tenant = loadTenantState(storage, req.user.id);
  const { fromId, targetEmail } = req.body;

  let senderAcc = tenant.accounts.find(
    (a) => a.id === fromId || a.username === fromId,
  );
  if (!senderAcc) {
    senderAcc =
      tenant.accounts.find((a) => a.status === "active") || tenant.accounts[0];
  }

  if (!senderAcc) {
    return res
      .status(400)
      .json({ success: false, message: "未找到可用的账号" });
  }

  if (!supportsOAuth(senderAcc.provider))
    return res.status(400).json({
      success: false,
      message: "该服务商连接器暂未接入，当前不能发信。",
    });

  if (senderAcc.sendEnabled !== true) {
    return res.status(403).json({
      success: false,
      message: "该账户未开启发信权限，请先开启并重新完成 OAuth 授权。",
    });
  }

  const recipient = targetEmail || senderAcc.username;
  const testCode = Math.floor(100000 + Math.random() * 900000).toString();
  const testLink = `https://example.invalid/inboxharbor-test?code=${testCode}`;

  const sendAuthorization = { ...senderAcc };
  const verify =
    senderAcc.provider === "google"
      ? await verifyGoogleAccount(senderAcc)
      : await verifyMicrosoftAccount(senderAcc);
  if (verify.status !== "active" || !verify.accessToken)
    return res.status(400).json({
      success: false,
      message: verify.error || "账户授权无效，请重新授权。",
    });
  const scopes = String(senderAcc.providerScopes || "").split(/\s+/);
  const requiredScope =
    senderAcc.provider === "google"
      ? "https://www.googleapis.com/auth/gmail.send"
      : "Mail.Send";
  if (!scopes.includes(requiredScope))
    return res.status(403).json({
      success: false,
      message: "当前 OAuth 授权未包含发信权限，请重新授权。",
    });
  if (!hasCurrentSendAuthorization(req.user.id, sendAuthorization))
    return res.status(403).json({ success: false, message: "账户已移除或发信授权已变更，请检查账户权限后重试。" });
  const sendResult =
    senderAcc.provider === "google"
      ? await sendGoogleMail(verify.accessToken, recipient, testCode, testLink)
      : await sendMicrosoftMail(
          verify.accessToken,
          recipient,
          testCode,
          testLink,
        );
  if (!sendResult.ok)
    return res
      .status(502)
      .json({ success: false, message: sendResult.error || "邮件发送失败", reason: sendResult.reason, providerStatus: sendResult.providerStatus });

  res.json({
    success: true,
    message: `测试邮件已真实发送至 ${recipient}`,
    testCode,
    testLink,
  });
});

require('./attachments').registerAttachments(app,storage,features,authService,{readSessionToken,imap,checkedImap,verifyGoogleAccount,verifyMicrosoftAccount});
require('./mail-threads').registerThreads(app,storage,loadTenantState,publicMail);
const mailPager=require('./mail-pager').createPager(storage);
const reminderSummary=require('./mail-reminders').register(app,storage);
app.get("/api/mails", (req, res) => {
  const query = { ...req.query };
  if (query.sender && !query.from) query.from = query.sender;
  if (query.start && !query.dateFrom) query.dateFrom = query.start;
  if (query.end && !query.dateTo) query.dateTo = query.end;
  for (const field of ["dateFrom", "dateTo"]) if (query[field] && Number.isNaN(new Date(query[field]).valueOf())) return res.status(400).json({ success: false, message: "时间范围格式无效" });
  const bool = (value) => value === undefined || value === "" ? null : ["true","1"].includes(String(value).toLowerCase()) ? true : ["false","0"].includes(String(value).toLowerCase()) ? false : undefined;
  const unread = bool(query.unread), starred = bool(query.starred);
  if (unread === undefined || starred === undefined) return res.status(400).json({ success: false, message: "未读和收藏筛选必须为 true 或 false" });
  const tenant = loadTenantState(storage, req.user.id);
  const result = mailPager.read(req.user.id,tenant,query,unread,starred);
  res.json({ success: true, ...result, reminders:reminderSummary(req.user.id) });
});

app.patch("/api/mails/:id/category", (req, res) => {
  const tenant = loadTenantState(storage, req.user.id); const mail = tenant.mails.find((item) => item.id === req.params.id);
  if (!mail)
    return res.status(404).json({ success: false, message: "邮件不存在" });
  const category = String(req.body?.category || "").trim();
  if (category && !MAIL_CATEGORIES.includes(category))
    return res.status(400).json({ success: false, message: "无效的邮件分类" });
  if (category) mail.categoryOverride = category;
  else delete mail.categoryOverride;
  tenant.repo.update('messages', mail.id, mail, { account_id: mail.accountId || null });
  authService.audit(req.user, 'mail.category.updated', 'mail', mail.id, { category: category || null });
  res.json({
    success: true,
    mail: publicMail(mail, tenant.rules),
  });
});

app.patch("/api/mails/:id/state", (req, res) => {
  const tenant = loadTenantState(storage, req.user.id); const mail = tenant.mails.find((item) => item.id === req.params.id);
  if (!mail)
    return res.status(404).json({ success: false, message: "邮件不存在" });
  for (const field of ["isRead", "isStarred", "isPinned"]) {
    if (typeof req.body?.[field] === "boolean") mail[field] = req.body[field];
  }
  tenant.repo.update('messages', mail.id, mail, { account_id: mail.accountId || null });
  authService.audit(req.user, 'mail.state.updated', 'mail', mail.id, {});
  res.json({ success: true, mail: publicMail(mail, tenant.rules) });
});

// Keep only changed flags and ciphertext fingerprints, never message bodies.
// A later edit or deletion invalidates the entire undo operation.
const stateUndo=new Map();
const stateDigest=payload=>crypto.createHash("sha256").update(payload).digest("hex");
function rememberState(user,changes){
  if(!changes.length)return null;
  const token=crypto.randomUUID(),expires=Date.now()+60000;
  for(const [key,entry] of stateUndo)if(entry.expires<=Date.now())stateUndo.delete(key);
  while(stateUndo.size>=256)stateUndo.delete(stateUndo.keys().next().value);
  stateUndo.set(token,{user,changes,expires});
  return token;
}
app.post("/api/mails/undo-state",(req,res)=>{
  res.set("Cache-Control","private, no-store");
  const token=req.body?.token,entry=stateUndo.get(token);
  if(!entry||entry.user!==req.user.id||entry.expires<=Date.now())
    return res.status(409).json({message:"撤销已失效，请刷新邮件列表。"});
  const repo=new UserRepository(storage,req.user.id);
  const read=storage.db.prepare("SELECT payload FROM mail_messages WHERE user_id=? AND id=?");
  storage.db.exec("BEGIN IMMEDIATE");
  try{
    for(const {id,hash,prior} of entry.changes){
      const row=read.get(req.user.id,id);
      if(!row||stateDigest(row.payload)!==hash)throw Error();
      const mail=storage.decrypt(row.payload);
      for(const [key,value] of Object.entries(prior)){
        if(value===undefined)delete mail[key];else mail[key]=value;
      }
      if(!repo.update("messages",id,mail))throw Error();
    }
    authService.audit(req.user,"mail.state.undo","mail",null,{count:entry.changes.length});
    storage.db.exec("COMMIT");
  }catch{
    storage.db.exec("ROLLBACK");
    return res.status(409).json({message:"邮件已变化或无法保存，未撤销任何邮件。请刷新列表。"});
  }
  stateUndo.delete(token);
  res.json({success:true,restored:entry.changes.length});
});
app.post("/api/mails/batch-state", (req, res) => {
  const ids = req.body?.ids, state = req.body?.state;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 200 || new Set(ids).size !== ids.length || ids.some(id=>typeof id!=="string"||!id.length||id.length>256)) return res.status(400).json({success:false,message:"请选择 1–200 封不同的邮件"});
  if(!state||typeof state!=="object"||!Object.keys(state).length||Object.entries(state).some(([k,v])=>!["isRead","isStarred","isPinned"].includes(k)||typeof v!=="boolean"))
    return res.status(400).json({success:false,message:"请提供有效的已读、收藏或置顶状态"});
  const tenant=loadTenantState(storage,req.user.id),mails=[],changes=[];
  const read=storage.db.prepare("SELECT payload FROM mail_messages WHERE user_id=? AND id=?");
  storage.db.exec("BEGIN IMMEDIATE");
  try{
    for(const id of ids){
      const row=tenant.repo.get("messages",id);
      if(!row)continue;
      const prior={};
      for(const [key,value] of Object.entries(state)){
        if(row.payload[key]===value)continue;
        prior[key]=row.payload[key];
        row.payload[key]=value;
      }
      if(Object.keys(prior).length){
        if(!tenant.repo.update("messages",id,row.payload))throw Error();
        changes.push({id,prior,hash:stateDigest(read.get(req.user.id,id).payload)});
      }
      mails.push(require("./tenant-state").projectMail(row));
    }
    authService.audit(req.user,"mail.state.batch_updated","mail",null,{count:mails.length});
    storage.db.exec("COMMIT");
  }catch{
    storage.db.exec("ROLLBACK");return res.status(409).json({success:false,message:"邮件状态未能保存，请刷新后重试"});
  }
  res.set("Cache-Control","private, no-store").json({success:true,updatedCount:mails.length,changedCount:changes.length,
    undoToken:rememberState(req.user.id,changes),localOnly:true,message:"仅更新本地状态，不会同步到邮箱提供商。",mails:mails.map(mail=>publicMail(mail,tenant.rules))});
});

app.get("/api/classification-rules", (req, res) => {
  res.json({ success: true, rules: loadTenantState(storage, req.user.id).rules });
});

app.post("/api/classification-rules", (req, res) => {
  const tenant = loadTenantState(storage, req.user.id);
  const type = String(req.body?.type || "").trim().toLowerCase();
  const value = String(req.body?.value || "").trim().toLowerCase().replace(/^@/, "");
  const category = String(req.body?.category || "").trim();
  if (!["sender", "domain"].includes(type) || !value || !MAIL_CATEGORIES.includes(category))
    return res.status(400).json({ success: false, message: "请提供有效的规则类型、匹配值和分类" });
  if (type === "sender" && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value))
    return res.status(400).json({ success: false, message: "发件人地址格式无效" });
  if (type === "domain" && !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i.test(value))
    return res.status(400).json({ success: false, message: "发件人域名格式无效" });
  const existing = tenant.rules.find(
    (rule) => rule.type === type && String(rule.value).toLowerCase() === value,
  );
  if (existing) {
    existing.category = category;
    existing.createdAt = new Date().toISOString();
    tenant.repo.update('rules', existing.id, existing);
    authService.audit(req.user, 'rule.updated', 'classification_rule', existing.id, { type, category });
    return res.json({ success: true, rule: existing });
  }
  const rule = {
    id: crypto.randomUUID(),
    type,
    value,
    category,
    createdAt: new Date().toISOString(),
  };
  rule.id = tenant.repo.insert('rules', rule);
  authService.audit(req.user, 'rule.created', 'classification_rule', rule.id, { type, category });
  res.status(201).json({ success: true, rule });
});

app.delete("/api/classification-rules/:id", (req, res) => {
  const tenant = loadTenantState(storage, req.user.id);
  if (!tenant.repo.delete('rules', req.params.id))
    return res.status(404).json({ success: false, message: "分类规则不存在" });
  authService.audit(req.user, 'rule.deleted', 'classification_rule', req.params.id, {});
  res.json({ success: true });
});

require("./compose-templates").registerTemplates(app,storage,authService);
const withDraft=require("./drafts").registerDrafts(app,storage);
const searchIndex=require('./global-search').register(app,storage);
function validMail(recipient,mailSubject,mailBody){
  try{
    const {parseRecipients}=require("./outgoing-mail");
    return parseRecipients(recipient).length===1&&!!mailSubject&&mailSubject.length<=200&&
      !/[\r\n]/.test(mailSubject)&&!!mailBody&&mailBody.length<=100000;
  }catch{return false;}
}
async function sendOnce(url,options){
  return fetch(url,{...options,redirect:'error',signal:AbortSignal.timeout(30000)});
}
function addressFromHeader(value){
  const text=String(value||"").trim();
  const angled=/<([^<>\s]+@[^<>\s]+)>/.exec(text);
  const candidate=angled?angled[1]:text;
  try{return require("./outgoing-mail").parseRecipients(candidate)[0]||"";}catch{return "";}
}
async function deliverMail(req,res,clearDraft){
  const allowed=()=>!req.stillScheduled||req.stillScheduled();
  const tenant = loadTenantState(storage, req.user.id);
  const input = req.body || {};
  const account = tenant.accounts.find((item) => item.id === input.accountId);
  if (!account || (account.provider !== "imap" && !supportsOAuth(account.provider)))
    return res.status(400).json({ success: false, message: "请选择已接入的邮箱账户" });
  if (account.sendEnabled !== true)
    return res.status(403).json({ success: false, message: "请先开启发信权限并重新授权该账户" });
  const outgoing = require("./outgoing-mail");
  const mode = input.mode==="reply"||input.mode==="forward" ? input.mode
    : input.forwardOfMailId ? "forward" : input.parentMailId ? "reply" : "new";
  const originalId = mode==="forward" ? (input.forwardOfMailId||input.parentMailId) : input.parentMailId;
  const original = originalId ? tenant.mails.find(m=>(m.threadLocalId||m.id)===originalId&&m.accountId===account.id&&m.provider===account.provider) : null;
  const effective = {...input,mode};
  // Backend reply/forward defaults: callers may omit recipient (reply),
  // subject and quoted body; the original message supplies them. The web
  // composer sends its own quote, which is left untouched.
  if (original && mode==="reply") {
    if (!String(effective.to||"").trim())
      effective.to = addressFromHeader(original.replyTo) || addressFromHeader(original.sender);
    if (!String(effective.subject||"").trim())
      effective.subject = (/^(re|回复)\s*[:：]/i.test(original.subject||"")?"":"Re: ")+(original.subject||"无主题");
    if (!String(effective.body||"").trim() && !String(effective.htmlBody||effective.html||"").trim())
      effective.body = `\n\n${original.sender||""} 于 ${original.receivedAt||""} 写道：\n> ${String(original.content||"").replace(/\r?\n/g,"\n> ")}`;
  }
  if (original && mode==="forward") {
    if (!String(effective.subject||"").trim())
      effective.subject = (/^(fw|fwd|转发)\s*[:：]/i.test(original.subject||"")?"":"Fwd: ")+(original.subject||"无主题");
    if (!String(effective.body||"").trim() && !String(effective.htmlBody||effective.html||"").trim())
      effective.body = `\n\n---------- 转发邮件 ----------\n发件人：${original.sender||""}\n时间：${original.receivedAt||""}\n主题：${original.subject||""}\n\n${original.content||""}`;
  }
  let message;
  try { message = outgoing.normalizeOutgoing(effective); }
  catch (error) { return res.status(400).json({ success: false, message: error.message }); }
  const thread = mode==="reply" && original ? outgoing.threadHeaders(original) : {};
  const messageId = outgoing.newMessageId(account.username);
  const sendAuthorization = { ...account };
  if(account.provider==="imap") {
    try {
      await imap.smtp(checkedImap(account),
        {to:message.to,cc:message.cc,bcc:message.bcc,subject:message.subject,
         text:message.text,html:message.html,attachments:message.attachments,
         inReplyTo:thread.inReplyTo,references:thread.references,messageId},
        ()=>allowed()&&hasCurrentSendAuthorization(req.user.id,sendAuthorization));
    } catch (error) {
      const retryAfterSeconds = require("./rate-limit").retryAfterFromError(error);
      if (retryAfterSeconds !== null) res.set("Retry-After",String(retryAfterSeconds));
      return res.status(502).json({success:false,
        ...(retryAfterSeconds !== null ? {retryAfterSeconds} : {}),
        message:"SMTP 发信未确认，请先检查已发送邮件和账户权限。"});
    }
  } else {
  const verified =
    account.provider === "google"
      ? await verifyGoogleAccount(account)
      : await verifyMicrosoftAccount(account);
  const scope =
    account.provider === "google"
      ? "https://www.googleapis.com/auth/gmail.send"
      : "Mail.Send";
  if (
    verified.status !== "active" ||
    !verified.accessToken ||
    !String(account.providerScopes || "").split(/\s+/).includes(scope)
  )
    return res.status(403).json({
      success: false,
      message: "发信授权无效，请在账户页重新授权并允许发信",
    });
  if (!allowed()||!hasCurrentSendAuthorization(req.user.id, sendAuthorization))
    return res.status(403).json({ success: false, message: "账户已移除或发信授权已变更，请检查账户权限后重试。" });
  let response;
  if (account.provider === "google") {
    const raw = Buffer.from(outgoing.buildMime({
      from: account.username, to: message.to, cc: message.cc, bcc: message.bcc,
      subject: message.subject, text: message.text, html: message.html,
      attachments: message.attachments, inReplyTo: thread.inReplyTo,
      references: thread.references, messageId, includeBcc: true,
    })).toString("base64url");
    response = await sendOnce(
      "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${verified.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ raw,
          ...(mode==="reply"&&original?.nativeThread ? {threadId: original.nativeThread} : {}) }),
      },
    );
  } else {
    const recipients = (list) => list.map((address) => ({ emailAddress: { address } }));
    const graphMessage = {
      subject: message.subject,
      body: { contentType: "HTML", content: message.html },
      toRecipients: recipients(message.to),
      ccRecipients: recipients(message.cc),
      bccRecipients: recipients(message.bcc),
      attachments: message.attachments.map((file) => ({
        "@odata.type": "#microsoft.graph.fileAttachment",
        name: file.filename, contentType: file.contentType,
        contentBytes: file.contentBase64,
      })),
    };
    // Graph cannot set In-Reply-To/References on sendMail (internetMessageHeaders
    // is restricted to x- headers), so replies/forwards of a synced message go
    // through the native /reply and /forward actions, which thread server-side
    // and (for forward) carry the original attachments.
    const nativeId = original && typeof (original.sourceId||original.providerMessageId) === "string" &&
      (original.sourceId||original.providerMessageId).startsWith("mail_")
      ? (original.sourceId||original.providerMessageId).slice(5) : null;
    const url = nativeId && mode!=="new"
      ? `https://graph.microsoft.com/v1.0/me/messages/${encodeURIComponent(nativeId)}/${mode}`
      : "https://graph.microsoft.com/v1.0/me/sendMail";
    response = await sendOnce(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${verified.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ message: graphMessage }),
    });
  }
  if (!response.ok) {
    const failure = await mailSendFailure(response, account.provider);
    if (failure.retryAfterSeconds !== undefined)
      res.set("Retry-After",String(failure.retryAfterSeconds));
    return res.status(502).json({ success: false, ...failure });
  }
  }
  const sentMail = {
    ...(mode==="reply"&&original?{parentMailId:original.threadLocalId||original.id}:{}),
    ...(mode==="forward"&&original?{forwardOfMailId:original.threadLocalId||original.id}:{}),
    ...(thread.inReplyTo?{inReplyTo:thread.inReplyTo,references:thread.references}:{}),
    ...(mode==="reply"&&original?.nativeThread?{nativeThread:original.nativeThread}:{}),
    id: `sent_${crypto.randomUUID()}`,
    direction: "sent",
    account: account.username,
    provider: account.provider,
    sender: account.username,
    recipient: message.to.join(", "),
    cc: message.cc,
    bcc: message.bcc,
    subject: message.subject,
    content: message.text,
    htmlBody: message.html,
    preview: message.text.slice(0, 220),
    code: "未发现验证码",
    codeType: "",
    links: [],
    messageId,
    attachments: message.attachments.map(({filename,contentType,size})=>({name:filename,contentType,size})),
    hasAttachments: message.attachments.length>0,
    receivedAt: new Date().toISOString(),
  };
  try{
    storage.db.exec('BEGIN IMMEDIATE');
    try{
      sentMail.id = tenant.repo.insert('messages', sentMail, { account_id: account.id });
      authService.audit(req.user, 'mail.sent', 'mail_account', account.id,
        { provider: account.provider, mode,
          recipients: message.to.length+message.cc.length+message.bcc.length,
          attachments: message.attachments.length });
      if(clearDraft&&clearDraft().changes!==1)throw Error('Draft changed');
      storage.db.exec('COMMIT');
    }catch(error){storage.db.exec('ROLLBACK');throw error;}
  }catch{
    return res.status(500).json({success:false,message:'服务商已接受发送，但本站归档未完成。请先查看原邮箱已发送目录，勿重复发送。'});
  }
  res.json({ success: true, message: "邮件已发送", mail: publicMail(sentMail) });
}
app.post("/api/mails/send",withDraft(deliverMail));
const outbox=require('./scheduled-send').registerOutbox(app,storage,authService,features,withDraft,deliverMail,validMail);

const trash=require('./mail-trash').registerTrash(app,storage,authService,mailSourceIdentity,getMailFingerprint);
const retention=require('./trash-retention').register(app,authService,sensitiveCheck,readSessionToken);
require('./task-center').registerTasks(app,{storage,auth:authService,backupControl,retryNotifications:retryTenantNotifications,syncAccount:syncAndPersistAccount});
app.delete("/api/mails/:id", (req,res)=>{
  if(!trash.move(req.user,[req.params.id]))return res.status(404).json({success:false,message:"邮件不存在或已删除"});
  res.json({success:true,message:"已移至本站回收站"});
});

function getOrCreateShare(userId,mailId,days=30){const now=new Date().toISOString();storage.db.exec('BEGIN IMMEDIATE');try{let row=storage.db.prepare('SELECT * FROM share_links WHERE user_id=? AND mail_id=? AND revoked_at IS NULL AND expires_at>? AND token_ciphertext IS NOT NULL ORDER BY created_at DESC LIMIT 1').get(userId,mailId,now);if(row){const token=storage.decrypt(row.token_ciphertext);storage.db.exec('COMMIT');return {id:row.id,token,expiresAt:row.expires_at};}const token=crypto.randomBytes(32).toString('base64url'),id=crypto.randomUUID(),expiresAt=new Date(Date.now()+days*86400000).toISOString();storage.db.prepare('INSERT INTO share_links (id,user_id,mail_id,token_hash,payload,expires_at,access_count,created_at,token_ciphertext) VALUES (?,?,?,?,?,?,?,?,?)').run(id,userId,mailId,crypto.createHash('sha256').update(token).digest('hex'),storage.encrypt({}),expiresAt,0,new Date().toISOString(),storage.encrypt(token));storage.db.exec('COMMIT');return{id,token,expiresAt};}catch(e){storage.db.exec('ROLLBACK');throw e;}}
app.post('/api/mails/:id/share-links',(req,res)=>{
  res.set('Cache-Control','private, no-store');
  const user=req.user.id,mailId=req.params.id,body=req.body||{};
  if(!storage.db.prepare('SELECT 1 FROM mail_messages WHERE user_id=? AND id=?').get(user,mailId))
    return res.status(404).json({success:false,message:'邮件不存在或已移除'});
  const timed=Object.hasOwn(body,'minutes')||Object.hasOwn(body,'maxAccesses');
  const minutes=timed?body.minutes:Number(body.days??30)*1440;
  const limit=timed?(Object.hasOwn(body,'maxAccesses')?body.maxAccesses:1):null;
  if(timed?(body.confirmed!==true||Object.hasOwn(body,'days')||![15,60,1440,10080].includes(minutes)||![null,1,5,10].includes(limit)):
    (!Number.isInteger(minutes/1440)||minutes<1440||minutes>365*1440))
    return res.status(400).json({success:false,message:'请确认公开范围并选择有效期限与访问次数'});
  const now=Date.now(),created=new Date(now).toISOString(),expiresAt=new Date(now+minutes*60000).toISOString();
  const token=crypto.randomBytes(32).toString('base64url'),id=crypto.randomUUID();
  storage.db.exec("BEGIN IMMEDIATE");
  try{
  // Manual links are returned once. NULL ciphertext keeps them outside notification reuse.
  storage.db.prepare('INSERT INTO share_links (id,user_id,mail_id,token_hash,payload,expires_at,max_accesses,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(id,user,mailId,crypto.createHash('sha256').update(token).digest('hex'),storage.encrypt({}),expiresAt,limit,created);
  authService.audit(req.user,'share.created','mail',mailId,{minutes,maxAccesses:limit});
  storage.db.exec("COMMIT");
  }catch(error){storage.db.exec("ROLLBACK");throw error;}
  res.status(201).json({success:true,id,url:PUBLIC_BASE_URL+'/shared/mail/'+token,expiresAt,maxAccesses:limit});
});
app.get('/api/share-links',(req,res)=>{const links=storage.db.prepare('SELECT s.id,s.mail_id,s.expires_at,s.revoked_at,s.last_accessed_at,s.access_count,s.max_accesses,s.created_at,m.payload AS mail_payload FROM share_links s JOIN mail_messages m ON m.id=s.mail_id AND m.user_id=s.user_id WHERE s.user_id=? ORDER BY s.created_at DESC').all(req.user.id).map(({mail_payload,...link})=>({...link,mailSubject:storage.decrypt(mail_payload).subject||'',expiresAt:link.expires_at,revokedAt:link.revoked_at}));res.json({success:true,links,serverTime:Date.now()});});
app.post('/api/share-links/:id/revoke',(req,res)=>{const changed=storage.db.prepare('UPDATE share_links SET revoked_at=? WHERE id=? AND user_id=? AND revoked_at IS NULL').run(new Date().toISOString(),req.params.id,req.user.id).changes;if(!changed)return res.status(404).json({success:false});authService.audit(req.user,'share.revoked','share_link',req.params.id,{});res.json({success:true});});
app.delete('/api/share-links/:id',(req,res)=>{const changed=storage.db.prepare('DELETE FROM share_links WHERE id=? AND user_id=?').run(req.params.id,req.user.id).changes;if(!changed)return res.status(404).json({success:false});authService.audit(req.user,'share.deleted','share_link',req.params.id,{});res.json({success:true});});
app.get('/shared/mail/:token',(req,res)=>{const hash=crypto.createHash('sha256').update(String(req.params.token)).digest('hex'),now=new Date().toISOString();storage.db.exec('BEGIN IMMEDIATE');try{const row=storage.db.prepare("SELECT s.*,m.payload AS mail_payload,u.enabled FROM share_links s JOIN mail_messages m ON m.id=s.mail_id AND m.user_id=s.user_id JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>? AND u.enabled=1").get(hash,now);if(!row|| (row.max_accesses!==null&&row.access_count>=row.max_accesses)){storage.db.exec('ROLLBACK');return res.status(404).send('Not found');}storage.db.prepare('UPDATE share_links SET access_count=access_count+1,last_accessed_at=? WHERE id=?').run(now,row.id);storage.db.exec('COMMIT');const mail=storage.decrypt(row.mail_payload);res.set({'X-Robots-Tag':'noindex','Cache-Control':'no-store','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"}).send(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="/site-icon"><title>${escapeHtml(readSiteName(authService))}</title><style>*{box-sizing:border-box}body{margin:0;min-height:100vh;padding:40px 20px 56px;color:#eef4fb;font:16px/1.8 Inter,system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;background:radial-gradient(720px 300px at 16% 6%,rgba(120,190,255,.28),transparent 65%),radial-gradient(560px 280px at 88% 14%,rgba(238,195,98,.16),transparent 65%),linear-gradient(180deg,#040a18 0%,#082e63 46%,#0b3d84 74%,#071426 100%);background-attachment:fixed}main{max-width:760px;margin:0 auto;padding:32px 36px;background:linear-gradient(160deg,#1a3052,#0d1e36 55%,#0a1830);border:1px solid rgba(255,255,255,.22);border-radius:22px;box-shadow:0 24px 60px rgba(2,8,20,.45),inset 0 1px 0 rgba(255,255,255,.25);-webkit-backdrop-filter:blur(22px) saturate(170%);backdrop-filter:blur(22px) saturate(170%)}.brand{color:#f4d89a;font-size:14px;font-weight:650;letter-spacing:.04em}h1{font-size:26px;line-height:1.4;margin:12px 0 6px;color:#fff;overflow-wrap:anywhere}.sender{color:#a9bfd6;margin:0 0 18px;padding-bottom:16px;border-bottom:1px solid rgba(238,195,98,.35);overflow-wrap:anywhere}article{white-space:pre-wrap;color:#d7e4f2;overflow-wrap:anywhere}@media(max-width:600px){body{padding:18px 12px 36px}main{padding:24px 20px;border-radius:18px}h1{font-size:22px}}</style></head><body><main><div class="brand">${escapeHtml(readSiteName(authService))} · 共享邮件</div><h1>${escapeHtml(mail.subject||'邮件')}</h1><p class="sender">${escapeHtml(mail.sender||'')}</p><article>${escapeHtml(mail.content||'')}</article></main></body></html>`);}catch(e){try{storage.db.exec('ROLLBACK')}catch{}res.status(404).send('Not found');}});

app.post("/api/mails/clear", (req,res)=>{
  const ids=storage.db.prepare('SELECT id FROM mail_messages WHERE user_id=?').all(req.user.id).map(row=>row.id);
  trash.move(req.user,ids);
  res.json({success:true,message:"已移至本站回收站"});
});

// Polling and manual fetches share the per-account single-flight guard.
const imapIdle=require("./imap-idle").createIdle({
  validate:checkedImap,
  current(userId,account){
    if(shuttingDown||!syncControl.watching())return null;
    const row=storage.db.prepare("SELECT a.payload,a.address FROM mail_accounts a JOIN users u ON u.id=a.user_id WHERE a.user_id=? AND a.id=? AND a.provider='imap' AND u.enabled=1").get(userId,account.id);
    return row&&{...storage.decrypt(row.payload),provider:"imap",username:row.address};
  }
});
syncControl.metrics.imapIdle=imapIdle.stats;
function refreshIdle(){
  if(!syncControl.watching())return imapIdle.stop();
  try{
    const rows=storage.db.prepare("SELECT a.id,a.user_id,a.address,a.payload FROM mail_accounts a JOIN users u ON u.id=a.user_id WHERE a.provider='imap' AND u.enabled=1").all();
    imapIdle.reconcile(rows.map(r=>({userId:r.user_id,account:{...storage.decrypt(r.payload),id:r.id,username:r.address,provider:"imap"}})),Math.min(8,syncControl.settings().concurrency));
  }catch{imapIdle.stop();}
}
const idleTimer=setInterval(refreshIdle,5000).unref();
const wake=a=>syncControl.watching()&&imapIdle.due(a);
const runBackgroundPoll=()=>syncPolicy.poll(syncControl,{
  wake,
  list:()=>listAllAccountsWithUser(storage),
  sync:async(userId,id)=>{
    // A queued mailbox may have been paused, removed, disabled or fetched manually.
    const current=storage.db.prepare("SELECT a.payload FROM mail_accounts a JOIN users u ON u.id=a.user_id WHERE a.user_id=? AND a.id=? AND u.enabled=1").get(userId,id);
    const a=current&&storage.decrypt(current.payload);
    if(!syncControl.settings().enabled||!a||a.needsSetup||a.readEnabled===false||a.syncEnabled===false||
       (a.nextSyncAt&&Date.parse(a.nextSyncAt)>Date.now()&&!wake({...a,id})))
      return {stale:true,notifiableMails:[]};
    imapIdle.consume(id);
    return syncAndPersistAccount(userId,id);
  },
  notify:pushTenantNotifications,
  retry:retryTenantNotifications
});
const backgroundPollTimer=setInterval(runBackgroundPoll,5000).unref();

// Seed initial memory set from disk
loadDataFromDisk();

function startServer(options = {}) {
  if (options.exit) leaseExitHandler = options.exit;
  instanceLock ||= acquireInstanceLock(DATA_DIR, lockOptions(options.lockOptions));
  const server = app.listen(PORT, HOST, () => {
  console.log(`====================================================`);
  console.log(` ⚓ InboxHarbor（收件港）- 本机邮箱管理台`);
  console.log(` 🚀 访问地址: http://${HOST}:${PORT}`);
  console.log(`====================================================`);
  });
  activeServer = server;
  backupControl.start();outbox.start();retention.start();
  const close = () => shutdown(server);
  process.once('SIGINT', close); process.once('SIGTERM', close);
  return server;
}
let shuttingDown = false;
function shutdown(server, done = () => {}) {
  if (shuttingDown) return done();
  shuttingDown = true;
  clearInterval(idleTimer);imapIdle.stop();clearInterval(backgroundPollTimer);browserAlerts.stop();retention.stop();
  const pendingBackup=Promise.all([backupControl.stop(),outbox.stop()]);
  let finished=false;
  const finish = async () => { if(finished)return;finished=true;clearInterval(backgroundPollTimer);if(pendingBackup)await pendingBackup; try { mailPager.clear();searchIndex.close();storage.close(); } finally { try { instanceLock?.release(); } finally { activeServer=null; done(); } } };
  if (!server) return finish();
  // stop accepting first; force-close only after a bounded drain period.
  const timer = setTimeout(() => { try { server.closeAllConnections?.(); } catch {} finish(); }, 5000).unref();
  server.close(() => { clearTimeout(timer); finish(); });
}
if(require.main===module)startServer();
module.exports={app,startServer,shutdown,runBackgroundPoll,syncAndPersistAccount,pushTenantNotifications,retryTenantNotifications,getOrCreateShare,mergeFetchedMails,setSyncCoreForTest:(fn)=>{syncCoreForTest=fn||processSingleAccountFetchCore;},__retention:retention,__storage:storage,__auth:authService,__instanceLock:()=>instanceLock,__sendOnce:sendOnce,__outbox:outbox,__backups:backupControl,closeStorage:()=>{clearInterval(idleTimer);imapIdle.stop();clearInterval(backgroundPollTimer);browserAlerts.stop();retention.stop();backupControl.stop();mailPager.clear();searchIndex.close();storage.close();instanceLock?.release();}};

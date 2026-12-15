'use strict';
const crypto=require('node:crypto');
const {hashToken}=require('./auth');
const {endpoint}=require('./imap');
const {isQuiet}=require('./notification-policy');

function address(value){
  if(typeof value!=='string'||value.length>2048||
    !/^https:\/\/(?:fcm\.googleapis\.com\/(?:fcm\/send|wp)\/|updates\.push\.services\.mozilla\.com\/wpush\/v2\/|web\.push\.apple\.com\/)[A-Za-z0-9_:-]{16,}$/.test(value))throw Error();
  return new URL(value);
}
function publicKey(key){
  return Buffer.concat([Buffer.of(4),Buffer.from(key.x,'base64url'),Buffer.from(key.y,'base64url')]).toString('base64url');
}
function send(url,pin,key,contact,request=require('node:https').request){
  const encode=o=>Buffer.from(JSON.stringify(o)).toString('base64url');
  const token=encode({typ:'JWT',alg:'ES256'})+'.'+encode({aud:url.origin,exp:Math.floor(Date.now()/1000)+3600,sub:'mailto:'+contact});
  const sig=crypto.sign('sha256',Buffer.from(token),{key:crypto.createPrivateKey({key,format:'jwk'}),dsaEncoding:'ieee-p1363'});
  return new Promise((resolve,reject)=>{
    const req=request({method:'POST',hostname:pin.host,...pin.tls,agent:false,path:url.pathname,signal:AbortSignal.timeout(10000),
      headers:{Host:url.hostname,TTL:'60','Content-Length':'0',Authorization:'vapid t='+token+'.'+sig.toString('base64url')+', k='+publicKey(key)}},
      res=>{res.on('error',reject);resolve(res.statusCode);res.destroy();});
    req.on('error',reject);
    req.end();
  });
}
function register(app,storage,features,readToken,policyFor,{lookup,dispatch=send}={}){
  const db=storage.db;
  db.exec('CREATE TABLE IF NOT EXISTS web_push(session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, fingerprint TEXT UNIQUE NOT NULL, payload TEXT NOT NULL)');
  const live=' FROM sessions s JOIN users u ON u.id=s.user_id WHERE u.enabled=1 AND s.expires_at>? AND s.user_id=?';
  const now=()=>new Date().toISOString();
  function signingKey(){
    const query=db.prepare("SELECT value FROM instance_settings WHERE key='web_push_signer'");
    if(!query.get()){
      const key=crypto.generateKeyPairSync('ec',{namedCurve:'prime256v1'}).privateKey.export({format:'jwk'});
      db.prepare("INSERT OR IGNORE INTO instance_settings(key,value) VALUES('web_push_signer',?)").run(storage.encrypt(key));
    }
    return storage.decrypt(query.get().value);
  }
  const path='/api/v1/web-push';
  for(const method of ['get','put','delete'])app[method](path,(req,res)=>{
    res.set('Cache-Control','private, no-store');
    if(!req.user||req.get('X-InboxHarbor-User')!==req.user.id)return res.status(403).json({message:'请重新登录'});
    const session=db.prepare('SELECT s.id'+live+' AND s.token_hash=?').get(now(),req.user.id,hashToken(readToken(req)));
    if(!session)return res.status(403).json({message:'会话已过期'});
    if(method==='delete'){
      db.prepare('DELETE FROM web_push WHERE session_id=?').run(session.id);
      return res.json({subscribed:false});
    }
    if(!features.enabled('notifications'))return res.status(403).json({message:'站点已关闭通知'});
    const key=publicKey(signingKey());
    if(method==='get')return res.json({publicKey:key,subscribed:!!db.prepare('SELECT 1 FROM web_push WHERE session_id=?').get(session.id)});
    let value;
    try{value=address(req.body?.endpoint).href;}catch{return res.status(400).json({message:'不支持此浏览器的推送服务'});}
    const fingerprint=crypto.createHash('sha256').update(value).digest('hex');
    db.prepare('DELETE FROM web_push WHERE session_id IN (SELECT id FROM sessions WHERE expires_at<=?)').run(now());
    if(db.prepare('SELECT 1 FROM web_push WHERE fingerprint=? AND session_id<>?').get(fingerprint,session.id))
      return res.status(409).json({message:'此浏览器已绑定其他会话，请先撤销旧会话。'});
    db.prepare('INSERT INTO web_push VALUES(?,?,?) ON CONFLICT(session_id) DO UPDATE SET fingerprint=excluded.fingerprint,payload=excluded.payload').run(session.id,fingerprint,storage.encrypt(value));
    return res.json({subscribed:true});
  });
  const busy=new Set();
  async function deliver(row,user){
    if(busy.size>=32||busy.has(row.session_id))return;
    busy.add(row.session_id);
    try{
      const url=address(storage.decrypt(row.payload));
      const pin=await endpoint(url.hostname,lookup);
      if(!features.enabled('notifications')||isQuiet(policyFor(user))||
        !db.prepare('SELECT 1'+live+' AND s.id=? AND EXISTS(SELECT 1 FROM web_push WHERE session_id=s.id AND fingerprint=?)').get(now(),user,row.session_id,row.fingerprint))return;
      const contact=require('./legal').readLegalSettings({setting:(k,d)=>db.prepare('SELECT value FROM instance_settings WHERE key=?').get(k)?.value||d}).contactEmail;
      const status=await dispatch(url,pin,signingKey(),contact);
      if(status===410||status===404)db.prepare('DELETE FROM web_push WHERE session_id=? AND fingerprint=?').run(row.session_id,row.fingerprint);
    }catch{/* Never log endpoint or credentials. */}finally{busy.delete(row.session_id);}
  }
  return (user,online)=>Promise.all(db.prepare('SELECT p.*,s.token_hash FROM web_push p JOIN sessions s ON p.session_id=s.id WHERE s.user_id=? AND s.expires_at>?').all(user,now()).filter(row=>!online.has(row.token_hash)).map(row=>deliver(row,user)));
}
module.exports={register,send,address,publicKey};

"use strict";
const crypto=require("node:crypto");
const alphabet="ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function encode(bytes){
  let bits=0,value=0,out="";
  for(const b of bytes){
    value=(value<<8)|b;bits+=8;
    while(bits>=5){bits-=5;out+=alphabet[(value>>>bits)&31];}
  }
  return out;
}
function code(bytes,step){
  const buf=Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(step));
  const digest=crypto.createHmac("sha1",bytes).update(buf).digest();
  return String((digest.readUInt32BE(digest[19]&15)&0x7fffffff)%1000000).padStart(6,"0");
}
function match(secret,input,last=-1,time=Date.now()){
  if(typeof input!=="string"||!/^[0-9]{6}$/.test(input))return -1;
  const step=Math.floor(time/30000);
  for(const n of [step,step-1,step+1]){
    if(n>last && crypto.timingSafeEqual(Buffer.from(input),Buffer.from(code(Buffer.from(secret,"base64"),n))))return n;
  }
  return -1;
}
const key=id=>"user:"+id+":totp";
function read(auth,id){
  const raw=auth.setting(key(id));
  if(raw===null)return null;
  const data=auth.storage.decrypt(raw);
  if(data.id!==id||!Number.isSafeInteger(data.last)||typeof data.secret!=="string")throw Error("双重验证配置异常");
  return data;
}
function save(auth,data){auth.setSetting(key(data.id),auth.storage.encrypt(data));}
function remove(auth,id){return auth.db.prepare("DELETE FROM instance_settings WHERE key=?").run(key(id)).changes;}
function verifyLogin(auth,id,input){
  const data=read(auth,id);
  if(!data)return true;
  if(input===undefined||input==="")return false;
  const step=match(data.secret,input,data.last);
  if(step<0)throw Error("动态码无效或已使用，请等待下一组");
  save(auth,{...data,last:step});
  return true;
}
function register(app,auth,sensitive,token){
  const {hashToken,verifyPassword}=require("./auth");
  const db=auth.db,path="/api/auth/totp";
  const pending=new Map();
  app.get(path,(req,res)=>{
    res.set("Cache-Control","no-store").json({enabled:auth.setting(key(req.user.id))!==null});
  });
  app.post(path,sensitive,async(req,res)=>{
    const {action,currentPassword,otp}=req.body;
    const user=db.prepare("SELECT * FROM users WHERE id=?").get(req.user.id);
    const session=token(req),hash=hashToken(session);
    let transaction=false;
    try{
      if(!user||!await verifyPassword(currentPassword,user.password_hash))return res.status(400).json({message:"当前密码错误"});
      db.exec("BEGIN IMMEDIATE");transaction=true;
      auth.assertCurrent(user,session);
      const active=read(auth,user.id);
      let result;
      if(action==="start"&&!active){
        for(const [k,v] of pending)if(v.until<=Date.now())pending.delete(k);
        if(pending.size>=512)throw Error();
        const bytes=crypto.randomBytes(20);
        pending.set(hash,{secret:bytes.toString("base64"),until:Date.now()+300000});
        result={secret:encode(bytes)};
      }else if(action==="enable"&&!active){
        const setup=pending.get(hash);
        if(!setup||setup.until<=Date.now())throw Error();
        const last=match(setup.secret,otp);
        if(last<0)throw Error();
        save(auth,{id:user.id,secret:setup.secret,last});
        result={enabled:true,recoveryCodes:auth.createRecoveryCodes(user.id)};
      }else if(action==="disable"&&active&&match(active.secret,otp,active.last)>=0){
        remove(auth,user.id);
        result={enabled:false};
      }else throw Error();
      if(action!=="start"){
        pending.delete(hash);
        db.prepare("DELETE FROM sessions WHERE user_id=? AND token_hash<>?").run(user.id,hash);
        auth.audit(user.id,"totp."+action,"user",user.id);
      }
      db.exec("COMMIT");transaction=false;
      res.json(result);
    }catch{
      if(transaction)db.exec("ROLLBACK");
      res.status(400).json({message:"操作未完成，请检查动态码、登录状态和绑定时限，必要时重新开始"});
    }
  });
}
module.exports={register,verifyLogin,remove,code,match,encode};

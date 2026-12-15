'use strict';
const {randomUUID}=require('node:crypto');
const fields=['allowed','senders','domains','subjects'];
const domain=/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
function address(raw){
  const text=String(raw||'').trim().toLowerCase();
  const value=/^[^<>]*<([^<>]+)>$/.exec(text)?.[1]||text;
  const [name,host,...rest]=value.split('@');
  return !rest.length&&name&&host&&value.length<=254&&!/[\s<>,;"]/.test(name)&&domain.test(host)?value:'';
}
function normalize(input){
  const result={};
  for(const key of fields){
    const values=input?.[key];
    if(!Array.isArray(values)||values.length>100)throw Error();
    result[key]=[...new Set(values.map(raw=>{
      if(typeof raw!=='string'||/[\x00-\x1f\x7f]/.test(raw))throw Error();
      const v=raw.trim().toLowerCase();
      if(!v||v.length>254||(key==='domains'?!domain.test(v):key==='subjects'?v.length>80:address(v)!==v))throw Error();
      return v;
    }))];
  }
  return result;
}
function read(storage,user){
  const row=storage.db.prepare('SELECT payload FROM junk_rules WHERE user_id=?').get(user);
  return row?storage.decrypt(row.payload):{revision:0,allowed:[],senders:[],domains:[],subjects:[]};
}
function matcher(storage,user){
  const {allowed,senders,domains,subjects}=read(storage,user);
  return mail=>{
    if(mail.direction==='sent')return '';
    const from=address(mail.sender);
    if(from&&allowed.includes(from))return '';
    if(from&&senders.includes(from))return '发件地址';
    if(from&&domains.includes(from.split('@')[1]))return '发件域名';
    const title=String(mail.subject||'').toLowerCase();
    return subjects.some(x=>title.includes(x))?'主题关键词':'';
  };
}
function register(app,storage){
  const db=storage.db,path='/api/v1/junk-rules';
  db.exec('CREATE TABLE IF NOT EXISTS junk_rules(user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,payload TEXT NOT NULL)');
  app.get(path,(req,res)=>res.set('Cache-Control','no-store').json(read(storage,req.user.id)));
  app.put(path,(req,res)=>{
    const user=req.user.id;
    let rules;
    try{rules=normalize(req.body);}catch{return res.status(400).json({message:'检查地址和域名格式，每组最多 100 行，关键词每行最多 80 字'});}
    db.exec('BEGIN IMMEDIATE');
    try{
      if(read(storage,user).revision!==req.body.revision){
        db.exec('ROLLBACK');return res.status(409).json({message:'规则已变化，请重新打开核对'});
      }
      rules.revision=randomUUID();
      db.prepare('INSERT OR REPLACE INTO junk_rules VALUES(?,?)').run(user,storage.encrypt(rules));
      db.exec('COMMIT');
    }catch(e){db.exec('ROLLBACK');throw e;}
    res.set('Cache-Control','no-store').json(rules);
  });
}
module.exports={register,matcher};

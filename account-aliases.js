'use strict';
const {domainToASCII}=require('node:url');
const {isIP}=require('node:net');
function domain(value){
  if(typeof value!=='string'||!value||value.length>253||/[^\p{L}\p{M}\p{N}.-]/u.test(value))throw Error();
  const host=domainToASCII(value).toLowerCase();
  if(!host.includes('.')||host.length>253||isIP(host)||host.split('.').some(label=>!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))throw Error();
  return host;
}
function normalize(input){
  if(!input||typeof input.alias!=='string')throw Error();
  const [name,host,...extra]=input.alias.trim().split('@');
  if(extra.length||!name||name.length>64||!/^[a-z0-9.!#$%&'*+/=?^_{}|~-]+$/i.test(name)||name.startsWith('.')||name.endsWith('.')||name.includes('..'))throw Error();
  const alias=name+'@'+domain(host);
  const website=input.website===''?'':domain(input.website);
  const note=input.note??'';
  if(alias.length>254||typeof note!=='string'||note.length>100||/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(note))throw Error();
  return {alias,website,note:note.trim()};
}
function register(app,storage,auth){
  const db=storage.db,path='/api/v1/accounts/:id/aliases';
  db.exec('CREATE TABLE IF NOT EXISTS account_aliases(account_id TEXT NOT NULL,user_id TEXT NOT NULL,revision INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(user_id,account_id),FOREIGN KEY(account_id,user_id) REFERENCES mail_accounts(id,user_id) ON DELETE CASCADE)');
  for(const method of ['get','put'])app[method](path,(req,res)=>{
    res.set('Cache-Control','private, no-store');
    const id=req.params.id,user=req.user.id;
    if(!db.prepare('SELECT 1 FROM mail_accounts WHERE id=? AND user_id=?').get(id,user))return res.status(404).json({message:'邮箱不存在，请刷新账户列表'});
    const row=db.prepare('SELECT revision,payload FROM account_aliases WHERE account_id=? AND user_id=?').get(id,user);
    const revision=row?.revision||0;
    if(method==='get')return res.json({revision,entries:row?storage.decrypt(row.payload):[]});
    if(req.body?.confirmed!==true||!Array.isArray(req.body.entries)||req.body.entries.length>200)
      return res.status(400).json({message:'请确认关联信息，每个邮箱最多 200 条'});
    if(req.body.revision!==revision)return res.status(409).json({message:'记录已变化，请关闭后重新打开核对'});
    let entries;
    try{entries=req.body.entries.map(normalize);}
    catch{return res.status(400).json({message:'请填写有效邮箱、纯域名（不含协议或路径）及不超过 100 字的备注'});}
    if(new Set(entries.map(e=>e.alias.toLowerCase()+' '+e.website)).size!==entries.length)
      return res.status(400).json({message:'该邮箱和网站组合已存在'});
    db.exec('BEGIN IMMEDIATE');
    try{
      const data=storage.encrypt(entries);
      const changed=revision?db.prepare('UPDATE account_aliases SET revision=revision+1,payload=? WHERE user_id=? AND account_id=? AND revision=?').run(data,user,id,revision):
        db.prepare('INSERT OR IGNORE INTO account_aliases VALUES(?,?,1,?)').run(id,user,data);
      if(!changed.changes){db.exec('ROLLBACK');return res.status(409).json({message:'记录已变化，请重新打开'});}
      auth.audit(req.user,'aliases.updated','account',id,{count:entries.length});
      db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
    res.json({revision:revision+1,entries});
  });
}
module.exports={register};

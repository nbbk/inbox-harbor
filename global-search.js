'use strict';
const types=['account','alias','draft','mail'];
const sql={
  account:'SELECT a.rowid AS position,a.id,a.address,o.payload FROM mail_accounts a LEFT JOIN account_organization o ON o.user_id=a.user_id AND o.account_id=a.id WHERE a.user_id=? AND a.rowid<? ORDER BY a.rowid DESC',
  alias:'SELECT rowid AS position,account_id AS id,payload FROM account_aliases WHERE user_id=? AND rowid<? ORDER BY rowid DESC',
  draft:'SELECT rowid AS position,id,payload,revision FROM mail_drafts WHERE user_id=? AND rowid<? ORDER BY rowid DESC',
  mail:'SELECT rowid AS position,id,payload FROM mail_messages WHERE user_id=? AND rowid<? ORDER BY rowid DESC'
};
function candidates(type,row,storage,user){
  const data=row.payload?storage.decrypt(row.payload):{};
  if(type==='account'){
    const fields=[row.address,data.groupName,data.remark,...(data.tags||[])];
    return [{title:row.address,detail:fields.slice(1).filter(Boolean).join(' · '),fields}];
  }
  if(type==='alias')return data.map(a=>({title:a.alias,detail:[a.website,a.note].filter(Boolean).join(' · '),fields:[a.alias,a.website,a.note]}));
  if(type==='draft'){
    if(data.user!==user||data.id!==row.id||data.revision!==row.revision)throw Error('Draft mismatch');
    const {subject,to,body}=data.values;
    return [{title:subject,detail:to,fields:[subject,to,body]}];
  }
  const {account,subject,recipient,sender,content,preview,direction}=data;
  return [{title:subject,detail:[direction==='sent'?'已发送':'收件',account,direction==='sent'?recipient:sender].filter(Boolean).join(' · '),fields:[subject,sender,recipient,account,content,preview]}];
}
function register(app,storage){
  const index=require('./mail-search-index').createIndex();
  const db=storage.db,path='/api/v1/search';
  db.exec('CREATE INDEX IF NOT EXISTS idx_alias_search_user ON account_aliases(user_id);CREATE INDEX IF NOT EXISTS idx_draft_search_user ON mail_drafts(user_id)');
  app.post(path,(req,res)=>{
    res.set('Cache-Control','private, no-store');
    const {q,scope='all',cursor}=req.body||{};
    const invalid=()=>res.status(400).json({message:'请输入 1 至 100 个字符并选择搜索范围'});
    if(typeof q!=='string'||!q.trim()||q.length>100||!['all',...types].includes(scope))return invalid();
    const selected=scope==='all'?types:[scope];
    let type=cursor?.type??selected[0],before=cursor?.before??Number.MAX_SAFE_INTEGER,skip=cursor?.skip??0;
    if(!selected.includes(type)||!Number.isSafeInteger(before)||before<1||!Number.isInteger(skip)||skip<0||skip>200)return invalid();
    const user=req.user.id,term=q.trim().toLowerCase(),items=[];
    let remaining=200;
    for(let i=selected.indexOf(type);i<selected.length;i++){
      type=selected[i];
      const filter=type==='mail'?index.begin(user,term):null;
      const rows=db.prepare(sql[type]+' LIMIT ?').iterate(user,before,remaining+1);
      for(const row of rows){
        if(remaining--===0)return res.json({items,next:{type,before:row.position+1,skip:0}});
        if(filter?.miss(row)){skip=0;continue;}
        const entries=candidates(type,row,storage,user);
        filter?.remember(row,entries[0].fields);
        for(let j=skip;j<entries.length;j++){
          const {title,detail,fields}=entries[j];
          if(!fields.some(v=>typeof v==='string'&&v.toLowerCase().includes(term)))continue;
          if(items.length===20)return res.json({items,next:{type,before:row.position+1,skip:j}});
          items.push({type,id:row.id,title:String(title||'无主题').slice(0,256),detail:String(detail||'').slice(0,300)});
        }
        skip=0;
      }
      before=Number.MAX_SAFE_INTEGER;skip=0;
    }
    res.json({items,next:null});
  });
  app.get(path+'/mail/:id',(req,res)=>{
    res.set('Cache-Control','private, no-store');
    const row=db.prepare('SELECT payload FROM mail_messages WHERE user_id=? AND id=?').get(req.user.id,req.params.id);
    if(!row)return res.status(404).json({message:'邮件不存在或已移除'});
    const {subject,sender,recipient,content,receivedAt,account}=storage.decrypt(row.payload);
    res.json({id:req.params.id,subject,sender,recipient,content,receivedAt,account});
  });
  return index;
}
module.exports={register};

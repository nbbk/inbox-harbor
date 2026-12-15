'use strict';
const {DatabaseSync}=require('node:sqlite');
const {createHash}=require('node:crypto');
const digest=value=>createHash('sha256').update(value).digest('base64url');

// A disposable negative filter. Only the live, tenant-scoped archive can supply results.
// Never put FTS shadow tables in the archive or its backups.
function createIndex({Database=DatabaseSync,maxPages=2048,maxRows=4000,idleMs=300000}={}){
  let cache,timer,disabled=false;
  function close(){
    clearTimeout(timer);
    const old=cache;cache=null;
    if(old)old.db.close();
  }
  function start(user){
    const db=new Database(':memory:');
    cache={db,user,created:Date.now(),known:new Map(),serial:0,full:false};
    db.exec("PRAGMA temp_store=MEMORY; PRAGMA page_size=4096; PRAGMA max_page_count="+maxPages+
      "; CREATE VIRTUAL TABLE grams USING fts5(body,content='',tokenize='trigram case_sensitive 1')");
    cache.insert=db.prepare('INSERT INTO grams(rowid,body) VALUES(?,?)');
    cache.find=db.prepare('SELECT rowid FROM grams WHERE grams MATCH ?');
  }
  function begin(user,term){
    if(disabled||term.includes('\0')||!term.isWellFormed()||Array.from(term).length<3)return null;
    let c,hits,limit;
    try{
      if(cache?.user!==user||Date.now()-cache.created>=1800000){close();start(user);}
      clearTimeout(timer);timer=setTimeout(close,idleMs).unref();
      c=cache;limit=c.serial;
      hits=new Set(c.find.all('"'+term.replaceAll('"','""')+'"').map(r=>r.rowid));
    }catch{close();disabled=true;return null;}
    return {
      miss(row){
        if(c!==cache)return false;
        const entry=c.known.get(row.id);
        return !!entry&&entry.n<=limit&&!hits.has(entry.n)&&entry.hash===digest(row.payload);
      },
      remember(row,fields){
        if(c!==cache||c.full)return;
        const hash=digest(row.payload);
        if(c.known.get(row.id)?.hash===hash)return;
        const text=fields.filter(v=>typeof v==='string').map(v=>v.toLowerCase()).join('\n');
        if(text.length>16384||text.includes('\0')||!text.isWellFormed())return;
        try{
          const n=++c.serial;
          c.insert.run(n,text);
          c.known.set(row.id,{hash,n});
          if(n>=maxRows||n%16===0&&c.db.prepare('PRAGMA page_count').get().page_count>=maxPages*0.65)c.full=true;
        }catch{
          // An allocation or tokenizer failure must never hide a result.
          close();disabled=true;
        }
      }
    };
  }
  return {begin,close};
}
module.exports={createIndex};

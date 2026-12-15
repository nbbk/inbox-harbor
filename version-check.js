"use strict";
const valid = value => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
async function checkVersion({revision, fetchImpl = fetch}) {
  try {
    const response = await fetchImpl("https://api.github.com/repos/nbbk/inbox-harbor/commits/main", {
      redirect: "error", signal: AbortSignal.timeout(6500),
      headers: { "User-Agent": "InboxHarbor-version-check", Accept: "application/vnd.github+json" }
    });
    if (response.status !== 200) return {status:"unavailable"};
    const {sha} = await response.json();
    if (!valid(sha)) return {status:"unavailable"};
    return {latest:sha, status:!valid(revision) ? "unknown" : revision === sha ? "current" : "available"};
  } catch { return {status:"unavailable"}; }
}

const tagPattern=/^v?(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
function compareVersions(a,b){
  const x=tagPattern.exec(a),y=tagPattern.exec(b);
  if(!x||!y)return null;
  return Math.sign((x[1]-y[1])||(x[2]-y[2])||(x[3]-y[3]));
}
const trust=require("./release-manifest");
async function checkRelease({version,revision,fetchImpl=fetch,publicKey,schema}){
  const signal=AbortSignal.timeout(8500);
  async function read(path){
    const response=await fetchImpl("https://api.github.com/repos/nbbk/inbox-harbor/"+path,{
      redirect:"error",signal,headers:{"User-Agent":"InboxHarbor-release-check",Accept:"application/vnd.github+json"}
    });
    if(response.status!==200)throw Error();
    return response.json();
  }
  try{
    const rows=await read("releases?per_page=100");
    if(!Array.isArray(rows))throw Error();
    const stable=rows.filter(r=>r.draft===false&&r.prerelease===false);
    if(!stable.length)return {state:rows.length===100?"unknown":"empty"};
    const release=stable.filter(r=>typeof r.tag_name==="string"&&tagPattern.test(r.tag_name))
      .sort((a,b)=>compareVersions(b.tag_name,a.tag_name))[0];
    if(!release)return {state:"unknown"};
    const tag=release.tag_name;
    const info={tag,notes:typeof release.body==="string"?release.body.split(/\r?\n/).filter(line=>!line.startsWith(trust.prefix)).join("\n").trim().slice(0,4000):"",
      publishedAt:typeof release.published_at==="string"&&Number.isFinite(Date.parse(release.published_at))?Date.parse(release.published_at):null};
    try{
      const {sha}=await read("commits/refs%2Ftags%2F"+tag);
      if(!valid(sha))throw Error();
      const diff=compareVersions(tag,version);
      const state=revision===sha?"current":diff===1?"newer":diff===-1?"older":"different";
      const signature=trust.assess(trust.verify({body:release.body,tag,revision:sha,publicKey}),{schema,version});
      return {...info,state,sha,signature};
    }catch{return {...info,state:"unresolved"};}
  }catch{return {state:"unavailable"};}
}
function capacity({database,wal,free},logical){
  const known=[database,wal,logical].every(x=>Number.isSafeInteger(x)&&x>=0);
  const required=known?Math.max(database+wal,logical)*2+32*1024*1024:null;
  return {free,required,sufficient:required===null||free===null?null:free>=required};
}
async function preflight(storage){
  const disk=await require("./diagnostics").diskInfo(storage);
  const {db}=storage;
  const logical=db.prepare("PRAGMA page_count").get().page_count*db.prepare("PRAGMA page_size").get().page_size;
  const schema=db.prepare("SELECT max(version) AS version FROM schema_migrations").get().version;
  const last=db.prepare("SELECT created_at FROM audit_events WHERE action IN ('backup.manual','backup.auto','backup.verify') ORDER BY created_at DESC LIMIT 1").get();
  return {node:process.versions.node,nodeSupported:Number(process.versions.node.split(".")[0])>=24,
    schema,queryOnly:db.prepare("PRAGMA query_only").get().query_only!==0,
    capacity:capacity(disk,logical),lastCheck:last?.created_at||null,checkedAt:Date.now()};
}
function registerVersion(app,storage) {
  const value = process.env.INBOXHARBOR_REVISION;
  const info = {version:require("./package.json").version, revision:valid(value) ? value : null};
  let cached, pending, releaseCache, releasePending;
  app.get("/api/v1/system/version", async (req,res) => {
    res.set("Cache-Control","no-store");
    if (req.user?.role !== "owner") return res.status(403).json({success:false,message:"仅 Owner 可查看版本"});
    if(req.query.check==="preflight"){
      try{return res.json({success:true,...await preflight(storage)});}
      catch{return res.status(503).json({message:"本机预检失败，请检查数据库和数据卷"});}
    }
    if(req.query.check==="release"){
      if(!releaseCache||Date.now()-releaseCache.checkedAt>=60000){
        releasePending??=checkRelease({...info,publicKey:process.env.INBOXHARBOR_RELEASE_PUBLIC_KEY,schema:storage?.db.prepare("SELECT max(version) AS version FROM schema_migrations").get().version}).then(result=>{
          releaseCache={...result,checkedAt:Date.now()};releasePending=null;
        });
        await releasePending;
      }
      return res.json({success:true,...releaseCache});
    }
    if (req.query.check !== "1") return res.json({success:true,...info});
    if (!cached || Date.now() - cached.checkedAt >= 60000) {
      pending ??= checkVersion(info).then(result => {
        cached = {...result, checkedAt:Date.now()};
        pending = null;
      });
      await pending;
    }
    res.json({success:true,...info,...cached});
  });
}
module.exports = {checkRelease,capacity,preflight,checkVersion, registerVersion};

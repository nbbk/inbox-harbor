"use strict";
const fs=require("node:fs/promises");
const path=require("node:path");
const {performance}=require("node:perf_hooks");
const {setTimeout:wait}=require("node:timers/promises");

async function bytes(file,optional=false){
  try{return (await fs.stat(file)).size;}
  catch(error){return optional&&error.code==="ENOENT"?0:null;}
}
async function diskInfo(storage){
  const directory=path.dirname(storage.dbPath);
  const [database,wal,shared,volume,entries]=await Promise.all([
    bytes(storage.dbPath),bytes(storage.dbPath+"-wal",true),bytes(storage.dbPath+"-shm",true),
    fs.statfs(directory).catch(()=>null),
    fs.readdir(directory,{withFileTypes:true}).catch(()=>null)
  ]);
  const free=volume&&volume.bavail>=0?volume.bavail*volume.bsize:null;
  const total=volume&&volume.blocks>0?volume.blocks*volume.bsize:null;
  const snapshots=entries?entries.filter(e=>e.isDirectory()&&/^migration-backup-\d/.test(e.name)).length:null;
  return {database,wal,shared,free,total,snapshots};
}

function counts(db,now){
  const count=sql=>db.prepare(sql).get().n;
  const sessions=db.prepare(`SELECT count(*) AS validSessions,
    count(DISTINCT CASE WHEN s.last_seen_at>=? THEN s.user_id END) AS activeUsers
    FROM sessions s JOIN users u ON u.id=s.user_id WHERE u.enabled=1 AND s.expires_at>?`)
    .get(new Date(now-900000).toISOString(),new Date(now).toISOString());
  const deliveries={pending:0,sending:0,delivered:0,failed:0,skipped:0,unknown:0,tests:0};
  for(const row of db.prepare(`SELECT CASE WHEN json_valid(status) THEN
    CASE WHEN json_extract(status,'$.kind')='test' THEN 'tests'
         ELSE json_extract(status,'$.state') END
    WHEN status='sent' THEN 'delivered' ELSE 'unknown' END AS state,
    count(*) AS n FROM notification_deliveries GROUP BY 1`).all()){
    const state=typeof row.state==="string"&&Object.hasOwn(deliveries,row.state)?row.state:"unknown";
    deliveries[state]+=row.n;
  }
  return {...sessions,users:count("SELECT count(*) n FROM users WHERE enabled=1"),
    accounts:count("SELECT count(*) n FROM mail_accounts"),
    messages:count("SELECT count(*) n FROM mail_messages"),
    schema:count("SELECT max(version) n FROM schema_migrations"),deliveries};
}

async function snapshot(storage,control){
  const start=performance.now(),usage=process.cpuUsage();
  const [disk]=await Promise.all([diskInfo(storage),wait(300)]);
  const delta=process.cpuUsage(usage);
  const cpuPercent=Math.round((delta.user+delta.system)/((performance.now()-start)*10));
  const now=Date.now(),data=counts(storage.db,now);
  const {active,checkedAt,last}=control.metrics;
  const sync={enabled:control.settings().enabled,active,checkedAt:checkedAt||null,
    last:last?{startedAt:last.startedAt,durationMs:last.durationMs,total:last.total,failed:last.failed,
      issues:last.issues.filter(k=>["scan","notify","retry"].includes(k))}:null};
  const warnings=[];
  if(disk.free===null||disk.database===null)warnings.push("storage_unknown");
  else if(disk.free<512*1024*1024||(disk.total&&disk.free/disk.total<0.05))warnings.push("disk_low");
  if(!sync.enabled)warnings.push("paused");
  if(sync.last?.failed||sync.last?.issues.length)warnings.push("sync");
  if(data.deliveries.failed)warnings.push("delivery");
  return {generatedAt:new Date(now).toISOString(),version:require("./package.json").version,
    runtime:{uptimeSeconds:Math.floor(process.uptime()),rss:process.memoryUsage.rss(),cpuPercent},
    disk,data,sync,warnings};
}
function registerDiagnostics(app,storage,control){
  let pending,cache;
  app.get("/api/v1/system/diagnostics",async(req,res)=>{
    res.set("Cache-Control","private, no-store");
    if(req.user?.role!=="owner")return res.status(403).json({success:false,message:"仅站点所有者可以查看诊断"});
    try{
      if(!cache||Date.now()-Date.parse(cache.generatedAt)>=10000){
        pending??=snapshot(storage,control).then(data=>{cache=data;}).finally(()=>{pending=null;});
        await pending;
      }
      res.json({success:true,report:cache});
    }catch{
      res.status(503).json({success:false,message:"诊断信息暂时不可用，请稍后重试。"});
    }
  });
}
module.exports={registerDiagnostics,counts,diskInfo};

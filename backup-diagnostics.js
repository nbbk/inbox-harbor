'use strict';
// Backup failure diagnostics (item 05). Every failure is reported as a
// (stage, code) pair: the stage says where it stopped, the code says why.
// Bare throws must not land in UNKNOWN when the error carries any signal
// (errno, HTTP status, sqlite errcode, or a known message), so classify()
// checks all of them before giving up.
const stages={
  prepare:'准备目录',snapshot:'读取数据库',encrypt:'加密',verify:'解密与认证',
  check:'数据库校验',preview:'恢复演练',publish:'发布备份',cleanup:'清理临时文件',
  worker:'启动备份进程',upload:'异地上传',download:'异地下载',list:'列举远端备份',
  rotate:'清理旧备份',audit:'写入审计',schedule:'检查计划',sanitize:'清理恢复数据',
  restore:'暂存恢复'
};
const hints={
  SPACE:'可用空间不足，请扩容或安全转移旧备份后重试',
  ACCESS:'目录不可用，请检查挂载、服务账户权限和备份目录的私有权限',
  BUSY:'数据库正忙，请稍后重试，持续失败时检查是否有其他进程占用数据库',
  FORMAT:'备份头或长度无效，请重新下载完整备份',
  AUTH:'备份认证未通过，文件可能损坏或原主密钥不匹配。请保留原件并核对另一份副本',
  INTEGRITY:'数据库校验未通过，请保留原件，使用其他备份进行恢复预览',
  SCHEMA:'备份数据库结构与当前版本不兼容，请保留原件并使用对应版本恢复',
  IO:'读写未完成，请检查磁盘状态和备份文件是否存在',
  NETWORK:'网络连接未完成，请检查网络、DNS 和远端服务可用性后重试',
  TLS:'远端证书校验未通过，请检查远端域名与证书配置，不要绕过校验',
  TIMEOUT:'操作超时，远端或磁盘响应过慢，请稍后重试并检查网络与磁盘负载',
  DAV:'请检查 WebDAV 配置、远端权限、空间和同名文件',
  DAV_AUTH:'WebDAV 认证被拒绝，请检查用户名和应用密码是否仍有效',
  DAV_NOT_FOUND:'远端文件或目录不存在，可能已被清理，请刷新远端列表核对',
  DAV_CONFLICT:'远端已有同名文件且内容不一致，未覆盖远端文件，请人工核对后再处理',
  DAV_QUOTA:'WebDAV 远端空间不足，请清理远端旧备份或扩容后重试',
  DAV_SERVER:'WebDAV 服务端返回错误，请稍后重试，持续失败时联系远端服务方',
  WORKER:'备份进程异常退出且未返回阶段报告，请刷新备份列表核对是否已生成，并查看服务日志',
  UNKNOWN:'请刷新备份列表并校验已有备份，保留错误码与时间以便排查'
};
// Codes where an immediate manual retry has a reasonable chance to succeed
// without changing configuration or data first.
const retryable=new Set(['BUSY','IO','NETWORK','TIMEOUT','DAV_SERVER','WORKER','UNKNOWN']);
const kinds={manual:'手动或升级前备份',auto:'自动备份',verify:'校验',preview:'恢复预览',upload:'上传',download:'远端下载',restore:'恢复暂存'};

function httpCode(status){
  if(status===401||status===403)return 'DAV_AUTH';
  if(status===404||status===410)return 'DAV_NOT_FOUND';
  if(status===409||status===412)return 'DAV_CONFLICT';
  if(status===507)return 'DAV_QUOTA';
  if(status===408||status===504)return 'TIMEOUT';
  if(status>=500)return 'DAV_SERVER';
  return 'DAV';
}

function classify(error,stage){
  // Errors tagged at the throw site carry their own diagnosis.
  if(error?.diagCode&&Object.hasOwn(hints,error.diagCode))return error.diagCode;
  if(Number.isInteger(error?.httpStatus))return httpCode(error.httpStatus);
  const sqlite=Number(error?.errcode)&255;
  const code=error?.code,message=String(error?.message||'');
  if(['ENOSPC','EDQUOT'].includes(code)||sqlite===13||message==='Insufficient space')return 'SPACE';
  if(['EPERM','EACCES','EROFS','ENOTDIR','EISDIR'].includes(code)||sqlite===8||message==='Unsafe directory')return 'ACCESS';
  if([5,6].includes(sqlite)||['SQLITE_BUSY','SQLITE_LOCKED'].includes(code)||message==='Snapshot stalled')return 'BUSY';
  if(['Invalid archive','Invalid file','Truncated','Invalid remote file'].includes(message))return 'FORMAT';
  if([11,26].includes(sqlite)||['Invalid DB','Journal active'].includes(message))return 'INTEGRITY';
  if(/no such table|no such column|has no column/i.test(message))return 'SCHEMA';
  if(['ENOENT','EIO','EMFILE','ENFILE','EPIPE'].includes(code)||sqlite===10)return 'IO';
  if(['ECONNRESET','ECONNREFUSED','ECONNABORTED','ENOTFOUND','EAI_AGAIN','EHOSTUNREACH','ENETUNREACH','EPIPE'].includes(code)
     ||/socket hang up|network socket disconnected/i.test(message))return 'NETWORK';
  if(/CERT|UNABLE_TO_VERIFY|DEPTH_ZERO|SELF_SIGNED|ERR_TLS|certificate/i.test(String(code||'')+' '+message))return 'TLS';
  if(code==='ETIMEDOUT'||error?.name==='TimeoutError'||error?.name==='AbortError'||message==='Timeout')return 'TIMEOUT';
  if(stage==='verify'&&/authenticate data|bad decrypt|unable to authenticate/i.test(message))return 'AUTH';
  if(['upload','download','list'].includes(stage))return 'DAV';
  return 'UNKNOWN';
}
// Tag an error at its throw site with the stage that was running and, when
// known, the diagnosis code, so callers never have to guess either.
function fail(stage,code,message){
  const error=new Error(message||code);
  error.diagStage=stage;
  if(code)error.diagCode=code;
  return error;
}
function describe(stage,code){
  if(!Object.hasOwn(stages,stage))stage='worker';
  if(!Object.hasOwn(hints,code))code='UNKNOWN';
  return {stage,code,retryable:retryable.has(code),message:stages[stage]+'失败 ['+code+'] '+hints[code]};
}
function recent(db){
  const rows=db.prepare("SELECT action,metadata,created_at FROM audit_events WHERE action IN ('backup.manual.failed','backup.auto.failed','backup.verify.failed','backup.preview.failed','backup.upload.failed','backup.download.failed','backup.restore.failed') ORDER BY rowid DESC LIMIT 5").all();
  return rows.map(row=>{
    let data;
    try{data=JSON.parse(row.metadata);}catch{}
    const detail=data?.stage?describe(data.stage,data.code):{message:'旧记录未提供失败阶段'};
    return {kind:kinds[row.action.split('.')[1]],at:row.created_at,...detail};
  });
}
module.exports={classify,describe,recent,fail,stages,hints};

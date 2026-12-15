'use strict';
const stages={
  prepare:'准备目录',snapshot:'读取数据库',encrypt:'加密',verify:'解密与认证',
  check:'数据库校验',preview:'恢复演练',publish:'发布备份',cleanup:'清理临时文件',
  worker:'启动备份进程',upload:'异地上传',rotate:'清理旧备份',audit:'写入审计',schedule:'检查计划'
};
const hints={
  SPACE:'可用空间不足，请扩容或安全转移旧备份后重试',
  ACCESS:'目录不可用，请检查挂载、服务账户权限和备份目录的私有权限',
  BUSY:'数据库正忙，请稍后重试，持续失败时检查是否有其他进程占用数据库',
  FORMAT:'备份头或长度无效，请重新下载完整备份',
  AUTH:'备份认证未通过，文件可能损坏或原主密钥不匹配。请保留原件并核对另一份副本',
  INTEGRITY:'数据库校验未通过，请保留原件，使用其他备份进行恢复预览',
  IO:'读写未完成，请检查磁盘状态和备份文件是否存在',
  DAV:'请检查 WebDAV 配置、远端权限、空间和同名文件',
  UNKNOWN:'请刷新备份列表并校验已有备份，保留错误码与时间以便排查'
};
const kinds={manual:'手动或升级前备份',auto:'自动备份',verify:'校验',preview:'恢复预览',upload:'上传'};
function classify(error,stage){
  const sqlite=Number(error?.errcode)&255;
  if(['ENOSPC','EDQUOT'].includes(error?.code)||sqlite===13||error?.message==='Insufficient space')return 'SPACE';
  if(['EPERM','EACCES','EROFS','ENOTDIR'].includes(error?.code)||sqlite===8||error?.message==='Unsafe directory')return 'ACCESS';
  if([5,6].includes(sqlite)||['SQLITE_BUSY','SQLITE_LOCKED'].includes(error?.code))return 'BUSY';
  if(['Invalid archive','Invalid file','Truncated'].includes(error?.message))return 'FORMAT';
  if([11,26].includes(sqlite)||error?.message==='Invalid DB')return 'INTEGRITY';
  if(['ENOENT','EIO','EMFILE','ENFILE'].includes(error?.code)||sqlite===10)return 'IO';
  if(stage==='verify'&&/authenticate data|bad decrypt/i.test(error?.message||''))return 'AUTH';
  if(stage==='upload')return 'DAV';
  return 'UNKNOWN';
}
function describe(stage,code){
  if(!Object.hasOwn(stages,stage))stage='worker';
  if(!Object.hasOwn(hints,code))code='UNKNOWN';
  return {stage,code,message:stages[stage]+'失败 ['+code+'] '+hints[code]};
}
function recent(db){
  const rows=db.prepare("SELECT action,metadata,created_at FROM audit_events WHERE action IN ('backup.manual.failed','backup.auto.failed','backup.verify.failed','backup.preview.failed','backup.upload.failed') ORDER BY rowid DESC LIMIT 5").all();
  return rows.map(row=>{
    let data;
    try{data=JSON.parse(row.metadata);}catch{}
    const detail=data?.stage?describe(data.stage,data.code):{message:'旧记录未提供失败阶段'};
    return {kind:kinds[row.action.split('.')[1]],at:row.created_at,...detail};
  });
}
module.exports={classify,describe,recent};

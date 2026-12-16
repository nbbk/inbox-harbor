'use strict';
// Offline master-key rotation for environment-key deployments (item 08).
//
//   1. Stop the server (this script takes the instance lock and refuses to
//      run while another process owns DATA_DIR).
//   2. INBOXHARBOR_NEW_MASTER_KEY=<64 hex or 32-byte base64> \
//        node scripts/rotate-master-key.js [--data-dir <dir>]
//   3. Set INBOXHARBOR_MASTER_KEY to the new key, then start the server.
//
// The old key is read from INBOXHARBOR_MASTER_KEY or inboxharbor.key.
// Re-encryption is one transaction: any failure rolls the database back
// untouched. Existing .ihb backups still need the OLD key. The new key is
// never printed.
const fs = require('node:fs');
const path = require('node:path');
const { Storage, decodeMasterKey } = require('../storage');
const { reencryptAll, fingerprint } = require('../key-rotation');
const { acquireInstanceLock, dataDirectory } = require('../instance-lock');

function main() {
  const args = process.argv.slice(2);
  const dirIndex = args.indexOf('--data-dir');
  const directory = dataDirectory(dirIndex >= 0 ? args[dirIndex + 1] : (process.env.DATA_DIR || path.join(__dirname, '..')));
  if (!process.env.INBOXHARBOR_NEW_MASTER_KEY) {
    console.error('请通过环境变量 INBOXHARBOR_NEW_MASTER_KEY 提供新主密钥（64 位 hex 或 32 字节 base64），不要写在命令行参数里。');
    process.exitCode = 2;
    return;
  }
  const newKey = decodeMasterKey(process.env.INBOXHARBOR_NEW_MASTER_KEY);
  const lock = acquireInstanceLock(directory);
  let storage;
  try {
    storage = new Storage(directory);
    if (newKey.equals(storage.key)) throw new Error('新主密钥与当前主密钥相同，未作更改。');
    const source = storage.keySource();
    const result = reencryptAll(storage.db, storage.key, newKey);
    if (source === 'file') {
      const staged = storage.keyPath + '.rotate-' + process.pid;
      const fd = fs.openSync(staged, 'wx', 0o600);
      try { fs.writeFileSync(fd, newKey); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(staged, storage.keyPath);
      console.log(`轮换完成：重加密 ${result.rows} 条记录，密钥文件已更新（指纹 ${fingerprint(newKey)}）。`);
    } else {
      console.log(`轮换完成：重加密 ${result.rows} 条记录（指纹 ${fingerprint(newKey)}）。`);
      console.log('启动前必须把 INBOXHARBOR_MASTER_KEY 更新为新密钥，否则服务会因解密失败拒绝启动。');
    }
    console.log('已有加密备份（.ihb）仍使用旧主密钥解密，请保留旧密钥直至这些备份过期或重新生成。');
  } finally {
    storage?.close();
    lock.release();
  }
}

if (require.main === module) {
  try { main(); }
  catch (error) { console.error('轮换失败，数据库未作更改：' + error.message); process.exitCode = 1; }
}

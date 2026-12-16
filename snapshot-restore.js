'use strict';
// Staged snapshot restore (item 06): the admin stages a verified .ihb
// package from the backend; the actual database swap happens at next
// startup, before Storage opens, reusing migration-service's journaled
// restore so an interrupted swap recovers on the following start.
//
// Pending state in DATA_DIR:
//   pending-snapshot-restore.ihb   the verified package (0600)
//   pending-snapshot-restore.json  {id, sha256, stagedAt, stagedBy}
//
// A package that fails verification at startup is quarantined (renamed
// with a .failed-<ts> suffix) and the live database keeps running; only a
// failure inside the journaled swap itself blocks startup, where the
// existing restore-journal recovery decides the outcome.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PACKAGE = 'pending-snapshot-restore.ihb';
const MARKER = 'pending-snapshot-restore.json';

function sha256(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    let read;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, read));
  } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}

function pendingState(directory) {
  const marker = path.join(directory, MARKER);
  if (!fs.existsSync(marker)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(marker, 'utf8'));
    return { id: data.id || null, stagedAt: data.stagedAt || null, restartRequired: true };
  } catch { return { id: null, stagedAt: null, restartRequired: true }; }
}

function stagePendingRestore(directory, sourceFile, id, actorId) {
  const target = path.join(directory, PACKAGE);
  const part = target + '.part-' + crypto.randomUUID();
  fs.copyFileSync(sourceFile, part, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(part, 0o600);
  const fd = fs.openSync(part, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(part, target);
  const marker = { id, sha256: sha256(target), stagedAt: new Date().toISOString(), stagedBy: actorId || null };
  const markerPart = path.join(directory, MARKER + '.part-' + crypto.randomUUID());
  fs.writeFileSync(markerPart, JSON.stringify(marker), { mode: 0o600, flag: 'wx' });
  fs.renameSync(markerPart, path.join(directory, MARKER));
  return pendingState(directory);
}

function cancelPendingRestore(directory) {
  const existed = fs.existsSync(path.join(directory, MARKER));
  fs.rmSync(path.join(directory, MARKER), { force: true });
  fs.rmSync(path.join(directory, PACKAGE), { force: true });
  return existed;
}

function quarantine(directory, error) {
  const stamp = Date.now();
  for (const name of [PACKAGE, MARKER]) {
    const file = path.join(directory, name);
    if (fs.existsSync(file)) fs.renameSync(file, file + '.failed-' + stamp);
  }
  fs.writeFileSync(path.join(directory, 'pending-snapshot-restore.failed.json'),
    JSON.stringify({ at: new Date().toISOString(), message: String(error?.message || error) }),
    { mode: 0o600 });
}

// Synchronous on purpose: it runs at startup before Storage opens the
// database. The unpack itself runs in a child process (snapshot.js CLI)
// so large packages stream instead of loading into memory.
function applyPendingSnapshotRestore(directory) {
  const root = path.resolve(directory);
  const markerPath = path.join(root, MARKER);
  if (!fs.existsSync(markerPath)) return { applied: false };
  const { restoreBackup, recoverInterruptedRestore } = require('./migration-service');
  const { decodeMasterKey } = require('./storage');
  let generation;
  try {
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    const pkg = path.join(root, PACKAGE);
    if (!fs.existsSync(pkg) || sha256(pkg) !== marker.sha256)
      throw new Error('暂存恢复包缺失或校验和不匹配');
    const key = process.env.INBOXHARBOR_MASTER_KEY
      ? decodeMasterKey(process.env.INBOXHARBOR_MASTER_KEY)
      : fs.readFileSync(path.join(root, 'inboxharbor.key'));
    if (key.length !== 32) throw new Error('主密钥无效，无法解密暂存恢复包');
    // Unpack + sanitize into a generation directory shaped like a
    // migration backup, then let the journaled restore swap it in.
    generation = path.join(root, 'snapshot-restore-' + crypto.randomUUID());
    const child = require('node:child_process').spawnSync(process.execPath,
      [path.join(__dirname, 'snapshot.js'), pkg, generation,
       ...(process.env.INBOXHARBOR_MASTER_KEY ? [] : [path.join(root, 'inboxharbor.key')])],
      { encoding: 'utf8', timeout: 10 * 60 * 1000, env: process.env });
    if (child.status !== 0) throw new Error('暂存恢复包解密或校验失败');
    let summary = null;
    try { summary = JSON.parse(child.stdout.trim().split('\n').pop()); } catch {}
    const dbFile = path.join(generation, 'inboxharbor.db');
    const files = [{ name: 'inboxharbor.db', size: fs.statSync(dbFile).size, sha256: sha256(dbFile) }];
    // verifyGeneration proves decryption with the staged key file when the
    // key is not supplied by the environment; stage the current key (the
    // same key that encrypted the package) alongside the database.
    if (!process.env.INBOXHARBOR_MASTER_KEY) {
      const keyCopy = path.join(generation, 'inboxharbor.key');
      fs.copyFileSync(path.join(root, 'inboxharbor.key'), keyCopy, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(keyCopy, 0o600);
      files.push({ name: 'inboxharbor.key', size: fs.statSync(keyCopy).size, sha256: sha256(keyCopy) });
    }
    const manifest = {
      version: 2, directory: root, createdAt: new Date().toISOString(),
      files,
      key: {
        source: process.env.INBOXHARBOR_MASTER_KEY ? 'environment' : 'file',
        verifier: crypto.createHmac('sha256', key).update('InboxHarbor backup key verifier v1').digest('hex'),
      },
    };
    fs.writeFileSync(path.join(generation, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
    restoreBackup(root, generation);
    cancelPendingRestore(root);
    fs.rmSync(generation, { recursive: true, force: true });
    return { applied: true, id: marker.id || null, summary };
  } catch (error) {
    if (generation) fs.rmSync(generation, { recursive: true, force: true });
    // If the journaled swap had begun, its recovery owns the outcome.
    if (fs.existsSync(path.join(root, 'restore-journal.json'))) {
      recoverInterruptedRestore(root);
      cancelPendingRestore(root);
      return { applied: false, recovered: true };
    }
    quarantine(root, error);
    console.error('暂存恢复未应用，已隔离恢复包并继续使用现有数据库：' + error.message);
    return { applied: false, quarantined: true };
  }
}

module.exports = { pendingState, stagePendingRestore, cancelPendingRestore, applyPendingSnapshotRestore, PACKAGE, MARKER };

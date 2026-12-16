'use strict';
// Master-key rotation (item 08).
//
// Every encrypted value in the database is a v1 envelope
// ({"v":1,"iv":...,"tag":...,"data":...}) produced by Storage.encrypt.
// Rotation scans every table/column for envelope-shaped values, decrypts
// each with the old key and re-encrypts it with the new key inside ONE
// SQLite transaction:
//
//   - any envelope that fails to decrypt aborts the whole rotation and the
//     transaction rolls back, so the database is never left half-rotated;
//   - each re-encrypted value is decrypted again with the new key and
//     compared before commit;
//   - the key file is swapped only after the transaction commits (new key
//     is staged to a temp file + fsync first). If the swap itself fails,
//     the database is already on the new key: the staged file path is
//     reported so the operator can move it into place, and the in-memory
//     key still switches so the running process stays consistent.
//
// Existing .ihb backups stay encrypted under the OLD key; rotation does not
// (and cannot) rewrite off-site copies. Keep the old key until those
// backups age out. Password hashes, session tokens and recovery-code hashes
// are not encrypted with the master key and are unaffected.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Storage } = require('./storage');
const { verifyPassword } = require('./auth');

const ROTATION_SETTING = 'master_key_rotation_v1';

function isEnvelope(value) {
  if (typeof value !== 'string' || value.length < 60 || !value.startsWith('{"v":1,')) return false;
  let parsed;
  try { parsed = JSON.parse(value); } catch { return false; }
  if (!parsed || Object.keys(parsed).sort().join(',') !== 'data,iv,tag,v' || parsed.v !== 1) return false;
  const iv = Buffer.from(String(parsed.iv), 'base64');
  const tag = Buffer.from(String(parsed.tag), 'base64');
  return iv.length === 12 && iv.toString('base64') === parsed.iv
    && tag.length === 16 && tag.toString('base64') === parsed.tag
    && typeof parsed.data === 'string' && parsed.data.length > 0;
}

function fingerprint(key) {
  // Same verifier construction as migration-service manifests; safe to show.
  return crypto.createHmac('sha256', key).update('InboxHarbor backup key verifier v1').digest('hex').slice(0, 16);
}

function quote(name) { return '"' + String(name).replaceAll('"', '""') + '"'; }

// Re-encrypt every envelope in the database. Caller owns the transaction
// boundary decision: this function runs inside BEGIN IMMEDIATE and either
// commits fully or rolls back fully. `hooks.afterRow(count)` exists for
// failure-injection tests.
function reencryptAll(db, oldKey, newKey, hooks = {}) {
  const tables = db.prepare(
    "SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL%'"
  ).all();
  let rows = 0;
  const perTable = {};
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const { name } of tables) {
      const columns = db.prepare(`PRAGMA table_info(${quote(name)})`).all()
        .filter(c => /TEXT|CHAR|CLOB/i.test(c.type || '') || !c.type)
        .map(c => c.name);
      if (!columns.length) continue;
      const select = db.prepare(`SELECT rowid AS __rowid, ${columns.map(quote).join(',')} FROM ${quote(name)}`);
      for (const row of select.all()) {
        for (const column of columns) {
          const value = row[column];
          if (!isEnvelope(value)) continue;
          let plain;
          try { plain = Storage.decryptWith(oldKey, value); }
          catch {
            throw Object.assign(
              new Error(`轮换已中止：${name}.${column} 有一条记录无法用旧主密钥解密，数据库未作任何更改。`),
              { code: 'ROTATION_DECRYPT_FAILED', table: name, column });
          }
          const rotated = Storage.encryptWith(newKey, plain);
          if (JSON.stringify(Storage.decryptWith(newKey, rotated)) !== JSON.stringify(plain))
            throw Object.assign(new Error('轮换已中止：重加密校验不一致，数据库未作任何更改。'),
              { code: 'ROTATION_VERIFY_FAILED', table: name, column });
          db.prepare(`UPDATE ${quote(name)} SET ${quote(column)}=? WHERE rowid=?`).run(rotated, row.__rowid);
          rows++;
          perTable[name] = (perTable[name] || 0) + 1;
          hooks.afterRow?.(rows);
        }
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
  return { rows, perTable };
}

function fsyncDir(dir) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// Rotate the running instance. Only file keys rotate in place; environment
// keys must be changed in the environment (see scripts/rotate-master-key.js
// for the offline path). Returns a summary without any key material.
function rotateMasterKey(storage, { newKey = crypto.randomBytes(32), hooks = {} } = {}) {
  if (!Buffer.isBuffer(newKey) || newKey.length !== 32)
    throw Object.assign(new Error('新主密钥必须为 32 字节。'), { code: 'ROTATION_BAD_KEY' });
  if (newKey.equals(storage.key))
    throw Object.assign(new Error('新主密钥与当前主密钥相同，未作更改。'), { code: 'ROTATION_SAME_KEY' });
  const source = storage.keySource();
  if (source !== 'file')
    throw Object.assign(new Error('当前主密钥来自环境变量，后台不能轮换：请停服后用 scripts/rotate-master-key.js 离线轮换，并同步更新 INBOXHARBOR_MASTER_KEY。'),
      { code: 'ROTATION_ENV_KEY' });

  // Stage the new key file before touching the database.
  const staged = storage.keyPath + '.rotate-' + crypto.randomUUID();
  const fd = fs.openSync(staged, 'wx', 0o600);
  try { fs.writeFileSync(fd, newKey); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }

  let result;
  try {
    result = reencryptAll(storage.db, storage.key, newKey, hooks);
  } catch (error) {
    fs.rmSync(staged, { force: true });
    throw error;
  }
  // Database is committed on the new key from here on. Switch memory first
  // so concurrent writes never encrypt with the old key again.
  const oldFingerprint = fingerprint(storage.key);
  storage.key = newKey;
  let keyFileSwapped = true;
  try {
    fs.renameSync(staged, storage.keyPath);
    fsyncDir(path.dirname(storage.keyPath));
  } catch {
    keyFileSwapped = false;
  }
  return {
    ...result,
    oldFingerprint,
    newFingerprint: fingerprint(newKey),
    keyFileSwapped,
    ...(keyFileSwapped ? {} : { stagedKeyPath: staged }),
    warning: '已有加密备份（.ihb）仍使用旧主密钥解密，请保留旧密钥直至这些备份过期或重新生成。',
  };
}

function rotationState(storage, auth) {
  let last = null;
  try { last = JSON.parse(auth.setting(ROTATION_SETTING) || 'null'); } catch {}
  const source = storage.keySource();
  return {
    source,
    fingerprint: fingerprint(storage.key),
    rotatable: source === 'file',
    lastRotation: last && typeof last === 'object'
      ? { at: last.at || null, rows: Number.isInteger(last.rows) ? last.rows : null }
      : null,
  };
}

// Owner-only endpoints. `check` is the server's sensitiveCheck middleware
// (rate limit + currentPassword shape); the password itself is verified
// here against the owner row. `beforeRotate` lets the server take a manual
// backup first; if it fails, rotation does not start.
function registerKeyRotation(app, storage, auth, check, beforeRotate) {
  const url = '/api/v1/system/master-key';
  app.get(url, (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (req.user?.role !== 'owner') return res.status(403).json({ message: '仅限 Owner' });
    res.json({ success: true, ...rotationState(storage, auth) });
  });
  app.post(url + '/rotate', check, async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (req.user?.role !== 'owner') return res.status(403).json({ message: '仅限 Owner' });
    if (req.body?.confirm !== true)
      return res.status(400).json({ message: '请确认已单独保管旧主密钥（旧备份仍需它解密）后再轮换。' });
    const owner = auth.db.prepare("SELECT * FROM users WHERE id=? AND role='owner' AND enabled=1").get(req.user.id);
    if (!owner || !(await verifyPassword(req.body.currentPassword, owner.password_hash)))
      return res.status(403).json({ message: '当前密码错误' });
    try {
      const backup = beforeRotate ? await beforeRotate(req.user) : null;
      const result = rotateMasterKey(storage);
      auth.setSetting(ROTATION_SETTING, JSON.stringify({ at: new Date().toISOString(), rows: result.rows }));
      auth.audit(req.user, 'instance.master_key.rotated', 'instance', null,
        { rows: result.rows, keyFileSwapped: result.keyFileSwapped, backupId: backup?.id || null });
      res.json({ success: true, ...result, backupId: backup?.id || null, ...rotationState(storage, auth) });
    } catch (error) {
      auth.audit(req.user, 'instance.master_key.rotation_failed', 'instance', null, { code: error.code || 'UNKNOWN' });
      const status = error.code === 'ROTATION_ENV_KEY' ? 409 : 500;
      res.status(status).json({ success: false, code: error.code || 'ROTATION_FAILED', message: error.message });
    }
  });
}

module.exports = { rotateMasterKey, reencryptAll, isEnvelope, fingerprint, rotationState, registerKeyRotation, ROTATION_SETTING };

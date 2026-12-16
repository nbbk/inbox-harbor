const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Storage } = require('../storage');

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'inboxharbor-storage-')); }
test('encrypted sqlite state round-trips without plaintext secrets', () => {
  const dir = tempDir(); const storage = new Storage(dir, { key: Buffer.alloc(32, 7) });
  const state = { accounts: [{ username: 'a@example.com', note: 'refresh-secret' }], notificationConfig: { channels: [{ config: { token: 'bot-secret' } }] } };
  storage.save(state); storage.close();
  const bytes = fs.readFileSync(path.join(dir, 'inboxharbor.db')).toString('utf8');
  assert.equal(bytes.includes('refresh-secret'), false); assert.equal(bytes.includes('bot-secret'), false);
  const reopened = new Storage(dir, { key: Buffer.alloc(32, 7) }); assert.deepEqual(reopened.load({}, null), state); reopened.close();
});
test('legacy JSON is imported once and kept intact', () => {
  const dir = tempDir(); const legacy = path.join(dir, 'data.json'); const state = { accounts: [{ username: 'legacy@example.com' }] };
  fs.writeFileSync(legacy, JSON.stringify(state)); const storage = new Storage(dir, { key: Buffer.alloc(32, 3) });
  assert.deepEqual(storage.load({}, legacy), state); assert.equal(fs.existsSync(legacy), true); storage.close();
});

test('missing original master key stops before opening the database or creating a replacement', t => {
  const dir = tempDir();
  const previous = process.env.INBOXHARBOR_MASTER_KEY;
  t.after(() => {
    if (previous === undefined) delete process.env.INBOXHARBOR_MASTER_KEY;
    else process.env.INBOXHARBOR_MASTER_KEY = previous;
    fs.rmSync(dir, {recursive:true,force:true});
  });
  delete process.env.INBOXHARBOR_MASTER_KEY;
  const file = path.join(dir, 'inboxharbor.key');
  const db = path.join(dir, 'inboxharbor.db');
  const first = new Storage(dir);
  const state = {marker:'saved before recovery'};
  try { first.save(state); } finally { first.close(); }
  const original = fs.readFileSync(file);
  assert.equal(original.length,32);
  const bytes = fs.readFileSync(db);
  fs.unlinkSync(file);
  assert.throws(() => new Storage(dir), {code:'MASTER_KEY_MISSING',message:/缺少原主密钥/});
  assert.equal(fs.existsSync(file),false);
  assert.deepEqual(fs.readFileSync(db),bytes);
  process.env.INBOXHARBOR_MASTER_KEY = original.toString('hex');
  const env = new Storage(dir);
  try { assert.deepEqual(env.load({},null),state); } finally { env.close(); }
  assert.equal(fs.existsSync(file),false);
  delete process.env.INBOXHARBOR_MASTER_KEY;
  fs.writeFileSync(file,original,{mode:0o600,flag:'wx'});
  const restored = new Storage(dir);
  try { assert.deepEqual(restored.load({},null),state); } finally { restored.close(); }
});

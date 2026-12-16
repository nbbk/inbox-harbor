'use strict';
// Batch C: WebDAV remote restore (06), master-key rotation (08), settings
// metadata (19), unified task retry (22), backup diagnostics (05).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { Readable, Writable } = require('node:stream');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ih-batch-c-'));

test('05 diagnostics: bare errors classify by errno, HTTP status and message', () => {
  const { classify, describe, fail } = require('../backup-diagnostics');
  assert.equal(classify(Object.assign(Error('x'), { code: 'ECONNRESET' }), 'upload'), 'NETWORK');
  assert.equal(classify(Object.assign(Error('x'), { code: 'ENOTFOUND' }), 'list'), 'NETWORK');
  assert.equal(classify(Object.assign(Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' }), 'upload'), 'TLS');
  assert.equal(classify(Object.assign(Error('Timeout'), {}), 'download'), 'TIMEOUT');
  assert.equal(classify(Object.assign(Error('x'), { name: 'AbortError' }), 'upload'), 'TIMEOUT');
  assert.equal(classify(Object.assign(Error('x'), { httpStatus: 401 }), 'upload'), 'DAV_AUTH');
  assert.equal(classify(Object.assign(Error('x'), { httpStatus: 404 }), 'download'), 'DAV_NOT_FOUND');
  assert.equal(classify(Object.assign(Error('x'), { httpStatus: 412 }), 'upload'), 'DAV_CONFLICT');
  assert.equal(classify(Object.assign(Error('x'), { httpStatus: 507 }), 'upload'), 'DAV_QUOTA');
  assert.equal(classify(Object.assign(Error('x'), { httpStatus: 503 }), 'upload'), 'DAV_SERVER');
  assert.equal(classify(Error('no such table: users'), 'check'), 'SCHEMA');
  assert.equal(classify(Error('Snapshot stalled'), 'snapshot'), 'BUSY');
  assert.equal(classify(fail('verify', 'FORMAT', 'Invalid archive'), 'worker'), 'FORMAT');
  assert.equal(classify(Error('mystery'), 'prepare'), 'UNKNOWN');
  const detail = describe('download', 'DAV_NOT_FOUND');
  assert.equal(detail.stage, 'download');
  assert.equal(detail.retryable, false);
  assert.equal(describe('worker', 'WORKER').retryable, true);
  assert.match(describe('sanitize', 'INTEGRITY').message, /清理恢复数据失败/);
});

function fakeDav(handler) {
  return (options, reply) => {
    const chunks = [];
    const req = new Writable({
      write(chunk, enc, done) { chunks.push(chunk); done(); },
      final(done) {
        const { status, body } = handler(options, Buffer.concat(chunks));
        const res = Readable.from([body]);
        res.statusCode = status;
        reply(res);
        done();
      },
    });
    req.setTimeout = () => {};
    return req;
  };
}
const davSettings = { url: 'https://dav.example.com/archive/', username: 'owner', password: 'secret', automatic: false };
const lookup = async () => ['8.8.8.8'];

test('06 WebDAV list filters to backup packages and parses size/time', async () => {
  const dav = require('../backup-dav');
  const xml = `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">
    <d:response><d:href>/archive/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>
    <d:response><d:href>/archive/manual-1700000000000-aaaaaaaaaaaaaaaaaaaaaaaa.ihb</d:href><d:propstat><d:prop><d:getcontentlength>12345</d:getcontentlength><d:getlastmodified>Wed, 15 Nov 2023 00:00:00 GMT</d:getlastmodified></d:prop></d:propstat></d:response>
    <d:response><d:href>/archive/notes.txt</d:href><d:propstat><d:prop><d:getcontentlength>10</d:getcontentlength></d:prop></d:propstat></d:response>
    <d:response><d:href>/archive/auto-1700003600000-bbbbbbbbbbbbbbbbbbbbbbbb.ihb</d:href><d:propstat><d:prop><d:getcontentlength>999</d:getcontentlength></d:prop></d:propstat></d:response>
  </d:multistatus>`;
  let seen;
  const request = fakeDav((options, body) => { seen = { options, body }; return { status: 207, body: Buffer.from(xml) }; });
  const items = await dav.listRemote(davSettings, lookup, request);
  assert.equal(seen.options.method, 'PROPFIND');
  assert.equal(seen.options.headers.Depth, '1');
  assert.deepEqual(items.map(i => i.id), [
    'auto-1700003600000-bbbbbbbbbbbbbbbbbbbbbbbb.ihb',
    'manual-1700000000000-aaaaaaaaaaaaaaaaaaaaaaaa.ihb',
  ]);
  assert.equal(items[1].bytes, 12345);
  assert.ok(items[1].modifiedAt > 0);
  const denied = fakeDav(() => ({ status: 401, body: Buffer.alloc(0) }));
  await assert.rejects(dav.listRemote(davSettings, lookup, denied),
    e => e.httpStatus === 401 && e.diagStage === 'list');
});

test('06 WebDAV download verifies header, writes atomically, rejects junk', async () => {
  const dav = require('../backup-dav');
  const dir = tmp();
  const id = 'manual-1700000000000-aaaaaaaaaaaaaaaaaaaaaaaa.ihb';
  const payload = Buffer.concat([Buffer.from('IHB1'), crypto.randomBytes(200)]);
  const ok = fakeDav(() => ({ status: 200, body: payload }));
  const result = await dav.downloadRemote(davSettings, id, path.join(dir, id), lookup, ok);
  assert.equal(result.bytes, payload.length);
  assert.equal(result.sha256, crypto.createHash('sha256').update(payload).digest('hex'));
  assert.deepEqual(fs.readFileSync(path.join(dir, id)), payload);

  const junkId = 'manual-1700000000001-cccccccccccccccccccccccc.ihb';
  const junk = fakeDav(() => ({ status: 200, body: Buffer.alloc(200, 65) }));
  await assert.rejects(dav.downloadRemote(davSettings, junkId, path.join(dir, junkId), lookup, junk),
    e => e.diagCode === 'FORMAT');
  assert.equal(fs.existsSync(path.join(dir, junkId)), false);
  assert.deepEqual(fs.readdirSync(dir).filter(f => f.includes('.part-')), []);

  const missing = fakeDav(() => ({ status: 404, body: Buffer.alloc(0) }));
  await assert.rejects(dav.downloadRemote(davSettings, junkId, path.join(dir, junkId), lookup, missing),
    e => e.httpStatus === 404);
  await assert.rejects(dav.downloadRemote(davSettings, '../etc/passwd', path.join(dir, 'x'), lookup, ok),
    e => e.diagCode === 'FORMAT');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('08 master-key rotation re-encrypts everything and rolls back on failure', () => {
  const { Storage } = require('../storage');
  const { rotateMasterKey, isEnvelope } = require('../key-rotation');
  const dir = tmp();
  const storage = new Storage(dir);
  const oldKey = Buffer.from(storage.key);
  storage.db.prepare("INSERT INTO users VALUES ('u1','a@example.com','hash','owner',1,'t','t')").run();
  storage.db.prepare("INSERT INTO mail_messages(id,user_id,payload,created_at) VALUES ('m1','u1',?,'t')")
    .run(storage.encrypt({ subject: 'hello', secret: 's3cr3t' }));
  storage.db.prepare("INSERT INTO instance_settings VALUES ('plain','{\"x\":1}')").run();
  storage.db.prepare("INSERT INTO instance_settings VALUES ('enc',?)").run(storage.encrypt({ token: 'abc' }));
  storage.save({ connectorConfig: { googleClientSecret: 'shh' } });
  assert.ok(isEnvelope(storage.db.prepare("SELECT value FROM kv WHERE key='state'").get().value));
  assert.equal(isEnvelope('{"x":1}'), false);

  // Injected mid-rotation failure: database and key file stay on old key.
  const before = storage.db.prepare("SELECT payload FROM mail_messages WHERE id='m1'").get().payload;
  assert.throws(() => rotateMasterKey(storage, { hooks: { afterRow: n => { if (n === 2) throw Error('boom'); } } }), /boom/);
  assert.equal(storage.db.prepare("SELECT payload FROM mail_messages WHERE id='m1'").get().payload, before);
  assert.deepEqual(fs.readFileSync(storage.keyPath), oldKey);
  assert.deepEqual(storage.key, oldKey);

  // Corrupt envelope aborts before any change.
  const corrupt = JSON.parse(storage.encrypt({ a: 1 }));
  corrupt.data = Buffer.alloc(8, 9).toString('base64');
  storage.db.prepare("INSERT INTO instance_settings VALUES ('bad',?)").run(JSON.stringify(corrupt));
  assert.throws(() => rotateMasterKey(storage), e => e.code === 'ROTATION_DECRYPT_FAILED');
  assert.deepEqual(storage.key, oldKey);
  storage.db.prepare("DELETE FROM instance_settings WHERE key='bad'").run();

  // Environment keys refuse in-place rotation.
  process.env.INBOXHARBOR_MASTER_KEY = 'ab'.repeat(32);
  try { assert.throws(() => rotateMasterKey(storage), e => e.code === 'ROTATION_ENV_KEY'); }
  finally { delete process.env.INBOXHARBOR_MASTER_KEY; }

  const result = rotateMasterKey(storage);
  assert.ok(result.rows >= 3);
  assert.equal(result.keyFileSwapped, true);
  assert.notEqual(result.oldFingerprint, result.newFingerprint);
  const newKey = fs.readFileSync(storage.keyPath);
  assert.equal(newKey.length, 32);
  assert.notDeepEqual(newKey, oldKey);
  const payload = storage.db.prepare("SELECT payload FROM mail_messages WHERE id='m1'").get().payload;
  assert.deepEqual(Storage.decryptWith(newKey, payload), { subject: 'hello', secret: 's3cr3t' });
  assert.throws(() => Storage.decryptWith(oldKey, payload));
  assert.deepEqual(storage.decrypt(payload), { subject: 'hello', secret: 's3cr3t' });
  assert.equal(storage.db.prepare("SELECT value FROM instance_settings WHERE key='plain'").get().value, '{"x":1}');
  storage.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('06 staged restore applies at startup and quarantines corrupt packages', async () => {
  const { Storage } = require('../storage');
  const { run } = require('../snapshot');
  const restore = require('../snapshot-restore');
  const sourceDir = tmp(), liveDir = tmp(), stageDir = tmp();
  const source = new Storage(sourceDir);
  source.db.prepare("INSERT INTO users VALUES ('u1','owner@example.com','hash','owner',1,'t','t')").run();
  source.db.prepare("INSERT INTO mail_messages(id,user_id,payload,created_at) VALUES ('m1','u1',?,'t')")
    .run(source.encrypt({ subject: 'from backup' }));
  const id = 'manual-' + Date.now() + '-' + 'a'.repeat(24) + '.ihb';
  await run({ dir: stageDir, file: path.join(stageDir, id), key: source.key, source: source.dbPath });
  source.close();

  const live = new Storage(liveDir);
  fs.copyFileSync(path.join(sourceDir, 'inboxharbor.key'), path.join(liveDir, 'inboxharbor.key'));
  live.db.prepare("INSERT INTO users VALUES ('u2','other@example.com','hash','owner',1,'t','t')").run();
  live.close();

  restore.stagePendingRestore(liveDir, path.join(stageDir, id), id, 'u2');
  assert.equal(restore.pendingState(liveDir).restartRequired, true);
  const applied = restore.applyPendingSnapshotRestore(liveDir);
  assert.equal(applied.applied, true);
  assert.equal(restore.pendingState(liveDir), null);
  const after = new Storage(liveDir);
  assert.deepEqual(after.db.prepare('SELECT email FROM users').all().map(r => r.email), ['owner@example.com']);
  assert.equal(after.decrypt(after.db.prepare("SELECT payload FROM mail_messages WHERE id='m1'").get().payload).subject, 'from backup');
  after.close();

  // Corrupt staged package: quarantined, live database untouched.
  restore.stagePendingRestore(liveDir, path.join(stageDir, id), id, 'u2');
  fs.appendFileSync(path.join(liveDir, restore.PACKAGE), 'tamper');
  const quarantined = restore.applyPendingSnapshotRestore(liveDir);
  assert.equal(quarantined.applied, false);
  assert.equal(quarantined.quarantined, true);
  assert.equal(restore.pendingState(liveDir), null);
  assert.ok(fs.readdirSync(liveDir).some(f => f.includes('.failed-')));
  const still = new Storage(liveDir);
  assert.equal(still.db.prepare('SELECT count(*) n FROM users').get().n, 1);
  still.close();
  for (const d of [sourceDir, liveDir, stageDir]) fs.rmSync(d, { recursive: true, force: true });
});

test('19 settings meta shape and connector source resolution', () => {
  const { meta } = require('../settings-meta');
  assert.deepEqual(meta({ source: 'default', defaults: { a: 1 } }),
    { source: 'default', defaults: { a: 1 }, updatedAt: null, effectiveAt: null, effect: 'immediate' });
  const saved = meta({ source: 'site', defaults: {}, updatedAt: '2026-12-16T00:00:00.000Z' });
  assert.equal(saved.effectiveAt, '2026-12-16T00:00:00.000Z');
  assert.throws(() => meta({ source: 'guess' }), /Unknown settings source/);

  const { toPublicConnectorConfig, updateStoredConnectorConfig } = require('../connector-config');
  const effective = { microsoftClientId: '', googleClientId: '', googleClientSecret: '', publicBaseUrl: 'http://localhost:5555' };
  assert.equal(toPublicConnectorConfig(effective, {}, {}).meta.source, 'default');
  assert.equal(toPublicConnectorConfig(effective, { GOOGLE_CLIENT_ID: 'x' }, {}).meta.source, 'environment');
  assert.equal(toPublicConnectorConfig(effective, {}, { googleClientId: 'y' }).meta.source, 'site');
  assert.equal(toPublicConnectorConfig(effective, { GOOGLE_CLIENT_ID: 'x' }, { googleClientId: 'y' }).meta.source, 'mixed');
  const stored = updateStoredConnectorConfig({}, { publicBaseUrl: 'https://mail.example.com' });
  assert.ok(stored._updatedAt);
  assert.equal(toPublicConnectorConfig(effective, {}, stored).meta.updatedAt, stored._updatedAt);
});

test('08 credentials script never prints the admin token by default', () => {
  const env = { ...process.env, INBOXHARBOR_ADMIN_TOKEN: 'super-secret-token-value', DATA_DIR: tmp() };
  const out = execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'credentials.js')],
    { env, encoding: 'utf8' });
  assert.ok(!out.includes('super-secret-token-value'));
  assert.match(out, /不显示/);
  const revealed = execFileSync(process.execPath,
    [path.join(__dirname, '..', 'scripts', 'credentials.js'), '--reveal'], { env, encoding: 'utf8' });
  assert.ok(revealed.includes('super-secret-token-value'));
});

test('batch C HTTP surface: meta, rotation, remote restore, tasks', async t => {
  const dir = tmp();
  process.env.DATA_DIR = dir;
  process.env.INBOXHARBOR_ADMIN_TOKEN = 'batch-c-test-token';
  delete process.env.INBOXHARBOR_MASTER_KEY;
  const { app, __auth, __storage, closeStorage } = require('../server');
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  t.after(async () => { await new Promise(r => server.close(r)); closeStorage(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const pass = 'strong test password';
  const owner = await __auth.bootstrapOwner('owner@example.com', pass);
  const mine = 'inboxharbor_session=' + __auth.createSession(owner);
  await __auth.acceptInvitation(__auth.createInvitation(owner, 'member@example.com', 'user'), 'member@example.com', pass);
  const member = 'inboxharbor_session=' + __auth.createSession(
    __auth.db.prepare("SELECT * FROM users WHERE email='member@example.com'").get());
  async function call(cookie, method, suffix, data, status = 200) {
    const res = await fetch(base + suffix, {
      method, headers: { cookie, origin: base, 'content-type': 'application/json', connection: 'close' },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    assert.equal(res.status, status, method + ' ' + suffix);
    return res.json().catch(() => ({}));
  }
  const assertMeta = (body, label) => {
    const m = body.meta || body.policy?.meta || body.configuration?.meta;
    assert.ok(m, label + ' meta present');
    assert.ok(['default', 'site', 'environment', 'mixed', 'unset'].includes(m.source), label + ' source');
    assert.ok('defaults' in m && 'updatedAt' in m && 'effectiveAt' in m, label + ' fields');
    assert.ok(['immediate', 'next-cycle', 'scheduled', 'restart'].includes(m.effect), label + ' effect');
  };
  assertMeta(await call(mine, 'GET', '/api/v1/system/features'), 'features');
  assertMeta(await call(mine, 'GET', '/api/v1/system/sync'), 'sync');
  assertMeta(await call(mine, 'GET', '/api/v1/system/backups'), 'backups');
  assertMeta(await call(mine, 'GET', '/api/v1/system/backups/webdav'), 'webdav');
  assertMeta(await call(mine, 'GET', '/api/v1/connectors'), 'connectors');
  assertMeta(await call(mine, 'GET', '/api/v1/imap-servers'), 'imap-servers');
  assertMeta(await call(mine, 'GET', '/api/v1/legal-settings'), 'legal');
  assertMeta(await call(mine, 'GET', '/api/v1/system/push-services'), 'push-services');
  assertMeta(await call(mine, 'GET', '/api/v1/quota-groups'), 'quota-groups');
  assertMeta(await call(mine, 'GET', '/api/v1/system/retention'), 'retention');
  assertMeta(await call(mine, 'GET', '/api/auth/settings/public-registration'), 'registration');
  const branding = await call(mine, 'GET', '/api/v1/branding');
  assertMeta(branding.fields.siteName, 'branding.siteName');
  assert.equal(branding.fields.siteName.defaults.siteName, 'InboxHarbor');
  const notice = await call(mine, 'GET', '/api/v1/notice');
  assertMeta(notice, 'notice');

  // Master key: state, wrong password, rotation with pre-backup.
  const keyState = await call(mine, 'GET', '/api/v1/system/master-key');
  assert.equal(keyState.source, 'file');
  assert.equal(keyState.rotatable, true);
  await call(member, 'GET', '/api/v1/system/master-key', undefined, 403);
  await call(mine, 'POST', '/api/v1/system/master-key/rotate',
    { confirm: true, currentPassword: 'wrong password here' }, 403);
  const oldKeyBytes = fs.readFileSync(path.join(dir, 'inboxharbor.key'));
  const rotated = await call(mine, 'POST', '/api/v1/system/master-key/rotate',
    { confirm: true, currentPassword: pass });
  assert.ok(rotated.rows >= 1);
  assert.ok(rotated.backupId);
  assert.notDeepEqual(fs.readFileSync(path.join(dir, 'inboxharbor.key')), oldKeyBytes);
  assert.equal((await call(mine, 'GET', '/api/v1/system/master-key')).lastRotation.rows, rotated.rows);

  // WebDAV remote list/download/restore with the transport stubbed.
  const backup = await call(mine, 'POST', '/api/v1/system/backups', {});
  await call(mine, 'PUT', '/api/v1/system/backups/webdav',
    { url: 'https://dav.example.com/archive/', username: 'owner', password: 'dav-secret', automatic: false });
  const dav = require('../backup-dav');
  const realList = dav.listRemote, realDownload = dav.downloadRemote;
  dav.listRemote = async () => [{ id: backup.id, bytes: 1, created: Date.now(), modifiedAt: null }];
  dav.downloadRemote = async (settings, id, dest) => {
    if (!fs.existsSync(dest)) fs.copyFileSync(path.join(dir, 'online-backups', backup.id), dest);
    return { id, bytes: fs.statSync(dest).size, sha256: 'x' };
  };
  try {
    const remote = await call(mine, 'GET', '/api/v1/system/backups/webdav/remote');
    assert.deepEqual(remote.items.map(i => i.id), [backup.id]);
    await call(member, 'GET', '/api/v1/system/backups/webdav/remote', undefined, 403);
    const downloaded = await call(mine, 'POST',
      '/api/v1/system/backups/webdav/remote/' + backup.id + '/download', {});
    assert.equal(downloaded.summary.users, 2);
    const staged = await call(mine, 'POST',
      '/api/v1/system/backups/webdav/remote/' + backup.id + '/restore',
      { confirm: true, currentPassword: pass });
    assert.equal(staged.staged, true);
    assert.equal(staged.restartRequired, true);
    assert.ok(staged.preRestoreBackupId);
    assert.equal((await call(mine, 'GET', '/api/v1/system/backups/restore/pending')).pending.id, backup.id);
    assert.equal((await call(mine, 'DELETE', '/api/v1/system/backups/restore/pending')).cancelled, true);
    assert.equal((await call(mine, 'GET', '/api/v1/system/backups/restore/pending')).pending, null);
  } finally { dav.listRemote = realList; dav.downloadRemote = realDownload; }

  // Unified tasks: seeded failures, desensitization, manual retry.
  const db = __storage.db;
  db.prepare("INSERT INTO mail_messages(id,user_id,payload,created_at) VALUES ('tm',?,?,'t')")
    .run(owner.id, __storage.encrypt({ subject: 'TOP SECRET SUBJECT', sender: 'hidden@example.com' }));
  db.prepare("INSERT INTO notification_channels(id,user_id,type,payload,created_at,updated_at) VALUES ('tc',?,'telegram',?,'t','t')")
    .run(owner.id, __storage.encrypt({ enabled: false, config: { token: 'CHANNEL-SECRET' } }));
  db.prepare("INSERT INTO notification_deliveries(user_id,channel_id,message_id,status,created_at) VALUES (?,?,?,?, 't')")
    .run(owner.id, 'tc', 'tm', JSON.stringify({ state: 'failed', attempts: 3, error: 'network timeout for hidden@example.com' }));
  db.prepare("INSERT INTO mail_accounts(id,user_id,provider,address,payload,created_at,updated_at) VALUES ('ta',?,'imap','hidden@example.com',?,'t','t')")
    .run(owner.id, __storage.encrypt({ syncStatus: 'failed', syncFailures: 4, lastSyncError: '授权失效 hidden@example.com', password: 'ACCOUNT-SECRET' }));
  db.prepare("INSERT INTO scheduled_mail(id,user_id,due,state,payload) VALUES ('blocked1',?,?,'blocked',?)")
    .run(owner.id, Date.now(), __storage.encrypt({ values: { to: 'hidden@example.com' } }));
  db.prepare("INSERT INTO scheduled_mail(id,user_id,due,state,payload) VALUES ('uncertain1',?,?,'uncertain',?)")
    .run(owner.id, Date.now(), __storage.encrypt({ values: {} }));
  __auth.audit(owner, 'backup.auto.failed', 'instance', null, { stage: 'upload', code: 'NETWORK' });

  const { tasks, summary } = await call(mine, 'GET', '/api/v1/system/tasks');
  const serialized = JSON.stringify(tasks);
  for (const secret of ['TOP SECRET SUBJECT', 'hidden@example.com', 'CHANNEL-SECRET', 'ACCOUNT-SECRET'])
    assert.ok(!serialized.includes(secret), 'tasks leak ' + secret);
  assert.ok(summary.total >= 5 && summary.retryable >= 3);
  const byKind = Object.fromEntries(tasks.map(t => [t.kind + ':' + t.state, t]));
  assert.equal(byKind['notification:failed'].detail.exhausted, true);
  assert.equal(byKind['sync:failed'].detail.failure, 'authorization');
  assert.equal(byKind['scheduled-mail:uncertain'].retryable, false);
  await call(member, 'GET', '/api/v1/system/tasks', undefined, 403);
  await call(mine, 'POST', '/api/v1/system/tasks/' + encodeURIComponent(byKind['scheduled-mail:uncertain'].id) + '/retry', {}, 409);
  const outboxRetry = await call(mine, 'POST',
    '/api/v1/system/tasks/' + encodeURIComponent(byKind['scheduled-mail:blocked'].id) + '/retry', {});
  assert.equal(outboxRetry.result.state, 'pending');
  assert.equal(db.prepare("SELECT state FROM scheduled_mail WHERE id='blocked1'").get().state, 'pending');
  const deliveryRetry = await call(mine, 'POST',
    '/api/v1/system/tasks/' + encodeURIComponent(byKind['notification:failed'].id) + '/retry', {});
  assert.ok(deliveryRetry.success);
  const status = JSON.parse(db.prepare("SELECT status FROM notification_deliveries WHERE channel_id='tc'").get().status);
  assert.equal(status.priorAttempts, 3);
  const backupRetry = await call(mine, 'POST',
    '/api/v1/system/tasks/' + encodeURIComponent(tasks.find(t => t.kind === 'backup').id) + '/retry', {});
  assert.ok(backupRetry.result.backupId);
  await call(mine, 'POST', '/api/v1/system/tasks/nope%3A1/retry', {}, 404);
});

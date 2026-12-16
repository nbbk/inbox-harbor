'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {randomBytes} = require('node:crypto');
const {execFileSync} = require('node:child_process');
const {once} = require('node:events');

function version(db) {
  return db.prepare('SELECT max(version) v FROM schema_migrations').get().v;
}

async function seed() {
  const {Storage} = require('/historical/storage');
  const {AuthService} = require('/historical/auth');
  const {UserRepository} = require('/historical/repository');
  const storage = new Storage(process.env.DATA_DIR);
  try {
    assert.equal(version(storage.db), 8);
    const auth = new AuthService(storage);
    const people = [];
    let owner;
    for (const name of ['owner','member']) {
      const email = name + '@example.invalid';
      const password = randomBytes(24).toString('hex') + 'Aa1!';
      const user = owner
        ? await auth.acceptInvitation(auth.createInvitation(owner,email),email,password)
        : await auth.bootstrapOwner(email,password);
      owner ||= user;
      const repo = new UserRepository(storage,user.id);
      const address = name + '-box@example.invalid';
      const account = repo.insert('accounts', {
        username:address, provider:'google', status:'pending', syncEnabled:false
      }, {address,provider:'google'});
      const message = repo.insert('messages', {
        account:address, subject:name, content:'historical body ' + name,
        direction:'received', sender:'sender@example.invalid', receivedAt:new Date().toISOString()
      }, {account_id:account});
      const channel = repo.insert('channels',{enabled:false,type:'webhook'},{type:'webhook'});
      for (const state of ['delivered','pending']) {
        repo.insert('deliveries',{}, {
          channel_id:channel, message_id:message, status:JSON.stringify({state})
        });
      }
      people.push({id:user.id,email,password,address,account,message,name});
    }
    assert.equal(storage.db.prepare('SELECT count(*) n FROM notification_deliveries').get().n,4);
    return people;
  } finally {
    storage.close();
  }
}

async function verify(people, first) {
  const api = require('../server');
  const {UserRepository} = require('../repository');
  const server = api.app.listen(0,'127.0.0.1');
  try {
    await once(server,'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    const db = api.__storage.db;
    assert.equal(version(db),10);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    for (const {id,email,password,address,account,message,name} of people) {
      const rows = db.prepare('SELECT status FROM notification_deliveries WHERE user_id=? AND message_id=?').all(id,message);
      assert.equal(rows.length,1);
      assert.equal(JSON.parse(rows[0].status).state,'delivered');
      const repo = new UserRepository(api.__storage,id);
      assert.equal(repo.get('messages',message).payload.content,'historical body ' + name);
      let cookie = '';
      async function call(path,body) {
        const response = await fetch(base + '/api/' + path, {
          method:body ? 'POST' : 'GET', headers:{cookie,origin:base,'content-type':'application/json'},
          body:JSON.stringify(body), redirect:'error', signal:AbortSignal.timeout(10000)
        });
        assert.equal(response.status,200,path);
        if (path === 'auth/login') cookie = response.headers.get('set-cookie').split(';')[0];
        return response.json();
      }
      await call('auth/login',{email,password});
      assert.equal((await call('auth/me')).user.id,id);
      assert.deepEqual((await call('accounts')).accounts.map(a=>a.username),[address]);
      assert.deepEqual((await call('mails?direction=received')).mails.map(m=>m.subject),[name]);
      const drafts = 'v1/drafts';
      if (first) await call(drafts,{accountId:account,subject:name,body:'new draft'});
      assert.deepEqual((await call(drafts)).items.map(d=>d.subject),[name]);
    }
  } finally {
    await new Promise(done=>api.shutdown(server,done));
  }
}

async function run() {
  assert.equal(process.env.IH_HISTORICAL_DRILL,'isolated');
  if (['upgrade','restart'].includes(process.argv[2])) {
    return verify(JSON.parse(fs.readFileSync(0,'utf8')),process.argv[2]==='upgrade');
  }
  process.env.DATA_DIR = fs.mkdtempSync('/tmp/ih-historical-');
  process.env.INBOXHARBOR_MASTER_KEY = randomBytes(32).toString('hex');
  process.env.INBOXHARBOR_ADMIN_TOKEN = randomBytes(32).toString('hex');
  const people = await seed();
  for (const stage of ['upgrade','restart']) {
    execFileSync(process.execPath,[__filename,stage],{
      input:JSON.stringify(people),stdio:['pipe','inherit','inherit'],timeout:45000
    });
  }
  console.log('Historical schema 8 to 10, delivery deduplication, two tenant logins, mail and draft restart passed');
}
run().catch(error=>{console.error(error.message);process.exit(1);});

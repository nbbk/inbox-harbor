'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const {execFileSync, spawnSync} = require('node:child_process');
const live = 'http://127.0.0.1:5555';
const before = 'before@example.invalid';
const after = 'after@example.invalid';

async function request(base, path, cookie, body, status = 200) {
  // Synchronous Docker operations can leave stale pooled sockets across recreations.
  const headers = {connection:'close', origin: base, 'content-type': 'application/json'};
  if (cookie) headers.cookie = cookie;
  if (path === '/auth/bootstrap') headers.authorization = 'Bearer ' + process.env.INBOXHARBOR_ADMIN_TOKEN;
  const response = await fetch(base + '/api' + path, {
    headers, method: body ? 'POST' : 'GET', body: JSON.stringify(body),
    redirect: 'error', signal: AbortSignal.timeout(10000)
  }).catch(error => {
    throw new Error(path + ' transport failure: ' + (error.cause?.code || error.name));
  });
  assert.equal(response.status, status, path + ' HTTP ' + response.status);
  return response;
}

async function login(base, owner) {
  const response = await request(base, '/auth/login', null, owner);
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie?.startsWith('inboxharbor_session='));
  return cookie;
}

async function check(base, cookie, owner, expected) {
  const me = await (await request(base, '/auth/me', cookie)).json();
  assert.equal(me.user.email, owner.email);
  const data = await (await request(base, '/accounts', cookie)).json();
  assert.deepEqual(data.accounts.map(a => a.username).sort(), [...expected].sort());
}

async function seed() {
  const owner = {email:'owner@example.invalid', password:crypto.randomBytes(24).toString('hex') + 'Aa1!'};
  await request(live, '/auth/bootstrap', null, owner);
  const cookie = await login(live, owner);
  await request(live, '/accounts/add', cookie, {username:before, provider:'google'});
  await check(live, cookie, owner, [before]);
  return {owner, cookie};
}

async function advance({owner, cookie}) {
  await request(live, '/accounts/add', cookie, {username:after, provider:'google'});
  await check(live, cookie, owner, [before, after]);
}

async function verify({owner, cookie}, container, image, backup) {
  await check(live, cookie, owner, [before, after]);
  const archive = execFileSync('docker', ['exec', container, 'cat', '/data/online-backups/' + backup],
    {maxBuffer:16*1024*1024}).toString('base64');
  execFileSync('docker', ['run','--rm','-i','--network=none','--read-only','--no-healthcheck',
    '--tmpfs','/tmp:rw,nosuid,nodev,size=256m,mode=1777','-e','IH_RESTORE_DRILL=isolated',
    '-e','INBOXHARBOR_MASTER_KEY','-e','INBOXHARBOR_ADMIN_TOKEN','-e','DATA_DIR=/tmp/restored',
    image,'node','scripts/restore-login-drill.js'],
    {input:JSON.stringify({owner,cookie,archive}),stdio:['pipe','inherit','inherit'],timeout:60000});
}

async function isolated() {
  assert.equal(process.env.IH_RESTORE_DRILL, 'isolated');
  const target = process.env.DATA_DIR;
  assert.equal(target, '/tmp/restored');
  const {owner,cookie,archive} = JSON.parse(fs.readFileSync(0,'utf8'));
  const file = '/tmp/source.ihb';
  fs.writeFileSync(file, Buffer.from(archive,'base64'), {flag:'wx', mode:0o600});
  function restore(dir, key, expected) {
    const result = spawnSync(process.execPath, ['snapshot.js',file,dir], {
      env:{...process.env, INBOXHARBOR_MASTER_KEY:key}, stdio:'ignore', timeout:12000
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected, 'restore CLI ' + dir);
  }
  restore(target, crypto.randomBytes(32).toString('hex'), 1);
  assert.ok(!fs.existsSync(target));
  fs.mkdirSync('/tmp/existing');
  fs.writeFileSync('/tmp/existing/keep','untouched');
  restore('/tmp/existing', process.env.INBOXHARBOR_MASTER_KEY, 1);
  assert.deepEqual(fs.readdirSync('/tmp/existing'), ['keep']);
  assert.equal(fs.readFileSync('/tmp/existing/keep','utf8'), 'untouched');
  restore(target, process.env.INBOXHARBOR_MASTER_KEY, 0);
  const {app,shutdown} = require('../server');
  const server = app.listen(0,'127.0.0.1');
  try {
    await require('node:events').once(server,'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    await request(base, '/auth/me', cookie, undefined, 401);
    await check(base, await login(base, owner), owner, [before]);
    console.log('Restore CLI, wrong key, overwrite refusal, session reset, login and mailbox point-in-time passed');
  } finally {
    await new Promise(done => shutdown(server,done));
  }
}
if (require.main === module) isolated().catch(error => { console.error(error.message); process.exit(1); });

async function roundTrip({owner,cookie}, source, backup, docker) {
  const stage = fs.mkdtempSync(process.env.RUNNER_TEMP + '/ih-stage-');
  const volume = 'ih-recovered-' + crypto.randomUUID();
  const override = stage + '/volume.yaml';
  const base = (...args) => docker('compose','-f','compose.yaml',...args);
  const recovered = (...args) => base('-f',override,...args);
  const start = ['up','-d','--force-recreate','--no-build','--pull','never','--wait','--wait-timeout','100'];
  function inspect(compose, name) {
    const cid = compose('ps','-q','inboxharbor');
    assert.equal(docker('inspect','--format','{{.Image}}',cid),source.id);
    assert.equal(docker('inspect','--format','{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}',cid),name);
    assert.equal(docker('inspect','--format','{{.State.Health.Status}}',cid),'healthy');
    return cid;
  }
  assert.equal(inspect(base,'inboxharbor-data'),source.cid);
  base('stop','inboxharbor');
  docker('run','--rm','--network=none','--read-only','--no-healthcheck','--user','0',
    '-e','INBOXHARBOR_MASTER_KEY','--mount','type=volume,src=inboxharbor-data,dst=/archive,readonly',
    '--mount','type=bind,src='+stage+',dst=/stage',source.id,'node','snapshot.js',
    '/archive/online-backups/'+backup,'/stage/production-data');
  assert.equal(docker('volume','ls','-q','--filter','name=^'+volume+'$'),'');
  docker('volume','create',volume);
  const copy = () => docker('run','--rm','--network','none','--user','0','--entrypoint','sh',
    '--mount','type=volume,src='+volume+',dst=/target,volume-nocopy',
    '--mount','type=bind,src='+stage+'/production-data,dst=/source,readonly',source.id,
    '-ec','entries=$(ls -A /target); test -z "$entries" || exit 42; cp -a /source/. /target/; chown -R node:node /target; chmod 700 /target');
  copy();
  assert.throws(copy, error => error.status === 42);
  fs.writeFileSync(override, JSON.stringify({volumes:{'inboxharbor-data':{name:volume,external:true}}}),{flag:'wx',mode:0o600});
  recovered(...start);
  const cid = inspect(recovered,volume);
  for (const script of ['start-linux.sh','update-linux.sh']) {
    const result = spawnSync('sh',['scripts/'+script],{encoding:'utf8'});
    assert.equal(result.status,1);
    assert.match(result.stderr,/自定义数据挂载/);
    assert.equal(inspect(recovered,volume),cid);
  }
  await request(live,'/auth/me',cookie,undefined,401);
  const fresh = await login(live,owner);
  await check(live,fresh,owner,[before]);
  const extra = 'recovered-only@example.invalid';
  await request(live,'/accounts/add',fresh,{username:extra,provider:'google'});
  recovered(...start);
  assert.notEqual(inspect(recovered,volume),cid);
  await check(live,fresh,owner,[before,extra]);
  recovered('stop','inboxharbor');
  base(...start);
  inspect(base,'inboxharbor-data');
  await request(live,'/auth/me',fresh,undefined,401);
  await check(live,cookie,owner,[before,after]);
  console.log('Independent volume restore, overwrite refusal, session isolation, recreation and original volume rollback passed');
}

module.exports = {seed,advance,verify,roundTrip};

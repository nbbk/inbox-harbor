const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {restore}=require('../snapshot');
const {DatabaseSync}=require('node:sqlite');
test('Owner encrypted snapshot, history, role boundaries, restore and rotation',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ih-backups-'));
  process.env.DATA_DIR=dir;process.env.INBOXHARBOR_ADMIN_TOKEN='backups-test-token';
  const {app,__auth,__storage,closeStorage,__backups}=require('../server');
  const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
  t.after(async()=>{await new Promise(r=>server.close(r));closeStorage();fs.rmSync(dir,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+server.address().port;
  const pass='strong test password',owner=await __auth.bootstrapOwner('owner@example.com',pass);
  const session=u=>'inboxharbor_session='+__auth.createSession(u),mine=session(owner),others=[];
  async function call(cookie,method='GET',suffix='',data,status=200){
    const res=await fetch(base+'/api/v1/system/backups'+suffix,{method,headers:{cookie,origin:base,'content-type':'application/json',connection:'close'},body:JSON.stringify(data)});
    assert.equal(res.status,status,method+' '+suffix);return res;
  }
  const get=async()=> (await call(mine)).json();
  assert.equal((await get()).settings.intervalHours,0);
  assert.equal((await get()).schedule.nextAt,null);
  __auth.createInvitation(owner,'unused@example.com','user');
  __auth.setSetting('backup_schedule','{"intervalHours":0,"keep":3}');
  __storage.db.prepare("INSERT INTO mail_messages(id,user_id,payload,created_at) VALUES ('m',?,?,datetime('now'))").run(owner.id,__storage.encrypt({subject:'test'}));
  __storage.db.prepare("INSERT INTO share_links(id,user_id,mail_id,token_hash,payload,expires_at,created_at) VALUES ('s',?,'m','token',?,datetime('now','+1 hour'),datetime('now'))").run(owner.id,__storage.encrypt({}));
  const totpKey='user:'+owner.id+':totp',secret=Buffer.alloc(20,73).toString('base64');
  const cipher=__storage.encrypt({id:owner.id,secret,last:123});
  __auth.setSetting(totpKey,cipher);
  for(const state of ['pending','sending','uncertain'])
    __storage.db.prepare('INSERT INTO scheduled_mail(id,user_id,due,state,payload) VALUES (?,?,?,?,?)')
      .run(state,owner.id,Date.now()+86400000,state,__storage.encrypt({}));
  const {id}=await (await call(mine,'POST','',{})).json();
  __auth.setSetting(totpKey,__storage.encrypt({id:owner.id,secret:Buffer.alloc(20,42).toString('base64'),last:123}));
  const prefix='/'+id;
  for(const role of ['admin','user']){
    const email=role+'@example.com';
    await __auth.acceptInvitation(__auth.createInvitation(owner,email,role),email,pass);
    others.push(session(__auth.db.prepare('SELECT * FROM users WHERE email=?').get(email)));
  }
  const {summary}=await (await call(mine,'POST',prefix+'/verify',{})).json();
  assert.deepEqual([summary.users,summary.accounts,summary.messages],[1,0,1]);
  const preview=await (await call(mine,'POST',prefix+'/preview',{})).json();
  const {current,restored}=preview;
  assert.equal(preview.ownerCheck,'changed');
  for(const source of [current,preview.summary,restored])assert.deepEqual([source.totp,source.ownerTotp],[1,1]);
  assert.deepEqual([current.scheduled,preview.summary.scheduled,restored.scheduled,restored.uncertain],[2,2,0,3]);
  for(const value of [secret,cipher,totpKey,owner.id])assert.ok(!JSON.stringify(preview).includes(value));
  assert.notEqual(__auth.setting(totpKey),cipher);
  __auth.setSetting(totpKey,__storage.encrypt({id:owner.id,secret,last:999}));
  assert.equal((await (await call(mine,'POST',prefix+'/preview',{})).json()).ownerCheck,'same');
  __storage.db.prepare('DELETE FROM instance_settings WHERE key=?').run(totpKey);
  assert.equal((await (await call(mine,'POST',prefix+'/preview',{})).json()).ownerCheck,'changed');
  assert.equal(__auth.setting(totpKey),null);
  assert.deepEqual([current.users,current.accounts,current.messages],[3,0,1]);
  assert.equal(restored.users,1);
  assert.equal(restored.owners,1);
  for(const field of ['sessions','invitations','shares','codes','schedules']){
    assert.ok(preview.summary[field]>0);
    assert.ok(current[field]>0);
    assert.equal(restored[field],0);
  }
  assert.equal(__storage.db.prepare('SELECT count(*) n FROM users').get().n,3);
  assert.deepEqual((await get()).items.map(x=>x.id),[id]);
  assert.ok(!JSON.stringify(preview).includes('owner@example.com'));
  const bytes=Buffer.from(await (await call(mine,'GET',prefix+'/download')).arrayBuffer());
  assert.equal(bytes.length,(await get()).items[0].bytes);
  for(const value of ['SQLite format 3','owner@example.com',__storage.key])assert.equal(bytes.includes(value),false);
  const settings={intervalHours:24,keep:1};
  for(const cookie of others){
    await call(cookie,'GET','',undefined,403);
    await call(cookie,'PUT','',settings,403);
    await call(cookie,'POST','',{},403);
    await call(cookie,'POST',prefix+'/preview',{},403);
    await call(cookie,'POST',prefix+'/verify',{},403);
    await call(cookie,'GET',prefix+'/download',undefined,403);
  }
  const dav=require('../backup-dav');
  const data={url:'https://dav.example.com/archive/',username:'owner',password:'test-dav-secret',automatic:true};
  for(const cookie of others){
    for(const method of ['GET','PUT','DELETE'])await call(cookie,method,'/webdav',method==='PUT'?data:undefined,403);
    await call(cookie,'POST',prefix+'/upload',{},403);
  }
  const status=async()=> (await call(mine,'GET','/webdav')).json();
  await call(mine,'PUT','/webdav',{...data,url:'http://dav.example.com/'},400);
  await call(mine,'PUT','/webdav',data);
  assert.ok(!__auth.setting('backup_dav').includes(data.password));
  assert.equal((await status()).password,undefined);
  const {Readable,Writable}=require('node:stream');
  const filePath=path.join(dir,'online-backups',id);
  let payload,code=201,corrupt=false;
  const requests=[];
  function request(options,reply){
    requests.push(options);
    const chunks=[];
    const req=new Writable({
      write(chunk,encoding,done){chunks.push(chunk);done();},
      final(done){
        if(options.method==='PUT'&&code!==412)payload=Buffer.concat(chunks);
        const res=Readable.from(options.method==='PUT'?[]:[corrupt?Buffer.alloc(payload.length):payload]);
        res.statusCode=options.method==='PUT'?code:200;reply(res);done();
      }
    });
    req.setTimeout=()=>{};return req;
  }
  const perform=(settings,file,id)=>dav.transfer(settings,file,id,async()=>['8.8.8.8'],request);
  await assert.rejects(dav.transfer(data,filePath,id,async()=>['8.8.8.8','127.0.0.1'],request));
  assert.equal(requests.length,0);
  await perform(data,filePath,id);
  assert.deepEqual(payload,bytes);
  assert.equal(requests[0].hostname,'8.8.8.8');
  assert.equal(requests[0].servername,'dav.example.com');
  assert.equal(requests[0].headers.Host,'dav.example.com');
  assert.equal(requests[0].path,'/archive/'+id);
  assert.equal(requests[0].headers['If-None-Match'],'*');
  code=302;await assert.rejects(perform(data,filePath,id));assert.equal(requests.length,3);
  code=201;corrupt=true;await assert.rejects(perform(data,filePath,id));corrupt=false;
  function early(options,reply){
    if(options.method==='GET')return request(options,reply);
    const req=new Writable({write(chunk,encoding,done){
      const res=Readable.from([]);
      res.statusCode=412;
      reply(res);
      done(Error('peer closed before upload finished'));
    }});
    req.setTimeout=()=>{};
    return req;
  }
  const earlyRetry=()=>dav.transfer(data,filePath,id,async()=>['8.8.8.8'],early);
  await earlyRetry();
  corrupt=true;
  await assert.rejects(earlyRetry());
  corrupt=false;
  code=412;
  await perform(data,filePath,id);
  corrupt=true;
  await assert.rejects(perform(data,filePath,id));
  corrupt=false;code=201;
  const original=dav.transfer;
  t.mock.method(dav,'transfer',(settings,file,name)=>original(settings,file,name,async()=>['8.8.8.8'],request));
  await call(mine,'POST',prefix+'/upload',{});
  assert.equal((await status()).last.ok,true);
  assert.deepEqual(payload,bytes);
  await call(mine,'PUT','',{...settings,keep:0},400);
  const before=await get();
  assert.equal(before.policy.source,'site');
  assert.equal(before.policy.revision,0);
  assert.deepEqual(before.settings,{intervalHours:0,keep:3});
  const put=(revision,action,extra={},status=200)=>call(mine,'PUT','',{revision,action,...extra},status);
  await call(mine,'PUT','',settings,409);
  await put(0,'save',settings);
  await put(0,'save',{...settings,keep:9},409);
  const saved=await get();
  assert.deepEqual(saved.policy.previous,before.settings);
  assert.equal(saved.policy.revision,1);
  await put(1,'save',settings);
  assert.deepEqual((await get()).policy,saved.policy);
  await put(1,'reset');
  const reset=await get();
  assert.deepEqual(reset.settings,{intervalHours:0,keep:7});
  assert.equal(reset.schedule.nextAt,null);
  await put(2,'reset');
  assert.deepEqual((await get()).policy,reset.policy);
  await put(1,'undo',{},409);
  await put(2,'undo');
  const restoredPlan=await get();
  assert.equal(restoredPlan.policy.revision,3);
  assert.equal(restoredPlan.policy.previous,null);
  await put(3,'undo',{},409);
  assert.equal(__storage.db.prepare("SELECT count(*) n FROM audit_events WHERE action='backup.schedule'").get().n,3);
  assert.deepEqual((await get()).settings,settings);
  const folder=path.join(dir,'online-backups'),file=path.join(folder,id);
  await __backups.tick();
  const auto=(await get()).items.find(x=>x.id.startsWith('auto-')).id;
  assert.equal((await status()).last.id,auto);
  const dry=await (await call(mine,'POST','/'+auto+'/preview',{})).json();
  assert.equal(dry.summary.dav,1);assert.equal(dry.restored.dav,0);
  corrupt=true;
  fs.renameSync(path.join(folder,auto),path.join(folder,auto.replace(/\d{13}/,'1000000000000')));
  await __backups.tick();
  assert.equal((await get()).items.length,2);
  assert.equal((await status()).last.ok,false);
  const failed=(await status()).last;
  const failure=(await get()).failures[0];
  assert.equal(failure.stage,'upload');
  assert.equal(failure.code,'DAV');
  assert.ok(fs.existsSync(path.join(folder,failed.id)));
  const plan=(await get()).schedule;
  assert.equal(plan.remote,'pending');
  assert.equal(plan.lastAt,Number(failed.id.split('-')[1]));
  assert.equal(plan.nextAt,plan.lastAt+86400000);
  assert.ok(plan.uploadAt>=failed.at+900000);
  assert.ok(!JSON.stringify(plan).includes(data.username));
  const beforeRetry=requests.length;
  await __backups.tick();
  assert.equal(requests.length,beforeRetry);
  let now=plan.uploadAt-1;
  const clock=t.mock.method(Date,'now',()=>now);
  try{
    await __backups.tick();
    assert.equal(requests.length,beforeRetry);
    now=plan.uploadAt;
    code=412;corrupt=false;
    await __backups.tick();
    assert.equal(requests.length,beforeRetry+2);
    assert.equal(requests.at(-1).path,'/archive/'+failed.id);
    assert.equal((await status()).last.ok,true);
    assert.equal((await status()).last.id,failed.id);
    const verified=(await get()).schedule;
    assert.equal(verified.remote,'verified');
    assert.equal(verified.verifiedAt,now);
    assert.equal(verified.uploadAt,null);
    assert.equal((await get()).items.length,2);
    await __backups.tick();
    assert.equal(requests.length,beforeRetry+2);
  }finally{clock.mock.restore();code=201;}
  await call(mine,'DELETE','/webdav');
  const removed=await status();
  assert.equal(removed.configured,false);
  assert.equal(removed.meta.source,'unset');
  const target=path.join(dir,'restore');
  await assert.rejects(restore(file,dir,__storage.key));
  await assert.rejects(restore(file,target,Buffer.alloc(32,123)));
  assert.equal(fs.existsSync(target),false);
  const rename=t.mock.method(fs,'renameSync',(src,dst)=>{
    assert.equal(fs.existsSync(dst),false);
    assert.equal(path.dirname(src),target);
    throw Error('interrupt before publish');
  });
  await assert.rejects(restore(file,target,__storage.key),/interrupt before publish/);
  rename.mock.restore();
  assert.equal(fs.existsSync(target),false);
  await restore(file,target,__storage.key);
  const db=new DatabaseSync(path.join(target,'inboxharbor.db'),{readOnly:true});
  try{
    assert.equal(db.prepare('SELECT count(*) n FROM users').get().n,1);
    assert.equal(db.prepare('SELECT value FROM instance_settings WHERE key=?').get(totpKey).value,cipher);
    assert.equal(db.prepare("SELECT count(*) n FROM scheduled_mail WHERE state='uncertain'").get().n,3);
    for(const table of ['sessions','invitations','share_links','recovery_codes']){
      assert.equal(db.prepare('SELECT count(*) n FROM '+table).get().n,0);
      assert.ok(__storage.db.prepare('SELECT count(*) n FROM '+table).get().n>0);
    }
    assert.equal(db.prepare("SELECT value FROM instance_settings WHERE key='backup_schedule'").get(),undefined);
  }finally{db.close();}
  const changed=Buffer.from(bytes);changed[50]^=1;
  const badHeader=Buffer.from(bytes);badHeader[0]^=1;
  const tag=Buffer.from(bytes);tag[tag.length-1]^=1;
  for(const [corruptBytes,code] of [[changed,'AUTH'],[badHeader,'FORMAT'],[tag,'AUTH'],[bytes.subarray(0,40),'FORMAT']]){
    fs.writeFileSync(file,corruptBytes);
    const result=await (await call(mine,'POST',prefix+'/verify',{},500)).json();
    assert.equal(result.stage,'verify');
    assert.equal(result.code,code);
    const error=await (await call(mine,'POST',prefix+'/preview',{},500)).json();
    assert.equal(error.code,code);
    const state=await get();
    assert.equal(state.busy,false);
    assert.equal(state.failures[0].code,code);
    for(const secret of [dir,'owner@example.com',__storage.key.toString('hex'),id]){
      assert.ok(!JSON.stringify([result,error,state.failures]).includes(secret));
    }
    assert.deepEqual(fs.readFileSync(file),corruptBytes);
    assert.ok(!fs.readdirSync(folder).some(n=>n.startsWith('.stage-')));
  }
  assert.equal((await get()).failures.length,5);
  fs.writeFileSync(file,bytes);
  assert.deepEqual((await (await call(mine,'POST',prefix+'/verify',{})).json()).summary,summary);
  assert.equal((await get()).failures.length,5);

  // Keep the real SQLite source locked across all worker attempts. Use the
  // service method so session updates cannot interfere with the lock.
  const existing=fs.readdirSync(folder).sort();
  __storage.db.exec('BEGIN EXCLUSIVE');
  try{
    await assert.rejects(__backups.beforeUpgrade(owner),error=>{
      assert.equal(error.detail.stage,'snapshot');
      assert.equal(error.detail.code,'BUSY');
      return true;
    });
    assert.deepEqual(fs.readdirSync(folder).sort(),existing);
  }finally{__storage.db.exec('ROLLBACK');}
  assert.equal((await get()).busy,false);
  const recovered=await __backups.beforeUpgrade(owner);
  assert.equal(recovered.summary.users,3);
  await call(mine,'POST','/'+recovered.id+'/verify',{});
  assert.deepEqual(fs.readFileSync(file),bytes);
  __storage.db.exec("CREATE TEMP TRIGGER reject_success BEFORE INSERT ON audit_events WHEN NEW.action='backup.manual' BEGIN SELECT RAISE(ABORT,'private-audit-failure'); END");
  let warning;
  try{
    warning=await (await call(mine,'POST','',{},500)).json();
    assert.equal(warning.stage,'audit');
    assert.match(warning.publishedId,/^manual-/);
    assert.match(warning.message,/已生成并校验/);
    assert.ok(!JSON.stringify(warning).includes('private-audit-failure'));
  }finally{__storage.db.exec('DROP TRIGGER reject_success');}
  const afterWarning=await get();
  assert.equal(afterWarning.busy,false);
  assert.ok(afterWarning.items.some(x=>x.id===warning.publishedId));
  const retryManual=await (await call(mine,'POST','',{})).json();
  assert.deepEqual(fs.readFileSync(file),bytes);
  for(const [n,archive] of [id,recovered.id,warning.publishedId,retryManual.id].entries()){
    const restored=await restore(path.join(folder,archive),path.join(dir,'audit-restore-'+n),__storage.key);
    assert.equal(restored.owners,1);
    assert.equal(restored.sessions,0);
  }
});

test('backup errors allowlist only stage and safe reason',()=>{
  const {classify,describe}=require('../backup-diagnostics');
  for(const [input,code] of [[{errcode:5},'BUSY'],[{errcode:262},'BUSY'],[{code:'ENOSPC'},'SPACE'],[{code:'EROFS'},'ACCESS'],[{code:'EIO'},'IO'],[Error('private-path'),'UNKNOWN']]){
    assert.equal(classify(input,'snapshot'),code);
  }
  assert.deepEqual(describe('private-path','private-key'),describe('worker','UNKNOWN'));
});

test('snapshot progress stops repeated or regressing copies but lets advancing jobs continue',()=>{
  let now=0;
  const progress=require('../snapshot').progressGuard(()=>now);
  for(const remainingPages of [1000,900,800,700]){
    now+=9000;
    progress({remainingPages});
  }
  now+=9999;
  progress({remainingPages:1000});
  now++;
  assert.throws(()=>progress({remainingPages:700}),{code:'SQLITE_BUSY'});
});

test('multi-page online backups exclude pending transactions and preserve committed pairs', {timeout:30000}, async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ih-consistency-'));
  const {Storage}=require('../storage');
  const {run}=require('../snapshot');
  const storage=new Storage(dir);
  t.after(()=>{storage.close();fs.rmSync(dir,{recursive:true,force:true});});
  const db=storage.db;
  db.exec('CREATE TABLE pair_a(v INTEGER); CREATE TABLE pad(x BLOB); INSERT INTO pad VALUES(zeroblob(2097152)); CREATE TABLE pair_b(v INTEGER); INSERT INTO pair_a VALUES(1); INSERT INTO pair_b VALUES(1)');
  async function check(n){
    const file=path.join(dir,n+'.ihb'),target=path.join(dir,'restore-'+n);
    await run({dir,file,key:storage.key,source:storage.dbPath});
    await restore(file,target,storage.key);
    const copy=new DatabaseSync(path.join(target,'inboxharbor.db'),{readOnly:true});
    try{
      const row=copy.prepare('SELECT pair_a.v a,pair_b.v b FROM pair_a,pair_b').get();
      assert.deepEqual([row.a,row.b],[n,n]);
      assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    }finally{copy.close();}
  }
  db.exec('BEGIN IMMEDIATE; UPDATE pair_a SET v=2');
  await check(1);
  db.exec('UPDATE pair_b SET v=2; COMMIT');
  await check(2);
  assert.ok(!fs.readdirSync(dir).some(name=>name.startsWith('.stage-')));
});

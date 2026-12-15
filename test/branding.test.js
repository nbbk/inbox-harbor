const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { validateLogo, validateSiteName } = require('../branding');
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMZkAAAAASUVORK5CYII=';
test('branding accepts bounded raster data and rejects remote, SVG, fake and oversized content', () => {
  assert.equal(validateLogo(''), '');
  assert.equal(validateLogo(png), png);
  for (const value of [null, undefined, 'https://example.com/logo.png', 'data:image/svg+xml;base64,PHN2Zy8+', 'data:image/png;base64,PGh0bWw+', 'data:image/png;base64,' + Buffer.alloc(128*1024+1).toString('base64')]) assert.throws(() => validateLogo(value));
});
test('only owner changes branding; public endpoint survives restart and reset uses default', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ih-branding-'));
  process.env.DATA_DIR = dir; process.env.INBOXHARBOR_ADMIN_TOKEN = 'test-branding-token';
  const { app, __auth, closeStorage } = require('../server');
  const owner = await __auth.bootstrapOwner('brand-owner@example.com','branding safe password');
  const invite = __auth.createInvitation(owner, 'brand-admin@example.com', 'admin');
  await __auth.acceptInvitation(invite,'brand-admin@example.com','branding safe password');
  const server = app.listen(0,'127.0.0.1'); await new Promise(r=>server.once('listening',r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = (url, options={}) => fetch(base+url,{...options,headers:{'content-type':'application/json',connection:'close',...(options.headers||{})}});
  try {
    assert.equal((await (await call('/api/auth/branding')).json()).logoDataUrl,'');
    assert.equal((await call('/api/v1/branding',{method:'PUT',body:JSON.stringify({logoDataUrl:png})})).status,401);
    const login = async email => (await call('/api/auth/login',{method:'POST',body:JSON.stringify({email,password:'branding safe password'})})).headers.get('set-cookie').split(';')[0];
    const admin = await login('brand-admin@example.com'), cookie = await login('brand-owner@example.com');
    {
      const url='/api/v1/quota-groups',email='quota-user@example.com';
      await __auth.acceptInvitation(__auth.createInvitation(owner,email,'user'),email,'branding safe password');
      const user=__auth.db.prepare('SELECT * FROM users WHERE email=?').get(email);
      const member='inboxharbor_session='+__auth.createSession(user);
      {
        const path='/api/v1/site-help';
        const get=session=>call(path,{headers:{cookie:session}});
        const put=(session,data)=>call(path,{method:'PUT',headers:{cookie:session},body:JSON.stringify(data)});
        assert.equal((await call(path)).status,401);
        const help={revision:0,member:'用户帮助',owner:'owner-only-fixture'};
        for(const member of ['a'.repeat(4001),'bad\u202e',null])
          assert.equal((await put(cookie,{...help,member})).status,400);
        assert.equal((await put(cookie,help)).status,200);
        for(const session of [member,admin]){
          const response=await get(session);
          assert.match(response.headers.get('cache-control'),/no-store/);
          assert.deepEqual(await response.json(),{member:help.member});
          assert.equal((await put(session,{...help,revision:1,owner:'overwrite'})).status,403);
        }
        assert.equal((await put(cookie,{...help,owner:'stale'})).status,409);
        assert.deepEqual(await (await get(cookie)).json(),{...help,revision:1});
        assert.equal((await put(cookie,{revision:1,owner:'',member:''})).status,200);
        assert.deepEqual(await (await get(member)).json(),{member:''});
      }
      const read=session=>call(url,{headers:{cookie:session}});
      const put=(session,revision,groups)=>call(url,{method:'PUT',headers:{cookie:session},body:JSON.stringify({revision,groups})});
      const group={name:'标准组',accounts:0,notifications:0,members:[user.id]};
      assert.equal((await call(url)).status,401);
      for(const session of [admin,member]){
        assert.equal((await read(session)).status,403);
        assert.equal((await put(session,0,[group])).status,403);
      }
      __auth.setQuota(owner,user.id,{maxAccounts:1,maxNotificationChannels:2});
      assert.equal((await put(cookie,0,[group])).status,200);
      assert.equal((await put(cookie,0,[])).status,409);
      assert.equal((await put(cookie,1,[group,{...group,name:'重复成员组'}])).status,400);
      for(const patch of [{accounts:-1},{notifications:0.5},{members:[owner.id]}])
        assert.equal((await put(cookie,1,[{...group,...patch}])).status,400);
      assert.deepEqual((await (await read(cookie)).json()).groups,[group]);
      const add=username=>call('/api/accounts/add',{method:'POST',headers:{cookie:member},body:JSON.stringify({username,provider:'google'})});
      assert.match((await (await add('first@gmail.com')).json()).message,/配额/);
      const preview=require('../account-csv').plan({db:__auth.db},user.id,[{line:2,fields:['first@gmail.com','google','','','']}],{});
      assert.match(preview[0].message,/配额/);
      const result=await call('/api/v1/notifications',{method:'PUT',headers:{cookie:member},body:JSON.stringify({channels:[{type:'telegram',enabled:true,config:{token:'t',chatId:'1'}}]})});
      assert.match((await result.json()).message,/配额/);
      assert.equal((await put(cookie,1,[{...group,accounts:4,notifications:null}])).status,200);
      assert.equal(__auth.quota(user.id).notification_limit,2);
      assert.equal((await add('first@gmail.com')).status,200);
      assert.match((await (await add('second@gmail.com')).json()).message,/配额/);
      assert.equal((await put(cookie,2,[group])).status,200);
      assert.equal((await (await add('first@gmail.com')).json()).existing,true);
      await __auth.deleteOwnAccount(user.id,'branding safe password');
      const after=await (await read(cookie)).json();
      assert.deepEqual(after.groups[0].members,[]);
      assert.equal((await put(cookie,after.revision,[])).status,200);
    }
    const notice = '/api/v1/notice';
    const publish = (session,text,revision) => call(notice,{method:'PUT',headers:{cookie:session},body:JSON.stringify({text,revision})});
    assert.equal((await call(notice)).status,401);
    assert.equal((await publish(admin,'test',0)).status,403);
    assert.equal((await publish(cookie,'x'.repeat(501),0)).status,400);
    assert.equal((await publish(cookie,'abc\u202e',0)).status,400);
    const announcement = '维护时间\n<test>';
    assert.deepEqual(await (await publish(cookie,announcement,0)).json(),{text:announcement,revision:1});
    assert.equal((await publish(cookie,'stale',0)).status,409);
    assert.deepEqual(await (await call(notice,{headers:{cookie:admin}})).json(),{text:announcement,revision:1});
    assert.ok(!JSON.stringify(await (await call('/api/auth/branding')).json()).includes('<test>'));
    assert.deepEqual(await (await publish(cookie,'',1)).json(),{text:'',revision:2});
    assert.equal((await call('/api/v1/branding',{method:'PUT',headers:{cookie:admin},body:JSON.stringify({logoDataUrl:png})})).status,403);
    assert.equal((await call('/api/v1/branding',{method:'PUT',headers:{cookie,origin:'https://evil.example'},body:JSON.stringify({logoDataUrl:png})})).status,403);
    assert.equal((await call('/api/v1/branding',{method:'PUT',headers:{cookie},body:JSON.stringify({logoDataUrl:png})})).status,200);
    assert.equal((await (await call('/api/auth/branding')).json()).logoDataUrl,png);
    assert.equal((await call('/api/v1/branding',{method:'PUT',headers:{cookie:admin},body:JSON.stringify({siteName:'非法更名'})})).status,403);
    const renamed = await (await call('/api/v1/branding',{method:'PUT',headers:{cookie},body:JSON.stringify({siteName:'  我的收件港  '})})).json();
    assert.equal(renamed.siteName,'我的收件港');
    assert.equal(renamed.logoDataUrl,png);
    assert.equal((await call('/api/v1/branding',{method:'PUT',headers:{cookie},body:JSON.stringify({siteName:'x'.repeat(61),logoDataUrl:''})})).status,400);
    assert.equal((await (await call('/api/auth/branding')).json()).logoDataUrl,png);
    const { Storage } = require('../storage'), { AuthService } = require('../auth');
    const reopened = new Storage(dir);
    try { const service=new AuthService(reopened); assert.equal(service.setting('branding_logo'),png); assert.equal(service.setting('branding_site_name'),'我的收件港'); } finally { reopened.close(); }
    assert.equal((await call('/api/v1/branding',{method:'PUT',headers:{cookie},body:JSON.stringify({logoDataUrl:''})})).status,200);
    const resetLogo = await (await call('/api/auth/branding')).json();
    assert.equal(resetLogo.logoDataUrl,''); assert.equal(resetLogo.siteName,'我的收件港');
    const resetName = await (await call('/api/v1/branding',{method:'PUT',headers:{cookie},body:JSON.stringify({siteName:''})})).json();
    assert.equal(resetName.siteName,'InboxHarbor');
  } finally { server.closeAllConnections(); await new Promise(r=>server.close(r)); closeStorage(); fs.rmSync(dir,{recursive:true,force:true}); }
});

test('site name is bounded Unicode text and notification HTML escapes branding', () => {
  assert.equal(validateSiteName('  我的收件港  '), '我的收件港');
  assert.equal(validateSiteName('   '), 'InboxHarbor');
  assert.equal(validateSiteName('📬'.repeat(60)), '📬'.repeat(60));
  for (const name of [null, 42, 'x'.repeat(61), 'bad\nname', 'bad\u0000name']) assert.throws(() => validateSiteName(name));
  const { messageFor } = require('../notifications');
  const message = messageFor({siteName:'<img src=x onerror=alert(1)>'});
  assert.ok(message.title.includes('<img'));
  assert.ok(!message.html.includes('<img'));
  assert.ok(message.html.includes('&lt;img'));
});

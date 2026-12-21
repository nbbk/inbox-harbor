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
  process.env.AUTH_RATE_LIMIT='5'; process.env.DATA_DIR = dir; process.env.INBOXHARBOR_ADMIN_TOKEN = 'test-branding-token';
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
      const email='rotation@example.com',pass='branding safe password';
      const u=await __auth.acceptInvitation(__auth.createInvitation(owner,email,'user'),email,pass);
      const session='inboxharbor_session='+__auth.createSession(u);
      const rotate=(currentPassword,headers={cookie:session})=>call('/api/auth/recovery/regenerate',{method:'POST',headers,body:JSON.stringify({currentPassword})});
      const reset=code=>call('/api/auth/recovery/reset',{method:'POST',body:JSON.stringify({email,code,newPassword:'new password for rotation'})});
      assert.equal((await rotate(pass,{})).status,401);
      assert.equal((await rotate(pass,{cookie:session,origin:'https://other.example.org'})).status,403);
      assert.equal((await rotate('wrong password')).status,400);
      const res=await rotate(pass);
      assert.equal(res.status,200);
      assert.match(res.headers.get('cache-control'),/no-store/);
      const {recoveryCodes}=await res.json();
      assert.equal(new Set(recoveryCodes).size,8);
      for(let i=0;i<3;i++)assert.equal((await rotate('wrong password')).status,400);
      const limited=await call('/api/auth/change-password',{method:'POST',headers:{cookie:session},body:JSON.stringify({currentPassword:pass,newPassword:'new password for rotation'})});
      assert.equal(limited.status,429);
      assert.ok(Number(limited.headers.get('retry-after'))>0);
      assert.equal((await reset(u.recoveryCodes[0])).status,400);
      assert.equal((await reset(recoveryCodes[0])).status,200);
      assert.equal((await reset(recoveryCodes[0])).status,400);
      assert.equal((await rotate(pass)).status,401);
    }
    {
      const url='/api/auth/sessions';
      const read=async session=>(await call(url,{headers:{cookie:session}})).json();
      const revoke=(session,id)=>call(url+'/'+encodeURIComponent(id),{method:'DELETE',headers:{cookie:session}});
      const extra=()=> 'inboxharbor_session='+__auth.createSession(owner);
      const second=extra();
      assert.equal((await call(url)).status,401);
      const {sessions}=await read(cookie);
      assert.equal(sessions.filter(s=>s.current).length,1);
      const other=(await read(second)).sessions.find(s=>s.current);
      assert.equal(other.device,'未知设备');
      assert.ok(sessions.some(s=>!s.current&&s.id===other.id));
      for(const s of sessions)assert.deepEqual(Object.keys(s).sort(),['createdAt','current','device','expiresAt','id','lastSeenAt']);
      assert.equal((await revoke(admin,other.id)).status,404);
      assert.equal((await revoke(second,other.id)).status,404);
      assert.equal((await revoke(cookie,other.id)).status,200);
      const me=session=>call('/api/auth/me',{headers:{cookie:session}});
      assert.equal((await me(second)).status,401);
      const third=extra();
      const tagged=await call('/api/auth/login',{method:'POST',headers:{'user-agent':'Firefox/130.0 Windows private-marker'},body:JSON.stringify({email:owner.email,password:'branding safe password'})});
      const taggedCookie=tagged.headers.get('set-cookie').split(';')[0];
      const taggedSession=(await read(taggedCookie)).sessions.find(s=>s.current);
      assert.equal(taggedSession.device,'Firefox · Windows');
      const expired=__auth.createSession(owner,-1);
      assert.equal((await read(cookie)).sessions.length,3);
      assert.equal((await revoke(cookie,'others')).status,200);
      assert.equal((await me(third)).status,401);
      assert.equal((await me(taggedCookie)).status,401);
      assert.equal(__auth.db.prepare('SELECT device FROM session_devices WHERE session_id=?').get(taggedSession.id),undefined);
      assert.equal((await me(admin)).status,200);
      assert.equal((await read(cookie)).sessions.length,1);
      __auth.logout(expired);
    }
    {
      const url='/api/v1/quota-groups',email='quota-user@example.com';
      await __auth.acceptInvitation(__auth.createInvitation(owner,email,'user'),email,'branding safe password');
      const user=__auth.db.prepare('SELECT * FROM users WHERE email=?').get(email);
      const member='inboxharbor_session='+__auth.createSession(user);
      {
        const url='/api/auth/audit';
        const get=(session,query)=>call(url+'?'+query,{headers:{cookie:session}});
        assert.equal((await call(url)).status,401);
        assert.equal((await get(member,'')).status,403);
        for(let i=0;i<4;i++)__auth.audit(owner,'fixture.read','mail','private-target-'+i,{token:'fixture-secret',subject:'private-subject'});
        __auth.audit(user,'fixture.read');
        __auth.db.prepare("UPDATE audit_events SET created_at=? WHERE action=?").run('2025-01-01T00:00:00.000Z','fixture.read');
        for(const session of [cookie,admin]){
          const query='limit=2&actor='+owner.id+'&action=fixture.read&since=2024-01-01T00:00:00.000Z';
          const response=await get(session,query);
          assert.match(response.headers.get('cache-control'),/no-store/);
          const first=await response.json();
          assert.equal(first.events.length,2);
          assert.ok(first.next);
          __auth.audit(owner,'fixture.read');
          const second=await (await get(session,query+'&before='+encodeURIComponent(first.next))).json();
          assert.equal(second.events.length,2);
          assert.equal(second.next,null);
          const rows=[...first.events,...second.events];
          assert.equal(new Set(rows.map(x=>x.id)).size,4);
          assert.ok(rows.every(e=>e.actor_email===owner.email&&e.action==='fixture.read'));
          assert.doesNotMatch(JSON.stringify(rows),/fixture-secret|private-subject|private-target|target_id|metadata/);
          __auth.db.prepare("DELETE FROM audit_events WHERE action=? AND created_at>?").run('fixture.read','2025-01-01T00:00:00.000Z');
          const security=await (await get(session,'category=security')).json();
          assert.ok(security.events.some(x=>x.action==='login.success'));
          assert.ok(!security.events.some(x=>x.action==='fixture.read'));
          for(const q of ['limit=-1','before=bad','category=unknown','since=yesterday','actor=a&actor=b'])
            assert.equal((await get(session,q)).status,400);
        }
      }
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
        const helpRead=await (await get(cookie)).json();
        assert.deepEqual({member:helpRead.member,owner:helpRead.owner,revision:helpRead.revision},{...help,revision:1});
        assert.equal(helpRead.meta.source,'site');
        assert.deepEqual(helpRead.defaults,{member:'',owner:''});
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
    const published=await (await publish(cookie,announcement,0)).json();
    assert.deepEqual({text:published.text,revision:published.revision},{text:announcement,revision:1});
    assert.equal(published.meta.source,'site');
    assert.equal((await publish(cookie,'stale',0)).status,409);
    assert.deepEqual(await (await call(notice,{headers:{cookie:admin}})).json(),{text:announcement,revision:1});
    assert.ok(!JSON.stringify(await (await call('/api/auth/branding')).json()).includes('<test>'));
    const noticeCleared=await (await publish(cookie,'',1)).json();
    assert.deepEqual({text:noticeCleared.text,revision:noticeCleared.revision},{text:'',revision:2});
    assert.equal((await call('/api/v1/branding',{method:'PUT',headers:{cookie:admin},body:JSON.stringify({logoDataUrl:png})})).status,403);
    assert.equal((await call('/api/v1/branding',{method:'PUT',headers:{cookie,origin:'https://evil.example'},body:JSON.stringify({logoDataUrl:png})})).status,403);
    const route='/api/v1/branding';
    assert.equal((await call(route,{headers:{cookie:admin}})).status,403);
    const initialBrand=await (await call(route,{headers:{cookie}})).json();
    async function changeBrand(data,state,status=200){
      const revisions=state&&Object.fromEntries(Object.entries(state.fields).map(([k,m])=>[k,m.revision]));
      const response=await call(route,{method:'PUT',headers:{cookie},body:JSON.stringify({...data,revisions})});
      assert.equal(response.status,status);
      return response.json();
    }
    await changeBrand({logoDataUrl:png},null,409);
    const uploaded=await changeBrand({logoDataUrl:png},initialBrand);
    await changeBrand({siteName:'stale',logoDataUrl:''},initialBrand,409);
    assert.equal((await (await call('/api/auth/branding')).json()).siteName,initialBrand.siteName);
    assert.equal((await (await call('/api/auth/branding')).json()).logoDataUrl,png);
    assert.equal((await call('/api/v1/branding',{method:'PUT',headers:{cookie:admin},body:JSON.stringify({siteName:'非法更名'})})).status,403);
    const renamed=await changeBrand({siteName:'  我的收件港  '},initialBrand);
    await changeBrand({siteName:'stale'},uploaded,409);
    assert.equal(renamed.fields.logoDataUrl.canUndo,true);
    assert.equal(renamed.siteName,'我的收件港');
    assert.equal(renamed.logoDataUrl,png);
    const response=await call('/manifest.webmanifest');
    assert.match(response.headers.get('content-type'),/application\/manifest\+json/);
    const manifest=await response.json();
    assert.equal(manifest.name,renamed.siteName);
    assert.equal(manifest.icons[0].src,png);
    assert.equal(manifest.start_url,'/');
    assert.equal(manifest.display,'standalone');
    for(const route of ['/site-icon','/favicon.ico','/apple-touch-icon.png']){
      const iconResponse=await call(route);
      assert.equal(iconResponse.status,200);
      assert.match(iconResponse.headers.get('content-type'),/image\/png/);
      assert.deepEqual(Buffer.from(await iconResponse.arrayBuffer()),Buffer.from(png.split(',')[1],'base64'));
    }
    for(const size of [192,512]){
      const icon=manifest.icons.find(x=>x.sizes===size+'x'+size);
      const bytes=Buffer.from(await (await call(icon.src)).arrayBuffer());
      assert.equal(bytes.readUInt32BE(16),size);
      assert.equal(bytes.readUInt32BE(20),size);
    }
    assert.equal((await call('/api/v1/branding',{method:'PUT',headers:{cookie},body:JSON.stringify({siteName:'x'.repeat(61),logoDataUrl:''})})).status,400);
    assert.equal((await (await call('/api/auth/branding')).json()).logoDataUrl,png);
    const { Storage } = require('../storage'), { AuthService } = require('../auth');
    const reopened = new Storage(dir);
    try { const service=new AuthService(reopened); assert.equal(service.setting('branding_logo'),png); assert.equal(service.setting('branding_site_name'),'我的收件港'); } finally { reopened.close(); }
    const cleared=await changeBrand({logoDataUrl:''},uploaded);
    assert.equal(cleared.siteName,renamed.siteName);
    const resetLogo = await (await call('/api/auth/branding')).json();
    assert.equal(resetLogo.logoDataUrl,''); assert.equal(resetLogo.siteName,'我的收件港');
    assert.equal(resetLogo.fields,undefined);
    assert.ok(!JSON.stringify(resetLogo).includes(png));
    const resetName=await changeBrand({siteName:''},renamed);
    const undoLogo=await changeBrand({undo:'logoDataUrl'},cleared);
    assert.equal(undoLogo.logoDataUrl,png);
    assert.equal(undoLogo.siteName,'InboxHarbor');
    await changeBrand({undo:'logoDataUrl'},undoLogo,409);
    const undoName=await changeBrand({undo:'siteName'},resetName);
    assert.equal(undoName.siteName,renamed.siteName);
    assert.equal(undoName.logoDataUrl,png);
    await changeBrand({siteName:'',logoDataUrl:''},undoName);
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

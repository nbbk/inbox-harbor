'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {once} = require('node:events');

test('pausing new OAuth links guards start, exchange and persistence while preserving linked accounts',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ih-oauth-controls-'));
  Object.assign(process.env,{
    DATA_DIR:dir,INBOXHARBOR_ADMIN_TOKEN:'temporary-token-for-test',
    GOOGLE_CLIENT_ID:'1234-mock.apps.googleusercontent.com',GOOGLE_CLIENT_SECRET:'fixture-only',
    MICROSOFT_CLIENT_ID:'00000000-0000-4000-8000-000000000001'
  });
  const api=require('../server');
  const server=api.app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{
    await new Promise(done=>api.shutdown(server,done));
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const base='http://127.0.0.1:'+server.address().port;
  const owner=await api.__auth.bootstrapOwner('owner@example.test','test-only-password');
  const cookie='inboxharbor_session='+api.__auth.createSession(owner);
  const repo=new (require('../repository').UserRepository)(api.__storage,owner.id);
  const real=global.fetch;
  const requests=[];
  let pauseDuringExchange=false, address, device=0;
  // Keep Google proxy discovery and all provider traffic offline.
  t.mock.method(require('node:http'),'request',()=>{throw Error('no proxy');});
  t.mock.method(global,'fetch',async url=>{
    requests.push(String(url));
    if(url.endsWith('/devicecode'))return Response.json({device_code:'device-'+ ++device,user_code:'fixture',expires_in:600});
    if(url.endsWith('/token')){
      if(pauseDuringExchange)await switchLinks(false);
      return Response.json({access_token:'fixture',refresh_token:'test-refresh'});
    }
    if(url.endsWith('/me')||url.endsWith('/userinfo'))return Response.json({email:address,userPrincipalName:address});
    throw Error('unexpected request');
  });
  async function call(route,body,status=200,method=body?'POST':'GET'){
    const response=await real(base+route,{method,headers:{cookie,origin:base,'content-type':'application/json'},
      body:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(10000)});
    assert.equal(response.status,status,route+' returned '+response.status);
    return response.headers.get('content-type')?.includes('application/json')?response.json():response.text();
  }
  const controls='/api/v1/system/features';
  async function switchLinks(on){
    const {values,revision}=await call(controls);
    await call(controls,{values:{...values,google:on,microsoft:on},revision},200,'PUT');
  }
  for(const provider of ['google','microsoft']){
    await switchLinks(true);
    address=provider+'@example.test';
    const {account:{id}}=await call('/api/accounts/add',{username:address,provider});
    const start=async(status=200)=>{
      if(provider==='microsoft'){
        const r=await call('/api/auth/microsoft/device-code',{accountId:id},status);
        return r.deviceCode;
      }
      const r=await call('/api/auth/google/url?id='+id,undefined,status);
      if(status===200)return new URL(r.url).searchParams.get('state');
    };
    const finish=(key,status)=>provider==='microsoft'
      ?call('/api/auth/microsoft/poll-device-token',{deviceCode:key},status)
      :call('/auth/google/callback?code=fixture&state='+encodeURIComponent(key),undefined,status);
    const paused=async()=>(await call('/api/accounts')).accounts.find(a=>a.id===id).oauthLinkPaused;
    const first=await start();
    await switchLinks(false);
    const count=requests.length;
    await start(403);
    await finish(first,403);
    assert.equal(requests.length,count);
    assert.equal(await paused(),true);
    await switchLinks(true);
    pauseDuringExchange=true;
    await finish(await start(),403);
    pauseDuringExchange=false;
    assert.equal(repo.get('accounts',id).payload.note,'');
    assert.equal(await paused(),true);
    await switchLinks(true);
    await finish(await start(),200);
    await switchLinks(false);
    assert.equal(await paused(),false);
    await finish(await start(),200);
    assert.equal(repo.get('accounts',id).payload.note,'test-refresh');
    await call('/api/accounts/'+id+'/revoke',{});
    assert.equal(await paused(),true);
    await start(403);
  }
});

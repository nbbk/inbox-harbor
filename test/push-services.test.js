const test=require('node:test'),assert=require('node:assert/strict');
const {Readable}=require('node:stream');
const {EventEmitter}=require('node:events');
const {publish,address}=require('../push-services');
test('push services use pinned IPv4, TLS, fixed routes and header-only authentication',async()=>{
  for(const value of ['http://example.org','https://127.0.0.1','https://user:x@example.org','https://example.org/?secret','https://example.org:8443','https://example.org/../x'])assert.throws(()=>address(value));
  const serverUrl='https://push.example.org/path',token='test-only-token';
  for(const type of ['ntfy','gotify']){
    const ntfy=type==='ntfy';
    const channel={type,serverUrl,config:{token,topic:'test-topic'}};
    const message={title:'新邮件',content:'请登录查看'};
    const lookup=async()=>['8.8.8.8'];
    let calls=0;
    function request(options,callback){
      calls++;
      assert.equal(options.hostname,'8.8.8.8');
      assert.equal(options.servername,'push.example.org');
      assert.equal(options.headers.Host,options.servername);
      assert.equal(options.rejectUnauthorized,true);
      assert.equal(options.path,ntfy?'/path/':'/path/message');
      assert.equal(options.headers[ntfy?'Authorization':'X-Gotify-Key'],ntfy?'Bearer '+token:token);
      const req=new EventEmitter();
      req.end=data=>{
        assert.ok(!data.toString().includes(token));
        assert.equal(JSON.parse(data).message,message.content);
        if(ntfy)assert.equal(JSON.parse(data).topic,'test-topic');
        const res=Readable.from([Buffer.from(JSON.stringify({id:1,topic:'test-topic'}))]);
        res.statusCode=calls===1?200:302;callback(res);
      };
      return req;
    }
    await publish(channel,message,lookup,request);
    await assert.rejects(publish(channel,message,lookup,request),/302/);
    await assert.rejects(publish(channel,message,async()=>['8.8.8.8','127.0.0.1'],request));
    assert.equal(calls,2);
  }
});

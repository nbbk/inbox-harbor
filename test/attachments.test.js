const test=require('node:test'),assert=require('node:assert/strict');
const {remoteFiles,describe}=require('../attachments');
const {readAttachments}=require('../imap');
test('OAuth attachments use fixed origins, nested MIME parts and file-only Graph responses',async t=>{
  const data=Buffer.from('test');
  const urls=[];
  const responses=[{payload:{parts:[{parts:[{filename:'foo',body:{size:4,attachmentId:'xyz'}}]}]}},
    {data:data.toString('base64url')},{value:[{'@odata.type':'#microsoft.graph.fileAttachment',name:'bar',size:4,id:'ab/c'},{name:'link'}]},data];
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    urls.push(url);
    assert.equal(opts.redirect,'error');
    const value=responses.shift();
    return new Response(Buffer.isBuffer(value)?value:JSON.stringify(value));
  });
  const verify=async()=>({status:'active',accessToken:'stub'});
  const services={verifyGoogleAccount:verify,verifyMicrosoftAccount:verify};
  for(const [provider,id] of [['google','mail_gmail_abc'],['microsoft','mail_xyz']]){
    const files=await remoteFiles({provider},id,services);
    assert.equal(files.length,1);
    assert.deepEqual(await files[0].load(),data);
  }
  assert.equal(urls[1],'https://gmail.googleapis.com/gmail/v1/users/me/messages/abc/attachments/xyz');
  assert.equal(urls[3],'https://graph.microsoft.com/v1.0/me/messages/xyz/attachments/ab%2Fc/$value');
  const item=describe({name:'../evil\r\n.txt',size:9*1024*1024},0);
  assert.equal(item.available,false);
  assert.doesNotMatch(item.name,/[\/\r\n]/);
});
test('IMAP rechecks validity and returns exact attachment bytes',async()=>{
  const source=Buffer.from('From: x@example.com\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=abc\r\n\r\n--abc\r\nContent-Type: text/plain\r\nContent-Disposition: attachment; filename="demo.txt"\r\nContent-Transfer-Encoding: base64\r\n\r\ndGVzdA==\r\n--abc--\r\n');
  const client={fetchOne:async()=>({uid:23,size:source.length,source})};
  await assert.rejects(readAttachments(client,{uidValidity:8},'imap_9_23'));
  const items=await readAttachments(client,{uidValidity:9},'imap_9_23');
  assert.equal(items[0].name,'demo.txt');
  assert.equal((await items[0].load()).toString(),'test');
});

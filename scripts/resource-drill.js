'use strict';
const fs=require('node:fs');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const {randomBytes}=require('node:crypto');
const {UserRepository}=require('../repository');
async function run(){
  assert.equal(process.env.IH_RESOURCE_DRILL,'isolated');
  const cgroup=name=>fs.readFileSync('/sys/fs/cgroup/'+name,'utf8').trim();
  assert.equal(Number(cgroup('memory.max')),512*1024*1024);
  const [cpu,period]=cgroup('cpu.max').split(' ').map(Number);
  assert.equal(cpu/period,1);
  process.env.DATA_DIR=fs.mkdtempSync('/tmp/ih-bench-');
  process.env.INBOXHARBOR_ADMIN_TOKEN=randomBytes(32).toString('hex');
  const api=require('../server'),storage=api.__storage,db=storage.db;
  const server=api.app.listen(0,'127.0.0.1');
  try{
    await once(server,'listening');
    const id='bench',email='bench@example.test',role='user';
    db.prepare('INSERT INTO users VALUES(?,?,?,?,?,?,?)').run(id,email,'unused',role,1,'now','now');
    const cookie='inboxharbor_session='+api.__auth.createSession({id,email,role});
    const repo=new UserRepository(storage,id);
    const count=2000;
    let target;
    db.exec('BEGIN IMMEDIATE');
    const accounts=Array.from({length:4},(_,n)=>{
      const address='bench'+n+'@example.test';
      return {address,id:repo.insert('accounts',{username:address,provider:'google',status:'active'},{address,provider:'google'})};
    });
    for(let i=0;i<count;i++){
      const account=accounts[i%4];
      const key=repo.insert('messages',{account:account.address,sender:'example@example.test',subject:'测试邮件 '+i,
        content:'sample text '.repeat(80)+(i===1?' uniquealpha 第二关键词':''),
        direction:'received',receivedAt:new Date(1700000000000+i*1000).toISOString()},{account_id:account.id});
      if(i===1)target=key;
    }
    db.exec('COMMIT');
    let decrypts=0;
    const decrypt=storage.decrypt.bind(storage);
    storage.decrypt=value=>{decrypts++;return decrypt(value);};
    const base='http://127.0.0.1:'+server.address().port;
    async function call(path,body){
      const r=await fetch(base+path,{method:body?'POST':'GET',headers:{cookie,origin:base,'content-type':'application/json'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(15000)});
      assert.equal(r.status,200,path);
      return r.json();
    }
    const metrics={cpu:1,memoryMiB:512,messages:count};
    async function measure(name,fn){
      decrypts=0;
      const start=performance.now();
      await fn();
      metrics[name]={ms:Math.round(performance.now()-start),decrypts};
    }
    await measure('settings',async()=>{
      assert.equal((await call('/api/accounts')).accounts.length,4);
      await call('/api/v1/notifications');
      await call('/api/v1/notification-rules');
    });
    assert.ok(metrics.settings.decrypts<20,'settings unexpectedly scanned archive');
    for(const page of [1,40])await measure('page'+page,async()=>{
      const data=await call('/api/mails?direction=received&pageSize=50&page='+page);
      assert.equal(data.pagination.total,count);
      assert.equal(data.mails.length,50);
      assert.equal(data.mails[0].subject,'测试邮件 '+(count-1-(page-1)*50));
    });
    assert.equal(metrics.page40.decrypts,50,'warm page must decrypt only the requested 50 messages');
    await measure('repeatFirst',async()=>{
      const data=await call('/api/mails?direction=received&pageSize=50&page=1');
      assert.equal(data.mails.length,50);
      assert.equal(data.mails[0].subject,'测试邮件 1999');
    });
    assert.equal(metrics.repeatFirst.decrypts,50);
    async function search(q){
      let cursor=null,requests=0;
      const ids=[];
      do{
        assert.ok(++requests<=12);
        const data=await call('/api/v1/search',{q,scope:'mail',cursor});
        cursor=data.next;ids.push(...data.items.map(item=>item.id));
      }while(cursor);
      assert.deepEqual(ids,[target]);
    }
    await measure('cold',()=>search('uniquealpha'));
    await measure('warm',()=>search('第二关键词'));
    metrics.peakMiB=Math.ceil(Number(cgroup('memory.peak'))/1048576);
    metrics.rssMiB=Math.ceil(process.resourceUsage().maxRSS/1024);
    console.log('RESOURCE_DRILL '+JSON.stringify(metrics));
    assert.ok(metrics.warm.decrypts<metrics.cold.decrypts/2,'index failed to reduce archive decryption');
    assert.equal(db.prepare('SELECT count(*) n FROM mail_messages').get().n,count);
  }finally{
    await new Promise(resolve=>server.close(resolve));
    api.closeStorage();
  }
}
run().catch(e=>{console.error(e);process.exitCode=1;});

'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {upgrade,recover}=require('../upgrade-host');
const {schema,image}=require('../release-manifest');
const digest='sha256:'+'a'.repeat(64),id='sha256:'+'b'.repeat(64);
const input={digest,backup:'manual-1700000000000-0123456789abcdef01234567.ihb'};
const old={cid:'old',schema,version:'1.0.0',id};
const release={state:'newer',sha:'a'.repeat(40),tag:'v1.1.0',signature:{status:'verified',compatible:true,digest}};
const ops={inspect:async()=>old,release:async()=>release,prepare:async()=>digest,verifyBackup:async()=>{},activate:async()=>{}};
const fail=async()=>{throw Error('fault');};
test('host prepares only verified digest, confirms backup before switching',async()=>{
  const events=[];
  await upgrade(input,r=>events.push(r.phase),{...ops,
    prepare:async(ref,source,rollback)=>{
      assert.equal(ref,image+'@'+digest);assert.equal(source.id,id);
      assert.equal(rollback,'inboxharbor:rollback-'+id.slice(7));return digest;
    },
    verifyBackup:async(source,name)=>{assert.equal(source.cid,old.cid);assert.equal(name,input.backup);events.push('checked');},
    activate:async(ref,expected)=>{assert.equal(ref,image+'@'+digest);assert.equal(expected.revision,release.sha);events.push('healthy');}
  });
  assert.deepEqual(events,['checking','pulling','verifying','checked','switching','healthy','complete']);
});
test('reject untrusted, stale, wrong schema and missing backup before activation',async()=>{
  for(const patch of [{release:async()=>({...release,state:'current'})},{release:async()=>({...release,signature:{...release.signature,status:'invalid'}})},
    {inspect:async()=>({...old,schema:schema+1})},{verifyBackup:fail},{prepare:fail}]){
    const events=[];
    await upgrade(input,r=>events.push(r.phase),{...ops,...patch,activate:()=>events.push('unexpected')});
    assert.equal(events.at(-1),'failed');assert.ok(!events.includes('unexpected'));
  }
  for(const args of [{...input,backup:'../bad'},{...input,digest:'latest'}]){
    const events=[];await upgrade(args,r=>events.push(r.phase),ops);assert.deepEqual(events,['failed']);
  }
});
test('failed health check restores exact previous image and interrupted rollback is retried',async()=>{
  const journal=[];
  await upgrade(input,r=>journal.push(r),{...ops,activate:fail});
  assert.deepEqual(journal.slice(-3).map(x=>x.phase),['switching','rollback','emergency']);
  const saved=journal.at(-1);
  await recover(saved,r=>journal.push(r),{activate:async(ref,expected)=>{
    assert.equal(ref,saved.rollback);assert.equal(expected.id,id);
  }});
  assert.equal(journal.at(-1).phase,'reverted');
});

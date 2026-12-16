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

test('failed preparation returns a safe reason without host diagnostics',async()=>{
  for(const [op,reason] of [['inspect','instance'],['release','release'],['prepare','image'],['verifyBackup','backup']]){
    const journal=[];
    const boom=async()=>{throw Object.assign(Error('FAKE_TOKEN /private/abc'),{stderr:'FAKE_STDERR'});};
    await upgrade(input,r=>journal.push(r),{...ops,[op]:boom});
    assert.deepEqual(journal.at(-1),{phase:'failed',reason});
    assert.doesNotMatch(JSON.stringify(journal),/FAKE_TOKEN|FAKE_STDERR|private/);
  }
  let count=0;
  const journal=[];
  await upgrade(input,r=>journal.push(r),{...ops,inspect:async()=>count++?{...old,cid:'other'}:old});
  assert.deepEqual(journal.at(-1),{phase:'failed',reason:'changed'});
});

test('upgrade status filters internal fields and unknown values',async t=>{
  const previous=process.env.INBOXHARBOR_UPDATER;
  process.env.INBOXHARBOR_UPDATER='1';
  t.after(()=>{if(previous===undefined)delete process.env.INBOXHARBOR_UPDATER;else process.env.INBOXHARBOR_UPDATER=previous;});
  let read,data;
  require('../upgrade-api').registerUpgrade({get:(url,owner,handler)=>{read=handler;},post(){}},null,null,null,null,null,async()=>data);
  const status=async()=>{let out;await read({},{json:x=>{out=JSON.parse(JSON.stringify(x));}});return out;};
  data={phase:'failed',reason:'backup',at:123,old,rollback:'private'};
  assert.deepEqual(await status(),{phase:'failed',failure:'backup',at:123,ready:true});
  data={phase:'failed',reason:'private',at:'private'};
  assert.deepEqual(await status(),{phase:'failed',ready:true});
  data={phase:'private'};
  assert.deepEqual(await status(),{phase:'offline'});
});

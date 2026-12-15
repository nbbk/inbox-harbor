const test=require('node:test'),assert=require('node:assert/strict');
const {conversation,imapLinks}=require('../mail-threads');
test('native threads never mix providers, accounts or equal subjects',()=>{
  const root={id:'1',accountId:'a',provider:'google',nativeThread:'abc',subject:'same'};
  const rows=[root,{...root,id:'2'},{...root,id:'3',provider:'microsoft'},{...root,id:'4',accountId:'b'},{...root,id:'5',nativeThread:null}];
  assert.deepEqual(conversation(rows,root).map(m=>m.id),['1','2']);
  assert.deepEqual(conversation(rows,rows[4]),[rows[4]]);
});
test('IMAP transitive replies, local children and malformed references',()=>{
  const root={id:'a',accountId:'a',provider:'imap',threadRefs:['<a@test>']};
  const child={...root,id:'b',threadRefs:imapLinks({messageId:'<b@test>',references:['bad','<a@test>']})};
  const reply={...root,id:'c',threadRefs:['<b@test>']};
  const local={...root,id:'d',threadRefs:[],parentMailId:'c'};
  assert.deepEqual(child.threadRefs,['<b@test>','<a@test>']);
  assert.equal(conversation([local,reply,child,root],root).length,4);
});

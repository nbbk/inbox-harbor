'use strict';
const crypto=require('node:crypto');
const image='ghcr.io/nbbk/inbox-harbor';
const repo='nbbk/inbox-harbor';
const schema=10;
const prefix='inboxharbor-release-v1:';
function payload(version,revision,digest,dbVersion){
  if(typeof version!=='string'||!/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.test(version)||
    typeof revision!=='string'||!/^[a-f0-9]{40}$/.test(revision)||
    typeof digest!=='string'||!/^sha256:[a-f0-9]{64}$/.test(digest)||
    !Number.isSafeInteger(dbVersion)||dbVersion<1)throw Error('Invalid release identity');
  return {format:1,repo,version,revision,image,digest,platform:'linux/amd64',minSchema:dbVersion,maxSchema:dbVersion,targetSchema:dbVersion};
}
function sign(version,revision,digest,privateKey){
  const key=crypto.createPrivateKey(privateKey);
  if(key.asymmetricKeyType!=='ed25519')throw Error('Expected Ed25519');
  const bytes=Buffer.from(JSON.stringify(payload(version,revision,digest,schema)));
  return prefix+bytes.toString('base64url')+'.'+crypto.sign(null,bytes,key).toString('base64url');
}
function verify({body,tag,revision,publicKey}){
  const lines=typeof body==='string'?body.split(/\r?\n/).filter(line=>line.startsWith(prefix)):[];
  if(!lines.length)return {status:'unsigned'};
  if(!publicKey)return {status:'untrusted'};
  try{
    if(lines.length!==1||lines[0].length>2048||!/^-----BEGIN PUBLIC KEY-----/.test(publicKey))throw Error();
    const [encoded,signature,...extra]=lines[0].slice(prefix.length).split('.');
    if(extra.length||!/^[\w-]+$/.test(encoded)||!/^[\w-]{86}$/.test(signature))throw Error();
    const key=crypto.createPublicKey(publicKey);
    const bytes=Buffer.from(encoded,'base64url'),sig=Buffer.from(signature,'base64url');
    if(key.asymmetricKeyType!=='ed25519'||sig.toString('base64url')!==signature||
       bytes.toString('base64url')!==encoded||!crypto.verify(null,bytes,key,sig))throw Error();
    const data=JSON.parse(bytes.toString());
    const expected=payload(data.version,revision,data.digest,data.targetSchema);
    if(tag!=='v'+expected.version||!Buffer.from(JSON.stringify(expected)).equals(bytes))throw Error();
    return {status:'verified',manifest:expected};
  }catch{return {status:'invalid'};}
}
function assess(result,{schema:current,version,platform=process.platform,arch=process.arch}){
  if(result.status!=='verified')return {status:result.status};
  const m=result.manifest;
  const currentParts=version.split('.').map(Number);
  const diff=m.version.split('.').map((part,i)=>Number(part)-currentParts[i]).find(n=>n!==0);
  return {status:'verified',digest:m.digest,targetSchema:m.targetSchema,
    compatible:current===m.targetSchema&&platform==='linux'&&arch==='x64'&&diff>0};
}
module.exports={verify,sign,assess,schema,image,prefix};
if(require.main===module){
  const [revision,digest]=process.argv.slice(2);
  const version=require('./package.json').version;
  const key=process.env.RELEASE_SIGNING_KEY;
  const body=sign(version,revision,digest,key);
  const publicKey=process.env.RELEASE_PUBLIC_KEY;
  if(verify({body,tag:'v'+version,revision,publicKey}).status!=='verified')throw Error('Signature self-test failed');
  console.log(body);
}

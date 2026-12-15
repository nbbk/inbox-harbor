"use strict";
const dns = require("node:dns").promises;
const {isIPv4, BlockList} = require("node:net");
const {ImapFlow} = require("imapflow");
const {simpleParser} = require("mailparser");
const nodemailer = require("nodemailer");

const presets = Object.fromEntries(["gmail.com","qq.com","163.com","126.com","139.com","sina.com","yahoo.com"].map(domain=>[domain,["imap."+domain,"smtp."+domain]]));
presets["yahoo.com"]=["imap.mail.yahoo.com","smtp.mail.yahoo.com"];
const blocked = new BlockList();
for(const range of ["0.0.0.0/8","10.0.0.0/8","100.64.0.0/10","127.0.0.0/8","169.254.0.0/16","172.16.0.0/12","192.0.0.0/24","192.0.2.0/24","192.88.99.0/24","192.168.0.0/16","198.18.0.0/15","198.51.100.0/24","203.0.113.0/24","224.0.0.0/3","168.63.129.16/32"]){
  const [ip,bits]=range.split("/");
  blocked.addSubnet(ip,Number(bits));
}
const hostname = h => typeof h==="string" && h.length<=253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(h);
function parseRules(text) {
  if(typeof text!=="string" || text.length>4096) throw Error();
  const rules = new Map();
  for(const line of text.trim().toLowerCase().split(/\r?\n/)){
    if(!line.trim()) continue;
    const [domain,imap,smtp,...rest]=line.trim().split(/\s+/);
    if(rest.length || ![domain,imap].every(hostname) || (smtp && !hostname(smtp)) || Object.hasOwn(presets,domain) || rules.has(domain)) throw Error();
    rules.set(domain,[imap,smtp||""]);
  }
  return rules;
}
function validate(a,rules) {
  if(typeof a.username!=="string" || a.username.length>254 || !/^[a-z0-9._%+-]+@[a-z0-9.-]+$/.test(a.username)) throw Error();
  const domain=a.username.split("@")[1];
  const pair=Object.hasOwn(presets,domain)?presets[domain]:rules.get(domain);
  if(!pair || pair[0]!==a.imapHost || (a.smtpHost && pair[1]!==a.smtpHost) || (a.sendEnabled && !a.smtpHost)) throw Error();
  if(typeof a.password!=="string" || !a.password.trim() || a.password.length>512 || /[\r\n\0]/.test(a.password)) throw Error();
}
async function endpoint(host,lookup=dns.resolve4.bind(dns)){
  if(!hostname(host)) throw Error();
  const ips=await lookup(host);
  if(!ips.length || ips.some(ip=>!isIPv4(ip)||blocked.check(ip))) throw Error();
  return {host:ips[0],servername:host,secure:true,tls:{servername:host,rejectUnauthorized:true,minVersion:"TLSv1.2"}};
}
async function inbox(a,fn){
  const client=new ImapFlow({...await endpoint(a.imapHost),port:993,auth:{user:a.username,pass:a.password},
    disableCompression:true,disableAutoIdle:true,logger:false,connectionTimeout:10000,greetingTimeout:10000,socketTimeout:15000,maxLiteralSize:4*1024*1024});
  client.on("error",()=>client.close());
  const timer=setTimeout(()=>client.close(),60000);
  try{
    await client.connect();
    const box=await client.mailboxOpen("INBOX",{readOnly:true});
    return await fn(client,box);
  } finally { clearTimeout(timer); client.close(); }
}
async function smtp(a,message,check=()=>true){
  if(!a.sendEnabled || !a.smtpHost) throw Error();
  const transport=nodemailer.createTransport({...await endpoint(a.smtpHost),port:465,auth:{user:a.username,pass:a.password},
    connectionTimeout:10000,greetingTimeout:10000,socketTimeout:20000,disableFileAccess:true,disableUrlAccess:true});
  try{
    if(!message) return await transport.verify();
    if(!check() || !/^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$/.test(message.to)) throw Error();
    return await transport.sendMail({from:a.username,to:message.to,subject:message.subject,text:message.text,envelope:{from:a.username,to:[message.to]}});
  } finally {transport.close();}
}
async function verify(a){
  await inbox(a,()=>true);
  if(a.sendEnabled) await smtp(a);
}
async function readBatch(a,client,box,extract){
  const validity=String(box.uidValidity), last=Number(box.uidNext)-1;
  if(!/^\d+$/.test(validity)||!Number.isSafeInteger(last)||last<0) throw Error();
  const bootstrap=a.syncCursor?.validity!==validity;
  const out={bootstrap,complete:true,cursor:{validity,uid:last},mails:[]};
  if(!box.exists || (!bootstrap && last<=a.syncCursor.uid)) return out;
  const range=bootstrap? Math.max(1,box.exists-14)+":"+box.exists : (a.syncCursor.uid+1)+":"+Math.min(last,a.syncCursor.uid+499);
  const end=bootstrap?last:Math.min(last,a.syncCursor.uid+499);
  const rows=(await client.fetchAll(range,{uid:true,size:true,envelope:true,internalDate:true},{uid:!bootstrap})).filter(r=>r.uid<=end).sort((a,b)=>a.uid-b.uid);
  out.cursor.uid=rows.length>15?rows[14].uid:end;
  if(out.cursor.uid<last)out.complete=false;
  for(const row of rows.slice(0,15)){
    let replies=row.envelope?.replyTo;
    let threadRefs=require('./mail-threads').imapLinks(row.envelope||{});
    let body="",subject=row.envelope?.subject||"",sender=row.envelope?.from?.[0]?.address||"",attachments=[];
    if(row.size<=3*1024*1024){
      const item=await client.fetchOne(String(row.uid),{source:true},{uid:true});
      if(!Buffer.isBuffer(item?.source) || item.source.length < row.size) throw Error("邮件内容未完整返回");
      const parsed=await simpleParser(item.source,{skipTextToHtml:true,skipImageLinks:true});
      threadRefs=require('./mail-threads').imapLinks(parsed);
      body=(parsed.text||"").slice(0,120000);
      subject=parsed.subject||subject;
      sender=parsed.from?.text||sender;
      if(parsed.replyTo)replies=parsed.replyTo.value||[];
      attachments=parsed.attachments.map(x=>({name:x.filename,size:x.size,contentType:x.contentType}));
    } else body="邮件超过 3 MiB，请在原邮箱查看正文及附件。";
    const id="imap_"+validity+"_"+row.uid;
    const {code,codeType,links}=extract(subject,body,body);
    out.mails.push({id,threadRefs,providerMessageId:id,account:a.username,provider:"imap",sender,...(replies?{replyTo:replies.length===1?replies[0]?.address||"":""}:{}),recipient:a.username,subject,content:body,
      preview:body.slice(0,150),receivedAt:new Date(row.internalDate||Date.now()).toISOString(),code,codeType,links,attachments,hasAttachments:attachments.length>0});
  }
  return out;
}
const fetchMail=(a,extract)=>inbox(a,(client,box)=>readBatch(a,client,box,extract));
async function readAttachments(client,box,source){
  const match=/^imap_(\d+)_(\d+)$/.exec(source);
  if(!match||String(box.uidValidity)!==match[1])throw Error();
  const uid=match[2];
  const info=await client.fetchOne(uid,{size:true,uid:true},{uid:true});
  if(String(info?.uid)!==uid||!Number.isSafeInteger(info.size)||info.size>3*1024*1024)throw Error();
  const raw=await client.fetchOne(uid,{source:true,uid:true},{uid:true});
  if(String(raw?.uid)!==uid||!Buffer.isBuffer(raw.source)||raw.source.length!==info.size)throw Error();
  const parsed=await simpleParser(raw.source,{skipTextToHtml:true,skipImageLinks:true});
  return parsed.attachments.map(x=>({id:x.checksum,name:x.filename,size:x.content.length,load:async()=>x.content}));
}
const attachments=(a,source)=>inbox(a,(client,box)=>readAttachments(client,box,source));
module.exports={attachments,readAttachments,validate,parseRules,endpoint,verify,fetchMail,smtp,readBatch,presets};

"use strict";
const dns = require("node:dns").promises;
const {isIPv4,isIPv6,BlockList} = require("node:net");
const {ImapFlow} = require("imapflow");
const {simpleParser} = require("mailparser");
const nodemailer = require("nodemailer");
const {annotateRateLimit} = require("./rate-limit");

// Server presets: domain -> [imapHost, smtpHost]. Ports/security default to
// implicit TLS (993/465); custom rules may override per host (see parseRules).
const presets = Object.fromEntries(["gmail.com","qq.com","163.com","126.com","139.com","sina.com","yahoo.com","yeah.net","188.com"].map(domain=>[domain,["imap."+domain,"smtp."+domain]]));
presets["yahoo.com"]=["imap.mail.yahoo.com","smtp.mail.yahoo.com"];
// Foxmail is Tencent's brand; its mailboxes live on the QQ mail servers.
presets["foxmail.com"]=["imap.qq.com","smtp.qq.com"];

// Separate lists: a combined list matches IPv4 addresses against the
// IPv4-mapped IPv6 range below and would refuse every IPv4 destination.
const blocked4 = new BlockList(), blocked6 = new BlockList();
for(const range of ["0.0.0.0/8","10.0.0.0/8","100.64.0.0/10","127.0.0.0/8","169.254.0.0/16","172.16.0.0/12","192.0.0.0/24","192.0.2.0/24","192.88.99.0/24","192.168.0.0/16","198.18.0.0/15","198.51.100.0/24","203.0.113.0/24","224.0.0.0/3","168.63.129.16/32"]){
  const [ip,bits]=range.split("/");
  blocked4.addSubnet(ip,Number(bits),"ipv4");
}
// IPv6: unspecified/loopback, link-local, unique-local, multicast,
// documentation, discard, NAT64/6to4/Teredo (embed an IPv4 address that
// could be private) and IPv4-mapped addresses are all refused. Only global
// unicast destinations may be pinned.
for(const range of ["::/128","::1/128","64:ff9b::/96","64:ff9b:1::/48","100::/64","2001::/32","2001:db8::/32","2002::/16","fc00::/7","fe80::/10","ff00::/8","::ffff:0:0/96"]){
  const [ip,bits]=range.split("/");
  blocked6.addSubnet(ip,Number(bits),"ipv6");
}
const hostname = h => typeof h==="string" && h.length<=253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(h);

// One endpoint token: host[:port][/tls|/starttls|/tls6|/starttls6]
//   tls      implicit TLS (default; IMAP 993, SMTP 465)
//   starttls cleartext connect, mandatory STARTTLS upgrade (IMAP 143, SMTP 587)
//   suffix 6 prefer IPv6 when both families resolve (default prefers IPv4)
// Plaintext without STARTTLS is never allowed.
function parseEndpointToken(token,kind){
  const match=/^([a-z0-9.-]+)(?::(\d{1,5}))?(?:\/(tls|starttls)(6)?)?$/.exec(token||"");
  if(!match||!hostname(match[1])) throw Error();
  const security=match[3]||"tls";
  const port=match[2]?Number(match[2]):(kind==="imap"?(security==="tls"?993:143):(security==="tls"?465:587));
  if(!Number.isInteger(port)||port<1||port>65535) throw Error();
  return {host:match[1],port,security,family:match[4]?6:4};
}
function endpointConfig(pair,kind){
  const saved=pair?.[2]?.[kind];
  if(saved) return saved;
  return {host:kind==="imap"?pair[0]:pair[1],port:kind==="imap"?993:465,security:"tls",family:4};
}
function parseRules(text) {
  if(typeof text!=="string" || text.length>4096) throw Error();
  const rules = new Map();
  for(const line of text.trim().toLowerCase().split(/\r?\n/)){
    if(!line.trim()) continue;
    const [domain,imapToken,smtpToken,...rest]=line.trim().split(/\s+/);
    if(rest.length || !hostname(domain) || Object.hasOwn(presets,domain) || rules.has(domain)) throw Error();
    const imap=parseEndpointToken(imapToken,"imap");
    const smtp=smtpToken?parseEndpointToken(smtpToken,"smtp"):null;
    rules.set(domain,[imap.host,smtp?.host||"",{imap,smtp}]);
  }
  return rules;
}
function validate(a,rules) {
  if(typeof a.username!=="string" || a.username.length>254 || !/^[a-z0-9._%+-]+@[a-z0-9.-]+$/.test(a.username)) throw Error();
  const domain=a.username.split("@")[1];
  const pair=Object.hasOwn(presets,domain)?presets[domain]:rules.get(domain);
  if(!pair || pair[0]!==a.imapHost || (a.smtpHost && pair[1]!==a.smtpHost) || (a.sendEnabled && !a.smtpHost)) throw Error();
  // Port/security/family on the account must equal the preset/rule values:
  // members cannot point an approved host at an arbitrary port or downgrade
  // TLS. Accounts saved before these fields existed fall back to defaults.
  const imapCfg=endpointConfig(pair,"imap"), smtpCfg=endpointConfig(pair,"smtp");
  const matches=(cfg,port,security,family)=>
    (port===undefined||port===cfg.port)&&(security===undefined||security===cfg.security)&&(family===undefined||family===cfg.family);
  if(!matches(imapCfg,a.imapPort,a.imapSecurity,a.imapFamily)) throw Error();
  if(a.smtpHost&&!matches(smtpCfg,a.smtpPort,a.smtpSecurity,a.smtpFamily)) throw Error();
  if(typeof a.password!=="string" || !a.password.trim() || a.password.length>512 || /[\r\n\0]/.test(a.password)) throw Error();
  return {imap:imapCfg,smtp:a.smtpHost?smtpCfg:null};
}
// Resolve and pin a public address. Both A and AAAA are consulted; if any
// returned address is private/reserved the whole answer is refused (DNS
// rebinding guard), then one address of the preferred family is pinned
// while TLS still verifies against the hostname.
async function endpoint(host,options={}){
  if(!hostname(host)) throw Error();
  const opts=typeof options==="function"?{resolve4:options,resolve6:null}:options;
  const resolve4=opts.resolve4||dns.resolve4.bind(dns);
  const resolve6=opts.resolve6===null?null:(opts.resolve6||dns.resolve6.bind(dns));
  const settled=await Promise.allSettled([resolve4(host),...(resolve6?[resolve6(host)]:[])]);
  const ips=settled.flatMap(r=>r.status==="fulfilled"&&Array.isArray(r.value)?r.value:[]);
  if(!ips.length || ips.some(ip=>(!isIPv4(ip)&&!isIPv6(ip))||(isIPv6(ip)?blocked6:blocked4).check(ip,isIPv6(ip)?"ipv6":"ipv4"))) throw Error();
  const prefer6=opts.family===6;
  const chosen=ips.find(ip=>prefer6?isIPv6(ip):isIPv4(ip))||ips[0];
  const security=opts.security||"tls";
  return {host:chosen,servername:host,port:opts.port,family:isIPv6(chosen)?6:4,
    secure:security==="tls",requireTLS:security==="starttls",doSTARTTLS:security==="starttls",
    tls:{servername:host,rejectUnauthorized:true,minVersion:"TLSv1.2"}};
}
function accountEndpoint(a,kind,rules){
  // Without rules (unit paths) fall back to the fields stored on the account.
  if(rules) return validate(a,rules)[kind];
  return {host:kind==="imap"?a.imapHost:a.smtpHost,
    port:(kind==="imap"?a.imapPort:a.smtpPort)||(kind==="imap"?993:465),
    security:(kind==="imap"?a.imapSecurity:a.smtpSecurity)||"tls",
    family:(kind==="imap"?a.imapFamily:a.smtpFamily)||4};
}
async function inbox(a,fn,rules){
  const cfg=accountEndpoint(a,"imap",rules);
  const client=new ImapFlow({...await endpoint(cfg.host,cfg),auth:{user:a.username,pass:a.password},
    disableCompression:true,disableAutoIdle:true,logger:false,connectionTimeout:10000,greetingTimeout:10000,socketTimeout:15000,maxLiteralSize:4*1024*1024});
  client.on("error",()=>client.close());
  const timer=setTimeout(()=>client.close(),60000);
  try{
    await client.connect();
    const box=await client.mailboxOpen("INBOX",{readOnly:true});
    return await fn(client,box);
  } catch(error){ throw annotateRateLimit(error); }
  finally { clearTimeout(timer); client.close(); }
}
async function smtp(a,message,check=()=>true,rules){
  if(!a.sendEnabled || !a.smtpHost) throw Error();
  const cfg=accountEndpoint(a,"smtp",rules);
  const transport=nodemailer.createTransport({...await endpoint(cfg.host,cfg),auth:{user:a.username,pass:a.password},
    connectionTimeout:10000,greetingTimeout:10000,socketTimeout:20000,disableFileAccess:true,disableUrlAccess:true});
  try{
    if(!message) return await transport.verify();
    const {parseRecipients}=require("./outgoing-mail");
    const to=parseRecipients(message.to),cc=parseRecipients(message.cc),bcc=parseRecipients(message.bcc);
    if(!check() || !to.length) throw Error();
    return await transport.sendMail({from:a.username,to,cc,bcc,subject:message.subject,
      text:message.text,html:message.html,attachments:message.attachments,
      inReplyTo:message.inReplyTo,references:message.references,messageId:message.messageId,
      envelope:{from:a.username,to:[...to,...cc,...bcc]}});
  } catch(error){ throw annotateRateLimit(error); }
  finally {transport.close();}
}
async function verify(a,rules){
  await inbox(a,()=>true,rules);
  if(a.sendEnabled) await smtp(a,null,undefined,rules);
}
async function readBatch(a,client,box,extract,folder="INBOX"){
  const validity=String(box.uidValidity), last=Number(box.uidNext)-1;
  if(!/^\d+$/.test(validity)||!Number.isSafeInteger(last)||last<0) throw Error();
  const saved=a.syncCursor?.folders?.[folder]||(folder==="INBOX"&&a.syncCursor?.validity?a.syncCursor:null);
  const bootstrap=saved?.validity!==validity;
  const out={bootstrap,complete:true,cursor:{validity,uid:last},mails:[]};
  if(!box.exists || (!bootstrap && last<=saved.uid)) return out;
  const range=bootstrap? Math.max(1,box.exists-14)+":"+box.exists : (saved.uid+1)+":"+Math.min(last,saved.uid+499);
  const end=bootstrap?last:Math.min(last,saved.uid+499);
  const fetched=(await client.fetchAll(range,{uid:true,size:true,envelope:true,internalDate:true},{uid:!bootstrap})).filter(r=>r.uid<=end).sort((a,b)=>a.uid-b.uid);
  // A server may repeat a row within one FETCH response; keep one per UID.
  const rows=[...new Map(fetched.map(r=>[r.uid,r])).values()];
  out.cursor.uid=rows.length>15?rows[14].uid:end;
  if(out.cursor.uid<last)out.complete=false;
  for(const row of rows.slice(0,15)){
    let replies=row.envelope?.replyTo;
    let threadRefs=require('./mail-threads').imapLinks(row.envelope||{});
    let messageId=require("./outgoing-mail").validMessageId(row.envelope?.messageId);
    let inReplyTo=require("./outgoing-mail").validMessageId(row.envelope?.inReplyTo);
    let references=[];
    let body="",subject=row.envelope?.subject||"",sender=row.envelope?.from?.[0]?.address||"",attachments=[];
    if(row.size<=3*1024*1024){
      const item=await client.fetchOne(String(row.uid),{source:true},{uid:true});
      if(!Buffer.isBuffer(item?.source) || item.source.length < row.size) throw Error("邮件内容未完整返回");
      const parsed=await simpleParser(item.source,{skipTextToHtml:true,skipImageLinks:true});
      threadRefs=require('./mail-threads').imapLinks(parsed);
      messageId=require("./outgoing-mail").validMessageId(parsed.messageId)||messageId;
      inReplyTo=require("./outgoing-mail").validMessageId(parsed.inReplyTo)||inReplyTo;
      references=[parsed.references].flat().map(id=>require("./outgoing-mail").validMessageId(id)).filter(Boolean).slice(-20);
      body=(parsed.text||"").slice(0,120000);
      subject=parsed.subject||subject;
      sender=parsed.from?.text||sender;
      if(parsed.replyTo)replies=parsed.replyTo.value||[];
      attachments=parsed.attachments.map(x=>({name:x.filename,size:x.size,contentType:x.contentType}));
    } else body="邮件超过 3 MiB，请在原邮箱查看正文及附件。";
    const id=(folder==="JUNK"?"imap_junk_":"imap_")+validity+"_"+row.uid;
    const {code,codeType,links}=extract(subject,body,body);
    out.mails.push({id,threadRefs,messageId,inReplyTo,references,providerMessageId:id,account:a.username,provider:"imap",...(folder==="JUNK"?{folder:"junk"}:{}),sender,...(replies?{replyTo:replies.length===1?replies[0]?.address||"":""}:{}),recipient:a.username,subject,content:body,
      preview:body.slice(0,150),receivedAt:new Date(row.internalDate||Date.now()).toISOString(),code,codeType,links,attachments,hasAttachments:attachments.length>0});
  }
  return out;
}
async function junkBox(client){
  if(typeof client.list!=="function")return null;
  const boxes=await client.list().catch(()=>[]);
  const junk=boxes.find(box=>box.specialUse==="\\Junk");
  return junk?client.mailboxOpen(junk.path,{readOnly:true}):null;
}
// Item 14: sync INBOX plus the server junk folder (verification codes often
// land there), each with its own UID cursor. Junk failures never fail the
// INBOX sync; junk mail is stored as junk and does not notify (server merge).
const fetchMail=(a,extract,rules)=>inbox(a,async(client,box)=>{
  const inboxResult=await readBatch(a,client,box,extract,"INBOX");
  const folders={INBOX:inboxResult.cursor};
  let mails=inboxResult.mails,complete=inboxResult.complete;
  try{
    const junk=await junkBox(client);
    if(junk){
      const junkResult=await readBatch(a,client,junk,extract,"JUNK");
      folders.JUNK=junkResult.cursor;
      mails=mails.concat(junkResult.mails);
      complete=complete&&junkResult.complete;
    }
  }catch{/* junk is best-effort */}
  return {bootstrap:inboxResult.bootstrap,complete,cursor:{folders},mails};
},rules);
async function readAttachments(client,box,source){
  const match=/^imap_(?:junk_)?(\d+)_(\d+)$/.exec(source);
  if(!match||String(box.uidValidity)!==match[1])throw Error();
  const uid=match[2];
  const info=await client.fetchOne(uid,{size:true,uid:true},{uid:true});
  if(String(info?.uid)!==uid||!Number.isSafeInteger(info.size)||info.size>3*1024*1024)throw Error();
  const raw=await client.fetchOne(uid,{source:true,uid:true},{uid:true});
  if(String(raw?.uid)!==uid||!Buffer.isBuffer(raw.source)||raw.source.length!==info.size)throw Error();
  const parsed=await simpleParser(raw.source,{skipTextToHtml:true,skipImageLinks:true});
  return parsed.attachments.map(x=>({id:x.checksum,name:x.filename,size:x.content.length,load:async()=>x.content}));
}
const attachments=(a,source,rules)=>inbox(a,async(client,box)=>{
  if(/^imap_junk_/.test(source)){
    const junk=await junkBox(client);
    if(!junk)throw Error();
    return readAttachments(client,junk,source);
  }
  return readAttachments(client,box,source);
},rules);
module.exports={attachments,readAttachments,validate,parseRules,parseEndpointToken,endpointConfig,endpoint,verify,fetchMail,smtp,readBatch,presets};

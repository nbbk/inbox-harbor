'use strict';
const {hashToken}=require('./auth');
const {isQuiet,explainMatches}=require('./notification-policy');

function registerAlerts(app,storage,features,readToken,policyFor){
  const push=require('./web-push').register(app,storage,features,readToken,policyFor);
  const clients=new Set();
  const valid=storage.db.prepare('SELECT 1 FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.user_id=? AND u.enabled=1 AND s.expires_at>?');
  const alive=c=>valid.get(c.hash,c.user,new Date().toISOString());
  function close(c){
    clients.delete(c);
    if(!c.res.destroyed)c.res.end();
  }
  function write(c,data){
    if(c.res.destroyed||!c.res.write(data))close(c);
  }
  app.get('/api/v1/browser-alerts',(req,res)=>{
    const audio=req.get('X-Alert-Audio');
    if(!req.user||!features.enabled('notifications'))return res.status(403).end();
    if(req.get('X-InboxHarbor-User')!==req.user.id)return res.status(403).end();
    const user=req.user.id;
    if(clients.size>=500||[...clients].filter(c=>c.user===user).length>=12)return res.status(429).end();
    const client={res,user,audio:audio==='1',hash:hashToken(readToken(req))};
    res.set({'Content-Type':'text/event-stream','Cache-Control':'private, no-store, no-transform','X-Accel-Buffering':'no'});
    clients.add(client);
    res.once('close',()=>clients.delete(client));
    write(client,'retry: 10000\n: connected\n\n');
  });
  const timer=setInterval(()=>{
    for(const c of clients){
      try{
        if(!features.enabled('notifications')||!alive(c))close(c);
        else write(c,': heartbeat\n\n');
      }catch{close(c);}
    }
  },25000).unref();
  function publish(user,mails){
    if(!mails.length||!features.enabled('notifications'))return;
    const devices=new Map();
    for(const c of clients){
      if(c.user!==user)continue;
      if(!alive(c)){close(c);continue;}
      if(!devices.has(c.hash)||c.audio)devices.set(c.hash,c);
    }

    const policy=policyFor(user);
    if(isQuiet(policy))return;
    const count=mails.filter(mail=>{
      const result=explainMatches(policy,mail,[]);
      return result.fallback||result.rules.some((r,i)=>!r.reasons.length&&policy.rules[i].channelIds.length>0);
    }).length;
    if(count)void push(user,devices);
    if(count)for(const c of devices.values())write(c,'data: '+JSON.stringify({count})+'\n\n');
  }
  return {publish,stop(){clearInterval(timer);for(const c of clients)close(c);}};
}
module.exports={registerAlerts};

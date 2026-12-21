'use strict';
// No Cache Storage, background sync or API interception. Only a fresh root navigation can fall back.
self.addEventListener('fetch',event=>{
  const request=event.request;
  if(request.method!=='GET'||request.mode!=='navigate'||request.url!==self.location.origin+'/')return;
  event.respondWith(fetch(request,{cache:'no-store'}).catch(()=>new Response(
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>连接暂不可用</title><style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 16px;color:#eef4fb;font:16px/1.75 Inter,system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;background:radial-gradient(560px 280px at 88% 14%,rgba(238,195,98,.16),transparent 65%),linear-gradient(180deg,#040a18 0%,#082e63 46%,#0b3d84 74%,#071426 100%)}main{width:min(440px,100%);padding:34px 32px;background:linear-gradient(160deg,#1a3052,#0d1e36 55%,#0a1830);border:1px solid rgba(255,255,255,.22);border-radius:22px;box-shadow:0 24px 60px rgba(2,8,20,.45),inset 0 1px 0 rgba(255,255,255,.25);-webkit-backdrop-filter:blur(22px) saturate(170%);backdrop-filter:blur(22px) saturate(170%)}h1{font-size:24px;margin:0 0 10px;color:#fff}h2{font-size:18px;margin:26px 0 8px;padding-top:20px;border-top:1px solid rgba(238,195,98,.35);color:#fff}p{color:#c9daec;margin:0 0 18px}a{display:inline-block;padding:9px 22px;border-radius:999px;background:linear-gradient(145deg,#f4d89a,#eec362 55%,#c99b3f);color:#231a05;font-weight:650;text-decoration:none}</style></head><body><main><h1>暂时无法连接站点</h1><p>请检查网络或稍后重试。离线页面不提供邮件和账户数据。</p><a href="/">重新连接</a><section lang="en"><h2>Connection unavailable</h2><p>Check your connection or try again later. Mail and account data are unavailable offline.</p><a href="/">Reconnect</a></section></main></body></html>',
    {status:503,headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'"}}
  )));
});

self.addEventListener('push',event=>{
  event.waitUntil(self.registration.showNotification('有新邮件',{body:'打开应用查看',tag:'ih-new-mail'}));
});
self.addEventListener('notificationclick',event=>{
  event.notification.close();
  event.waitUntil(self.clients.openWindow('/'));
});

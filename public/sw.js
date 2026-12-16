'use strict';
// No Cache Storage, background sync or API interception. Only a fresh root navigation can fall back.
self.addEventListener('fetch',event=>{
  const request=event.request;
  if(request.method!=='GET'||request.mode!=='navigate'||request.url!==self.location.origin+'/')return;
  event.respondWith(fetch(request,{cache:'no-store'}).catch(()=>new Response(
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>连接暂不可用</title><main><h1>暂时无法连接站点</h1><p>请检查网络或稍后重试。离线页面不提供邮件和账户数据。</p><a href="/">重新连接</a><section lang="en"><h2>Connection unavailable</h2><p>Check your connection or try again later. Mail and account data are unavailable offline.</p><a href="/">Reconnect</a></section></main></html>',
    {status:503,headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'; base-uri 'none'; frame-ancestors 'none'"}}
  )));
});

self.addEventListener('push',event=>{
  event.waitUntil(self.registration.showNotification('有新邮件',{body:'打开应用查看',tag:'ih-new-mail'}));
});
self.addEventListener('notificationclick',event=>{
  event.notification.close();
  event.waitUntil(self.clients.openWindow('/'));
});

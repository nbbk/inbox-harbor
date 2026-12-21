(() => {
  const root = document.getElementById("harbor-ui");
  let currentUser = null;
  let installEvent=null;
  const standalone=matchMedia("(display-mode: standalone)");
  function updateInstall(){
    const panel=document.getElementById("ih-install");
    if(!panel)return;
    const installed=standalone.matches||navigator.standalone===true;
    const button=panel.querySelector("button");
    button.hidden=installed||!installEvent;
    const status=panel.querySelector("[role=status]");
    if(installed)mailLabel(status,"当前已在独立窗口中运行。","Running in a standalone window.");
    else if(!window.isSecureContext)mailLabel(status,"请通过 HTTPS 打开站点。","Open this site over HTTPS.");
    else if(installEvent)mailLabel(status,"浏览器已提供安装选项。","Your browser offers installation.");
    else mailLabel(status,"如果没有安装按钮，请使用浏览器菜单中的安装或添加到主屏幕。","If there is no install button, choose Install or Add to Home Screen in the browser menu.");
  }
  window.addEventListener("beforeinstallprompt",e=>{
    e.preventDefault();installEvent=e;updateInstall();
  });
  window.addEventListener("appinstalled",()=>{installEvent=null;updateInstall();});
  standalone.addEventListener("change",updateInstall);
  function installPanel(){
    const panel=element("section","ih-card");
    panel.id="ih-install";
    const status=element("p","ih-muted");
    status.setAttribute("role","status");
    const install=element("button","ih-button","安装到此设备");
    install.hidden=true;
    install.onclick=async()=>{
      const prompt=installEvent;
      if(!prompt)return;
      installEvent=null;install.hidden=true;
      try{
        await prompt.prompt();
        const {outcome}=await prompt.userChoice;
        if(outcome==="accepted")mailLabel(status,"已接受安装，请查看设备应用列表。","Installation accepted. Check your device app list.");
        else mailLabel(status,"已取消，可通过浏览器菜单安装。","Cancelled. You can install from the browser menu.");
      }catch{mailLabel(status,"请通过浏览器菜单尝试安装。","Try installing from the browser menu.");}
    };
    panel.append(element("h2","","安装应用"),status,install,
      element("p","ih-muted","iPhone 或 iPad 可用 Safari 的分享菜单添加到主屏幕。安装后仍需联网使用邮箱。请勿在公共设备保留登录。"));
    mailLabel(install,"安装到此设备","Install on this device");
    mailLabel(panel.firstChild,"安装应用","Install app");
    mailLabel(panel.lastChild,panel.lastChild.textContent,"On iPhone or iPad, choose Add to Home Screen from the Safari share menu. Mail requires an internet connection. Sign out on shared devices.");
    return panel;
  }
  function connectionBanner(shell){
    const banner=element("p","ih-card");
    banner.setAttribute("role","status");
    banner.id="ih-network";
    banner.hidden=navigator.onLine!==false;
    mailLabel(banner,"网络已断开，当前内容可能过时。请保留本页，联网后核对草稿和已发送记录。","Offline. Content may be out of date. Keep this tab open and check drafts and sent messages after reconnecting.");
    shell.querySelector(".ih-head").after(banner);
  }
  window.addEventListener("offline",()=>{
    stopRefresh();
    const banner=document.getElementById("ih-network");
    if(banner)banner.hidden=false;
  });
  window.addEventListener("online",()=>{
    const banner=document.getElementById("ih-network");
    if(banner)banner.hidden=true;
    if(failedList?.manual&&mailState.interval&&mayRefresh(true))void failedList();
    void flushWriteQueue();
    scheduleRefresh(1000);
  });
  if(window.isSecureContext&&"serviceWorker" in navigator){
    navigator.serviceWorker.register("/sw.js",{updateViaCache:"none"}).catch(()=>{});
  }

  let pendingRecoveryCodes = null;
  let branding = { siteName: "InboxHarbor", logoDataUrl: "" };
  let authConfig = { ownerInitialized: true, allowPublicRegistration: false };
  const pendingInviteToken = new URLSearchParams(location.search).get("invite") || "";
  if (pendingInviteToken) history.replaceState({}, "", location.pathname);
  let catalog = {};
  let config = { includeFullBody: false, shareLinkDays: 30, channels: [] };
  let mailState = {
    mails: [],
    accounts: [],
    category: "全部",
    account: "全部",
    query: "",
    sender: "",
    dateFrom: "",
    dateTo: "",
    unread: "",
    starred: "",
    selectedIds: [],
    selectedId: "",
    page: 1,
    pageSize: 50,
    pagination: { page: 1, pageSize: 50, total: 0, totalPages: 1 },
    facets: {},
  };
  let mailTimer,refreshGeneration=0,mailLoading=0;
  const readingKey=()=>"inboxharbor.reading."+currentUser.id;
  function filterKey(){
    return JSON.stringify(["category","account","query","sender","dateFrom","dateTo","unread","starred","pageSize"].map(key=>mailState[key]));
  }
  function position(){
    return {id:mailState.selectedId,page:mailState.page,
      reader:document.getElementById("ih-mail-reader")?.scrollTop||0,
      list:document.getElementById("ih-mail-list")?.scrollTop||0};
  }
  function rememberReading(){
    if(!currentUser||!document.querySelector("#ih-overview.active")||mailState.searchTimer||mailLoading||failedList)return;
    try{
      if(mailState.selectedId)sessionStorage.setItem(readingKey(),JSON.stringify({...position(),filters:filterKey()}));
      else sessionStorage.removeItem(readingKey());
    }catch{}
  }
  function resumeReading(){
    try{
      const value=JSON.parse(sessionStorage.getItem(readingKey()));
      sessionStorage.removeItem(readingKey());
      if(value?.filters===filterKey()&&Number.isSafeInteger(value.page)&&value.page>0&&value.page<=100000&&
        typeof value.id==="string"&&value.id.length<=256&&Number.isFinite(value.reader)&&Number.isFinite(value.list))return value;
    }catch{}
  }
  let listRead=null,failedList=null;
  function cancelListRead(){
    if(listRead){
      clearTimeout(listRead.slow);
      clearTimeout(listRead.limit);
      listRead.controller.abort();
      listRead=null;
    }
    failedList=null;
    mailLoading=0;
    refreshNotice("");
  }
  function listNotice(zh,en,retry){
    const node=document.getElementById("ih-refresh-notice");
    if(!node)return;
    node.replaceChildren(mailLabel(element("span",""),zh,en));
    if(retry){
      const button=mailLabel(element("button","ih-button ih-button-quiet"),"重试加载列表","Retry loading mail");
      button.type="button";
      button.onclick=retry;
      node.append(" ",button);
    }
  }
  function refreshNotice(text){
    const node=document.getElementById("ih-refresh-notice");
    if(node)node.textContent=text;
  }
  function mayRefresh(reconnecting=false){
    return currentUser&&!document.hidden&&document.querySelector("#ih-overview.active")&&
      (reconnecting||!failedList)&&!mailLoading&&!mailState.searchTimer&&!batchBusy&&!mailState.selectedIds.length&&!mailState.writing&&
      !document.querySelector("#ih-overview :is(input,select,textarea):focus:not(#ih-auto-refresh),dialog[open]")&&
      !document.getElementById("ih-mail-refresh")?.disabled&&!window.getSelection()?.toString();
  }
  function stopRefresh(){
    clearTimeout(mailTimer);refreshGeneration++;
  }
  function scheduleRefresh(delay){
    stopRefresh();
    if(navigator.onLine===false||!currentUser||!mailState.interval||document.hidden||!document.querySelector("#ih-overview.active"))return;
    const generation=refreshGeneration;
    mailTimer=setTimeout(async()=>{
      try{
        if(mayRefresh())await loadMailPage(mailState.page,"auto");
      }finally{if(generation===refreshGeneration)scheduleRefresh();}
    },delay??mailState.interval*1000);
  }
  window.addEventListener("pagehide",()=>{rememberReading();stopRefresh();localAlerts?.pause();});
  window.addEventListener("pageshow",event=>{if(event.persisted){scheduleRefresh(1000);localAlerts?.resume();}});
  let mailRequestSequence = 0;
  let activeLoadSequence = 0;
  let sessionEpoch = 0;
  let historySequence = 0;
  let historyPage = 1;
  let rulesLoaded = false, rulesSequence = 0, batchBusy = false;
  const preferenceKey = () => currentUser ? `inboxharbor.mail-preferences.${currentUser.id}` : "";
  function readPreferences() {
    try { const value = JSON.parse(localStorage.getItem(preferenceKey()) || "{}"); return value && typeof value === "object" && !Array.isArray(value) ? value : {}; } catch { return {}; }
  }
  function writePreferences() {
    try {
      const value = { textSize:mailState.textSize,readerKeys:mailState.readerKeys,interval:mailState.interval, category: mailState.category, account: mailState.account, query: mailState.query, sender: mailState.sender, dateFrom: mailState.dateFrom, dateTo: mailState.dateTo, unread: mailState.unread, starred: mailState.starred, pageSize: mailState.pageSize };
      localStorage.setItem(preferenceKey(), JSON.stringify(value));
    } catch {}
  }
  function restorePreferences() {
    const value = readPreferences();
    mailState.textSize=[12,14,16,18,20,22,24,26,28,30].includes(value.textSize)?value.textSize:16;
    mailState.readerKeys=value.readerKeys===true;
    for (const key of ["category","account","query","sender","dateFrom","dateTo","unread","starred","pageSize"]) if (value[key] !== undefined) mailState[key] = value[key];
    if (!["全部","已发送","验证码","通知","账单","社交","推广","其他","垃圾邮件"].includes(mailState.category)) mailState.category = "全部";
    for (const key of ["unread","starred"]) if (![ "", "true", "false" ].includes(String(mailState[key]))) mailState[key] = "";
    for (const key of ["account","query","sender","dateFrom","dateTo"]) mailState[key] = typeof mailState[key] === "string" ? mailState[key].slice(0,500) : (key === "account" ? "全部" : "");
    for (const key of ["dateFrom","dateTo"]) if (!/^\d{4}-\d{2}-\d{2}$/.test(mailState[key])) mailState[key] = "";
    mailState.pageSize = [20,50,100].includes(Number(mailState.pageSize)) ? Number(mailState.pageSize) : 50;
    mailState.interval=[0,30,60,120,300].includes(value.interval)?value.interval:60;
    mailState.page = 1; mailState.selectedId = "";
  }
  function resetMailState() {
    cancelListRead();
    clearTimeout(mailState.searchTimer);
    mailState = { mails: [], accounts: [], category:"全部", account:"全部", query:"", sender:"", dateFrom:"", dateTo:"", unread:"", starred:"", selectedIds:[], selectedId:"", page:1, pageSize:50, pagination:{page:1,pageSize:50,total:0,totalPages:1}, facets:{} };
    ++activeLoadSequence; ++mailRequestSequence; ++historySequence; ++rulesSequence;
    rulesLoaded = false; batchBusy = false;
    allAccounts = []; groupFilter=""; providerFilter = "all"; statusFilter = "all"; searchQuery = ""; accountPage = 1;
    catalog = {}; config = { includeFullBody:false, shareLinkDays:30, channels:[] };
  }
  const esc = (value) => String(value || "");

  // Items 26/27/31: language-aware dates, unified toast feedback (dangerous
  // confirmations keep a dialog via confirmAction), and the offline write
  // queue. `english` is declared later, so read the stored language here.
  const isEnglish=()=>{try{return localStorage.getItem("inboxharbor.language")==="en";}catch{return false;}};
  const fmtDateTime=value=>{const d=new Date(value);return Number.isNaN(d.getTime())?"":d.toLocaleString(isEnglish()?"en":"zh-CN");};
  const fmtDate=value=>{const d=new Date(value);return Number.isNaN(d.getTime())?"":d.toLocaleDateString(isEnglish()?"en":"zh-CN");};
  const fmtTime=value=>{const d=new Date(value);return Number.isNaN(d.getTime())?"":d.toLocaleTimeString(isEnglish()?"en":"zh-CN");};
  function toast(message,kind="info"){
    let box=document.getElementById("ih-toasts");
    if(!box){box=element("div","ih-toasts");box.id="ih-toasts";box.setAttribute("aria-live","polite");document.body.append(box);}
    const item=element("div","ih-toast ih-toast-"+kind,String(message||""));
    item.setAttribute("role",kind==="error"?"alert":"status");
    const close=element("button","ih-toast-close","×");close.type="button";
    close.setAttribute("aria-label",isEnglish()?"Dismiss":"关闭提示");
    close.onclick=()=>item.remove();
    item.append(close);box.append(item);
    while(box.children.length>4)box.firstChild.remove();
    setTimeout(()=>item.remove(),kind==="error"?8000:4500);
  }
  const toastError=error=>toast(error?.message||String(error||""),"error");
  // Single entry for consequential confirmations; keeps a modal dialog.
  const confirmAction=message=>window.confirm(message);
  // Error/status text also goes through toast so feedback is consistent;
  // inline status nodes remain for progress/success context in dialogs.
  function statusError(status,error){
    const message=error?.message||String(error||"");
    if(status)status.textContent=message;
    toast(message,"error");
  }
  const writeQueue=()=>{
    if(!currentUser||!window.IH_WRITE_QUEUE)return null;
    try{return window.IH_WRITE_QUEUE.createQueue(localStorage,"inboxharbor.write-queue."+currentUser.id);}catch{return null;}
  };
  let flushingQueue=false;
  async function flushWriteQueue(){
    const queue=writeQueue();
    if(!queue||flushingQueue||navigator.onLine===false)return;
    if(!queue.list().length)return;
    flushingQueue=true;
    try{
      const result=await window.IH_WRITE_QUEUE.flush(queue,async entry=>{
        const r=await fetch(entry.url,{method:entry.method,credentials:"same-origin",
          headers:{"Content-Type":"application/json",...(currentUser?{"X-InboxHarbor-User":currentUser.id}:{})},
          body:entry.body||undefined});
        if(r.status===401)throw new Error("unauthorized");
        return {status:r.status};
      });
      if(result.done)toast(isEnglish()?result.done+" queued change(s) applied.":"已自动重试并完成 "+result.done+" 项暂存操作。","success");
      if(result.dropped)toast(isEnglish()?result.dropped+" queued change(s) were rejected; please check the current state.":"有 "+result.dropped+" 项暂存操作被拒绝，请核对当前状态。","error");
      if(result.done&&document.querySelector("#ih-overview.active"))void loadMailPage(mailState.page||1,"auto").catch(()=>{});
    }catch{}finally{flushingQueue=false;}
  }
  function request(url, opts = {}) {
    const epoch = sessionEpoch;
    const method=(opts.method||"GET").toUpperCase();
    return fetch(url, {
      ...opts,
      headers: {
        "Content-Type": "application/json",
        ...(opts.headers || {}),
        ...(currentUser?{"X-InboxHarbor-User":currentUser.id}:{}),
      },
      credentials: "same-origin",
    }).then(async (r) => {
      const text = await r.text();
      if (epoch !== sessionEpoch) throw new Error(isEnglish()?"The session changed. Please use the current page.":"会话已切换，请使用当前页面。");
      let body = {};
      try {
        body = text ? JSON.parse(text) : {};
      } catch {
        body = { message: isEnglish()?"Unexpected server response (HTTP "+r.status+")":`服务返回异常（HTTP ${r.status}）` };
      }
      if (!r.ok) {
        if (r.status === 401 && (body.sessionChanged||!url.startsWith("/api/auth/"))) lock(!body.sessionChanged);
        // Item 26: render the stable error code in the UI language; never
        // show a raw Chinese server message in English mode.
        const code=body.code||window.IH_ERRORS?.classify(r.status,body.message);
        const message=window.IH_ERRORS?window.IH_ERRORS.text(code,isEnglish(),body.message):(body.message||"Request failed");
        const hint=body.error?.hint&&!(isEnglish()&&window.IH_ERRORS?.hasCjk(body.error.hint))?body.error.hint:"";
        throw Object.assign(new Error([message,hint].filter(Boolean).join(isEnglish()?": ":"：")),{responseCode:code,publishedId:body.publishedId,status:r.status});
      }
      if(isEnglish()&&body.message&&window.IH_ERRORS?.hasCjk(body.message))
        body={...body,message:window.IH_ERRORS.text(body.code||window.IH_ERRORS.classify(200,body.message),true)};
      return body;
    }).catch(error=>{
      // Item 31: network-level failure of an idempotent write is queued
      // for automatic retry on reconnect (see write-queue.js contract).
      const networkFailure=error instanceof TypeError||navigator.onLine===false;
      if(networkFailure&&epoch===sessionEpoch&&window.IH_WRITE_QUEUE?.queueable(method,url,opts.body)){
        const queue=writeQueue();
        if(queue&&queue.enqueue(method,url,opts.body)){
          const queued=new Error(window.IH_ERRORS?window.IH_ERRORS.text("QUEUED_OFFLINE",isEnglish()):"Queued offline");
          queued.queued=true;
          throw queued;
        }
      }
      if(error instanceof TypeError)
        throw Object.assign(new Error(window.IH_ERRORS?window.IH_ERRORS.text("NETWORK",isEnglish()):error.message),{cause:error});
      throw error;
    });
  }
  window.addEventListener("storage",event=>{
    if(currentUser&&(event.key===null||event.key==="inboxharbor.active-user")&&event.newValue!==currentUser.id)lock(false);
  });
  const privacyKey=()=> "ih.privacy."+currentUser.id;
  function clearPrivacy(){
    if(currentUser)try{sessionStorage.removeItem(privacyKey());}catch{}
    const screen=document.getElementById("ih-privacy-screen");
    if(screen){screen.close();screen.remove();}
  }
  function coverPrivacy(){
    if(!currentUser||document.getElementById("ih-privacy-screen")?.open)return;
    const screen=element("dialog");
    screen.id="ih-privacy-screen";
    screen.setAttribute("aria-label","隐私模式");
    const resume=element("button","ih-button","恢复显示");
    resume.type="button";
    resume.onclick=clearPrivacy;
    screen.append(element("h2","","已隐藏页面内容"),element("p","","仅遮挡此标签页，任何人均可恢复显示。离开设备请锁屏。"),resume);
    screen.oncancel=e=>e.preventDefault();
    document.body.append(screen);
    screen.showModal();
    try{sessionStorage.setItem(privacyKey(),"on");}catch{}
    // Later async dialogs enter the browser top layer above the current modal.
    const observer=new MutationObserver(records=>{
      if(!screen.open)return;
      if(records.some(r=>r.target!==screen&&r.target.matches?.("dialog:modal"))){
        screen.close();screen.showModal();
      }
    });
    observer.observe(document.body,{subtree:true,attributes:true,attributeFilter:["open"]});
    screen.onclose=()=>{
      if(screen.open)return;
      observer.disconnect();screen.remove();
    };
  }
  document.addEventListener("keydown",e=>{
    if(!currentUser||e.repeat||e.isComposing||!e.altKey||!e.shiftKey||e.ctrlKey||e.metaKey||e.code!=="KeyH")return;
    e.preventDefault();e.stopImmediatePropagation();coverPrivacy();
  },true);
  function autoCover(){
    if(currentUser&&appearance.privacy==="on")coverPrivacy();
  }
  document.addEventListener("visibilitychange",()=>{if(document.hidden)autoCover();});
  window.addEventListener("pagehide",autoCover);
  function lock(broadcast=true) {
    clearPrivacy();
    clearTimeout(reminderTimer);reminderStamp=0;
    stopHealthWatch();
    localAlerts?.stop();localAlerts=null;
    document.querySelectorAll(".ih-compose-dialog,.ih-draft-dialog,.ih-template-dialog,.ih-trash-dialog,.ih-reading-dialog").forEach(node=>node.remove());
    const leaving=currentUser?.id;
    stopRefresh();cancelListRead();
    try{if(currentUser)sessionStorage.removeItem(readingKey());}catch{}
    codesController?.stop();codesController=null;
    ++sessionEpoch;
    currentUser = null;
    appearance={};applyAppearance();
    pendingRecoveryCodes = null;
    resetMailState();
    try { if(broadcast&&leaving&&localStorage.getItem("inboxharbor.active-user")===leaving)localStorage.removeItem("inboxharbor.active-user"); } catch {}
    root.querySelector(".ih-recovery-notice")?.remove();
    renderLock();
  }
  function applyBranding() {
    const siteName = branding.siteName || "InboxHarbor";
    document.title = siteName;
    root.querySelectorAll(".ih-brand, .ih-lock h1").forEach(node => node.title = siteName);
    root.querySelectorAll("[data-site-name]").forEach(node => { node.textContent = siteName; });
    root.querySelectorAll(".ih-mark img, .ih-logo-preview img").forEach(image => { image.alt = siteName + " Logo"; });
    const iconHref = branding.logoDataUrl || "/site-icon";
    for (const rel of ["icon", "apple-touch-icon"]) {
      let link = document.head.querySelector('link[rel="' + rel + '"]');
      if (!link) { link = document.createElement("link"); link.rel = rel; document.head.append(link); }
      if (link.getAttribute("href") !== iconHref) link.href = iconHref;
    }
  }
  function brandMark() {
    const mark = element("span", "ih-mark");
    if (branding.logoDataUrl) {
      const image = document.createElement("img");
      image.src = branding.logoDataUrl;
      image.alt = (branding.siteName || "InboxHarbor") + " Logo";
      mark.append(image);
    } else mark.textContent = "IH";
    return mark;
  }
  function refreshBrandMarks() {
    root.querySelectorAll(".ih-mark:not(.ih-logo-preview .ih-mark)").forEach(mark => mark.replaceWith(brandMark()));
  }

  function legalLinks() {
    const nav = element('nav', 'ih-legal-links'); nav.setAttribute('aria-label', '政策与条款');
    nav.style.cssText = 'display:flex;justify-content:center;flex-wrap:wrap;gap:12px 24px;margin-top:22px;font-size:13px;line-height:1.8';
    for (const [text, href] of [['隐私权政策','/privacy'],['服务条款','/terms']]) { const a = element('a','',text); a.href = href; nav.append(a); }
    return nav;
  }
  const featureOn=key=>authConfig?.features?.[key]!==false;
  function applyFeatures(){
    localAlerts?.connect();
    for(const [selector,key] of [["#ih-compose","sending"],["#ih-compose-top","sending"],["#ih-add-imap","imap"],["#ih-csv","csvImport"],["#ih-export-profiles","profileExport"],["#ih-delete-account","selfDelete"],["#ih-invite-form","invitations"]]){
      const node=root.querySelector(selector);
      if(node)node.style.display=featureOn(key)?"":"none";
    }
    const add=root.querySelector("#ih-add");
    if(add)add.disabled=!featureOn("google")&&!featureOn("microsoft");
    root.querySelectorAll(".ih-test").forEach(btn=>btn.disabled=!featureOn("notifications"));
    root.querySelectorAll("[data-site-feature]").forEach(btn=>btn.disabled=!featureOn(btn.dataset.siteFeature));
    const notice=root.querySelector("#ih-notification-policy");
    if(notice)mailLabel(notice,!featureOn("notifications")?"全站通知已暂停，仍可管理渠道。":!featureOn("automation")?"自动通知已暂停，仍可管理和测试渠道。":!featureOn("sharing")?"公开分享已暂停，通知仅指向登录入口。":"",!featureOn("notifications")?"Site notifications paused. You can still manage channels.":!featureOn("automation")?"Automatic alerts paused. You can still manage and test channels.":!featureOn("sharing")?"Public sharing paused. Notifications link only to sign-in.":"");
  }
  function featurePanel(){
    const panel=element("section","ih-card");
    panel.id="ih-features";
    const options=[
      ["google","新增 Google OAuth 邮箱"],["microsoft","新增 Microsoft OAuth 邮箱"],["imap","新增及完成 IMAP 连接"],
      ["downloads","附件下载"],["csvImport","CSV 导入"],["profileExport","邮箱账户资料导出（JSON）"],["sending","邮箱发信及测试发送"],["automation","自动投递（定时发信和自动通知）"],["scheduledSend","允许定时发送"],["lookupApi","验证码快捷查询 API"],["notifications","通知推送、测试和重试"],
      ["sharing","公开邮件分享"],["invitations","创建及接受邀请"],["selfDelete","普通用户自助注销"]
    ];
    panel.innerHTML=`<h2>全站功能开关</h2><p class="ih-muted">默认全部开启。保存后服务端立即执行，其他已打开的页面刷新后更新入口。已开始的请求可能继续完成。公开注册在上方单独管理。</p>
      <fieldset disabled style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,230px),1fr));gap:14px;border:0;padding:12px 0;min-width:0"></fieldset>
      <p class="ih-muted">关闭自动投递会暂停自动通知和重试，保留手动发信、渠道测试、收信及备份的独立设置。关闭自动投递、定时发送或邮箱发信会停止所有待发预约。重新开启或撤销设置不会补发，用户可在定时发件箱转为草稿。关闭快捷查询 API 仅停用 /api/accounts/lookup，不影响网页验证码中心。该接口需要登录，每用户每分钟最多 30 次，全站 600 次。关闭资料导出会停用批量下载入口，用户仍能查看和复制本人可见的邮箱资料。暂停新增 OAuth 连接后，待授权及已撤销的邮箱不能完成绑定。保留刷新凭据的邮箱仍可收信与重新授权。发信与通知渠道分别控制。暂停通知时新邮件不会补推，已有待重试记录恢复后继续处理。</p>
      <p class="ih-muted">暂停分享后通知指向登录页。重新开启时，未过期且未撤销的旧链接可再次访问。暂停邀请不会撤销已有邀请。</p>
      <div class="ih-org-bar"><button class="ih-button">保存功能开关</button><button class="ih-button ih-button-quiet">恢复全部开启</button><button class="ih-button ih-button-quiet">撤销上次更改</button><button class="ih-button ih-button-quiet">重新读取开关</button></div><p role="status"></p>`;
    const fields=panel.querySelector("fieldset"),buttons=[...panel.querySelectorAll("button")],status=panel.querySelector("[role=status]");
    const names={google:"Add Google OAuth accounts",microsoft:"Add Microsoft OAuth accounts",imap:"Add or finish IMAP connections",downloads:"Download attachments",csvImport:"Import CSV",profileExport:"Export account profiles (JSON)",sending:"Send mail and test messages",automation:"Automatic delivery (scheduled mail and alerts)",scheduledSend:"Schedule mail",lookupApi:"Verification code lookup API",notifications:"Push notifications, tests and retries",sharing:"Public mail sharing",invitations:"Create and accept invitations",selfDelete:"Allow members to delete their accounts"};
    mailLabel(panel.firstChild,"全站功能开关","Site features");
    const [intro,effects,sharing]=panel.querySelectorAll("p.ih-muted");
    mailLabel(intro,intro.textContent,"All features are enabled by default. Changes apply on the server immediately. Refresh other open pages to update controls. Requests in progress may finish. Public registration is managed separately above.");
    mailLabel(effects,effects.textContent,"Pausing automatic delivery stops alerts and retries. Manual mail, channel tests, sync and backups remain separately controlled. Disabling automatic delivery, scheduling or sending stops all pending deliveries. Re-enabling or undoing will not send them. Users can move them to drafts from Scheduled. Disabling lookup only affects /api/accounts/lookup. The web code center stays available. Lookup requires sign-in and allows 30 requests per user and 600 per site each minute. Disabling export removes bulk downloads. Users can still view and copy their own visible account details. Pausing new OAuth connections blocks pending and revoked accounts from linking. Accounts with stored refresh credentials can still retrieve mail and reauthorize. Sending and notifications are separate. New alerts missed during a pause are not replayed. Pending retries resume when enabled.");
    mailLabel(sharing,sharing.textContent,"When sharing is paused, notifications point to sign-in. Re-enabling sharing restores unexpired links that have not been revoked. Pausing invitations does not revoke existing invitations.");
    const captions=["Save features","Enable all","Undo last change","Reload features"];
    buttons.forEach((button,i)=>mailLabel(button,button.textContent,captions[i]));
    for(const [id,name] of options){
      const label=element("label",""),input=element("input","");
      input.type="checkbox";input.name=id;input.style.cssText="width:16px;height:16px;accent-color:#127ca3;vertical-align:middle";
      label.append(input," "+name);fields.append(label);
      mailLabel(label," "+name," "+names[id],"last");
    }
    const summary=element("p","ih-muted"),changes=element("ul","ih-feature-changes");
    summary.dataset.featureSource="";
    changes.setAttribute("aria-live","polite");
    fields.before(summary);
    fields.after(changes);
    let revision,canUndo,saved;
    const draft=()=>Object.fromEntries(options.map(([key])=>[key,fields.elements[key].checked]));
    function differences(target){
      return options.filter(([key])=>target[key]!==saved.values[key]).map(([key,name])=>[
        name+" · "+(target[key]?"关闭 → 开启":"开启 → 关闭"),
        names[key]+" · "+(target[key]?"Off → On":"On → Off")
      ]);
    }
    function preview(){
      if(!saved)return;
      const edits=differences(draft());
      changes.replaceChildren();
      for(const [zh,en] of edits)changes.append(mailLabel(element("li",""),"未保存 · "+zh,"Pending · "+en));
      buttons[0].disabled=!edits.length;
      buttons[1].disabled=!differences(saved.defaults).length;
    }
    fields.addEventListener("change",preview);
    async function run(action){
      const values=draft();
      if(saved){
        const dirty=differences(values).length>0;
        const discard=dirty&&action!=="save"?uiText("将放弃未保存的修改。\n","Unsaved changes will be discarded.\n"):"";
        if(action==="read"){
          if(discard&&!confirmAction(discard+uiText("重新读取开关？","Reload features?")))return;
        }else{
          const target=action==="undo"?saved.previous:action==="reset"?saved.defaults:values;
          const list=target?differences(target).map(([zh,en])=>uiText(zh,en)).join("\n"):uiText("旧版服务未提供变更明细","Change details unavailable on this server");
          const heading=action==="undo"?uiText("撤销上次更改？","Undo last change?"):action==="reset"?uiText("恢复全部开启？","Enable all features?"):uiText("保存全站开关？","Save site features?");
          let warning="";
          if(target&&["sending","scheduledSend","automation"].some(key=>saved.values[key]&&!target[key]))warning+=uiText("\n所有待发预约将停止，撤销设置也不会补发。","\nAll pending deliveries will stop. Undo does not reschedule them.");
          if(target&&target.notifications&&target.automation&&(!saved.values.automation||!saved.values.notifications))warning+=uiText("\n已有通知重试将恢复。","\nPending notification retries will resume.");
          if(target&&!saved.values.sharing&&target.sharing)warning+=uiText("\n有效的旧分享链接将重新开放。","\nValid existing share links will work again.");
          if(!target)warning+=uiText("\n可能停止待发预约或重新开放旧分享链接。","\nPending deliveries may stop or existing links may reopen.");
          if(!confirmAction(discard+heading+"\n"+list+warning))return;
        }
      }
      fields.disabled=true;buttons.forEach(b=>b.disabled=true);
      try{
        const data=await request("/api/v1/system/features",action==="read"?{}:{method:"PUT",body:JSON.stringify({action,revision,values})});
        if(!panel.isConnected)return;
        saved=data;revision=data.revision;canUndo=data.canUndo;authConfig.features=data.values;
        const count=differences(data.defaults).length;
        mailLabel(summary,(revision?"来源 · 站点已保存配置":"来源 · 系统默认")+" · "+count+" 项与默认值不同 · 保存立即生效，无需重启",
          (revision?"Source · Saved site settings":"Source · System defaults")+" · "+count+" different from defaults · Applies immediately without restart");
        for(const [key] of options)fields.elements[key].checked=data.values[key];
        status.textContent=(action==="read"?"已读取":"已保存")+" · 版本 "+revision+(data.updatedAt?" · "+fmtDateTime(data.updatedAt):" · 系统默认");
        mailLabel(status,status.textContent,(action==="read"?"Loaded":"Saved")+" · Revision "+revision+(data.updatedAt?" · "+fmtDateTime(data.updatedAt):" · System defaults"));
        applyFeatures();
      }catch(error){statusError(status,error);}
      finally{fields.disabled=revision===undefined;buttons.forEach((b,i)=>b.disabled=i!==3&&revision===undefined||i===2&&!canUndo);preview();}
    }
    ["save","reset","undo","read"].forEach((name,i)=>buttons[i].onclick=()=>run(name));
    run("read");return panel;
  }
  function davPanel(){
    const box=element("section","ih-card"),url="/api/v1/system/backups/webdav";
    box.id="ih-dav";
    box.innerHTML='<h2>WebDAV 异地备份</h2><p class="ih-muted">仅支持公网 HTTPS 域名（443），请先创建专用目录。使用独立的读写账号。远端文件需自行清理，恢复后需重新配置。</p>'+
      '<label>目录地址<input type="url" placeholder="https://dav.example.com/backups/" autocomplete="off"></label>'+
      '<label>用户名<input type="text" autocomplete="off"></label>'+
      '<label>应用密码<input type="password" autocomplete="new-password" placeholder="每次保存均需重新输入"></label>'+
      '<label><input type="checkbox"> 自动备份完成后上传并回读校验</label>'+
      '<div class="ih-org-bar"><button type="button" class="ih-button">保存 WebDAV</button><button type="button" class="ih-button ih-button-quiet">刷新远端状态</button><button type="button" class="ih-button ih-button-quiet">移除配置</button></div><p role="status" class="ih-muted"></p>';
    const [address,user,pass,automatic]=box.querySelectorAll("input"),[save,refresh,remove]=box.querySelectorAll("button"),status=box.querySelector("[role=status]");
    mailLabel(box.firstChild,"WebDAV 异地备份","Off-site WebDAV backups");
    mailLabel(box.children[1],box.children[1].textContent,"Use a public HTTPS domain on port 443. Create a dedicated directory and a separate read/write account. Manage remote retention yourself. Configure WebDAV again after restoring.");
    for(const [field,en] of [[address,"Directory URL"],[user,"Username"],[pass,"App password"]]){
      const label=field.parentElement;
      mailLabel(label,label.firstChild.nodeValue,en,"first");
    }
    mailLabel(pass,pass.placeholder,"Enter again each time you save","placeholder");
    mailLabel(automatic.parentElement,automatic.parentElement.lastChild.nodeValue," Upload and verify by reading back after each automatic backup","last");
    mailLabel(save,save.textContent,"Save WebDAV");
    mailLabel(refresh,refresh.textContent,"Refresh remote status");
    mailLabel(remove,remove.textContent,"Remove configuration");
    async function run(method){
      const body=method==="PUT"?JSON.stringify({url:address.value.trim(),username:user.value,password:pass.value,automatic:automatic.checked}):undefined;
      pass.value="";
      box.querySelectorAll("button,input").forEach(x=>x.disabled=true);
      try{
        const data=await request(url,{method,body});
        address.value=data.url||"";user.value=data.username||"";automatic.checked=!!data.automatic;
        if(method!=="GET")box.parentElement?.querySelector("#ih-backups")?.dispatchEvent(new Event("schedule-stale"));
        mailLabel(status,!data.configured?"未配置异地备份":data.last?
          (data.last.ok?"最近上传校验通过":"最近上传或校验失败")+" · "+fmtDateTime(data.last.at)+" · "+data.last.id:
          "配置已保存，尚未验证。请在备份列表选择一份上传。",
          !data.configured?"Off-site backups not configured":data.last?
            (data.last.ok?"Last upload verified":"Last upload or verification failed")+" · "+fmtDateTime(data.last.at)+" · "+data.last.id:
            "Configuration saved but unverified. Select a backup to upload from the list.");
        status.style.overflowWrap="anywhere";
      }catch(error){statusError(status,error);}
      finally{box.querySelectorAll("button,input").forEach(x=>x.disabled=false);}
    }
    // Batch C: remote backup list/download/staged-restore and master-key rotation.
    const remoteBar=element("div","ih-org-bar"),remoteList=element("div","");
    const listRemoteBtn=element("button","ih-button ih-button-quiet",uiText("列出远端备份","List remote backups"));
    listRemoteBtn.type="button";
    const pendingNote=element("span","ih-muted","");
    remoteBar.append(listRemoteBtn,pendingNote);
    box.append(remoteBar,remoteList);
    async function showPending(){
      try{
        const {pending}=await request("/api/v1/system/backups/restore/pending");
        pendingNote.replaceChildren();
        if(!pending)return;
        pendingNote.append(document.createTextNode(uiText(
          "已暂存恢复 "+(pending.id||"")+"，重启服务后生效。",
          "Restore staged "+(pending.id||"")+"; it applies on restart.")));
        const cancel=element("button","ih-button ih-button-quiet",uiText("取消暂存恢复","Cancel staged restore"));
        cancel.type="button";
        cancel.onclick=async()=>{
          if(!confirmAction(uiText("取消已暂存的恢复？当前数据库保持不变。","Cancel the staged restore? The current database stays unchanged.")))return;
          await request("/api/v1/system/backups/restore/pending",{method:"DELETE"});
          showPending();
        };
        pendingNote.append(cancel);
      }catch{}
    }
    listRemoteBtn.onclick=async()=>{
      listRemoteBtn.disabled=true;remoteList.replaceChildren(element("p","ih-muted",uiText("正在读取远端目录…","Reading remote directory…")));
      try{
        const {items}=await request(url+"/remote");
        remoteList.replaceChildren();
        if(!items.length)remoteList.append(element("p","ih-muted",uiText("远端目录没有备份包。","No backup packages in the remote directory.")));
        for(const item of items){
          const row=element("div","ih-org-bar");
          row.append(element("span","",item.id+" · "+(item.bytes==null?"?":Math.ceil(item.bytes/1024)+" KiB")+" · "+new Date(item.created).toLocaleString()));
          const dl=element("button","ih-button ih-button-quiet",uiText("下载并校验","Download & verify"));dl.type="button";
          dl.onclick=async()=>{dl.disabled=true;
            try{const r=await request(url+"/remote/"+encodeURIComponent(item.id)+"/download",{method:"POST",body:"{}"});
              mailLabel(status,"远端备份已下载并校验通过 · "+r.summary.users+" 位用户 · "+r.summary.messages+" 封邮件",
                "Remote backup downloaded and verified · Users: "+r.summary.users+" · Messages: "+r.summary.messages);
            }catch(error){mailLabel(status,error.message,error.message);}finally{dl.disabled=false;}};
          const rs=element("button","ih-button ih-button-quiet",uiText("恢复此备份","Restore this backup"));rs.type="button";
          rs.onclick=async()=>{
            if(!confirmAction(uiText("恢复会在重启服务时替换当前数据库（恢复前会自动生成一份当前备份）。会话、邀请、分享链接与 WebDAV 配置会被清除。继续？",
              "Restoring replaces the current database on restart (a backup of the current state is taken first). Sessions, invitations, share links and WebDAV settings are cleared. Continue?")))return;
            const currentPassword=prompt(uiText("请输入当前 Owner 密码确认恢复","Enter the current Owner password to confirm the restore"));
            if(!currentPassword)return;
            rs.disabled=true;
            try{const r=await request(url+"/remote/"+encodeURIComponent(item.id)+"/restore",
                {method:"POST",body:JSON.stringify({confirm:true,currentPassword})});
              mailLabel(status,r.message,r.message);showPending();
            }catch(error){mailLabel(status,error.message,error.message);}finally{rs.disabled=false;}};
          row.append(dl,rs);remoteList.append(row);
        }
      }catch(error){remoteList.replaceChildren(element("p","ih-muted",error.message));}
      finally{listRemoteBtn.disabled=false;}
    };
    const keyBar=element("div","ih-org-bar"),keyNote=element("span","ih-muted","");
    const rotateBtn=element("button","ih-button ih-button-quiet",uiText("轮换主密钥","Rotate master key"));
    rotateBtn.type="button";keyBar.append(rotateBtn,keyNote);box.append(keyBar);
    async function showKey(){
      try{const k=await request("/api/v1/system/master-key");
        keyNote.textContent=uiText("主密钥来源："+(k.source==="file"?"密钥文件":k.source==="environment"?"环境变量":"外部")+" · 指纹 "+k.fingerprint+(k.lastRotation?.at?" · 上次轮换 "+new Date(k.lastRotation.at).toLocaleString():""),
          "Master key source: "+k.source+" · fingerprint "+k.fingerprint+(k.lastRotation?.at?" · last rotated "+new Date(k.lastRotation.at).toLocaleString():""));
        rotateBtn.disabled=!k.rotatable;
      }catch{}
    }
    rotateBtn.onclick=async()=>{
      if(!confirmAction(uiText("轮换会先生成一份当前备份，再把数据库内全部加密数据改用新主密钥。已有备份仍需旧主密钥解密，请先单独保管旧密钥。继续？",
        "Rotation first takes a backup, then re-encrypts all stored secrets under a new master key. Existing backups still need the old key; store it separately first. Continue?")))return;
      const currentPassword=prompt(uiText("请输入当前 Owner 密码确认轮换","Enter the current Owner password to confirm rotation"));
      if(!currentPassword)return;
      rotateBtn.disabled=true;
      try{const r=await request("/api/v1/system/master-key/rotate",
          {method:"POST",body:JSON.stringify({confirm:true,currentPassword})});
        mailLabel(status,"主密钥轮换完成，重加密 "+r.rows+" 条记录。"+r.warning,
          "Master key rotated; "+r.rows+" records re-encrypted. Existing backups still need the old key.");
        showKey();
      }catch(error){mailLabel(status,error.message,error.message);rotateBtn.disabled=false;}
    };
    showPending();showKey();
    save.onclick=()=>run("PUT");refresh.onclick=()=>run("GET");
    remove.onclick=()=>{if(confirmAction(uiText("移除本站 WebDAV 配置？远端已有文件会保留。","Remove WebDAV settings from this site? Existing remote files will be kept.")))run("DELETE");};
    run("GET");
    return box;
  }
  function backupPanel(){
    const box=element("section","ih-card"),url="/api/v1/system/backups";
    box.id="ih-backups";
    box.innerHTML='<h2>加密备份</h2><p class="ih-muted">仅备份本站数据库。请异地保存下载文件，并单独保管原主密钥，丢失密钥无法恢复。手动备份不会自动清理。</p>'+
      '<div class="ih-org-bar"><button type="button" class="ih-button">立即备份</button><button type="button" class="ih-button ih-button-quiet">刷新备份列表</button></div>'+
      '<div class="ih-org-bar"><label>自动备份 <select><option value="0">关闭</option><option value="6">每 6 小时</option><option value="12">每 12 小时</option><option value="24">每天</option><option value="168">每周</option></select></label>'+
      '<label>保留自动备份份数 <input type="number" required min="1" max="30" style="width:6em"></label><button type="button" class="ih-button">保存备份计划</button></div>'+
      '<p class="ih-muted">开启后每分钟检查一次，到期执行。新自动备份校验成功后删除超出份数的旧自动备份。</p><p role="status"></p><div data-list></div>';
    const [create,refresh,save]=box.querySelectorAll("button"),interval=box.querySelector("select"),keep=box.querySelector("input"),
      status=box.querySelector("[role=status]"),list=box.querySelector("[data-list]");
    mailLabel(box.firstChild,"加密备份","Encrypted backups");
    const [scope,policy]=box.querySelectorAll("p.ih-muted");
    mailLabel(scope,scope.textContent,"Only the site database is backed up. Store downloads off-site and keep the original master key separately. Recovery requires that key. Manual backups are never removed automatically.");
    mailLabel(policy,policy.textContent,"When enabled, the schedule is checked every minute. Older automatic backups beyond the limit are deleted only after a new automatic backup passes verification.");
    mailLabel(create,create.textContent,"Back up now");
    mailLabel(refresh,refresh.textContent,"Refresh backups");
    mailLabel(save,save.textContent,"Save backup schedule");
    mailLabel(interval.parentElement,"自动备份 ","Automatic backups ","first");
    mailLabel(keep.parentElement,"保留自动备份份数 ","Automatic backups to keep ","first");
    const frequency={0:"Off",6:"Every 6 hours",12:"Every 12 hours",24:"Daily",168:"Weekly"};
    for(const option of interval.options)mailLabel(option,option.textContent,frequency[option.value]);
    const report=element("section","ih-card");
    report.hidden=true;
    const history=element("details","ih-backup-history");
    history.hidden=true;
    box.insertBefore(history,list);
    box.insertBefore(report,list);
    const timing=element("div","ih-muted");
    timing.dataset.backupTiming="";
    status.before(timing);
    function stale(){
      timing.replaceChildren(mailLabel(element("p",""),"请刷新备份列表以查看最新计划状态。","Refresh backups for the latest schedule status."));
    }
    let scheduleVersion=0;
    box.addEventListener("schedule-stale",()=>{scheduleVersion++;stale();});
    function showSchedule(s){
      timing.replaceChildren();
      if(!s)return;
      const line=(zh,en)=>timing.append(mailLabel(element("p",""),zh,en));
      const date=at=>fmtDateTime(at);
      line(s.lastAt?"最近自动备份 · "+date(s.lastAt):"暂无本地自动备份",
           s.lastAt?"Latest automatic backup · "+date(s.lastAt):"No local automatic backups");
      if(s.nextAt===null)line("已保存计划 · 自动备份关闭","Saved schedule · Automatic backups off");
      else if(s.nextAt<=s.asOf)line("自动备份已到期，空闲时检查执行。","Automatic backup due. Runs on an idle scheduler check.");
      else line("下次自动备份最早时间 · "+date(s.nextAt),"Next automatic backup no earlier than · "+date(s.nextAt));
      if(s.remote==="pending"){
        if(s.uploadAt!==null)line("最新自动备份待补传 · 最早重试时间 "+date(s.uploadAt),"Latest automatic backup pending upload · Earliest retry "+date(s.uploadAt));
        else if(s.nextAt===null)line("自动备份已关闭，暂停补传。","Upload retries paused while automatic backups are off.");
        else line("最新自动备份未验证，下次优先生成新备份。","Latest automatic backup unverified. A new local backup takes priority.");
      }else if(s.remote==="verified")line("最新自动备份已通过 WebDAV 回读校验 · "+date(s.verifiedAt),"Latest automatic backup verified via WebDAV · "+date(s.verifiedAt));
      else if(s.remote==="off")line("WebDAV 自动上传未开启。","Automatic WebDAV uploads off.");
      else if(s.remote==="unavailable")line("无法读取 WebDAV 状态，请检查异地配置。","WebDAV status unavailable. Check off-site settings.");
      else if(s.remote==="unknown")line("未找到最新自动备份的异地校验记录。","No remote verification record for the latest automatic backup.");
      else line("WebDAV 自动上传已开启，等待自动备份。","Automatic WebDAV uploads enabled. Waiting for an automatic backup.");
    }
    function showFailures(rows=[]){
      history.hidden=!rows.length;
      history.replaceChildren(element("summary","","近期备份失败记录（"+rows.length+"）"));
      mailLabel(history.firstChild,history.firstChild.textContent,"Recent backup failures ("+rows.length+")");
      for(const row of rows)history.append(element("p","ih-muted",fmtDateTime(row.at)+" · "+row.kind+" · "+row.message));
    }
    function showPreview(data){
      const {current,summary,restored}=data;
      report.replaceChildren(element("h3","","恢复预览 · "+fmtDateTime(Number(data.id.split("-")[1]))),
        element("p","","已在临时副本演练，当前实例未切换。以下为记录数量，相同数量也可能包含不同数据。"));
      mailLabel(report.firstChild,report.firstChild.textContent,"Restore preview · "+fmtDateTime(Number(data.id.split("-")[1])));
      mailLabel(report.lastChild,report.lastChild.textContent,"Rehearsed on a temporary copy. The live instance is unchanged. Equal counts may represent different data.");
      if(!restored.owners||current.schemaVersion!==summary.schemaVersion)
        report.append(mailLabel(element("strong",""),"请勿直接切换：快照缺少启用的 Owner 或数据库版本不一致。","Do not switch. The snapshot has no enabled owner or its database schema differs."));
      const access={
        missing:"缺少启用的 Owner，请勿切换。",
        invalid:"快照中的 Owner 验证器配置无法校验，请勿切换。",
        "different-owner":"无法确认是同一 Owner，请先核实快照账户身份和验证器。",
        changed:"恢复将启用不同的验证器绑定。请勿切换，直到用快照对应的验证器完成隔离登录测试。",
        removed:"恢复将移除当前 Owner 的双重验证，重新开放前请重新绑定。",
        same:"Owner 验证器密钥一致，仍需在隔离环境确认密码和动态码可用。",
        none:"快照中的 Owner 未绑定验证器，恢复后建议启用双重验证。"
      };
      const accessEn={
        missing:"No enabled owner. Do not switch.",
        invalid:"Cannot validate the owner authenticator in the snapshot. Do not switch.",
        "different-owner":"Owner identity unconfirmed. Verify the snapshot account and authenticator first.",
        changed:"The restored authenticator will differ. Do not switch until you test signing in with the snapshot authenticator in isolation.",
        removed:"Restoring removes two-factor authentication for the current owner. Set it up again before reopening.",
        same:"Owner authenticator keys match. Test the password and code in isolation before switching.",
        none:"The snapshot owner has no authenticator. Enable two-factor authentication after restoring."
      };
      report.append(element("h4","","登录与发信检查"),
        element("p","",access[data.ownerCheck]||"无法判断验证器状态，请先隔离验证。"),
        element("p","","恢复码会全部清除。核实原主密钥已独立保管，登录后重新生成恢复码。"));
      const checks=report.querySelector("h4");
      mailLabel(checks,checks.textContent,"Sign-in and sending checks");
      mailLabel(checks.nextSibling,checks.nextSibling.textContent,accessEn[data.ownerCheck]||"Authenticator status unknown. Verify in isolation first.");
      mailLabel(report.lastChild,report.lastChild.textContent,"All recovery codes will be cleared. Keep the original master key separately. Generate new recovery codes after signing in.");
      if(summary.scheduled||restored.uncertain)report.append(element("p","","本次将暂停 "+summary.scheduled+" 封待发或发送中的邮件。恢复后共 "+restored.uncertain+" 封状态不确定，请先核对服务商已发送记录，避免重复发送。"));
      if(summary.scheduled||restored.uncertain)mailLabel(report.lastChild,report.lastChild.textContent,"Scheduled or outgoing messages to pause: "+summary.scheduled+". Uncertain after restore: "+restored.uncertain+". Check the provider’s sent mail before resending to avoid duplicates.");
      const table=element("table","");
      table.style.width="100%";
      const head=table.createTHead().insertRow();
      for(const label of ["项目","当前","快照","恢复后"])head.append(element("th","",label));
      const headers=["Item","Current","Snapshot","After restore"];
      Array.from(head.cells).forEach((cell,i)=>mailLabel(cell,cell.textContent,headers[i]));
      const fields={schemaVersion:"Schema",users:"Users",owners:"Enabled owners",totp:"Authenticators",ownerTotp:"Owner authenticator",scheduled:"Scheduled or sending",uncertain:"Delivery uncertain",accounts:"Mail accounts",messages:"Messages",channels:"Notification channels",sessions:"Sessions",invitations:"Invitations",shares:"Shares",codes:"Recovery codes",schedules:"Backup schedules",dav:"Off-site settings"};
      const body=table.createTBody();
      for(const [key,label] of Object.entries({schemaVersion:"库版本",users:"用户",owners:"启用的 Owner",totp:"验证器绑定",ownerTotp:"Owner 绑定",scheduled:"待发与发送中",uncertain:"发送状态不确定",accounts:"邮箱",messages:"邮件",channels:"通知渠道",sessions:"会话",invitations:"邀请",shares:"分享",codes:"恢复码",schedules:"备份计划配置",dav:"异地备份配置"})){
        const row=body.insertRow();
        row.append(element("th","",label));
        mailLabel(row.firstChild,label,fields[key]);
        for(const source of [current,summary,restored]){
          const cell=row.insertCell();cell.textContent=String(source[key]);cell.style.textAlign="center";
          if(source===restored&&current[key]!==source[key])cell.style.fontWeight="bold";
        }
      }
      const wrap=element("div","");wrap.style.overflowX="auto";wrap.append(table);
      const close=element("button","ih-button ih-button-quiet","关闭预览");
      close.type="button";close.onclick=()=>{report.hidden=true;};
      report.append(wrap,element("p","ih-muted","恢复会回退密码、权限、邮件及站点设置，清空全部会话、邀请、分享、恢复码、备份计划和异地配置。请先另存当前备份，保管原主密钥，在隔离环境确认 Owner 可登录。"),close);
      mailLabel(close,close.textContent,"Close preview");
      mailLabel(close.previousSibling,close.previousSibling.textContent,"Restore rolls back passwords, permissions, mail and settings. Sessions, invitations, shares, recovery codes, backup schedules and remote settings are cleared. Save a current backup separately, protect the original master key and test owner sign-in in isolation first.");
      report.hidden=false;report.scrollIntoView({block:"nearest"});
    }
    let loaded=false,dirty=false,meta=null,currentPlan,conflict=false;
    const reset=mailLabel(element("button","ih-button ih-button-quiet"),"恢复默认计划","Reset schedule");
    const undo=mailLabel(element("button","ih-button ih-button-quiet"),"撤销计划更改","Undo schedule change");
    const reload=mailLabel(element("button","ih-button ih-button-quiet"),"重新读取计划","Reload schedule");
    for(const button of [reset,undo,reload])button.type="button";
    save.after(reset,undo,reload);
    const origin=element("p","ih-muted");
    status.before(origin);
    function acceptSchedule(data){
      meta=data.policy;currentPlan=data.settings;
      interval.value=String(currentPlan.intervalHours);keep.value=currentPlan.keep;
      dirty=false;draft.hidden=true;conflict=false;
      const when=meta?.updatedAt?" · "+fmtDateTime(meta.updatedAt):"";
      mailLabel(origin,(meta?.source==="default"?"系统默认":"站点已保存计划")+" · 版本 "+(meta?.revision??0)+when+"。默认关闭，保留 7 份。无需重启，下次调度检查生效。",
        (meta?.source==="default"?"System defaults":"Saved site schedule")+" · Revision "+(meta?.revision??0)+when+". Defaults to off, keeping 7 copies. Applies on the next scheduler check without restart.");
    }
    function warnConflict(){
      conflict=true;
      mailLabel(origin,"计划已在其他页面更改。请先重新读取计划，再核对修改。","Schedule changed elsewhere. Reload the schedule and review your edits.");
    }
    const draft=element("p","ih-muted");
    draft.hidden=true;
    mailLabel(draft,"备份计划尚未保存，当前仍按已保存的计划执行。","Unsaved backup schedule. The saved schedule is still in effect.");
    status.before(draft);
    interval.onchange=keep.oninput=()=>{dirty=true;draft.hidden=false;};
    function renderBackupItems(data){
        list.replaceChildren();
        for(const item of data.items){
          const row=element("div","ih-org-bar"),check=element("button","ih-button ih-button-quiet","校验"),link=element("a","ih-button ih-button-quiet","下载加密包");
          check.type="button";check.onclick=()=>run("verify",item.id);
          link.href=url+"/"+encodeURIComponent(item.id)+"/download";
          const preview=element("button","ih-button ih-button-quiet","恢复预览");preview.type="button";preview.onclick=()=>run("preview",item.id);
          const upload=element("button","ih-button ih-button-quiet","上传到 WebDAV");upload.type="button";
          upload.onclick=()=>{if(confirmAction(uiText("将这份加密备份上传到已保存的 WebDAV 目录？","Upload this encrypted backup to the saved WebDAV directory?")))run("upload",item.id);};
          row.append(element("span","",(item.id.startsWith("auto-")?"自动":"手动")+" · "+fmtDateTime(item.created)+" · "+Math.ceil(item.bytes/1024)+" KiB"),check,preview,link,upload);
          mailLabel(row.firstChild,row.firstChild.textContent,(item.id.startsWith("auto-")?"Automatic":"Manual")+" · "+fmtDateTime(item.created)+" · "+Math.ceil(item.bytes/1024)+" KiB");
          mailLabel(check,check.textContent,"Verify");
          mailLabel(preview,preview.textContent,"Restore preview");
          mailLabel(link,link.textContent,"Download encrypted file");
          mailLabel(upload,upload.textContent,"Upload to WebDAV");
          list.append(row);
        }
    }
    async function run(action,id){
      if(action==="reload"&&dirty&&!confirmAction(uiText("放弃未保存修改，读取最新备份计划？","Discard unsaved edits and reload the backup schedule?")))return;
      if(["reset","undo","save"].includes(action)){
        const target=action==="reset"?meta.defaults:action==="undo"?meta.previous:{intervalHours:Number(interval.value),keep:Number(keep.value)};
        if(!target)return;
        if(action==="save"&&!keep.checkValidity()){keep.reportValidity();return;}
        if(action!=="save"||target.keep<currentPlan.keep||(!target.intervalHours&&currentPlan.intervalHours)){
          const zh=target.intervalHours?"每 "+target.intervalHours+" 小时":"关闭自动备份";
          if(!confirmAction(uiText((dirty&&action!=="save"?"将放弃未保存修改。":"")+"应用计划 · "+zh+"，保留 "+target.keep+" 份？撤销计划无法找回已轮换删除的文件。",
            (dirty&&action!=="save"?"Unsaved edits will be discarded. ":"")+"Apply schedule · "+frequency[target.intervalHours]+", keep "+target.keep+"? Undo cannot restore files already removed by rotation.")))return;
        }
      }
      box.querySelectorAll("button,input,select").forEach(x=>x.disabled=true);
      report.hidden=true;
      mailLabel(status,"正在处理…","Working…");
      try{

        if(action==="preview"){
          const result=await request(url+"/"+encodeURIComponent(id)+"/preview",{method:"POST",body:"{}"});
          showPreview(result);mailLabel(status,"恢复演练完成","Restore rehearsal complete");return;
        }
        let message="",messageEn="";
        if(action==="upload"){
          await request(url+"/"+encodeURIComponent(id)+"/upload",{method:"POST",body:"{}"});
          message="WebDAV 上传并回读校验通过";messageEn="WebDAV upload and read-back verified";
        }else if(["save","reset","undo"].includes(action)){
          const result=await request(url,{method:"PUT",body:JSON.stringify({action,revision:meta?.revision??0,intervalHours:Number(interval.value),keep:Number(keep.value)})});
          if(result.policy)acceptSchedule(result);
          dirty=false;draft.hidden=true;
          message="备份计划已保存";
          messageEn="Backup schedule saved";
        }else if(action==="verify"||action==="create"){
          const {summary}=await request(id?url+"/"+encodeURIComponent(id)+"/verify":url,{method:"POST",body:"{}"});
          message=(id?"校验通过":"备份已生成并校验")+" · "+summary.users+" 位用户 · "+summary.accounts+" 个邮箱 · "+summary.messages+" 封邮件";
          messageEn=(id?"Verified":"Backup created and verified")+" · Users: "+summary.users+" · Accounts: "+summary.accounts+" · Messages: "+summary.messages;
        }
        let data;
        const requestedVersion=scheduleVersion;
        try{data=await request(url);}
        catch(error){
          stale();
          if(!message)throw error;
          mailLabel(status,message+"，但列表刷新失败，请刷新备份列表。",messageEn+". List refresh failed. Refresh the backup list.");
          return;
        }
        if(requestedVersion===scheduleVersion)showSchedule(data.schedule);
        showFailures(data.failures);
        if(!dirty||action==="reload")acceptSchedule(data);
        else if(meta?.revision!==data.policy?.revision)warnConflict();

        loaded=true;
        renderBackupItems(data);
        mailLabel(status,message||(data.busy?"任务执行中，请稍后刷新":data.items.length?"共 "+data.items.length+" 份备份":"还没有备份"),messageEn||(data.busy?"Task running. Refresh later.":data.items.length?"Backups: "+data.items.length:"No backups yet"));
      }catch(error){
        statusError(status,error);
        if(error.responseCode==="SCHEDULE_CHANGED"){warnConflict();mailLabel(status,"保存未完成，计划版本已变化。","Not saved. Schedule revision changed.");}
        if(["verify","preview","create","upload"].includes(action)){
          const published=action==="create"&&typeof error.publishedId==="string";
          if(published)mailLabel(status,error.message,"Backup created and verified, but audit recording failed. Check backups and database status before retrying.");
          try{
            const version=scheduleVersion,data=await request(url);
            if(version===scheduleVersion)showSchedule(data.schedule);
            showFailures(data.failures);
            if(published)renderBackupItems(data);
          }catch{stale();}
        }
      }
      finally{box.querySelectorAll("button,input,select").forEach(x=>x.disabled=false);save.disabled=!loaded||conflict;
        undo.disabled=conflict||!meta?.previous;
        reset.disabled=conflict||!meta||currentPlan.intervalHours===0&&currentPlan.keep===7;
      }
    }
    reset.onclick=()=>run("reset");undo.onclick=()=>run("undo");reload.onclick=()=>run("reload");
    create.onclick=()=>run("create");refresh.onclick=()=>run("read");save.onclick=()=>run("save");
    run("read");
    return box;
  }
  function diagnosticsPanel(){
    const box=element("section","ih-card");
    box.id="ih-diagnostics";
    box.innerHTML=`<h2>系统监控与诊断</h2>
      <p class="ih-muted">按需采样，10 秒内复用结果。报告只含资源用量、版本、计数和任务状态，不含邮件、用户地址、密钥或服务器路径。</p>
      <div class="ih-org-bar"><button type="button" class="ih-button">读取运行状态</button>
      <button type="button" class="ih-button ih-button-quiet" disabled>下载诊断报告</button></div>
      <p role="status" class="ih-muted"></p><div data-output></div>`;
    const [read,download]=box.querySelectorAll("button");
    const output=box.querySelector("[data-output]"),status=box.querySelector("[role=status]");
    let report;
    mailLabel(box.firstChild,box.firstChild.textContent,"System monitoring and diagnostics");
    mailLabel(box.children[1],box.children[1].textContent,"Samples are taken on demand and reused for 10 seconds. Reports include resource usage, versions, counts and task states. They exclude mail, user addresses, secrets and server paths.");
    mailLabel(read,read.textContent,"Read system status");
    mailLabel(download,download.textContent,"Download diagnostics");
    const metrics={"进程 CPU":"Process CPU","常驻内存":"Resident memory","运行时长":"Uptime","数据库":"Database","可用空间":"Free space","数据分区容量":"Data volume capacity","启用用户":"Enabled users","近 15 分钟活跃用户":"Active users in 15 minutes","有效会话":"Active sessions","邮箱账户":"Mail accounts","归档邮件":"Archived messages","当前后台取件":"Active background fetches","通知已投递":"Notifications delivered","通知待处理 / 发送中":"Notifications pending / sending","通知失败":"Notifications failed","通知跳过 / 未知":"Notifications skipped / unknown","测试投递":"Test deliveries","卷内快照目录":"Snapshot directories on volume"};
    const messagesEn={disk_low:"Less than 512 MiB or 5% free on the data volume. Review capacity and plan expansion.",storage_unknown:"Some disk metrics are unavailable. Check data mounts and permissions.",paused:"Automatic fetching paused. Resume in sync settings.",sync:"Recent sync activity includes failures or status changes. Check sync settings and mail connections.",delivery:"Failed deliveries recorded. Affected users should review channels and retries."};
    const bytes=n=>n==null?"未知":n>=1073741824?(n/1073741824).toFixed(2)+" GiB":(n/1048576).toFixed(1)+" MiB";
    const messages={
      disk_low:"数据分区可用空间低于 512 MiB 或 5%，请检查容量并安排扩容。",
      storage_unknown:"部分磁盘指标不可用，请检查数据目录挂载和访问权限。",
      paused:"自动收信已暂停，可在下方同步设置中恢复。",
      sync:"最近有任务或异常的轮次出现失败或状态变化，请检查同步设置与邮箱连接。",
      delivery:"存在失败投递记录，请相关用户检查通知渠道和重试情况。"
    };
    read.onclick=async()=>{
      read.disabled=download.disabled=true;
      mailLabel(status,"正在采样…","Sampling…");output.replaceChildren();report=null;
      try{
        const result=await request("/api/v1/system/diagnostics");
        if(!box.isConnected)return;
        const {runtime,disk,data,sync,generatedAt,warnings}=result.report;
        const d=data.deliveries;
        mailLabel(status,"采样时间 "+fmtDateTime(generatedAt)+" · v"+result.report.version+" · 数据库结构版本 "+data.schema,"Sampled "+fmtDateTime(generatedAt)+" · v"+result.report.version+" · Schema "+data.schema);
        for(const key of warnings)output.append(mailLabel(element("p",""),messages[key]||key,messagesEn[key]||key));
        const grid=element("div","");
        grid.style.cssText="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,170px),1fr));gap:12px";
        const seconds=runtime.uptimeSeconds;
        for(const [title,value] of [
          ["进程 CPU",runtime.cpuPercent+"%"],["常驻内存",bytes(runtime.rss)],
          ["运行时长",Math.floor(seconds/3600)+" 小时 "+Math.floor(seconds%3600/60)+" 分"],
          ["数据库",bytes(disk.database)],["可用空间",bytes(disk.free)],["数据分区容量",bytes(disk.total)],
          ["启用用户",data.users],["近 15 分钟活跃用户",data.activeUsers],["有效会话",data.validSessions],
          ["邮箱账户",data.accounts],["归档邮件",data.messages],["当前后台取件",sync.active],
          ["通知已投递",d.delivered],["通知待处理 / 发送中",d.pending+" / "+d.sending],["通知失败",d.failed],
          ["通知跳过 / 未知",d.skipped+" / "+d.unknown],["测试投递",d.tests],["卷内快照目录",disk.snapshots??"未知"]
        ]){
          const tile=element("div","");
          tile.style.cssText="padding:12px;border:1px solid #dae6ec;border-radius:10px;display:grid;gap:6px";
          tile.append(element("span","ih-muted",title),element("strong","",String(value)));grid.append(tile);
          mailLabel(tile.firstChild,title,metrics[title]||title);
          if(title==="运行时长")mailLabel(tile.lastChild,value,Math.floor(seconds/3600)+" h "+Math.floor(seconds%3600/60)+" min");
          else if(value==="未知")mailLabel(tile.lastChild,value,"Unknown");
        }
        output.append(grid,element("p","ih-muted","CPU 按单核 100% 计，多核可超过 100%。数据库主文件另有 WAL "+bytes(disk.wal)+"、共享内存 "+bytes(disk.shared)+"。快照目录数不代表备份完整或可恢复。通知统计为现存记录，失败项可能仍会重试。"));
        mailLabel(output.lastChild,output.lastChild.textContent,"CPU is measured per core and can exceed 100%. Additional database files: WAL "+(disk.wal==null?"Unknown":bytes(disk.wal))+", shared memory "+(disk.shared==null?"Unknown":bytes(disk.shared))+". Snapshot counts do not guarantee recovery. Delivery totals reflect retained records. Failed deliveries may retry.");
        report=result.report;download.disabled=false;
      }catch{mailLabel(status,"读取失败，请稍后重试。","Unable to load diagnostics. Try again later.");}
      finally{read.disabled=false;}
    };
    // Batch C: unified failed-task list with manual retry.
    const tasksBar=element("div","ih-org-bar"),tasksList=element("div","");
    const tasksBtn=element("button","ih-button ih-button-quiet",uiText("读取失败任务","Load failed tasks"));
    tasksBtn.type="button";tasksBar.append(tasksBtn);box.append(tasksBar,tasksList);
    tasksBtn.onclick=async()=>{
      tasksBtn.disabled=true;tasksList.replaceChildren(element("p","ih-muted",uiText("正在读取…","Loading…")));
      try{
        const {tasks}=await request("/api/v1/system/tasks");
        tasksList.replaceChildren();
        if(!tasks.length)tasksList.append(element("p","ih-muted",uiText("没有失败任务。","No failed tasks.")));
        const kindNames={backup:uiText("备份","Backup"),notification:uiText("通知投递","Notification"),sync:uiText("邮箱同步","Mail sync"),"scheduled-mail":uiText("定时邮件","Scheduled mail")};
        for(const task of tasks){
          const row=element("div","ih-org-bar");
          row.append(element("span","",(kindNames[task.kind]||task.kind)+" · "+task.state+(task.at?" · "+new Date(task.at).toLocaleString():"")+(task.reason?" · "+task.reason:"")));
          if(task.retryable){
            const retry=element("button","ih-button ih-button-quiet",uiText("重试","Retry"));retry.type="button";
            retry.onclick=async()=>{retry.disabled=true;
              try{await request("/api/v1/system/tasks/"+encodeURIComponent(task.id)+"/retry",{method:"POST",body:"{}"});
                mailLabel(status,"任务已重试，请刷新核对状态。","Task retried; refresh to check its state.");tasksBtn.onclick();
              }catch(error){mailLabel(status,error.message,error.message);retry.disabled=false;}};
            row.append(retry);
          }
          tasksList.append(row);
        }
      }catch(error){tasksList.replaceChildren(element("p","ih-muted",error.message));}
      finally{tasksBtn.disabled=false;}
    };
    download.onclick=()=>{
      if(!report)return;
      const a=element("a","");
      a.href=URL.createObjectURL(new Blob([JSON.stringify(report,null,2)],{type:"application/json"}));
      a.download="diagnostics-"+report.generatedAt.slice(0,10)+".json";
      a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);
    };
    return box;
  }
  function retentionPanel(){
    const panel=element("section","ih-card"),url="/api/v1/system/retention";
    panel.id="ih-retention";
    panel.innerHTML='<h2>回收站保留策略</h2><p class="ih-muted">默认无限期保留。自动清理影响所有用户，仅永久清除已进入本站回收站且达到期限的邮件，不能撤回。原邮箱、正常归档和已有备份不受影响。请先核实备份并通知成员。</p><fieldset disabled style="border:0;padding:0;min-width:0"><label><input name="enabled" type="checkbox" style="width:auto"> 开启回收站自动清理</label><label class="ih-field-label">从移入回收站起保留天数（30–3650）<input name="days" type="number" required min="30" max="3650"></label><div class="ih-org-bar"><button data-task="preview" class="ih-button ih-button-quiet">预览影响</button><button data-task="save" class="ih-button">保存保留策略</button><button data-task="reset" class="ih-button ih-button-quiet">恢复默认</button><button data-task="undo" class="ih-button ih-button-quiet">撤销上次修改</button></div></fieldset><p data-current class="ih-muted"></p><p role="status"></p><button data-task="read" class="ih-button ih-button-quiet">重新读取策略</button>';
    const q=s=>panel.querySelector(s),enabled=q('[name=enabled]'),days=q('[name=days]'),status=q('[role=status]');
    mailLabel(q("h2"),q("h2").textContent,"Trash retention");
    mailLabel(q("p"),q("p").textContent,"Trash is kept indefinitely by default. Automatic cleanup permanently removes expired items from every user’s local trash. This cannot be undone. Original mailboxes, other archived messages and existing backups are unaffected. Verify backups and notify members first.");
    mailLabel(enabled.parentElement,enabled.parentElement.lastChild.nodeValue," Enable automatic trash cleanup","last");
    mailLabel(days.parentElement,days.parentElement.firstChild.nodeValue,"Days to keep after moving to trash (30–3650)","first");
    const tasks={preview:"Preview impact",save:"Save retention policy",reset:"Restore defaults",undo:"Undo last change",read:"Reload policy"};
    for(const button of panel.querySelectorAll("[data-task]"))mailLabel(button,button.textContent,tasks[button.dataset.task]);
    let state,busy=false;
    function paint(data){
      state=data;enabled.checked=data.enabled;days.value=data.days;
      q('[data-task=undo]').disabled=!data.previous;
      const last=data.last?" · 最近记录 "+fmtDateTime(data.last.at)+"，该批清除 "+data.last.removed+" 封":"";
      q('[data-current]').textContent=(data.enabled?"当前保留 "+data.days+" 天，最早开始时间 "+fmtDateTime(data.startAt):"当前无限期保留")+last;
      const lastEn=data.last?" · Last run "+fmtDateTime(data.last.at)+" · Removed: "+data.last.removed:"";
      const current=q("[data-current]");
      mailLabel(current,current.textContent,(data.enabled?"Current retention: "+data.days+" days. Earliest start: "+fmtDateTime(data.startAt):"Currently kept indefinitely")+lastEn);
    }
    async function run(task){
      if(busy)return;
      if((task==="preview"||task==="save")&&!days.reportValidity())return;
      busy=true;q("fieldset").disabled=true;
      const epoch=sessionEpoch;
      try{
        if(task==="read"){paint(await request(url));mailLabel(status,"","");return;}
        const input={action:task==="preview"?"save":task,revision:state.revision,days:days.valueAsNumber,enabled:enabled.checked};
        const sample=await request(url+"/preview",{method:"POST",body:JSON.stringify(input)});
        if(epoch!==sessionEpoch||!panel.isConnected)return;
        const impact="全站回收站目前满 "+sample.days+" 天的邮件共 "+sample.eligible+" 封。";
        const impactEn="Items in site-wide trash for at least "+sample.days+" days: "+sample.eligible+". ";
        mailLabel(status,impact+(sample.enabled?"启用后最早 24 小时开始，届时按实际到期数量执行。":"当前选择不自动清理。"),impactEn+(sample.enabled?"Cleanup starts no sooner than 24 hours after activation. The actual number depends on expiry at that time.":"Automatic cleanup is off for this selection."));
        if(task==="preview")return;
        if(sample.enabled){
          const password=await confirmPassword(uiText("确认自动清理回收站","Confirm automatic trash cleanup"),uiText(impact+"启用 24 小时后，所有用户满 "+sample.days+" 天的回收站邮件将分批永久清除，之后新到期的邮件也将清除。无法撤回。",impactEn+"Starting after 24 hours, messages in all users’ trash for at least "+sample.days+" days will be permanently deleted in batches. Future expired items will also be deleted. This cannot be undone."),uiText("确认启用","Confirm activation"));
          if(!password||epoch!==sessionEpoch||!panel.isConnected)return;
          Object.assign(input,{currentPassword:password,confirm:true,ticket:sample.ticket});
        }else if(task!=="save"&&!confirmAction(uiText("确认恢复为不自动清理？已清除的邮件无法撤回。","Restore indefinite retention? Deleted messages cannot be recovered.")))return;
        paint(await request(url,{method:"PUT",body:JSON.stringify(input)}));
        mailLabel(status,"已保存。撤销仅恢复设置，无法找回已清除的数据。","Saved. Undo restores settings only. Deleted data cannot be recovered.");
      }catch(e){mailLabel(status,e.message,e.message);}
      finally{busy=false;q("fieldset").disabled=!state;}
    }
    for(const button of panel.querySelectorAll("[data-task]"))button.onclick=()=>run(button.dataset.task);
    enabled.onchange=days.oninput=()=>mailLabel(status,"","");
    run("read");return panel;
  }
  function syncPanel(){
    const box=element("section","ih-card");
    box.id="ih-sync-settings";
    box.innerHTML=`<h2>全站自动收信</h2>
      <p class="ih-muted">每 5 秒检查到期任务。开关和并发从下一轮生效，间隔及重试设置从下次排期生效。不会中断运行中的任务，不影响手动取件和通知重试，无需重启。</p>
      <form><fieldset style="min-width:0;border:0;padding:0;margin:0" disabled>
      <label><input type="checkbox" style="width:16px;height:16px" name="enabled"> 启用自动收信</label>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,190px),1fr));gap:12px;margin:14px 0">
      <label class="ih-field-label">后台并发邮箱数（1–15）<input type="number" name="concurrency" min="1" max="15" required></label>
      <label class="ih-field-label">最短同步间隔（30–3600 秒）<input type="number" name="minSeconds" min="30" max="3600" required></label>
      <label class="ih-field-label">重试上限（30–86400 秒）<input type="number" name="maxRetrySeconds" min="30" max="86400" required></label>
      <label class="ih-field-label">空闲轮询上限（秒，0 关闭）<input type="number" name="idleMaxSeconds" min="0" max="3600" required></label>
      </div><label><input type="checkbox" name="imapIdleEnabled"> 启用 IMAP IDLE 新邮件监听</label><p class="ih-muted">默认关闭。自动收信开启后，已成功同步的 IMAP 邮箱可额外使用只读连接，最多同时监听后台并发数个邮箱（上限 8），每 20 分钟轮换。收到新邮件信号后可提前取件，最短约 5 秒。断线或不支持时仍按计划轮询。保存后约 5 秒生效。</p><p class="ih-muted">自适应轮询默认关闭。设置高于基础间隔的上限后，连续 3 次、6 次成功空收时，间隔分别延长至 2 倍、4 倍且不超过上限。收取到邮件后恢复。等待验证码可能变长，可手动取件。</p><p class="ih-muted">常规轮询间隔不短于各邮箱的独立设置。失败后逐次加倍，重试上限不会缩短正常间隔。</p>
      <p data-info class="ih-muted"></p>
      <div class="ih-org-bar"><button class="ih-button" type="submit">保存同步设置</button>
      <button type="button" data-reset class="ih-button ih-button-quiet">恢复默认</button>
      <button type="button" data-undo class="ih-button ih-button-quiet">撤销上次修改</button></div>
      </fieldset></form><p role="status"></p>
      <h3>后台运行情况</h3><p data-report class="ih-muted"></p>
      <div class="ih-org-bar"><button class="ih-button ih-button-quiet" data-refresh>刷新运行状态</button>
      <button class="ih-button ih-button-quiet" data-read>重新读取设置</button></div>`;
    const q=s=>box.querySelector(s),form=q("form"),fields=form.elements,fieldset=q("fieldset"),status=q("[role=status]");
    mailLabel(q("h2"),q("h2").textContent,"Automatic mail retrieval");
    mailLabel(q("h3"),q("h3").textContent,"Background activity");
    const descriptions=[
      "Due tasks are checked every 5 seconds. Enablement and concurrency apply next round. Interval and retry changes apply when rescheduling. Running tasks, manual fetches and notification retries are unaffected. No restart required.",
      "Off by default. With automatic fetching enabled, previously synced IMAP accounts can use an extra read-only connection. The concurrency limit applies, up to 8 accounts at once, rotating every 20 minutes. New mail signals can trigger retrieval in about 5 seconds. Scheduled polling continues when disconnected or unsupported. Changes take effect in about 5 seconds.",
      "Adaptive polling is off by default. With a cap above the base interval, 3 or 6 successful empty checks double or quadruple the interval up to the cap. New mail resets it. Codes may arrive later. Fetch manually if needed.",
      "Polling respects each account’s minimum interval. Delays double after failures. The retry cap does not shorten normal intervals."
    ];
    box.querySelectorAll("p.ih-muted:not([data-info]):not([data-report])").forEach((p,i)=>mailLabel(p,p.textContent,descriptions[i]));
    const names={enabled:"Enable automatic fetching",concurrency:"Concurrent mailboxes (1–15)",minSeconds:"Minimum interval (30–3600 seconds)",maxRetrySeconds:"Retry cap (30–86400 seconds)",idleMaxSeconds:"Idle polling cap (seconds, 0 disables)",imapIdleEnabled:"Listen for new mail with IMAP IDLE"};
    for(const input of form.querySelectorAll("input")){
      const label=input.parentElement,last=input.type==="checkbox";
      mailLabel(label,(last?label.lastChild:label.firstChild).nodeValue,(last?" ":"")+names[input.name],last?"last":"first");
    }
    for(const [key,en] of [["[type=submit]","Save sync settings"],["[data-reset]","Restore defaults"],["[data-undo]","Undo last change"],["[data-refresh]","Refresh activity"],["[data-read]","Reload settings"]]){
      const control=q(key);mailLabel(control,control.textContent,en);
    }
    let revision,busy=false;
    const url="/api/v1/system/sync";
    function update(data,full){
      const m=data.metrics,last=m.last;
      const time=x=>fmtDateTime(x);
      const problems={scan:"扫描失败",notify:"通知处理失败",retry:"通知重试异常"};
      q("[data-report]").textContent=(data.values.enabled?"自动收信已开启":"自动收信已暂停")+" · 当前并发 "+m.active+" · "+(m.checkedAt?"最近检查 "+time(m.checkedAt):"等待首次检查")+
        (last?"。上次有任务或异常的轮次 "+time(last.startedAt)+"，共 "+last.total+" 个，完成 "+last.finished+" 个，失败或状态变化 "+last.failed+" 个，耗时 "+last.durationMs+" 毫秒。"+last.issues.map(i=>problems[i]).join("、"):"。本次启动后暂无任务记录。");
      if(data.imapIdleEnabled&&m.imapIdle)q("[data-report]").textContent+=" · IMAP IDLE 已连接 "+m.imapIdle.connected+"，连接中 "+m.imapIdle.waiting+"，仅轮询 "+m.imapIdle.fallback;
      const issues={scan:"Scan failed",notify:"Notification processing failed",retry:"Notification retry error"};
      const report=q("[data-report]");
      const summary=(data.values.enabled?"Automatic fetching enabled":"Automatic fetching paused")+" · Active: "+m.active+" · "+(m.checkedAt?"Last check "+time(m.checkedAt):"Waiting for first check")+
        (last?". Last round with activity or errors: "+time(last.startedAt)+" · Total: "+last.total+" · Finished: "+last.finished+" · Failed or changed: "+last.failed+" · "+last.durationMs+" ms. "+last.issues.map(i=>issues[i]||i).join(", "):". No activity since startup.")+
        (data.imapIdleEnabled&&m.imapIdle?" · IMAP IDLE connected: "+m.imapIdle.connected+" · Connecting: "+m.imapIdle.waiting+" · Polling only: "+m.imapIdle.fallback:"");
      mailLabel(report,report.textContent,summary);
      if(!full){
        if(revision!==data.revision)mailLabel(status,"其他窗口已修改设置，请重新读取。","Settings changed in another window. Reload settings.");
        return;
      }
      revision=data.revision;
      const d=data.defaults;
      q("[data-info]").textContent="当前来源："+(data.source==="default"?"系统默认":"站点所有者")+" · 版本 "+revision+(data.updatedAt?" · "+time(data.updatedAt):"")+"。默认开启，并发 "+d.concurrency+"，最短 "+d.minSeconds+" 秒，重试上限 "+d.maxRetrySeconds+" 秒。";
      const info=q("[data-info]");
      mailLabel(info,info.textContent,"Source: "+(data.source==="default"?"System defaults":"Site owner")+" · Revision "+revision+(data.updatedAt?" · "+time(data.updatedAt):"")+". Defaults: enabled, concurrency "+d.concurrency+", minimum "+d.minSeconds+" s, retry cap "+d.maxRetrySeconds+" s.");
      fields.imapIdleEnabled.checked=data.imapIdleEnabled===true;
      fields.idleMaxSeconds.value=data.idleMaxSeconds??0;
      fields.enabled.checked=data.values.enabled;
      for(const key of ["concurrency","minSeconds","maxRetrySeconds"])fields[key].value=data.values[key];
      q("[data-undo]").disabled=!data.canUndo;
      fieldset.disabled=false;
    }
    async function run(action){
      if(busy)return;
      const write=["save","reset","undo"].includes(action);
      if(write&&action!=="save"&&!confirmAction(uiText("确认"+(action==="undo"?"撤销上次修改":"恢复默认设置")+"？将影响全站后台收信。",(action==="undo"?"Undo the last change?":"Restore default settings?")+" This affects automatic fetching site-wide.")))return;
      const values={enabled:fields.enabled.checked,concurrency:fields.concurrency.valueAsNumber,minSeconds:fields.minSeconds.valueAsNumber,maxRetrySeconds:fields.maxRetrySeconds.valueAsNumber};
      busy=true;fieldset.disabled=true;
      try{
        const data=await request(url,write?{method:"PUT",body:JSON.stringify({action,revision,values,imapIdleEnabled:fields.imapIdleEnabled.checked,idleMaxSeconds:fields.idleMaxSeconds.valueAsNumber})}:{});
        mailLabel(status,write?"已保存，无需重启。":"",write?"Saved. No restart required.":"");
        update(data,action!=="refresh"||revision===undefined);
      }catch(error){statusError(status,error);}
      finally{busy=false;fieldset.disabled=revision===undefined;}
    }
    form.onsubmit=e=>{e.preventDefault();run("save");};
    for(const action of ["reset","undo","refresh","read"])q("[data-"+action+"]").onclick=()=>run(action);
    run("read");
    return box;
  }
  function versionPanel() {
    const box = element("section","ih-card");
    box.id = "ih-version";
    const current = element("p","", "正在读取运行版本…");
    const result = element("p","ih-muted");
    result.setAttribute("role","status");
    const button = element("button","ih-button","检查更新");
    button.type = "button";
    const history = element("a","ih-button ih-button-quiet","查看提交记录 ↗");
    history.href = "https://github.com/nbbk/inbox-harbor/commits/main/";
    history.target = "_blank";
    history.rel = "noopener noreferrer";
    const actions = element("div","");
    actions.style.cssText = "display:flex;flex-wrap:wrap;gap:10px";
    actions.append(button,history);
    box.append(element("h2","","系统版本"),current,
      element("p","ih-muted","检查更新会查询 GitHub 主分支和最近 100 条发布中的最高稳定版本号，缓存 1 分钟。预检仅在本机运行，两项操作均不会安装更新。"),actions,result);
    mailLabel(box.firstChild,"系统版本","System version");
    mailLabel(current,current.textContent,"Loading running version…");
    mailLabel(box.children[2],box.children[2].textContent,"Check GitHub main and the highest stable version among the latest 100 releases. Results are cached for one minute. Preflight runs locally. Neither action installs updates.");
    mailLabel(button,"检查更新","Check for updates");
    mailLabel(history,history.textContent,"Commit history ↗");
    async function load(check) {
      button.disabled = true;
      if (check) mailLabel(result,"正在查询 GitHub…","Checking GitHub…");
      try {
        const data = await request("/api/v1/system/version" + (check ? "?check=1" : ""));
        mailLabel(current,"运行版本 v" + data.version + " · " + (data.revision ? data.revision.slice(0,12) : "未记录构建提交"),"Running v"+data.version+" · "+(data.revision?data.revision.slice(0,12):"No build commit recorded"));
        if (check) {
          const labels = {current:"与主分支一致",available:"与主分支不同，请核对变更后再升级",unknown:"无法比较，请使用新版部署脚本重新构建",unavailable:"无法获取版本，请检查服务器网络或稍后重试"};
          result.textContent = (data.latest ? "main " + data.latest.slice(0,12) + " · " : "") + labels[data.status] + " · " + fmtDateTime(data.checkedAt);
          const states={current:"Matches main",available:"Differs from main. Review changes before upgrading.",unknown:"Cannot compare. Rebuild with the latest deployment script.",unavailable:"Cannot retrieve version. Check server connectivity or try later."};
          mailLabel(result,result.textContent,(data.latest?"main "+data.latest.slice(0,12)+" · ":"")+(states[data.status]||"Unknown")+" · "+fmtDateTime(data.checkedAt));
        }
      } catch {
        if (!check) mailLabel(current,"运行版本未知","Running version unknown");
        mailLabel(result,"版本信息读取失败，请稍后重试。","Version unavailable. Try again later.");
      } finally { if(!check) button.disabled = false; }
    }
    const pre=element("button","ih-button ih-button-quiet","升级前预检");
    pre.type="button";
    const releases=element("a","ih-button ih-button-quiet","正式发布 ↗");
    releases.href="https://github.com/nbbk/inbox-harbor/releases";
    releases.target="_blank";releases.rel="noopener noreferrer";
    actions.append(pre,releases);
    const release=element("div",""),report=element("div","");
    release.style.overflowWrap="anywhere";
    for(const item of [release,report])item.setAttribute("aria-live","polite");
    box.append(release,report);
    const upgrade=element("div",""),progress=element("p","ih-muted"),install=element("button","ih-button","备份并升级"),password=element("input","");
    const refresh=element("button","ih-button ih-button-quiet","刷新升级状态");
    install.type=refresh.type="button";
    password.type="password";password.autocomplete="current-password";password.placeholder="确认 Owner 当前密码";
    mailLabel(pre,pre.textContent,"Run upgrade preflight");
    mailLabel(releases,releases.textContent,"Releases ↗");
    mailLabel(install,install.textContent,"Back up and upgrade");
    mailLabel(refresh,refresh.textContent,"Refresh upgrade status");
    mailLabel(password,password.placeholder,"Confirm current owner password","placeholder");
    progress.setAttribute("role","status");
    upgrade.append(progress,password,install,refresh);
    box.append(upgrade);
    let target=null,ready=false,submitting=false,poll;
    function controls(){
      password.hidden=install.hidden=!target||!ready;
      install.disabled=submitting;
    }
    const phases={disabled:"未启用独立升级服务",idle:"升级服务就绪",offline:"升级服务暂不可用",preparing:"正在预检并创建备份",checking:"正在独立验签",pulling:"正在拉取镜像",verifying:"正在复核备份",switching:"正在切换并检查健康状态",rollback:"正在回滚镜像",failed:"升级前检查或准备失败，未切换镜像",complete:"升级完成，请刷新页面",reverted:"新版本未通过检查，已回滚旧镜像",emergency:"回滚未确认，请联系运维人员检查宿主机"};
    const phasesEn={disabled:"Standalone updater disabled",idle:"Updater ready",offline:"Updater unavailable",preparing:"Running preflight and creating a backup",checking:"Verifying signature independently",pulling:"Pulling image",verifying:"Rechecking backup",switching:"Switching image and checking health",rollback:"Rolling back image",failed:"Preflight or preparation failed. Image unchanged.",complete:"Upgrade complete. Refresh this page.",reverted:"New version failed checks. Previous image restored.",emergency:"Rollback unconfirmed. Ask the operator to check the host."};
    let statusSequence=0,misses=0;
    const advice={
      request:["请重新检查版本，确认应用和升级服务配套。","Check for updates again and verify the updater version."],
      instance:["请运行升级预检，核对当前容器、数据卷和数据库版本。","Run preflight and check the active container, volume and schema."],
      release:["请重新检查正式版本、签名公钥、目标摘要和兼容性。","Recheck the release, signing key, target digest and compatibility."],
      image:["镜像准备失败。请检查磁盘空间、镜像仓库连接和拉取权限。","Image preparation failed. Check disk space, registry access and pull permissions."],
      backup:["备份复核失败。请在加密备份中校验本次手动备份，并核对原主密钥。","Backup verification failed. Validate the manual backup and check the original master key."],
      changed:["切换前实例复查失败。请确认没有其他部署操作，再重新检查版本。","Instance recheck failed. Rule out concurrent deployments and check the release again."],
      interrupted:["升级服务在切换前中断。请检查服务状态并重新预检。","Updater interrupted before switching. Check its status and rerun preflight."]
    };
    async function readUpgrade(){
      if(submitting||!upgrade.isConnected)return;
      clearTimeout(poll);
      const seq=++statusSequence;
      let data;
      try{data=await request("/api/v1/system/upgrade",{signal:AbortSignal.timeout(10000)});}
      catch{data={phase:"offline"};}
      if(seq!==statusSequence||!upgrade.isConnected)return;
      const phase=data.phase;
      ready=!!data.ready&&["idle","complete","failed","reverted"].includes(phase);
      const active=["preparing","checking","pulling","verifying","switching","rollback"].includes(phase);
      const offline=phase==="offline";
      misses=offline?misses+1:0;
      const retry=offline&&misses<=3;
      const delay=retry?5*2**(misses-1):5;
      let tip=["",""];
      if(phase==="failed"&&Object.hasOwn(advice,data.failure))tip=advice[data.failure];
      if(phase==="emergency")tip=["停止重复升级，保留原卷、备份和回滚镜像。","Stop retrying. Preserve the original volume, backup and rollback image."];
      if(offline)tip=retry?["状态未确认，"+delay+" 秒后重新查询。","Status unconfirmed. Retrying in "+delay+" seconds."]:["状态未确认，请稍后手动刷新升级状态。","Status unconfirmed. Refresh upgrade status manually later."];
      const time=data.at?" · "+fmtDateTime(data.at):"";
      mailLabel(progress,[phases[phase]||"状态未知",tip[0]].filter(Boolean).join(" · ")+time,
        [phasesEn[phase]||"Unknown status",tip[1]].filter(Boolean).join(" · ")+time);
      controls();
      if(active||retry)poll=setTimeout(readUpgrade,delay*1000);
    }
    refresh.onclick=()=>{misses=0;readUpgrade();};
    install.onclick=async()=>{
      if(!password.value||!target||!ready||submitting)return;
      if(!confirmAction(uiText("将创建加密备份并切换至 "+target.tag+"。服务会短暂中断，失败时仅回退镜像。已单独保管主密钥？","Create an encrypted backup and switch to "+target.tag+"? Expect a brief interruption. Failure rolls back only the image. Have you stored the master key separately?")))return;
      const body=JSON.stringify({digest:target.digest,password:password.value});
      clearTimeout(poll);++statusSequence;misses=0;refresh.disabled=true;
      password.value="";submitting=true;controls();
      mailLabel(progress,"正在二次验证、检查版本并创建备份…","Verifying credentials, checking the release and creating a backup…");
      try{
        await request("/api/v1/system/upgrade",{method:"POST",body,signal:AbortSignal.timeout(120000)});
        target=null;ready=false;mailLabel(progress,"已提交升级请求","Upgrade request submitted");poll=setTimeout(readUpgrade,1500);
      }catch(error){
        target=null;ready=false;
        mailLabel(progress,error.message+" · 请先刷新升级状态，再重新检查版本。","Request unsuccessful or unconfirmed. Refresh upgrade status before checking releases again.");
      }
      finally{refresh.disabled=false;submitting=false;controls();}
    };
    controls();setTimeout(readUpgrade,0);
    async function loadRelease(){
      target=null;password.value="";controls();
      release.replaceChildren(mailLabel(element("p","ih-muted"),"正在查询正式版本…","Checking releases…"));
      try{
        const data=await request("/api/v1/system/version?check=release");
        const labels={empty:"暂无正式发布",unknown:"无法确定正式版本，请查看发布列表",current:"运行提交与发布标签一致",newer:"发现更高版本号，请核对提交和兼容性",older:"发布版本号低于当前版本",different:"版本号相同或无法比较，尚未确认运行提交一致",unresolved:"发布标签对应的提交尚未确认",unavailable:"正式版本查询失败，稍后可重试"};
        release.replaceChildren(element("h3","","正式版 "+(data.tag||"")),element("p","",labels[data.state]||"未知"));
        const states={empty:"No stable releases",unknown:"Cannot determine version. Check the release list.",current:"Running commit matches the release tag",newer:"Higher version found. Review commits and compatibility.",older:"Release version is lower than the running version",different:"Version numbers match or cannot be compared. Commit match unconfirmed.",unresolved:"Release tag commit unconfirmed",unavailable:"Release check failed. Try again later."};
        mailLabel(release.firstChild,release.firstChild.textContent,"Release "+(data.tag||""));
        mailLabel(release.lastChild,release.lastChild.textContent,states[data.state]||"Unknown");
        if(data.tag){
          const proof=data.signature;
          if(data.state==="newer"&&proof?.status==="verified"&&proof.compatible){
            target={digest:proof.digest,tag:data.tag};controls();
          }
          const hints={unsigned:"缺少签名清单",untrusted:"实例未配置发布公钥",invalid:"签名无效或清单与标签不符"};
          const message=proof?.status==="verified"
            ?"发布签名有效 · "+(proof.compatible?"同库版本和平台匹配，仍需部署检查":"不满足新版、平台或数据库版本条件")
            :(hints[proof?.status]||"无法核实发布身份")+"，不可自动安装";
          release.append(element("p","",message));
          const reasons={unsigned:"Signed manifest missing",untrusted:"No release public key configured",invalid:"Invalid signature or manifest tag mismatch"};
          mailLabel(release.lastChild,message,proof?.status==="verified"
            ?"Valid release signature · "+(proof.compatible?"Schema and platform match. Deployment checks still required.":"Version, platform or schema requirements not met.")
            :(reasons[proof?.status]||"Release identity unverified")+". Automatic installation unavailable.");
          if(proof?.status==="verified")release.append(element("p","ih-muted","目标库版本 "+proof.targetSchema+" · 镜像 "+proof.digest));
          if(proof?.status==="verified")mailLabel(release.lastChild,release.lastChild.textContent,"Target schema "+proof.targetSchema+" · Image "+proof.digest);
          const link=element("a","","查看发布详情 ↗");
          mailLabel(link,link.textContent,"Release details ↗");
          link.href=releases.href+"/tag/"+encodeURIComponent(data.tag);
          link.target="_blank";link.rel="noopener noreferrer";
          release.append(element("p","ih-muted",[data.publishedAt?fmtDate(data.publishedAt):"",data.sha?.slice(0,12)].filter(Boolean).join(" · ")),link);
          const notes=element("p","",data.notes||"暂无更新说明");
          if(!data.notes)mailLabel(notes,"暂无更新说明","No release notes");
          notes.style.whiteSpace="pre-wrap";release.append(notes);
        }
      }catch{release.replaceChildren(mailLabel(element("p",""),"正式版本查询失败","Release check failed"));}
    }
    pre.onclick=async()=>{
      pre.disabled=true;report.replaceChildren(mailLabel(element("p",""),"正在检查本机环境…","Checking local environment…"));
      try{
        const data=await request("/api/v1/system/version?check=preflight");
        const {free,required,sufficient}=data.capacity;
        const size=n=>n==null?"未知":(n/1048576).toFixed(1)+" MiB";
        const warnings=[];
        if(!data.nodeSupported)warnings.push("当前服务需要 Node.js 24 或更新版本");
        if(data.queryOnly)warnings.push("数据库连接处于只读查询模式");
        if(sufficient!==true)warnings.push(sufficient===false?"数据卷空间不足":"无法确认数据卷空间");
        if(!data.lastCheck)warnings.push("未找到成功备份或校验记录");
        report.replaceChildren(element("h3","","本机预检 · "+fmtDateTime(data.checkedAt)),
          element("p","",warnings.length?"请先处理："+warnings.join("；"):"当前环境基础检查通过"),
          element("p","","Node.js "+data.node+" · 数据库结构版本 "+data.schema),
          element("p","","数据卷可用空间 "+size(free)+" · 备份预计至少需要 "+size(required)),
          element("p","","最近备份或校验记录："+(data.lastCheck?fmtDateTime(data.lastCheck):"无")),
          element("p","ih-muted","历史记录不能保证文件仍可恢复。请先生成并校验新备份，另存主密钥。此处未检查镜像磁盘、目标签名和迁移兼容性。"));
        const warningText={"当前服务需要 Node.js 24 或更新版本":"Node.js 24 or newer required","数据库连接处于只读查询模式":"Database connection is query-only","数据卷空间不足":"Insufficient data volume space","无法确认数据卷空间":"Data volume capacity unknown","未找到成功备份或校验记录":"No successful backup or verification recorded"};
        const lines=["Local preflight · "+fmtDateTime(data.checkedAt),
          warnings.length?"Resolve first: "+warnings.map(w=>warningText[w]||w).join(", "):"Basic environment checks passed",
          "Node.js "+data.node+" · Schema "+data.schema,
          "Data volume free: "+(free==null?"Unknown":size(free))+" · Estimated backup minimum: "+(required==null?"Unknown":size(required)),
          "Last backup or verification: "+(data.lastCheck?fmtDateTime(data.lastCheck):"None"),
          "Past checks cannot guarantee recovery. Create and verify a fresh backup and store the master key separately. Image disk space, target signature and migration compatibility were not checked here."];
        lines.forEach((en,i)=>mailLabel(report.children[i],report.children[i].textContent,en));
        const go=element("button","ih-button ih-button-quiet","前往加密备份");
        mailLabel(go,go.textContent,"Go to encrypted backups");
        go.type="button";go.onclick=()=>document.getElementById("ih-backups")?.scrollIntoView({block:"start"});
        report.append(go);
      }catch(error){report.textContent=error.message;}
      finally{pre.disabled=false;}
    };
    button.onclick = async () => {
      try{await Promise.all([load(true),loadRelease()]);}finally{button.disabled=false;}
    };
    load(false);
    return box;
  }
  function legalSettings() {
    const section = element('section','ih-card'); section.id = 'ih-legal-settings';
    section.append(element('h2','','公开运营信息'),element('p','ih-section-copy','这些信息会公开显示在隐私权政策与服务条款中，可随时修改，不影响登录账号。对外开放和提交 OAuth 审核前，请填写真实运营者名称，并确认联系邮箱可用。'));
    const form = element('form','ih-auth-form');
    const ownerLabel = element('label','ih-field-label','运营者名称'); const ownerInput = document.createElement('input'); ownerInput.maxLength=200; ownerInput.value=branding.legal?.operatorName||''; ownerInput.placeholder='个人姓名或机构名称'; ownerLabel.append(ownerInput);
    const emailLabel = element('label','ih-field-label','公开联系邮箱'); const emailInput = document.createElement('input'); emailInput.type='email'; emailInput.required=true; emailInput.maxLength=254; emailInput.value=branding.legal?.contactEmail||''; emailLabel.append(emailInput);
    const save=element('button','ih-button','保存公开运营信息'); save.type='submit'; const status=element('p','ih-section-copy'); status.setAttribute('role','status');
    form.append(ownerLabel,emailLabel,save,status);
    mailLabel(section.firstChild,"公开运营信息","Public operator information");
    mailLabel(section.children[1],section.children[1].textContent,"These details appear in the privacy policy and terms of service. Changes do not affect sign-in. Before opening the site or submitting for OAuth review, provide the real operator name and a working contact email.");
    mailLabel(ownerLabel,"运营者名称","Operator name","first");
    mailLabel(ownerInput,ownerInput.placeholder,"Person or organization","placeholder");
    mailLabel(emailLabel,"公开联系邮箱","Public contact email","first");
    mailLabel(save,save.textContent,"Save operator information");
    const path='/api/v1/legal-settings',epoch=sessionEpoch;
    const info=element('p','ih-muted'),bar=element('div','ih-org-bar');
    function command(zh,en,action){
      const b=mailLabel(element('button','ih-button ih-button-quiet'),zh,en);
      b.type='button';b.onclick=()=>sync(action);bar.append(b);return b;
    }
    const reset=command('恢复默认运营信息','Reset operator information','reset');
    const undo=command('撤销运营信息修改','Undo operator change','undo');
    const reload=command('重新读取运营信息','Reload operator information','read');
    form.append(info,bar);
    let state,busy=false;
    async function sync(action){
      if(busy||(!state&&action!=='read'))return;
      const read=action==='read';
      if(read&&state&&!confirmAction(uiText('重新读取会替换当前草稿，继续？','Reload and discard current edits?')))return;
      const target=action==='undo'?state.previous:action==='reset'?state.defaults:null;
      if(target&&!confirmAction(uiText('以下信息将立即公开并替换当前草稿，继续？','Publish these details and replace current edits?')+'\n'+(target.operatorName||uiText('本站运营者（Owner）','Site owner'))+'\n'+target.contactEmail))return;
      busy=true;
      for(const el of [ownerInput,emailInput,save,reset,undo,reload])el.disabled=true;
      mailLabel(status,'处理中…','Working…');
      try{
        const out=await request(path,read?{}:{method:'PUT',body:JSON.stringify({action,revision:state.revision,
          ...(action==='save'?{operatorName:ownerInput.value,contactEmail:emailInput.value}:{})})});
        if(epoch!==sessionEpoch||!section.isConnected)return;
        state=out;
        const {operatorName,contactEmail,updatedAt}=out;
        branding.legal={operatorName,contactEmail,updatedAt};
        ownerInput.value=operatorName;emailInput.value=contactEmail;
        const time=updatedAt?' · '+fmtDateTime(updatedAt):'';
        mailLabel(info,(updatedAt?'后台设置':'系统默认')+' · 默认联系邮箱 '+out.defaults.contactEmail+' · 立即生效'+time,
          (updatedAt?'Configured':'Default')+' · Default email '+out.defaults.contactEmail+' · Applies immediately'+time);
        mailLabel(status,read?'':'已保存，公开页面已同步更新。',read?'':'Saved. Public pages updated.');
      }catch(error){
        if(error.responseCode==='LEGAL_CONFLICT')mailLabel(status,'运营信息已变化，草稿已保留。请核对后重新读取。','Information changed. Draft retained. Review before reloading.');
        else statusError(status,error);
      }finally{
        busy=false;reload.disabled=false;
        ownerInput.disabled=emailInput.disabled=save.disabled=reset.disabled=!state;
        undo.disabled=!state?.previous;
      }
    }
    form.onsubmit=event=>{event.preventDefault();sync('save');};
    sync('read');
    section.append(form);
    for(const [label,path] of [['应用首页','/'],['隐私权政策','/privacy'],['服务条款','/terms']]){const row=element('div','ih-simple-row');row.style.cssText='display:flex;gap:12px;flex-wrap:wrap;align-items:center;margin-top:16px';const link=element('a','',label);link.href=path;link.target='_blank';link.rel='noopener noreferrer';const field=document.createElement('input');field.readOnly=true;field.value=new URL(path,location.origin).href;field.setAttribute('aria-label',label+'地址');field.style.cssText='flex:1;min-width:180px;max-width:100%';const copy=element('button','ih-button ih-button-quiet','复制地址');copy.type='button';copy.setAttribute('aria-label','复制'+label+'地址');
      const en={"/":"Application home","/privacy":"Privacy policy","/terms":"Terms of service"}[path];
      mailLabel(link,label,en);
      mailLabel(field,label+"地址",en+" URL","aria-label");
      mailLabel(copy,"复制地址","Copy URL");
      mailLabel(copy,"复制"+label+"地址","Copy "+en+" URL","aria-label");
      copy.onclick=async()=>{try{await navigator.clipboard.writeText(field.value);mailLabel(status,label+"地址已复制。",en+" URL copied.");}catch{field.focus();field.select();mailLabel(status,"请复制已选中的地址。","Copy the selected URL.");}};row.append(link,field,copy);section.append(row);}
    section.append(element('p','ih-section-copy','以上为当前访问域名的地址。请从正式 HTTPS 域名登录后复制，并用未登录窗口确认页面可访问，再填写到 Google Branding 或 Microsoft 应用信息中。'));
    mailLabel(section.lastChild,section.lastChild.textContent,"These URLs use the current domain. Copy them from your production HTTPS site and verify they work while signed out before entering them in Google Branding or Microsoft app settings.");
    return section;
  }

  let english=false;
  try{english=localStorage.getItem("inboxharbor.language")==="en";}catch{}
  const uiText=(zh,en)=>english?en:zh;
  document.documentElement.lang=uiText("zh-CN","en");
  function languageButton(refresh){
    const control=element("button","ih-button ih-button-quiet");
    control.type="button";
    function applyLanguage(){
      control.textContent=uiText("English","简体中文");
      control.lang=uiText("en","zh-CN");
      refresh();
    }
    control.onclick=()=>{
      english=!english;
      document.documentElement.lang=uiText("zh-CN","en");
      try{localStorage.setItem("inboxharbor.language",document.documentElement.lang);}catch{}
      applyLanguage();
      revealNavigation();
    };
    applyLanguage();
    return control;
  }
  function renderLock() {
    root.innerHTML = "";
    const box = element("div", "ih-lock");
    const card = element("div");
    const title = element("h1", "", branding.siteName || "InboxHarbor"); title.dataset.siteName = "true";
    card.append(brandMark(), title, element("p", "", "连接 Google 与 Microsoft 邮箱，集中阅读、搜索、分类邮件，提取验证码并按需发送通知。"));
    const form = element("form", "ih-auth-form");
    const email = document.createElement("input");
    email.type = "email"; email.placeholder = "邮箱地址"; email.required = true;
    email.autocomplete = "username"; email.setAttribute("aria-label", "邮箱地址");
    const input = document.createElement("input");
    input.type = "password"; input.placeholder = "密码"; input.required = true;
    input.autocomplete = "current-password"; input.setAttribute("aria-label", "密码");
    const button = element("button", "ih-button ih-auth-primary", "登录");
    button.type = "submit";
    const otp=element("input");
    otp.placeholder="验证器 6 位动态码";otp.inputMode="numeric";otp.autocomplete="one-time-code";otp.maxLength=6;
    otp.setAttribute("aria-label","登录动态码");
    email.oninput=input.oninput=()=>{otp.remove();otp.value="";otp.required=false;};
    form.append(email, input, button);
    form.onsubmit = async (e) => {
      e.preventDefault(); button.disabled = true;
      try {
        const result = await request("/api/auth/login", {method:"POST",body:JSON.stringify({email:email.value,password:input.value,...(otp.isConnected?{otp:otp.value}:{})})});
        if(result.requiresTotp){
          input.after(otp);otp.required=true;otp.focus();button.disabled=false;return;
        }
        currentUser = result.user; try { localStorage.setItem("inboxharbor.active-user", currentUser.id); } catch {} restorePreferences(); render();
      } catch (error) { toastError(error); if(otp.isConnected){otp.value="";otp.focus();} button.disabled = false; }
    };
    const actions = element("div", "ih-auth-actions");
    const action = (label, handler) => {
      const control = element("button", "ih-button ih-button-quiet", label);
      control.type = "button"; control.onclick = handler; actions.append(control);
    };
    if (!authConfig.ownerInitialized) action("首次设置 Owner", renderBootstrap);
    if (authConfig.allowPublicRegistration) action("创建账号", () => renderRegistration());
    if (pendingInviteToken && featureOn("invitations")) action("接受邀请", () => renderRegistration(pendingInviteToken));
    action("忘记密码", renderRecoveryReset);
    card.append(form, actions, legalLinks()); box.append(card); root.append(box);
    const links=card.querySelector(".ih-legal-links");
    const actionNames=new Map([["首次设置 Owner","Set up owner"],["创建账号","Create account"],["接受邀请","Accept invitation"],["忘记密码","Forgot password?"]]);
    const controls=Array.from(actions.children,node=>[node,node.textContent]);
    const description=card.querySelector("p"), original=description.textContent;
    const language=languageButton(()=>{
      description.textContent=uiText(original,"Connect Google and Microsoft mailboxes to read, search and sort mail, find verification codes and receive notifications.");
      for(const [field,zh,en] of [[email,"邮箱地址","Email address"],[input,"密码","Password"],[otp,"验证器 6 位动态码","6-digit authenticator code"]]){
        field.placeholder=uiText(zh,en);
        field.setAttribute("aria-label",field===otp?uiText("登录动态码",en):field.placeholder);
      }
      button.textContent=uiText("登录","Sign in");
      for(const [node,zh] of controls)node.textContent=uiText(zh,actionNames.get(zh)||zh);
      links.setAttribute("aria-label",uiText("政策与条款","Policies and terms"));
      links.children[0].textContent=uiText("隐私权政策","Privacy policy");
      links.children[1].textContent=uiText("服务条款","Terms of service");
    });
    actions.append(language);
  }
  function confirmPassword(title,description,action,withCode=false){
    return new Promise(resolve=>{
      const dialog=element("dialog","ih-recovery-notice");
      dialog.setAttribute("aria-label",title);
      const form=element("form");
      const label=element("label","ih-field-label",uiText("验证当前密码","Verify current password"));
      const input=element("input");
      input.type="password";input.autocomplete="current-password";input.required=true;input.maxLength=1024;
      label.append(input);
      const otp=element("input");
      if(withCode){
        otp.required=true;otp.inputMode="numeric";otp.maxLength=6;otp.autocomplete="one-time-code";
        otp.placeholder=uiText("验证器 6 位动态码","6-digit authenticator code");otp.setAttribute("aria-label",uiText("恢复码轮换动态码","Authenticator code for recovery code rotation"));
      }
      const controls=element("div","ih-recovery-actions");
      const cancel=element("button","ih-button ih-button-quiet",uiText("取消","Cancel"));
      const submit=element("button","ih-button",action);
      cancel.type="button";submit.type="submit";
      const epoch=sessionEpoch;
      function finish(value){
        input.value="";
        dialog.close();dialog.remove();
        resolve(epoch===sessionEpoch?value:null);
      }
      cancel.onclick=()=>finish(null);
      dialog.oncancel=e=>{e.preventDefault();finish(null);};
      form.onsubmit=e=>{e.preventDefault();finish(withCode?{currentPassword:input.value,otp:otp.value}:input.value);};
      controls.append(cancel,submit);
      form.append(element("h2","",title),element("p","ih-muted",description),label,...(withCode?[otp]:[]),controls);
      dialog.append(form);root.append(dialog);dialog.showModal();input.focus();
    });
  }
  function displayRecoveryCodes(codes){pendingRecoveryCodes=Array.isArray(codes)?codes.filter(Boolean):[];}
  function renderRecoveryNotice() {
    root.querySelector(".ih-recovery-notice")?.remove();
    if (!pendingRecoveryCodes?.length) return;
    const previousFocus = document.activeElement;
    const box = element("dialog", "ih-recovery-notice");
    box.setAttribute("aria-labelledby", "ih-recovery-title");
    box.setAttribute("aria-describedby", "ih-recovery-description");
    const title = element("h2", "", uiText("请保存恢复码","Save your recovery codes")); title.id = "ih-recovery-title";
    const description = element("p", "ih-section-copy", uiText("这些恢复码只显示这一次。请复制或下载到离线密码管理器。","These codes are shown only once. Copy or download them to an offline password manager."));
    description.id = "ih-recovery-description";
    const codes = element("pre", "ih-recovery-codes", pendingRecoveryCodes.join("\n"));
    const status = element("p", "ih-recovery-status"); status.setAttribute("role", "status");
    const actions = element("div", "ih-recovery-actions");
    const copy = element("button", "ih-button ih-button-quiet", uiText("复制恢复码","Copy recovery codes"));
    copy.type = "button";
    copy.onclick = async () => {
      try {
        if (!navigator.clipboard) throw new Error("clipboard unavailable");
        await navigator.clipboard.writeText(pendingRecoveryCodes.join("\n"));
        status.textContent = uiText("已复制恢复码。","Recovery codes copied.");
      } catch { status.textContent = uiText("无法自动复制，请选择恢复码复制，或点击下载。","Cannot copy automatically. Select the codes to copy them or download them."); }
    };
    const download = element("button", "ih-button ih-button-quiet", uiText("下载恢复码","Download recovery codes"));
    download.type = "button";
    download.onclick = () => {
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob([pendingRecoveryCodes.join("\n") + "\n"], {type:"text/plain"}));
      link.download = "inboxharbor-recovery-codes.txt";
      link.click(); setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    };
    const close = element("button", "ih-button", uiText("我已安全保存","I saved them securely"));
    close.type = "button";
    close.onclick = () => {
      pendingRecoveryCodes = null; box.close(); box.remove();
      if (previousFocus?.isConnected && previousFocus !== document.body) previousFocus.focus();
      else root.querySelector(".ih-head button")?.focus();
    };
    box.addEventListener("cancel", event => { event.preventDefault(); status.textContent = "保存恢复码后，请点击“我已安全保存”。"; });
    actions.append(copy, download, close);
    box.append(title, description, codes, status, actions);
    root.append(box); box.showModal(); copy.focus();
  }
  function renderBootstrap(){renderAuthForm("初始化收件港","用启动终端显示的本机管理口令，创建唯一 Owner。",async values=>{const created=await request("/api/auth/bootstrap",{method:"POST",headers:{Authorization:`Bearer ${values.recovery}`},body:JSON.stringify({email:values.email,password:values.password})});displayRecoveryCodes(created.user.recoveryCodes);const result=await request("/api/auth/login",{method:"POST",body:JSON.stringify({email:values.email,password:values.password})});currentUser=result.user; try { localStorage.setItem("inboxharbor.active-user", currentUser.id); } catch {} authConfig.ownerInitialized=true; restorePreferences(); render();},true);}
  function renderRecoveryReset(){renderAuthForm("恢复访问","输入邮箱、一次性恢复码和新密码。使用后会退出所有设备并解除双重验证，请登录后重新绑定。",async values=>{await request('/api/auth/recovery/reset',{method:'POST',body:JSON.stringify({email:values.email,code:values.recovery,newPassword:values.password})});toast(uiText('密码已重置，请登录','Password reset. Please sign in.'),"success");renderLock();},true);}
  function renderRegistration(inviteToken=""){renderAuthForm(inviteToken?"接受邀请":"创建账号",inviteToken?"设置你的登录邮箱和密码。":"公开注册已由管理员开启。",async values=>{const endpoint=inviteToken?"/api/auth/invitations/accept":"/api/auth/register";const created=await request(endpoint,{method:"POST",body:JSON.stringify(inviteToken?{token:inviteToken,email:values.email,password:values.password}:{email:values.email,password:values.password})});displayRecoveryCodes(created.user.recoveryCodes);const result=await request("/api/auth/login",{method:"POST",body:JSON.stringify({email:values.email,password:values.password})});currentUser=result.user; try { localStorage.setItem("inboxharbor.active-user", currentUser.id); } catch {} restorePreferences(); render();});}
  function renderAuthForm(title,description,submit,needsRecovery=false){root.innerHTML="";const box=element("div","ih-lock"),card=element("div");card.append(brandMark(),element("h1","",title),element("p","",description));const form=element("form","ih-auth-form");const email=document.createElement("input");email.type="email";email.placeholder="邮箱地址";email.required=true;const password=document.createElement("input");password.type="password";password.placeholder="至少 12 位密码";password.minLength=12;password.required=true;form.append(email,password);let recovery;if(needsRecovery){recovery=document.createElement("input");recovery.type="password";recovery.placeholder=title==="恢复访问"?"一次性恢复码":"本机管理口令（仅首次使用）";recovery.required=true;form.append(recovery);}const button=element("button","ih-button ih-auth-primary","继续");form.append(button);form.onsubmit=async e=>{e.preventDefault();button.disabled=true;try{await submit({email:email.value,password:password.value,recovery:recovery?.value});}catch(error){toastError(error);button.disabled=false;}};const back=element("button","ih-button ih-button-quiet","返回登录");back.type="button";back.onclick=renderLock;form.append(back);card.append(form);box.append(card);root.append(box);}
  function element(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }
  // Mail body with clickable links, built from text nodes and anchors only:
  // user content never goes through innerHTML. The shared tokenizer only
  // yields http/https/mailto hrefs; the scheme is re-checked before use.
  function appendMailText(parent, text) {
    const tokens = window.IH_MAIL_TEXT?.tokenizeMailText(text ?? "");
    if (!tokens) { parent.textContent = text ?? ""; return parent; }
    for (const token of tokens) {
      if (token.type === "link" && /^(?:https?:|mailto:)/i.test(token.href)) {
        const link = document.createElement("a");
        link.href = token.href;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = token.text;
        parent.append(link);
      } else parent.append(document.createTextNode(token.text));
    }
    return parent;
  }
  function mailBodyElement(cls, text) {
    return appendMailText(element("div", cls), text);
  }
  function navigationControls(shell,side,nav,mobile,all){
    const key="inboxharbor.sidebar."+currentUser.id;
    const compact={overview:"概览",workbench:"工作台",codes:"验码",accounts:"账户",connectors:"设置",notifications:"通知",profile:"我的",admin:"管理",guide:"帮助"};
    const names={overview:"Overview",workbench:"Dashboard",codes:"Verification codes",accounts:"Mail accounts",connectors:"Connectors",notifications:"Notifications",profile:"Profile",admin:"Admin",guide:"Help"};
    const short={overview:"Home",workbench:"Stats",codes:"Codes",accounts:"Mail",connectors:"Setup",notifications:"Alerts",profile:"Me",admin:"Admin",guide:"Help"};
    const toggle=element("button","ih-side-toggle");
    nav.id="ih-desktop-nav";
    nav.setAttribute("aria-label","主导航");
    toggle.setAttribute("aria-controls",nav.id);
    const navButtons=[...nav.querySelectorAll("[data-page]")];
    const mobileButtons=[...mobile.querySelectorAll("[data-page]")];
    const groups=[...nav.querySelectorAll(".ih-nav-group")];
    for(const button of navButtons){
      button.title=button.dataset.label;
      button.setAttribute("aria-label",button.title);
    }
    function apply(small){
      shell.classList.toggle("ih-compact",small);
      toggle.setAttribute("aria-expanded",String(!small));
      toggle.setAttribute("aria-label",small?uiText("展开侧栏","Expand sidebar"):uiText("收起侧栏","Collapse sidebar"));
      toggle.title=toggle.getAttribute("aria-label");
      toggle.textContent=small?uiText("展开","Open"):uiText("‹  收起侧栏","‹  Collapse sidebar");
      for(const button of navButtons){
        const label=button.querySelector(".ih-nav-label");
        if(label)label.textContent=small?uiText(compact[button.dataset.page],short[button.dataset.page]):uiText(button.dataset.label,names[button.dataset.page]);
      }
    }
    let small=false;
    try{small=localStorage.getItem(key)==="compact";}catch{}
    apply(small);
    toggle.onclick=()=>{
      small=!small;apply(small);
      try{localStorage.setItem(key,small?"compact":"full");}catch{}
    };
    side.insertBefore(toggle,nav);
    mobile.setAttribute("aria-label","手机导航");
    const bar=element("div","ih-mobile-bar");
    bar.append(mobile);
    shell.append(bar);
    all.onclick=()=>{
      const dialog=element("dialog","ih-all-pages");
      dialog.setAttribute("aria-label",uiText("全部页面","All pages"));
      const grid=element("div","ih-page-grid");
      for(const item of navButtons){
        const choice=element("button","ih-button ih-button-quiet",uiText(item.dataset.label,names[item.dataset.page]));
        if(item.classList.contains("active"))choice.setAttribute("aria-current","page");
        choice.onclick=()=>{
          dialog.close();dialog.remove();show(item.dataset.page);
          window.scrollTo({top:0,behavior:"instant"});
        };
        grid.append(choice);
      }
      const close=element("button","ih-button ih-button-quiet",uiText("关闭导航","Close navigation"));
      close.onclick=()=>dialog.close();
      dialog.onclose=()=>dialog.remove();
      const actions=element("div","ih-all-actions");
      for(const selector of [".ih-language","#ih-logout"]){
        const source=root.querySelector(".ih-head "+selector);
        if(!source)continue;
        const action=element("button","ih-button ih-button-quiet",source.textContent);
        action.onclick=()=>{dialog.close();dialog.remove();source.click();};
        actions.append(action);
      }
      dialog.append(element("h2","",uiText("全部页面","All pages")),grid,actions,close);
      shell.append(dialog);dialog.showModal();
      grid.querySelector('[aria-current="page"]')?.focus();
    };
    return ()=>{
      for(const button of navButtons){
        button.title=uiText(button.dataset.label,names[button.dataset.page]);
        button.setAttribute("aria-label",button.title);
      }
      const mobileEn={overview:"Overview",workbench:"Workbench",codes:"Codes",accounts:"Accounts",profile:"Me"};
      for(const button of mobileButtons){
        button.setAttribute("aria-label",uiText(button.dataset.short,mobileEn[button.dataset.page]||short[button.dataset.page]));
        const label=button.querySelector(".ih-nav-label");
        if(label)label.textContent=uiText(button.dataset.short,mobileEn[button.dataset.page]||short[button.dataset.page]);
      }
      for(const group of groups)group.textContent=uiText(group.dataset.label,group.dataset.labelEn);
      nav.setAttribute("aria-label",uiText("主导航","Main navigation"));
      mobile.setAttribute("aria-label",uiText("手机导航","Mobile navigation"));
      all.setAttribute("aria-label",uiText("全部页面","All pages"));
      all.title=uiText("全部页面","All pages");
      apply(small);
    };
  }
  function revealNavigation(){
    // The five-item tab bar always fits; nothing to scroll into view.
  }
  window.addEventListener("resize",revealNavigation);
  const navIcons={overview:"◎",workbench:"✉",codes:"⚿",accounts:"▦",connectors:"⬡",notifications:"◉",profile:"◐",admin:"♛",guide:"?"};
  function navButton(label, page, shortLabel) {
    const b = element("button", page === "overview" ? "active" : "");
    b.dataset.page = page;
    b.dataset.label = label;
    b.dataset.short = shortLabel || label;
    const icon=element("span","ih-nav-icon",navIcons[page]||"•");
    icon.setAttribute("aria-hidden","true");
    const badge=element("span","ih-nav-badge","");
    badge.hidden=true;
    b.append(icon,element("span","ih-nav-label",shortLabel||label),badge);
    return b;
  }
  function navGroup(label,labelEn){
    const group=element("div","ih-nav-group",label);
    group.dataset.label=label;
    group.dataset.labelEn=labelEn;
    group.setAttribute("aria-hidden","true");
    return group;
  }

  // Interaction tidying (v1.2.1): secondary actions live behind a "More"
  // menu, long explanations behind a "!" dialog, and low-frequency
  // sections in collapsible folds. Frequent actions stay visible.
  function moreMenu(items,zh="更多",en="More",key=""){
    const wrap=element("span","ih-more-wrap");
    const toggle=element("button","ih-button ih-button-quiet ih-more-toggle");
    toggle.type="button";
    if(key)toggle.dataset.more=key;
    toggle.setAttribute("aria-haspopup","true");
    toggle.setAttribute("aria-expanded","false");
    mailLabel(toggle,zh+" ▾",en+" ▾");
    const menu=element("div","ih-more-menu");
    menu.hidden=true;
    for(const item of items){if(item)menu.append(item);}
    const close=()=>{menu.hidden=true;toggle.setAttribute("aria-expanded","false");document.removeEventListener("click",outside,true);};
    const outside=e=>{if(!wrap.contains(e.target))close();};
    toggle.onclick=e=>{
      e.stopPropagation();
      const open=menu.hidden;
      for(const other of document.querySelectorAll(".ih-more-menu:not([hidden])"))other.hidden=true;
      menu.hidden=!open;
      toggle.setAttribute("aria-expanded",String(open));
      if(open)document.addEventListener("click",outside,true);else document.removeEventListener("click",outside,true);
    };
    menu.addEventListener("click",e=>{
      if(e.target.closest("button")&&!e.target.closest(".ih-more-keep"))close();
    });
    wrap.append(toggle,menu);
    return wrap;
  }
  function helpButton(titleZh,titleEn,bodyZh,bodyEn){
    const button=element("button","ih-help-button","!");
    button.type="button";
    mailLabel(button,titleZh+"说明",titleEn+" details","aria-label");
    mailLabel(button,titleZh+"说明",titleEn+" details","title");
    button.onclick=e=>{
      e.stopPropagation();
      const dialog=element("dialog","ih-dialog ih-help-dialog");
      dialog.setAttribute("aria-label",uiText(titleZh,titleEn));
      const box=element("section","ih-dialog-card");
      const head=element("div","ih-dialog-head");
      const close=element("button","ih-dialog-close","×");
      close.type="button";
      close.setAttribute("aria-label",uiText("关闭说明","Close details"));
      close.onclick=()=>dialog.close();
      head.append(element("h2","",uiText(titleZh,titleEn)),close);
      box.append(head,element("p","ih-muted",uiText(bodyZh,bodyEn)));
      dialog.append(box);
      dialog.onclose=()=>dialog.remove();
      (root||document.body).append(dialog);
      dialog.showModal();
    };
    return button;
  }
  // Turn a card into a collapsible fold: its heading becomes the summary,
  // everything else moves into the fold body. Header actions (save buttons)
  // stay visible next to the summary. Returns the section.
  function foldCard(section,{open=false}={}){
    if(!section||section.dataset.folded)return section;
    const heading=section.querySelector(":scope > h2, :scope > h3, :scope > .ih-section-head h2, :scope > .ih-section-head h3");
    if(!heading)return section;
    section.dataset.folded="1";
    const details=element("details","ih-fold");
    details.open=open;
    const summary=element("summary","ih-fold-summary");
    const chevron=element("span","ih-fold-chevron","▾");
    chevron.setAttribute("aria-hidden","true");
    const body=element("div","ih-fold-body");
    const actions=[];
    const headBlock=heading.closest(".ih-section-head");
    if(headBlock&&headBlock.parentElement===section){
      // Description text beside the heading goes into the body; buttons
      // in the header stay visible as actions.
      const intro=[];
      for(const node of [...headBlock.querySelectorAll(":scope > *, :scope > div > *")]){
        if(node===heading||node.contains(heading))continue;
        if(node.tagName==="BUTTON"||node.querySelector?.(":scope > button"))actions.push(node);
        else intro.push(node);
      }
      summary.append(heading,chevron);
      for(const node of intro)body.append(node);
      for(const node of [...section.childNodes])if(node!==headBlock)body.append(node);
    }else{
      summary.append(heading,chevron);
      for(const node of [...section.childNodes])if(node!==heading)body.append(node);
    }
    details.append(summary,body);
    section.replaceChildren(details,...actions);
    if(actions.length)section.classList.add("ih-fold-with-actions");
    return section;
  }
  function mountNotice() {
    const banner = element("aside","ih-card");
    banner.setAttribute("aria-label","站内公告");
    mailLabel(banner,"站内公告","Site announcement","aria-label");
    banner.style.cssText = "display:none;overflow-wrap:anywhere;white-space:pre-wrap;margin-bottom:16px";
    root.querySelector(".ih-head").after(banner);
    const editor = root.querySelector("#ih-notice-editor");
    const input = element("textarea");
    input.rows = 4;
    input.style.width = "100%";
    input.setAttribute("aria-label","公告内容");
    const save = element("button","ih-button","发布公告");
    const reload = element("button","ih-button ih-button-quiet","重新加载公告");
    const status = element("p","ih-muted");
    status.setAttribute("role","status");
    if(editor){
      const buttons = element("div","ih-board-row");
      buttons.append(save,reload);
      editor.append(element("h2","","站内公告"),element("p","ih-section-copy","所有登录用户刷新页面后可见。最多 500 字，纯文本，不要填写密码或其他敏感信息。清空内容后保存即可撤下。重新加载将放弃未保存的修改。"),input,buttons,status);
      mailLabel(editor.firstChild,"站内公告","Site announcement");
      mailLabel(editor.children[1],editor.children[1].textContent,"Signed-in users see this after refreshing. Up to 500 characters of plain text. Do not include secrets. Save empty text to withdraw. Reloading discards unsaved edits.");
      mailLabel(input,"公告内容","Announcement text","aria-label");
      mailLabel(save,"发布公告","Publish announcement");
      mailLabel(reload,"重新加载公告","Reload announcement");
      foldCard(editor);
    }
    let revision;
    function display(data) {
      if(!Number.isSafeInteger(data.revision)||typeof data.text!=="string")throw Error();
      revision = data.revision;
      input.value = data.text;
      input.oninput();
      const key = "inboxharbor.notice."+currentUser.id;
      const dismiss = element("button","ih-button ih-button-quiet","不再显示此公告");
      dismiss.onclick = () => {
        banner.style.display = "none";
        try {localStorage.setItem(key,String(data.revision));} catch {}
      };
      let hidden = false;
      try {hidden = localStorage.getItem(key)===String(data.revision);} catch {}
      banner.replaceChildren(element("strong","","站内公告"),element("p","",data.text),dismiss);
      mailLabel(banner.firstChild,"站内公告","Site announcement");
      mailLabel(dismiss,dismiss.textContent,"Dismiss this announcement");
      banner.style.display = data.text&&!hidden?"block":"none";
    }
    input.oninput = () => { mailLabel(save,input.value.trim()?"发布公告":"撤下公告",input.value.trim()?"Publish announcement":"Withdraw announcement"); };
    async function sync(write) {
      const text = input.value.trim();
      if(write && !text && !confirmAction(uiText("确定撤下站内公告？","Withdraw the site announcement?")))return;
      input.disabled = save.disabled = reload.disabled = true;
      mailLabel(status,write?"正在保存…":"正在加载…",write?"Saving…":"Loading…");
      try {
        const data = await request("/api/v1/notice",write?{method:"PUT",body:JSON.stringify({revision,text})}:{cache:"no-store"});
        if(!banner.isConnected)return;
        display(data);
        mailLabel(status,data.text?"公告已发布":"暂无公告",data.text?"Announcement published":"No announcement");
      } catch (error) {
        mailLabel(status,error.message || "公告暂不可用，请重新加载。",error.message||"Announcement unavailable. Reload to retry.");
      } finally {
        reload.disabled = false;
        input.disabled = save.disabled = revision===undefined;
      }
    }
    save.onclick = () => sync(true);
    reload.onclick = () => sync(false);
    sync(false);
  }
  function render() {
    localAlerts?.stop();localAlerts=null;
    codesController?.stop();
    ++sessionEpoch;
    try{localStorage.setItem("inboxharbor.active-user",currentUser.id);}catch{}
    restorePreferences();
    root.innerHTML = "";
    const shell = element("div", "ih-shell");
    const side = element("aside", "ih-side");
    const brand = element("div", "ih-brand");
    const brandText = element("div");
    const brandName = element("b", "", branding.siteName || "InboxHarbor"); brandName.dataset.siteName = "true";
    brandText.append(brandName, element("small", "", "收 件 港"));
    brand.replaceChildren(brandText); brand.prepend(brandMark());
    const nav = element("nav", "ih-nav");
    nav.append(navGroup("邮件","Mail"));
    nav.append(navButton("概览","overview"),navButton("工作台","workbench"),navButton("验证码中心","codes"));
    nav.append(navGroup("管理","Manage"));
    nav.append(navButton("邮箱账户","accounts"),navButton("通知渠道","notifications"));
    if(currentUser?.role === "owner")nav.append(navButton("连接器设置","connectors"));
    nav.append(navGroup("系统","System"));
    nav.append(navButton("个人中心","profile"));
    if(currentUser?.role === "owner" || currentUser?.role === "admin")nav.append(navButton("管理后台","admin"));
    nav.append(navButton("使用说明","guide"));
    const local=element("div", "ih-local");
    local.append(element("span","ih-local-dot"),element("span","ih-local-text","本机私有服务 · 同步正常"));
    side.append(brand, nav, local);
    const main = element("main", "ih-main");
    const head = element("header", "ih-head");
    const topTitle=element("div","ih-top-title");
    topTitle.append(element("strong","","邮件中心"),element("span","","MAIL CENTER"));
    const who = element("div", "ih-user-menu");
    const avatar=element("span","ih-avatar",(currentUser?.email||"港").trim().charAt(0).toUpperCase()||"港");
    avatar.title=currentUser?.email||"";
    avatar.setAttribute("aria-hidden","true");
    who.append(avatar,element("span", "ih-user-email", currentUser?.email || ""), element("span", "ih-role", currentUser?.role === "owner" ? "Owner" : currentUser?.role === "admin" ? "管理员" : "成员"));
    const logout = element("button", "ih-button ih-button-quiet", "退出");
    logout.id="ih-logout";
    logout.onclick = async()=>{try{await request("/api/auth/logout",{method:"POST"});}finally{lock();}};
    const privacy=element("button","ih-button ih-button-quiet","隐私模式");
    privacy.id="ih-privacy-toggle";
    privacy.title="隐藏此页面内容（Alt + Shift + H）";
    privacy.onclick=coverPrivacy;
    const searchAll=element("button","ih-button ih-button-quiet ih-search-pill");
    searchAll.append(element("span","ih-search-label","⌕ 搜索主题、发件人或正文"),element("kbd","","Ctrl K"));
    searchAll.setAttribute("aria-label","全局搜索");
    searchAll.title="全局搜索（Ctrl / ⌘ + K）";
    searchAll.onclick=globalSearch;
    const composeTop=element("button","ih-button ih-compose-top","＋ 写邮件");
    composeTop.id="ih-compose-top";
    composeTop.onclick=()=>openCompose();
    const allPages=element("button","ih-open-pages","⋯");
    allPages.type="button";
    allPages.setAttribute("aria-label","全部页面");
    allPages.setAttribute("aria-haspopup","dialog");
    allPages.title="全部页面";
    head.append(topTitle,searchAll,privacy,composeTop,who,logout,allPages);
    const banner=element("button","ih-button ih-button-quiet");
    banner.id="ih-reminder-banner";banner.hidden=true;
    banner.setAttribute("aria-live","polite");banner.onclick=()=>showReminders();
    main.append(
      head,banner,healthBanner(),
      overview(),
      workbench(),
      codeCenter(),
      accounts(),
      ...(currentUser?.role === "owner" ? [connectors()] : []),
      notifications(),
      profile(),
      ...(currentUser?.role === "owner" || currentUser?.role === "admin" ? [admin()] : []),
      guide(),
    );
    shell.append(side, main);
    const mobile = element("nav", "ih-mobile");
    mobile.append(
      navButton("概览","overview","概览"),
      navButton("工作台","workbench","工作台"),
      navButton("验证码中心","codes","验证码"),
      navButton("邮箱账户","accounts","账户"),
      navButton("个人中心","profile","我的"),
    );
    const updateNavigation=navigationControls(shell,side,nav,mobile,allPages);
    const role=who.querySelector(".ih-role"),roleName=role.textContent;
    const language=languageButton(()=>{
      updateNavigation();
      refreshMailLabels(main);
      drawHealth();
      role.textContent=uiText(roleName,roleName==="管理员"?"Admin":roleName==="成员"?"Member":roleName);
      side.querySelector(".ih-local-text").textContent=uiText("本机私有服务 · 同步正常","Self-hosted · Sync healthy");
      logout.textContent=uiText("退出","Sign out");
      privacy.textContent=uiText("隐私模式","Privacy");
      privacy.title=uiText("隐藏此页面内容（Alt + Shift + H）","Hide content (Alt + Shift + H)");
      searchAll.querySelector(".ih-search-label").textContent=uiText("⌕ 搜索主题、发件人或正文","⌕ Search subject, sender or body");
      searchAll.setAttribute("aria-label",uiText("全局搜索","Search"));
      searchAll.title=uiText("全局搜索（Ctrl / ⌘ + K）","Search (Ctrl / ⌘ + K)");
      composeTop.textContent=uiText("＋ 写邮件","＋ Compose");
      paintTopTitle();
      paintOverviewStats();
      main.querySelector(".ih-mail-head h1").textContent=uiText("邮件中心","Mail center");
      main.querySelector(".ih-mail-head p").textContent=uiText("聚合查看所有账户的重要邮件与验证码。","Important mail and verification codes across your accounts.");
      main.querySelector("#ih-compose").textContent=uiText("写邮件","Compose");
      const refresh=main.querySelector("#ih-mail-refresh");
      refresh.textContent=refresh.disabled?uiText("刷新中…","Refreshing…"):uiText("刷新列表","Refresh");
    });
    language.classList.add("ih-language");
    head.insertBefore(language,privacy);
    root.append(shell);
    startHealthWatch();
    clearTimeout(reminderTimer);
    reminderTimer=setTimeout(checkReminders,30000);
    try{if(sessionStorage.getItem(privacyKey())==="on")coverPrivacy();}catch{}
    if(document.hidden)autoCover();
    mountNotice();
    connectionBanner(shell);
    updateInstall();
    root
      .querySelectorAll("[data-page]")
      .forEach((b) => (b.onclick = () => show(b.dataset.page)));
    let savedPage = "overview";
    try { savedPage = sessionStorage.getItem(`inboxharbor.active-page.${currentUser.id}`) || savedPage; } catch {}
    applyFeatures();
    show(savedPage);
    let authorizedId;
    try {
      const raw = sessionStorage.getItem("ih-authorized");
      sessionStorage.removeItem("ih-authorized");
      const marker = JSON.parse(raw);
      const age = Date.now() - marker?.at;
      if (marker?.userId === currentUser.id && age >= 0 && age < 120000 && typeof marker.accountId === "string") authorizedId = marker.accountId;
    } catch {}
    load(authorizedId);
    renderRecoveryNotice();
  }
  let codesController;
  function codeCenter(){
    const page=element("section","ih-page");
    page.id="ih-codes";
    page.innerHTML=`<div class="ih-section-head"><div><h1>验证码中心</h1><p class="ih-section-copy">从最近归档的 500 封邮件中显示最多 100 条。来源按发件域名推断，请核对原文。</p></div>
      <button class="ih-button">刷新记录</button></div>
      <div class="ih-code-tools"><select aria-label="按邮箱筛选验证码"><option value="">全部邮箱</option></select>
      <input type="search" placeholder="搜索平台或邮箱" aria-label="搜索平台或邮箱" autocomplete="off">
      <label><input type="checkbox"> 包含已过期</label></div>
      <p role="status" class="ih-muted"></p><div id="ih-code-list"></div>`;
    const list=page.querySelector("#ih-code-list"),status=page.querySelector("[role=status]"),select=page.querySelector("select");
    const search=page.querySelector("[type=search]"),expired=page.querySelector("[type=checkbox]"),refresh=page.querySelector("button");
    const intro=page.querySelector(".ih-section-copy");
    mailLabel(page.querySelector("h1"),"验证码中心","Verification codes");
    const introZh=intro.textContent;
    mailLabel(intro,"最近归档邮件中的验证码与验证链接。","Verification codes and links from recent archived mail.");
    intro.after(helpButton("验证码中心","Verification codes",introZh,"Up to 100 results from the last 500 archived messages. Sender domains are estimates of origin. Check the original message."));
    mailLabel(refresh,"刷新记录","Refresh");
    mailLabel(select,"按邮箱筛选验证码","Filter codes by mailbox","aria-label");
    mailLabel(select.options[0],"全部邮箱","All mailboxes");
    for(const attr of ["placeholder","aria-label"])mailLabel(search,"搜索平台或邮箱","Search service or mailbox",attr);
    mailLabel(expired.parentElement," 包含已过期"," Include expired","last");
    let items=[],generation=0,timer,tick,source,loaded="",visible=false,loading=false;
    const dead=item=>!!item.expiresAt&&Date.parse(item.expiresAt)<=Date.now();
    const copied=new Set();
    function stop(){
      visible=false;generation++;items=[];loading=false;
      clearInterval(timer);clearInterval(tick);
      source?.remove();source=null;list.replaceChildren();status.textContent="";
    }
    async function original(item){
      const dialog=element("dialog","ih-dialog");
      source=dialog;
      const box=element("section","ih-dialog-card"),close=element("button","ih-button ih-button-quiet",uiText("关闭原文","Close message"));
      close.onclick=()=>dialog.close();
      dialog.onclose=()=>{dialog.remove();if(source===dialog)source=null;};
      const body=element("div","ih-code-body",uiText("正在读取原文…","Loading message…"));
      box.append(close,body);dialog.append(box);page.append(dialog);dialog.showModal();
      try{
        const data=await request("/api/v1/codes/"+encodeURIComponent(item.id)+"/source");
        if(!dialog.isConnected)return;
        body.replaceChildren(element("h2","",data.subject||uiText("无主题","No subject")),element("p","",data.sender||""));
        for(const raw of data.links||[]){
          const url=new URL(raw);
          if(url.protocol!=="https:"||url.username||url.password)continue;
          const link=element("a","",uiText("打开验证链接 · ","Open verification link · ")+url.host+" ↗");
          link.href=url.href;link.target="_blank";link.rel="noopener noreferrer";
          link.onclick=e=>{if(!confirmAction(uiText("将离开本站并访问 ","You are leaving this site to visit ")+url.origin+uiText("。仅在你刚刚发起操作并确认域名时继续。",". Continue only if you initiated the request and recognize the domain.")))e.preventDefault();};
          body.append(link,element("br",""));
        }
        body.append(appendMailText(element("p",""),data.content||uiText("无正文","No message body")));
      }catch{body.textContent=uiText("原文不可用，邮件可能已移除。","Message unavailable. It may have been removed.");}
    }
    function draw(){
      const q=search.value.trim().toLowerCase();
      const rows=items.filter(item=>(expired.checked||!dead(item))&&[item.account,item.platform].some(v=>String(v).toLowerCase().includes(q)));
      list.replaceChildren();
      mailLabel(status,rows.length+" 条 · "+loaded+" 更新 · 每 30 秒刷新归档",rows.length+" results · Updated "+loaded+" · Refreshes every 30 seconds");
      if(!rows.length)list.append(element("p","ih-card","暂无符合条件的验证码或验证链接。可切换邮箱或查看过期记录。"));
      if(!rows.length)mailLabel(list.firstChild,list.firstChild.textContent,"No matching codes or verification links. Choose another mailbox or include expired codes.");
      for(const item of rows){
        const card=element("article","ih-card ih-code-card");
        const head=element("div","ih-code-line");
        head.append(element("strong","",item.platform),element("time","ih-muted",fmtDateTime(item.receivedAt)));
        if(item.custom)head.append(element("span","ih-muted","个人规则"));
        if(item.custom)mailLabel(head.lastChild,"个人规则","Personal rule");
        card.append(head,element("div","ih-muted",item.account));
        if(item.code){
          const row=element("div","ih-code-line"),value=element("strong","ih-code-number","••••••");
          const reveal=element("button","ih-button ih-button-quiet","显示"),copy=element("button","ih-button",copied.has(item.id)?"再次复制":"复制");
          let shown=false;
          const caption=()=>mailLabel(copy,copied.has(item.id)?"再次复制":"复制",copied.has(item.id)?"Copy again":"Copy");
          caption();mailLabel(reveal,"显示","Show");
          reveal.onclick=()=>{shown=!shown;value.textContent=shown?item.code:"••••••";mailLabel(reveal,shown?"隐藏":"显示",shown?"Hide":"Show");};
          copy.disabled=dead(item);
          copy.onclick=async()=>{
            if(dead(item))return draw();
            copy.disabled=true;
            const ok=await copyText(item.code,copy,false);
            if(!copy.isConnected)return;
            if(ok)copied.add(item.id);
            mailLabel(copy,ok?"已复制":"请手动复制",ok?"Copied":"Copy manually");
            setTimeout(()=>{if(copy.isConnected){caption();copy.disabled=dead(item);}},1500);
          };
          row.append(value,reveal,copy);card.append(row);
          const note=element("div","ih-muted",dead(item)?"预计已过期":item.expiresAt?"预计到期 "+fmtDateTime(item.expiresAt):"邮件未明确有效时长");
          mailLabel(note,note.textContent,dead(item)?"Likely expired":item.expiresAt?"Estimated expiry "+fmtDateTime(item.expiresAt):"No explicit validity period");
          if(item.expiresAt&&!dead(item))note.dataset.until=item.expiresAt;
          card.append(note);
        }
        if(item.domains?.length)card.append(element("div","ih-muted","链接域名 · "+item.domains.join("、")));
        if(item.domains?.length)mailLabel(card.lastChild,card.lastChild.textContent,"Link domains · "+item.domains.join(", "));
        const open=element("button","ih-button ih-button-quiet","查看原文");
        mailLabel(open,"查看原文","View message");
        open.onclick=()=>original(item);card.append(open);list.append(card);
      }
    }
    async function fetchCodes(){
      const seq=++generation;
      loading=true;refresh.disabled=true;
      try{
        const result=await request("/api/v1/codes"+(select.value?"?accountId="+encodeURIComponent(select.value):""));
        if(!visible||seq!==generation)return;
        const chosen=select.value;
        select.replaceChildren(mailLabel(new Option("全部邮箱",""),"全部邮箱","All mailboxes"));
        for(const a of result.accounts)select.add(new Option(a.address,a.id));
        select.value=chosen;
        items=result.items;loaded=fmtTime();draw();
      }catch{
        if(seq!==generation)return;
        items=[];list.replaceChildren();mailLabel(status,"读取失败，请切换邮箱或重试。","Load failed. Change mailbox or try again.");
      }finally{if(seq===generation){loading=false;refresh.disabled=false;}}
    }
    function start(){
      stop();
      if(document.hidden)return;
      visible=true;mailLabel(status,"正在读取验证码…","Loading codes…");fetchCodes();
      timer=setInterval(()=>{if(!source&&!loading)fetchCodes();},30000);
      tick=setInterval(()=>{
        for(const n of list.querySelectorAll("[data-until]")){
          const left=Math.ceil((Date.parse(n.dataset.until)-Date.now())/1000);
          if(left<=0){draw();break;}
          mailLabel(n,"预计剩余 "+Math.floor(left/60)+" 分 "+left%60+" 秒","Estimated time left: "+Math.floor(left/60)+"m "+left%60+"s");
        }
      },1000);
    }
    select.onchange=start;refresh.onclick=start;search.oninput=expired.onchange=()=>{if(visible)draw();};
    const edit=element("button","ih-button ih-button-quiet","识别规则");
    mailLabel(edit,"识别规则","Recognition rules");page.querySelector(".ih-code-tools").append(edit);
    edit.onclick=async()=>{
      const path="/api/v1/code-rules";
      const dialog=element("dialog","ih-dialog"),form=element("form","ih-dialog-card");
      form.innerHTML='<div class="ih-dialog-head"><h2>个人识别规则</h2><button type="button" class="ih-dialog-close" aria-label="关闭规则">×</button></div>';
      form.querySelector("h2").textContent=uiText("个人识别规则","Personal recognition rules");
      form.querySelector("button").setAttribute("aria-label",uiText("关闭规则","Close rules"));
      form.querySelector("button").onclick=()=>dialog.close();
      const rows=element("div"),add=element("button","ih-button ih-button-quiet",uiText("添加规则","Add rule"));
      const info=element("p","ih-muted",uiText("正在读取…","Loading…")),save=element("button","ih-button",uiText("保存规则","Save rules"));
      info.setAttribute("role","status");
      add.type="button";save.disabled=add.disabled=true;
      form.append(element("p","ih-muted","仅用于我的验证码中心，保存后重新识别近期邮件。按顺序优先匹配完整发件域名和区分大小写的关键词，未命中仍用内置规则。例如「取件号：A12B45」填取件号和 6。仅支持含数字的连续英数字。发件域名不能证明身份。"),rows,add,info,save);
      if(english)form.querySelector("p").textContent="Rules apply only to your code center. Saving rescans recent messages. Rules match the exact sender domain and a case-sensitive keyword in order, then fall back to built-in detection. For Pickup ID: A12B45, enter Pickup ID and 6. Codes must be alphanumeric and include a digit. A domain does not verify sender identity.";
      function appendRule(rule={}){
        const row=element("div","ih-card");
        row.style.cssText="display:flex;flex-wrap:wrap;align-items:end;gap:8px;margin-bottom:10px";
        for(const [name,label,hint] of [["domain","发件域名","alerts.example.org"],["keyword","关键词","取件号"],["length","码长","6"]]){
          const wrap=element("label","ih-field-label",uiText(label,{domain:"Sender domain",keyword:"Keyword",length:"Code length"}[name])),input=element("input");
          wrap.style.cssText="flex:1 1 "+(name==="length"?"72px":"150px")+";min-width:0";
          input.name=name;input.required=true;input.placeholder=uiText(hint,name==="keyword"?"Pickup ID":hint);input.autocomplete="off";
          if(name==="length"){input.type="number";input.min=4;input.max=10;}
          else input.maxLength=name==="domain"?253:40;
          input.value=rule[name]??(name==="length"?6:"");
          wrap.append(input);row.append(wrap);
        }
        const remove=element("button","ih-button ih-button-quiet",uiText("移除","Remove"));
        remove.type="button";remove.onclick=()=>{row.remove();add.disabled=false;};
        row.append(remove);rows.append(row);add.disabled=rows.children.length>=20;
      }
      add.onclick=()=>appendRule();
      dialog.append(form);root.append(dialog);dialog.onclose=()=>dialog.remove();dialog.showModal();
      try{
        const data=await request(path);
        if(!dialog.isConnected)return;
        save.disabled=add.disabled=false;
        if(data.rules.length)data.rules.forEach(appendRule);else appendRule();
        info.textContent=uiText("最多 20 条。移除全部后保存可恢复内置识别。","Up to 20 rules. Remove all rules and save to restore built-in detection.");
        form.onsubmit=async event=>{
          event.preventDefault();
          if(save.disabled)return;
          const rules=Array.from(rows.children,row=>{
            const [domain,keyword,length]=row.querySelectorAll("input");
            return {domain:domain.value,keyword:keyword.value,length:Number(length.value)};
          });
          save.disabled=true;rows.inert=add.disabled=true;
          try{
            await request(path,{method:"PUT",body:JSON.stringify({rules,revision:data.revision})});
            dialog.close();
            if(page.isConnected&&visible){copied.clear();start();}
          }catch(error){info.textContent=error.message;save.disabled=rows.inert=false;add.disabled=rows.children.length>=20;}
        };
      }catch(error){info.textContent=error.message;}
    };
    codesController={start,stop};
    return page;
  }
  document.addEventListener("visibilitychange",()=>{
    if(document.hidden){rememberReading();stopRefresh();}else scheduleRefresh(1000);
    if(document.hidden)codesController?.stop();
    else if(currentUser&&document.querySelector("#ih-codes.active"))codesController?.start();
  });
  const pageTitles={overview:["邮件中心","MAIL CENTER"],workbench:["工作台","DASHBOARD"],codes:["验证码中心","VERIFICATION CODES"],accounts:["邮箱账户","MAIL ACCOUNTS"],connectors:["连接器设置","CONNECTORS"],notifications:["通知渠道","NOTIFICATIONS"],profile:["个人中心","PROFILE"],admin:["管理后台","ADMINISTRATION"],guide:["使用说明","HELP"]};
  let currentPage="overview";
  function paintTopTitle(){
    const title=root.querySelector(".ih-top-title");
    if(!title)return;
    const [zh,en]=pageTitles[currentPage]||pageTitles.overview;
    title.firstChild.textContent=uiText(zh,zh==="邮件中心"?"Mail center":en.charAt(0)+en.slice(1).toLowerCase());
    title.lastChild.textContent=en;
  }
  function show(page) {
    if (!currentUser) return;
    const allowed = new Set([...root.querySelectorAll("[data-page]")].map(button => button.dataset.page));
    if (!allowed.has(page)) page = "overview";
    currentPage=page;paintTopTitle();
    if(page==="admin"&&root.querySelector("#ih-audit")?.closest("details.ih-fold")?.open)root.querySelector("#ih-audit").dispatchEvent(new Event("audit-open"));
    if(page==="profile")refreshShares();
    if(page==="profile")root.querySelector("#ih-session-devices").dispatchEvent(new Event("refresh-devices"));
    if(page!=="profile")root.querySelector("#ih-totp")?.dispatchEvent(new Event("clear-setup"));
    if(page==="guide")refreshGuide();
    if(page==="workbench")root.querySelector("#ih-workbench").dispatchEvent(new Event("open-board"));
    if(page!=="overview")rememberReading();
    document.getElementById("ih-rule-preview")?.dispatchEvent(new Event("reset-preview"));
    if(page==="codes")codesController?.start();else codesController?.stop();
    try { sessionStorage.setItem(`inboxharbor.active-page.${currentUser.id}`, page); } catch {}
    root
      .querySelectorAll(".ih-page")
      .forEach((n) => n.classList.toggle("active", n.id === "ih-" + page));
    root
      .querySelectorAll("[data-page]")
      .forEach(n=>{
        const active=n.dataset.page===page;
        n.classList.toggle("active",active);
        if(active)n.setAttribute("aria-current","page");else n.removeAttribute("aria-current");
      });
    drawHealth();
    revealNavigation();
    scheduleRefresh();
  }
  function handleAuthorizationError(error) {
    toastError(error);
    if (/未配置.*(CLIENT|OAuth)|请填写.*Client/i.test(error.message)) {
      show(currentUser?.role === "owner" ? "connectors" : "accounts");
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  }
  const reminderPath="/api/v1/reminders";
  let reminderTimer,reminderStamp=0;
  function updateReminders(data){
    if(!currentUser||!Number.isFinite(data?.serverTime)||data.serverTime<reminderStamp)return;
    reminderStamp=data.serverTime;
    clearTimeout(reminderTimer);
    const label=data.due?"到期提醒 "+data.due:"我的提醒"+(data.total?" "+data.total:"");
    for(const b of root.querySelectorAll(".ih-reminder-open"))mailLabel(b,label,data.due?"Due "+data.due:"Reminders"+(data.total?" "+data.total:""));
    const banner=document.getElementById("ih-reminder-banner");
    if(banner){
      banner.hidden=!data.due;
      banner.textContent=data.due?data.due+" 封邮件已到提醒时间，点击处理":"";
      mailLabel(banner,banner.textContent,data.due?data.due+" mail reminders due. Click to review.":"");
    }
    const delay=data.next?Math.max(1000,data.next-data.serverTime):300000;
    reminderTimer=setTimeout(checkReminders,Math.min(delay,300000));
  }
  async function checkReminders(){
    if(!currentUser||document.hidden)return;
    const epoch=sessionEpoch;
    try{updateReminders(await request(reminderPath+"/summary"));}
    catch{if(epoch===sessionEpoch&&currentUser)reminderTimer=setTimeout(checkReminders,60000);}
  }
  document.addEventListener("visibilitychange",()=>{if(!document.hidden&&currentUser)checkReminders();});
  function reminderButton(){
    const b=element("button","ih-button ih-button-quiet ih-reminder-open","我的提醒");
    mailLabel(b,"我的提醒","Reminders");
    b.onclick=()=>showReminders();
    return b;
  }
  function showReminders(mail){
    const dialog=element("dialog","ih-dialog"),box=element("section","ih-dialog-card");
    dialog.id="ih-reminders";
    const head=element("div","ih-dialog-head"),close=element("button","ih-dialog-close","×");
    close.setAttribute("aria-label","关闭提醒");close.onclick=()=>dialog.close();
    head.append(element("h2","",mail?"稍后提醒":"我的提醒"),close);
    const status=element("p","ih-muted"),list=element("div","ih-simple-list");
    status.setAttribute("role","status");
    box.append(head,element("p","ih-muted","站内提醒，使用设备本地时间。关闭页面后下次进入可查看逾期项。移入回收站会取消提醒。"),status,list);
    dialog.append(box);root.append(dialog);dialog.onclose=()=>dialog.remove();dialog.showModal();
    let busy=false,offset=0;
    function action(label,fn){
      const b=element("button","ih-button ih-button-quiet",label);
      b.onclick=async()=>{
        if(busy)return;
        busy=true;b.disabled=true;
        try{await fn();}catch(e){statusError(status,e);}
        finally{busy=false;b.disabled=false;}
      };
      return b;
    }
    async function change(item,dueAt){
      const data=await request(reminderPath+"/"+encodeURIComponent(item.mailId),{method:dueAt===undefined?"DELETE":"PUT",body:JSON.stringify({revision:item.revision,dueAt})});
      updateReminders(data);
      if(!dialog.open)return;
      if(mail)dialog.close();else await load();
    }
    function editor(item){
      const wrap=element("div","ih-board-row"),time=element("input");
      time.type="datetime-local";time.setAttribute("aria-label","自定义提醒时间");time.style.maxWidth="100%";
      const date=new Date(item.dueAt||Date.now()+offset+3600000);
      time.value=new Date(date.getTime()-date.getTimezoneOffset()*60000).toISOString().slice(0,16);
      for(const [label,minutes] of [["15 分钟后",15],["1 小时后",60],["24 小时后",1440]])
        wrap.append(action(label,()=>change(item,Date.now()+offset+minutes*60000)));
      wrap.append(time,action("按指定时间提醒",()=>{
        if(!time.value||!time.validity.valid)throw Error("请选择有效的提醒时间");
        return change(item,new Date(time.value).getTime());
      }));
      return wrap;
    }
    async function load(){
      status.textContent="正在读取…";
      const data=await request(reminderPath);
      if(!dialog.open)return;
      updateReminders(data);offset=data.serverTime-Date.now();
      list.replaceChildren();
      const items=mail?[data.items.find(i=>i.mailId===mail.id)||{mailId:mail.id,subject:mail.subject,revision:0}]:data.items;
      status.textContent=mail?"请选择提醒时间":(items.length?"已到期 "+data.due+" · 共 "+items.length+" 条":"暂无提醒");
      for(const item of items){
        const row=element("section","ih-card"),bar=element("div","ih-board-row");
        row.style.overflowWrap="anywhere";
        row.append(element("strong","",item.subject||"无主题"));
        if(item.dueAt){
          row.append(element("p","ih-muted",(item.dueAt<=data.serverTime?"已到期 · ":"待提醒 · ")+fmtDateTime(item.dueAt)+" "+(item.account||"")));
          if(!mail){
            bar.append(action("查看邮件",async()=>{
              const value=await request(reminderPath+"/"+encodeURIComponent(item.mailId)+"/mail");
              if(dialog.open){dialog.close();openReading(value);}
            }));
            const details=element("details");
            details.append(element("summary","","稍后再提醒"),editor(item));row.append(details);
          }
          bar.append(action(mail?"取消提醒":"完成",()=>change(item)));
        }
        if(mail)row.append(editor(item));
        row.append(bar);list.append(row);
      }
    }
    load().catch(e=>statusError(status,e));
  }
  function globalSearch(){
    if(!currentUser||document.querySelector("dialog[open]"))return;
    const dialog=element("dialog","ih-dialog"),box=element("section","ih-dialog-card");
    dialog.id="ih-global-search";
    box.innerHTML='<div class="ih-dialog-head"><h2>全局搜索</h2><button aria-label="关闭搜索" class="ih-dialog-close">×</button></div><form><label class="ih-field-label">搜索内容<input type="search" maxlength="100" required autocomplete="off" placeholder="主题、正文、邮箱、标签或网站"></label><div class="ih-board-row"><select aria-label="搜索范围"><option value="all">全部范围</option><option value="mail">收件与已发送</option><option value="draft">草稿</option><option value="account">邮箱账户</option><option value="alias">别名与网站</option></select><button class="ih-button">开始搜索</button></div></form><p role="status" class="ih-muted">仅搜索你在本站保存的内容，不含回收站和附件正文。</p><div class="ih-simple-list"></div><button class="ih-button ih-button-quiet" hidden>加载更多结果</button>';
    const [close,submit,more]=box.querySelectorAll("button"),field=box.querySelector("input"),scope=box.querySelector("select");
    const status=box.querySelector("[role=status]"),list=box.querySelector(".ih-simple-list");
    const names={account:"邮箱账户",alias:"别名与网站",draft:"草稿",mail:"邮件"};
    let seq=0,cursor=null,controller;
    function reset(){
      seq++;controller?.abort();cursor=null;more.hidden=true;submit.textContent="开始搜索";
      list.replaceChildren();status.textContent="按回车开始搜索";
    }
    close.onclick=()=>dialog.close();
    dialog.onclose=()=>{reset();dialog.remove();};
    field.oninput=scope.onchange=reset;
    function row(item){
      const b=element("button","ih-card");
      b.append(element("strong","",names[item.type]+" · "+item.title),element("small","ih-muted",item.detail));
      b.onclick=async()=>{
        const generation=seq;
        b.disabled=true;
        try{
          const id=encodeURIComponent(item.id);
          if(item.type==="mail"||item.type==="draft"){
            const value=await request(item.type==="mail"?"/api/v1/search/mail/"+id:draftUrl+"/"+id);
            if(!dialog.open||generation!==seq)return;
            dialog.close();
            if(item.type==="mail")openReading(value);else openCompose(null,"draft",value);
          }else{
            const account=allAccounts.find(a=>a.id===item.id);
            if(!account)throw Error("账户已变化，请刷新页面");
            dialog.close();
            if(item.type==="alias")aliasDirectory(account,null,item.title);else editAccounts([account]);
          }
        }catch(e){if(generation===seq)statusError(status,e);}
        finally{b.disabled=false;}
      };
      list.append(b);
    }
    async function run(){
      if(!field.value.trim())return;
      if(submit.textContent==="停止搜索"){
        seq++;controller?.abort();submit.textContent="开始搜索";more.hidden=!cursor;
        status.textContent="已停止，保留 "+list.childElementCount+" 条结果";return;
      }
      const generation=++seq;
      controller=new AbortController();
      more.hidden=true;submit.textContent="停止搜索";
      const start=list.childElementCount;
      try{
        do{
          status.textContent="正在搜索，已找到 "+list.childElementCount+" 条";
          const out=await request("/api/v1/search",{method:"POST",signal:controller.signal,body:JSON.stringify({q:field.value.trim(),scope:scope.value,cursor})});
          if(generation!==seq||!dialog.open)return;
          cursor=out.next;
          out.items.forEach(row);
        }while(cursor&&list.childElementCount-start<20);
        status.textContent=list.childElementCount?"已显示 "+list.childElementCount+" 条"+(cursor?"，可继续查找":"，搜索完成"):"没有匹配结果";
      }catch(e){if(generation===seq)statusError(status,e);}
      finally{if(generation===seq){more.hidden=!cursor;submit.textContent="开始搜索";}}
    }
    box.querySelector("form").onsubmit=e=>{e.preventDefault();if(submit.textContent!=="停止搜索")reset();run();};
    more.onclick=run;
    dialog.append(box);root.append(dialog);dialog.showModal();field.focus();
  }
  document.addEventListener("keydown",e=>{
    if(!currentUser||e.repeat||e.isComposing||!(e.ctrlKey||e.metaKey)||e.altKey||e.shiftKey||e.code!=="KeyK"||document.querySelector("dialog[open]"))return;
    e.preventDefault();globalSearch();
  });
  function workbench() {
    const panel = element("section","ih-page");
    panel.id = "ih-workbench";
    const key = "inboxharbor.workbench." + currentUser.id;
    let prefs = {};
    try {
      const stored = JSON.parse(localStorage.getItem(key));
      if (stored && typeof stored === "object" && !Array.isArray(stored)) prefs = stored;
    } catch {}
    const controls = element("div","ih-board-row");
    const actions = element("div","ih-board-row");
    const cards = element("div","ih-board-grid");
    const status = element("p","ih-muted");
    status.setAttribute("role","status");
    const warning = element("small","ih-muted");
    const refresh = element("button","ih-button ih-button-quiet","刷新统计");
    const moduleFold=element("details","ih-mail-filters");
    const moduleSummary=element("summary","","显示模块");
    const moduleRow=element("div","ih-board-row");
    moduleFold.append(moduleSummary,moduleRow);
    controls.append(refresh,reminderButton(),moduleFold);
    panel.append(element("h1","","我的工作台"),element("p","ih-muted","仅统计当前用户在本站保存的数据，不受邮件中心筛选影响。"),controls,warning,status,cards,actions);
    const titles={"邮件统计":"Mail statistics","账户与同步":"Accounts and sync","快捷操作":"Quick actions",
      "本地邮件":"Archived messages","含验证码的邮件（含历史）":"Messages with codes (all time)","失败的通知记录":"Failed notifications",
      "活跃账户 / 全部":"Active / total accounts","失效账户":"Invalid accounts","同步失败账户":"Accounts with sync errors","最近成功同步":"Last successful sync"};
    mailLabel(refresh,"刷新统计","Refresh statistics");
    mailLabel(moduleSummary,"显示模块","Show modules");
    mailLabel(panel.firstChild,"我的工作台","My dashboard");
    mailLabel(panel.children[1],panel.children[1].textContent,"Your data on this site, independent of mail center filters.");
    const modules = {};
    for (const [id,title] of [["mail","邮件统计"],["health","账户与同步"],["actions","快捷操作"]]) {
      const box = id === "actions" ? actions : element("article","ih-board-card");
      if (box !== actions) cards.append(box);
      modules[id] = box;
      const label = element("label");
      const toggle = element("input");
      toggle.type = "checkbox";
      toggle.checked = prefs[id] !== false;
      box.hidden = !toggle.checked;
      toggle.onchange = () => {
        box.hidden = !toggle.checked;
        prefs[id] = toggle.checked;
        try { localStorage.setItem(key,JSON.stringify(prefs)); mailLabel(warning,"",""); }
        catch { mailLabel(warning,"浏览器无法保存偏好，本次切换仅在当前页面有效。","Preferences could not be saved. Changes apply only on this page."); }
      };
      label.append(toggle,title);
      mailLabel(label,title,titles[title],"last");
      moduleRow.append(label);
    }
    for (const [target,title] of [["overview","返回邮件中心"],["codes","查看验证码"],["accounts","管理邮箱"],["notifications","检查通知"]]) {
      const button = element("button",target === "overview" ? "ih-button" : "ih-button ih-button-quiet",title);
      button.onclick = () => show(target);
      mailLabel(button,title,{overview:"Back to mail",codes:"View codes",accounts:"Manage mailboxes",notifications:"Check notifications"}[target]);
      actions.append(button);
    }
    function fill(box,title,rows) {
      box.replaceChildren(element("h2","",title));
      mailLabel(box.firstChild,title,titles[title]);
      for (const [name,value] of rows) {
        const line = element("div","ih-board-stat");
        line.append(element("span","ih-muted",name),element("strong","",String(value)));
        mailLabel(line.firstChild,name,titles[name]);
        if(value==="暂无记录")mailLabel(line.lastChild,value,"No activity yet");
        box.append(line);
      }
    }
    async function update() {
      if (refresh.disabled) return;
      refresh.disabled = true;
      mailLabel(status,"正在读取统计…","Loading statistics…");
      try {
        const d = await request("/api/stats",{cache:"no-store"});
        if (!panel.isConnected) return;
        if (![d.totalMails,d.totalCodes,d.totalAccounts,d.activeAccounts,d.invalidAccounts,d.syncFailures,d.notificationFailures].every(x=>Number.isSafeInteger(x)&&x>=0)) throw Error();
        fill(modules.mail,"邮件统计",[["本地邮件",d.totalMails],["含验证码的邮件（含历史）",d.totalCodes],["失败的通知记录",d.notificationFailures]]);
        const time = Date.parse(d.lastSuccessfulSyncAt);
        fill(modules.health,"账户与同步",[["活跃账户 / 全部",d.activeAccounts+" / "+d.totalAccounts],["失效账户",d.invalidAccounts],["同步失败账户",d.syncFailures],["最近成功同步",Number.isFinite(time)?fmtDateTime(time):"暂无记录"]]);
        const updated=fmtTime(),issue=d.syncFailures||d.invalidAccounts;
        mailLabel(status,"更新于 "+updated+(issue?" · 请到邮箱账户检查连接。":""),"Updated "+updated+(issue?" · Check connections in Mail accounts.":""));
      } catch {
        modules.mail.replaceChildren();
        modules.health.replaceChildren();
        mailLabel(status,"统计暂不可用，请点击刷新统计重试。","Statistics unavailable. Select Refresh statistics to retry.");
      } finally { refresh.disabled = false; }
    }
    refresh.onclick = update;
    panel.addEventListener("open-board",()=>{update();if(reminderStamp)checkReminders();});
    return panel;
  }
  function openClassification(mail){
    const path="/api/classification-rules",epoch=sessionEpoch;
    const dialog=element("dialog","ih-dialog"),box=element("div","ih-dialog-card");
    dialog.id="ih-classification-editor";
    const head=element("div","ih-dialog-head"),close=element("button","ih-dialog-close","×");
    close.setAttribute("aria-label",uiText("关闭","Close"));close.onclick=()=>dialog.close();
    const title=uiText("分类规则","Category rules");
    dialog.setAttribute("aria-label",title);
    head.append(element("h2","",title),close);
    const form=element("form"),fields=element("fieldset"),list=element("div"),status=element("p","ih-muted");
    fields.style.cssText="display:grid;gap:10px;border:0;padding:0;min-width:0;margin:0";
    status.setAttribute("role","status");
    function field(tag,name,label){
      const node=element(tag),wrap=element("label","ih-field-label",label);
      node.name=name;node.style.cssText="width:100%;min-width:0;box-sizing:border-box";
      wrap.append(node);fields.append(wrap);return node;
    }
    const type=field("select","type",uiText("匹配方式","Match by"));
    type.add(new Option(uiText("发件人地址","Sender address"),"sender"));
    type.add(new Option(uiText("完整域名","Exact domain"),"domain"));
    const input=field("input","value",uiText("匹配值","Match value"));
    input.required=true;input.autocomplete="off";input.maxLength=254;
    const category=field("select","category",uiText("目标分类","Category"));
    for(const value of ["验证码","通知","账单","社交","推广","其他"])category.add(new Option(uiText(value,categoryNames.get(value)),value));
    const sender=singleAddress(mail?.sender).toLowerCase(),domain=sender.split("@")[1]||"";
    input.value=sender;category.value=Array.from(category.options).some(o=>o.value===mail?.category)?mail.category:"通知";
    function hint(){input.placeholder=type.value==="sender"?"name@example.org":"example.org";}
    hint();
    type.onchange=()=>{
      hint();
      if(type.value==="domain"&&singleAddress(input.value))input.value=singleAddress(input.value).split("@")[1];
      else if(type.value==="sender"&&input.value===domain)input.value=sender;
    };
    fields.append(element("button","ih-button",uiText("保存规则","Save rule")));
    form.append(fields);
    box.append(head,element("p","ih-muted",uiText("仅影响你在本站的收件分类，包括历史邮件。垃圾规则和单封手动分类优先，其次是发件人，再是完整域名（不含子域）。相同条件会更新分类。更改匹配方式或匹配值后保存，原规则仍保留。","Applies to your local inbox, including past mail. Junk and manual categories take priority, then sender, then exact domain (no subdomains). Saving the same match updates its category. Changing the match type or value keeps the original rule.")),form,status,list);
    dialog.append(box);root.append(dialog);dialog.onclose=()=>dialog.remove();dialog.showModal();
    let rules=[],busy=false;
    function draw(){
      list.replaceChildren();
      if(!rules.length)list.append(element("p","ih-muted",uiText("暂无个人分类规则","No personal category rules")));
      for(const rule of rules){
        const row=element("div","ih-org-bar"),label=element("span","",rule.value+" → "+uiText(rule.category,categoryNames.get(rule.category)||rule.category));
        label.style.cssText="flex:1 1 160px;overflow-wrap:anywhere;min-width:0";
        const edit=element("button","ih-button ih-button-quiet",uiText("编辑","Edit"));
        edit.onclick=()=>{if(busy)return;type.value=rule.type;input.value=rule.value;category.value=rule.category;hint();input.focus();};
        const del=element("button","ih-button ih-button-danger",uiText("删除","Delete"));
        del.onclick=()=>{if(!busy&&confirmAction(uiText("删除此分类规则？","Delete this rule?")+" "+rule.value))run("DELETE",rule);};
        row.append(label,edit,del);list.append(row);
      }
    }
    async function run(method,data){
      if(busy)return;
      busy=true;fields.disabled=true;list.inert=true;status.textContent=uiText("处理中…","Working…");
      try{
        const result=method==="GET"?await request(path):await mailMutation(path+(method==="DELETE"?"/"+encodeURIComponent(data.id):""),{method,body:method==="POST"?JSON.stringify(data):undefined});
        if(epoch!==sessionEpoch)return;
        if(method!=="GET")void loadMailPage(mailState.page,"manual");
        if(!dialog.open)return;
        if(method==="GET")rules=result.rules;
        else if(method==="POST")rules=[result.rule,...rules.filter(r=>r.id!==result.rule.id)];
        else rules=rules.filter(r=>r.id!==data.id);
        draw();
        status.textContent=method==="GET"?"":uiText("分类规则已更新","Category rules updated");
      }catch(error){statusError(status,error);if(method==="GET")form.hidden=true;}
      finally{busy=false;fields.disabled=false;list.inert=false;}
    }
    form.onsubmit=e=>{e.preventDefault();run("POST",{type:type.value,value:input.value.trim(),category:category.value});};
    run("GET");
  }
  function openJunkRules(mail){
    const path="/api/v1/junk-rules";
    const dialog=element("dialog","ih-dialog"),box=element("form","ih-dialog-card");
    const head=element("div","ih-dialog-head"),close=element("button","ih-dialog-close","×");
    close.type="button";close.setAttribute("aria-label","关闭规则");close.onclick=()=>dialog.close();
    head.append(element("h2","","本地垃圾规则"),close);
    box.append(head,element("p","ih-muted","每行一条，每组最多 100 条。允许地址优先。其余任一条件命中，邮件移至本站垃圾邮件分类，不再触发新邮件通知或展示在验证码中心。规则对历史邮件也生效，不删除邮件，不修改原邮箱。全局搜索仍可找到。"));
    const fields={};
    for(const [name,label] of Object.entries({allowed:"始终允许的发件地址",senders:"拦截发件地址",domains:"拦截域名（精确匹配，不含 @）",subjects:"主题包含（每条最多 80 字）"})){
      const input=element("textarea"),wrap=element("label","ih-field-label",label);
      input.name=name;input.rows=2;input.disabled=true;
      input.style.cssText="width:100%;min-height:58px;resize:vertical";
      fields[name]=input;wrap.append(input);box.append(wrap);
    }
    const status=element("p","ih-muted","正在加载…"),save=element("button","ih-button","保存规则");
    save.disabled=true;status.setAttribute("role","status");box.append(status,save);
    dialog.append(box);root.append(dialog);dialog.onclose=()=>dialog.remove();dialog.showModal();
    let revision;
    request(path).then(data=>{
      if(!dialog.open)return;
      revision=data.revision;
      for(const [k,input] of Object.entries(fields)){
        input.disabled=false;input.value=data[k].join("\n");
      }
      save.disabled=false;status.textContent="移除对应规则即可恢复普通分类，已跳过的通知不补发。";
      if(mail){
        const from=singleAddress(mail.sender).toLowerCase();
        if(!from){status.textContent="无法确定单个发件地址，请手动核对规则。";return;}
        const key=mail.junkReason?"allowed":"senders",opposite=mail.junkReason?"senders":"allowed";
        fields[key].value=[...new Set([...data[key],from])].join("\n");
        fields[opposite].value=data[opposite].filter(x=>x!==from).join("\n");
        status.textContent="待确认："+(mail.junkReason?"始终允许 ":"拦截 ")+from+" 的全部邮件。请核对后保存。";
        fields[key].focus();
      }
    }).catch(e=>statusError(status,e));
    box.onsubmit=async e=>{
      e.preventDefault();
      if(save.disabled)return;
      const data={revision};
      for(const [k,input] of Object.entries(fields))data[k]=input.value.split(/\r?\n/).map(v=>v.trim()).filter(Boolean);
      save.disabled=true;
      try{
        await request(path,{method:"PUT",body:JSON.stringify(data)});
        dialog.close();
        if(document.querySelector("#ih-overview.active"))await loadMailPage(1);
      }catch(error){save.disabled=false;statusError(status,error);}
    };
  }
  // Bind only application-owned labels. No traversal of mail content or user input.
  const mailLabels=new WeakMap();
  function mailLabel(node,zh,en,attr="textContent"){
    const bindings=mailLabels.get(node)||new Map();
    bindings.set(attr,()=>{if(attr==="textContent")node.textContent=uiText(zh,en);
      else if(attr==="first"||attr==="last")node[attr==="first"?"firstChild":"lastChild"].nodeValue=uiText(zh,en);
      else node.setAttribute(attr,uiText(zh,en));});
    mailLabels.set(node,bindings);
    node.dataset.mailLabel="";
    bindings.get(attr)();
    return node;
  }
  function refreshMailLabels(main){
    for(const node of main.querySelectorAll("[data-mail-label]"))
      mailLabels.get(node)?.forEach(apply=>apply());
  }
  const categoryNames=new Map(Object.entries({"全部":"All","已发送":"Sent","验证码":"Codes","通知":"Notifications","账单":"Bills","社交":"Social","推广":"Promotions","其他":"Other","垃圾邮件":"Junk"}));
  function categoryLabel(node,category,suffix=""){
    return mailLabel(node,category+suffix,(categoryNames.get(category)||category)+suffix);
  }
  function bindMailTools(section){
    const q=selector=>section.querySelector(selector);
    const text=(selector,en)=>{const el=q(selector);mailLabel(el,el.textContent,en);};
    const interval=q("#ih-auto-refresh");
    mailLabel(interval.parentElement,"自动刷新 ","Auto-refresh ","first");
    mailLabel(interval,"自动刷新间隔","Refresh interval","aria-label");
    mailLabel(q("#ih-mail-categories"),"邮件分类","Mail categories","aria-label");
    mailLabel(q("#ih-mail-filters summary"),"更多筛选","More filters");
    for(const [id,en] of Object.entries({trash:"Trash",outbox:"Scheduled",drafts:"Drafts","classification":"Category rules","junk-rules":"Junk rules","mail-reset":"Reset filters","trash-selected":"Move to trash"}))text("#ih-"+id,en);
    for(const [id,en] of Object.entries({search:"Search",sender:"Sender",account:"Mailbox","date-from":"From date","date-to":"To date",unread:"Read status",starred:"Starred"})){
      const span=q("#ih-mail-"+id).parentElement.querySelector("span");
      mailLabel(span,span.textContent,en);
    }
    for(const [id,en] of [["search","Search subject, sender or body"],["sender","Filter by sender address"]]){
      const input=q("#ih-mail-"+id);
      mailLabel(input,input.placeholder,en,"placeholder");
    }
    for(const [id,options] of [["auto-refresh",["Off","30 seconds","1 minute","2 minutes","5 minutes"]],["mail-unread",["All","Unread only","Read only"]],["mail-starred",["All","Starred only","Unstarred"]],["mail-account",["All mailboxes"]]]){
      options.forEach((en,i)=>text("#ih-"+id+" option:nth-child("+(i+1)+")",en));
    }
    mailLabel(q("#ih-mail-select-page").parentElement," 选择当前页"," Select this page","last");
    for(const [id,en] of Object.entries({"isRead:true":"Mark read","isRead:false":"Mark unread","isStarred:true":"Star","isStarred:false":"Unstar","isPinned:true":"Pin selected","isPinned:false":"Unpin selected"}))
      text('[data-batch-state="'+id+'"]',en);
    text("#ih-mail-batch small","Changes stay on this site and do not sync to your provider.");
    text("#ih-mail-selected-count","0 selected");
    text("#ih-mail-clear-selection","Clear selection");
    text("#ih-mail-summary","0 messages");
    text("#ih-mail-reader b","Select a message");
    text("#ih-mail-reader span","The message will appear here.");
  }

  function overview() {
    const s = element("section", "ih-page active");
    s.id = "ih-overview";
    s.innerHTML = `<div class="ih-mail-head"><div><h1>邮件中心</h1><p>聚合查看所有账户的重要邮件与验证码。</p></div><div class="ih-mail-head-actions"><label class="ih-muted">自动刷新 <select id="ih-auto-refresh" aria-label="自动刷新间隔"><option value="0">关闭</option><option value="30">30 秒</option><option value="60">1 分钟</option><option value="120">2 分钟</option><option value="300">5 分钟</option></select></label><span id="ih-mail-summary">0 封邮件</span><button id="ih-mail-refresh" class="ih-button ih-button-quiet">刷新列表</button><button id="ih-trash" class="ih-button ih-button-quiet">回收站</button><button id="ih-outbox" class="ih-button ih-button-quiet">定时发件箱</button><button id="ih-drafts" class="ih-button ih-button-quiet">草稿箱</button><button id="ih-compose" class="ih-button">写邮件</button></div></div>
      <div class="ih-overview-stats" aria-label="概览数据">${[["unread","未读邮件","封"],["codes","今日验证码","个"],["accounts","邮箱账户","个"],["channels","通知渠道","个"]].map(([id,label,unit])=>`<article class="ih-stat" data-stat="${id}"><small>${label}</small><b><span>0</span><em>${unit}</em></b><p></p></article>`).join("")}</div>
      <div role="status" id="ih-refresh-notice" class="ih-muted"></div><div class="ih-mail-categories" id="ih-mail-categories" aria-label="邮件分类"></div>
      <div class="ih-mail-tools">
        <label class="ih-mail-search"><span>搜索</span><input id="ih-mail-search" placeholder="搜索主题、发件人或正文"></label>
        <label><span>邮箱账户</span><select id="ih-mail-account"><option value="全部">全部账户</option></select></label>
      </div>
      <details class="ih-mail-filters" id="ih-mail-filters"><summary>更多筛选</summary><div class="ih-mail-tools">
        <label><span>发件人</span><input id="ih-mail-sender" type="search" autocomplete="off" autocapitalize="none" spellcheck="false" data-1p-ignore data-lpignore="true" placeholder="按来信地址筛选"></label>
        <label><span>起始日期</span><input id="ih-mail-date-from" type="date"></label>
        <label><span>结束日期</span><input id="ih-mail-date-to" type="date"></label>
        <label><span>未读</span><select id="ih-mail-unread"><option value="">全部</option><option value="true">仅未读</option><option value="false">仅已读</option></select></label>
        <label><span>收藏</span><select id="ih-mail-starred"><option value="">全部</option><option value="true">仅收藏</option><option value="false">未收藏</option></select></label>
        <button id="ih-mail-reset" class="ih-button ih-button-quiet" type="button">重置筛选</button>
      </div></details>
      <div id="ih-state-undo" aria-live="polite"></div><div id="ih-trash-undo" aria-live="polite"></div><div class="ih-batch-row"><label><input id="ih-mail-select-page" type="checkbox"> 选择当前页</label><span id="ih-mail-selected-count">已选择 0 封</span></div><div class="ih-batch-toolbar" id="ih-mail-batch" aria-live="polite" hidden><button type="button" id="ih-mail-clear-selection" disabled>清空选择</button><button data-batch-state="isRead:true" type="button" disabled>标记已读</button><button data-batch-state="isRead:false" type="button" disabled>标记未读</button><button data-batch-state="isStarred:true" type="button" disabled>收藏</button><button data-batch-state="isStarred:false" type="button" disabled>取消收藏</button><button data-batch-state="isPinned:true" type="button" disabled>批量置顶</button><button data-batch-state="isPinned:false" type="button" disabled>批量取消置顶</button><button type="button" id="ih-trash-selected" disabled>移入回收站</button><small>站内状态只影响本站，不会同步到邮箱服务商。</small></div>
      <div class="ih-mail-workspace"><section class="ih-latest-code" id="ih-latest-code" hidden></section><div class="ih-mail-list" id="ih-mail-list"></div><article class="ih-mail-reader" id="ih-mail-reader"><div class="ih-mail-empty"><b>选择一封邮件</b><span>正文会在这里清晰呈现。</span></div></article></div><div class="ih-mail-pager" id="ih-mail-pager"></div>`;
    const interval=s.querySelector("#ih-auto-refresh");
    interval.value=String(mailState.interval);
    // Show restored filters immediately; renderMailCenter re-syncs them after
    // the list loads, but a slow or failed fetch must not blank them out.
    s.querySelector("#ih-mail-search").value=mailState.query;
    s.querySelector("#ih-mail-sender").value=mailState.sender;
    s.querySelector("#ih-mail-date-from").value=mailState.dateFrom;
    s.querySelector("#ih-mail-date-to").value=mailState.dateTo;
    s.querySelector("#ih-mail-unread").value=mailState.unread;
    s.querySelector("#ih-mail-starred").value=mailState.starred;
    if(mailState.account!=="全部"){
      const accountSelect=s.querySelector("#ih-mail-account");
      accountSelect.append(new Option(mailState.account,mailState.account));
      accountSelect.value=mailState.account;
    }
    if(mailState.sender||mailState.dateFrom||mailState.dateTo||mailState.unread||mailState.starred)s.querySelector("#ih-mail-filters").open=true;
    interval.onchange=()=>{mailState.interval=Number(interval.value);writePreferences();if(!failedList&&!listRead)refreshNotice("");scheduleRefresh();};
    s.querySelector("#ih-mail-refresh").onclick = async () => {
      const button = s.querySelector("#ih-mail-refresh");
      button.disabled = true; button.textContent = uiText("刷新中…","Refreshing…");
      try {
        if(failedList)await failedList();
        else await loadMailPage(mailState.page || 1,"manual");
      }
      finally { button.disabled = false; button.textContent = uiText("刷新列表","Refresh"); }
    };
    const junk=element("button","ih-button ih-button-quiet","垃圾规则");
    junk.id="ih-junk-rules";junk.onclick=()=>openJunkRules();
    const classify=element("button","ih-button ih-button-quiet","分类规则");
    classify.id="ih-classification";classify.onclick=()=>openClassification();
    const headMenu=moreMenu([s.querySelector("#ih-auto-refresh").parentElement,reminderButton(),classify,junk,s.querySelector("#ih-trash"),s.querySelector("#ih-outbox"),s.querySelector("#ih-drafts")],"更多","More","overview-head");
    s.querySelector("#ih-compose").before(headMenu);
    s.querySelector("#ih-trash").onclick=openTrash;
    s.querySelector("#ih-trash-selected").onclick=()=>moveToTrash([...mailState.selectedIds]);
    s.querySelector("#ih-outbox").onclick=openOutbox;
    s.querySelector("#ih-drafts").onclick=openDrafts;
    s.querySelector("#ih-compose").onclick = ()=>openCompose();
    const scheduleFilter = () => { cancelListRead(); ++mailRequestSequence; mailState.selectedIds = []; renderBatchToolbar(mailState.mails); writePreferences(); clearTimeout(mailState.searchTimer); mailState.searchTimer = setTimeout(() => loadMailPage(1), 250); };
    s.querySelector("#ih-mail-search").oninput = (event) => { mailState.query = event.target.value.trim(); scheduleFilter(); };
    s.querySelector("#ih-mail-sender").oninput = ({ target }) => {
      if (target !== document.activeElement || target.matches(":is(:autofill, :-webkit-autofill)")) {
        target.value = mailState.sender;
        return;
      }
      mailState.sender = target.value.trim();
      scheduleFilter();
    };
    s.querySelector("#ih-mail-account").onchange = (event) => { mailState.account = event.target.value; writePreferences(); loadMailPage(1); };
    s.querySelector("#ih-mail-date-from").onchange = (event) => { mailState.dateFrom = event.target.value; writePreferences(); loadMailPage(1); };
    s.querySelector("#ih-mail-date-to").onchange = (event) => { mailState.dateTo = event.target.value; writePreferences(); loadMailPage(1); };
    s.querySelector("#ih-mail-unread").onchange = (event) => { mailState.unread = event.target.value; writePreferences(); loadMailPage(1); };
    s.querySelector("#ih-mail-starred").onchange = (event) => { mailState.starred = event.target.value; writePreferences(); loadMailPage(1); };
    s.querySelector("#ih-mail-clear-selection").onclick=()=>{mailState.selectedIds=[];renderMailCenter();};
    s.querySelector("#ih-mail-select-page").onchange = (event) => { const ids = visibleMails().map(mail => mail.id); const next=event.target.checked ? [...new Set([...mailState.selectedIds, ...ids])] : mailState.selectedIds.filter(id => !ids.includes(id)); if(validBatchSize(next))mailState.selectedIds=next; renderMailCenter(); };
    s.querySelectorAll("[data-batch-state]").forEach(button => button.onclick = () => { const [key,value]=button.dataset.batchState.split(":"); batchUpdateMailState({[key]:value==="true"},button.textContent); });
    s.querySelector("#ih-mail-reset").onclick = () => {
      mailState.category="全部"; mailState.account="全部"; mailState.query=""; mailState.sender=""; mailState.dateFrom=""; mailState.dateTo=""; mailState.unread=""; mailState.starred=""; mailState.page=1; mailState.selectedIds=[]; mailState.selectedId="";
      writePreferences();
      ["#ih-mail-search","#ih-mail-sender","#ih-mail-date-from","#ih-mail-date-to"].forEach(sel => { const input=s.querySelector(sel); if(input) input.value=""; });
      const account=s.querySelector("#ih-mail-account"); if(account) account.value="全部";
      const unread=s.querySelector("#ih-mail-unread"), starred=s.querySelector("#ih-mail-starred"); if(unread) unread.value=""; if(starred) starred.value="";
      loadMailPage(1);
    };
    bindMailTools(s);
    return s;
  }

  const mailCategories = [
    "全部",
    "已发送",
    "验证码",
    "通知",
    "账单",
    "社交",
    "推广",
    "其他",
    "垃圾邮件",
  ];

  function formatMailTime(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return uiText("时间未知","Unknown time");
    return new Intl.DateTimeFormat(isEnglish()?"en":"zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(date);
  }

  function visibleMails() {
    return mailState.mails;
  }
  async function mailMutation(url,options){
    const state=mailState;
    state.writing=(state.writing||0)+1;
    state.revision=(state.revision||0)+1;
    try{return await request(url,options);}
    finally{state.writing--;}
  }
  function offerStateUndo(result){
    const box=document.getElementById("ih-state-undo");
    if(!box)return;
    box.replaceChildren();
    if(!result.undoToken)return;
    const undo=element("button","ih-button ih-button-quiet",uiText("撤销批量操作","Undo batch"));
    const note=element("span","ih-muted",uiText("已修改 "+result.changedCount+" 封邮件，60 秒内可撤销。","Changed "+result.changedCount+" messages. Undo within 60 seconds."));
    box.append(note,undo);
    mailLabel(undo,"撤销批量操作","Undo batch");mailLabel(note,"已修改 "+result.changedCount+" 封邮件，60 秒内可撤销。","Changed "+result.changedCount+" messages. Undo within 60 seconds.");
    const timeout=setTimeout(()=>{if(box.contains(undo)&&!undo.disabled)box.replaceChildren();},60000);
    undo.onclick=async()=>{
      if(batchBusy)return;
      clearTimeout(timeout);
      const epoch=sessionEpoch;
      batchBusy=true;undo.disabled=true;renderBatchToolbar(mailState.mails);
      try{
        await mailMutation("/api/mails/undo-state",{method:"POST",body:JSON.stringify({token:result.undoToken})});
        if(epoch!==sessionEpoch)return;
        box.replaceChildren();
        await loadMailPage(mailState.page||1);
      }catch(error){
        if(epoch===sessionEpoch)box.textContent=error.message;
      }finally{
        if(epoch===sessionEpoch){batchBusy=false;renderBatchToolbar(mailState.mails);}
      }
    };
  }
  function validBatchSize(ids){
    if(ids.length<=200)return true;
    toast(uiText("最多选择 200 封，请分批操作。","Select up to 200 messages at a time."));return false;
  }
  function otherPageCount(ids){
    const visible=new Set(visibleMails().map(m=>m.id));
    return ids.filter(id=>!visible.has(id)).length;
  }
  async function batchUpdateMailState(state,action) {
    const ids = [...new Set(mailState.selectedIds)];
    if (!ids.length || batchBusy || !validBatchSize(ids)) return;
    const other=otherPageCount(ids);
    if(other&&!confirmAction(uiText("对 "+ids.length+" 封邮件执行“"+action+"”？其中 "+other+" 封在其他页。",action+" for "+ids.length+" messages, including "+other+" on other pages?")))return;
    batchBusy=true;
    const epoch=sessionEpoch;
    renderBatchToolbar(mailState.mails);
    try {
      const result = await mailMutation("/api/mails/batch-state", {method:"POST", body:JSON.stringify({ids,state})});
      if(epoch!==sessionEpoch)return;
      offerStateUndo(result);
      const changed = new Map((result.mails || []).map(mail => [mail.id, mail]));
      mailState.mails = mailState.mails.map(mail => changed.get(mail.id) || mail);
      mailState.selectedIds = [];
      await loadMailPage(state.isPinned?1:mailState.page || 1);
    } catch (error) { if(epoch===sessionEpoch){toastError(error);renderMailCenter();} }
    finally { if(epoch===sessionEpoch){batchBusy=false;renderBatchToolbar(mailState.mails);} }
  }
  function renderBatchToolbar(filtered) {
    const selected = new Set(mailState.selectedIds);
    const pageIds = filtered.map(mail => mail.id);
    const other=otherPageCount([...selected]);
    const batchBar=document.getElementById("ih-mail-batch");
    if(batchBar)batchBar.hidden=!selected.size;
    const clear=document.getElementById("ih-mail-clear-selection");
    if(clear)clear.disabled=batchBusy||!selected.size;
    document.querySelectorAll("#ih-mail-list .ih-mail-row-top input[type=checkbox]").forEach(c=>c.disabled=batchBusy);
    const select = document.getElementById("ih-mail-select-page");
    if (select) { select.disabled=batchBusy||!pageIds.length;select.checked = pageIds.length > 0 && pageIds.every(id => selected.has(id)); select.indeterminate = pageIds.some(id => selected.has(id)) && !select.checked; }
    const trashButton=document.getElementById("ih-trash-selected");
    if(trashButton)trashButton.disabled=batchBusy||!selected.size;
    const count = document.getElementById("ih-mail-selected-count"); if (count) mailLabel(count,`已选择 ${selected.size} 封`+(other?"（其他页 "+other+" 封）":""),selected.size+" selected"+(other?" ("+other+" on other pages)":""));
    document.querySelectorAll("#ih-mail-batch [data-batch-state]").forEach(button => { button.disabled = batchBusy || selected.size === 0; });
  }

  function paintOverviewStats(){
    const box=document.querySelector(".ih-overview-stats");
    if(!box)return;
    const mails=mailState.mails||[];
    const today=new Date();today.setHours(0,0,0,0);
    const codeMails=mails.filter(mail=>mail.code&&mail.code!=="未发现验证码"&&Date.parse(mail.receivedAt)>=today.getTime())
      .sort((a,b)=>Date.parse(b.receivedAt)-Date.parse(a.receivedAt));
    const unread=mails.filter(mail=>mail.isRead===false).length;
    const accounts=mailState.accounts||[];
    const healthy=accounts.filter(account=>(account.health?.state||(account.lastSyncAt?"normal":""))==="normal").length;
    const channels=(config.channels||[]).filter(channel=>channel.enabled);
    const channelNames=channels.map(channel=>catalog?.[channel.type]?.name||channel.type).filter(Boolean);
    const values={
      unread:[unread,"未读邮件","Unread","封","",`本页 ${mails.length} 封 · 共 ${mailState.pagination?.total||0} 封`,`${mails.length} on this page · ${mailState.pagination?.total||0} total`],
      codes:[codeMails.length,"今日验证码","Codes today","个","",codeMails.length?"最近一个 "+formatMailTime(codeMails[0].receivedAt):"本页暂无今日验证码",codeMails.length?"Latest "+formatMailTime(codeMails[0].receivedAt):"None on this page today"],
      accounts:[accounts.length,"邮箱账户","Mail accounts","个","",accounts.length?healthy+" 个同步正常":"尚未添加账户",accounts.length?healthy+" syncing normally":"No accounts yet"],
      channels:[channels.length,"通知渠道","Notification channels","个","",channelNames.length?channelNames.slice(0,3).join(" · "):"尚未启用渠道",channelNames.length?channelNames.slice(0,3).join(" · "):"No channels enabled"],
    };
    for(const card of box.querySelectorAll("[data-stat]")){
      const [value,zh,en,unit,unitEn,subZh,subEn]=values[card.dataset.stat];
      mailLabel(card.querySelector("small"),zh,en);
      card.querySelector("b span").textContent=String(value);
      mailLabel(card.querySelector("em"),unit,unitEn);
      mailLabel(card.querySelector("p"),subZh,subEn);
    }
    for(const [page,count] of [["workbench",unread],["codes",codeMails.length]]){
      for(const badge of root.querySelectorAll(`.ih-nav [data-page="${page}"] .ih-nav-badge`)){
        badge.textContent=count>99?"99+":String(count);
        badge.hidden=!count;
      }
    }
    const gold=document.getElementById("ih-latest-code");
    if(gold){
      const latest=mails.filter(mail=>mail.code&&mail.code!=="未发现验证码")
        .sort((a,b)=>Date.parse(b.receivedAt||0)-Date.parse(a.receivedAt||0))[0];
      gold.hidden=!latest;
      if(latest){
        const domain=String(latest.sender||"").split("@").pop()||"";
        const copy=element("button","ih-button","复制最新验证码");
        copy.type="button";
        mailLabel(copy,"复制最新验证码","Copy latest code");
        copy.onclick=async()=>{
          const ok=await copyText(latest.code,copy,false);
          if(copy.isConnected)mailLabel(copy,ok?"已复制":"请手动复制",ok?"Copied":"Copy manually");
        };
        const caption=element("small","",uiText("最新验证码","Latest code")+(domain?" · "+domain.toUpperCase():""));
        mailLabel(caption,caption.textContent,"Latest code"+(domain?" · "+domain.toUpperCase():""));
        gold.replaceChildren(caption,element("strong","",latest.code),copy);
      }else gold.replaceChildren();
    }
  }
  function renderMailCenter(mails, accounts) {
    const search=document.getElementById("ih-mail-search"), sender=document.getElementById("ih-mail-sender"), from=document.getElementById("ih-mail-date-from"), to=document.getElementById("ih-mail-date-to"), unread=document.getElementById("ih-mail-unread"), starred=document.getElementById("ih-mail-starred");
    if(search) search.value=mailState.query; if(sender) sender.value=mailState.sender; if(from) from.value=mailState.dateFrom; if(to) to.value=mailState.dateTo; if(unread) unread.value=mailState.unread; if(starred) starred.value=mailState.starred;
    if (mails) mailState.mails = mails;
    if (accounts) mailState.accounts = accounts;
    const list = document.getElementById("ih-mail-list");
    if (!list) return;
    const categories = document.getElementById("ih-mail-categories");
    categories.replaceChildren();
    mailCategories.forEach((category) => {
      const count = mailState.facets[category] ?? (category === "全部" ? mailState.mails.filter((mail) => mail.direction !== "sent").length : mailState.mails.filter((mail) => mail.category === category).length);
      const button = element(
        "button",
        category === mailState.category ? "active" : "",
        `${category} ${count}`,
      );
      categoryLabel(button,category," "+count);
      button.onclick = () => {
        mailState.category = category;
        writePreferences();
        mailState.selectedId = "";
        loadMailPage(1);
      };
      categories.append(button);
    });
    const accountSelect = document.getElementById("ih-mail-account");
    const current = mailState.account;
    accountSelect.replaceChildren(mailLabel(new Option("全部账户","全部"),"全部账户","All mailboxes"));
    [...new Set(mailState.accounts.map((account) => account.username))].forEach(
      (username) => accountSelect.append(new Option(username, username)),
    );
    accountSelect.value = [...accountSelect.options].some(o => o.value === current) ? current : "全部";
    if (accountSelect.value !== current) { mailState.account = "全部"; writePreferences(); }
    const filtered = visibleMails();
    mailLabel(document.getElementById("ih-mail-summary"),`共 ${mailState.pagination.total || 0} 封 · 本页 ${filtered.length} 封`,`${mailState.pagination.total||0} total · ${filtered.length} on this page`);
    paintOverviewStats();
    list.replaceChildren();
    if (!filtered.length) {
      const empty = element("div", "ih-mail-empty");
      const hasFilters = mailState.category !== "全部" || mailState.account !== "全部" || mailState.sender || mailState.query || mailState.dateFrom || mailState.dateTo || mailState.unread || mailState.starred;
      if (hasFilters) {
        const clear = element("button", "ih-button ih-button-quiet", "清除筛选并查看全部邮件");
        clear.type = "button";
        clear.onclick = () => document.getElementById("ih-mail-reset").click();
        empty.append(element("b", "", "没有符合条件的邮件"), element("span", "", mailState.sender ? "正在按发件人筛选。查看某个收件箱请使用“邮箱账户”。" : "尝试清除筛选条件或切换分类。"), clear);
      } else {
        empty.append(element("b", "", "暂无收件"), element("span", "", "请前往“邮箱账户”检查连接和同步状态。"));
      }
      mailLabel(empty.children[0],empty.children[0].textContent,hasFilters?"No matching messages":"No messages yet");
      mailLabel(empty.children[1],empty.children[1].textContent,!hasFilters?"Check connections and sync in Mail accounts.":mailState.sender?"Filtering by sender. To see an inbox, choose a mailbox.":"Clear filters or try another category.");
      if(hasFilters)mailLabel(empty.lastChild,"清除筛选并查看全部邮件","Clear filters and show all mail");
      list.append(empty);
      renderMailReader(null);
      renderBatchToolbar(filtered);
      renderMailPager();
      return;
    }
    if (!filtered.some((mail) => mail.id === mailState.selectedId))
      mailState.selectedId = filtered[0].id;
    filtered.forEach((mail) => {
      const button = element(
        "div",
        `ih-mail-row${mail.id === mailState.selectedId ? " active" : ""}`,
      );
      button.setAttribute("role","button"); button.tabIndex=0;
      const top = element("span", "ih-mail-row-top");
      const check = document.createElement("input"); check.type="checkbox"; check.checked=mailState.selectedIds.includes(mail.id); check.setAttribute("aria-label", `选择邮件 ${mail.subject || mail.id}`);
      mailLabel(check,check.getAttribute("aria-label"),"Select message "+(mail.subject||mail.id),"aria-label");
      check.onclick = event => { event.stopPropagation(); if(check.checked&&!validBatchSize([...mailState.selectedIds,mail.id])){check.checked=false;return;} mailState.selectedIds = check.checked ? [...new Set([...mailState.selectedIds, mail.id])] : mailState.selectedIds.filter(id => id !== mail.id); renderBatchToolbar(filtered); }; top.append(check);

      top.append(
        element(
          "b",
          "",
          mail.direction === "sent"
            ? `发送至 ${mail.recipient || "未知收件人"}`
            : mail.sender || "未知发件人",
        ),
        element("time", "", formatMailTime(mail.receivedAt)),
      );
      if(mail.direction==="sent")mailLabel(top.querySelector("b"),top.querySelector("b").textContent,"To "+(mail.recipient||"Unknown recipient"));
      const subject = element("strong", "", mail.subject || "无主题");
      const preview = element("span", "ih-mail-preview", mail.preview || mail.content || "无正文内容");
      const meta = element("span", "ih-mail-row-meta");
      if(mail.isPinned)meta.append(mailLabel(element("em","ih-mail-tag"),"已置顶","Pinned"));
      meta.append(
        element("em", `ih-mail-tag ih-mail-tag-${mail.category}`, mail.category || "其他"),
        element("small", "", mail.account || ""),
      );
      categoryLabel(meta.querySelector("em:last-of-type"),mail.category||"其他");
      button.append(top, subject, preview, meta);
      button.onclick = () => {
        markOpened(mail);
        mailState.selectedId = mail.id;
        renderMailCenter();
        if (matchMedia("(max-width: 768px)").matches)
          document.getElementById("ih-mail-reader").scrollIntoView({ behavior: "smooth" });
      };
      button.onkeydown=event=>{if(event.target===button && ["Enter"," "].includes(event.key)){event.preventDefault();button.click();}};
      list.append(button);
    });
    renderMailReader(filtered.find((mail) => mail.id === mailState.selectedId));
    renderBatchToolbar(filtered);
    renderMailPager();
  }

  function renderMailPager() {
    const pager = document.getElementById("ih-mail-pager");
    if (!pager) return;
    pager.replaceChildren();
    const { page = 1, total = 0, totalPages = 1 } = mailState.pagination || {};
    const previous = element("button", "ih-button ih-button-quiet", "上一页");
    const next = element("button", "ih-button ih-button-quiet", "下一页");
    previous.disabled = page <= 1;
    next.disabled = page >= totalPages;
    previous.onclick = () => loadMailPage(page - 1,"page");
    next.onclick = () => loadMailPage(page + 1,"page");
    pager.append(previous, element("span", "", `第 ${page} / ${totalPages} 页 · 共 ${total} 封`), next);
    mailLabel(previous,"上一页","Previous");
    mailLabel(next,"下一页","Next");
    mailLabel(pager.children[1],pager.children[1].textContent,"Page "+page+" of "+totalPages+" · "+total+" total");
  }

  async function loadMailPage(page,mode="navigate",resume=null) {
    const auto=mode==="auto";
    const generation=refreshGeneration;
    const keep=auto||mode==="manual";
    const previous=mailState;
    if(!auto)cancelListRead();
    else if(listRead||failedList)return;
    if(!keep){
      clearTimeout(mailState.searchTimer);
      mailState.searchTimer=null;
      if(mode!=="page")mailState.selectedIds=[];
      renderBatchToolbar(mailState.mails);
    }
    const sequence = ++mailRequestSequence;
    if (!currentUser) return;
    if (mailState.dateFrom && mailState.dateTo && mailState.dateFrom > mailState.dateTo) { mailLabel(document.getElementById("ih-mail-summary"),"起始日期不能晚于结束日期","Start date must be on or before end date"); return; }
    if(!auto)mailLoading=sequence;
    const revision=previous.revision;
    const controller=new AbortController(),read={controller};
    listRead=read;
    const current=()=>sequence===mailRequestSequence && previous===mailState && currentUser && listRead===read;
    read.limit=setTimeout(()=>controller.abort(),auto?15000:25000);
    if(!auto)read.slow=setTimeout(()=>{
      if(current())listNotice("加载较慢，正在等待邮件列表。当前显示的内容尚未更新。","Loading mail is taking longer. Displayed results have not updated yet.");
    },1800);
    try {
      if(mode==="manual"){
        const accounts=await request("/api/accounts",{signal:controller.signal});
        if(!current())return;
        mailState.accounts=accounts.accounts||[];
      }
      const params = new URLSearchParams({ page: String(page), pageSize: String(mailState.pageSize) });
      if (mailState.query) params.set("q", mailState.query);
      if (mailState.unread) params.set("unread", mailState.unread);
      if (mailState.starred) params.set("starred", mailState.starred);
      if (mailState.sender) params.set("sender", mailState.sender);
      if (mailState.account !== "全部") params.set("account", mailState.account);
      if (mailState.dateFrom) params.set("dateFrom", mailState.dateFrom);
      if (mailState.dateTo) params.set("dateTo", mailState.dateTo);
      if (mailState.category === "已发送") params.set("direction", "sent");
      else { params.set("direction", "received"); if (mailState.category !== "全部") params.set("category", mailState.category); }
      const scope=new URLSearchParams(params);scope.delete("page");
      const result = await request(`/api/mails?${params}`,{signal:controller.signal});
      if(!current())return;
      if(!auto)refreshNotice("");
      if(auto&&(generation!==refreshGeneration||!mayRefresh()||revision!==previous.revision))return;
      if(result.reminders)updateReminders(result.reminders);
      const next=result.mails||[];
      const pos=resume||(keep?position():null);
      if(auto&&pos?.id&&!next.some(m=>m.id===pos.id)){
        refreshNotice("列表已变化，已保留当前阅读内容。点击刷新列表查看最新结果。");return;
      }
      if(auto&&JSON.stringify(next)===JSON.stringify(mailState.mails)&&
         JSON.stringify(result.facets)===JSON.stringify(mailState.facets)&&
         JSON.stringify(result.pagination)===JSON.stringify(mailState.pagination)){refreshNotice("");return;}
      if (page > (result.pagination?.totalPages || page)) return loadMailPage(result.pagination.totalPages);
      mailState.page = result.pagination?.page || page;
      mailState.pagination = result.pagination || mailState.pagination;
      mailState.facets = result.facets || mailState.facets;
      const retained=pos&&next.some(m=>m.id===pos.id);
      const added=next.filter(m=>!mailState.mails.some(old=>old.id===m.id)).length;
      mailState.selectedId=retained?pos.id:"";
      if(mailState.selectionScope!==scope.toString())mailState.selectedIds=[];
      else if(mode!=="page")mailState.selectedIds=mailState.selectedIds.filter(id=>next.some(m=>m.id===id));
      mailState.selectionScope=scope.toString();
      renderMailCenter(next);
      if(retained){
        document.getElementById("ih-mail-reader").scrollTop=pos.reader;
        document.getElementById("ih-mail-list").scrollTop=pos.list;
      }
      if(auto)refreshNotice(added?"本页新增 "+added+" 封邮件":"");
      // Preferences are written at each filter change, not here: persisting
      // on load completion would clobber newer stored preferences (e.g.
      // another tab's) with this load's snapshot.
    } catch (error) {
      if(!current())return;
      if(auto){
        if(generation===refreshGeneration)listNotice("自动刷新失败，稍后将重试","Automatic refresh failed. Will retry later.");
        return;
      }
      const retry=()=>{
        if(failedList!==retry||sequence!==mailRequestSequence||previous!==mailState||!currentUser)return;
        return loadMailPage(page,mode,resume&&!mailState.selectedId?resume:null);
      };
      retry.manual=mode==="manual";
      failedList=retry;
      const timedOut=controller.signal.aborted;
      const reason=timedOut?uiText("加载超时","Request timed out"):error instanceof TypeError?uiText("网络连接失败","Network unavailable"):error.message;
      listNotice(reason+"。列表尚未更新，请重试。",reason+". Mail list not updated. Try again.",retry);
    } finally {
      clearTimeout(read.slow);clearTimeout(read.limit);
      if(listRead===read)listRead=null;
      if(mailLoading===sequence)mailLoading=0;
    }
  }

  function readingControls(){
    const bar=element("div","ih-reading-controls");
    const make=(name,label,fn)=>{
      const b=element("button","ih-button ih-button-quiet",label);
      b.type="button";b.title=name;b.setAttribute("aria-label",name);
      const names={"按发件人分类":"Categorize by sender","缩小正文":"Decrease text size","恢复默认字号":"Reset text size","放大正文":"Increase text size","独立阅读":"Focus mode","稍后提醒":"Remind me","允许此发件人":"Allow sender","拦截此发件人":"Block sender","记录别名与网站":"Link website","限时分享":"Share with expiry","退出独立阅读":"Exit focus mode"};
      if(Object.hasOwn(names,name)){
        mailLabel(b,name,names[name],"title");mailLabel(b,name,names[name],"aria-label");
        if(label&&label[0]!=="A")mailLabel(b,label,names[name]);
      }
      b.onclick=fn;bar.append(b);return b;
    };
    make("缩小正文","A−",()=>changeTextSize(-2));
    make("恢复默认字号","",()=>changeTextSize(0));
    make("放大正文","A+",()=>changeTextSize(2));
    return {bar,make};
  }
  function changeTextSize(delta){
    if(delta!==undefined){
      mailState.textSize=delta?Math.min(30,Math.max(12,(mailState.textSize||16)+delta)):16;
      writePreferences();
    }
    const size=mailState.textSize||16;
    for(const container of document.querySelectorAll("#ih-mail-reader,.ih-reading-dialog")){
      container.style.setProperty("--ih-reading-size",size+"px");
      const controls=container.querySelector(".ih-reading-controls");
      if(!controls)continue;
      controls.children[0].disabled=size<=12;
      controls.children[1].textContent=size+" px";
      controls.children[2].disabled=size>=30;
    }
  }
  function moveReader(step){
    const rows=Array.from(document.querySelectorAll("#ih-mail-list .ih-mail-row"));
    const index=rows.findIndex(row=>row.classList.contains("active"));
    if(index<0||!rows[index+step])return;
    rows[index+step].click();
    const selected=document.querySelector("#ih-mail-list .ih-mail-row.active");
    selected?.focus({preventScroll:true});
    if(!matchMedia("(max-width: 768px)").matches)selected?.scrollIntoView({block:"nearest"});
    const reader=document.getElementById("ih-mail-reader");
    if(reader)reader.scrollTop=0;
  }
  function mobileReader(host,mail,dialog,redraw){
    const controls=element("div","ih-swipe-controls");
    const prev=element("button","ih-button ih-button-quiet","上一封");
    const next=element("button","ih-button ih-button-quiet","下一封");
    const position=element("span","ih-muted");
    position.setAttribute("role","status");
    const index=visibleMails().findIndex(m=>m.id===mail.id);
    prev.disabled=index<=0;next.disabled=index<0||index+1>=visibleMails().length;
    const count=(index+1)+" / "+visibleMails().length;
    position.textContent=count;
    const available=()=>host.isConnected&&currentUser&&mailState.selectedId===mail.id&&
      matchMedia("(max-width: 768px)").matches&&!document.hidden&&
      document.querySelector("#ih-overview.active")&&
      (dialog?dialog.open:!document.querySelector("dialog[open]"))&&
      !mailLoading&&!mailState.searchTimer&&!batchBusy&&!mailState.selectedIds.length&&!mailState.writing;
    function turn(delta){
      if(!available()){position.textContent="请稍后或取消批选";return;}
      const mails=visibleMails();
      const i=mails.findIndex(m=>m.id===mail.id);
      if(i<0)return;
      const target=mails[i+delta];
      if(!target){position.textContent=delta>0?"本页最后一封":"本页第一封";return;}
      if(!dialog){moveReader(delta);return;}
      mailState.selectedId=target.id;
      markOpened(target);
      renderMailCenter();
      redraw(target);
      dialog.scrollTop=0;
      dialog.querySelector("h2").focus({preventScroll:true});
    }
    prev.onclick=()=>turn(-1);
    next.onclick=()=>turn(1);
    controls.append(prev,position,next);
    host.before(controls);

    let start=null;
    const cancel=()=>{start=null;};
    const selected=()=>!window.getSelection()?.isCollapsed;
    host.addEventListener("touchstart",e=>{
      cancel();
      if(appearance.swipe!=="on"||!available()||selected()||e.touches.length!==1||e.target.closest("button,input,textarea,select,a,[contenteditable]"))return;
      const t=e.touches[0];
      if(t.clientX<28||t.clientX>innerWidth-28)return;
      start={id:t.identifier,x:t.clientX,y:t.clientY,at:e.timeStamp};
    },{passive:true});
    host.addEventListener("touchmove",e=>{
      if(!start)return;
      const t=e.touches[0];
      if(e.touches.length!==1||t.identifier!==start.id||Math.abs(t.clientY-start.y)>36)cancel();
    },{passive:true});
    host.addEventListener("touchcancel",cancel,{passive:true});
    host.addEventListener("touchend",e=>{
      const from=start;cancel();
      if(!from||e.touches.length||e.changedTouches.length!==1||selected()||e.timeStamp-from.at>650||!available())return;
      const t=e.changedTouches[0],dx=t.clientX-from.x,dy=Math.abs(t.clientY-from.y);
      if(t.identifier===from.id&&Math.abs(dx)>=72&&dy<=36&&Math.abs(dx)>dy*2)turn(dx<0?1:-1);
    },{passive:true});
  }
  function openReading(mail){
    if(!currentUser||document.querySelector("dialog[open]"))return;
    const dialog=element("dialog","ih-reading-dialog");
    dialog.setAttribute("aria-labelledby","ih-reading-title");
    const {bar,make}=readingControls();
    const close=make("退出独立阅读","退出阅读",()=>dialog.close());
    close.autofocus=true;
    const article=element("article");
    function redraw(item){
      const title=element("h2","",item.subject||"无主题");
      title.id="ih-reading-title";title.tabIndex=-1;
      const body=mailBodyElement("ih-mail-body",item.content||"无正文内容");
      article.replaceChildren(title,element("p","ih-muted",(item.sender||item.account||"未知发件人")+" → "+(item.recipient||item.account||"未知收件人")),
        element("time","ih-muted",formatMailTime(item.receivedAt)),body);
      mobileReader(body,item,dialog,redraw);
    }
    redraw(mail);
    dialog.append(bar,article);
    dialog.onclose=()=>dialog.remove();
    document.body.append(dialog);
    changeTextSize();
    dialog.showModal();
  }
  function shareMail(mail){
    const dialog=element("dialog","ih-dialog"),box=element("section","ih-dialog-card");
    dialog.id="ih-timed-share";
    box.innerHTML='<div class="ih-dialog-head"><h2>限时分享</h2><button type="button" class="ih-dialog-close" aria-label="关闭">×</button></div><p style="overflow-wrap:anywhere"></p><p>持链接者无需登录即可查看主题、发件人和完整正文，可能含验证码或重置链接。撤销无法收回副本。聊天软件预览也可能消耗访问次数。</p><label class="ih-field-label">有效时长<select><option value="15">15 分钟</option><option value="60">1 小时</option><option value="1440">1 天</option><option value="10080">7 天</option></select></label><label class="ih-field-label">最多访问<select><option value="1">1 次</option><option value="5">5 次</option><option value="10">10 次</option><option value="">不限次数</option></select></label><label><input type="checkbox"> 我已检查邮件内容，同意通过链接公开</label><div class="ih-dialog-actions"><button class="ih-button" disabled>生成链接</button></div><p role="status"></p>';
    box.querySelector("p").textContent=mail.subject||"（无主题）";
    const [close,create]=box.querySelectorAll("button"),[duration,limit]=box.querySelectorAll("select");
    const confirm=box.querySelector("input"),status=box.querySelector("[role=status]");
    let busy=false;
    close.onclick=()=>dialog.close();
    dialog.onclose=()=>dialog.remove();
    dialog.oncancel=e=>{if(busy)e.preventDefault();};
    confirm.onchange=()=>create.disabled=!confirm.checked;
    create.onclick=async()=>{
      if(!confirm.checked||busy)return;
      busy=true;
      for(const item of [close,create,confirm,duration,limit])item.disabled=true;
      status.textContent="正在生成…";
      try{
        const out=await request("/api/mails/"+encodeURIComponent(mail.id)+"/share-links",{method:"POST",body:JSON.stringify({minutes:Number(duration.value),maxAccesses:Number(limit.value)||null,confirmed:true})});
        if(!dialog.isConnected)return;
        const input=element("input"),copy=element("button","ih-button","复制链接"),revoke=element("button","ih-button ih-button-quiet","立即撤销");
        input.value=out.url;input.readOnly=true;input.setAttribute("aria-label","分享地址");input.style.width="100%";
        copy.onclick=async()=>{if(!await copyText(input.value,copy))input.select();};
        revoke.onclick=async()=>{
          revoke.disabled=true;
          try{
            await request("/api/share-links/"+encodeURIComponent(out.id)+"/revoke",{method:"POST"});
            input.remove();copy.remove();revoke.remove();status.textContent="链接已撤销";
            refreshShares();
          }catch(e){statusError(status,e);revoke.disabled=false;}
        };
        status.textContent="到期时间 "+fmtDateTime(out.expiresAt)+" · "+(out.maxAccesses?"最多访问 "+out.maxAccesses+" 次":"不限次数")+"。地址只显示一次，可在个人中心撤销。";
        const actions=element("div","ih-dialog-actions");
        actions.append(copy,revoke);
        box.replaceChildren(box.firstElementChild,status,input,actions);
        copy.focus();refreshShares();
      }catch(e){
        status.textContent=e.message+"。若网络中断，请先在个人中心检查是否已生成。";
        for(const item of [create,confirm,duration,limit])item.disabled=false;
      }finally{busy=false;close.disabled=false;}
    };
    dialog.append(box);root.append(dialog);dialog.showModal();
  }
  let shareSequence=0;
  async function refreshShares(){
    const box=document.getElementById("ih-shares"),seq=++shareSequence;
    if(!box)return;
    try{
      const data=await request("/api/share-links");
      if(!box.isConnected||seq!==shareSequence)return;
      box.replaceChildren();
      for(const link of data.links||[]){
        const row=element("div","ih-simple-row"),expiry=Date.parse(link.expiresAt);
        const status=link.revokedAt?"已撤销":!Number.isFinite(expiry)?"状态未知":expiry<=(Number.isFinite(data.serverTime)?data.serverTime:Date.now())?"已过期":link.max_accesses&&link.access_count>=link.max_accesses?"次数已用完":"有效";
        const date=Number.isFinite(expiry)?fmtDateTime(expiry):"有效期未知";
        const label=element("span","",(link.mailSubject||"邮件")+" · "+date+" · "+status+" · 已访问 "+(link.access_count||0)+" / "+(link.max_accesses||"不限"));
        const stateEn={"已撤销":"Revoked","状态未知":"Unknown","已过期":"Expired","次数已用完":"View limit reached","有效":"Active"};
        mailLabel(label,label.textContent,(link.mailSubject||"Mail")+" · "+(Number.isFinite(expiry)?new Date(expiry).toLocaleString("en"):"Unknown expiry")+" · "+stateEn[status]+" · Views: "+(link.access_count||0)+" / "+(link.max_accesses||"Unlimited"));
        label.style.overflowWrap="anywhere";
        const revoke=element("button","ih-button ih-button-quiet","撤销");
        mailLabel(revoke,"撤销","Revoke");
        revoke.disabled=status!=="有效";
        revoke.onclick=async()=>{
          revoke.disabled=true;
          try{await request("/api/share-links/"+encodeURIComponent(link.id)+"/revoke",{method:"POST"});refreshShares();}
          catch(e){revoke.disabled=false;label.textContent=e.message;}
        };
        row.append(label,revoke);box.append(row);
      }
      if(!box.childElementCount)box.append(mailLabel(element("span",""),"暂无共享链接。","No shared links."));
    }catch(e){if(seq===shareSequence)box.textContent=e.message;}
  }
  function addReadingTools(reader,mail){
    const {bar,make}=readingControls();
    make("独立阅读","独立阅读",()=>openReading(mail));
    make("稍后提醒","稍后提醒",()=>showReminders(mail));
    if(mail.direction!=="sent"){
      const action=mail.junkReason?"允许此发件人":"拦截此发件人";
      if(!mail.junkReason)make("按发件人分类","按发件人分类",()=>openClassification(mail));
      make(action,action,()=>openJunkRules(mail));
      if(mail.junkReason)bar.append(element("span","ih-muted","命中规则："+mail.junkReason));
    }
    const ownerAccount=allAccounts.find(a=>a.username===mail.account);
    if(ownerAccount&&mail.direction!=="sent")make("记录别名与网站","关联网站",()=>aliasDirectory(ownerAccount,mail));
    if(featureOn("sharing"))make("限时分享","限时分享",()=>shareMail(mail));
    const label=element("label"),enable=element("input");
    enable.type="checkbox";enable.className="ih-key-toggle";enable.checked=!!mailState.readerKeys;
    const help=element("span","ih-muted","J 下一封 · K 上一封 · O 独立阅读 · / 搜索");
    help.hidden=!enable.checked;
    enable.onchange=()=>{
      mailState.readerKeys=enable.checked;help.hidden=!enable.checked;
      writePreferences();
    };
    label.append(enable," 快捷键");
    mailLabel(label," 快捷键"," Shortcuts","last");
    mailLabel(help,help.textContent,"J Next · K Previous · O Focus mode · / Search");
    bar.append(label,help);
    bar.classList.add("ih-more-keep");
    const menu=reader.querySelector('[data-more="reader"]')?.closest(".ih-more-wrap")?.querySelector(".ih-more-menu");
    if(menu)menu.append(bar);else reader.append(bar);
    changeTextSize();
  }
  document.addEventListener("keydown",event=>{
    if(!currentUser||!mailState.readerKeys||event.defaultPrevented||event.repeat||event.isComposing||
      event.ctrlKey||event.altKey||event.metaKey||event.shiftKey||document.hidden||
      !document.querySelector("#ih-overview.active")||document.querySelector("dialog[open]")||
      mailLoading||mailState.searchTimer||batchBusy||mailState.selectedIds.length||mailState.writing||
      event.target.isContentEditable||event.target.closest?.("input:not(.ih-key-toggle),select,textarea,[role=textbox]"))return;
    const key=event.key.toLowerCase();
    if(!["j","k","o","/"].includes(key))return;
    event.preventDefault();
    if(key==="/")return document.getElementById("ih-mail-search")?.focus();
    if(key==="o"){
      const mail=visibleMails().find(m=>m.id===mailState.selectedId);
      if(mail)openReading(mail);
    }else moveReader(key==="j"?1:-1);
  });
  function renderMailReader(mail) {
    const reader = document.getElementById("ih-mail-reader");
    if (!reader) return;
    reader.replaceChildren();
    if (!mail) {
      const empty = element("div", "ih-mail-empty");
      empty.append(element("b", "", "选择一封邮件"), element("span", "", "正文会在这里清晰呈现。"));
      mailLabel(empty.firstChild,"选择一封邮件","Select a message");
      mailLabel(empty.lastChild,"正文会在这里清晰呈现。","The message will appear here.");
      reader.append(empty);
      return;
    }
    const tag = element("span", `ih-mail-tag ih-mail-tag-${mail.category}`, mail.category || "其他");
    const readerTop = element("div", "ih-reader-top");
    const title = element("h2", "", mail.subject || "无主题");
    const actions = element("div", "ih-reader-actions");
    const category = document.createElement("select");
    category.setAttribute("aria-label", "修改邮件分类");
    ["验证码", "通知", "账单", "社交", "推广", "其他"].forEach((value) =>
      category.add(new Option(value, value)),
    );
    categoryLabel(tag,mail.category||"其他");
    mailLabel(category,"修改邮件分类","Change category","aria-label");
    for(const option of category.options)categoryLabel(option,option.value);
    category.add(mailLabel(new Option("",""),"恢复自动分类","Restore automatic category"));
    category.value = mail.category === "已发送" ? "其他" : mail.category;
    category.disabled = mail.direction === "sent"||!!mail.junkReason;
    if(mail.junkReason)category.hidden=true;
    category.onchange = async () => {
      category.disabled=true;
      try{
      const result = await mailMutation(`/api/mails/${encodeURIComponent(mail.id)}/category`, {
        method: "PATCH",
        body: JSON.stringify({ category: category.value }),
      });
      Object.assign(mail, result.mail);
      renderMailCenter();
      await loadMailPage(mailState.page,"manual");
      }catch(error){if(category.isConnected){category.disabled=false;category.value=mail.category;toastError(error);}}
    };
    const star = element("button", "ih-button ih-button-quiet", mail.isStarred ? "取消收藏" : "收藏");
    star.onclick = () => updateMailState(mail, { isStarred: !mail.isStarred });
    const pin = element("button", "ih-button ih-button-quiet", mail.isPinned ? "取消置顶" : "置顶");
    pin.onclick = () => updateMailState(mail, { isPinned: !mail.isPinned });
    const remove = element("button", "ih-button ih-button-danger", "删除邮件");
    remove.onclick = () => deleteMail(mail);
    if(featureOn("sending")){
      const reply=element("button","ih-button ih-button-quiet","回复");
      const forward=element("button","ih-button ih-button-quiet","转发");
      reply.onclick=()=>openCompose(mail,"reply");
      forward.onclick=()=>openCompose(mail,"forward");
      mailLabel(reply,"回复","Reply");mailLabel(forward,"转发","Forward");
      actions.append(reply,forward);
      actions.style.flexWrap="wrap";
    }
    mailLabel(star,star.textContent,mail.isStarred?"Unstar":"Star");
    mailLabel(pin,pin.textContent,mail.isPinned?"Unpin":"Pin");
    mailLabel(remove,"删除邮件","Delete message");
    actions.append(star, moreMenu([category,pin,remove],"更多","More","reader"));
    readerTop.append(tag, actions);
    const meta = element("div", "ih-reader-meta");
    const sender = element("div");
    sender.append(
      element(
        "b",
        "",
        mail.direction === "sent"
          ? mail.account || "未知发件账户"
          : mail.sender || "未知发件人",
      ),
      element(
        "span",
        "",
        mail.direction === "sent"
          ? `发送至 ${mail.recipient || "未知收件人"}`
          : `发送至 ${mail.account || "未知账户"}`,
      ),
    );
    meta.append(sender, element("time", "", formatMailTime(mail.receivedAt)));
    mailLabel(sender.lastChild,sender.lastChild.textContent,"To "+(mail.direction==="sent"?mail.recipient||"Unknown recipient":mail.account||"Unknown mailbox"));
    reader.append(readerTop, title, meta);
    addReadingTools(reader,mail);
    const thread=element("details","ih-thread");
    const summary=element("summary","","查看会话");
    summary.style.cursor="pointer";
    const hint=element("p","ih-muted",""),history=element("div");
    const more=element("button","ih-button ih-button-quiet","加载更多");
    mailLabel(summary,"查看会话","View conversation");
    mailLabel(more,"加载更多","Load more");
    more.hidden=true;
    thread.append(summary,hint,history,more);
    reader.append(thread);
    let loaded=false,loading=false,offset=0;
    const displayed=new Set();
    async function loadThread(){
      if(loading)return;
      loading=true;more.disabled=true;
      hint.textContent="正在查找相关邮件…";
      try{
        const result=await request("/api/mails/"+encodeURIComponent(mail.id)+"/thread"+(offset?"?offset="+offset:""));
        if(!thread.isConnected)return;
        for(const item of result.items){
          if(displayed.has(item.id))continue;
          displayed.add(item.id);
          const entry=element("details"),heading=element("summary","",item.subject||"无主题");
          heading.style.cursor="pointer";
          entry.style.overflowWrap="anywhere";
          const body=mailBodyElement("ih-thread-text",item.content||"");
          body.style.whiteSpace="pre-wrap";
          entry.append(heading,element("p","ih-muted",(item.sender||"未知发件人")+" → "+(item.recipient||"未知收件人")+" · "+formatMailTime(item.receivedAt)),body);
          entry.open=offset===0&&displayed.size===1;
          history.append(entry);
        }
        loaded=true;offset+=result.items.length;
        more.hidden=offset>=result.total||!result.items.length;
        mailLabel(more,"加载更多","Load more");
        hint.textContent=result.total?"同一邮箱另有 "+result.total+" 封相关邮件，最新在前。":"没有其他相关邮件。历史邮件可能缺少会话信息。";
      }catch(e){
        hint.textContent=e.message;more.hidden=false;mailLabel(more,"重试","Retry");
      }finally{loading=false;more.disabled=false;}
    }
    thread.ontoggle=()=>{if(thread.open&&!loaded)loadThread();};
    more.onclick=loadThread;

    if (mail.recipient || (mail.cc && mail.cc.length)) {
      const recipients = element("div", "ih-mail-recipients");
      if (mail.recipient) recipients.append(element("span", "", `收件人：${mail.recipient}`));
      if (mail.cc?.length) recipients.append(element("span", "", `抄送：${mail.cc.join(", ")}`));
      reader.append(recipients);
    }
    if (mail.code && mail.code !== "未发现验证码") {
      const codeBox = element("div", "ih-code-box ih-code-box-prominent");
      const copy = element("button", "ih-button ih-button-quiet", "复制验证码");
      mailLabel(copy,"复制验证码","Copy code");
      copy.onclick=async()=>{
        copy.disabled=true;
        const ok=await copyText(mail.code,copy,false);
        mailLabel(copy,ok?"已复制":"请手动复制",ok?"Copied":"Copy manually");
        setTimeout(()=>{mailLabel(copy,"复制验证码","Copy code");copy.disabled=false;},1500);
      };
      const related = mailState.mails.filter(item => item.id !== mail.id && item.account === mail.account && item.sender === mail.sender && item.code && item.code !== "未发现验证码").sort((a,b) => new Date(b.receivedAt||0)-new Date(a.receivedAt||0));
      const newest = related[0];
      const freshness = !Number.isFinite(Date.parse(mail.receivedAt)) ? "邮件时间未知，无法比较新旧" : newest && new Date(newest.receivedAt||0) > new Date(mail.receivedAt||0) ? "本页同账户、同发件人有更新验证码，请核对后复制" : "本页同账户、同发件人中最新；其他页可能有更新邮件";
      codeBox.append(element("span", "", "验证码（邮件内容识别，未验证有效性）"), element("strong", "", mail.code), copy, element("small", "", `${freshness} · ${formatMailTime(mail.receivedAt)}`));
      mailLabel(codeBox.firstChild,codeBox.firstChild.textContent,"Detected code · validity not verified");
      const hint=!Number.isFinite(Date.parse(mail.receivedAt))?"Unknown date":newest&&Date.parse(newest.receivedAt)>Date.parse(mail.receivedAt)?"Newer code on this page for this mailbox and sender":"Latest on this page for this mailbox and sender. Other pages may have newer mail.";
      mailLabel(codeBox.lastChild,codeBox.lastChild.textContent,hint+" · "+formatMailTime(mail.receivedAt));
      reader.append(codeBox);
    }
    const body = mailBodyElement("ih-mail-body", mail.content || "无正文内容");
    reader.append(body);
    mobileReader(body,mail);
    if (mail.hasAttachments) {
      const attachments = element("div", "ih-attachments");
      attachments.append(element("b", "", "附件"));
      mailLabel(attachments.firstChild,"附件","Attachments");
      for (const item of mail.attachments || [])
        attachments.append(element("span", "", `${item.name} · ${Math.ceil((item.size || 0) / 1024)} KB`));
      const info=element("span","ih-muted",featureOn("downloads")?"按需从原邮箱读取，单个文件最多 8 MiB。请确认来源后再打开。":"站点已暂停附件下载");
      attachments.append(info);
      if(featureOn("downloads")){
        const url="/api/mails/"+encodeURIComponent(mail.id)+"/attachments";
        const list=element("div"),load=element("button","ih-button ih-button-quiet","读取附件");
        mailLabel(load,"读取附件","Load attachments");
        attachments.append(load,list);
        load.onclick=async()=>{
          load.disabled=true;
          list.replaceChildren();
          info.textContent="正在读取原邮箱…";
          try{
            const {items}=await request(url);
            info.textContent=items.length?"请确认来源后再打开。超出 8 MiB 请在原邮箱下载。":"暂无可下载的文件，请在原邮箱查看。";
            items.forEach((file,index)=>{
              const button=element("button","ih-button ih-button-quiet",(file.available?"下载 ":"超出限制 ")+file.name+" · "+Math.ceil(file.size/1024)+" KB");
              button.style.cssText="max-width:100%;white-space:normal;overflow-wrap:anywhere;height:auto";
              button.disabled=!file.available;
              button.onclick=async()=>{
                if(!confirmAction("确认下载 "+file.name+"？请勿打开来源不明的文件。"))return;
                const epoch=sessionEpoch;
                load.disabled=button.disabled=true;
                info.textContent="正在下载…";
                try{
                  const response=await fetch(url+"/"+index+"?key="+encodeURIComponent(file.key),{
                    headers:{"X-InboxHarbor-User":currentUser.id},credentials:"same-origin",redirect:"error"
                  });
                  if(!response.ok||!response.headers.get("content-type")?.startsWith("application/octet-stream"))throw Error();
                  const blob=await response.blob();
                  if(epoch!==sessionEpoch||!button.isConnected)return;
                  const link=element("a");
                  link.href=URL.createObjectURL(blob);link.download=file.name;
                  link.click();setTimeout(()=>URL.revokeObjectURL(link.href),30000);
                  info.textContent="已交给浏览器下载";
                }catch{info.textContent="下载失败，请重新读取附件或到原邮箱查看。";}
                finally{load.disabled=button.disabled=false;}
              };
              list.append(button);
            });
          }catch(e){info.textContent=e.message;}
          finally{load.disabled=false;mailLabel(load,"重新读取附件","Reload attachments");}
        };
      }
      reader.append(attachments);
    }

  }

  const markingRead=new WeakSet();
  async function markOpened(mail){
    if(mail.isRead!==false||markingRead.has(mail))return;
    markingRead.add(mail);
    try{await updateMailState(mail,{isRead:true},false);}
    finally{markingRead.delete(mail);}
  }
  async function updateMailState(mail, changes, rerender = true) {
    try {
      const result = await mailMutation(`/api/mails/${encodeURIComponent(mail.id)}/state`, {
        method: "PATCH",
        body: JSON.stringify(changes),
      });
      Object.assign(mail, result.mail);
      if(mail.junkReason)mail.category="垃圾邮件";
      if (rerender&&Object.hasOwn(changes,"isPinned"))await loadMailPage(changes.isPinned?1:mailState.page||1,"manual");
      else if (rerender) renderMailCenter();
    } catch (error) {
      toastError(error);
    }
  }

  const trashUrl="/api/v1/trash";
  async function trashAction(action,ids){
    return mailMutation(trashUrl+"/"+action,{method:"POST",body:JSON.stringify({ids,confirm:action==="purge"})});
  }
  async function moveToTrash(ids,single=false){
    if(batchBusy||!ids.length)return;
    if(ids.length>100){toast(uiText("移入回收站每次最多 100 封，请分批处理。","Move up to 100 messages to trash at a time."));return;}
    const other=otherPageCount(ids);
    if(!confirmAction(uiText("将 "+ids.length+" 封邮件移至本站回收站？"+(other?"其中 "+other+" 封在其他页。":"")+"已有分享链接将失效，提醒将取消。仅删除 InboxHarbor 本地副本，不会删除 Gmail / Microsoft 等原邮箱中的邮件，也不会更改原邮箱标签。",
      "Move "+ids.length+" messages to local trash? "+(other?other+" are on other pages. ":"")+"Share links will expire and reminders will be cancelled. Provider mail and labels are unchanged.")))return;
    const epoch=sessionEpoch;
    batchBusy=true;renderBatchToolbar(mailState.mails);
    try{
      if(single)await mailMutation("/api/mails/"+encodeURIComponent(ids[0]),{method:"DELETE"});
      else await trashAction("move",ids);
      if(epoch!==sessionEpoch)return;
      mailState.selectedIds=[];
      const banner=document.getElementById("ih-trash-undo");
      if(!banner)return;
      const undo=element("button","ih-button ih-button-quiet","撤销移入");
      undo.type="button";
      banner.replaceChildren(element("span","","已移入回收站 "+ids.length+" 封 "),undo);
      undo.onclick=async()=>{
        undo.disabled=true;
        try{
          await trashAction("restore",ids);
          banner.replaceChildren(element("span","","已恢复，原分享链接保持失效"));
          await loadMailPage(mailState.page,"manual");
        }catch(error){banner.textContent=error.message;}
      };
      await loadMailPage(mailState.page,"manual");
    }catch(error){if(epoch===sessionEpoch)toastError(error);}
    finally{if(epoch===sessionEpoch){batchBusy=false;renderBatchToolbar(mailState.mails);}}
  }
  function openTrash(){
    const dialog=element("dialog","ih-dialog ih-trash-dialog"),box=element("section","ih-dialog-card");
    const head=element("div","ih-dialog-head"),close=element("button","ih-dialog-close","×");
    close.setAttribute("aria-label","关闭回收站");
    close.onclick=()=>dialog.close();
    head.append(element("h2","","回收站"),close);
    const list=element("div","ih-simple-list"),status=element("p","ih-muted","正在读取…"),bar=element("div","ih-org-bar");
    status.setAttribute("role","status");
    const prev=element("button","ih-button ih-button-quiet","上一页"),next=element("button","ih-button ih-button-quiet","下一页");
    const all=element("input","");all.type="checkbox";all.setAttribute("aria-label","选择本页回收站邮件");
    const restore=element("button","ih-button","恢复所选"),purge=element("button","ih-button ih-button-danger","永久删除所选");
    bar.append(all,element("span","","本页"),restore,purge,prev,next);
    const policy=element("p","ih-muted","正在读取回收站保留期限…");
    box.append(head,policy,element("p","ih-muted","恢复不会重新开启旧分享或补发通知。"),status,bar,list);
    request("/api/v1/trash-retention").then(data=>{
      policy.textContent=data.enabled?"移入本站回收站满 "+data.days+" 天后将永久清除。请及时恢复需要保留的邮件。":"本站回收站不自动清空。";
    }).catch(()=>policy.textContent="保留期限读取失败，请联系站点管理员。");
    dialog.append(box);document.body.append(dialog);
    dialog.onclose=()=>dialog.remove();
    dialog.showModal();
    let page=1;
    const checks=()=>Array.from(list.querySelectorAll("input"));
    function selected(){
      const ids=checks().filter(x=>x.checked).map(x=>x.value);
      restore.disabled=purge.disabled=!ids.length;
      all.checked=!!ids.length&&ids.length===checks().length;all.indeterminate=!!ids.length&&!all.checked;
      return ids;
    }
    all.onchange=()=>{for(const check of checks())check.checked=all.checked;selected();};
    async function loadTrash(number){
      box.inert=true;
      try{
        const data=await request(trashUrl+"?page="+number);
        page=data.page;
        status.textContent=data.total?"共 "+data.total+" 封 · 第 "+page+" / "+data.pages+" 页":"回收站为空";
        list.replaceChildren();
        for(const item of data.items){
          const row=element("label","ih-draft-row"),check=element("input","");
          check.type="checkbox";check.value=item.id;check.onchange=selected;
          row.style.cssText="display:block;padding:12px 0;overflow-wrap:anywhere;cursor:pointer";
          row.append(check,element("strong","",item.subject||"无主题"),element("p","ih-muted", [item.account,item.sender,"移入于 "+fmtDateTime(item.removed)].filter(Boolean).join(" · ")));
          list.append(row);
        }
        prev.disabled=page<=1;next.disabled=page>=data.pages;all.disabled=!data.items.length;selected();
      }catch(error){statusError(status,error);}
      finally{box.inert=false;}
    }
    async function apply(action){
      const ids=selected();
      if(!ids.length||action==="purge"&&!confirmAction("永久删除所选 "+ids.length+" 封本站邮件？此操作不可撤销，原邮箱不受影响。"))return;
      box.inert=true;
      try{
        await trashAction(action,ids);
        document.getElementById("ih-trash-undo")?.replaceChildren();
        if(action==="restore")await loadMailPage(mailState.page,"manual");
        if(dialog.isConnected)await loadTrash(page);
      }catch(error){statusError(status,error);}
      finally{box.inert=false;}
    }
    prev.onclick=()=>loadTrash(page-1);next.onclick=()=>loadTrash(page+1);
    restore.onclick=()=>apply("restore");purge.onclick=()=>apply("purge");loadTrash(1);
  }
  function deleteMail(mail){return moveToTrash([mail.id],true);}

  function singleAddress(value){
    if(typeof value!=="string"||/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(value))return "";
    const raw=value.trim();
    const match=/^[^<>,;@]*<([^<>]+)>$/.exec(raw);
    const address=match?match[1]:raw;
    return address.length<=254&&/^[a-z0-9.!#$%&'*+/=?^_{}|~-]+@[a-z0-9.-]+\.[a-z]{2,63}$/i.test(address)?address:"";
  }
  const draftUrl="/api/v1/drafts";
  function openDrafts(){
    const dialog=element("dialog","ih-dialog ih-draft-dialog"),box=element("section","ih-dialog-card");
    const header=element("div","ih-dialog-head"),close=element("button","ih-dialog-close","×");
    close.setAttribute("aria-label",uiText("关闭草稿箱","Close drafts"));
    close.onclick=()=>dialog.close();
    header.append(element("h2","",uiText("草稿箱","Drafts")),close);
    const list=element("div","ih-simple-list"),status=element("p","ih-muted",uiText("正在加载…","Loading…"));
    box.append(header,element("p","ih-muted",uiText("本站加密保存，最多 50 份。不会同步至邮箱服务商。","Up to 50 encrypted drafts are stored on this site. They do not sync to your mail provider.")),status,list);
    dialog.append(box);document.body.append(dialog);
    dialog.onclose=()=>dialog.remove();
    dialog.showModal();
    async function loadDrafts(){
      try{
        const {items}=await request(draftUrl);
        list.replaceChildren();
        status.textContent=items.length?uiText("共 "+items.length+" 份","Drafts · "+items.length):uiText("暂无草稿","No drafts");
        for(const item of items){
          const row=element("div","ih-draft-row"),buttons=element("div","ih-org-bar");
          row.style.cssText="padding:12px 0;overflow-wrap:anywhere";
          const edit=element("button","ih-button",uiText("继续编辑","Continue editing")),remove=element("button","ih-button ih-button-danger",uiText("删除草稿","Delete draft"));
          const url=draftUrl+"/"+encodeURIComponent(item.id);
          edit.onclick=async()=>{
            edit.disabled=true;
            try{
              const data=await request(url);
              if(dialog.open){dialog.close();openCompose(null,"draft",data);}
            }catch(error){statusError(status,error);edit.disabled=false;}
          };
          remove.onclick=async()=>{
            if(!confirmAction(uiText("永久删除这份本站草稿？","Permanently delete this draft from this site?")))return;
            remove.disabled=true;
            try{await request(url,{method:"DELETE",body:JSON.stringify({revision:item.revision})});await loadDrafts();}
            catch(error){statusError(status,error);remove.disabled=false;}
          };
          buttons.append(edit,remove);
          row.append(element("strong","",item.subject||uiText("未填写主题","No subject")),element("p","ih-muted",(item.to||uiText("未填写收件人","No recipient"))+" · "+fmtDateTime(item.updatedAt)),buttons);
          list.append(row);
        }
      }catch(error){statusError(status,error);}
    }
    loadDrafts();
  }
  const templateUrl="/api/v1/compose-templates";
  function manageTemplates(onSaved){
    const dialog=element("dialog","ih-dialog ih-template-dialog");
    const box=element("section","ih-dialog-card");
    box.innerHTML='<div class="ih-dialog-head"><h2>签名与模板</h2><button type="button" class="ih-dialog-close" aria-label="关闭管理">×</button></div>'+
      '<p class="ih-muted">仅自己可见，合计最多 30 条。修改不会影响已经写好的草稿。</p>'+
      '<label class="ih-field-label">编辑条目<select><option value="">新增条目</option></select></label>'+
      '<label class="ih-field-label">类型<select><option value="signature">个人签名</option><option value="template">邮件模板</option></select></label>'+
      '<label class="ih-field-label">名称<input maxlength="50" placeholder="例如：工作签名"></label>'+
      '<label class="ih-field-label">关联发件账户<select><option value="">所有账户通用</option></select></label>'+
      '<label class="ih-field-label">模板主题<input maxlength="200" placeholder="可选，仅填入空白主题"></label>'+
      '<label class="ih-field-label">内容<textarea rows="6" placeholder="输入纯文本"></textarea></label>'+
      '<p class="ih-muted" role="status">正在读取…</p><div class="ih-dialog-actions"><button type="button" class="ih-button">保存条目</button><button type="button" class="ih-button ih-button-danger">删除条目</button></div>';
    const [pick,kind,account]=box.querySelectorAll("select"),[name,subject]=box.querySelectorAll("input");
    const body=box.querySelector("textarea"),[close,save,remove]=box.querySelectorAll("button"),status=box.querySelector('[role="status"]');
    if(english){
      box.querySelector("h2").textContent="Signatures and templates";
      close.setAttribute("aria-label","Close manager");
      box.querySelector("p").textContent="Private to you. Up to 30 entries. Changes do not affect existing drafts.";
      const labels=["Edit entry","Type","Name","Sender account","Template subject","Content"];
      box.querySelectorAll("label").forEach((label,i)=>label.firstChild.nodeValue=labels[i]);
      pick.options[0].text="New entry";
      kind.options[0].text="Signature";kind.options[1].text="Mail template";
      account.options[0].text="All accounts";
      name.placeholder="Work signature";subject.placeholder="Optional. Fills an empty subject only.";
      body.placeholder="Enter plain text";status.textContent="Loading…";
      save.textContent="Save entry";remove.textContent="Delete entry";
    }
    for(const a of mailState.accounts)account.append(new Option(a.username,a.id));
    dialog.append(box);document.body.append(dialog);
    let data,dirty=false,busy=false;
    const dismiss=()=>{if(!busy&&(!dirty||confirmAction(uiText("放弃未保存的条目修改？","Discard unsaved changes to this entry?"))))dialog.close();};
    close.onclick=dismiss;
    dialog.oncancel=e=>{e.preventDefault();dismiss();};
    dialog.onclose=()=>dialog.remove();
    function layout(){
      const sig=kind.value==="signature";
      account.parentElement.style.display=sig?"":"none";
      subject.parentElement.style.display=sig?"none":"";
      body.maxLength=sig?2000:10000;
    }
    let selected="";
    function edit(){
      selected=pick.value;
      const item=data.items.find(x=>x.id===selected);
      name.value=item?.name||"";body.value=item?.body||"";subject.value=item?.subject||"";
      kind.value=item?.kind||"signature";account.value=item?.accountId||"";
      if(account.selectedIndex<0){
        account.append(new Option(uiText("原邮箱已移除，请重新选择","Original account removed. Choose another account."),item.accountId,true,true));
      }
      dirty=false;remove.disabled=!item;layout();
    }
    pick.onchange=()=>{
      if(dirty&&!confirmAction(uiText("放弃未保存的条目修改？","Discard unsaved changes to this entry?"))){pick.value=selected;return;}
      status.textContent="";edit();
    };
    kind.onchange=layout;
    box.oninput=e=>{if(e.target!==pick)dirty=true;};
    async function sync(method){
      if(busy)return;
      const deleting=method==="DELETE",reading=method==="GET";
      if(deleting&&!confirmAction(uiText("确认删除该条目？已插入的文字会保留。","Delete this entry? Text already inserted will remain.")))return;
      const payload=reading?null:{revision:data.revision,kind:kind.value,name:name.value,body:body.value,
        subject:kind.value==="template"?subject.value:"",accountId:kind.value==="signature"?account.value:""};
      busy=true;box.inert=true;
      try{
        data=await request(templateUrl+(!reading&&selected?"/"+encodeURIComponent(selected):""),{method,body:reading?undefined:JSON.stringify(payload)});
        if(!dialog.isConnected)return;
        pick.replaceChildren(new Option(uiText("新增条目","New entry"),""));
        for(const item of data.items)pick.append(new Option((item.kind==="signature"?uiText("签名 · ","Signature · "):uiText("模板 · ","Template · "))+item.name,item.id));
        edit();
        status.textContent=reading?uiText("共 "+data.items.length+" 条","Entries · "+data.items.length):deleting?uiText("已删除","Deleted"):uiText("已保存","Saved");
        onSaved?.(data);
      }catch(error){statusError(status,error);}
      finally{busy=false;box.inert=false;if(!data){save.disabled=remove.disabled=pick.disabled=true;}}
    }
    save.onclick=()=>sync(selected?"PUT":"POST");remove.onclick=()=>sync("DELETE");
    layout();dialog.showModal();sync("GET");
  }
  function templateTools(form,changed){
    const bar=element("div","ih-org-bar");
    bar.innerHTML='<select aria-label="选择签名或模板" style="max-width:100%;min-width:0;flex:1"></select><button class="ih-button ih-button-quiet" type="button">插入</button><button class="ih-button ih-button-quiet" type="button">管理签名与模板</button>';
    const pick=bar.querySelector("select"),[insert,manage]=bar.querySelectorAll("button");
    if(english){
      pick.setAttribute("aria-label","Select a signature or template");
      insert.textContent="Insert";manage.textContent="Manage signatures and templates";
    }
    const account=form.elements.accountId,body=form.elements.body,subject=form.elements.subject;
    const feedback=element("p","ih-muted");feedback.setAttribute("aria-live","polite");
    body.parentElement.before(bar,feedback);
    let items=[],revision=-1;
    function populate(data){
      if(data&&data.revision>=revision){items=data.items;revision=data.revision;}
      const choices=items.filter(x=>!x.accountId||x.accountId===account.value);
      pick.replaceChildren(new Option(choices.length?uiText("选择签名或模板","Select a signature or template"):uiText("暂无可用条目","No entries available"),""));
      for(const item of choices)pick.append(new Option((item.kind==="signature"?uiText("签名 · ","Signature · "):uiText("模板 · ","Template · "))+item.name,item.id));
      insert.disabled=true;
    }
    account.addEventListener("change",()=>{populate();feedback.textContent=uiText("切换账户后，请核对正文中已插入的签名。","Check the signature after switching accounts.");});
    pick.onchange=()=>{insert.disabled=!pick.value;};
    manage.onclick=()=>manageTemplates(populate);
    insert.onclick=()=>{
      const item=items.find(x=>x.id===pick.value);
      if(!item||item.accountId&&item.accountId!==account.value)return;
      const sig=item.kind==="signature";
      const text=sig?"\n\n-- \n"+item.body:item.body;
      if(sig&&body.value.includes(text)){feedback.textContent=uiText("正文中已包含该签名","This signature is already in the message.");return;}
      if(body.value.length+text.length>body.maxLength){feedback.textContent=uiText("插入后正文过长，请先缩短内容","Shorten the message before inserting this entry.");return;}
      const cursor=body.selectionEnd;
      body.setRangeText(text,cursor,cursor,"end");
      if(!sig&&!subject.value.trim())subject.value=item.subject;
      body.focus();changed();
      feedback.textContent=sig?uiText("签名已插入","Signature inserted"):uiText("模板已插入","Template inserted");
    };
    populate();
    request(templateUrl).then(populate).catch(()=>{feedback.textContent=uiText("签名与模板加载失败，可点击管理重试。","Could not load signatures and templates. Open Manage to retry.");});
  }
  async function openOutbox(){
    const dialog=element("dialog","ih-dialog ih-draft-dialog"),box=element("section","ih-dialog-card");
    const close=element("button","ih-button",uiText("关闭","Close")),status=element("p","ih-muted",uiText("正在加载…","Loading…"));
    close.onclick=()=>dialog.close();
    dialog.onclose=()=>dialog.remove();
    box.append(element("h2","",uiText("定时发件箱","Scheduled mail")),close,status);
    dialog.append(box);document.body.append(dialog);dialog.showModal();
    try{
      const {items,paused}=await request("/api/v1/outbox");
      status.textContent=items.length?uiText("时间按本机时区显示。超过 10 分钟未执行的预约将暂停。","Times use your local time zone. Messages more than 10 minutes overdue are paused."):uiText("暂无定时邮件","No scheduled messages");
      if(paused)status.textContent=uiText("站点已暂停定时发信。可将未发送的预约转为草稿，恢复后需重新预约。","Scheduling is paused. Move unsent messages to drafts and schedule them again when available.");
      for(const item of items){
        const state={pending:uiText("等待发送","Pending"),blocked:uiText("已停止，请检查发信设置后重新预约","Stopped. Check sending settings and schedule again."),sending:uiText("发送中","Sending"),uncertain:uiText("结果未知，请先核对原邮箱已发送目录","Outcome unknown. Check Sent in the original mailbox first."),expired:uiText("已过期","Expired")}[item.state];
        const row=element("article");
        row.style.overflowWrap="anywhere";
        row.append(element("h3","",item.subject),element("p","",item.sender+" → "+item.to),element("p","",fmtDateTime(item.due)+" · "+state));
        if(item.state!=="sending"){
          const cancel=element("button","ih-button ih-button-quiet",item.state==="pending"?uiText("取消并转草稿","Cancel and move to drafts"):uiText("转为草稿","Move to drafts"));
          cancel.onclick=async()=>{
            if(!confirmAction((item.state==="uncertain"?uiText("此信可能已发出，请核对后再操作。","This message may have been sent. Check first. "):"")+uiText("移入草稿箱并停止预约？","Move to drafts and cancel scheduling?")))return;
            cancel.disabled=true;
            try{
              await request("/api/v1/outbox/"+encodeURIComponent(item.id)+"/cancel",{method:"POST",body:JSON.stringify({state:item.state})});
              row.remove();status.textContent=uiText("已移入草稿箱","Moved to drafts");
            }catch(e){statusError(status,e);cancel.disabled=false;}
          };
          row.append(cancel);
        }
        box.append(row);
      }
    }catch(e){statusError(status,e);}
  }
  function openCompose(source=null,mode="new",draft=null) {
    if(!featureOn("sending")&&!draft)return;

    const eligible = mailState.accounts.filter((account) => {
      if(account.provider === "imap")return account.sendEnabled === true && account.status === "active";
      const requiredScope =
        account.provider === "google"
          ? "https://www.googleapis.com/auth/gmail.send"
          : "Mail.Send";
      return (
        account.sendEnabled === true &&
        account.status === "active" &&
        String(account.providerScopes || "").split(/\s+/).includes(requiredScope)
      );
    });
    const dialog = element("dialog", "ih-dialog ih-compose-dialog");
    const form = element("form", "ih-dialog-card ih-compose-card");
    form.method = "dialog";
    form.innerHTML = `<div class="ih-dialog-head"><div><h2>写邮件</h2><p>使用已开启发信权限并重新授权的账户发送。</p></div><button type="button" class="ih-dialog-close" aria-label="关闭">×</button></div>
      <label class="ih-field-label">发件账户<select name="accountId" required><option value="">请选择发件账户</option></select></label>
      <label class="ih-field-label">收件人（多个以逗号分隔）<input name="to" type="text" placeholder="name@example.com, other@example.com" required></label>
      <label class="ih-field-label">抄送（可选，多个以逗号分隔）<input name="cc" type="text" placeholder="cc@example.com"></label>
      <label class="ih-field-label">密送（可选，多个以逗号分隔）<input name="bcc" type="text" placeholder="bcc@example.com"></label>
      <label class="ih-field-label">主题<input name="subject" maxlength="200" placeholder="请输入邮件主题" required></label>
      <label class="ih-field-label">正文<textarea name="body" rows="10" maxlength="100000" placeholder="请输入邮件正文" required></textarea></label>
      <details><summary>HTML 正文（可选，留空按纯文本自动生成）</summary><label class="ih-field-label">HTML<textarea name="htmlBody" rows="4" maxlength="200000" placeholder="<p>…</p>"></textarea></label></details>
      <label class="ih-field-label">附件（可选，最多 10 个，合计 10 MiB）<input name="attachmentFiles" type="file" multiple></label>
      <label class="ih-field-label">定时发送（本机时间，留空立即发送，最多 90 天）<input type="datetime-local"></label>
      <p class="ih-dialog-help">${eligible.length ? "发送前请再次核对收件人。" : "暂无可发信账户。请先到邮箱账户开启发信权限，并重新完成 OAuth 授权。"}</p>
      <div class="ih-dialog-actions"><button type="button" class="ih-button ih-button-quiet ih-compose-cancel">取消</button><button type="submit" class="ih-button" ${eligible.length ? "" : "disabled"}>发送邮件</button></div>`;
    const select = form.elements.accountId;
    eligible.forEach((account) =>
      select.append(new Option(`${account.username} · ${account.provider}`, account.id)),
    );
    const help=form.querySelector(".ih-dialog-help");
    if(english){
      form.querySelector("h2").textContent="Compose";
      form.querySelector(".ih-dialog-head p").textContent="Choose an account authorized to send mail.";
      form.querySelector(".ih-dialog-close").setAttribute("aria-label","Close");
      const labels=["From","To (comma separated)","Cc (optional)","Bcc (optional)","Subject","Message","HTML (optional)","Attachments (optional, up to 10, 10 MiB total)","Schedule in local time (optional, up to 90 days)"];
      form.querySelectorAll("label").forEach((label,i)=>label.firstChild.nodeValue=labels[i]);
      select.options[0].text="Choose sender";
      form.elements.subject.placeholder="Enter subject";form.elements.body.placeholder="Write your message";
      form.querySelector("details summary").textContent="HTML body (optional, generated from plain text when empty)";
      help.textContent=eligible.length?"Check the recipient before sending.":"No sender available. Enable sending in Accounts and renew OAuth consent or configure SMTP.";
      form.querySelector(".ih-compose-cancel").textContent="Cancel";
      form.querySelector('[type="submit"]').textContent="Send";
    }
    if(source){
      const reply=mode==="reply";
      const clean=value=>String(value||"").replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g," ").trim();
      const account=eligible.find(a=>a.username.toLowerCase()===String(source.account).toLowerCase());
      if(account)select.value=account.id;
      const original=source.direction==="sent"?source.recipient:source.sender;
      const usesReplyTo=source.direction!=="sent"&&Object.hasOwn(source,"replyTo");
      const recipient=singleAddress(usesReplyTo?source.replyTo:original);
      const title=clean(source.subject)||uiText("无主题","No subject");
      const prefix=reply?/^(re|回复)\s*[:：]/i:/^(fw|fwd|转发)\s*[:：]/i;
      form.querySelector("h2").textContent=reply?uiText("回复邮件","Reply"):uiText("转发邮件","Forward");
      form.elements.subject.value=((prefix.test(title)?"":reply?"Re: ":"Fwd: ")+title).slice(0,200);
      if(reply)form.elements.to.value=recipient;
      const notes=[];
      if(!eligible.length)notes.push(help.textContent);
      else if(!account)notes.push(uiText("原账户不可发信，请手动选择发件账户。","The original account cannot send. Select another sender."));
      if(reply&&!recipient)notes.push(uiText("无法确认唯一回复地址，请手动填写收件人。","No unique reply address found. Enter a recipient."));
      if(reply&&usesReplyTo&&recipient&&recipient.toLowerCase()!==singleAddress(original).toLowerCase())
        notes.push(uiText("回复地址与原发件人不同，请核对 "+recipient+"。","Reply address differs from the sender. Check "+recipient+"."));
      if(source.hasAttachments)notes.push(uiText("原邮件附件不会随信发送。","Original attachments will not be sent."));
      const codeMail=source.code&&source.code!=="未发现验证码"||source.category==="验证码"||/验证码|验证代码|一次性密码|verification code|one.time (code|password)|\botp\b/i.test(title);
      const linkMail=/重置密码|密码重置|登录链接|免密登录|验证链接|reset.{0,16}password|password.{0,16}reset|magic.link|sign.in.link|https?:\/\/[^\s]*(?:token=|code=|reset|verify|login|signin|activate)/i.test([title,source.content,JSON.stringify(source.links||[])].join("\n"));
      const sensitive=codeMail||linkMail;
      if(sensitive){
        form.elements.subject.value=(reply?"Re: ":"Fwd: ")+uiText("验证邮件","Verification message");
        notes.push(uiText("原邮件可能包含验证码或登录链接，已替换主题并默认省略原文。","The original may contain a code or sign-in link. The subject was replaced and the original text omitted."));
      }
      const quote=reply?
        "\n\n"+clean(source.sender)+uiText(" 于 "," on ")+formatMailTime(source.receivedAt)+uiText(" 写道：\n> "," wrote:\n> ")+String(source.content||"").replace(/\r?\n/g,"\n> "):
        uiText("\n\n---------- 转发邮件 ----------\n发件人：","\n\n---------- Forwarded message ----------\nFrom: ")+clean(source.sender)+uiText("\n时间：","\nDate: ")+formatMailTime(source.receivedAt)+uiText("\n主题：","\nSubject: ")+title+"\n\n"+String(source.content||"");
      const body=form.elements.body;
      if(quote.length>body.maxLength)notes.push(uiText("引用内容超过长度限制，请自行摘录。","The quoted message is too long. Copy only the parts you need."));
      else if(!sensitive)body.value=quote;
      else{
        const include=element("button","ih-button ih-button-quiet",uiText("附上可能含敏感信息的原文","Include potentially sensitive original text"));
        include.type="button";
        include.onclick=()=>{
          if(body.value.length+quote.length>body.maxLength){toast(uiText("正文过长，请自行摘录","Message too long. Copy only the parts you need."));return;}
          body.value+=quote;include.remove();changed();
        };
        help.before(include);
      }
      help.textContent=notes.join(" ")||uiText("发送前请核对发件账户、收件人和引用内容。","Check the sender, recipient and quoted text before sending.");
    }
    if(draft){
      form.querySelector("h2").textContent=uiText("编辑草稿","Edit draft");
      select.value=draft.accountId;
      if(!select.value)select.value="";
      for(const name of ["to","cc","bcc","subject","body","htmlBody"])form.elements[name].value=draft[name]||"";
      if(draft.accountId&&!select.value)help.textContent=uiText("原账户不可发信，请重新选择。","The original account cannot send. Choose another.");
    }
    const save=element("button","ih-button ih-button-quiet",uiText("保存草稿","Save draft"));
    save.type="button";
    const copy=element("button","ih-button ih-button-quiet",uiText("另存副本","Save a copy"));
    copy.type="button";copy.hidden=true;
    const actions=form.querySelector(".ih-dialog-actions");
    actions.prepend(save,copy);actions.style.flexWrap="wrap";
    const notice=element("p","ih-muted");
    notice.setAttribute("role","status");actions.before(notice);
    const parentMailId=mode==="reply"?(source?.threadLocalId||source?.id):draft?.parentMailId;
    const forwardOfMailId=mode==="forward"?(source?.threadLocalId||source?.id):draft?.forwardOfMailId;
    const composeMode=source?mode:(draft?.mode||"new");
    let composeAttachments=Array.isArray(draft?.attachments)?draft.attachments:[];
    const attachmentNote=()=>composeAttachments.length?uiText("已选附件：","Attachments: ")+composeAttachments.map(f=>f.filename).join("、"):"";
    form.elements.attachmentFiles.onchange=async()=>{
      const files=[...form.elements.attachmentFiles.files].slice(0,10);
      composeAttachments=[];
      for(const file of files){
        const bytes=new Uint8Array(await file.arrayBuffer());
        let binary="";for(let i=0;i<bytes.length;i+=32768)binary+=String.fromCharCode(...bytes.subarray(i,i+32768));
        composeAttachments.push({filename:file.name,contentType:file.type||"application/octet-stream",contentBase64:btoa(binary)});
      }
      notice.textContent=attachmentNote();changed();
    };
    const values=()=>{
      const data=Object.fromEntries(new FormData(form));delete data.attachmentFiles;
      return {...data,mode:composeMode,
        ...(parentMailId?{parentMailId}:{}),...(forwardOfMailId?{forwardOfMailId}:{}),
        ...(composeAttachments.length?{attachments:composeAttachments}:{})};
    };
    let saved=JSON.stringify(values()),timer,pending=null,busy=false;
    const dirty=()=>saved!==JSON.stringify(values());
    async function persist(asCopy=false){
      clearTimeout(timer);
      if(pending)await pending;
      if(!dialog.isConnected)throw Error(uiText("编辑窗口已关闭","Editor closed"));
      const payload=values(),snapshot=JSON.stringify(payload);
      if(!asCopy&&draft&&snapshot===saved)return;
      const existing=asCopy?null:draft;
      notice.textContent=uiText("正在保存草稿…","Saving draft…");
      pending=request(existing?draftUrl+"/"+encodeURIComponent(existing.id):draftUrl,{
        method:existing?"PUT":"POST",body:JSON.stringify({...payload,revision:existing?.revision})
      }).then(result=>{
        draft=result;saved=snapshot;copy.hidden=true;
        notice.textContent=dirty()?uiText("有未保存修改","Unsaved changes"):uiText("草稿已保存 · ","Draft saved · ")+fmtTime(result.updatedAt);
      }).catch(error=>{
        notice.textContent=error.message;
        if(existing)copy.hidden=false;
        throw error;
      }).finally(()=>{pending=null;});
      return pending;
    }
    function changed(){
      clearTimeout(timer);
      notice.textContent=uiText("有未保存修改","Unsaved changes");
      timer=setTimeout(()=>{if(!busy&&dialog.isConnected&&dirty())persist().catch(()=>{});},1800);
    }
    form.addEventListener("input",event=>{if(event.target.name)changed();});
    templateTools(form,changed);
    async function finishSave(asCopy){
      if(busy)return;
      busy=true;
      try{
        await persist(asCopy);
        if(!dirty())close();
      }catch{}finally{busy=false;}
    }
    save.onclick=()=>finishSave(false);
    copy.onclick=()=>finishSave(true);
    if(!featureOn("sending"))form.querySelector('[type="submit"]').disabled=true;
    dialog.append(form);
    document.body.append(dialog);
    const close = () => {
      clearTimeout(timer);
      dialog.close();
      dialog.remove();
    };
    function dismiss(){
      if(busy||pending)return;
      if(dirty()&&!confirmAction(uiText("仍有未保存的修改，放弃这些修改并关闭？","Discard unsaved changes and close?")))return;
      close();
    }
    form.querySelector(".ih-dialog-close").onclick = dismiss;
    form.querySelector(".ih-compose-cancel").onclick = dismiss;
    const schedule=form.querySelector('[type="datetime-local"]');
    if(!featureOn("automation")||!featureOn("scheduledSend")){
      schedule.disabled=true;
      schedule.parentElement.hidden=true;
      schedule.parentElement.style.display="none";
    }
    const caption=()=>form.querySelector('[type="submit"]').textContent=schedule.value?uiText("预约发送","Schedule send"):uiText("发送邮件","Send");
    schedule.oninput=caption;
    form.onsubmit = async (event) => {
      event.preventDefault();
      const submit = form.querySelector('[type="submit"]');
      if(busy||submit.disabled||!dialog.isConnected||!featureOn("sending"))return;
      const due=schedule.value?new Date(schedule.value).getTime():null;
      if(due!==null&&(!Number.isFinite(due)||due<Date.now()+10000||due>Date.now()+90*86400000)){help.textContent=uiText("请选择 10 秒至 90 天内的时间","Choose a time between 10 seconds and 90 days from now.");return;}
      if(due||source||mode==="draft"){
        const sender=eligible.find(a=>a.id===select.value);
        const recipientList=form.elements.to.value.split(/[,;，；]/).map(v=>v.trim()).filter(Boolean);
        if(!sender||!recipientList.length||recipientList.some(v=>!singleAddress(v))){help.textContent=uiText("请核对发件账户与收件人","Check the sender and recipients.");return;}
        const when=due?fmtDateTime(due)+" "+Intl.DateTimeFormat().resolvedOptions().timeZone:"";
        if(!confirmAction(uiText((due?"预约于 "+when+"，":"")+"确认从 "+sender.username+" 发往 "+form.elements.to.value+"？请检查主题和正文中的敏感内容。",
          (due?"Schedule for "+when+"? ":"")+"Send from "+sender.username+" to "+form.elements.to.value+"? Check the subject and message for sensitive content.")))return;
      }
      busy=true;clearTimeout(timer);
      form.inert=true;
      submit.disabled = true;
      submit.textContent = due?uiText("正在预约…","Scheduling…"):uiText("正在发送…","Sending…");
      try {
        if(pending)await pending;
        if((due&&!draft)||(draft&&dirty()))await persist();
        if(!dialog.isConnected)return;
        const outgoing=values();
        if(draft)Object.assign(outgoing,{draftId:draft.id,revision:draft.revision});
        if(due)Object.assign(outgoing,{due,confirm:true});
        const result = await request(due?"/api/v1/outbox":"/api/mails/send", {
          method: "POST",
          body: JSON.stringify(outgoing),
        });
        if (result.mail) {
          cancelListRead();++mailRequestSequence;
          mailState.revision=(mailState.revision||0)+1;
          mailState.mails = [result.mail, ...mailState.mails.filter(item=>item.direction==="sent"&&item.id!==result.mail.id)];
          mailState.selectedIds=[];
          mailState.facets["已发送"] = (mailState.facets["已发送"] || 0) + 1;
          mailState.category = "已发送";
          mailState.selectedId = result.mail.id;
          renderMailCenter();
          writePreferences();
        }
        close();
        toast(result.message || uiText("邮件已发送","Message sent"),"success");
      } catch (error) {
        form.querySelector(".ih-dialog-help").textContent = error.message;
        busy=false;form.inert=false;
        submit.disabled = false;
        caption();
      }
    };
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      dismiss();
    });
    dialog.showModal();
    if(source){
      const focus=!select.value?select:!form.elements.to.value?form.elements.to:form.elements.body;
      focus.focus();
      if(focus===form.elements.body)focus.setSelectionRange(0,0);
    }
  }
  function aliasDirectory(account,mail,initial=""){
    if(!allAccounts.length){toast(uiText("请先添加邮箱账户","Add a mail account first."),"error");return;}
    const dialog=element("dialog","ih-dialog"),box=element("section","ih-dialog-card");
    dialog.id="ih-aliases";
    box.innerHTML='<div class="ih-dialog-head"><h2>别名与网站</h2><button class="ih-dialog-close" aria-label="关闭">×</button></div><p>仅用于本站记录，不创建邮箱或转发规则。请核实收件人和注册网站，发件域名可能不同。请勿填写密码。解绑邮箱时一并清除。</p><label class="ih-field-label">所属邮箱<select name="account"></select></label><label class="ih-field-label">别名或收件地址<input name="alias" maxlength="254" autocomplete="off"></label><label class="ih-field-label">网站域名（可选）<input name="website" placeholder="example.org" maxlength="253" autocomplete="off"></label><label class="ih-field-label">备注（可选）<input name="note" maxlength="100" autocomplete="off"></label><div class="ih-dialog-actions"><button class="ih-button">确认保存关联</button><button class="ih-button ih-button-quiet">清空输入</button></div><p role="status"></p><label class="ih-field-label">搜索当前邮箱的别名、网站或备注<input type="search"></label><div class="ih-simple-list"></div>';
    const select=box.querySelector("select"),[alias,site,note,search]=box.querySelectorAll("input");
    const [close,save,reset]=box.querySelectorAll("button"),list=box.lastElementChild,status=box.querySelector("[role=status]");
    for(const a of allAccounts)select.append(new Option(a.username,a.id));
    if(account)select.value=account.id;
    let entries=[],revision=0,index=-1,busy=false;
    const endpoint=()=>"/api/v1/accounts/"+encodeURIComponent(select.value)+"/aliases";
    function fill(item={},pos=-1){
      index=pos;alias.value=item.alias||"";site.value=item.website||"";note.value=item.note||"";
      save.textContent=index<0?"确认保存关联":"确认修改关联";
    }
    function render(){
      list.replaceChildren();
      const term=search.value.trim().toLowerCase();
      entries.forEach((item,i)=>{
        if(![item.alias,item.website,item.note].some(v=>v.toLowerCase().includes(term)))return;
        const row=element("div","ih-simple-row"),label=element("span","",[item.alias,item.website,item.note].filter(Boolean).join(" · "));
        label.style.overflowWrap="anywhere";row.style.flexWrap="wrap";
        const edit=element("button","ih-button ih-button-quiet","编辑"),drop=element("button","ih-button ih-button-quiet","移除");
        edit.onclick=()=>{if(!busy){fill(item,i);alias.focus();}};
        drop.onclick=()=>{if(!busy&&confirmAction("移除 "+item.alias+" "+item.website+" 的本站记录？"))sync(entries.filter((_,j)=>j!==i));};
        row.append(label,edit,drop);list.append(row);
      });
      if(!list.childElementCount)list.textContent=term?"没有匹配记录":"暂无记录";
    }
    async function sync(next){
      if(busy)return;
      busy=true;
      for(const el of [select,save,alias,site,note,reset])el.disabled=true;
      status.textContent=next?"正在保存…":"正在加载…";
      if(!next){revision=-1;entries=[];list.replaceChildren();}
      try{
        const out=await request(endpoint(),next?{method:"PUT",body:JSON.stringify({entries:next,revision,confirmed:true})}:{});
        if(!dialog.isConnected)return;
        entries=out.entries;revision=out.revision;
        if(next){fill();search.value="";}
        status.textContent=(next?"已保存 · ":"")+"共 "+entries.length+" 条";
        render();
      }catch(e){statusError(status,e);}
      finally{
        busy=false;
        for(const el of [select,alias,site,note,reset])el.disabled=false;
        save.disabled=revision<0;
      }
    }
    select.onchange=()=>{fill();search.value="";sync();};
    reset.onclick=()=>fill();
    search.oninput=render;
    save.onclick=()=>{
      const next=entries.slice();
      next[index<0?entries.length:index]={alias:alias.value.trim(),website:site.value.trim(),note:note.value.trim()};
      sync(next);
    };
    close.onclick=()=>dialog.close();dialog.onclose=()=>dialog.remove();
    search.value=initial;
    if(mail)fill({alias:singleAddress(mail.recipient)||account.username,website:singleAddress(mail.sender).split("@")[1]||""});
    dialog.append(box);root.append(dialog);dialog.showModal();sync();
  }
  function accounts() {
    const s = element("section", "ih-page");
    s.id = "ih-accounts";
    s.innerHTML = '<div class="ih-section-head"><div><h1>邮箱账户</h1><p class="ih-section-copy">管理 OAuth 和 IMAP 邮箱的收件与发信权限。</p></div><div class="ih-section-actions"><button id="ih-alias-directory" class="ih-button ih-button-quiet">别名与网站</button><button id="ih-fetch" class="ih-button ih-button-quiet">手动取件</button><button id="ih-csv" class="ih-button ih-button-quiet">CSV 导入</button><button id="ih-add-imap" class="ih-button ih-button-quiet">添加 IMAP 邮箱</button><button id="ih-add" class="ih-button">添加邮箱</button></div></div><div id="ih-fetch-summary" class="ih-fetch-summary" role="status"></div><div class="ih-account-surface" id="ih-accounts-list">正在加载账户…</div>';
    const headings=["Mail accounts","Manage incoming and outgoing mail permissions for OAuth and IMAP accounts.","Aliases and websites","Fetch mail","Import CSV","Add IMAP account","Add account"];
    s.querySelectorAll(".ih-section-head h1,.ih-section-head p,.ih-section-head button").forEach((node,i)=>mailLabel(node,node.textContent,headings[i]));
    if(currentUser?.role!=="owner") {
      const status=element("section","ih-card");status.id="ih-connector-status";status.setAttribute("aria-label","全站邮箱连接状态");
      status.append(element("h2","","邮箱连接状态"),element("p","ih-section-copy","连接器由站点 Owner 统一配置，你无需填写 Client ID 或密钥。添加自己的邮箱后，点击授权即可。"),element("p","ih-section-copy","正在读取连接状态…"));
      mailLabel(status,"全站邮箱连接状态","Site connector status","aria-label");
      mailLabel(status.children[0],"邮箱连接状态","Mail connector status");
      mailLabel(status.children[1],status.children[1].textContent,"The site owner manages connectors. You do not need a client ID or secret. Add your account and select Authorize.");
      mailLabel(status.children[2],"正在读取连接状态…","Loading connector status…");
      s.querySelector("#ih-accounts-list").before(status);
    }
    s.querySelector("#ih-fetch").onclick = async () => {
      const button=s.querySelector("#ih-fetch"), summary=s.querySelector("#ih-fetch-summary");
      button.disabled=true; mailLabel(button,"取件中…","Fetching…"); mailLabel(summary,"正在检查账户…","Checking accounts…");
      try {
        const result=await request("/api/accounts/fetch-mail",{method:"POST",body:JSON.stringify({})});
        const failed=Number(result.failedCount||0), succeeded=Number(result.succeededCount||0);
        mailLabel(summary,`检查完成：${succeeded} 个成功，${failed} 个需处理，${Number(result.skippedCount||0)} 个已暂停；新增 ${Number(result.fetchedCount||0)} 封通知邮件。`,"Checked: "+succeeded+" successful, "+failed+" need attention, "+Number(result.skippedCount||0)+" paused. New notifications: "+Number(result.fetchedCount||0)+".");
        await load();
      } catch(error) { mailLabel(summary,error.message,error.message); }
      finally { button.disabled=false; mailLabel(button,"手动取件","Fetch mail"); }
    };
    s.querySelector("#ih-fetch").before(moreMenu([s.querySelector("#ih-alias-directory"),s.querySelector("#ih-csv"),s.querySelector("#ih-add-imap")],"更多","More","accounts-head"));
    s.querySelector("#ih-alias-directory").onclick=()=>aliasDirectory();
    s.querySelector("#ih-add-imap").onclick = ()=>openImap();
    s.querySelector("#ih-csv").onclick = openCsv;
    s.querySelector("#ih-add").onclick = openAddAccounts;
    return s;
  }
  let localAlerts;
  function webPushPanel(){
    const panel=element('section','ih-card');
    panel.id='ih-web-push';
    panel.innerHTML='<h3>后台新邮件提醒</h3><p class="ih-muted">关闭页面后仍可提醒。浏览器推送服务会获知投递时间和站点公开联系邮箱，仅显示“有新邮件”。沿用通知规则和免打扰。仅在私人设备开启，退出或会话到期后需重新开启。</p><div class="ih-org-bar"><button type="button" class="ih-button">开启后台提醒</button><button type="button" class="ih-button ih-button-quiet">关闭后台提醒</button><button type="button" class="ih-button ih-button-quiet">检查状态</button></div><p role="status"></p>';
    bindNotificationTemplate(panel);
    const buttons=[...panel.querySelectorAll('button')],status=panel.querySelector('[role=status]');
    const epoch=sessionEpoch,path='/api/v1/web-push';
    const pushError=(zh,en)=>Object.assign(new Error(zh),{englishMessage:en});
    buttons.forEach((button,index)=>button.onclick=async()=>{
      if(epoch!==sessionEpoch)return;
      buttons.forEach(b=>b.disabled=true);
      let timer;
      try{
        if(index===1){
          await request(path,{method:'DELETE'});
          mailLabel(status,'已取消当前会话的投递。浏览器通知权限可在站点设置中撤销。',"Delivery cancelled for this session. You can revoke notification permission in browser site settings.");
          return;
        }
        if(!navigator.serviceWorker||!window.PushManager||!window.Notification)throw pushError('请使用支持推送的 HTTPS 浏览器，手机可尝试先添加到主屏幕。',"Use a push-capable browser over HTTPS. On mobile, try adding this site to your home screen first.");
        if(index===0&&await Notification.requestPermission()!=='granted')throw pushError('请在浏览器中允许本站通知。',"Allow notifications for this site in your browser.");
        if(epoch!==sessionEpoch)return;
        const state=await request(path);
        const reg=await Promise.race([navigator.serviceWorker.ready,new Promise((_,reject)=>{timer=setTimeout(()=>reject(pushError('后台服务尚未就绪，请刷新重试。',"Background service not ready. Refresh and try again.")),8000);})]);
        let sub=await reg.pushManager.getSubscription();
        const key=Uint8Array.from(atob(state.publicKey.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));
        if(sub){
          const bound=new Uint8Array(sub.options?.applicationServerKey||[]);
          if(bound.length!==key.length||bound.some((v,i)=>v!==key[i]))throw pushError('订阅密钥已变更，请关闭后台提醒并清除本站浏览器数据后重新登录开启。',"The subscription key changed. Disable background alerts, clear browser data for this site, sign in and enable alerts again.");
        }
        if(index===2){
          if(state.subscribed&&sub&&Notification.permission==='granted')mailLabel(status,'当前会话已订阅，实际送达取决于浏览器和网络。',"Subscribed for this session. Delivery depends on the browser and network.");
          else mailLabel(status,'当前设备尚未就绪，请重新开启。',"Device not ready. Enable background alerts again.");
          return;
        }
        if(epoch!==sessionEpoch)return;
        if(!sub)sub=await reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:key});
        if(epoch!==sessionEpoch)return;
        await request(path,{method:'PUT',body:JSON.stringify({endpoint:sub.endpoint})});
        mailLabel(status,'已开启后台提醒',"Background alerts enabled");
      }catch(err){
        if(err.name==="Error")mailLabel(status,err.message,err.englishMessage||err.message);
        else mailLabel(status,"订阅失败，请检查推送权限、网络及站点设置。","Subscription failed. Check push permission, network and site settings.");
      }
      finally{clearTimeout(timer);buttons.forEach(b=>b.disabled=false);}
    });
    return panel;
  }
  function browserAlertPanel(){
    const panel=element("section","ih-card");
    panel.id="ih-browser-alerts";
    panel.innerHTML='<h3>本机新邮件提醒</h3><p class="ih-muted">仅在本站页面打开时生效，按当前登录用户保存在本浏览器。仅提示新增数量，不显示主题或验证码。遵守已保存的规则条件和免打扰，静音期间不补响。没有启用规则时提醒全部新邮件。</p><div class="ih-org-bar"><button type="button" class="ih-button"></button><button type="button" class="ih-button ih-button-quiet"></button><button type="button" class="ih-button ih-button-quiet">测试本机提醒</button></div><p role="status"></p>';
    bindNotificationTemplate(panel);
    const [desktop,sound,test]=panel.querySelectorAll("button"),status=panel.querySelector("[role=status]");
    const user=currentUser.id,epoch=sessionEpoch,key="inboxharbor.alerts."+user;
    let opts={},ctx,note,abort,timer,closed=false,paused=false;
    const valid=()=>!closed&&epoch===sessionEpoch&&currentUser?.id===user;
    function read(){
      try{const data=JSON.parse(localStorage.getItem(key)||"{}");opts={desktop:data.desktop===true,sound:data.sound===true};}catch{opts={};}
    }
    function paint(){
      if(opts.desktop)mailLabel(desktop,"关闭浏览器通知","Disable browser notifications");
      else mailLabel(desktop,"开启浏览器通知","Enable browser notifications");
      if(opts.sound)mailLabel(sound,"关闭声音提醒","Disable sound alerts");
      else mailLabel(sound,"开启声音提醒","Enable sound alerts");
      desktop.disabled=!opts.desktop&&(!featureOn("notifications")||!featureOn("automation"));
      sound.disabled=!opts.sound&&(!featureOn("notifications")||!featureOn("automation"));
      test.disabled=(!featureOn("notifications")||!featureOn("automation"))||!(opts.desktop||opts.sound);
    }
    function disconnect(){
      clearTimeout(timer);abort?.abort();abort=null;
      note?.close();note=null;
    }
    function releaseAudio(){
      ctx?.close().catch(()=>{});ctx=null;
    }
    async function prepare(){
      if(!opts.sound||!valid())return;
      try{
        ctx||=new (window.AudioContext||window.webkitAudioContext)();
        if(ctx.state!=="running")await ctx.resume();
      }catch{mailLabel(status,"当前浏览器无法启用声音提醒。","Sound alerts are unavailable in this browser.");}
    }
    function play(){
      if(!opts.sound)return;
      if(ctx?.state!=="running"){mailLabel(status,"点击测试本机提醒以启动声音。","Select Test local alerts to start audio.");return;}
      const tone=ctx.createOscillator(),gain=ctx.createGain(),t=ctx.currentTime;
      tone.frequency.value=740;
      gain.gain.setValueAtTime(0.001,t);
      gain.gain.linearRampToValueAtTime(0.08,t+0.02);
      gain.gain.exponentialRampToValueAtTime(0.001,t+0.35);
      tone.connect(gain);gain.connect(ctx.destination);tone.start();tone.stop(t+0.36);
    }
    function deliver(count){
      if(!valid()||paused||(!featureOn("notifications")||!featureOn("automation")))return;
      if(count)mailLabel(status,"收到 "+count+" 封新邮件",count+" new "+(count===1?"message":"messages"));
      else mailLabel(status,"正在测试本机提醒","Testing local alerts");
      if(opts.desktop)try{
        if(window.Notification?.permission!=="granted")throw Error();
        note?.close();
        note=new Notification(branding.siteName||"收件港",{body:count?uiText("收到 "+count+" 封新邮件，请登录查看。",count+" new "+(count===1?"message":"messages")+". Sign in to read."):uiText("本机通知测试","Local notification test"),silent:true,tag:"ih-new-mail"});
        note.onclick=()=>{if(valid()){window.focus();show("overview");note?.close();}};
      }catch{mailLabel(status,"浏览器通知不可用，请检查 HTTPS、站点权限或浏览器支持。","Browser notifications unavailable. Check HTTPS, permissions and browser support.");}
      try{play();}catch{mailLabel(status,"声音播放失败，请检查浏览器自动播放权限。","Audio playback failed. Check browser autoplay permissions.");}
    }
    async function connect(){
      disconnect();paint();
      if(!valid()||paused)return;
      if((!featureOn("notifications")||!featureOn("automation"))){mailLabel(status,"全站通知已暂停","Site notifications paused");return;}
      if(!opts.desktop&&!opts.sound){mailLabel(status,"本机提醒已关闭","Local alerts off");return;}
      const controller=abort=new AbortController();
      const audio=ctx?.state==="running";
      if(navigator.locks?.request){
        mailLabel(status,"等待本机监听，其他标签已连接时自动待命","Waiting for a local connection. This tab stays on standby while another tab is connected.");
        try{
          // Separate audio-capable pages so a muted background tab cannot take over sound.
          await navigator.locks.request(key+(audio?".audio":".silent"),{signal:controller.signal},()=>listen(controller,audio));
          return;
        }catch{if(controller.signal.aborted)return;}
      }
      await listen(controller,audio);
    }
    async function listen(controller,audio){
      if(controller.signal.aborted||!valid())return;
      try{
        const res=await fetch("/api/v1/browser-alerts",{credentials:"same-origin",cache:"no-store",signal:controller.signal,
          headers:{"X-InboxHarbor-User":user,"X-Alert-Audio":audio?"1":"0"}});
        if(!valid()||controller.signal.aborted)return;
        if(res.status===401){lock(false);return;}
        if(res.status===403){mailLabel(status,"提醒不可用，请刷新页面检查全站设置。","Alerts unavailable. Refresh to check site settings.");abort=null;return;}
        if(!res.ok||!res.headers.get("content-type")?.includes("text/event-stream"))throw Error();
        if(opts.sound&&ctx?.state!=="running")mailLabel(status,"已连接，点击测试本机提醒以启动声音。","Connected. Select Test local alerts to start audio.");
        else mailLabel(status,"本机提醒已连接","Local alerts connected");
        const reader=res.body.getReader(),decoder=new TextDecoder();
        let pending="";
        while(valid()&&!controller.signal.aborted){
          const {done,value}=await reader.read();
          if(done)break;
          pending+=decoder.decode(value,{stream:true});
          const lines=pending.split("\n");pending=lines.pop();
          for(const line of lines){
            if(!line.startsWith("data: ")||controller.signal.aborted)continue;
            const {count}=JSON.parse(line.slice(6));
            if(Number.isSafeInteger(count)&&count>0)deliver(count);
          }
        }
      }catch{}finally{
        if(valid()&&abort===controller&&!controller.signal.aborted){
          controller.abort();mailLabel(status,"提醒连接中断，稍后重连","Disconnected. Retrying shortly.");
          timer=setTimeout(connect,15000);
        }
      }
    }
    function save(){
      if(!valid())return;
      try{localStorage.setItem(key,JSON.stringify(opts));}catch{}
      if(!opts.sound)releaseAudio();
      connect();
    }
    desktop.onclick=async()=>{
      if(!opts.desktop){
        try{
          if(!window.isSecureContext||!window.Notification||await Notification.requestPermission()!=="granted")throw Error();
        }catch{mailLabel(status,"请在支持通知的浏览器中通过 HTTPS 打开，并允许站点通知。","Open this site over HTTPS in a supported browser and allow notifications.");return;}
      }
      opts.desktop=!opts.desktop;save();
    };
    sound.onclick=async()=>{
      opts.sound=!opts.sound;
      if(opts.sound)await prepare();
      save();
    };
    test.onclick=async()=>{const ready=ctx?.state==="running";await prepare();if(!ready&&ctx?.state==="running")connect();deliver(0);};
    const sync=e=>{if(e.key===key&&valid()){read();if(!opts.sound)releaseAudio();connect();}};
    window.addEventListener("storage",sync);
    read();paint();
    localAlerts={connect,pause(){paused=true;disconnect();releaseAudio();},resume(){paused=false;read();connect();},
      stop(){closed=true;disconnect();releaseAudio();window.removeEventListener("storage",sync);}};
    return panel;
  }
    const notificationWords={
    "后台新邮件提醒": "Background mail alerts",
    "关闭页面后仍可提醒。浏览器推送服务会获知投递时间和站点公开联系邮箱，仅显示“有新邮件”。沿用通知规则和免打扰。仅在私人设备开启，退出或会话到期后需重新开启。": "Alerts can arrive after you close this page. The browser push service sees delivery times and the site contact email. Alerts only say that new mail arrived. Rules and quiet hours apply. Use private devices only. Enable again after sign-out or session expiry.",
    "开启后台提醒": "Enable background alerts",
    "关闭后台提醒": "Disable background alerts",
    "检查状态": "Check status",
    "本机新邮件提醒": "Local mail alerts",
    "仅在本站页面打开时生效，按当前登录用户保存在本浏览器。仅提示新增数量，不显示主题或验证码。遵守已保存的规则条件和免打扰，静音期间不补响。没有启用规则时提醒全部新邮件。": "Active while this site is open. Preferences are stored in this browser for the signed-in user. Only counts appear, never subjects or verification codes. Saved rules and quiet hours apply. Muted sounds are not replayed. Without active rules, all new mail triggers alerts.",
    "测试本机提醒": "Test local alerts",
    "通知渠道": "Notifications",
    "配置推送渠道与共享阅读规则。": "Configure delivery channels and shared reading links.",
    "共享阅读链接": "Shared reading links",
    "默认仅提醒。仅选择带链接的渠道才会自动分享全文。改回仅提醒不会撤销旧链接，请到个人中心撤销。": "Alerts are private by default. Only channels set to include links share full messages. Switching back does not revoke existing links. Revoke them in your profile.",
    "有效期": "Valid for",
    "天": "days",
    "1–365 天，默认 30 天": "1–365 days, default 30",
    "保存通知设置": "Save notification settings",
    "保存后对新生成的链接生效": "Applies to new links after saving",
    "选择一个渠道": "Select a channel",
    "配置说明": "Setup instructions",
    "每个渠道可单独设置通知内容。仅提醒不附邮件详情，凭据不会回显。": "Choose what to share per channel. Private alerts omit mail details. Saved credentials are never displayed.",
    "通知规则与免打扰": "Notification rules and quiet hours",
    "规则按账户、发件人和关键词同时满足；发件人和关键词按包含文字匹配，不区分大小写。没有启用规则时使用所有启用渠道；多条规则命中同一邮件时，同一渠道只投递一次。": "All conditions must match. Sender and keyword searches ignore case and match partial text. With no active rules, all enabled channels are used. Each channel receives a message once even when multiple rules match.",
    "保存规则": "Save rules",
    "添加规则": "Add rule",
    "免打扰时段": "Quiet hours",
    "启用": "Enable",
    "开始": "Start",
    "结束": "End",
    "时区": "Time zone",
    "免打扰期间保存待发通知，结束后自动投递；开始与结束相同表示不静音。渠道测试会立即发送，不受规则和免打扰限制。": "Queued notifications are sent after quiet hours. Identical start and end times disable quiet hours. Channel tests send immediately regardless of rules or quiet hours.",
    "重复通知抑制（分钟）": "Duplicate suppression (minutes)",
    "0 表示关闭。相同邮箱、发件人、主题和验证码在同一渠道成功投递后，窗口内不再重复通知；不同邮件正文不会合并。": "Set to 0 to disable. After successful delivery, repeats with the same account, sender, subject and verification code are suppressed on that channel during the interval. Different message bodies are kept separate.",
    "重新加载已保存规则": "Reload saved rules",
    "通知历史": "Notification history",
    "仅展示当前账户的投递状态，不包含凭据。": "Only delivery status for your account is shown. Credentials are excluded.",
    "刷新历史": "Refresh history",
    "预览通知规则": "Preview notification rules",
    "使用当前编辑的规则和已保存的渠道。只在本站计算，不保存、不发送。模拟时请用虚构内容，不要输入真实验证码或密钥。": "Use draft rules and saved channels. This preview runs on this site without saving or sending. Use fictional data and omit real codes and secrets.",
    "邮件来源": "Mail source",
    "模拟邮箱": "Sample account",
    "模拟发件人": "Sample sender",
    "模拟主题": "Sample subject",
    "模拟正文": "Sample body",
    "模拟时间（本机时区，留空使用当前时间）": "Sample time (local time, leave blank for now)",
    "运行预览": "Run preview",
    "全部状态": "All statuses",
    "等待发送": "Pending",
    "重复已抑制": "Duplicate suppressed",
    "失败": "Failed",
    "渠道已接受": "Accepted by channel",
    "发送中": "Sending",
    "发送失败": "Delivery failed",
    "状态未知": "Unknown",
    "邮箱账户": "Mail account",
    "发件人包含": "Sender contains",
    "主题或正文包含": "Subject or body contains",
    "所有账户": "All accounts",
    "投递渠道": "Delivery channels",
    "删除规则": "Remove rule",
    "模拟邮件": "Sample message",
    "邮件中心当前选中的收件": "Selected inbox message",
    "不指定邮箱": "Any account",
    "原邮箱已删除，请重新选择": "Account removed. Select another account.",
    "原渠道已删除，请取消选择": "Channel removed. Deselect it.",
    "请先在上方配置并保存通知渠道。": "Configure and save a channel above first.",
    "仅提醒（默认）": "Private alert (default)",
    "邮件摘要": "Mail summary",
    "邮件摘要与免登录全文链接": "Summary and public full-message link"
};
  function notificationWord(node){
    const zh=node.textContent;
    if(Object.hasOwn(notificationWords,zh))mailLabel(node,zh,notificationWords[zh]);
  }
  // Only call on the static template, before adding user data or service responses.
  function bindNotificationTemplate(section){
    for(const node of section.querySelectorAll("h2,h3,p,button,legend,label,small,span,b,summary")){
      if(!node.children.length)notificationWord(node);
      else if(node.tagName==="LABEL"){
        for(const edge of ["first","last"]){
          const text=node[edge+"Child"];
          if(text?.nodeType!==3)continue;
          const zh=text.nodeValue.trim();
          if(Object.hasOwn(notificationWords,zh))mailLabel(node,text.nodeValue,text.nodeValue.replace(zh,notificationWords[zh]),edge);
        }
      }
    }
  }
  function notifications() {
    const s = element("section", "ih-page");
    s.id = "ih-notifications";
    s.innerHTML = '<div class="ih-section-head"><div><h2>通知渠道</h2><p class="ih-section-copy">配置推送渠道与共享阅读规则。</p><p id="ih-notification-policy"></p></div></div><div class="ih-layout"><div><section class="ih-share-settings" aria-labelledby="ih-share-title"><div class="ih-share-icon" aria-hidden="true">🔗</div><div class="ih-share-copy"><h3 id="ih-share-title">共享阅读链接</h3><p>默认仅提醒。仅选择带链接的渠道才会自动分享全文。改回仅提醒不会撤销旧链接，请到个人中心撤销。</p></div><label class="ih-share-field" for="ih-share-days"><span>有效期</span><span class="ih-share-input"><input id="ih-share-days" type="number" min="1" max="365" value="30" inputmode="numeric" aria-label="查看链接有效期（天）" aria-describedby="ih-share-hint"><b>天</b></span><small id="ih-share-hint">1–365 天，默认 30 天</small></label></section><div class="ih-channels" id="ih-channel-list"></div><div class="ih-save-row"><button id="ih-save" class="ih-button">保存通知设置</button><span>保存后对新生成的链接生效</span></div></div><aside class="ih-card ih-guide" id="ih-channel-guide"><p>选择一个渠道</p><h3>配置说明</h3><p>每个渠道可单独设置通知内容。仅提醒不附邮件详情，凭据不会回显。</p></aside></div><section class="ih-card ih-notification-rules"><div class="ih-section-head"><div><h3>通知规则与免打扰</h3><p class="ih-section-copy">规则按账户、发件人和关键词同时满足；发件人和关键词按包含文字匹配，不区分大小写。没有启用规则时使用所有启用渠道；多条规则命中同一邮件时，同一渠道只投递一次。</p></div><button id="ih-rules-save" class="ih-button">保存规则</button></div><div id="ih-rules-list"></div><button id="ih-rules-add" type="button" class="ih-button ih-button-quiet">添加规则</button><fieldset class="ih-quiet-hours"><legend>免打扰时段</legend><label><input id="ih-quiet-enabled" type="checkbox"> 启用</label><label>开始 <input id="ih-quiet-start" type="time"></label><label>结束 <input id="ih-quiet-end" type="time"></label><label>时区 <input id="ih-quiet-timezone" placeholder="Asia/Shanghai"></label></fieldset><p class="ih-section-copy">免打扰期间保存待发通知，结束后自动投递；开始与结束相同表示不静音。渠道测试会立即发送，不受规则和免打扰限制。</p><label class="ih-field-label">重复通知抑制（分钟）<input id="ih-dedupe-minutes" type="number" min="0" max="60" value="0"></label><p class="ih-section-copy">0 表示关闭。相同邮箱、发件人、主题和验证码在同一渠道成功投递后，窗口内不再重复通知；不同邮件正文不会合并。</p><p id="ih-rules-status" role="status" class="ih-section-copy"></p><button id="ih-rules-reload" type="button" class="ih-button ih-button-quiet">重新加载已保存规则</button></section><section class="ih-card ih-delivery-history"><div class="ih-section-head"><div><h3>通知历史</h3><p class="ih-section-copy">仅展示当前账户的投递状态，不包含凭据。</p></div><button id="ih-history-refresh" class="ih-button ih-button-quiet">刷新历史</button></div><div id="ih-delivery-history" class="ih-simple-list">正在加载…</div></section>';
    bindNotificationTemplate(s);
    mailLabel(s.querySelector("#ih-share-days"),"查看链接有效期（天）","Link lifetime in days","aria-label");
    const alertsCard=element("section","ih-card ih-alerts-card");
    const alertsTitle=element("h2","","本机与后台提醒");
    mailLabel(alertsTitle,"本机与后台提醒","Local and background alerts");
    alertsCard.append(alertsTitle,browserAlertPanel(),webPushPanel());
    s.querySelector(".ih-layout").before(foldCard(alertsCard));
    installRulePreview(s.querySelector(".ih-notification-rules"));
    foldCard(s.querySelector(".ih-notification-rules"));
    const shareCopy=s.querySelector(".ih-share-copy p");
    if(shareCopy){
      const shareHelp=helpButton("共享阅读链接","Shared reading links",shareCopy.textContent,"Alerts are private by default. Only channels set to include links share full messages. Switching back does not revoke existing links. Revoke them in your profile.");
      mailLabels.delete(shareCopy);delete shareCopy.dataset.mailLabel;
      const shareText=element("span");
      mailLabel(shareText,"默认仅提醒，带链接的渠道才会分享全文。","Private by default. Only channels set to include links share full messages.");
      shareCopy.replaceChildren(shareText," ",shareHelp);
    }
    const historyControls = element("div","ih-history-controls");
    const historyState = document.createElement("select"); historyState.id="ih-history-state"; historyState.setAttribute("aria-label","通知状态");
    [["","全部状态"],["pending","等待发送"],["skipped","重复已抑制"],["failed","失败"],["delivered","渠道已接受"],["sending","发送中"]].forEach(([v,l])=>historyState.add(new Option(l,v)));
    mailLabel(historyState,"通知状态","Delivery status","aria-label");Array.from(historyState.options).forEach(notificationWord);
    historyState.onchange=()=>loadNotificationHistory(1); historyControls.append(historyState);
    s.querySelector(".ih-delivery-history").insertBefore(historyControls,s.querySelector("#ih-delivery-history"));
    const pager=element("div","ih-history-pager"); pager.id="ih-history-pager"; s.querySelector(".ih-delivery-history").append(pager);
    s.querySelector("#ih-history-refresh").onclick=()=>loadNotificationHistory(historyPage);
    s.querySelector("#ih-rules-save").onclick=saveNotificationRules;
    s.querySelector("#ih-rules-add").onclick=()=>{ addNotificationRule(); };
    s.querySelector("#ih-rules-reload").onclick = () => { if (confirmAction(uiText("重新加载会替换尚未保存的规则，是否继续？","Reload and discard unsaved rules?"))) loadNotificationRules(true); };
    foldCard(s.querySelector(".ih-delivery-history"));
    s.querySelector(".ih-delivery-history details.ih-fold")?.addEventListener("toggle",e=>{if(e.target.open)loadNotificationHistory(1);});
    s.querySelector("#ih-rules-save").disabled = true;
    s.querySelector("#ih-rules-add").disabled = true;
    return s;
  }
  function addNotificationRule(rule={}) {
    const box=document.getElementById("ih-rules-list"); if(!box)return;
    const row=element("div","ih-rule-row"); row.dataset.id=rule.id||("rule_"+Date.now()+"_"+Math.random().toString(36).slice(2,10));
    const field=(title,node)=>{const label=element("label","ih-field-label",title);label.append(node);mailLabel(label,title,notificationWords[title],"first");return label;};
    const enabled=document.createElement("input");enabled.type="checkbox";enabled.className="ih-rule-enabled";enabled.checked=rule.enabled!==false;enabled.setAttribute("aria-label","启用规则");
    mailLabel(enabled,"启用规则","Enable rule","aria-label");
    const account=document.createElement("select");account.className="ih-rule-account";account.append(new Option("所有账户",""));
    notificationWord(account.options[0]);
    mailState.accounts.forEach(a=>account.append(new Option(a.username,a.id)));
    if(rule.accountId && !mailState.accounts.some(a=>a.id===rule.accountId))account.append(new Option("原邮箱已删除，请重新选择",rule.accountId));
    if(rule.accountId && !mailState.accounts.some(a=>a.id===rule.accountId))notificationWord(account.lastChild);
    account.value=rule.accountId||"";
    const sender=document.createElement("input");sender.className="ih-rule-sender";sender.placeholder="发件人";sender.maxLength=254;sender.value=rule.sender||"";
    const keyword=document.createElement("input");keyword.className="ih-rule-keyword";keyword.placeholder="关键词";keyword.maxLength=200;keyword.value=rule.keyword||"";
    const channels=element("fieldset","ih-rule-channels");channels.append(element("legend","","投递渠道"));
    mailLabel(sender,"发件人","Sender","placeholder");
    mailLabel(keyword,"关键词","Keyword","placeholder");
    notificationWord(channels.firstChild);
    const selected=new Set(rule.channelIds||[]);
    const options=[...config.channels];
    for(const id of selected)if(!options.some(c=>c.id===id))options.push({id,type:"原渠道已删除，请取消选择"});
    for(const channel of options) {
      const check=document.createElement("input");check.type="checkbox";check.value=channel.id;check.checked=selected.has(channel.id);
      const label=element("label","",catalog[channel.type]?.name||channel.type);label.prepend(check);channels.append(label);
      if(channel.type==="原渠道已删除，请取消选择")mailLabel(label,channel.type,notificationWords[channel.type],"last");
    }
    if(!options.length)channels.append(element("small","","请先在上方配置并保存通知渠道。"));
    if(!options.length)notificationWord(channels.lastChild);
    const remove=element("button","ih-button ih-button-quiet","删除规则");remove.type="button";remove.onclick=()=>row.remove();
    notificationWord(remove);
    row.append(field("启用",enabled),field("邮箱账户",account),field("发件人包含",sender),field("主题或正文包含",keyword),channels,remove);box.append(row);
  }
  function paintNotificationRules(policy) {
    document.getElementById("ih-rule-preview")?.dispatchEvent(new Event("reset-preview"));
    const box=document.getElementById("ih-rules-list");box.replaceChildren();
    (policy.rules||[]).forEach(addNotificationRule);
    const quiet=policy.quietHours||{};
    document.getElementById("ih-quiet-enabled").checked=!!quiet.enabled;
    document.getElementById("ih-quiet-start").value=quiet.start||"22:00";
    document.getElementById("ih-quiet-end").value=quiet.end||"08:00";
    document.getElementById("ih-quiet-timezone").value=quiet.timeZone||"UTC";
    document.getElementById("ih-dedupe-minutes").value=policy.dedupeMinutes||0;
  }
  async function loadNotificationRules(force=false) {
    if(rulesLoaded && !force)return;
    const sequence=++rulesSequence,epoch=sessionEpoch;
    const status=document.getElementById("ih-rules-status");if(!status)return;
    mailLabel(status,"正在加载规则…","Loading rules…");
    try {
      const result=await request("/api/v1/notification-rules");
      if(sequence!==rulesSequence || epoch!==sessionEpoch || !status.isConnected)return;
      paintNotificationRules(result.policy);
      rulesLoaded=true;mailLabel(status,"","");
      document.getElementById("ih-rules-save").disabled=false;document.getElementById("ih-rules-add").disabled=false;
    } catch(error){if(status.isConnected)mailLabel(status,"规则未加载："+error.message,"Could not load rules: "+error.message);}
  }
  function captureNotificationRules() {
return [...document.querySelectorAll("#ih-rules-list .ih-rule-row")].map(row=>({
      id:row.dataset.id,enabled:row.querySelector(".ih-rule-enabled").checked,
      accountId:row.querySelector(".ih-rule-account").value||null,
      sender:row.querySelector(".ih-rule-sender").value.trim(),keyword:row.querySelector(".ih-rule-keyword").value.trim(),
      channelIds:[...row.querySelectorAll(".ih-rule-channels input:checked")].map(input=>input.value)
    }));
  }
  function draftPolicy(){
    return {rules:captureNotificationRules(),quietHours:{
      enabled:document.getElementById("ih-quiet-enabled").checked,
      start:document.getElementById("ih-quiet-start").value,
      end:document.getElementById("ih-quiet-end").value,
      timeZone:document.getElementById("ih-quiet-timezone").value.trim()
    },dedupeMinutes:Number(document.getElementById("ih-dedupe-minutes").value)};
  }
  function installRulePreview(section){
    const panel=element("details","ih-card");
    panel.id="ih-rule-preview";
    panel.innerHTML='<summary>预览通知规则</summary><p class="ih-muted">使用当前编辑的规则和已保存的渠道。只在本站计算，不保存、不发送。模拟时请用虚构内容，不要输入真实验证码或密钥。</p>'+
      '<label class="ih-field-label">邮件来源<select name="source"></select></label>'+
      '<div data-sample><label class="ih-field-label">模拟邮箱<select name="account"></select></label>'+
      '<label class="ih-field-label">模拟发件人<input name="sender" maxlength="254" autocomplete="off" placeholder="alerts@example.org"></label>'+
      '<label class="ih-field-label">模拟主题<input name="subject" maxlength="300" autocomplete="off"></label>'+
      '<label class="ih-field-label">模拟正文<textarea name="content" maxlength="4000" rows="2" style="width:100%"></textarea></label></div>'+
      '<label class="ih-field-label">模拟时间（本机时区，留空使用当前时间）<input type="datetime-local" name="at"></label>'+
      '<button type="button" class="ih-button">运行预览</button><div aria-live="polite" data-results></div>';
    bindNotificationTemplate(panel);
    section.append(panel);
    const get=name=>panel.querySelector('[name="'+name+'"]');
    const source=get("source"),account=get("account"),button=panel.querySelector("button"),result=panel.querySelector("[data-results]");
    let version=0;
    const clear=()=>{version++;result.replaceChildren();};
    const populate=()=>{
      clear();
      source.replaceChildren(new Option("模拟邮件",""));
      const mail=visibleMails().find(m=>m.id===mailState.selectedId&&m.direction!=="sent");
      if(mail)source.append(new Option("邮件中心当前选中的收件",mail.id));
      account.replaceChildren(new Option("不指定邮箱",""));
      Array.from(source.options).forEach(notificationWord);notificationWord(account.options[0]);
      for(const item of mailState.accounts)account.append(new Option(item.username,item.id));
      panel.querySelector("[data-sample]").hidden=false;
    };
    panel.ontoggle=()=>{if(panel.open)populate();else clear();};
    source.onchange=()=>{panel.querySelector("[data-sample]").hidden=!!source.value;};
    section.addEventListener("input",clear);
    section.addEventListener("change",clear);
    section.addEventListener("click",e=>{if(e.target.closest("#ih-rules-add,#ih-rules-reload,#ih-rules-save,.ih-rule-row button"))clear();});
    panel.addEventListener("reset-preview",()=>{if(panel.open)populate();else clear();});
    button.onclick=async()=>{
      if(!rulesLoaded){result.replaceChildren(mailLabel(element("span",""),"请先加载通知规则","Load notification rules first."));return;}
      const policy=draftPolicy();
      const payload=source.value?{mailId:source.value}:{sample:{accountId:account.value,sender:get("sender").value,subject:get("subject").value,content:get("content").value}};
      if(get("at").value)payload.at=new Date(get("at").value).getTime();
      const seq=++version;
      button.disabled=true;result.replaceChildren(mailLabel(element("span",""),"正在匹配…","Matching…"));
      try{
        const data=await request("/api/v1/notification-rules/preview",{method:"POST",body:JSON.stringify({...payload,policy})});
        if(!panel.isConnected||seq!==version)return;
        result.replaceChildren();
        const line=(zh,en)=>result.append(mailLabel(element("p",""),zh,en));
        const label=id=>{
          const c=config.channels.find(c=>c.id===id);
          return catalog[c?.type]?.name||c?.type||"渠道已变更，请刷新";
        };
        if(data.muted)line("该邮箱已暂停通知。","Notifications muted for this account.");
        if(data.paused)line("全站通知已暂停，以下仅显示规则匹配结果。","Site notifications paused. Only rule matches are shown.");
        if(data.fallback)line("没有启用规则，将匹配所有启用渠道。","No enabled rules. All enabled channels match.");
        if(data.quiet)line("处于免打扰时段，结束时间 "+policy.quietHours.end+"（"+policy.quietHours.timeZone+"）。","Quiet hours end at "+policy.quietHours.end+" ("+policy.quietHours.timeZone+").");
        for(const rule of data.rules)line("规则 "+rule.number+" · "+(rule.reasons.join("、")||"命中"),"Rule "+rule.number+" · "+(rule.reasons.join(", ")||"Matched"));
        for(const id of data.disabled)line(label(id)+" · 渠道已停用",label(id)+" · Channel disabled");
        if(data.junkReason)line("本地垃圾规则已拦截："+data.junkReason,"Blocked by local junk rule: "+data.junkReason);
        for(const item of data.outcomes)line(label(item.id)+" · "+({account_muted:"邮箱已暂停通知",local_junk:"垃圾规则跳过",candidate:"预计投递",quiet:"免打扰延后",paused:"全站暂停",duplicate:"重复已抑制",sending:"相同通知发送中，稍后判断"}[item.state]),label(item.id)+" · "+({account_muted:"Account muted",local_junk:"Skipped as junk",candidate:"Expected delivery",quiet:"Deferred by quiet hours",paused:"Site paused",duplicate:"Duplicate suppressed",sending:"Matching notification in progress"}[item.state]||item.state));
        if(!data.outcomes.length)line("没有匹配的启用渠道。","No enabled channels match.");
        line("预览按新邮件计算，未测试渠道连通性。重复抑制 "+data.dedupeMinutes+" 分钟，仅参考现有记录。模拟邮件不提取验证码。","Preview assumes new mail and does not test connectivity. Duplicate suppression uses existing records for "+data.dedupeMinutes+" minutes. Sample messages are not scanned for codes.");
      }catch(error){if(seq===version)result.replaceChildren(mailLabel(element("span",""),error.message,error.message));}
      finally{button.disabled=false;}
    };
  }
  async function saveNotificationRules() {
    const button=document.getElementById("ih-rules-save"),status=document.getElementById("ih-rules-status");
    const {rules,quietHours,dedupeMinutes}=draftPolicy();
    if(rules.some(rule=>!rule.channelIds.length)){mailLabel(status,"每条规则至少选择一个已保存的通知渠道。","Select at least one saved channel for every rule.");return;}
    button.disabled=true;mailLabel(status,"正在保存…","Saving…");
    try {const result=await request("/api/v1/notification-rules",{method:"PUT",body:JSON.stringify({rules,quietHours,dedupeMinutes})});if(!button.isConnected)return;paintNotificationRules(result.policy);mailLabel(status,"规则已保存。","Rules saved.");}
    catch(error){if(status.isConnected)statusError(status,error);}
    finally{button.disabled=false;}
  }
  async function loadNotificationHistory(page = 1) {
    const box=document.getElementById("ih-delivery-history"); if(!box || !currentUser)return;
    if(!box.closest("details.ih-fold")?.open)return;
    const sequence=++historySequence, epoch=sessionEpoch; historyPage=page;
    const refresh=document.getElementById("ih-history-refresh"); if(refresh)refresh.disabled=true;
    box.replaceChildren(mailLabel(element("span",""),"正在加载…","Loading…"));
    try {
      const params=new URLSearchParams({page:String(page),pageSize:"20"});
      const state=document.getElementById("ih-history-state")?.value; if(state)params.set("state",state);
      const result=await request("/api/v1/notifications/deliveries?"+params);
      if(sequence!==historySequence || epoch!==sessionEpoch || !box.isConnected)return;
      box.replaceChildren();
      const stateLabels={pending:"等待发送",sending:"发送中",delivered:"渠道已接受",failed:"发送失败",skipped:"重复已抑制"};
      (result.deliveries||[]).forEach(item=>{
        const row=element("div","ih-simple-row ih-delivery-row"), detail=element("div","ih-delivery-detail");
        const title=item.kind==="test" ? "渠道测试" : item.mail?.subject || "原邮件已删除";
        detail.append(element("b","",(catalog[item.channelType]?.name||item.channelType||"通知")+" · "+title));
    mailLabel(detail.lastChild,detail.lastChild.textContent,(catalog[item.channelType]?.name||item.channelType||"Notification")+" · "+(item.kind==="test"?"Channel test":item.mail?.subject||"Original message removed"));
        detail.append(element("small","", "最近尝试："+formatMailTime(item.updatedAt||item.createdAt)+" · 尝试 "+(item.attempts||0)+" 次"));
    mailLabel(detail.lastChild,detail.lastChild.textContent,"Last attempt: "+formatMailTime(item.updatedAt||item.createdAt)+" · Attempts: "+(item.attempts||0));
        if(item.mail?.account)detail.append(element("small","",item.mail.account));
        if(item.error)detail.append(element("small","ih-delivery-error",item.error.label+"："+item.error.hint));
        if(item.deferredReason)detail.append(element("small","",({account_muted:"邮箱已暂停通知",local_junk:"命中本站垃圾规则，已跳过",quiet_hours:"免打扰期间暂缓投递",dedupe_retry:"等待相同通知的投递结果后重试",deduplicated:"窗口内相同通知已成功投递，本条不重复发送"})[item.deferredReason]||""));
    if(item.deferredReason)mailLabel(detail.lastChild,detail.lastChild.textContent,({account_muted:"Account muted",local_junk:"Skipped by a local junk rule",quiet_hours:"Deferred by quiet hours",dedupe_retry:"Waiting for matching delivery before retrying",deduplicated:"Duplicate suppressed after successful delivery"})[item.deferredReason]||"");
        if(item.nextRetryAt)detail.append(element("small","","预计重试："+formatMailTime(item.nextRetryAt)));
        else if(item.state==="failed")detail.append(element("small","",item.kind==="test"?"测试不会自动重试，请修正配置后再次测试。":"暂无自动重试计划，请检查渠道配置。"));
    if(item.nextRetryAt)mailLabel(detail.lastChild,detail.lastChild.textContent,"Next retry: "+formatMailTime(item.nextRetryAt));
        else if(item.state==="failed")mailLabel(detail.lastChild,detail.lastChild.textContent,item.kind==="test"?"Tests do not retry automatically. Check settings and test again.":"No retry scheduled. Check channel settings.");
        row.append(detail,element("span","ih-delivery-state",stateLabels[item.state]||"状态未知"));box.append(row);
    notificationWord(row.lastChild);
      });
      if(!(result.deliveries||[]).length)box.replaceChildren(mailLabel(element("span",""),"暂无符合条件的通知记录。","No matching notifications."));
      const pager=document.getElementById("ih-history-pager");pager.replaceChildren();
      const previous=element("button","ih-button ih-button-quiet","上一页记录"),next=element("button","ih-button ih-button-quiet","下一页记录");
      previous.disabled=page<=1;next.disabled=page*20>=result.total;
      previous.onclick=()=>loadNotificationHistory(page-1);next.onclick=()=>loadNotificationHistory(page+1);
      pager.append(previous,element("span","","共 "+(result.total||0)+" 条 · 渠道接受不代表终端已读"),next);
    mailLabel(previous,"上一页记录","Previous");mailLabel(next,"下一页记录","Next");
      mailLabel(pager.children[1],pager.children[1].textContent,(result.total||0)+" records · Acceptance does not confirm that the recipient has read the notification.");
    } catch(error) { if(sequence===historySequence&&epoch===sessionEpoch)box.replaceChildren(mailLabel(element("span",""),"通知历史暂时不可用："+error.message,"History unavailable: "+error.message)); }
    finally { if(sequence===historySequence&&refresh?.isConnected)refresh.disabled=false; }
  }
  function totpPanel(){
    const panel=element("section","ih-card");
    panel.id="ih-totp";
    const status=element("p","ih-muted");
    status.setAttribute("role","status");
    const manage=element("button","ih-button ih-button-quiet","查看双重验证状态");
    const form=element("form");
    const secret=element("p");
    secret.style.overflowWrap="anywhere";
    const pass=element("input");
    pass.type="password";pass.autocomplete="current-password";pass.required=true;
    pass.setAttribute("aria-label","双重验证当前密码");
    pass.placeholder="本站当前密码";
    const otp=element("input");
    otp.inputMode="numeric";otp.autocomplete="one-time-code";otp.maxLength=6;
    otp.placeholder="6 位动态码";otp.setAttribute("aria-label","验证器动态码");
    const submit=element("button","ih-button");
    submit.type="submit";
    const cancel=element("button","ih-button ih-button-quiet","取消设置");
    cancel.type="button";
    const row=element("div","ih-board-row");
    row.append(pass,otp,submit,cancel);form.append(secret,row);form.hidden=true;
    panel.append(element("h2","","双重验证"),element("p","ih-section-copy","使用验证器应用生成登录动态码。启用会换发恢复码，启用或关闭都会退出其他设备。丢失验证器可用恢复码重置密码并解除绑定。"),manage,status,form);
    mailLabel(panel.children[0],"双重验证","Two-factor authentication");
    mailLabel(panel.children[1],panel.children[1].textContent,"Use an authenticator app for sign-in codes. Enabling replaces recovery codes. Enabling or disabling signs out other devices. If you lose your authenticator, use a recovery code to reset your password and remove the authenticator.");
    mailLabel(manage,manage.textContent,"Check two-factor status");
    mailLabel(cancel,cancel.textContent,"Cancel setup");
    mailLabel(pass,pass.placeholder,"Current site password","placeholder");
    mailLabel(pass,"双重验证当前密码","Current password for two-factor authentication","aria-label");
    mailLabel(otp,otp.placeholder,"6-digit code","placeholder");
    mailLabel(otp,"验证器动态码","Authenticator code","aria-label");
    let action,timer,sequence=0,expired=false;
    function reset(){
      sequence++;expired=false;clearTimeout(timer);secret.replaceChildren();form.reset();form.hidden=true;
      manage.disabled=false;manage.hidden=false;submit.disabled=false;cancel.disabled=false;mailLabel(status,"","");
    }
    panel.addEventListener("clear-setup",reset);
    cancel.onclick=reset;
    manage.onclick=async()=>{
      reset();manage.disabled=true;
      const seq=sequence;
      try{
        const data=await request("/api/auth/totp",{cache:"no-store"});
        if(seq!==sequence||!panel.isConnected)return;
        if(typeof data.enabled!=="boolean")throw Error(uiText("无法读取状态","Unable to read status"));
        action=data.enabled?"disable":"start";
        otp.hidden=!data.enabled;otp.required=data.enabled;
        mailLabel(submit,data.enabled?"确认关闭双重验证":"获取绑定密钥",data.enabled?"Confirm disabling two-factor authentication":"Get setup key");
        mailLabel(status,data.enabled?"已启用。关闭需要当前密码和一组未使用的动态码。":"未启用。请准备好验证器应用。",data.enabled?"Enabled. Enter your current password and an unused code to disable.":"Not enabled. Have your authenticator app ready.");
        manage.hidden=true;form.hidden=false;pass.focus();
      }catch(error){manage.disabled=false;statusError(status,error);}
    };
    form.onsubmit=async e=>{
      e.preventDefault();if(submit.disabled)return;
      const seq=sequence;
      submit.disabled=true;cancel.disabled=true;
      const body=JSON.stringify({action,currentPassword:pass.value,otp:otp.value});
      pass.value="";otp.value="";
      try{
        const data=await request("/api/auth/totp",{method:"POST",body});
        if(!panel.isConnected)return;
        if(seq!==sequence){if(data.enabled&&data.recoveryCodes){displayRecoveryCodes(data.recoveryCodes);renderRecoveryNotice();}return;}
        if(action==="start"){
          action="enable";otp.hidden=false;otp.required=true;
          secret.replaceChildren(mailLabel(element("span",""),"手动添加密钥（请勿分享）：","Manual setup key (do not share): "),document.createTextNode(data.secret));
          mailLabel(status,"5 分钟内在验证器中选择基于时间、SHA-1、6 位、30 秒。再次输入本站密码和动态码。","Within 5 minutes, add a time-based key using SHA-1, 6 digits and a 30-second period. Enter your site password again and the code.");
          mailLabel(submit,"确认启用双重验证","Confirm enabling two-factor authentication");
          timer=setTimeout(()=>{
            if(seq!==sequence)return;
            if(submit.disabled){
              expired=true;
              secret.replaceChildren();form.reset();form.hidden=true;
              mailLabel(status,"绑定密钥已隐藏，正在等待验证结果。","Setup key hidden. Waiting for verification.");
              return;
            }
            reset();mailLabel(status,"绑定已过期，请重新开始","Setup expired. Start again.");
          },300000);
          pass.focus();
        }else{
          reset();
          mailLabel(status,data.enabled?"已启用。下次登录请使用下一组动态码。":"双重验证已关闭",data.enabled?"Enabled. Use the next code when signing in.":"Two-factor authentication disabled");
          if(data.enabled){displayRecoveryCodes(data.recoveryCodes);renderRecoveryNotice();}
          root.querySelector("#ih-session-devices")?.dispatchEvent(new Event("refresh-devices"));
        }
      }catch(error){
        if(seq!==sequence)return;
        if(expired){
          reset();
          mailLabel(status,"绑定超时，请先查看双重验证状态。","Setup timed out. Check two-factor status before retrying.");
        }else statusError(status,error);
      }finally{if(seq===sequence){submit.disabled=false;cancel.disabled=false;}}
    };
    return panel;
  }
  function devicePanel(){
    const panel=element("section","ih-card");
    panel.id="ih-session-devices";
    const status=element("p","ih-muted");
    status.setAttribute("role","status");
    const refresh=element("button","ih-button ih-button-quiet","刷新登录记录");
    const others=element("button","ih-button ih-button-quiet","退出其他设备");
    const controls=element("div","ih-board-row");
    const list=element("div","ih-simple-list");
    controls.append(refresh,others);
    panel.append(element("h2","","登录设备"),element("p","ih-section-copy","每行代表一次有效登录。设备名称由浏览器报告，仅供参考。最近访问包含后台刷新。退出本站不会取消邮箱授权。"),controls,status,list);
    mailLabel(panel.firstChild,"登录设备","Signed-in devices");
    mailLabel(panel.children[1],panel.children[1].textContent,"Each row represents an active session. Device names come from the browser and may be inaccurate. Last activity includes background refreshes. Signing out does not revoke mailbox access.");
    mailLabel(refresh,refresh.textContent,"Refresh sessions");
    mailLabel(others,others.textContent,"Sign out other devices");
    const path="/api/auth/sessions";
    function renderSessions(rows){
      list.replaceChildren();
      for(const row of rows){
        const item=element("div","ih-simple-row");
        const info=element("div");
        info.style.cssText="min-width:0;overflow-wrap:anywhere";
        const time=value=>fmtDateTime(value);
        info.append(element("strong","",row.device+(row.current?" · 当前登录":"")),
          element("p","ih-muted","登录于 "+time(row.createdAt)+" · 最近访问 "+time(row.lastSeenAt)+" · 到期 "+time(row.expiresAt)));
        mailLabel(info.firstChild,info.firstChild.textContent,row.device+(row.current?" · Current session":""));
        mailLabel(info.lastChild,info.lastChild.textContent,"Signed in "+time(row.createdAt)+" · Last active "+time(row.lastSeenAt)+" · Expires "+time(row.expiresAt));
        item.append(info);
        if(!row.current){
          const revoke=element("button","ih-button ih-button-quiet","退出此登录");
          mailLabel(revoke,revoke.textContent,"Sign out this session");
          revoke.onclick=()=>update(row.id,uiText("确定退出 "+row.device+" 于 "+time(row.createdAt)+" 建立的登录？","Sign out the session on "+row.device+" created at "+time(row.createdAt)+"?"));
          item.append(revoke);
        }
        list.append(item);
      }
      others.disabled=!rows.some(row=>!row.current);
    }
    async function update(id,message){
      if(refresh.disabled||!panel.isConnected||id&&!confirmAction(message))return;
      refresh.disabled=others.disabled=true;
      list.replaceChildren();
      mailLabel(status,id?"正在撤销…":"正在读取登录记录…",id?"Signing out…":"Loading sessions…");
      let result="",resultEn="";
      try{
        if(id){
          const data=await request(path+"/"+encodeURIComponent(id),{method:"DELETE"});
          result="已退出 "+data.count+" 个登录。";
          resultEn="Signed out: "+data.count+". ";
        }
        const data=await request(path,{cache:"no-store"});
        if(!panel.isConnected)return;
        if(!Array.isArray(data.sessions))throw Error(uiText("登录记录暂不可用","Sessions unavailable"));
        renderSessions(data.sessions);
        mailLabel(status,result+"当前有效登录 "+data.sessions.length+" 个",resultEn+"Active sessions: "+data.sessions.length);
      }catch(error){mailLabel(status,result+(error.message||"请刷新登录记录重试"),resultEn+(error.message||"Refresh sessions and try again."));}
      finally{refresh.disabled=false;}
    }
    refresh.onclick=()=>update();
    others.onclick=()=>update("others",uiText("确定退出本站其他所有登录？将保留当前登录。","Sign out all other sessions and keep this one?"));
    panel.addEventListener("refresh-devices",()=>update());
    return panel;
  }
  const systemDark=window.matchMedia("(prefers-color-scheme: dark)");
  let appearance={};
  function applyAppearance(){
    const html=document.documentElement;
    const dark=appearance.theme==="light"?false:appearance.theme==="system"?systemDark.matches:true;
    html.dataset.ihTheme=dark?"dark":"light";
    html.dataset.ihSwipe=appearance.swipe==="on"?"on":"off";
    html.dataset.ihDensity=appearance.density==="compact"?"compact":"comfortable";
    html.dataset.ihListSize=appearance.size==="large"?"large":"normal";
  }
  systemDark.addEventListener("change",applyAppearance);
  function appearancePanel(){
    const key="inboxharbor.appearance."+currentUser.id;
    let saved;
    try{saved=JSON.parse(localStorage.getItem(key));}catch{}
    appearance={};
    const panel=element("section","ih-card");
    panel.id="ih-appearance";
    const fields=element("div","ih-board-row");
    const status=element("p","ih-muted");
    status.setAttribute("role","status");
    panel.append(element("h2","","外观与列表"),fields,status);
    mailLabel(panel.firstChild,"外观与列表","Appearance and lists");
    const labels={"主题模式":"Theme","浅色":"Light","深色":"Dark","跟随系统":"System","列表密度":"List density","舒适":"Comfortable","紧凑":"Compact","邮件列表字号":"Mail list text size","标准":"Normal","大号":"Large","切到后台自动遮挡":"Hide content in background","关闭":"Off","开启":"On","手机正文滑动":"Mobile reading gestures","左右翻信":"Swipe between messages"};
    function save(){
      applyAppearance();
      try{
        localStorage.setItem(key,JSON.stringify(appearance));
        mailLabel(status,"已为当前账号保存到此浏览器。","Saved in this browser for your account.");
      }catch{mailLabel(status,"无法保存偏好，仅在当前页面生效。","Cannot save preferences. Changes apply to this page only.");}
    }
    const controls=[];
    function setting(name,title,options){
      const label=element("label","ih-field-label",title);
      const select=element("select");
      select.setAttribute("aria-label",title);
      for(const [value,text] of options)select.append(new Option(text,value));
      appearance[name]=options.some(([v])=>v===saved?.[name])?saved[name]:options[0][0];
      select.value=appearance[name];
      select.onchange=()=>{appearance[name]=select.value;save();};
      label.append(select);fields.append(label);
      mailLabel(label,title,labels[title],"first");
      mailLabel(select,title,labels[title],"aria-label");
      for(const option of select.options)mailLabel(option,option.textContent,labels[option.textContent]);
      controls.push([name,select]);
    }
    setting("theme","主题模式",[["dark","深色"],["light","浅色"],["system","跟随系统"]]);
    setting("density","列表密度",[["comfortable","舒适"],["compact","紧凑"]]);
    setting("size","邮件列表字号",[["normal","标准"],["large","大号"]]);
    setting("privacy","切到后台自动遮挡",[["off","关闭"],["on","开启"]]);
    panel.append(element("p","ih-muted","页面顶部的隐私模式或 Alt + Shift + H 可立即遮挡当前标签页，保留编辑内容。不会隐藏系统通知，不能替代锁屏。"));
    mailLabel(panel.lastChild,panel.lastChild.textContent,"Use Privacy mode or Alt + Shift + H to hide this tab without losing edits. System notifications stay visible. Lock your screen when away.");
    setting("swipe","手机正文滑动",[["off","关闭"],["on","左右翻信"]]);
    panel.append(element("p","ih-muted","开启后在正文左滑查看本页下一封，右滑查看上一封。打开未读邮件会标为本站已读。"));
    mailLabel(panel.lastChild,panel.lastChild.textContent,"Swipe left for the next message on this page or right for the previous one. Opening a message marks it as read on this site.");
    const reset=element("button","ih-button ih-button-quiet","恢复默认外观");
    mailLabel(reset,reset.textContent,"Reset appearance");
    reset.onclick=()=>{
      for(const [name,control] of controls){control.selectedIndex=0;appearance[name]=control.value;}
      save();
    };
    fields.append(reset);
    mailLabel(status,"紧凑模式缩短邮件摘要和列表间距。正文大小可在阅读区单独调整。","Compact mode shortens previews and reduces spacing. Adjust message text size in the reading pane.");
    applyAppearance();
    return panel;
  }
  function profile() {
    const s = element("section", "ih-page"); s.id="ih-profile";
    s.innerHTML='<div class="ih-section-head"><div><h1>个人中心</h1><p class="ih-section-copy">管理你的登录安全、用量和邮件共享链接。</p></div></div><div class="ih-profile-grid"><section class="ih-card"><h2>账户信息</h2><p id="ih-profile-identity">正在读取…</p><div id="ih-profile-quota" class="ih-quota"></div><button id="ih-recovery" class="ih-button ih-button-quiet" type="button">重新生成恢复码</button></section><form id="ih-password-form" class="ih-card"><h2>修改密码</h2><label class="ih-field-label">当前密码<input name="currentPassword" type="password" required></label><label class="ih-field-label">新密码<input name="newPassword" type="password" minlength="12" required></label><div class="ih-section-actions"><button class="ih-button" type="submit">更新密码</button><button class="ih-button ih-button-quiet" type="button" id="ih-logout-all">退出全部设备</button></div></form></div><section class="ih-card"><div class="ih-section-head"><div><h2>我的共享链接</h2><p class="ih-section-copy">已撤销或过期链接不会再公开邮件内容。</p></div></div><div id="ih-shares" class="ih-simple-list"></div></section>';
    const captions={"个人中心":"Profile","管理你的登录安全、用量和邮件共享链接。":"Manage sign-in security, quotas and shared mail links.","账户信息":"Account information","重新生成恢复码":"Regenerate recovery codes","修改密码":"Change password","更新密码":"Update password","退出全部设备":"Sign out all devices","我的共享链接":"My shared links","已撤销或过期链接不会再公开邮件内容。":"Revoked and expired links no longer expose message content."};
    for(const node of s.querySelectorAll("h1,h2,.ih-section-copy,button"))mailLabel(node,node.textContent,captions[node.textContent]);
    for(const [name,title] of [["currentPassword","Current password"],["newPassword","New password"]]){
      const label=s.querySelector("[name="+name+"]").parentElement;
      mailLabel(label,label.firstChild.nodeValue,title,"first");
    }
    const identity=s.querySelector("#ih-profile-identity");
    mailLabel(identity,"正在读取…","Loading…");
    const manage=element("button","ih-button ih-button-quiet","管理签名与模板");
    mailLabel(manage,manage.textContent,"Manage signatures and templates");
    manage.type="button";manage.onclick=()=>manageTemplates();
    const recovery=s.querySelector("#ih-recovery");
    recovery.after(manage);
    recovery.onclick=async()=>{
      recovery.disabled=true;
      try{
        const {enabled}=await request("/api/auth/totp",{cache:"no-store"});
        if(!recovery.isConnected)return;
        const proof=await confirmPassword(uiText("重新生成恢复码","Regenerate recovery codes"),uiText("确认后原有恢复码全部失效，新的 8 个恢复码只显示一次。此操作不会退出其他设备。","All old codes will stop working. The 8 new codes are shown only once. Other devices will stay signed in."),uiText("确认生成","Generate codes"),enabled===true);
        if(!proof||!recovery.isConnected)return;
        const result=await request("/api/auth/recovery/regenerate",{method:"POST",body:JSON.stringify(enabled?proof:{currentPassword:proof})});
        if(!recovery.isConnected)return;
        displayRecoveryCodes(result.recoveryCodes);
        renderRecoveryNotice();
      }catch(error){if(recovery.isConnected)toastError(error);}
      finally{recovery.disabled=false;}
    };
    // Password change moves into a dialog; the form node (and its id)
    // is preserved inside it. Failure keeps the dialog open with the error.
    const passwordForm=s.querySelector("#ih-password-form");
    const passwordCard=element("section","ih-card");
    const passwordTitle=passwordForm.querySelector("h2");
    const openPassword=element("button","ih-button","修改密码");
    openPassword.type="button";
    mailLabel(openPassword,"修改密码","Change password");
    const logoutAll=passwordForm.querySelector("#ih-logout-all");
    const passwordActions=element("div","ih-section-actions");
    passwordActions.append(openPassword,logoutAll);
    passwordCard.append(passwordTitle,passwordActions);
    passwordForm.replaceWith(passwordCard);
    passwordForm.classList.remove("ih-card");
    passwordForm.classList.add("ih-dialog-card");
    const passwordHead=element("div","ih-dialog-head");
    const passwordDialogTitle=element("h2","","修改密码");
    mailLabel(passwordDialogTitle,"修改密码","Change password");
    const passwordClose=element("button","ih-dialog-close","×");
    passwordClose.type="button";
    passwordClose.setAttribute("aria-label",uiText("关闭","Close"));
    passwordHead.append(passwordDialogTitle,passwordClose);
    const passwordStatus=element("p","ih-muted");
    passwordStatus.setAttribute("role","status");
    passwordForm.prepend(passwordHead);
    passwordForm.append(passwordStatus);
    const passwordDialog=element("dialog","ih-dialog");
    passwordDialog.id="ih-password-dialog";
    passwordDialog.append(passwordForm);
    s.append(passwordDialog);
    openPassword.onclick=()=>{passwordStatus.textContent="";passwordDialog.showModal();passwordForm.querySelector("[name=currentPassword]")?.focus();};
    passwordClose.onclick=()=>passwordDialog.close();
    s.querySelector(".ih-profile-grid").after(foldCard(appearancePanel()),foldCard(installPanel()),totpPanel(),foldCard(devicePanel()));
    if(currentUser?.role==='user'){const danger=element('button','ih-button ih-button-danger','永久删除我的账户');mailLabel(danger,danger.textContent,"Permanently delete my account");danger.id='ih-delete-account';danger.type='button';const dangerCard=element('section','ih-card ih-danger-zone');const dangerTitle=element('h2','','危险操作');mailLabel(dangerTitle,'危险操作','Danger zone');dangerCard.append(dangerTitle,danger);s.append(foldCard(dangerCard));danger.onclick=async()=>{const currentPassword=await confirmPassword(uiText("注销账户","Delete account"),uiText("将永久删除 InboxHarbor 账户及本站数据。","Permanently delete your account and data on this site."),uiText("继续注销","Continue deletion"));if(!currentPassword)return;if(!confirmAction(uiText('你的 InboxHarbor 账户、本站邮件归档、通知和共享链接将被永久删除。Gmail / Microsoft 等原邮箱账户、邮件及标签不受影响。',"This permanently deletes your account, local mail archive, notifications and shared links. Your original mail accounts, messages and labels are unaffected.")))return;try{await request('/api/auth/me',{method:'DELETE',body:JSON.stringify({currentPassword})});lock();}catch(error){toastError(error);}};}s.querySelector('#ih-password-form').onsubmit=async e=>{e.preventDefault();const form=e.currentTarget;try{await request('/api/auth/change-password',{method:'POST',body:JSON.stringify(Object.fromEntries(new FormData(form)))});passwordDialog.close();toast(uiText('密码已更新，请重新登录',"Password updated. Sign in again."),"success");lock();}catch(error){passwordStatus.textContent=error.message;toastError(error);}};
    s.querySelector('#ih-logout-all').onclick=async()=>{if(!confirmAction(uiText('退出全部设备后，所有登录会话都会失效，需要重新登录。继续？',"Sign out all devices? Every session will end and you will need to sign in again.")))return;await request('/api/auth/logout-all',{method:'POST'});lock();}; return s;
  }
    const adminWords={
    "管理后台":"Administration","仅展示必要的成员、邀请与实例审计信息。":"Review members, invitations and site audit events.",
    "成员":"Members","管理员":"Admin","创建邀请":"Create invitation","生成邀请链接":"Create invitation link",
    "公开注册":"Public registration","关闭时仅可通过邀请创建成员。":"When disabled, joining requires an invitation.","允许公开注册":"Allow public registration","审计日志":"Audit log",
    "加载配额组":"Load quota groups","用户组配额":"Group quotas","组名":"Group name","每人邮箱上限":"Mail accounts per member","每人通知渠道上限":"Notification channels per member",
    "移除组":"Remove group","新增配额组":"Add quota group","保存配额组":"Save quota groups",
    "审计类别":"Audit category","全部操作":"All actions","登录与安全":"Sign-in and security","成员与邀请":"Members and invitations","站点与运维":"Site operations","邮箱与通知":"Mail and notifications",
    "审计时间":"Audit period","全部时间":"All time","最近 24 小时":"Last 24 hours","最近 7 天":"Last 7 days","最近 30 天":"Last 30 days",
    "审计操作者":"Audit actor","所有操作者":"All actors","查询审计":"Search audit log","重置查询":"Reset filters","加载更早记录":"Load earlier events",
    "启用":"Enable","停用":"Disable","删除":"Delete","撤销":"Revoke"
  };
  function adminLabel(node){
    const zh=node.textContent;
    if(Object.hasOwn(adminWords,zh))mailLabel(node,zh,adminWords[zh]);
  }
  function memberRoles(select){
    for(const opt of select.options)mailLabel(opt,opt.textContent,opt.value==="admin"?"Admin":"Member");
  }
  function groupOption(option,name){
    mailLabel(option,name||"未命名组",name||"Unnamed group");
  }
  function quotaGroups(){
    const section=element("section","ih-card");
    section.id="ih-quota-groups";
    const body=element("div"), status=element("p","ih-muted");
    status.setAttribute("role","status");
    const reload=element("button","ih-button ih-button-quiet","加载配额组");
    section.append(element("h2","","用户组配额"),element("p","ih-section-copy","每人可加入一个组。每人独立限额，个人和组取较小值，空白不限，0 禁止新增。降低上限保留已有数据。移出组后只受个人配额限制。"),reload,status,body);
    adminLabel(section.firstChild);adminLabel(reload);
    mailLabel(section.children[1],section.children[1].textContent,"One group per member. The lower of the personal and group limits applies to each member. Blank means unlimited, 0 prevents additions. Lower limits keep existing data. Removing membership restores personal limits.");
    const url="/api/v1/quota-groups";
    let data;
    function draw(){
      body.replaceChildren();
      const form=element("form");
      for(const [i,g] of data.groups.entries()){
        const row=element("div","ih-board-row");
        for(const [key,title] of [["name","组名"],["accounts","每人邮箱上限"],["notifications","每人通知渠道上限"]]){
          const label=element("label","ih-field-label",title);
          const field=element("input");
          field.value=g[key]??"";
          if(key==="name"){
            field.required=true;field.maxLength=40;
          }else{
            field.type="number";field.min=0;field.max=100000;field.placeholder="不限";
            mailLabel(field,"不限","Unlimited","placeholder");
          }
          field.oninput=()=>{
            g[key]=key==="name"?field.value:field.value===""?null:Number(field.value);
            if(key==="name")for(const select of form.querySelectorAll("select"))groupOption(select.options[i+1],field.value);
          };
          label.append(field);row.append(label);
          mailLabel(label,title,adminWords[title],"first");
        }
        const remove=element("button","ih-button ih-button-quiet","移除组");
      adminLabel(remove);
        remove.type="button";
        remove.onclick=()=>{
          if(g.members.length&&!confirmAction(uiText("移除组后成员将恢复个人配额，确定继续？","Remove this group and restore personal limits for its members?")))return;
          data.groups.splice(i,1);draw();mailLabel(status,"修改尚未保存","Unsaved changes");
        };
        row.append(remove);form.append(row);
      }
      const add=element("button","ih-button ih-button-quiet","新增配额组");
      adminLabel(add);
      add.type="button";
      add.disabled=data.groups.length>=100;
      add.onclick=()=>{
        data.groups.push({name:"",accounts:null,notifications:null,members:[]});
        draw();mailLabel(status,"修改尚未保存","Unsaved changes");
        body.querySelector("form").querySelectorAll("input")[3*(data.groups.length-1)].focus();
      };
      form.append(add);
      const users=element("div","ih-board-row");
      for(const user of data.users){
        const label=element("label","ih-field-label",user.email);
        label.style.overflowWrap="anywhere";
        const select=element("select");
        select.setAttribute("aria-label",user.email+" 的配额组");
        select.append(new Option("未分组",""));
        mailLabel(select,user.email+" 的配额组","Quota group for "+user.email,"aria-label");mailLabel(select.options[0],"未分组","Ungrouped");
        for(const [i,g] of data.groups.entries()){
          select.append(new Option(g.name||"未命名组",String(i)));
          groupOption(select.lastChild,g.name);
          if(g.members.includes(user.id))select.value=String(i);
        }
        select.onchange=()=>{
          for(const g of data.groups)g.members=g.members.filter(id=>id!==user.id);
          if(select.value!=="")data.groups[Number(select.value)].members.push(user.id);
        };
        label.append(select);users.append(label);
      }
      const save=element("button","ih-button","保存配额组");
      adminLabel(save);
      save.type="submit";
      form.oninput=()=>{mailLabel(status,"修改尚未保存","Unsaved changes");};
      form.onsubmit=e=>{e.preventDefault();sync(true);};
      form.append(users,save);body.append(form);
    }
    async function sync(write){
      reload.disabled=true;body.inert=true;
      mailLabel(status,write?"正在保存…":"正在加载…",write?"Saving…":"Loading…");
      try{
        const result=await request(url,write?{method:"PUT",body:JSON.stringify({revision:data.revision,groups:data.groups})}:{cache:"no-store"});
        if(!section.isConnected)return;
        data=write?{...result,users:data.users}:result;
        draw();mailLabel(reload,"重新加载配额组","Reload quota groups");
        mailLabel(status,write?"配额组已保存，立即生效":"已加载，重新加载会放弃未保存的修改",write?"Quota groups saved and active":"Loaded. Reloading discards unsaved changes.");
      }catch(error){mailLabel(status,error.message||"操作失败",error.message||"Operation failed");}
      finally{reload.disabled=false;body.inert=false;}
    }
    reload.onclick=()=>sync(false);
    return section;
  }
  function auditPanel(box){
    const tools=element("div","ih-board-row");
    const list=element("div","ih-simple-list");
    const status=element("p","ih-muted");
    status.setAttribute("role","status");
    function select(name,choices){
      const control=element("select");
      control.setAttribute("aria-label",name);
      control.style.maxWidth="100%";
      for(const [id,label] of choices)control.append(new Option(label,id));
      mailLabel(control,name,adminWords[name],"aria-label");Array.from(control.options).forEach(adminLabel);
      tools.append(control);
      return control;
    }
    const category=select("审计类别",[["","全部操作"],["security","登录与安全"],["members","成员与邀请"],["system","站点与运维"],["mailbox","邮箱与通知"]]);
    const period=select("审计时间",[["","全部时间"],["1","最近 24 小时"],["7","最近 7 天"],["30","最近 30 天"]]);
    const actor=select("审计操作者",[["","所有操作者"]]);
    const action=element("input");
    action.placeholder="事件代码，如 login.success";
    action.setAttribute("aria-label","审计事件代码");action.maxLength=100;action.style.maxWidth="100%";
    mailLabel(action,action.placeholder,"Event code, e.g. login.success","placeholder");mailLabel(action,"审计事件代码","Audit event code","aria-label");
    const refresh=element("button","ih-button","查询审计");
      adminLabel(refresh);
    const clear=element("button","ih-button ih-button-quiet","重置查询");
      adminLabel(clear);
    const more=element("button","ih-button ih-button-quiet","加载更早记录");
      adminLabel(more);
    more.hidden=true;
    tools.append(action,refresh,clear);
    box.append(tools,status,list,more);
    let seq=0,next=null,filter;
    const labels={"login.success":"登录成功","totp.enable":"启用双重验证","totp.disable":"关闭双重验证",
      "totp.recovered":"恢复后解除绑定","recovery.used":"使用恢复码","recovery.regenerated":"重新生成恢复码",
      "accounts.exported":"导出邮箱资料","password.changed":"修改密码","session.revoked":"撤销登录","session.others_revoked":"退出其他设备",
      "user.deleted":"删除成员","user.self_deleted":"自行注销","user.update":"更新成员","invite.create":"创建邀请",
      "invite.accept":"接受邀请","invite.revoke":"撤销邀请","notification.delivery.failed":"通知投递失败"};
    const eventsEn={"login.success":"Signed in","totp.enable":"Two-factor authentication enabled","totp.disable":"Two-factor authentication disabled","totp.recovered":"Authenticator removed after recovery","recovery.used":"Recovery code used","recovery.regenerated":"Recovery codes regenerated","accounts.exported":"Mail profiles exported","password.changed":"Password changed","session.revoked":"Session revoked","session.others_revoked":"Other devices signed out","user.deleted":"Member deleted","user.self_deleted":"Account deleted by user","user.update":"Member updated","invite.create":"Invitation created","invite.accept":"Invitation accepted","invite.revoke":"Invitation revoked","notification.delivery.failed":"Notification delivery failed"};
    async function fetchPage(append=false){
      const ticket=++seq;
      if(!append){
        list.replaceChildren();next=null;
        filter=new URLSearchParams({limit:"25"});
        if(category.value)filter.set("category",category.value);
        if(actor.value)filter.set("actor",actor.value);
        if(action.value.trim())filter.set("action",action.value.trim());
        if(period.value)filter.set("since",new Date(Date.now()-Number(period.value)*86400000).toISOString());
      }
      const query=new URLSearchParams(filter);
      if(next)query.set("before",next);
      more.hidden=true;mailLabel(status,"正在读取审计记录…","Loading audit events…");
      try{
        const data=await request("/api/auth/audit?"+query,{cache:"no-store"});
        if(ticket!==seq||!box.isConnected)return;
        for(const event of data.events){
          const row=element("div","ih-simple-row");
          const identity=event.actor_email||(event.actor_kind==="deleted"?"已删除用户":"系统或匿名操作");
          const text=element("div");
          text.style.cssText="min-width:0;overflow-wrap:anywhere";
          text.append(element("strong","",Object.hasOwn(labels,event.action)?labels[event.action]+" · "+event.action:event.action),
            element("div","ih-muted",fmtDateTime(event.created_at)+" · "+identity));
          if(Object.hasOwn(eventsEn,event.action))mailLabel(text.firstChild,text.firstChild.textContent,eventsEn[event.action]+" · "+event.action);
          if(!event.actor_email)mailLabel(text.lastChild,text.lastChild.textContent,fmtDateTime(event.created_at)+" · "+(event.actor_kind==="deleted"?"Deleted user":"System or anonymous action"));
          row.append(text);list.append(row);
        }
        next=data.next;
        mailLabel(status,list.childElementCount?"已显示 "+list.childElementCount+" 条"+(next?"":"，已到末尾"):"没有符合条件的审计记录",list.childElementCount?"Events shown: "+list.childElementCount+(next?"":" · End of results"):"No matching audit events");
      }catch(error){
        if(ticket!==seq)return;
        mailLabel(status,"审计读取失败，请重试。","Could not load audit events. Try again.");
      }finally{if(ticket===seq)more.hidden=!next;}
    }
    refresh.onclick=()=>fetchPage();
    more.onclick=()=>fetchPage(true);
    clear.onclick=()=>{category.value=period.value=actor.value=action.value="";fetchPage();};
    for(const control of [category,period,actor])control.onchange=()=>fetchPage();
    action.onkeydown=e=>{if(e.key==="Enter")fetchPage();};
    action.oninput=()=>{++seq;more.hidden=true;list.replaceChildren();mailLabel(status,"点击查询审计应用事件代码","Select Search audit log to apply the event code.");};
    box.addEventListener("audit-users",e=>{
      const selected=actor.value;
      actor.replaceChildren(new Option("所有操作者",""));
      adminLabel(actor.options[0]);
      for(const u of e.detail)actor.append(new Option(u.email,u.id));
      if(selected&&e.detail.some(u=>u.id===selected))actor.value=selected;
      else if(selected)fetchPage();
    });
    box.addEventListener("audit-open",()=>fetchPage());
  }
  function admin(){const s=element('section','ih-page');s.id='ih-admin';s.innerHTML='<div class="ih-section-head"><div><h1>管理后台</h1><p class="ih-section-copy">仅展示必要的成员、邀请与实例审计信息。</p></div></div><div class="ih-admin-grid"><section class="ih-card"><h2>成员</h2><div id="ih-users" class="ih-simple-list"></div></section><section class="ih-card"><h2>创建邀请</h2><form id="ih-invite-form"><label class="ih-field-label">邮箱（可留空）<input name="email" type="email" placeholder="member@example.com"></label><label class="ih-field-label">角色<select name="role"><option value="user">成员</option><option value="admin">管理员</option></select></label><label class="ih-field-label">有效期（小时）<input name="ttlHours" type="number" min="1" max="720" value="72"></label><button class="ih-button" type="submit">生成邀请链接</button></form><div id="ih-invite-result" class="ih-invite-result"></div><div id="ih-invites" class="ih-simple-list"></div></section></div><section class="ih-card ih-owner-only" id="ih-public-registration"><h2>公开注册</h2><p>关闭时仅可通过邀请创建成员。</p><label class="ih-switch"><input type="checkbox" id="ih-public-toggle" disabled><span class="ih-switch-track"></span><span class="ih-switch-label">允许公开注册</span></label></section><section class="ih-card"><h2>审计日志</h2><div id="ih-audit" class="ih-simple-list"></div></section>';
    s.querySelectorAll("h1,h2,p,.ih-switch-label,button").forEach(adminLabel);
    const invite=s.querySelector("#ih-invite-form");
    for(const [key,en] of [["email","Email (optional)"],["role","Role"],["ttlHours","Valid for (hours)"]]){
      const label=invite.elements[key].parentElement;
      mailLabel(label,label.firstChild.nodeValue,en,"first");
    }
    memberRoles(invite.elements.role);
    auditPanel(s.querySelector("#ih-audit"));
    foldCard(s.querySelector("#ih-audit").closest("section"));
    s.querySelector("#ih-audit").closest("details.ih-fold")?.addEventListener("toggle",e=>{if(e.target.open)s.querySelector("#ih-audit").dispatchEvent(new Event("audit-open"));});
    // Invitation creation moves into a dialog; result and list stay visible.
    const inviteCard=invite.closest("section");
    const openInvite=element("button","ih-button","创建邀请");
    openInvite.type="button";
    mailLabel(openInvite,"创建邀请","Create invitation");
    invite.replaceWith(openInvite);
    invite.classList.add("ih-dialog-card");
    const inviteHead=element("div","ih-dialog-head");
    const inviteTitle=element("h2","","创建邀请");
    mailLabel(inviteTitle,"创建邀请","Create invitation");
    const inviteClose=element("button","ih-dialog-close","×");
    inviteClose.type="button";
    inviteClose.setAttribute("aria-label",uiText("关闭","Close"));
    inviteHead.append(inviteTitle,inviteClose);
    const inviteStatus=element("p","ih-muted");
    inviteStatus.setAttribute("role","status");
    invite.prepend(inviteHead);
    invite.append(inviteStatus);
    const inviteDialog=element("dialog","ih-dialog");
    inviteDialog.id="ih-invite-dialog";
    inviteDialog.append(invite);
    s.append(inviteDialog);
    openInvite.onclick=()=>{inviteStatus.textContent="";inviteDialog.showModal();};
    inviteClose.onclick=()=>inviteDialog.close();
    if(currentUser?.role==='owner')s.append(...[featurePanel(),quotaGroups(),versionPanel(),diagnosticsPanel(),backupPanel(),davPanel(),syncPanel(),retentionPanel(),pushSettings(),imapSettings(),brandingSettings(),legalSettings(),helpSettings()].map(panel=>foldCard(panel)),Object.assign(element("section","ih-card"),{id:"ih-notice-editor"}));return s;}
  function brandingSettings() {
    const section = element("section", "ih-card ih-branding-settings");
    section.append(element("h2", "", "站点品牌"), element("p", "ih-section-copy", "站点名称会显示在登录页、侧边栏和浏览器标题中。名称支持 1–60 个 Unicode 字符；留空恢复默认名称。"));
    const nameLabel = element("label", "ih-field-label", "站点名称");
    const nameInput = document.createElement("input"); nameInput.id = "ih-site-name"; nameInput.maxLength = 120; nameInput.value = branding.siteName || "InboxHarbor"; nameInput.setAttribute("aria-label", "站点名称");
    nameLabel.append(nameInput);
    const nameStatus = element("p", "ih-section-copy"); nameStatus.setAttribute("role", "status");
    const nameActions = element("div", "ih-section-actions");
    const nameSave = element("button", "ih-button", "保存站点名称"); nameSave.type = "button";
    const nameReset = element("button", "ih-button ih-button-quiet", "恢复默认名称"); nameReset.type = "button";
    mailLabel(section.firstChild,"站点品牌","Site branding");
    mailLabel(section.children[1],section.children[1].textContent,"The site name appears on the sign-in page, sidebar and browser tab. Use 1–60 Unicode characters. Leave blank to restore the default.");
    mailLabel(nameLabel,"站点名称","Site name","first");
    mailLabel(nameInput,"站点名称","Site name","aria-label");
    mailLabel(nameSave,nameSave.textContent,"Save site name");
    mailLabel(nameReset,nameReset.textContent,"Restore default name");
    const validSiteName = (value) => { const trimmed = String(value ?? "").trim(); return trimmed === "" || ([...trimmed].length <= 60 && !/[\u0000-\u001F\u007F]/.test(trimmed)); };
    nameInput.oninput = () => { if (!validSiteName(nameInput.value)) { mailLabel(nameStatus,"站点名称最多 60 个 Unicode 字符，且不能包含控制字符。","Use no more than 60 Unicode characters without control characters."); nameSave.disabled = true; } else { mailLabel(nameStatus,"",""); nameSave.disabled = false; } };
    async function persistName(value,undo=false) {
      if (!validSiteName(value)) { mailLabel(nameStatus,"站点名称最多 60 个 Unicode 字符，且不能包含控制字符。","Use no more than 60 Unicode characters without control characters."); return; }
      nameInput.disabled = nameSave.disabled = true; nameReset.disabled = true; lockField("siteName",true);
      try {
        const result = await request("/api/v1/branding", { method:"PUT", body:JSON.stringify(payload("siteName",value,undo)) });
        if(!section.isConnected)return;
        update("siteName",result);
        branding = { ...branding, siteName:result.siteName };
        nameInput.value = branding.siteName || "InboxHarbor"; applyBranding(); mailLabel(nameStatus,"站点名称已更新。","Site name updated.");
      } catch (error) { mailLabel(nameStatus,error.message,error.message); }
      finally { nameInput.disabled = false; nameSave.disabled = !validSiteName(nameInput.value); nameReset.disabled = false; lockField("siteName",false); }
    }
    nameSave.onclick = () => persistName(nameInput.value);
    nameReset.onclick = () => persistName("");
    nameActions.append(nameSave, nameReset);
    const preview = element("div", "ih-logo-preview"); preview.append(brandMark());
    const logoLabel = element("label", "ih-field-label", "上传 Logo");
    const input = document.createElement("input"); input.type = "file"; input.accept = "image/png,image/jpeg,image/webp"; input.id = "ih-logo-upload";
    logoLabel.htmlFor = input.id; logoLabel.append(input);
    const status = element("p", "ih-section-copy"); status.setAttribute("role", "status");
    const actions = element("div", "ih-section-actions");
    const save = element("button", "ih-button", "保存 Logo"); save.type = "button"; save.disabled = true;
    const reset = element("button", "ih-button ih-button-quiet", "恢复默认 Logo"); reset.type = "button";
    mailLabel(logoLabel,"上传 Logo","Upload logo","first");
    mailLabel(save,"保存 Logo","Save logo");
    mailLabel(reset,"恢复默认 Logo","Restore default logo");
    let candidate = branding.logoDataUrl, reading = 0;
    function showPreview(value) {
      preview.replaceChildren();
      if (value) { const image = document.createElement("img"); image.src = value; image.alt = (branding.siteName || "InboxHarbor") + " Logo"; preview.append(image); }
      else preview.append(brandMark());
    }
    input.onchange = async () => {
      const version = ++reading, file = input.files[0]; save.disabled = true;
      if (!file) return;
      if (!["image/png","image/jpeg","image/webp"].includes(file.type) || file.size > 128 * 1024) { mailLabel(status,"请选择不超过 128 KB 的 PNG、JPEG 或 WebP 图片。","Choose a PNG, JPEG or WebP image up to 128 KB."); input.value = ""; return; }
      try {
        const value = await new Promise((resolve,reject) => { const reader = new FileReader(); reader.onload=()=>resolve(reader.result); reader.onerror=reject; reader.readAsDataURL(file); });
        const image = new Image(); image.src = value; await image.decode();
        if (version !== reading) return;
        candidate = value; showPreview(candidate); save.disabled = false; mailLabel(status,"预览已更新，点击保存后全站生效。","Preview updated. Save to apply site-wide.");
      } catch { if (version === reading) mailLabel(status,"图片无法读取，请选择有效图片。","Could not read the image. Choose a valid image."); }
    };
    async function persistLogo(value,undo=false) {
      ++reading; save.disabled = true; reset.disabled = true; input.disabled = true; lockField("logoDataUrl",true);
      try {
        const result = await request("/api/v1/branding", {method:"PUT",body:JSON.stringify(payload("logoDataUrl",value,undo))});
        if(!section.isConnected)return;
        update("logoDataUrl",result);
        branding = { ...branding, logoDataUrl:result.logoDataUrl }; candidate = branding.logoDataUrl || ""; showPreview(candidate); refreshBrandMarks(); applyBranding(); input.value = "";
        mailLabel(status,result.logoDataUrl ? "Logo 已保存，登录页和侧边栏已同步更新。" : "已恢复默认 IH 标志。",result.logoDataUrl?"Logo saved. Sign-in page and sidebar updated.":"Default IH logo restored.");
      } catch (error) { statusError(status,error); save.disabled = !candidate || candidate===branding.logoDataUrl; }
      finally { reset.disabled = false; input.disabled = false; lockField("logoDataUrl",false); }
    }
    save.onclick = () => persistLogo(candidate); reset.onclick = () => persistLogo("");
    actions.append(save,reset);
    const controls={};
    function tools(k,bar,zh,en){
      const info=element("p","ih-muted");
      const undo=mailLabel(element("button","ih-button ih-button-quiet"),"撤销"+zh,"Undo "+en);
      const reload=mailLabel(element("button","ih-button ih-button-quiet"),"重新读取"+zh,"Reload "+en);
      bar.append(undo,reload);
      controls[k]={info,undo,reload};
      undo.onclick=()=>{
        if(!confirmAction(uiText("恢复上次保存前的"+zh+"？当前草稿将被替换。","Restore the previous "+en+" and discard current edits?")))return;
        if(k==="siteName")persistName("",true);else persistLogo("",true);
      };
      reload.onclick=()=>{
        if(confirmAction(uiText("重新读取将替换此项未保存的内容，继续？","Reload and discard unsaved changes to this field?")))readFields([k]);
      };
      return info;
    }
    function payload(k,value,undo){
      return {...(undo?{undo:k}:{[k]:value}),revisions:{[k]:controls[k].meta.revision}};
    }
    function lockField(k,busy){
      const c=controls[k];
      c.reload.disabled=busy;c.undo.disabled=busy||!c.meta?.canUndo;
      if(busy||!c.meta)for(const n of k==="siteName"?[nameInput,nameSave,nameReset]:[input,save,reset])n.disabled=true;
    }
    function update(k,result){
      const c=controls[k],meta=result.fields[k];
      c.meta=meta;
      const time=meta.updatedAt?" · "+fmtDateTime(meta.updatedAt):"";
      const defaults=k==="siteName"?"InboxHarbor":"IH";
      mailLabel(c.info,(meta.configured?"后台设置":"系统默认")+" · 默认 "+defaults+" · 保存后立即生效"+time,
        (meta.configured?"Configured":"Default")+" · Default "+defaults+" · Applies immediately"+time);
    }
    async function readFields(keys){
      if(keys.includes("logoDataUrl"))++reading;
      for(const k of keys)lockField(k,true);
      try{
        const result=await request("/api/v1/branding");
        if(!section.isConnected)return;
        for(const k of keys){
          update(k,result);branding[k]=result[k];
          if(k==="siteName"){
            nameInput.value=result.siteName;nameInput.disabled=nameSave.disabled=nameReset.disabled=false;
            mailLabel(nameStatus,"","");
          }else{
            candidate=result.logoDataUrl;input.value="";input.disabled=reset.disabled=false;save.disabled=true;
            showPreview(candidate);refreshBrandMarks();mailLabel(status,"","");
          }
        }
        applyBranding();
      }catch{
        for(const k of keys){
          controls[k].meta=null;
          mailLabel(controls[k].info,"读取失败，请重新读取。","Could not load. Retry with Reload.");
        }
      }finally{for(const k of keys)lockField(k,false);}
    }
    const nameInfo=tools("siteName",nameActions,"名称","name"),logoInfo=tools("logoDataUrl",actions,"Logo","logo");
    section.append(nameLabel,nameInfo,nameActions,nameStatus,preview,logoLabel,logoInfo,actions,status);
    readFields(["siteName","logoDataUrl"]);
    return section;
  }
  async function loadUserAreas(){
    const profileIdentity=document.getElementById("ih-profile-identity");
    if(profileIdentity){
      const user=currentUser;
      const identity=user.email+" · "+user.role;
      mailLabel(profileIdentity,identity,identity);
      const quota=await request("/api/auth/users/"+encodeURIComponent(user.id)+"/quota").catch(()=>({quota:null}));
      if(!profileIdentity.isConnected||currentUser?.id!==user.id)return;
      const q=quota.quota;
      const node=document.getElementById("ih-profile-quota");
      if(!q)mailLabel(node,"暂时无法读取配额","Quotas unavailable");
      else mailLabel(node,"邮箱账户："+(q.mail_account_limit??"未限制")+" · 通知渠道："+(q.notification_limit??"未限制"),
        "Mail accounts: "+(q.mail_account_limit??"Unlimited")+" · Notification channels: "+(q.notification_limit??"Unlimited"));
      refreshShares();
    }
    if(!(currentUser.role==='owner'||currentUser.role==='admin'))return;
    const [users,invites]=await Promise.all([request('/api/auth/users'),request('/api/auth/invitations')]);const userBox=document.getElementById('ih-users');if(!userBox)return;userBox.replaceChildren();users.users.forEach(user=>{const row=element('div','ih-simple-row');row.append(element('span','',`${user.email} · ${user.role} · ${user.enabled?'启用':'已停用'}`));mailLabel(row.firstChild,row.firstChild.textContent,user.email+" · "+user.role+" · "+(user.enabled?"Enabled":"Disabled"));
      if(user.role!=='owner'){const toggle=element('button','ih-button ih-button-quiet',user.enabled?'停用':'启用');adminLabel(toggle);toggle.onclick=async()=>{await request(`/api/auth/users/${user.id}`,{method:'PATCH',body:JSON.stringify({enabled:!user.enabled})});loadUserAreas();};row.append(toggle);if(currentUser.role==='owner'){const role=element('select');role.append(new Option('成员','user'),new Option('管理员','admin'));memberRoles(role);mailLabel(role,user.email+" 的角色","Role for "+user.email,"aria-label");role.value=user.role;role.onchange=async()=>{await request(`/api/auth/users/${user.id}`,{method:'PATCH',body:JSON.stringify({role:role.value})});loadUserAreas();};const erase=element('button','ih-button ih-button-danger','删除');adminLabel(erase);erase.onclick=async()=>{const currentPassword=await confirmPassword(uiText("删除成员","Delete member"),uiText(`将永久删除 ${user.email} 及其站内数据。请输入 Owner 密码。`,"Permanently delete "+user.email+" and their site data. Enter the owner password."),uiText("继续删除","Continue deletion"));if(!currentPassword||!confirmAction(uiText(`永久删除 ${user.email} 及其全部数据？`,"Permanently delete "+user.email+" and all their data?")))return;try{await request(`/api/auth/users/${user.id}`,{method:'DELETE',body:JSON.stringify({currentPassword})});loadUserAreas();}catch(error){toastError(error);}};row.append(role,erase);}}userBox.append(row);});
    const inviteBox=document.getElementById('ih-invites');inviteBox.replaceChildren();invites.invitations.forEach(invite=>{const row=element('div','ih-simple-row');row.append(element('span','',`${invite.email||'通用邀请'} · ${invite.role} · ${invite.accepted_at?'已接受':invite.revoked_at?'已撤销':'有效'}`));mailLabel(row.firstChild,row.firstChild.textContent,(invite.email||"Open invitation")+" · "+invite.role+" · "+(invite.accepted_at?"Accepted":invite.revoked_at?"Revoked":"Active"));
      if(!invite.accepted_at&&!invite.revoked_at){const cancel=element('button','ih-button ih-button-quiet','撤销');adminLabel(cancel);cancel.onclick=async()=>{await request(`/api/auth/invitations/${invite.id}`,{method:'DELETE'});loadUserAreas();};row.append(cancel);}inviteBox.append(row);});
    const form=document.getElementById('ih-invite-form');form.onsubmit=async e=>{e.preventDefault();try{const values=Object.fromEntries(new FormData(form));const out=await request('/api/auth/invitations',{method:'POST',body:JSON.stringify(values)});const url=`${location.origin}${location.pathname}?invite=${encodeURIComponent(out.token)}`;const result=document.getElementById('ih-invite-result');result.textContent=url;document.getElementById('ih-invite-dialog')?.close();try{await navigator.clipboard?.writeText(url);}catch{}loadUserAreas();}catch(error){const status=form.querySelector('[role=status]');if(status)status.textContent=error.message;toastError(error);}};
    document.getElementById("ih-audit")?.dispatchEvent(new CustomEvent("audit-users",{detail:users.users}));
    const publicBlock=document.getElementById('ih-public-registration');
    if(currentUser.role!=='owner')publicBlock?.remove();
    else if(publicBlock&&!publicBlock.dataset.bound)bindRegistration(publicBlock);
  }
  function bindRegistration(panel){
    panel.dataset.bound="1";
    const path="/api/auth/settings/public-registration",epoch=sessionEpoch;
    const toggle=panel.querySelector("#ih-public-toggle"),bar=element("div","ih-org-bar");
    const summary=element("p","ih-muted"),status=element("p","ih-muted");
    status.setAttribute("role","status");
    const button=(zh,en)=>mailLabel(element("button","ih-button ih-button-quiet"),zh,en);
    const reset=button("恢复默认关闭","Reset to off"),undo=button("撤销注册设置","Undo registration change"),reload=button("重新读取注册设置","Reload registration");
    bar.append(reset,undo,reload);panel.append(summary,bar,status);
    let state,busy=false;
    const active=()=>panel.isConnected&&epoch===sessionEpoch&&currentUser?.role==="owner";
    function render(data){
      state=data;
      toggle.checked=data.enabled;
      authConfig.allowPublicRegistration=data.enabled;
      const time=data.updatedAt?" · "+fmtDateTime(data.updatedAt):"";
      mailLabel(summary,(data.configured?"后台设置":"系统默认")+" · 当前"+(data.enabled?"开启":"关闭")+" · 默认关闭 · 立即生效，无需重启"+time,
        (data.configured?"Configured":"Default")+" · "+(data.enabled?"On":"Off")+" · Off by default · Applies immediately without restart"+time);
    }
    async function sync(action="read"){
      if(busy||!active())return;
      const read=action==="read";
      const enabled=read?null:action==="undo"?state.previous:action==="reset"?false:toggle.checked;
      if(!read&&enabled&&!confirmAction(uiText("开启公开注册后，任何访问者都能自行创建账号。确定开启？","Anyone visiting this site will be able to create an account. Enable public registration?"))){
        toggle.checked=state.enabled;return;
      }
      busy=true;
      for(const node of [toggle,reset,undo,reload])node.disabled=true;
      mailLabel(status,"处理中…","Working…");
      try{
        const data=await request(path,read?{}:{method:"PUT",body:JSON.stringify({action,enabled,revision:state.revision})});
        if(!active())return;
        render(data);
        mailLabel(status,read?"":"已保存",read?"":"Saved");
      }catch(error){
        if(!active())return;
        if(state)toggle.checked=state.enabled;
        state=null;
        mailLabel(summary,"当前状态待核实","Current status unknown");
        const conflict=error.responseCode==="REGISTRATION_CONFLICT";
        mailLabel(status,conflict?"设置已变化，本次未覆盖。请重新读取注册设置。":"无法确认当前设置，请重新读取注册设置。",
          conflict?"Settings changed. Nothing overwritten. Reload registration.":"Could not verify settings. Reload registration.");
      }finally{
        busy=false;reload.disabled=false;
        toggle.disabled=!state;reset.disabled=!state?.enabled;undo.disabled=typeof state?.previous!=="boolean";
      }
    }
    toggle.onchange=()=>sync("save");reset.onclick=()=>sync("reset");undo.onclick=()=>sync("undo");reload.onclick=()=>sync();sync();
  }
  function connectors() {
    const s = element("section", "ih-page");
    s.id = "ih-connectors";
    s.innerHTML = `
      <div class="ih-section-head"><div><h1>连接器设置</h1><p class="ih-section-copy">每个平台只配置一次应用，之后可以逐个授权任意多个邮箱。</p></div></div>
      <div class="ih-connector-status" id="cx-summary" aria-live="polite"></div>
      <div class="ih-connector-layout">
        <form class="ih-connector-form" id="cx-form">
          <section class="ih-setup-block">
            <div class="ih-setup-heading"><span>1</span><div><h2>外部访问地址</h2><p>填写浏览器访问 InboxHarbor 的完整地址，用于生成 Google 回调地址。</p></div></div>
            <label class="ih-field-label">PUBLIC_BASE_URL<input id="cx-base" placeholder="https://mail.example.com" autocomplete="url"><small>格式：必须包含 https://；公网地址不能带路径或参数。</small></label>
            <div class="ih-copy-field"><code id="cx-callback">保存地址后自动生成</code><button type="button" id="cx-copy" class="ih-button ih-button-quiet">复制回调地址</button></div><p class="ih-callback-note">此地址只需复制到 Google 控制台的 Authorized redirect URIs，请勿直接在浏览器打开；直接打开显示“这里是 Google OAuth 回调地址，不是登录页面”属于正常现象。</p>
          </section>
          <section class="ih-setup-block">
            <div class="ih-setup-heading"><span>2</span><div><h2>Microsoft 邮箱</h2><p>一个应用配置可供所有 Outlook、Hotmail 与 Microsoft 365 邮箱分别授权。</p></div></div>
            <label class="ih-field-label">Application (client) ID<input id="cx-ms" placeholder="00001111-aaaa-2222-bbbb-3333cccc4444" autocomplete="off"><small>格式：36 位 UUID，只填写“应用程序(客户端) ID”，不需要 Client Secret。</small></label>
            <details class="ih-tutorial" id="microsoft-long-term-guide"><summary>Microsoft 新手配置教程（展开逐步操作）</summary>
<p><span lang="zh-CN"><b>长期使用目标：</b>一次交互授权后，由收件港通过离线访问刷新令牌并持续同步。微软没有 Google 的 Testing / Production 发布开关，也不需要添加 Google 式测试用户。正确配置可以减少重复登录，但无法承诺永久免授权；企业登录频率与安全策略仍然有效。</span><span lang="en">Authorize each account once to allow background token refresh. Microsoft has no Google-style Testing or Production switch. Organizational policies can still require interactive sign-in.</span></p>
<ol>
<li><span lang="zh-CN"><b>准备管理应用的账号。</b>打开 <a href="https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade" target="_blank" rel="noopener noreferrer">Microsoft Entra 应用注册</a>并登录。若停在首页，依次进入“Microsoft Entra ID → 应用注册”；新版导航也可能显示“Entra ID → 应用注册”。若没有目录或没有注册权限，请让有权限的目录管理员创建应用；要授权的 Outlook/Hotmail 邮箱可以与管理应用的账号不同。<a href="https://learn.microsoft.com/zh-cn/entra/identity-platform/quickstart-register-app" target="_blank" rel="noopener noreferrer">官方：注册应用与前置条件</a></span><span lang="en">Open <a href="https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade" target="_blank" rel="noopener noreferrer">Microsoft Entra app registrations</a> and sign in. Go to Entra ID → App registrations. Ask a directory administrator to register the app if you lack permission. <a href="https://learn.microsoft.com/zh-cn/entra/identity-platform/quickstart-register-app" target="_blank" rel="noopener noreferrer">Registration prerequisites</a></span></li>
<li><span lang="zh-CN"><b>创建兼容当前收件港的应用。</b>点击“新注册”，名称填 <code>InboxHarbor</code>。支持的账户类型选择“任何组织目录中的账户和个人 Microsoft 账户”，以支持 Outlook/Hotmail/Live 与 Microsoft 365 工作或学校账号。当前收件港使用 <code>common</code> 登录端点；不要为此教程选择仅单个租户，否则需要另行适配程序端点。重定向 URI 留空，点击“注册”。已有应用先核对账户类型，无需每次更新重新创建。</span><span lang="en">Select New registration. Name the app InboxHarbor. Choose accounts in any organizational directory and personal Microsoft accounts to support Outlook, Hotmail, Live and Microsoft 365. This site uses the common endpoint. Leave Redirect URI blank and select Register. For an existing app, verify its account types.</span></li>
<li><span lang="zh-CN"><b>复制正确的 ID。</b>在应用“概述”复制“应用程序(客户端) ID / Application (client) ID”，这是类似 <code>00001111-aaaa-2222-bbbb-3333cccc4444</code> 的 UUID，粘贴到本页 Microsoft 输入框。不要复制对象 ID 或目录(租户) ID。</span><span lang="en">Under Overview, copy Application (client) ID into the Microsoft field here. Use the UUID, not the object ID or tenant ID.</span></li>
<li><span lang="zh-CN"><b>启用设备代码所需的公共客户端流。</b>在该应用左侧进入“管理 → 身份验证 / Authentication”，找到“高级设置 → 允许公共客户端流 / Allow public client flows”，选“是 / Yes”并保存。当前收件港使用设备代码授权，不需要创建 Client Secret，也无需设置 Web、SPA 或 Google 回调地址。<a href="https://learn.microsoft.com/zh-cn/entra/identity-platform/scenario-desktop-app-registration" target="_blank" rel="noopener noreferrer">官方：公共客户端与设备代码配置</a></span><span lang="en">Under Manage → Authentication → Advanced settings, set Allow public client flows to Yes and save. This device code flow does not require a client secret. <a href="https://learn.microsoft.com/zh-cn/entra/identity-platform/scenario-desktop-app-registration" target="_blank" rel="noopener noreferrer">Public client settings</a></span></li>
<li><span lang="zh-CN"><b>添加读取邮件的委托权限。</b>进入“API 权限 → 添加权限 → Microsoft Graph → 委托的权限 / Delegated permissions”，搜索并勾选 <code>Mail.Read</code>。需要发送邮件再添加 <code>Mail.Send</code>，然后点击“添加权限”。这里选择委托权限；应用程序权限 / Application permissions 是另一种接入方式，不能代替当前逐邮箱授权。<a href="https://learn.microsoft.com/zh-cn/graph/permissions-reference#mailread" target="_blank" rel="noopener noreferrer">官方：Mail.Read 权限</a></span><span lang="en">Open API permissions → Add a permission → Microsoft Graph → Delegated permissions. Select Mail.Read and, if sending is needed, Mail.Send. Select Add permissions. <a href="https://learn.microsoft.com/zh-cn/graph/permissions-reference#mailread" target="_blank" rel="noopener noreferrer">Mail.Read reference</a></span></li>
<li><span lang="zh-CN"><b>确认离线访问与身份范围。</b>仍在 Microsoft Graph 的委托权限中，搜索并添加 <code>offline_access</code>，以及 <code>openid</code>、<code>profile</code>、<code>email</code>（已存在则保留），点“添加权限”。<code>offline_access</code> 用于获取刷新令牌，其他范围用于登录身份信息；收件港的授权请求已包含这些范围。仅在控制台添加权限不会给已有授权自动补发令牌，配置完成后还要执行第 9 步授权。<a href="https://learn.microsoft.com/zh-cn/entra/identity-platform/scopes-oidc#the-offline_access-scope" target="_blank" rel="noopener noreferrer">官方：离线访问与身份权限</a></span><span lang="en">Under Graph delegated permissions, add offline_access, openid, profile and email if missing. The first enables token refresh. The others identify the signed-in account. <a href="https://learn.microsoft.com/zh-cn/entra/identity-platform/scopes-oidc#the-offline_access-scope" target="_blank" rel="noopener noreferrer">Identity and offline access</a></span></li>
<li><span lang="zh-CN"><b>企业账号按组织要求获得同意。</b>如果授权时出现“需要管理员批准”，请将应用 Client ID 和所需委托权限提供给该邮箱所属组织的管理员。管理员在 <a href="https://entra.microsoft.com/" target="_blank" rel="noopener noreferrer">Entra 管理中心</a>检查企业应用的权限与用户分配，确认用途后按组织政策授予同意；自己租户的应用也可在“应用注册 → API 权限”查看“代表组织授予管理员同意”入口。其他租户的管理员需要在各自组织处理，本项目管理员的同意不能代替全部组织。个人微软账号通常由本人同意；不要为了授权关闭 MFA 或组织安全策略。<a href="https://learn.microsoft.com/zh-cn/entra/identity/enterprise-apps/grant-admin-consent" target="_blank" rel="noopener noreferrer">官方：授予管理员同意</a></span><span lang="en">If approval is required, give the app client ID and requested permissions to the mailbox organization’s administrator. In the <a href="https://entra.microsoft.com/" target="_blank" rel="noopener noreferrer">Entra admin center</a>, review enterprise app permissions and user assignments. Grant consent only as allowed by your organization. <a href="https://learn.microsoft.com/zh-cn/entra/identity/enterprise-apps/grant-admin-consent" target="_blank" rel="noopener noreferrer">Admin consent</a></span></li>
<li><span lang="zh-CN"><b>保存到收件港。</b>回到本页点击“保存并检测配置”，检查 Microsoft 配置结果。若 Client ID 输入框被环境变量管理而不可编辑，需要部署管理员修改对应环境配置并重启服务。配置检测成功不代表邮箱已授权，也不能保证企业条件访问策略允许登录。</span><span lang="en">Select Save and check settings here. Environment-managed values require a deployment administrator to change the environment and restart the service. A successful check does not authorize a mailbox or confirm tenant policy.</span></li>
<li><span lang="zh-CN"><b>逐个邮箱完成首次授权。</b>进入“邮箱账户 → 添加邮箱”，服务商选 Microsoft，填写实际登录邮箱地址。点击该行“授权”，复制本次设备代码，打开弹窗给出的微软验证链接（通常是 <a href="https://microsoft.com/devicelogin" target="_blank" rel="noopener noreferrer">微软设备登录页</a>），输入代码，选择与该行相同的账号，按提示完成 MFA 并同意权限。保留收件港页面等待显示成功；代码过期就重新发起，不要反复使用旧代码。设备代码的短有效期仅限制这次登录操作，不是邮箱长期授权期限。<a href="https://learn.microsoft.com/zh-cn/entra/identity-platform/v2-oauth2-device-code" target="_blank" rel="noopener noreferrer">官方：设备代码授权流程</a></span><span lang="en">In Mail accounts → Add account, select Microsoft and enter the sign-in address. Select Authorize. Enter the new device code on the Microsoft page opened by the app, usually <a href="https://microsoft.com/devicelogin" target="_blank" rel="noopener noreferrer">Microsoft device sign-in</a>. Select the same account, complete MFA and consent, and keep this site open until completion. Restart if the code expires. <a href="https://learn.microsoft.com/zh-cn/entra/identity-platform/v2-oauth2-device-code" target="_blank" rel="noopener noreferrer">Device code flow</a></span></li>
<li><span lang="zh-CN"><b>验证长期同步。</b>开启该邮箱的读取和自动同步，确认轮询间隔，点击“手动取件”并检查结果。服务器保持运行时，关闭浏览器也能继续后台同步；稍后查看最近同步时间，并在服务重启后再次检查。刷新令牌会用于换取新令牌，不需要自己定期打开微软登录页。开启发信权限后，请重新授权该邮箱。</span><span lang="en">Enable reading and automatic sync, review the interval and fetch mail manually. Keep the server running. Check the last sync time after closing the page and again after restarting the service. Reauthorize after enabling sending.</span></li>
<li><span lang="zh-CN"><b>保留授权数据。</b>更新或迁移服务器时，完整保留并备份数据目录、数据库和原加密主密钥；Docker 部署保留持久化挂载。不要删除企业应用、撤销同意或反复重建 Client ID 来“续期”。正常更新无需重新创建应用；更换 Client ID 后需要重新授权已有 Microsoft 邮箱。</span><span lang="en">Preserve the data directory, database, persistent mounts and original master key during upgrades and moves. Back up the key separately. Do not recreate the app or revoke consent for renewal. Changing client ID requires reauthorization.</span></li>
<li><span lang="zh-CN"><b>企业长期运行检查。</b>若企业邮箱总在固定时间要求登录，让管理员在“Entra ID → 条件访问 → 策略”核对适用的会话控制（如登录频率），并检查是否限制设备代码流、要求合规设备或拦截高风险登录。管理员结合登录日志按组织规定评估；收件港无法绕过这些要求。浏览器的“保持登录”不会取消后台令牌的策略限制。<a href="https://learn.microsoft.com/zh-cn/entra/identity/conditional-access/concept-session-lifetime" target="_blank" rel="noopener noreferrer">官方：登录频率与会话策略</a></span><span lang="en">For repeated sign-ins, ask the administrator to check Entra ID → Conditional Access → Policies, sign-in frequency, device code restrictions, device compliance and sign-in logs. <a href="https://learn.microsoft.com/zh-cn/entra/identity/conditional-access/concept-session-lifetime" target="_blank" rel="noopener noreferrer">Session policies</a></span></li>
</ol>
<p><span lang="zh-CN"><b>长期有效的含义：</b>微软文档列出多数非 SPA 场景刷新令牌默认寿命为 90 天，并会在使用时返回新的刷新令牌；这不等于每 90 天必须人工登录，也不等于永不过期。持续运行、正常刷新与保存新令牌支持长期使用；长时间停机、用户或管理员撤销授权、账号变化和组织策略仍可能要求重新登录。不要通过注册 SPA 或添加更长寿命 Client Secret 来延长本系统设备代码授权。<a href="https://learn.microsoft.com/zh-cn/entra/identity-platform/refresh-tokens" target="_blank" rel="noopener noreferrer">官方：刷新令牌寿命与撤销</a></span><span lang="en">Most non-SPA refresh tokens have a documented default lifetime of 90 days. Refreshing can issue replacements. This is not a fixed interactive sign-in schedule. Downtime, revocation, account changes or tenant policies may require consent again. <a href="https://learn.microsoft.com/zh-cn/entra/identity-platform/refresh-tokens" target="_blank" rel="noopener noreferrer">Token lifetime and revocation</a></span></p>
<p><span lang="zh-CN"><b>完成检查：</b>账户类型匹配 → 公共客户端流已启用 → Graph 委托权限及 offline_access 已配置 → 用户或管理员同意 → 逐邮箱授权成功 → 自动同步及重启后取件正常。</span><span lang="en">Check account types, public client flows, delegated permissions, offline_access, consent, individual authorizations and successful sync after restart.</span></p>
<p><span lang="zh-CN"><b>常见问题：</b>提示需要 <code>client_secret</code>：检查第 4 步公共客户端设置及 Client ID；账号不支持：检查第 2 步账户类型；需要管理员批准或条件访问拒绝：按第 7、12 步处理；<code>authorization_pending</code>：本次用户确认尚未完成；设备代码过期：重新点击授权；<code>invalid_grant</code> 或要求交互登录：检查撤销、失效或组织策略后重新授权，重复保存 Client ID 不能修复失效令牌。企业账号还必须具备可用的 Exchange Online 邮箱。</span><span lang="en">If prompted for client_secret, review public client flows and client ID. For unsupported accounts, check account types. Ask the administrator about policy errors. authorization_pending means the user has not finished. Start again for expired codes.</span></p>
</details>
          </section>
          <section class="ih-setup-block">
            <div class="ih-setup-heading"><span>3</span><div><h2>Google 邮箱</h2><p>一个 Web OAuth 客户端可供多个 Gmail 或 Google Workspace 邮箱分别授权。</p></div></div>
            <label class="ih-field-label">Google Client ID<input id="cx-google" placeholder="123456789012-abcdef.apps.googleusercontent.com" autocomplete="off"><small>格式：通常以数字开头，并以 <code>.apps.googleusercontent.com</code> 结尾。</small></label>
            <label class="ih-field-label">Google Client Secret<input id="cx-secret" type="password" placeholder="已配置时留空可保持原值" autocomplete="new-password"><small>只在保存时提交；保存后加密存储且页面不会回显。</small></label>
            <label class="ih-clear-secret"><input id="cx-clear" type="checkbox"> 清除已保存的 Google Client Secret</label>
            <details class="ih-tutorial" id="google-long-term-guide"><summary>Google 新手配置教程（长期使用 · 展开逐步操作）</summary>
<p><span lang="zh-CN"><b>配置目标：</b>让收件港通过刷新令牌持续同步，避免 Testing 模式导致每 7 天重新授权。External 应用最终必须显示 <b>In production（正式版）</b>；发布与通过验证是两件事。以下按 Google 控制台现有菜单说明，中文翻译可能略有不同。<a href="https://support.google.com/cloud/answer/15549945?hl=zh-Hans" target="_blank" rel="noopener noreferrer">官方：发布状态与 7 天限制</a></span><span lang="en">Use refresh tokens for continued sync. For External apps accessing Gmail, leave Testing to avoid its seven-day limit. Publishing and verification are separate. <a href="https://support.google.com/cloud/answer/15549945?hl=zh-Hans" target="_blank" rel="noopener noreferrer">Publishing status and testing limits</a></span></p>
<ol>
<li><span lang="zh-CN"><b>先确定使用范围。</b>个人 Gmail 或需要接入组织外邮箱：选择 External。仅同一个 Google Workspace / Cloud Identity 组织使用，且项目归该组织所有：可选 Internal，由组织管理员批准所需访问；普通 @gmail.com 不能走 Internal。个人自用及少量用户符合 Google 个人使用豁免时可以不提交验证，但仍有未验证提示及用户上限；面向公众运营不要仅凭“人数少”判断豁免。<a href="https://support.google.com/cloud/answer/13464323?hl=zh-Hans" target="_blank" rel="noopener noreferrer">官方：个人使用与组织内部使用豁免</a></span><span lang="en">Use External for personal Gmail or users outside your organization. Internal requires an eligible project and users in the same Workspace or Cloud Identity organization. Personal-use exemptions may still carry warnings and user caps. A small audience alone does not establish eligibility. <a href="https://support.google.com/cloud/answer/13464323?hl=zh-Hans" target="_blank" rel="noopener noreferrer">Verification exceptions</a></span></li>
<li><span lang="zh-CN"><b>准备固定的 HTTPS 访问地址。</b>确认域名已解析、证书有效，浏览器能正常打开收件港，例如 <code>https://mail.example.com</code>。在本页“外部访问地址”填写实际地址。不要填写服务器内网地址；示例域名需要换成你自己的域名。之后不要随意变更域名。</span><span lang="en">Set up a stable public HTTPS domain with working DNS and a valid certificate. Open your site and enter its actual URL above, such as https://mail.example.com. Avoid private addresses.</span></li>
<li><span lang="zh-CN"><b>新建或选择 Google 项目。</b>打开 <a href="https://console.cloud.google.com/projectcreate" target="_blank" rel="noopener noreferrer">新建项目</a>，填写名称 <code>InboxHarbor</code>，个人账号选择“无组织”，点“创建”。已有 Client ID 就选择它所属的原项目，不必重复创建。每次打开以下链接都检查控制台顶部项目名称；所有步骤必须在同一项目完成。</span><span lang="en">Open <a href="https://console.cloud.google.com/projectcreate" target="_blank" rel="noopener noreferrer">Create project</a>, enter InboxHarbor, choose No organization for personal use and create it. For existing credentials use their original project. Check the project selector on each page.</span></li>
<li><span lang="zh-CN"><b>启用 Gmail API。</b>打开 <a href="https://console.cloud.google.com/apis/library/gmail.googleapis.com" target="_blank" rel="noopener noreferrer">Gmail API 配置页</a>，点击“启用（Enable）”；显示“管理（Manage）”表示已启用。</span><span lang="en">Open <a href="https://console.cloud.google.com/apis/library/gmail.googleapis.com" target="_blank" rel="noopener noreferrer">Gmail API</a> and select Enable. Manage means the API is already enabled.</span></li>
<li><span lang="zh-CN"><b>初始化 OAuth 品牌信息。</b>打开 <a href="https://console.cloud.google.com/auth/branding" target="_blank" rel="noopener noreferrer">Branding（品牌）</a>。首次点击“Get started / 开始使用”，填写应用名称、用户支持邮箱、开发者联系邮箱；向导中的 Audience 按第 1 步选择并保存。已有配置则检查这些字段。Google 控制台的品牌 Logo 与收件港管理后台的站点 Logo 分别设置。</span><span lang="en">Open <a href="https://console.cloud.google.com/auth/branding" target="_blank" rel="noopener noreferrer">Branding</a> and select Get started if needed. Set the app name, support email, audience and developer contact. Save. Google branding and this site’s logo are managed separately.</span></li>
<li><span lang="zh-CN"><b>准备域名与公开信息。</b>在 Branding 填写真实的应用首页、隐私政策地址，以及控制台要求的其他信息；公开服务的首页要说明收件港用途，隐私政策应说明邮件数据的访问、保存、共享与删除方式。链接必须可访问，不能填写不存在的页面。在“Authorized domains / 已获授权的网域”填自己的根域名（如 <code>example.com</code>，不带 https 或路径）。需要域名验证时，打开 <a href="https://search.google.com/search-console" target="_blank" rel="noopener noreferrer">Search Console</a>，添加“网域”资源，在域名 DNS 中添加其给出的 TXT 记录，再点“验证”；使用项目所有者或编辑者账号完成。<a href="https://developers.google.com/identity/protocols/oauth2/production-readiness/brand-verification" target="_blank" rel="noopener noreferrer">官方：品牌与域名验证要求</a></span><span lang="en">Enter working homepage and privacy policy URLs in Branding. Describe the app on the homepage and explain access, storage, sharing and deletion in the policy. Add your authorized domain and verify ownership in <a href="https://search.google.com/search-console" target="_blank" rel="noopener noreferrer">Search Console</a>. <a href="https://developers.google.com/identity/protocols/oauth2/production-readiness/brand-verification" target="_blank" rel="noopener noreferrer">Brand and domain requirements</a></span></li>
<li><span lang="zh-CN"><b>声明收件港实际使用的权限。</b>打开 <a href="https://console.cloud.google.com/auth/scopes" target="_blank" rel="noopener noreferrer">Data Access（数据访问）</a> → “Add or remove scopes / 添加或移除范围”。搜索或手动输入 <code>https://www.googleapis.com/auth/gmail.readonly</code> 和 <code>https://www.googleapis.com/auth/userinfo.email</code>，勾选后点“Update / 更新”并保存。前者读取邮件，后者核对授权邮箱身份。需要发信时再添加 <code>https://www.googleapis.com/auth/gmail.send</code>；不必添加全邮箱 <code>https://mail.google.com/</code> 权限。<a href="https://developers.google.com/workspace/gmail/api/auth/scopes" target="_blank" rel="noopener noreferrer">官方：Gmail 权限范围</a></span><span lang="en">In <a href="https://console.cloud.google.com/auth/scopes" target="_blank" rel="noopener noreferrer">Data Access</a> select Add or remove scopes. Add https://www.googleapis.com/auth/gmail.readonly for reading and https://www.googleapis.com/auth/userinfo.email for account matching. Add https://www.googleapis.com/auth/gmail.send only for sending. Update and save. Full mailbox access is unnecessary. <a href="https://developers.google.com/workspace/gmail/api/auth/scopes" target="_blank" rel="noopener noreferrer">Gmail scopes</a></span></li>
<li><span lang="zh-CN"><b>创建 Web 客户端并配置回调。</b>先复制本页生成的 Google 回调地址。打开 <a href="https://console.cloud.google.com/auth/clients" target="_blank" rel="noopener noreferrer">Clients（客户端）</a> → “Create client / 创建客户端”，类型选“Web application / Web 应用”，名称填 <code>InboxHarbor Web</code>。在“Authorized redirect URIs / 已获授权的重定向 URI”点“Add URI”，粘贴完整回调，例如 <code>https://mail.example.com/auth/google/callback</code>。协议、域名、路径、端口及末尾斜杠必须逐字一致；只填首页或填到 JavaScript origins 不能代替此项。已有 Web 客户端可直接编辑它并保存。</span><span lang="en">Copy the generated callback URL above. In <a href="https://console.cloud.google.com/auth/clients" target="_blank" rel="noopener noreferrer">Clients</a>, create or edit a Web application client. Under Authorized redirect URIs select Add URI and paste the exact URL, including scheme, host, port, path and trailing slash if present. JavaScript origins do not replace this field.</span></li>
<li><span lang="zh-CN"><b>将客户端配置保存到收件港。</b>创建后复制 Client ID 和 Client Secret，分别粘贴到本页对应输入框，点击“保存并检测配置”。已有客户端可从 Clients 打开详情查看；若密钥不再可见，按控制台提供的密钥管理操作处理，不要把 Client ID 当作 Secret。密钥不要发到截图、聊天或公开仓库。检测通过只说明本地配置可用，不代表 Google 已批准授权或发布。</span><span lang="en">Enter the Client ID and Client Secret here and select Save and check settings. Manage missing secrets in Clients. Do not substitute the client ID for the secret. A local check does not confirm publication or consent.</span></li>
<li><span lang="zh-CN"><b>切换到正式版，这是避免 7 天失效的关键。</b>打开 <a href="https://console.cloud.google.com/auth/audience" target="_blank" rel="noopener noreferrer">Audience（目标对象）</a>，External 应用在“Publishing status / 发布状态”点击“Publish app / 发布应用”，阅读提示后确认；回到页面核实显示 <b>In production</b>。已经显示正式版就不必再操作。Internal 按组织内部应用流程配置，不必寻找 External 的发布按钮。<b>不要把长期实例留在 Testing。</b>添加 Test users 只能解决测试期间的访问限制，不能延长测试令牌期限。</span><span lang="en">Open <a href="https://console.cloud.google.com/auth/audience" target="_blank" rel="noopener noreferrer">Audience</a>. For External apps select Publish app under Publishing status and confirm. Verify In production. Internal apps follow organization policy. Adding test users does not extend testing tokens.</span></li>
<li><span lang="zh-CN"><b>公开服务完成相应验证。</b>若不符合第 1 步的豁免，按 <a href="https://console.cloud.google.com/auth/verification" target="_blank" rel="noopener noreferrer">Verification Center（验证中心）</a> 提示提交验证；找不到入口时从 Google Auth Platform 左侧菜单进入。先补齐 Branding、域名和隐私政策；若显示 Draft Branding，点击“Verify Branding”，成功显示“Ready to publish”后点击“Publish branding”（这与 Audience 的发布应用不同）。品牌发布后再申请数据访问验证，并核对 Data Access 中的范围，为每个范围填写使用理由，准备展示登录、授权及使用邮件功能的演示视频，按表单提交并留意开发者邮箱中的审核回复。<code>gmail.readonly</code> 属受限范围；服务器保存或传输相关数据时还可能需要按 Google 要求完成第三方安全评估。审核未通过时不能把“已发布”当作“已验证”。<a href="https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification" target="_blank" rel="noopener noreferrer">官方：受限权限验证与安全评估</a></span><span lang="en">Unless exempt, open <a href="https://console.cloud.google.com/auth/verification" target="_blank" rel="noopener noreferrer">Verification Center</a>. Complete Branding, domain and privacy details. For Draft Branding, verify and publish branding when ready. Submit the data access review with scope justifications and a video showing sign-in, consent and mail features. Monitor developer email. Gmail read-only access is restricted and server storage or transmission may require an independent assessment. <a href="https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification" target="_blank" rel="noopener noreferrer">Restricted scope review</a></span></li>
<li><span lang="zh-CN"><b>正式发布后重新授权每个邮箱。</b>不要依赖测试阶段取得的旧令牌。返回“邮箱账户”，对之前在 Testing 时授权的邮箱先“撤销授权”，再“授权”；新邮箱先“添加邮箱”。在 Google 页面选择与该行完全相同的邮箱，并同意所需权限。只在确认是自己创建或信任的应用、符合使用条件且 Google 提供继续入口时处理未验证提示；若只有禁止访问页面，应回查项目、受众和验证状态。收件港已请求离线访问，无需在控制台另找“永久令牌”开关。<a href="https://developers.google.com/identity/protocols/oauth2/web-server#offline" target="_blank" rel="noopener noreferrer">官方：离线访问与刷新令牌</a></span><span lang="en">After publishing, revoke the previous test authorization from Mail accounts and authorize each mailbox again. Add new addresses first. Choose the exact matching Google account and review the requested access. Only proceed with a trusted app. <a href="https://developers.google.com/identity/protocols/oauth2/web-server#offline" target="_blank" rel="noopener noreferrer">Offline access</a></span></li>
<li><span lang="zh-CN"><b>开启并验证后台同步。</b>回到邮箱账户开启读取与自动同步，检查轮询间隔，点击“手动取件”，确认同步成功。关闭网页后保持服务器和容器运行，稍后检查“最近同步”是否更新；更新或重启后也应能继续取件。超过 7 天后再检查一次，可确认没有继续依赖测试阶段令牌。开启发信权限后，要重新授权该邮箱。</span><span lang="en">Enable reading and automatic sync, check the interval and fetch manually. Keep the server running. Check sync after closing the browser, restarting the server and again after seven days. Reauthorize after enabling sending.</span></li>
<li><span lang="zh-CN"><b>保留持久化数据和密钥。</b>服务器更新、迁移时完整保留并备份收件港的数据目录及原加密主密钥，不要删除数据库、重新生成密钥或丢弃 Docker 持久化挂载。正常更新不需要重复建立 OAuth 客户端；更换客户端或凭据后按页面提示重新授权。</span><span lang="en">Back up the data directory and original master key separately. Keep the database and Docker volume during upgrades. Reauthorize if credentials change.</span></li>
</ol>
<p><span lang="zh-CN"><b>完成检查：</b>同一个 Google 项目 → Gmail API 已启用 → 回调完全一致 → External 显示 In production（或符合条件的 Internal）→ 验证通过或符合豁免 → 发布后重新授权 → 自动同步成功。</span><span lang="en">Check the project, Gmail API, exact callback, production or internal status, verification or exemption, fresh authorization and successful automatic sync.</span></p>
<p><span lang="zh-CN"><b>长期使用的边界：</b>正式版消除了 Testing 的固定 7 天限制，但任何配置都不能保证永久免授权。主动撤销、涉及 Gmail 权限的密码变更、长时间未使用刷新令牌、令牌数量上限或组织安全策略都可能使令牌失效。出现 <code>invalid_grant</code> 时应检查这些原因并重新授权；重复添加测试用户无法解决。<a href="https://developers.google.com/identity/protocols/oauth2#expiration" target="_blank" rel="noopener noreferrer">官方：刷新令牌失效原因</a></span><span lang="en">Production removes the testing limit but cannot guarantee permanent access. Revocation, password changes, inactivity, token limits and organization policies can invalidate credentials. Investigate invalid_grant and authorize again. <a href="https://developers.google.com/identity/protocols/oauth2#expiration" target="_blank" rel="noopener noreferrer">Refresh token expiry</a></span></p>
<p><span lang="zh-CN"><b>常见错误：</b><code>403 access_denied</code> 且提示“测试中”：检查是否选错项目、是否仍为 Testing；长期使用按第 10–12 步处理。<code>redirect_uri_mismatch</code>：按第 8 步逐字核对回调。<code>org_internal</code>：当前邮箱不属于所选组织，按第 1 步检查受众。只有暂时测试时才在 Audience → Test users → Add users 添加邮箱。</span><span lang="en">For 403 access_denied mentioning testing, check the project and publishing status. For redirect_uri_mismatch compare the exact callback. org_internal means the account is outside the organization.</span></p>
</details>
            <p class="ih-callback-note"><b>长期使用：</b>请展开上方教程完成正式发布及重新授权；仅添加测试用户仍会受到 7 天限制。正式版支持自动续期，但不保证永久免授权。</p>
          </section>
          <div class="ih-connector-actions"><button type="submit" id="cx-save" class="ih-button">保存并检测配置</button><button type="button" id="cx-check" class="ih-button ih-button-quiet">仅检查当前配置</button><span id="cx-result" aria-live="polite"></span></div>
        </form>
        <aside class="ih-setup-aside"><h2>如何授权多个邮箱</h2><ol><li>Google 与 Microsoft 的应用配置各保存一次。</li><li>到“邮箱账户”批量添加地址，并选择对应平台。</li><li>在每一行点击“授权”，登录与该行完全相同的邮箱。</li><li>默认只读；开启发信后，需要为该邮箱重新授权。</li></ol><p>程序不会保存邮箱登录密码。OAuth Token 与 Client Secret 使用本机主密钥加密存储。</p><p>更换 Client ID 或 Secret 后，请重新授权该平台已有的全部邮箱。</p></aside>
      </div>`;
    const bind=(node,en)=>mailLabel(node,node.textContent,en);
    const q=selector=>s.querySelector(selector);
    bind(q("h1"),"Connector settings");
    bind(q(".ih-section-copy"),"Configure each provider once, then authorize individual mail accounts.");
    const headings=[["Public URL","Enter the full address used to access this site. It determines the Google callback."],["Microsoft mail","One application supports separate authorization for Outlook, Hotmail and Microsoft 365 accounts."],["Google mail","One Web OAuth client supports multiple Gmail or Google Workspace accounts."]];
    s.querySelectorAll(".ih-setup-heading").forEach((node,i)=>{bind(node.querySelector("h2"),headings[i][0]);bind(node.querySelector("p"),headings[i][1]);});
    const hints=["Use https:// without a path or query for a public URL.","Use the 36-character Application (client) ID. No client secret required.","Usually starts with digits and ends in .apps.googleusercontent.com.","Submitted only on save. Stored encrypted and never displayed again."];
    s.querySelectorAll(".ih-field-label small").forEach((node,i)=>bind(node,hints[i]));
    bind(q("#cx-copy"),"Copy callback URL");
    bind(q("#cx-save"),"Save and check settings");
    bind(q("#cx-check"),"Check saved settings");
    const notes=s.querySelectorAll(".ih-callback-note");
    bind(notes[0],"Paste this URL into Authorized redirect URIs in Google Cloud. Opening it directly shows a callback notice instead of sign-in.");
    bind(notes[1],"Follow the guide above to publish and reauthorize. Adding test users alone does not remove the seven-day limit. Production allows renewal but cannot guarantee permanent access.");
    mailLabel(q("#cx-secret"),q("#cx-secret").placeholder,"Leave blank to keep the saved secret","placeholder");
    mailLabel(q(".ih-clear-secret"),q(".ih-clear-secret").lastChild.nodeValue," Clear the stored Google Client Secret","last");
    bind(q("#microsoft-long-term-guide summary"),"Microsoft setup guide for long-term access");
    bind(q("#google-long-term-guide summary"),"Google setup guide for long-term access");
    const aside=["Authorize multiple mailboxes","Save the Google and Microsoft settings once each.","In Mail accounts, add addresses in batches by provider.","Select Authorize on each row and sign in with the exact matching email address.","Read-only by default. Reauthorize the account after enabling sending.","OAuth connections do not store your mailbox sign-in password. Tokens and client secrets are encrypted with the site master key.","After changing a client ID or secret, reauthorize all accounts for that provider."];
    q(".ih-setup-aside").querySelectorAll("h2,li,p").forEach((node,i)=>bind(node,aside[i]));
    for(const node of s.querySelectorAll(".ih-tutorial span[lang]")){
      const sync=()=>{node.hidden=node.lang!==document.documentElement.lang;};
      mailLabels.set(node,new Map([["language",sync]]));node.dataset.mailLabel="";sync();
    }
    // Callback note moves behind a "!" dialog; provider steps fold away.
    const callbackNote=notes[0];
    const callbackHelp=helpButton("回调地址","Callback URL",callbackNote.textContent,"Paste this URL into Authorized redirect URIs in Google Cloud. Opening it directly shows a callback notice instead of sign-in.");
    mailLabels.delete(callbackNote);delete callbackNote.dataset.mailLabel;
    const callbackText=element("span");
    mailLabel(callbackText,"将回调地址填入 Google 控制台的 Authorized redirect URIs。","Paste the callback URL into Authorized redirect URIs in Google Cloud.");
    callbackNote.replaceChildren(callbackText," ",callbackHelp);
    for(const block of [...s.querySelectorAll(".ih-setup-block")].slice(1)){
      const heading=block.querySelector(".ih-setup-heading");
      const details=element("details","ih-fold");
      const summary=element("summary","ih-fold-summary");
      const chevron=element("span","ih-fold-chevron","▾");
      chevron.setAttribute("aria-hidden","true");
      const body=element("div","ih-fold-body");
      const state=element("span","ih-muted ih-connector-state");
      state.dataset.provider=block.querySelector("#cx-ms")?"microsoft":"google";
      mailLabel(state,"未配置","Not configured");
      summary.append(heading,state,chevron);
      for(const node of [...block.childNodes])if(node!==heading)body.append(node);
      details.append(summary,body);
      block.replaceChildren(details);
    }
    foldCard(q(".ih-setup-aside"));
    q("#cx-form").inert=true;
    q("#cx-form").onsubmit=e=>e.preventDefault();
    return s;
  }

  function connectorStateCard(label, ready, detail) {
    return `<div class="ih-config-state ${ready ? "ready" : "missing"}"><span>${ready ? "✓" : "!"}</span><div><b>${label}</b><small>${detail}</small></div></div>`;
  }

  async function copyText(value, button,feedback=true) {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(value);
      if(!feedback)return true;
      const previous = button.textContent; button.textContent = "已复制"; setTimeout(() => { button.textContent = previous; }, 1500);
      return true;
    } catch {
      try {
        const area = document.createElement("textarea"); area.value = value; area.setAttribute("readonly",""); document.body.append(area); area.select();
        const ok = document.execCommand("copy"); area.remove(); if (!ok) throw new Error("copy failed");
        if(!feedback)return true;
      const previous = button.textContent; button.textContent = "已复制"; setTimeout(() => { button.textContent = previous; }, 1500);
        return true;
      } catch { if(feedback)button.textContent = "请手动复制"; return false; }
    }
  }

  function renderConnectorCheck(result,box,prefix="") {
    box.replaceChildren();
    if(prefix)box.append(element("p","",prefix));
    if(prefix)mailLabel(box.firstChild,prefix,"Saved.");
    let missing=false;
    for(const [provider,item] of Object.entries(result.results||{})) {
      missing ||= item.ready===false;
      const row=element("div","ih-connector-check");
      row.append(element("b","",provider==="google"?"Google":"Microsoft"),element("p","",item.message||item.label||""));
      for(const check of item.checks||[])row.append(element("p","",(check.ok?"✓ ":"待补充：")+check.label+(check.detail?"："+check.detail:"")));
      if(item.hint)row.append(element("p","",item.hint));
      const guide=element("button","ih-button ih-button-quiet","查看对应配置教程");guide.type="button";
      mailLabel(guide,guide.textContent,"Open setup guide");
      guide.onclick=()=>{const target=document.getElementById(provider+"-long-term-guide");if(target){for(let node=target;node;node=node.parentElement)if(node.tagName==="DETAILS")node.open=true;target.scrollIntoView({behavior:"smooth",block:"start"});}};
      row.append(guide);box.append(row);
    }
    box.append(element("p","ih-section-copy",(result.limitations||["这里只检查本站已保存的配置，不验证服务商授权或应用发布状态。"]).join(" ")));
    if(!result.limitations)mailLabel(box.lastChild,box.lastChild.textContent,"Only saved settings are checked. Provider authorization and publication are not verified.");
    box.className=missing?"error":"success";
  }
  async function loadConnectorStatus() {
    const box=document.getElementById("ih-connector-status"),epoch=sessionEpoch;
    if(!box)return;
    try{
      const result=await request("/api/v1/connectors/status");
      if(epoch!==sessionEpoch||!box.isConnected)return;
      box.replaceChildren(element("h2","","邮箱连接状态"),element("p","ih-section-copy","连接器由站点 Owner 统一配置，你只需添加并授权自己的邮箱。"));
      mailLabel(box.children[0],"邮箱连接状态","Mail connector status");
      mailLabel(box.children[1],box.children[1].textContent,"The site owner manages connectors. Add and authorize your own mail account.");
      for(const [provider,label] of [["google","Google"],["microsoft","Microsoft"]]){
        const ready=result.providers?.[provider]?.configured===true;
        box.append(element("p","ih-section-copy",label+"："+(ready?"已配置，可以添加邮箱并授权。":"尚未配置，请联系站点 Owner。")));
        mailLabel(box.lastChild,box.lastChild.textContent,label+(ready?": Configured. You can add and authorize your account.":": Not configured. Contact the site owner."));
      }
      box.append(element("small","ih-section-copy","已配置不代表你的邮箱已授权；请查看下方各邮箱的授权状态。"));
      mailLabel(box.lastChild,box.lastChild.textContent,"Connector setup does not authorize your account. Check each account below.");
    }catch(error){if(epoch===sessionEpoch&&box.isConnected){mailLabel(box.lastElementChild,"连接状态暂时无法读取，请刷新重试或联系站点 Owner。","Could not load connector status. Refresh or contact the site owner.");}}
  }
  async function loadConnectors() {
    const form=document.getElementById("cx-form");
    if(!form||form.dataset.initialized)return;
    form.dataset.initialized="true";
    const epoch=sessionEpoch;
    const active=()=>form.isConnected&&sessionEpoch===epoch&&currentUser?.role==="owner";
    const button=form.querySelector("#cx-save"),checkButton=form.querySelector("#cx-check"),result=form.querySelector("#cx-result");
    const clear=form.querySelector("#cx-clear");
    const ms=form.querySelector("#cx-ms"),google=form.querySelector("#cx-google"),secret=form.querySelector("#cx-secret"),base=form.querySelector("#cx-base");
    const message=(zh,en,error=false)=>{
      result.className=error?"error":"";
      result.replaceChildren(mailLabel(element("span",""),zh,en));
    };
    function paint(c){

    ms.value = c.microsoft.clientId || "";
    google.value = c.google.clientId || "";
    base.value = c.publicBaseUrl;
    ms.disabled = c.microsoft.managedByEnvironment;
    google.disabled = c.google.clientIdManagedByEnvironment;
    secret.disabled = c.google.clientSecretManagedByEnvironment;
    base.disabled = c.publicBaseUrlManagedByEnvironment;
    [ms, google, secret, base].forEach((input) => {
      if (input.disabled)
        mailLabel(input,"该项由服务器环境变量管理，请在 .env 中修改并重建容器。","Managed by environment variables. Edit .env and rebuild the container.","title");
    });
    document.getElementById("cx-callback").textContent = c.googleCallbackUrl;
    document.getElementById("cx-summary").innerHTML =
      connectorStateCard(
        "Microsoft",
        c.microsoft.configured,
        c.microsoft.configured
          ? "可授权多个 Microsoft 邮箱"
          : "等待填写 Client ID",
      ) +
      connectorStateCard(
        "Google",
        c.google.clientIdConfigured && c.google.clientSecretConfigured,
        c.google.clientIdConfigured && c.google.clientSecretConfigured
          ? "可授权多个 Google 邮箱"
          : "需要 Client ID 与 Client Secret",

      );
      clear.disabled=secret.disabled;
      for(const state of document.querySelectorAll(".ih-connector-state")){
        const ready=state.dataset.provider==="microsoft"?c.microsoft.configured:c.google.clientIdConfigured&&c.google.clientSecretConfigured;
        mailLabel(state,ready?"已配置":"未配置",ready?"Configured":"Not configured");
      }
      const details=document.querySelectorAll("#cx-summary small");
      mailLabel(details[0],details[0].textContent,c.microsoft.configured?"Ready to authorize Microsoft accounts":"Client ID required");
      mailLabel(details[1],details[1].textContent,c.google.clientIdConfigured&&c.google.clientSecretConfigured?"Ready to authorize Google accounts":"Client ID and Client Secret required");
      const copy=form.querySelector("#cx-copy");
      let reset;
      copy.onclick=async()=>{
        const ok=await copyText(c.googleCallbackUrl,copy,false);
        clearTimeout(reset);
        mailLabel(copy,ok?"已复制":"请手动复制",ok?"Copied":"Copy manually");
        reset=setTimeout(()=>mailLabel(copy,"复制回调地址","Copy callback URL"),1500);
      };
    }
    const read=async()=>{
      const {configuration}=await request("/api/v1/connectors");
      if(active())paint(configuration);
    };
    try{await read();}
    catch{
      if(active()){
        delete form.dataset.initialized;
        message("连接器配置读取失败，请刷新页面重试。","Could not load connectors. Refresh the page to retry.",true);
      }
      return;
    }
    if(!active())return;
    form.inert=false;
    let busy=false;
    const check=()=>request("/api/v1/connectors/check",{method:"POST",body:"{}"});
    checkButton.onclick=async()=>{
      if(busy)return;
      busy=true;button.disabled=checkButton.disabled=true;
      message("正在检查…","Checking…");
      try{const data=await check();if(active())renderConnectorCheck(data,result);}
      catch(error){message(error.message,error.message,true);}
      finally{busy=false;button.disabled=checkButton.disabled=false;}
    };
    form.onsubmit=async event=>{
      event.preventDefault();
      if(busy||!active())return;
      busy=true;form.inert=true;button.disabled=true;
      mailLabel(button,"正在保存…","Saving…");
      result.replaceChildren();
      try{

        await request("/api/v1/connectors", {
          method: "PUT",
          body: JSON.stringify({
            microsoftClientId: ms.disabled ? "" : ms.value,
            googleClientId: google.disabled ? "" : google.value,
            googleClientSecret: secret.disabled ? "" : secret.value,
            clearGoogleClientSecret:
              !secret.disabled && document.getElementById("cx-clear").checked,
            publicBaseUrl: base.disabled ? "" : base.value,
          }),
        });
        secret.value="";clear.checked=false;
        if(!active())return;
        const [reload,checked]=await Promise.allSettled([read(),check()]);
        if(!active())return;
        if(checked.status==="fulfilled")renderConnectorCheck(checked.value,result,"保存成功。");
        else message("保存成功。检测失败，请仅检查当前配置。","Saved. Check failed. Use Check saved settings to retry.",true);
        if(reload.status==="rejected"){
          result.className="error";
          result.append(mailLabel(element("p",""),"配置回读失败，回调地址和状态可能过时，请刷新页面。","Reload failed. Callback and status may be stale. Refresh this page."));
        }
      } catch(error){message(error.message,error.message,true);}
      finally{busy=false;form.inert=false;button.disabled=false;mailLabel(button,"保存并检测配置","Save and check settings");}
    };

  }
  function helpContent(box,data){
    box.replaceChildren();
    for(const [key,title] of [["member","本站使用提示"],["owner","Owner 运维备注"]]){
      if(key==="owner"&&currentUser?.role!=="owner")continue;
      if(typeof data[key]!=="string"||!data[key].trim())continue;
      const card=element("section","ih-card");
      const copy=element("p","",data[key].trim());
      copy.style.cssText="white-space:pre-wrap;overflow-wrap:anywhere";
      card.append(element("h2","",title),copy);
      mailLabel(card.firstChild,title,key==="member"?"Site instructions":"Owner operations notes");
      box.append(card);
    }
  }
  function helpSettings(){
    const panel=element("section","ih-card");
    panel.id="ih-help-editor";
    const details=element("div"), preview=element("div");
    const status=element("p","ih-muted");
    status.setAttribute("role","status");
    const reload=element("button","ih-button ih-button-quiet","加载帮助设置");
    panel.append(element("h2","","帮助管理"),element("p","ih-section-copy","说明显示在内置帮助之前，每栏最多 4000 字，支持换行。仅显示纯文本，请勿填写凭据或个人隐私。清空对应栏后发布即可撤下。"),reload,status,details);
    mailLabel(panel.firstChild,"帮助管理","Manage help");
    mailLabel(panel.children[1],panel.children[1].textContent,"Instructions appear above built-in help. Each section supports 4,000 characters of plain text and line breaks. Omit credentials and personal information. Clear a section and publish to remove it.");
    mailLabel(reload,"加载帮助设置","Load help settings");
    const fields={};
    let revision;
    const values=()=>({member:fields.member.value,owner:fields.owner.value});
    for(const [key,title] of [["member","所有登录用户可见"],["owner","仅 Owner 可见"]]){
      const label=element("label","ih-field-label",title);
      const input=element("textarea");
      input.rows=6;input.maxLength=4000;input.style.width="100%";
      input.oninput=()=>{
        mailLabel(status,"修改尚未发布","Unpublished changes");
        helpContent(preview,values());
      };
      fields[key]=input;
      label.append(input);details.append(label);
      mailLabel(label,title,key==="member"?"All signed-in users":"Owner only","first");
    }
    const save=element("button","ih-button","发布帮助");
    details.append(element("h3","","预览"),preview,save);
    mailLabel(details.querySelector("h3"),"预览","Preview");
    mailLabel(save,"发布帮助","Publish help");
    details.hidden=true;
    async function sync(write){
      reload.disabled=true;details.inert=true;
      mailLabel(status,write?"发布中…":"加载中…",write?"Publishing…":"Loading…");
      try{
        const data=await request("/api/v1/site-help",write?{method:"PUT",body:JSON.stringify({revision,...values()})}:{cache:"no-store"});
        if(!panel.isConnected)return;
        if(!Number.isSafeInteger(data.revision)||typeof data.member!=="string"||typeof data.owner!=="string")throw Error(uiText("加载失败，请重新登录后再试","Could not load help. Sign in again and retry."));
        revision=data.revision;
        fields.member.value=data.member;fields.owner.value=data.owner;
        helpContent(preview,data);details.hidden=false;
        mailLabel(reload,"重新加载并放弃未发布修改","Reload and discard unpublished changes");
        mailLabel(status,write?"帮助已发布，重新进入使用说明即可查看":"已加载当前版本",write?"Help published. Reopen Help to view it.":"Current version loaded");
        if(write&&root.querySelector("#ih-guide.active"))refreshGuide();
      }catch(error){statusError(status,error);}
      finally{reload.disabled=false;details.inert=false;}
    }
    reload.onclick=()=>sync(false);
    save.onclick=()=>sync(true);
    return panel;
  }
  let helpSequence=0;
  async function refreshGuide(){
    const guide=root.querySelector("#ih-guide");
    const seq=++helpSequence;
    guide.querySelector("#ih-site-help")?.remove();
    const box=element("div");
    box.id="ih-site-help";
    guide.querySelector(".ih-section-head").after(box);
    try{
      const data=await request("/api/v1/site-help",{cache:"no-store"});
      if(box.isConnected&&seq===helpSequence)helpContent(box,data);
    }catch{
      if(box.isConnected&&seq===helpSequence)mailLabel(box,"站点补充说明暂不可用，可重新进入本页重试。","Site instructions are unavailable. Reopen this page to retry.");
    }
  }
  function foldGuideCards(page){
    page.querySelectorAll(".ih-guide-grid > .ih-card").forEach((card,index)=>foldCard(card,{open:index===0}));
  }
  function guide() {
    const s = element("section", "ih-page");
    s.id = "ih-guide";
    const en = isEnglish();
    if(currentUser?.role!=="owner"){
      s.innerHTML = en
        ? '<div class="ih-section-head"><div><h1>Mail help</h1><p class="ih-section-copy">Manage your own mailboxes and notifications. Site connectors are handled by the owner.</p></div></div><div class="ih-guide-grid"><section class="ih-card"><h2>Add and authorize a mailbox</h2><ol><li>Open "Mail accounts" to see Google and Microsoft connection status.</li><li>Choose "Add mailbox", enter the address, and pick its provider.</li><li>Choose "Authorize" for that mailbox and sign in with the matching provider account.</li><li>Microsoft shows a device code; enter it on the official verification page.</li></ol><p>If a provider is not configured yet, contact the site owner. Never send your mail password, codes, or tokens to an administrator.</p></section><section class="ih-card"><h2>Read and organize mail</h2><p>Filter by mailbox, sender, date, unread, or starred on the overview. Select messages or the current page to batch-mark read, unread, or starred; these marks apply only on this site.</p><p>Verification codes can be copied in one tap; validity is up to the sender.</p></section><section class="ih-card"><h2>Your notifications</h2><p>Save a personal channel under "Notification channels", then set mailbox, sender, and keyword rules. Quiet hours pause delivery in your time zone and resume automatically. Channel tests send immediately.</p><p>Check notification history for failure reasons and retry schedules.</p></section><section class="ih-card"><h2>Weak networks and offline changes</h2><p>If the connection drops while marking mail read/starred, changing a category, or deleting local copies, the change is queued on this device and retried automatically when you reconnect. Sending mail is never queued: if sending is unconfirmed, check Sent mail before retrying.</p></section><section class="ih-card"><h2>Authorization problems and account safety</h2><p>Retry sync after network errors; re-authorize when access expires. If a site connector is missing or misconfigured, contact the site owner.</p><p>Keep recovery codes in your profile, manage share links there, and revoke access when you stop using a mailbox. Enabling sending requires authorizing again.</p></section></div>'
        : '<div class="ih-section-head"><div><h1>邮箱使用帮助</h1><p class="ih-section-copy">管理自己的邮箱和通知，无需配置全站连接器。</p></div></div><div class="ih-guide-grid"><section class="ih-card"><h2>添加与授权邮箱</h2><ol><li>到“邮箱账户”查看 Google、Microsoft 连接状态。</li><li>点击“添加邮箱”，填写地址并选择对应平台。</li><li>点击该邮箱的“授权”，登录与此邮箱地址一致的服务商账号，并完成同意。</li><li>Microsoft 会显示设备代码，请在官方验证页面输入。</li></ol><p>若平台尚未配置，请联系站点 Owner。不要向管理员发送邮箱密码、验证码或令牌。</p></section><section class="ih-card"><h2>阅读与整理邮件</h2><p>桌面端左侧导航按邮件、管理、系统分组；手机端用底部五项导航切换概览、工作台、验证码、账户和我的，顶部「⋯」可打开全部页面。概览顶部四张数据卡汇总未读、今日验证码、邮箱账户与通知渠道，下方按邮箱、发件人、日期、未读或收藏筛选邮件。勾选邮件或选择当前页后，可以批量标记已读、未读和收藏；这些标记仅作用于本站。</p><p>验证码可一键复制，是否有效以发件方为准。</p></section><section class="ih-card"><h2>设置自己的通知</h2><p>在“通知渠道”保存个人渠道，再配置邮箱、发件人、关键词规则。免打扰按所选时区暂缓通知，结束后自动投递。渠道测试会立即发送。</p><p>到通知历史查看失败原因和重试安排。</p></section><section class="ih-card"><h2>弱网与离线暂存</h2><p>断网时标记已读、收藏、改分类或删除本站副本，操作会暂存在本机，联网后自动重试。发信永不排队：发信结果未确认时，请先检查已发送邮件再重试。</p></section><section class="ih-card"><h2>授权异常与账户安全</h2><p>网络异常可重试同步；授权失效可重新授权。全站连接器未配置或配置有误时，请联系站点 Owner。</p><p>在个人中心保存恢复码、管理共享链接；不再使用邮箱时可撤销授权。开启发信权限后需要重新授权。</p></section></div>';
      foldGuideCards(s);
      return s;
    }
    s.innerHTML = en
      ? '<div class="ih-section-head"><div><h1>Use and updates</h1><p class="ih-section-copy">The project directory depends on your deployment; the guide example is /opt/inbox-harbor. With controlled upgrades enabled, install signed releases from the admin console and do not mix in plain source updates.</p></div></div><div class="ih-guide-grid"><section class="ih-card"><h2>Controlled upgrades (recommended)</h2><p>After enabling the separate upgrade service, check for updates under "Admin → System version" and install the signed release; upgrades replace only the app image. If it is not enabled, follow the controlled-upgrade section of the operations manual to set up the service and release public key first.</p><pre class="ih-command">systemctl status inboxharbor-updater</pre><p class="ih-muted">Once controlled upgrades are on, do not update the same instance from source, or signature checks and rollback are bypassed.</p></section><section class="ih-card"><h2>First Docker start</h2><pre class="ih-command">cd /opt/inbox-harbor\ndocker compose build --pull\ndocker compose up -d\ndocker compose ps\ndocker compose exec -T inboxharbor npm run credentials</pre><p class="ih-muted">Node.js is not needed on the host; the app generates its admin token automatically.</p></section><section class="ih-card"><h2>IMAP IDLE watching</h2><p>IMAP IDLE watching is on by default for healthy IMAP accounts (inbox and junk folder) and can be turned off under "Admin → Automatic fetching". Polling remains the fallback when IDLE is unavailable.</p></section><section class="ih-card"><h2>Before upgrading</h2><p>Create a manual backup in the admin console and download-verify it, confirm the master key can be retrieved separately, and note the current version. Plain source updates are only for deployments without the upgrade service; see the operations manual and do not mix the two.</p></section><section class="ih-card"><h2>Running without Docker</h2><pre class="ih-command">cd /opt/inbox-harbor\nnode --version\nnpm ci --omit=dev\nnpm start</pre><p class="ih-muted">Node v24 or newer is required; closing the terminal stops the app. Docker is recommended for production.</p></section></div>'
      : '<div class="ih-section-head"><div><h1>使用与更新</h1><p class="ih-section-copy">桌面端左侧导航按邮件、管理、系统分组，顶部胶囊栏含全局搜索、隐私模式与写邮件；手机端底部五项导航切换常用页面，顶部「⋯」打开全部页面。项目目录以实际部署为准，部署指南示例为 /opt/inbox-harbor。已启用受控升级时，优先在后台安装签名版本，不要混用普通源码更新。</p></div></div><div class="ih-guide-grid"><section class="ih-card"><h2>受控升级（推荐）</h2><p>启用独立升级服务后，在“管理后台 → 系统版本”检查更新并安装签名版本；升级只替换应用镜像。未启用时，先按运维手册的“受控升级”一节配置独立服务与发布公钥。</p><pre class="ih-command">systemctl status inboxharbor-updater</pre><p class="ih-muted">受控升级启用后，不要再用普通源码更新方式更新同一实例，以免绕过签名校验与回滚。</p></section><section class="ih-card"><h2>首次 Docker 手动启动</h2><pre class="ih-command">cd /opt/inbox-harbor\ndocker compose build --pull\ndocker compose up -d\ndocker compose ps\ndocker compose exec -T inboxharbor npm run credentials</pre><p class="ih-muted">不需要在宿主机安装 Node.js；程序会自动生成管理口令。</p></section><section class="ih-card"><h2>IMAP IDLE 监听</h2><p>IMAP IDLE 监听默认开启（收件箱与垃圾箱），可在“管理后台 → 全站自动收信”关闭。IDLE 不可用时仍按轮询取件。</p></section><section class="ih-card"><h2>更新前核对</h2><p>升级前先在后台创建手动备份并下载校验，确认主密钥可独立取回，再记录当前版本。普通源码更新仅适用于未启用独立升级服务的部署，具体步骤见运维手册，不要与受控升级混用。</p></section><section class="ih-card"><h2>非 Docker 临时运行</h2><pre class="ih-command">cd /opt/inbox-harbor\nnode --version\nnpm ci --omit=dev\nnpm start</pre><p class="ih-muted">Node 必须为 v24 或更高；关闭终端后程序会停止，生产环境建议使用 Docker。</p></section></div>';
    foldGuideCards(s);
    return s;
  }
  async function firstSync(account) {
    const epoch = sessionEpoch;
    const card = element("section","ih-card");
    card.id = "ih-first-sync";
    card.style.overflowWrap = "anywhere";
    const title = element("strong","",account.username + " · 已授权");
    const message = element("p","ih-muted","正在同步收件箱…");
    message.setAttribute("role","status");
    const action = element("button","ih-button ih-button-quiet","查看邮箱状态");
    action.type = "button";
    action.onclick = () => show("accounts");
    const close = element("button","ih-button ih-button-quiet","关闭");
    close.type = "button";
    close.onclick = () => card.remove();
    card.append(title,message,action," ",close);
    document.getElementById("ih-first-sync")?.remove();
    document.getElementById("ih-mail-categories").before(card);
    if (account.readEnabled === false || account.syncEnabled === false) {
      message.textContent = "收信或同步已关闭。请在邮箱账户中开启后取件。";
      return;
    }
    try {
      const result = await request("/api/accounts/fetch-mail", {method:"POST",body:JSON.stringify({ids:[account.id]})});
      if (epoch !== sessionEpoch) return;
      const item = result.results?.find(row => row.accountId === account.id);
      message.textContent = item?.ok
        ? (item.joinedSync ? "已完成正在运行的同步任务。" : "同步完成，本次新增 " + (item.archivedCount ?? item.newMailCount) + " 封。")
        : (item?.skipped ? "已跳过同步。" : "本次同步未完成。") + (item?.health?.hint || "请检查邮箱状态并重新取件。");
      if (mailState.account === account.username && !mailState.searchTimer && !mailState.selectedIds.length) await loadMailPage(mailState.page);
    } catch {
      message.textContent = "未能确认同步结果，请检查网络或前往邮箱账户手动取件。";
    }
  }
  async function load(authorizedId) {
    const loadSequence = ++activeLoadSequence;
    const epoch = sessionEpoch;
    try {
      const [accounts, notices] = await Promise.all([
        request("/api/accounts"),
        request("/api/v1/notifications").catch(() => null),
      ]);
      if (loadSequence !== activeLoadSequence || !currentUser) return;
      try { const validAccounts = new Set((accounts.accounts||[]).map(a=>a.username)); if(mailState.account !== "全部" && !validAccounts.has(mailState.account)) mailState.account="全部"; } catch {}
      renderAccounts(accounts.accounts);
      updateHealth(accounts.accounts);
      mailState.accounts = accounts.accounts || [];
      paintOverviewStats();
      const linked = authorizedId && mailState.accounts.find(a => a.id === authorizedId);
      if (linked) {
        clearTimeout(mailState.searchTimer);
        Object.assign(mailState,{category:"全部",account:linked.username,query:"",sender:"",dateFrom:"",dateTo:"",unread:"",starred:"",page:1,selectedIds:[],selectedId:"",searchTimer:null});
        writePreferences();
        show("overview");
        renderMailCenter([],mailState.accounts);
        void firstSync(linked);
      }
      const resume=linked?null:resumeReading();
      await loadMailPage(resume?.page||mailState.page||1,resume?"resume":"initial",resume);
      if (loadSequence !== activeLoadSequence || epoch !== sessionEpoch || !currentUser) return;
      if (currentUser.role === "owner") loadConnectors().catch(() => {});
      else loadConnectorStatus();
      if (notices) { catalog = notices.catalog; config = {...notices.configuration,services:notices.pushServices}; renderChannels(); paintOverviewStats(); if (document.getElementById("ih-rules-list")) { if(rulesLoaded){const draft=captureNotificationRules();document.getElementById("ih-rules-list").replaceChildren();draft.forEach(addNotificationRule);}else loadNotificationRules().catch(()=>{}); } loadNotificationHistory().catch(()=>{}); }
      loadUserAreas().catch(() => {});

    } catch (err) {
      if (epoch !== sessionEpoch) return;
      toastError(err);
      if (/口令/.test(err.message)) lock();
    }
  }
  // Account rendering is defined once below, together with filtering and paging.
  async function authorize(a) {
    if (a.provider === "google") {
      const r = await request(
        `/api/auth/google/url?id=${encodeURIComponent(a.id)}`,
      );
      location.assign(r.url);
      return;
    }
    if (a.provider !== "microsoft")
      throw new Error(uiText("当前仅支持 Google 与 Microsoft OAuth","Only Google and Microsoft OAuth are supported."));
    const popup = window.open("about:blank", "_blank");
    if (popup) popup.opener = null;
    try {
      const r = await request("/api/auth/microsoft/device-code", {
        method: "POST",
        body: JSON.stringify({ accountId: a.id }),
      });
      if (!popup) {
        throw new Error(uiText("浏览器阻止了授权窗口，请允许本站弹出窗口后重试。","Allow pop-ups for this site and try again."));
      }
      popup.location.replace(r.verificationUri);
      const deadline =
        Date.now() +
        Math.min(Number(r.expiresIn || 600) * 1000, 10 * 60 * 1000);
      toast(uiText(`Microsoft 授权页面已打开。\n请在页面输入设备代码：${r.userCode}`,`The Microsoft authorization page is open. Enter this device code: ${r.userCode}`));
      await new Promise((resolve, reject) => {
        const poll = async () => {
          if (popup.closed) {
            reject(new Error(uiText("授权窗口已关闭，授权已取消。","Authorization cancelled because the window was closed.")));
            return;
          }
          if (Date.now() >= deadline) {
            reject(new Error(uiText("Microsoft 授权已超时，请重新开始。","Microsoft authorization timed out. Start again.")));
            return;
          }
          try {
            const p = await request("/api/auth/microsoft/poll-device-token", {
              method: "POST",
              body: JSON.stringify({ deviceCode: r.deviceCode }),
            });
            if (p.status === "completed") {
              resolve();
              return;
            }
            if (p.status === "failed") {
              reject(new Error(p.error || uiText("Microsoft 授权失败","Microsoft authorization failed")));
              return;
            }
            setTimeout(poll, 5000);
          } catch (error) {
            reject(error);
          }
        };
        setTimeout(poll, 5000);
      });
      if (!popup.closed) popup.close();
      await load(a.id);
    } catch (error) {
      if (popup && !popup.closed) popup.close();
      throw error;
    }
  }
  function renderChannels() {
    document.getElementById("ih-rule-preview")?.dispatchEvent(new Event("reset-preview"));
    const list = document.getElementById("ih-channel-list");
    list.textContent = "";
    Object.entries(catalog).forEach(([type, meta]) => {
      // Members can use only provider-controlled endpoints.  The server
      // enforces the same rule; this is an intentionally clear UI affordance.
      if (currentUser?.role !== "owner" && ["email", "webhook"].includes(type)) return;
      const service=["ntfy","gotify"].includes(type)?config.services?.[type]:null;
      if(["ntfy","gotify"].includes(type)&&!service?.url)return;
      const existing=config.channels.find(c=>c.type===type);
      const changed=service&&existing&&existing.serviceId!==service.id;
      const saved=changed?null:existing;
      const card = element("div", "ih-channel");
      const top = element("div", "ih-channel-top");
      top.append(
        element("div", "ih-channel-name", `${meta.icon}  ${meta.name}`),
      );
      const actions = element("div", "ih-channel-actions");
      const test = element("button", "ih-test", "测试");
      mailLabel(test,"测试","Test");
      test.type = "button";test.disabled=!featureOn("notifications");
      const on = document.createElement("input");
      on.type = "checkbox";
      mailLabel(on,"启用 "+meta.name,"Enable "+meta.name,"aria-label");
      on.checked = !!saved?.enabled;
      actions.append(test, on);
      top.append(actions);
      if(service){
        card.dataset.serviceId=service.id;
        const note=element("p","ih-muted",service.url+(changed?" · 服务已变更，请重新填写配置并启用。":"")+" · "+meta.guide);
        note.style.overflowWrap="anywhere";card.append(note);
      }
      const fields = element("div", "ih-fields");
      meta.fields.forEach((f) => {
        const wrap = element("div", "ih-field");
        const label = element("label", "", f.label);
        const input = document.createElement("input");
        input.placeholder = saved?.configured?.[f.key]
          ? "已配置；留空则保持不变"
          : f.placeholder;
        input.dataset.key = f.key;
        input.type = "password";
        if (currentUser?.role !== "owner" && type === "bark" && f.key === "serverUrl") {
          input.disabled = true;
          input.placeholder = "成员仅可使用官方 api.day.app";
          input.title = "成员不能配置自定义 Bark 服务地址";
          mailLabel(input,input.placeholder,"Members can only use api.day.app","placeholder");
          mailLabel(input,input.title,"Members cannot configure a custom Bark URL","title");
        }
        else if(saved?.configured?.[f.key])mailLabel(input,input.placeholder,"Configured. Leave blank to keep unchanged.","placeholder");
        wrap.append(label, input);
        fields.append(wrap);
      });
      test.onclick = async (event) => {
        event.stopPropagation();
        const values = Object.fromEntries([...fields.querySelectorAll("input")].filter(input => input.value).map(input => [input.dataset.key, input.value]));
        const status = element("small","ih-inline-feedback"); status.setAttribute("role","status"); test.parentElement.querySelector(".ih-inline-feedback")?.remove(); test.parentElement.append(status);
        test.disabled=true; mailLabel(test,"测试中…","Testing…");mailLabel(status,"正在发送测试通知…","Sending test notification…");
        try { const result=await request(`/api/v1/notifications/${type}/test`,{method:"POST",body:JSON.stringify({config:values,serviceId:card.dataset.serviceId})}); mailLabel(status,result.message||"测试请求已接受。",result.message&&!/^测试请求已接受。?$/.test(result.message)?result.message:"Test request accepted."); status.className="ih-inline-feedback success"; }
        catch(error) { statusError(status,error); status.className="ih-inline-feedback error"; }
        finally { test.disabled=false; mailLabel(test,"测试","Test"); if(test.isConnected)loadNotificationHistory(1); }
      };
      const privacy=element("label","ih-field-label","通知内容");
      const mode=element("select","ih-disclosure");
      mode.setAttribute("aria-label",meta.name+" 通知内容");
      for(const [key,label] of [["private","仅提醒（默认）"],["summary","邮件摘要"],["link","邮件摘要与免登录全文链接"]])mode.append(new Option(label,key));
      Array.from(mode.options).forEach(notificationWord);mailLabel(mode,meta.name+" 通知内容",meta.name+" notification content","aria-label");
      mode.value=saved?.disclosure||"private";
      const hint=element("small","ih-muted");
      const explain=()=>{mailLabel(hint,mode.value==="private"?"仅显示站点名称、新邮件提示和登录入口。":mode.value==="link"?"链接持有者可免登录查看全文。全站暂停分享时仅发送摘要。":"包含账户、发件人、时间、主题和最多 240 字摘要，可能含验证码。",mode.value==="private"?"Only the site name, a new mail alert and a sign-in link.":mode.value==="link"?"Anyone with the link can read the message without signing in. Only the summary is sent while sharing is paused.":"Includes account, sender, time, subject and up to 240 characters. May include verification codes.");};
      mode.onchange=explain;explain();
      privacy.append(mode,hint);
      mailLabel(privacy,"通知内容","Notification content","first");
      privacy.onclick=e=>e.stopPropagation();
      const channelBody=element("div","ih-channel-body");
      channelBody.hidden=true;
      channelBody.append(fields,privacy);
      const configure=element("button","ih-button ih-button-quiet ih-channel-config","配置");
      configure.type="button";
      configure.setAttribute("aria-expanded","false");
      mailLabel(configure,"配置","Configure");
      configure.onclick=e=>{
        e.stopPropagation();
        channelBody.hidden=!channelBody.hidden;
        configure.setAttribute("aria-expanded",String(!channelBody.hidden));
        mailLabel(configure,channelBody.hidden?"配置":"收起配置",channelBody.hidden?"Configure":"Hide settings");
      };
      card.append(top,configure,channelBody);
      card.onclick = () => {
        const guide = document.getElementById("ih-channel-guide");
        guide.textContent = "";
        const close = element("button", "ih-guide-close", "关闭");
        mailLabel(close,"关闭","Close");
        close.type = "button";
        close.onclick = (event) => {
          event.stopPropagation();
          guide.classList.remove("open");
        };
        guide.append(
          close,
          element("h3", "", meta.name),
          element("p", "", meta.guide),
          element(
            "code",
            "ih-example",
            meta.fields
              .map((field) => `${field.label}: ${field.placeholder}`)
              .join("\n"),
          ),
        );
        guide.classList.add("open");
      };
      card.dataset.type = type;
      list.append(card);
    });
    if (currentUser?.role !== "owner") {
      const note = element("p", "ih-section-copy", "仅 Owner（宿主机运营者）可配置 SMTP、通用 Webhook 与自定义 Bark 服务地址；成员和管理员可使用官方推送服务及站点已配置的 ntfy、Gotify。");
      mailLabel(note,note.textContent,"Only the owner can configure SMTP, generic webhooks and custom Bark URLs. Members and admins can use official push services and site-configured ntfy or Gotify.");
      list.prepend(note);
    }
    document.getElementById("ih-share-days").value = config.shareLinkDays || 30;
    document.getElementById("ih-save").onclick = saveChannels;
  }
  async function saveChannels() {
    const channels = [...root.querySelectorAll(".ih-channel")].map((card) => ({
      id: config.channels.find((c) => c.type === card.dataset.type)?.id,
      type: card.dataset.type,
      enabled: card.querySelector(".ih-channel-top input").checked,
      disclosure:card.querySelector(".ih-disclosure").value||"private",
      serviceId:card.dataset.serviceId,
      config: Object.fromEntries(
        [...card.querySelectorAll(".ih-field input")]
          .filter((x) => x.value)
          .map((x) => [x.dataset.key, x.value]),
      ),
    })).filter(c=>c.id||c.enabled||Object.keys(c.config).length);
    const exposed=channels.filter(c=>c.disclosure!=="private");
    if(exposed.length){
      const names=exposed.map(c=>catalog[c.type].name+"（"+(c.disclosure==="link"?"摘要及免登录全文链接":"摘要")+"）").join("、");
      if(!confirmAction(uiText("以下渠道将收到邮件信息，包括待重试通知："+names+"。账户、发件人、主题及摘要可能包含验证码。免登录链接持有者可查看全文。确认保存？","These channels will receive mail details, including pending retries: "+exposed.map(c=>catalog[c.type].name+(c.disclosure==="link"?" (summary and public link)":" (summary)")).join(", ")+". Account, sender, subject and summary may contain verification codes. Anyone with a public link can read the full message. Save changes?")))return;
      for(const channel of exposed)channel.confirmDisclosure=true;
    }
    try {
      await request("/api/v1/notifications", {
        method: "PUT",
        body: JSON.stringify({
          includeFullBody: false,
          shareLinkDays: Number(document.getElementById("ih-share-days").value) || 30,
          channels,
        }),
      });
      toast(uiText("通知设置已保存","Notification settings saved"),"success");
      load();
    } catch (e) {
      toastError(e);
    }
  }
  let healthCount=0,healthTimer,healthVersion=0;
  function stopHealthWatch(){
    clearInterval(healthTimer);healthVersion++;healthCount=0;
  }
  function updateHealth(accounts){
    healthVersion++;
    healthCount=accounts.filter(a=>a.attentionRequired).length;
    drawHealth();
  }
  function drawHealth(){
    const box=root.querySelector("#ih-account-health");
    if(!box)return;
    const filtered=statusFilter==="attention"&&root.querySelector("#ih-accounts.active");
    box.hidden=!healthCount&&!filtered;
    const copy=healthCount?uiText(healthCount+" 个邮箱需要处理，请检查授权或同步状态。",healthCount+" mailboxes need attention. Check access and sync status."):uiText("当前没有需要处理的邮箱。","No mailbox issues detected.");
    if(box.firstChild.textContent!==copy)box.firstChild.textContent=copy;
    box.querySelector("[data-inspect]").textContent=uiText("查看异常","Review issues");
    box.querySelector("[data-inspect]").hidden=!healthCount&&!filtered;
    if(filtered)box.querySelector("[data-inspect]").textContent=uiText("刷新异常列表","Refresh issues");
    box.querySelector("[data-clear]").hidden=!filtered;
    box.querySelector("[data-clear]").textContent=uiText("显示全部邮箱","Show all mailboxes");
  }
  function healthBanner(){
    const box=element("aside","ih-card ih-org-bar");
    box.id="ih-account-health";box.hidden=true;
    const label=element("span"),inspect=element("button","ih-button"),clear=element("button","ih-button ih-button-quiet");
    label.setAttribute("role","status");
    inspect.dataset.inspect="";clear.dataset.clear="";
    box.append(label,inspect,clear);
    async function view(onlyIssues){
      const selected=()=>root.querySelector("#ih-accounts-list")?.selectionKey?.()||"";
      if(selected()&&!confirmAction(uiText("切换列表会清除已勾选的邮箱，继续吗？","Clear the current mailbox selection?")))return;
      const sequence=activeLoadSequence,epoch=sessionEpoch,selection=selected(),origin=root.querySelector(".ih-page.active");
      inspect.disabled=clear.disabled=true;
      try{
        const data=await request("/api/accounts");
        if(epoch!==sessionEpoch||!box.isConnected||sequence!==activeLoadSequence||selection!==selected()||origin!==root.querySelector(".ih-page.active"))return;
        searchQuery=groupFilter="";providerFilter="all";statusFilter=onlyIssues?"attention":"all";accountPage=1;
        show("accounts");
        updateHealth(data.accounts);
        renderAccounts(data.accounts);
        window.scrollTo({top:0,behavior:"instant"});
      }catch(error){if(box.isConnected)label.textContent=uiText("读取失败，请重试。","Unable to load mailboxes. Try again.");}
      finally{inspect.disabled=clear.disabled=false;}
    }
    inspect.onclick=()=>view(true);clear.onclick=()=>view(false);
    return box;
  }
  async function checkHealth(){
    if(!currentUser||document.hidden||navigator.onLine===false||document.getElementById("ih-privacy-screen")?.open)return;
    const version=++healthVersion;
    try{
      const result=await request("/api/v1/account-health");
      if(version!==healthVersion||!currentUser)return;
      healthCount=result.count;drawHealth();
    }catch{} // Preserve the last known count while offline.
  }
  function startHealthWatch(){
    stopHealthWatch();
    healthTimer=setInterval(checkHealth,60000);
  }
  window.addEventListener("online",checkHealth);
  document.addEventListener("visibilitychange",checkHealth);
  let allAccounts = [];
  let accountPage = 1;
  let pageSize = 10;
  let providerFilter = "all";
  let statusFilter = "all";
  let searchQuery = "";
  const providerNames = { imap: "IMAP",
    microsoft: "Microsoft",
    google: "Google",
    qq: "历史账户",
    netease: "历史账户",
    other: "历史账户",
  };
  const statusNames = {
    active: "已授权",
    pending: "待授权",
    invalid: "授权失效",
    unsupported: "暂未支持",
  };
    const accountWords=new Map(Object.entries({
    全部状态:"All statuses",需要处理:"Needs attention",已授权:"Authorized",待授权:"Pending authorization",授权失效:"Authorization expired",历史账户:"Legacy account",暂未支持:"Unsupported",
    邮箱账户:"Mail accounts",服务商:"Provider",状态:"Status",权限:"Permissions",最近检查:"Last check",操作:"Actions",
    读取:"Read",发信:"Send",同步:"Sync",通知:"Notifications",整理:"Organize",已置顶:"Pinned",待连接:"Setup required",未配置发信:"Sending not configured",仅可清理:"Removal only",
    调整分组:"Change group",暂停同步:"Pause sync",恢复同步:"Resume sync",暂停通知:"Mute notifications",恢复通知:"Resume notifications",立即取件:"Fetch now",检测连接:"Test connection",导出资料:"Export profiles",
    重新授权:"Reauthorize",重试同步:"Retry sync",配置连接器:"Configure connectors",联系管理员:"Contact admin",检查权限:"Check permissions",
    取件:"Fetch",授权:"Authorize",删除:"Remove",撤销授权:"Revoke access",完成连接:"Finish setup",请填写专用密码:"Enter an app password"
  }));
  function bindAccountWord(node){
    const zh=node.textContent;
    return mailLabel(node,zh,accountWords.get(zh)||zh);
  }
  function createSwitch(account, field, label) {
    const wrap = element("label", "ih-switch");
    const input = document.createElement("input");
    input.type = "checkbox";
    if(field==="sendEnabled"){input.dataset.siteFeature="sending";input.disabled=!featureOn("sending");}
    input.checked =
      (field === "readEnabled" || field==="notificationsEnabled")
        ? account[field] !== false
        : account[field] === true;
    input.setAttribute("aria-label", `${label} ${account.username}`);
    const track = element("span", "ih-switch-track");
    wrap.append(input, track, element("span", "ih-switch-label", label));
    bindAccountWord(wrap.lastChild);
    mailLabel(input,input.getAttribute("aria-label"),accountWords.get(label)+" "+account.username,"aria-label");
    input.onchange = async () => {
      input.disabled = true;
      try {
        if(field==="notificationsEnabled")await organize([account.id],{notificationsEnabled:input.checked});
        else await request(
          `/api/accounts/${encodeURIComponent(account.id)}/permissions`,
          { method: "PUT", body: JSON.stringify({ [field]: input.checked }) },
        );
        account[field] = input.checked;
        if (
          account.provider !== "imap" && field === "sendEnabled" &&
          input.checked &&
          account.status === "active"
        ) {
          toast(
            uiText("发信权限已开启，请点击“授权”重新完成 OAuth，授权平台才会授予发信范围。","Sending enabled. Select Authorize again to grant OAuth permission to send mail."),
          );
        }
      } catch (error) {
        input.checked = !input.checked;
        toastError(error);
      } finally {
        input.disabled = false;
      }
    };
    return wrap;
  }
  function pushSettings(){
    const box=element("section","ih-card"),url="/api/v1/system/push-services";
    box.id="ih-push-services";
    box.innerHTML='<h2>ntfy 与 Gotify 推送服务</h2><p>仅填可信的公网 HTTPS 服务根地址，可带路径前缀。仅支持 443 端口和公网 IPv4。地址会展示给全站成员，请勿填写令牌。留空停用。</p><label class="ih-field-label">ntfy 服务地址<input type="url" name="ntfy" placeholder="https://ntfy.example.org" disabled></label><label class="ih-field-label">Gotify 服务地址<input type="url" name="gotify" placeholder="https://push.example.org" disabled></label><button class="ih-button" disabled>保存推送服务</button><p role="status"></p>';
    const button=box.querySelector("button"),fields=Array.from(box.querySelectorAll("input")),status=box.querySelector("[role=status]");
    mailLabel(box.firstChild,box.firstChild.textContent,"ntfy and Gotify push services");
    mailLabel(box.children[1],box.children[1].textContent,"Use trusted public HTTPS service base URLs. Path prefixes are supported. Only public IPv4 and port 443 are allowed. All members can see these URLs. Never include tokens. Leave blank to disable.");
    for(const field of fields){
      const label=field.parentElement;
      mailLabel(label,label.firstChild.nodeValue,field.name==="ntfy"?"ntfy service URL":"Gotify service URL","first");
    }
    mailLabel(button,button.textContent,"Save push services");
    let revision;
    async function run(save){
      if(save&&!confirmAction(uiText("变更地址会暂停对应渠道。所有用户需重新填写该渠道的配置并启用，确认继续？","Changing an address pauses the corresponding channel. All users must reconfigure and enable it again. Continue?")))return;
      button.disabled=true;fields.forEach(x=>x.disabled=true);
      try{
        const input=Object.fromEntries(fields.map(x=>[x.name,x.value.trim()]));
        const data=await request(url,save?{method:"PUT",body:JSON.stringify({...input,revision})}:{});
        if(!box.isConnected)return;
        revision=data.revision;
        fields.forEach(x=>x.value=data[x.name].url);
        mailLabel(status,save?"已保存。请到通知渠道完成配置。":"",save?"Saved. Finish setup in Notifications.":"");
        if(save)load();
      }catch(e){mailLabel(status,e.message,e.message);}
      finally{button.disabled=revision===undefined;fields.forEach(x=>x.disabled=button.disabled);}
    }
    button.onclick=()=>run(true);
    run(false);
    return box;
  }
  function imapSettings(){
    const box=element("section","ih-card");
    box.innerHTML='<h2>自定义邮箱服务器</h2><p>每行填写邮箱域名、IMAP 主机和可选 SMTP 主机，以空格分隔；主机可带 :端口 与 /tls、/starttls（加 6 优先 IPv6），如 imap.example.org:143/starttls smtp.example.org:587/starttls。仅允许公网 IPv4/IPv6 且必须 TLS（隐式或 STARTTLS）。只添加你信任的服务商，移除映射将停止对应连接。</p><textarea rows="4" style="width:100%" aria-label="自定义邮箱服务器" placeholder="example.org imap.example.org smtp.example.org" disabled></textarea><button class="ih-button" disabled>保存服务器</button><p role="status"></p>';
    const input=box.querySelector("textarea"),save=box.querySelector("button"),status=box.querySelector("p[role]");
    box.id="ih-imap-settings";
    mailLabel(box.firstChild,"自定义邮箱服务器","Custom mail servers");
    mailLabel(box.children[1],box.children[1].textContent,"Enter one domain per line followed by the IMAP host and optional SMTP host, separated by spaces. Hosts may carry :port and /tls or /starttls (append 6 to prefer IPv6), e.g. imap.example.org:143/starttls. Only public IPv4/IPv6 with mandatory TLS (implicit or STARTTLS) is allowed. Add trusted providers only. Removing a mapping stops affected connections.");
    mailLabel(input,"自定义邮箱服务器","Custom mail servers","aria-label");
    mailLabel(save,"保存服务器","Save servers");
    request("/api/v1/imap-servers").then(data=>{input.value=data.rules||"";save.disabled=input.disabled=false;}).catch(()=>mailLabel(status,"读取失败，请刷新重试。","Could not load servers. Refresh to retry."));
    save.onclick=async()=>{
      save.disabled=input.disabled=true;
      mailLabel(status,"正在保存…","Saving…");
      try{await request("/api/v1/imap-servers",{method:"PUT",body:JSON.stringify({rules:input.value})});mailLabel(status,"服务器设置已保存。","Server settings saved.");;}
      catch(error){statusError(status,error);}
      finally{save.disabled=input.disabled=false;}
    };
    return box;
  }
  function openCsv(){
    const dialog=element("dialog","ih-dialog"),box=element("section","ih-dialog-card");
    box.innerHTML=`<div class="ih-dialog-head"><h2>${uiText("批量导入邮箱","Import mail accounts")}</h2><button class="ih-dialog-close" aria-label="${uiText("关闭","Close")}">×</button></div>
      <p>${uiText("下载模板后填写邮箱地址、服务商（google、microsoft 或 imap）、分组、备注和标签。多个标签用 | 分隔。每个邮箱一行，最多 100 行。","Download the template and enter the address, provider (google, microsoft or imap), group, note and tags. Separate tags with |. Use one row per account, up to 100 rows.")}</p>
      <p>${uiText("文件将发送到本站预检。请勿填写密码或令牌。导入后仍需单独授权或连接，已有邮箱不会被覆盖。","This site will receive the file for validation. Do not include passwords or tokens. Connect or authorize each account after import. Existing accounts will be skipped.")}</p>
      <a download="mailboxes.csv">${uiText("下载 CSV 模板","Download CSV template")}</a>
      <label class="ih-field-label">${uiText("选择 UTF-8 CSV 文件","Choose a UTF-8 CSV file")}<input type="file" accept=".csv,text/csv"></label>
      <p role="status"></p><div style="max-height:30vh;overflow:auto;overflow-wrap:anywhere"></div>
      <button class="ih-button" disabled>${uiText("确认导入","Confirm import")}</button>`;
    box.querySelector("a").href="data:text/csv;charset=utf-8,"+encodeURIComponent("\ufeffusername,provider,groupName,remark,tags\r\n");
    const file=box.querySelector("input"),status=box.querySelector("[role=status]"),list=status.nextElementSibling,save=list.nextElementSibling,close=box.querySelector("button");
    let csv="",digest="",sequence=0;
    close.onclick=()=>dialog.close();
    dialog.oncancel=e=>{if(file.disabled)e.preventDefault();};
    dialog.onclose=()=>{sequence++;csv="";dialog.remove();};
    file.onchange=async()=>{
      const seq=++sequence,selected=file.files[0];
      save.disabled=true;save.textContent=uiText("确认导入","Confirm import");list.replaceChildren();
      if(!selected||selected.size>65536){status.textContent=uiText("请选择不超过 64 KiB 的 CSV 文件。","Choose a CSV file up to 64 KiB.");return;}
      status.textContent=uiText("正在检查…","Checking…");
      try{
        const source=await selected.text();
        if(seq!==sequence)return;
        if(!/^username,provider,groupName,remark,tags(?:\r|\n)/.test(source))throw Error(uiText("表头不匹配，请使用下载的模板。文件未上传。","Unexpected header. Use the downloaded template. No file was uploaded."));
        const result=await request("/api/accounts/csv",{method:"POST",body:JSON.stringify({csv:source})});
        if(seq!==sequence)return;
        csv=source;digest=result.digest;
        const counts={ready:0,duplicate:0,error:0};
        for(const row of result.rows){
          counts[row.state]++;
          list.append(element("p","",uiText("第 "+row.line+" 行 · ","Row "+row.line+" · ")+(row.username||"")+" "+(row.provider||"")+" · "+row.message));
        }
        status.textContent=uiText("可导入 "+counts.ready+" · 重复 "+counts.duplicate+" · 错误 "+counts.error,"Ready "+counts.ready+" · Duplicates "+counts.duplicate+" · Errors "+counts.error);
        save.disabled=!counts.ready;save.textContent=uiText("导入 "+counts.ready+" 个邮箱","Import accounts ("+counts.ready+")");
      }catch(error){if(seq===sequence)statusError(status,error);}
    };
    save.onclick=async()=>{
      file.disabled=close.disabled=save.disabled=true;
      try{
        const out=await request("/api/accounts/csv",{method:"POST",body:JSON.stringify({csv,digest,confirm:true})});
        dialog.close();
        groupFilter="";providerFilter=statusFilter="all";searchQuery="";accountPage=1;
        mailLabel(document.getElementById("ih-fetch-summary"),"已导入 "+out.count+" 个邮箱，请逐一完成授权或连接。","Imported "+out.count+" accounts. Authorize or connect each one separately.");
        await load();
      }catch(error){statusError(status,error);file.value="";file.disabled=close.disabled=false;}
    };
    dialog.append(box);root.append(dialog);dialog.showModal();
  }
  function openImap(pending){
    const dialog=element("dialog","ih-dialog"),form=element("form","ih-dialog-card");
    form.autocomplete="off";
    form.innerHTML=`<div class="ih-dialog-head"><h2>${uiText("连接 IMAP 邮箱","Connect an IMAP account")}</h2><button type="button" aria-label="${uiText("关闭","Close")}" class="ih-dialog-close">×</button></div>
      <p class="ih-dialog-help">${uiText("仅在信任本站运营者时使用。服务器将加密保存凭据以定期收信。请勿输入 Google 登录密码。","Only proceed if you trust this site operator. The server stores encrypted credentials to fetch mail periodically. Never enter your Google sign-in password.")}</p>
      <p>${uiText("Gmail 先","For Gmail, ")}<a target="_blank" rel="noreferrer" href="https://myaccount.google.com/security">${uiText("启用两步验证","enable 2-Step Verification")}</a>${uiText("，再",", then ")}<a target="_blank" rel="noreferrer" href="https://myaccount.google.com/apppasswords">${uiText("创建应用专用密码","create an app password")}</a>${uiText("。其他邮箱请先在服务商设置中启用 IMAP 并生成授权码。",". For other providers, enable IMAP and generate an authorization code in your provider settings.")}</p>
      <label class="ih-field-label">${uiText("邮箱地址","Email address")}<input name="username" type="email" required autocomplete="off"></label>
      <label class="ih-field-label">${uiText("应用专用密码或授权码","App password or authorization code")}<input name="password" type="password" required autocomplete="new-password"></label>
      <label class="ih-field-label">${uiText("IMAP 服务器 · TLS 993","IMAP server · TLS 993")}<input name="imapHost" readonly></label>
      <label><input type="checkbox" name="sendEnabled" disabled>${uiText(" 同时启用 SMTP 发信"," Enable SMTP sending")}</label>
      <label class="ih-field-label">${uiText("SMTP 服务器 · TLS 465","SMTP server · TLS 465")}<input name="smtpHost" readonly></label>
      <p role="status">${uiText("正在读取服务器设置…","Loading server settings…")}</p><div class="ih-dialog-actions"><button type="submit" value="test" class="ih-button ih-button-quiet">${uiText("测试连接","Test connection")}</button><button type="submit" value="save" class="ih-button">${uiText("保存并同步","Save and sync")}</button></div>`;
    const {username,password,imapHost,smtpHost,sendEnabled}=form.elements,status=form.querySelector("[role=status]");
    let busy=false,servers;
    function match(){
      if(!servers)return;
      const domain=username.value.trim().toLowerCase().split("@")[1];
      const pair=Object.hasOwn(servers,domain)?servers[domain]:[];
      imapHost.value=pair[0]||"";smtpHost.value=pair[1]||"";
      const cfg=pair[2]||{};
      const describe=(c,fallback)=>c?` · ${c.security==="starttls"?"STARTTLS":"TLS"} ${c.port}${c.family===6?" · IPv6":""}`:fallback;
      imapHost.parentElement.firstChild.nodeValue=uiText("IMAP 服务器","IMAP server")+describe(cfg.imap," · TLS 993");
      smtpHost.parentElement.firstChild.nodeValue=uiText("SMTP 服务器","SMTP server")+describe(cfg.smtp," · TLS 465");
      sendEnabled.disabled=!pair[1]||!featureOn("sending");
      if(sendEnabled.disabled)sendEnabled.checked=false;
      status.textContent=domain&&!pair[0]?uiText("尚未配置此域名，请联系站点所有者。","Domain not configured. Contact the site owner."):"";
    }
    if(pending){username.value=pending.username;username.readOnly=true;}
    username.oninput=match;
    request("/api/v1/imap-servers").then(data=>{servers=data.servers;match();}).catch(()=>status.textContent=uiText("无法读取服务器配置，请重试。","Could not load server settings. Try again."));
    form.querySelector(".ih-dialog-close").onclick=()=>dialog.close();
    dialog.oncancel=e=>{if(busy)e.preventDefault();};
    dialog.onclose=()=>{password.value="";dialog.remove();};
    form.onsubmit=async e=>{
      e.preventDefault();if(busy)return;
      match();if(!imapHost.value)return;
      const verifyOnly=e.submitter?.value!=="save";
      const pair=servers?.[username.value.trim().toLowerCase().split("@")[1]]||[],cfg=pair[2]||{};
      const payload={pendingId:pending?.id,username:username.value.trim(),password:password.value,imapHost:imapHost.value,
        imapPort:cfg.imap?.port,imapSecurity:cfg.imap?.security,imapFamily:cfg.imap?.family,
        smtpHost:sendEnabled.checked?smtpHost.value:"",
        smtpPort:sendEnabled.checked?cfg.smtp?.port:undefined,smtpSecurity:sendEnabled.checked?cfg.smtp?.security:undefined,smtpFamily:sendEnabled.checked?cfg.smtp?.family:undefined,
        sendEnabled:sendEnabled.checked,verifyOnly};
      busy=true;
      const controls=Array.from(form.elements).filter(n=>!n.disabled);
      controls.forEach(n=>n.disabled=true);
      status.textContent=verifyOnly?uiText("正在测试连接…","Testing connection…"):uiText("正在核验并保存…","Verifying and saving…");
      try{
        const data=await request("/api/accounts/imap",{method:"POST",body:JSON.stringify(payload)});
        if(verifyOnly){status.textContent=uiText("连接成功，尚未保存。","Connected successfully. Nothing has been saved yet.");return;}
        password.value="";dialog.close();await load(data.accountId);
      }catch(error){statusError(status,error);}
      finally{busy=false;controls.forEach(n=>n.disabled=false);}
    };
    dialog.append(form);root.append(dialog);dialog.showModal();
  }
  function openAddAccounts() {
    const dialog = element("dialog", "ih-dialog");
    const form = element("form", "ih-dialog-card");
    form.method = "dialog";
    form.innerHTML =
      `<div class="ih-dialog-head"><div><h2>${uiText("添加邮箱","Add account")}</h2><p>${uiText("同一服务商可一次添加多个邮箱，每个账户分别完成 OAuth 授权。","Add multiple accounts from the same provider. Authorize each account separately via OAuth.")}</p></div><button type="button" class="ih-dialog-close" aria-label="${uiText("关闭","Close")}">×</button></div><label class="ih-field-label">${uiText("授权服务商","OAuth provider")}<select name="provider" required><option value="google">Google / Gmail</option><option value="microsoft">Microsoft / Outlook</option></select></label><label class="ih-field-label">${uiText("邮箱地址","Email addresses")}<textarea name="emails" rows="7" placeholder="name@gmail.com&#10;another@company.com" required></textarea></label><p class="ih-dialog-help">${uiText("支持换行、逗号或分号分隔。Google Workspace 和 Microsoft 365 自定义域请按实际登录平台选择。","Separate addresses with newlines, commas or semicolons. For custom Google Workspace and Microsoft 365 domains, choose your actual sign-in provider.")}</p><div class="ih-dialog-actions"><button type="button" class="ih-button ih-button-quiet">${uiText("取消","Cancel")}</button><button type="submit" class="ih-button">${uiText("添加账户","Add accounts")}</button></div>`;
    for(const opt of form.elements.provider.options)opt.disabled=!featureOn(opt.value);
    if(!featureOn("google"))form.elements.provider.value="microsoft";
    dialog.append(form);
    root.append(dialog);
    const close = () => {
      dialog.close();
      dialog.remove();
    };
    form.querySelector(".ih-dialog-close").onclick = close;
    form.querySelector(".ih-button-quiet").onclick = close;
    form.onsubmit = async (event) => {
      event.preventDefault();
      const values = new FormData(form);
      const emails = [
        ...new Set(
          String(values.get("emails"))
            .split(/[\s,;，；]+/)
            .map((v) => v.trim().toLowerCase())
            .filter(Boolean),
        ),
      ];
      if (!emails.length) {
        toast(uiText("请至少输入一个邮箱地址。","Enter at least one email address."));
        return;
      }
      const submit = form.querySelector("[type=submit]");
      submit.disabled = true;
      submit.textContent = uiText("正在添加…","Adding…");
      const results = await Promise.allSettled(
        emails.map((username) =>
          request("/api/accounts/add", {
            method: "POST",
            body: JSON.stringify({
              username,
              provider: values.get("provider"),
            }),
          }),
        ),
      );
      const failed = results.filter((result) => result.status === "rejected");
      if (failed.length) {
        submit.disabled = false;
        submit.textContent = uiText("添加账户","Add accounts");
        toast(
          uiText(`成功 ${emails.length - failed.length} 个，失败 ${failed.length} 个：${failed[0].reason.message}`,`${emails.length-failed.length} added, ${failed.length} failed: ${failed[0].reason.message}`),
        );
        return;
      }
      close();
      await load();
    };
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      close();
    });
    dialog.showModal();
  }
  let groupFilter = "";
  function groupHue(name){
    return Array.from(name).reduce((v,c)=>(v*31+c.codePointAt(0))%360,0);
  }
  async function organize(ids,changes){
    await request("/api/accounts/organize",{method:"PUT",body:JSON.stringify({ids,changes})});
    groupFilter="";
    await load();
  }
  function editAccounts(items){
    const one=items.length===1?items[0]:null;
    const dialog=element("dialog","ih-dialog"), form=element("form","ih-dialog-card");
    form.innerHTML=`<div class="ih-dialog-head"><h2></h2></div>
      <label class="ih-field-label">${uiText("分组","Group")}<input name="groupName" maxlength="40" list="ih-group-options" placeholder="${uiText("留空移出分组","Leave blank to remove from group")}"></label>
      <datalist id="ih-group-options"></datalist>
      ${one?`<label class="ih-field-label">${uiText("备注","Note")}<input name="remark" maxlength="120"></label><label class="ih-field-label">${uiText("标签（用逗号分隔，最多 10 个）","Tags (comma-separated, up to 10)")}<input name="tags"></label><label class="ih-field-label">${uiText("排序（0–9999，数字小的靠前）","Sort order (0–9999, lowest first)")}<input type="number" name="sortOrder" min="0" max="9999" required></label><label><input type="checkbox" name="pinned">${uiText(" 置顶邮箱"," Pin account")}</label>`:`<p>${uiText("只修改分组，保留每个邮箱的备注和标签。","Only groups will change. Notes and tags will be preserved.")}</p>`}
      <p role="status"></p><div class="ih-dialog-actions"><button type="button" class="ih-button ih-button-quiet">${uiText("取消","Cancel")}</button><button type="submit" class="ih-button">${uiText("保存整理","Save changes")}</button></div>`;
    form.querySelector("h2").textContent=one?one.username:uiText("调整 "+items.length+" 个邮箱的分组","Change group for "+items.length+" accounts");
    const fields=form.elements;
    for(const name of new Set(allAccounts.map(a=>a.groupName).filter(Boolean))) form.querySelector("datalist").append(new Option(name,name));
    fields.groupName.value=one?.groupName||"";
    if(one){
      fields.remark.value=one.remark||"";
      fields.tags.value=(one.tags||[]).join("，");
      fields.sortOrder.value=one.sortOrder??100;
      fields.pinned.checked=!!one.pinned;
    }
    form.querySelector("button").onclick=()=>dialog.close();
    dialog.onclose=()=>dialog.remove();
    form.onsubmit=async event=>{
      event.preventDefault();
      const changes={groupName:fields.groupName.value};
      if(one) Object.assign(changes,{remark:fields.remark.value,tags:fields.tags.value.split(/[,，]/).map(v=>v.trim()).filter(Boolean),sortOrder:Number(fields.sortOrder.value),pinned:fields.pinned.checked});
      const save=form.querySelector("[type=submit]");
      save.disabled=true;
      const list=document.getElementById("ih-accounts-list");
      if(list.batchSize){save.disabled=false;return;}
      list.batchSize=items.length;list.refreshBatch?.();
      try{await organize(items.map(a=>a.id),changes);dialog.close();}
      catch(error){form.querySelector("[role=status]").textContent=error.message;save.disabled=false;}
      finally{list.batchSize=0;list.refreshBatch?.();}
    };
    dialog.append(form);root.append(dialog);dialog.showModal();
  }
  function accountBatch(items,box,picks,filtered){
    const bar=element("div","ih-org-bar"),master=element("input"),label=element("label"),count=element("span","ih-muted");
    master.type="checkbox";master.disabled=!items.length;
    label.append(master," 选择本页");
    mailLabel(label," 选择本页"," Select page","last");
    const checks=new Map(),buttons=[];
    const selected=()=>filtered.filter(a=>picks.has(a.id));
    box.selectionKey=()=>picks.size?JSON.stringify([...picks]):"";
    const clear=mailLabel(element("button","ih-button ih-button-quiet"),"清空选择","Clear selection");
    clear.type="button";buttons.push(clear);
    const here=()=>items.filter(a=>picks.has(a.id)).length;
    const update=()=>{
      const n=picks.size,visible=here(),other=n-visible;
      mailLabel(count,"已选 "+n+" 个"+(other?"（其他页 "+other+" 个）":""),n+" selected"+(other?" ("+other+" on other pages)":""));
      master.checked=visible>0&&visible===items.length;
      master.indeterminate=visible>0&&visible<items.length;
      for(const [id,c] of checks)c.checked=picks.has(id);
      buttons.forEach(b=>b.disabled=!n||!!box.batchSize);
      master.disabled=!items.length||!!box.batchSize;
      checks.forEach(c=>c.disabled=!!box.batchSize);
      box.querySelectorAll(".ih-org-details button").forEach(el=>el.disabled=!!box.batchSize);
      if(box.batchSize)mailLabel(count,"正在处理 "+box.batchSize+" 个邮箱…","Processing "+box.batchSize+" accounts…");
    };
    const limit=()=>toast(uiText("一次最多选择 100 个邮箱，请分批操作。","Select up to 100 accounts per batch."),"error");
    master.onchange=()=>{
      if(master.checked&&picks.size+items.length-here()>100){update();limit();return;}
      for(const a of items)if(master.checked)picks.add(a.id);else picks.delete(a.id);
      update();
    };
    clear.onclick=()=>{picks.clear();update();};
    count.setAttribute("aria-live","polite");
    bar.append(clear,mailLabel(element("small","ih-muted"),"翻页保留选择，筛选或重载列表会清空。最多 100 个。","Selections persist across pages. Filtering or reloading clears them. Limit 100."));
    bar.append(label,count,element("small","ih-muted","暂停通知会停止该邮箱的新邮件提醒并取消待重试通知，已发出的请求无法撤回。"));
    mailLabel(bar.lastChild,bar.lastChild.textContent,"Muting stops new alerts and cancels pending retries. Requests already sent cannot be recalled.");
    for(const [name,action] of [["调整分组","group"],["暂停同步","pause"],["恢复同步","resume"],["暂停通知","mute"],["恢复通知","unmute"],["立即取件","fetch"],["检测连接","check"],["导出资料","export"]]){
      const button=element("button","ih-button ih-button-quiet",name);
    bindAccountWord(button);
      buttons.push(button);
      if(action==="export"){
        button.id="ih-export-profiles";
        button.style.display=featureOn("profileExport")?"":"none";
        button.title="最多 100 个邮箱，含地址、服务商、分组、备注、标签、置顶和排序，请妥善保管。";
    mailLabel(button,button.title,"Up to 100 accounts including addresses, providers, groups, notes, tags, pins and sort order. Keep the file private.","title");
      }
      button.type="button";
      button.onclick=async()=>{
        const rows=selected(), ids=rows.map(a=>a.id);
        if(box.batchSize||!ids.length||ids.length>100||!bar.isConnected)return;
        const other=ids.length-here();
        if(other>0&&!confirmAction(uiText("将对 "+ids.length+" 个邮箱执行“"+button.textContent+"”，其中 "+other+" 个在其他页。继续吗？",button.textContent+" for "+ids.length+" accounts, including "+other+" on other pages?")))return;
        if(action==="group")return editAccounts(rows);
        box.batchSize=ids.length;update();
        mailLabel(count,"正在处理 "+ids.length+" 个邮箱…","Processing "+ids.length+" accounts…");
        const status=document.getElementById("ih-fetch-summary");
        try{
          if(action==="export"){
            const {profiles}=await request("/api/accounts/export-profiles",{method:"POST",body:JSON.stringify({ids})});
            if(!bar.isConnected)return;
            const link=element("a","");
            link.href=URL.createObjectURL(new Blob([JSON.stringify(profiles,null,2)],{type:"application/json"}));
            link.download="mailbox-profiles.json";
            try{link.click();}finally{setTimeout(()=>URL.revokeObjectURL(link.href),1000);}
            mailLabel(status,"已请求下载 "+profiles.length+" 个邮箱的资料，包含备注和标签，请妥善保管。","Download requested for "+profiles.length+" profiles, including notes and tags. Keep the file private.");
          }else if(action==="mute"||action==="unmute"){
            await organize(ids,{notificationsEnabled:action==="unmute"});
            mailLabel(status,ids.length+" 个邮箱已"+name+"，收信设置不变",(action==="mute"?"Notifications muted: ":"Notifications resumed: ")+ids.length+". Mail retrieval settings unchanged.");
          }else if(action==="pause"||action==="resume"){
            await organize(ids,{syncEnabled:action==="resume"});
            mailLabel(status,ids.length+" 个邮箱已"+name,(action==="pause"?"Sync paused: ":"Sync resumed: ")+ids.length);
          }else{
            const fetchMail=action==="fetch";
            const out=await request("/api/accounts/"+(fetchMail?"fetch-mail":"check-status"),{method:"POST",body:JSON.stringify({ids})});
            await load();
            mailLabel(status,fetchMail?"同步成功 "+out.succeededCount+" 个，失败 "+out.failedCount+" 个，跳过 "+out.skippedCount+" 个":"已检测 "+out.checkedCount+" 个邮箱，结果见账户状态。",fetchMail?"Sync results: "+out.succeededCount+" succeeded, "+out.failedCount+" failed, "+out.skippedCount+" skipped.":"Accounts checked: "+out.checkedCount+". See account status for results.");
          }
        }catch(error){statusError(status,error);}
        finally{box.batchSize=0;box.refreshBatch?.();}
      };
      bar.append(button);
    }
    box.refreshBatch=update;
    update();box.append(bar);
    return a=>{
      const input=element("input","ih-org-check");
      input.type="checkbox";input.setAttribute("aria-label","选择 "+a.username);
    mailLabel(input,"选择 "+a.username,"Select "+a.username,"aria-label");
      input.disabled=!!box.batchSize;
      input.checked=picks.has(a.id);
      input.onchange=()=>{
        if(input.checked&&picks.size>=100){update();limit();return;}
        if(input.checked)picks.add(a.id);else picks.delete(a.id);
        update();
      };
      checks.set(a.id,input);
      return input;
    };
  }
  function renderAccounts(accounts,picks=new Set()) {
    allAccounts = accounts;
    drawHealth();
    const box = document.getElementById("ih-accounts-list");
    box.textContent = "";
    const counts = {
      all: allAccounts.length, imap: allAccounts.filter(a=>a.provider==="imap").length,
      google: allAccounts.filter((a) => a.provider === "google").length,
      microsoft: allAccounts.filter((a) => a.provider === "microsoft").length,
    };
    const tabs = element("div", "ih-provider-tabs");
    [
      ["all", "全部账户"],
      ["google", "Google"],
      ["microsoft", "Microsoft"], ["imap", "IMAP"],
    ].forEach(([value, label]) => {
      const button = element(
        "button",
        providerFilter === value ? "active" : "",
        `${label}  ${counts[value]}`,
      );
    if(value==="all")mailLabel(button,button.textContent,"All accounts  "+counts[value]);
      button.type = "button";
      button.onclick = () => {
        providerFilter = value;
        accountPage = 1;
        renderAccounts(allAccounts);
      };
      tabs.append(button);
    });
    const tools = element("div", "ih-account-tools");
    const search = document.createElement("input");
    search.type = "search";
    search.placeholder = "搜索邮箱、备注、分组或标签";
    search.value = searchQuery;
    search.setAttribute("aria-label", "搜索邮箱账户");
    mailLabel(search,search.placeholder,"Search addresses, notes, groups or tags","placeholder");
    mailLabel(search,"搜索邮箱账户","Search mail accounts","aria-label");
    const status = document.createElement("select");
    status.setAttribute("aria-label", "授权状态");
    [
      ["all", "全部状态"],
      ["attention", "需要处理"],
      ["active", "已授权"],
      ["pending", "待授权"],
      ["invalid", "授权失效"],
      ["unsupported", "历史账户"],
    ].forEach(([value, label]) => status.add(new Option(label, value)));
    mailLabel(status,"授权状态","Authorization status","aria-label");
    Array.from(status.options).forEach(bindAccountWord);
    status.value = statusFilter;
    const group=element("select","");
    group.setAttribute("aria-label","邮箱分组");
    group.add(new Option("全部分组",""));
    group.add(new Option("未分组","-"));
    mailLabel(group,"邮箱分组","Account group","aria-label");
    mailLabel(group.options[0],"全部分组","All groups");
    mailLabel(group.options[1],"未分组","Ungrouped");
    for(const name of [...new Set(accounts.map(a=>a.groupName).filter(Boolean))].sort())group.add(new Option(name,"g:"+name));
    if(!Array.from(group.options).some(o=>o.value===groupFilter))groupFilter="";
    group.value=groupFilter;
    group.onchange=()=>{groupFilter=group.value;accountPage=1;renderAccounts(allAccounts);};
    tools.append(search, status, group);
    box.append(tabs, tools);
    const table = element("div", "ih-account-table");
    const header = element("div", "ih-account-row ih-account-row-head");
    ["邮箱账户", "服务商", "状态", "权限", "最近检查", "操作"].forEach(
      (value) => header.append(bindAccountWord(element("div", "", value))),
    );
    table.append(header);
    const filtered = allAccounts.filter(
      (a) =>
        (providerFilter === "all" || a.provider === providerFilter) &&
        (statusFilter === "all" || (statusFilter==="attention"?a.attentionRequired:a.status===statusFilter)) &&
        (!groupFilter || (groupFilter==="-"?!a.groupName:groupFilter==="g:"+a.groupName)) &&
        [a.username,a.remark,a.groupName,...(a.tags||[])].some(v=>v?.toLowerCase().includes(searchQuery.toLowerCase())),
    ).sort((a,b)=>Number(!!b.pinned)-Number(!!a.pinned)||(a.sortOrder??100)-(b.sortOrder??100));
    const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
    accountPage = Math.max(1, Math.min(accountPage, pages));
    const pageItems = filtered.slice(
      (accountPage - 1) * pageSize,
      accountPage * pageSize,
    );
    if (!pageItems.length) {
      table.append(mailLabel(element("div","ih-empty"),"没有符合条件的邮箱账户","No matching mail accounts"));
    }
    const accountCheck=accountBatch(pageItems,box,picks,filtered);
    pageItems.forEach((a) => {
      const row = element("div", "ih-account-row");
      const identity = element("div", "ih-account-identity");
      identity.append(
        element("strong", "", a.username),
        element(
          "span",
          "ih-mobile-meta",
          `${providerNames[a.provider] || "历史账户"} · ${statusNames[a.status] || "待授权"}`,
        ),
      );
      const details=element("div","ih-org-details");
      const edit=element("button","ih-button ih-button-quiet","整理");
    bindAccountWord(edit);
      edit.type="button";edit.disabled=!!box.batchSize;edit.onclick=()=>{if(!box.batchSize)editAccounts([a]);};
      details.append(accountCheck(a));
      if(a.pinned)details.append(bindAccountWord(element("span","ih-muted","已置顶")));
      if(a.groupName){
        const chip=element("span","ih-org-chip",a.groupName);
        chip.style.setProperty("--group-hue",groupHue(a.groupName));
        details.append(chip);
      }
      if(a.remark)details.append(element("span","ih-org-remark",a.remark));
      for(const tag of a.tags||[])details.append(element("span","ih-muted","#"+tag));
      identity.append(details);
      const provider = element(
        "div",
        `ih-provider ih-provider-${a.provider}`,
        providerNames[a.provider] || "历史账户",
      );
      const state = element(
        "div",
        `ih-status ih-status-${a.status || "pending"}`,
        statusNames[a.status] || "待授权",
      );
    const meta=identity.querySelector(".ih-mobile-meta");
      mailLabel(meta,meta.textContent,(accountWords.get(provider.textContent)||provider.textContent)+" · "+(accountWords.get(state.textContent)||state.textContent));
      bindAccountWord(provider);
      bindAccountWord(state);
      const permissions = element("div", "ih-permissions");
      const isSupported = a.provider === "google" || a.provider === "microsoft";
      if(a.needsSetup) permissions.append(bindAccountWord(element("span","ih-muted","待连接")));
      else if (isSupported || a.provider === "imap") {
        permissions.append(
          createSwitch(a, "readEnabled", "读取"),
          a.provider==="imap"&&!a.smtpHost ? bindAccountWord(element("span","ih-muted","未配置发信")) : createSwitch(a, "sendEnabled", "发信"),
          createSwitch(a, "syncEnabled", "同步"),
          createSwitch(a, "notificationsEnabled", "通知"),
        );
      } else {
        permissions.append(bindAccountWord(element("span", "ih-muted", "仅可清理")));
      }
      const health = a.health || {};
      const healthState = health.state || (a.syncStatus === "failed" ? "network" : a.lastSyncAt ? "normal" : "unsynced");
      const healthLabel = health.label || ({normal:"同步正常",network:"网络异常",authorization:"需要重新授权",permission:"权限不足",paused:"同步已暂停",unsynced:"尚未同步",configuration:"连接器未配置",sync_failed:"同步失败",syncing:"同步中",unsupported:"历史账户"}[healthState] || "状态未知");
      const checked = element("div", "ih-last-checked");
      checked.append(element("b", "", healthLabel), element("small", "", health.lastSyncedAt ? `最近同步：${fmtDateTime(health.lastSyncedAt)}` : "最近同步：尚未同步"), element("small", "", health.nextSyncAt ? `下次同步：${fmtDateTime(health.nextSyncAt)}` : "下次同步：未安排"), element("small", "", health.hint || a.lastSyncError || ""));
    const healthEn={normal:"Sync healthy",network:"Network error",authorization:"Reauthorization required",permission:"Insufficient permissions",paused:"Sync paused",unsynced:"Not synced yet",configuration:"Connector not configured",sync_failed:"Sync failed",syncing:"Syncing",unsupported:"Legacy account"};
      mailLabel(checked.children[0],healthLabel,healthEn[healthState]||healthLabel);
      mailLabel(checked.children[1],checked.children[1].textContent,"Last sync: "+(health.lastSyncedAt?fmtDateTime(health.lastSyncedAt):"Never"));
      mailLabel(checked.children[2],checked.children[2].textContent,"Next sync: "+(health.nextSyncAt?fmtDateTime(health.nextSyncAt):"Not scheduled"));
      if(a.idleDelaySeconds>0&&healthState==="normal")checked.append(mailLabel(element("small",""),"空闲降频 · "+a.idleDelaySeconds+" 秒","Idle interval · "+a.idleDelaySeconds+" s"));
      if (a.oauthLinkPaused) {
        checked.append(mailLabel(element("small",""),"新授权已暂停，请联系站点管理员。","New authorizations are paused. Contact the site owner."));
      } else if ((a.provider === "imap" ? ["sync_failed","network"] : ["authorization","permission","configuration","sync_failed","network"]).includes(healthState)) {
        const recover = element("button", "ih-button ih-button-quiet", healthState === "authorization" ? "重新授权" : ["sync_failed","network"].includes(healthState) ? "重试同步" : healthState === "configuration" ? (currentUser?.role === "owner" ? "配置连接器" : "联系管理员") : "检查权限");
    bindAccountWord(recover);
        recover.type="button";
        recover.onclick=async()=>{ if(healthState==="configuration"){if(currentUser?.role==="owner")show("connectors");else checked.append(mailLabel(element("small",""),"请联系此站点 Owner 检查连接器设置。","Ask the site owner to check connector settings."));return;} recover.disabled=true;try{if(["authorization","permission"].includes(healthState))await authorize(a);else await request("/api/accounts/fetch-mail",{method:"POST",body:JSON.stringify({ids:[a.id]})});await load();}catch(error){handleAuthorizationError(error);}finally{recover.disabled=false;}};
        checked.append(recover);
      }
      const actions = element("div", "ih-account-actions");
      const fetchButton = element("button", "ih-button ih-button-quiet", "取件");
    bindAccountWord(fetchButton);
      fetchButton.type = "button";
      fetchButton.onclick = async () => {
        fetchButton.disabled = true; mailLabel(fetchButton,"取件中…","Fetching…");
        try {
          const result = await request("/api/accounts/fetch-mail", { method: "POST", body: JSON.stringify({ ids: [a.id] }) });
          const item = (result.results || []).find(row => row.accountId === a.id);
          fetchButton.title = item?.health?.hint || "";
          await load();
        } catch (error) { toastError(error); }
        finally { fetchButton.disabled = false; mailLabel(fetchButton,"取件","Fetch"); }
      };
      const auth = element("button", "ih-button", "授权");
    bindAccountWord(auth);
      auth.type = "button";
      if(a.oauthLinkPaused){auth.disabled=true;mailLabel(auth,"授权已暂停","Authorization paused");}
      auth.onclick = async () => {
        auth.disabled = true;
        mailLabel(auth,"正在授权…","Authorizing…");
        try {
          await authorize(a);
        } catch (error) {
          handleAuthorizationError(error);
          auth.disabled = false;
          mailLabel(auth,"授权","Authorize");
        }
      };
      const del = element("button", "ih-button ih-button-danger", "删除");
    bindAccountWord(del);
      del.type = "button";
      del.onclick = async () => {
        if (!confirmAction(uiText(`删除 ${a.username} 的 InboxHarbor 连接？\n移除本站连接、授权信息及别名与网站记录，已归档邮件仍保留。不会删除 Gmail / Microsoft 等原邮箱账户、邮件，也不会更改原邮箱标签。`,`Remove the connection for ${a.username}?\nThis removes the local connection, credentials, aliases and website records. Archived messages remain. The original mail account, messages and labels will not change.`))) return;
        del.disabled = true;
        try {
          await request(`/api/accounts/${encodeURIComponent(a.id)}`, {
            method: "DELETE",
          });
          await load();
        } catch (error) {
          del.disabled = false;
          toastError(error);
        }
      };
      const revoke = element("button", "ih-button ih-button-quiet", "撤销授权");
    bindAccountWord(revoke);
      revoke.type = "button";
      revoke.disabled = a.status !== "active";
      revoke.onclick = async () => {
        if (!confirmAction(uiText(`撤销 ${a.username} 的 OAuth 授权？之后需要重新授权才能取件。`,`Revoke OAuth access for ${a.username}? You will need to authorize again to fetch mail.`))) return;
        await request(`/api/accounts/${encodeURIComponent(a.id)}/revoke`, { method: "POST" });
        await load();
      };
      if(a.needsSetup){
        const connect=element("button","ih-button","完成连接");
    bindAccountWord(connect);
        connect.dataset.siteFeature="imap";connect.disabled=!featureOn("imap");connect.onclick=()=>openImap(a);
        actions.append(connect);
        checked.replaceChildren(bindAccountWord(element("span","ih-muted","请填写专用密码")));
      }else actions.append(fetchButton);
      if (isSupported) actions.append(auth);
      actions.append(moreMenu(isSupported?[edit,revoke,del]:[edit,del],"更多","More","account-row"));
      row.append(identity, provider, state, permissions, checked, actions);
      table.append(row);
    });
    box.append(table);
    const pager = element("div", "ih-pager");
    const summary = element(
      "span",
      "ih-pager-summary",
      `共 ${filtered.length} 个账户`,
    );
    mailLabel(summary,summary.textContent,filtered.length+" accounts");
    const size = document.createElement("select");
    size.setAttribute("aria-label", "每页展示数量");
    [10, 20, 50].forEach((value) =>
      size.add(new Option(`${value} 条/页`, value)),
    );
    mailLabel(size,"每页展示数量","Accounts per page","aria-label");
    for(const option of size.options)mailLabel(option,option.textContent,option.value+" per page");
    size.value = String(pageSize);
    size.onchange = () => {
      pageSize = Number(size.value);
      accountPage = 1;
      renderAccounts(allAccounts,picks);
    };
    const pagesBox = element("div", "ih-page-buttons");
    const previous = element("button", "ih-page-button", "‹");
    previous.setAttribute("aria-label", "上一页");
    mailLabel(previous,previous.getAttribute("aria-label"),"Previous page","aria-label");
    previous.disabled = accountPage === 1;
    previous.onclick = () => {
      accountPage--;
      renderAccounts(allAccounts,picks);
    };
    pagesBox.append(previous);
    const start = Math.max(1, Math.min(accountPage - 2, pages - 4));
    const end = Math.min(pages, start + 4);
    for (let page = start; page <= end; page++) {
      const button = element(
        "button",
        `ih-page-button${page === accountPage ? " active" : ""}`,
        String(page),
      );
      button.setAttribute("aria-label", `第 ${page} 页`);
    mailLabel(button,`第 ${page} 页`,"Page "+page,"aria-label");
      button.onclick = () => {
        accountPage = page;
        renderAccounts(allAccounts,picks);
      };
      pagesBox.append(button);
    }
    const next = element("button", "ih-page-button", "›");
    next.setAttribute("aria-label", "下一页");
    mailLabel(next,next.getAttribute("aria-label"),"Next page","aria-label");
    next.disabled = accountPage === pages;
    next.onclick = () => {
      accountPage++;
      renderAccounts(allAccounts,picks);
    };
    pagesBox.append(next);
    const jump = element("form", "ih-page-jump");
    const jumpInput = document.createElement("input");
    jumpInput.type = "number";
    jumpInput.min = 1;
    jumpInput.max = pages;
    jumpInput.placeholder = "页码";
    jumpInput.setAttribute("aria-label", "跳转页码");
    mailLabel(jumpInput,jumpInput.getAttribute("aria-label"),"Go to page","aria-label");
    const jumpButton = element("button", "ih-button ih-button-quiet", "跳转");
    mailLabel(jumpInput,"页码","Page","placeholder");mailLabel(jumpButton,"跳转","Go");
    jump.append(jumpInput, jumpButton);
    jump.onsubmit = (event) => {
      event.preventDefault();
      accountPage = Math.max(
        1,
        Math.min(pages, Number(jumpInput.value) || accountPage),
      );
      renderAccounts(allAccounts,picks);
    };
    pager.append(summary, size, pagesBox, jump);
    box.append(pager);
    search.oninput = () => {
      searchQuery = search.value;
      accountPage = 1;
      renderAccounts(allAccounts);
      requestAnimationFrame(() => {
        const input = document.querySelector(
          "#ih-accounts-list input[type=search]",
        );
        input?.focus();
        input?.setSelectionRange(searchQuery.length, searchQuery.length);
      });
    };
    status.onchange = () => {
      statusFilter = status.value;
      accountPage = 1;
      renderAccounts(allAccounts);
    };
    document.getElementById("ih-add").onclick = openAddAccounts;

  }
  (async()=>{try{[authConfig,branding]=await Promise.all([request("/api/auth/config"),request("/api/auth/branding").catch(()=>({siteName:"InboxHarbor",logoDataUrl:""}))]);branding={...branding,siteName:branding.siteName||"InboxHarbor",logoDataUrl:branding.logoDataUrl||""};applyBranding();if(authConfig.user){currentUser=authConfig.user;render();}else renderLock();}catch(error){branding={siteName:"InboxHarbor",logoDataUrl:""};renderLock();}})();
})();

const { test, expect } = require("@playwright/test");

const token = process.env.INBOXHARBOR_ADMIN_TOKEN || "qa-local-token";

async function unlock(page) {
  // v1.2.1: business tests reveal collapsed folds/menus/channel bodies;
  // the collapse defaults themselves are asserted in the dedicated test.
  await page.addInitScript(() => {
    const reveal = () => {
      if (window.__ihRevealOff) return;
      document.querySelectorAll("details.ih-fold:not([open]),#ih-workbench details.ih-mail-filters:not([open])").forEach(d => { d.open = true; });
      document.querySelectorAll(".ih-channel-body[hidden]").forEach(b => { b.hidden = false; });
    };
    const start = () => {
      new MutationObserver(reveal).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "open"] });
      reveal();
      setInterval(reveal, 500);
    };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
    else start();
  });
  await page.goto("/");
  const bootstrap = page.getByRole("button", { name: "首次设置 Owner" });
  if (await bootstrap.isVisible().catch(() => false)) {
    await bootstrap.click();
    await page.getByPlaceholder("邮箱地址").fill("qa-owner@example.com");
    await page.getByPlaceholder("至少 12 位密码").fill("qa safe password");
    await page.getByPlaceholder("本机管理口令（仅首次使用）").fill(token);
    await page.getByRole("button", { name: "继续" }).click();
  } else {
    await page.getByPlaceholder("邮箱地址").fill("qa-owner@example.com");
    await page.locator('#harbor-ui input[placeholder="密码"]').fill("qa safe password");
    await page.getByRole("button", { name: "登录" }).click();
  }
  await expect(page.getByRole("heading", { name: "邮件中心" })).toBeVisible();
  const notice = page.getByRole("dialog", { name: "请保存恢复码" });
  if (await notice.isVisible().catch(() => false))
    await notice.getByRole("button", { name: "我已安全保存" }).click();
}

async function mockMailExperience(page) {
  const account = {
    id: "account-a",
    username: "a@example.com",
    provider: "google",
    status: "active",
    readEnabled: true,
    sendEnabled: false,
    syncEnabled: true,
    health: {
      state: "normal",
      label: "同步正常",
      hint: "最近一次同步成功",
      lastSyncedAt: "2026-09-28T10:00:00.000Z",
      nextSyncAt: "2026-09-28T10:05:00.000Z",
    },
  };
  const mails = [{
    id: "mail-a",
    account: account.username,
    sender: "alerts@example.com",
    recipient: account.username,
    subject: "登录验证码",
    content: "验证码 123456",
    preview: "验证码 123456",
    code: "123456",
    category: "验证码",
    receivedAt: "2026-09-28T10:01:00.000Z",
    direction: "received",
    isRead: true,
  }];
  await page.route("**/api/accounts", route => route.fulfill({ json: { accounts: [account] } }));
  await page.route("**/api/mails?*", route => route.fulfill({
    json: { mails, pagination: { page: 1, pageSize: 50, total: 1, totalPages: 1 }, facets: { 全部: 1, 验证码: 1 } },
  }));
  await page.route("**/api/v1/notifications", route => route.fulfill({
    json: {
      catalog: { bark: { name: "Bark", icon: "●", fields: [{ key: "deviceKey", label: "Device Key", placeholder: "device" }], guide: "测试渠道" } },
      configuration: { includeFullBody: false, shareLinkDays: 30, channels: [{ id: "channel-a", type: "bark", enabled: true, configured: { deviceKey: true } }] },
    },
  }));
  await page.route("**/api/v1/notifications/deliveries?*", route => route.fulfill({
    json: { success: true, deliveries: [{ id: "delivery-a", state: "failed", attempts: 2, channelType: "bark", createdAt: "2026-09-28T10:02:00.000Z", updatedAt: "2026-09-28T10:03:00.000Z", nextRetryAt: null, mail: { subject: "登录验证码", receivedAt: "2026-09-28T10:01:00.000Z" }, error: { label: "网络异常", hint: "请检查网络后重试。" }, deliveryNote: "渠道接受不代表终端已读" }], total: 1, page: 1, pageSize: 30 },
  }));
  await page.route("**/api/v1/notifications/*/test", route => route.fulfill({ json: { success: true, message: "测试请求已接受。" } }));
  await page.reload();
  await page.locator("#ih-mail-filters summary").click();
  await expect(page.locator("#ih-mail-sender")).toBeVisible();
}

test.describe("mail experience", () => {
  test("desktop renders health, mail filters, copy guidance and delivery history", async ({ page }, testInfo) => {
    await page.setViewportSize({width:1440,height:960});
    await unlock(page);
    await mockMailExperience(page);
    await page.getByRole("button", { name: "邮箱账户" }).first().click();
    await expect(page.locator("#ih-accounts-list")).toBeVisible();
    await expect(page.locator(".ih-last-checked").first()).toContainText("同步正常");
    await page.getByRole("button", { name: "概览" }).first().click();
    await page.locator(".ih-mail-row").first().click();
    await expect(page.locator(".ih-code-box-prominent")).toContainText("未验证有效性");
    await page.evaluate(()=>Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:async value=>{window.copiedCode=value;}}}));
    await page.getByRole("button",{name:"复制验证码"}).click();
    expect(await page.evaluate(()=>window.copiedCode)).toBe("123456");
    await page.locator(".ih-head").getByText("English",{exact:true}).click();
    await expect(page.locator(".ih-code-box-prominent button")).toHaveText("Copy code");
    await page.locator(".ih-head").getByText("简体中文",{exact:true}).click();
    await expect(page.locator(".ih-code-box-prominent button")).toHaveText("复制验证码");
    await page.screenshot({path:testInfo.outputPath("mail-experience-desktop.png"),fullPage:false});
    await page.getByRole("button", { name: "通知渠道" }).first().click();
    await expect(page.locator("#ih-delivery-history")).toContainText("网络异常");
    await expect(page.locator("#ih-delivery-history")).toContainText("尝试 2 次");
    await page.locator(".ih-delivery-history").scrollIntoViewIfNeeded();
    await page.screenshot({path:testInfo.outputPath("notification-history-desktop.png"),fullPage:false});
  });

  test("mobile keeps account health and filter controls readable", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await unlock(page);
    await mockMailExperience(page);
    await page.locator('.ih-mobile [data-page="accounts"]').click();
    await expect(page.locator(".ih-last-checked").first()).toBeVisible();
    await page.screenshot({path:testInfo.outputPath("health-mobile.png"),fullPage:false});
    await page.locator('.ih-mobile [data-page="overview"]').click();
    await expect(page.locator(".ih-mail-tools input")).toHaveCount(4);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  });

  test("notification test is mocked and reports inline feedback", async ({ page }) => {
    await unlock(page);
    await mockMailExperience(page);
    await page.getByRole("button", { name: "通知渠道" }).first().click();
    await page.locator(".ih-test").first().click();
    await expect(page.locator(".ih-inline-feedback")).toContainText("测试请求已接受");
  });
  test("notification language keeps unsaved rules, channel settings and history",async({page})=>{
    await unlock(page);
    const writes=[];
    await page.route("**/api/v1/notification-rules",r=>{
      if(r.request().method()!=="GET")writes.push(r.request().method());
      return r.fulfill({json:{policy:{rules:[{id:"sample",enabled:true,sender:"initial",keyword:"old",channelIds:["channel-a"]}],quietHours:{enabled:false,start:"22:00",end:"08:00",timeZone:"UTC"},dedupeMinutes:0}}});
    });
    await mockMailExperience(page);
    await page.locator('.ih-nav [data-page="notifications"]').click();
    const sender=page.locator(".ih-rule-sender"), keyword=page.locator(".ih-rule-keyword"), enabled=page.locator(".ih-rule-enabled");
    await expect(sender).toHaveValue("initial");
    await sender.fill("alerts@example.org");
    await keyword.fill("通知历史");
    await enabled.uncheck();
    await page.locator("#ih-quiet-start").fill("21:35");
    await page.locator(".ih-disclosure").selectOption("link");
    await page.locator("#ih-share-days").fill("17");
    await page.locator("#ih-rule-preview summary").click();
    await page.locator('#ih-rule-preview [name=subject]').fill("模拟主题");
    for(const [language,save,state,preview] of [["English","Save rules","Delivery failed","Run preview"],["简体中文","保存规则","发送失败","运行预览"]]){
      await page.locator(".ih-head").getByText(language,{exact:true}).click();
      await expect(page.locator("#ih-rules-save")).toHaveText(save);
      await expect(page.locator("#ih-rule-preview button")).toHaveText(preview);
      await expect(page.locator('#ih-rule-preview [name=subject]')).toHaveValue("模拟主题");
      await expect(page.locator(".ih-delivery-state")).toHaveText(state);
      await expect(page.locator("#ih-delivery-history")).toContainText("登录验证码");
      await expect(sender).toHaveValue("alerts@example.org");
      await expect(keyword).toHaveValue("通知历史");
      await expect(enabled).not.toBeChecked();
      await expect(page.locator("#ih-quiet-start")).toHaveValue("21:35");
      await expect(page.locator(".ih-disclosure")).toHaveValue("link");
      await expect(page.locator("#ih-share-days")).toHaveValue("17");
      expect(writes).toEqual([]);
    }
  });

  test("filter reset and per-user storage restore without cross-user leakage", async ({ page }) => {
    await unlock(page);
    await mockMailExperience(page);
    const userId = await page.evaluate(() => fetch("/api/auth/me").then(r => r.json()).then(x => x.user.id));
    await page.locator("#ih-mail-sender").fill("alerts@example.com");
    await page.locator("#ih-mail-reset").click();
    await expect(page.locator("#ih-mail-sender")).toHaveValue("");
    await page.evaluate((id) => localStorage.setItem(`inboxharbor.mail-preferences.${id}`, JSON.stringify({ sender: "alerts@example.com" })), userId);
    await page.reload();
    await expect(page.locator("#ih-mail-sender")).toHaveValue("alerts@example.com");
    // Use a real second session so background requests see the same identity as the UI.
    const email="filter-"+Date.now()+"@example.org",password="fixture filter password";
    const post=async(path,data)=>{
      const response=await page.request.post(new URL("/api/auth/"+path,page.url()).href,{data});
      expect(response.ok()).toBeTruthy();
      return response.json();
    };
    const {token}=await post("invitations",{email,role:"user"});
    const {user}=await post("invitations/accept",{email,token,password});
    expect(user.id).not.toBe(userId);
    await page.evaluate(id=>localStorage.setItem("inboxharbor.mail-preferences."+id,JSON.stringify({sender:"other@example.com"})),user.id);
    await page.reload();
    await expect(page.locator("#ih-mail-sender")).toHaveValue("alerts@example.com");
    await post("logout",{});
    await post("login",{email,password});
    const privateCalls=[];
    page.on("request",r=>{if(new URL(r.url()).pathname==="/api/v1/connectors")privateCalls.push(r.method());});
    await page.route("**/api/v1/connectors/status",r=>r.fulfill({json:{providers:{google:{configured:true},microsoft:{configured:false}}}}));
    await page.reload();
    await expect(page.locator(".ih-user-email")).toHaveText(email);
    await expect(page.locator("#ih-mail-sender")).toHaveValue("other@example.com");
    await page.locator('.ih-nav [data-page="accounts"]').click();
    const box=page.locator("#ih-connector-status");
    const language=name=>page.locator(".ih-head").getByText(name,{exact:true}).click();
    await expect(box).toContainText("Google：已配置");
    await expect(box).toContainText("Microsoft：尚未配置");
    await language("English");
    await expect(box).toContainText("Google: Configured");
    await expect(box).toContainText("Microsoft: Not configured");
    await expect(page.locator('[data-page="connectors"],#cx-secret')).toHaveCount(0);
    await language("简体中文");
    await expect(box).toContainText("Google：已配置");
    await expect(box).toContainText("Microsoft：尚未配置");
    expect(privateCalls).toEqual([]);
  });

  test("latest mail request wins when an older response arrives later", async ({ page }) => {
    await unlock(page);
    await mockMailExperience(page);
    let calls = 0;
    await page.route("**/api/mails?*", async route => {
      calls += 1;
      const query = new URL(route.request().url()).searchParams.get("sender") || "";
      if (query === "old@example.com") await new Promise(resolve => setTimeout(resolve, 600));
      await route.fulfill({ json: { mails: [{ id: query || "old", sender: query || "old@example.com", account: "a@example.com", subject: query || "old", content: "body", preview: "body", category: "通知", receivedAt: "2026-09-28T10:00:00Z" }], pagination: { page: 1, pageSize: 50, total: 1, totalPages: 1 }, facets: { 全部: 1 } } });
    });
    await page.locator("#ih-mail-sender").fill("old@example.com");
    await page.waitForTimeout(320);
    await page.locator("#ih-mail-sender").fill("new@example.com");
    await expect(page.locator(".ih-mail-row").first()).toContainText("new@example.com");
    await page.waitForTimeout(700);
    await expect(page.locator(".ih-mail-row").first()).toContainText("new@example.com");
  });
});

test("ignore background sender autofill and recover an empty filtered list", async ({ page }) => {
  await unlock(page);
  await mockMailExperience(page);
  const row = page.locator(".ih-mail-row").first();
  await expect(row).toBeVisible();
  const sender = page.locator("#ih-mail-sender");
  await expect(sender).toHaveAttribute("autocomplete", "off");
  await page.locator("#ih-mail-search").focus();
  await sender.evaluate(input => {
    input.value = "qa-owner@example.com";
    input.dispatchEvent(new Event("input", { bubbles:true }));
  });
  await expect(sender).toHaveValue("");
  await page.route("**/api/mails?*", route => {
    if (!new URL(route.request().url()).searchParams.get("sender")) return route.fallback();
    return route.fulfill({ json: { mails: [], pagination: { page:1, pageSize:50, total:0, totalPages:1 }, facets: { 全部:1 } } });
  });
  await sender.fill("qa-owner@example.com");
  const list = page.locator("#ih-mail-list");
  await expect(list).toContainText("正在按发件人筛选");
  await list.getByRole("button", { name:"清除筛选并查看全部邮件" }).click();
  await expect(sender).toHaveValue("");
  await expect(row).toBeVisible();
  await page.reload();
  await expect(row).toBeVisible();
  await expect(sender).toHaveValue("");
});

test("Owner version card checks only on demand and handles offline upstream", async ({page}) => {
  let checks = 0;
  await page.route("**/api/v1/system/version?check=release",route=>route.fulfill({json:{tag:"v1.2.0",state:"newer",signature:{status:"invalid"},notes:"<b>更新说明</b>"}}));
  await page.route("**/api/v1/system/version?check=1", route => {
    checks++;
    return route.fulfill({json:{success:true,version:"1.0.0",revision:null,status:"unavailable",checkedAt:Date.now()}});
  });
  await unlock(page);
  await page.locator('[data-page="admin"]').first().click();
  const panel = page.locator("#ih-version");
  await expect(panel).toContainText("运行版本 v");
  expect(checks).toBe(0);
  await panel.getByRole("button",{name:"检查更新"}).click();
  await expect(panel).toContainText("无法获取版本");
  await expect(panel).toContainText("<b>更新说明</b>");
  await expect(panel).toContainText("发现更高版本号");
  await expect(panel).toContainText("签名无效或清单与标签不符，不可自动安装");
  expect(checks).toBe(1);
});

for (const mode of ["success","failed","wrong-user","expired","paused","search"]) {
  test("first sync after authorization: " + mode, async ({page}) => {
    await unlock(page);
    await mockMailExperience(page);
    await expect(page.locator(".ih-mail-row").first()).toBeVisible();
    const calls = [];
    if(mode==="paused") await page.route("**/api/accounts", route=>route.fulfill({json:{accounts:[{
      id:"account-a",provider:"google",username:"a@example.com",status:"active",readEnabled:true,syncEnabled:false
    }]}}));
    let release;
    const wait = new Promise(resolve=>{release=resolve;});
    await page.route("**/api/accounts/fetch-mail",async route=>{
      if(mode==="search") await wait;
      calls.push([route.request().method(),route.request().postDataJSON()]);
      return route.fulfill({json:{success:true,results:[{accountId:"account-a",ok:["success","search"].includes(mode),newMailCount:0,archivedCount:1,health:{hint:"请重新授权"}}]}});
    });
    await page.evaluate(async mode=>{
      const {user}=await fetch("/api/auth/config").then(r=>r.json());
      localStorage.setItem("inboxharbor.mail-preferences."+user.id,JSON.stringify({sender:"old@example.com",query:"old",category:"已发送",unread:"true"}));
      sessionStorage.setItem("inboxharbor.active-page."+user.id,"accounts");
      sessionStorage.setItem("ih-authorized",JSON.stringify({userId:mode==="wrong-user"?"wrong":user.id,accountId:"account-a",at:Date.now()-(mode==="expired"?180000:0)}));
    },mode);
    await page.reload();
    const panel=page.locator("#ih-first-sync");
    if(mode==="wrong-user"||mode==="expired"){
      await expect(page.locator("#ih-mail-sender")).toHaveValue("old@example.com");
      await expect(panel).toHaveCount(0);
      expect(calls).toHaveLength(0);
      return;
    }
    await expect(panel).toBeVisible();
    if(mode==="search") {
      const query = r => new URL(r.url()).searchParams.get("q")==="invoice";
      const initial=page.waitForResponse(query);
      await page.locator("#ih-mail-search").fill("invoice");
      await initial;
      const refreshed=page.waitForRequest(query);
      release();
      await refreshed;
    }
    await expect(panel).toContainText(["success","search"].includes(mode)?"新增 1 封":mode==="paused"?"同步已关闭":"请重新授权");
    await expect(page.locator("#ih-mail-account")).toHaveValue("a@example.com");
    await expect(page.locator("#ih-mail-sender")).toHaveValue("");
    expect(await page.evaluate(()=>sessionStorage.getItem("ih-authorized"))).toBeNull();
    await page.reload();
    await expect(page.locator(".ih-mail-row").first()).toBeVisible();
    await expect(panel).toHaveCount(0);
    expect(calls).toEqual(mode==="paused"?[]:[["POST",{ids:["account-a"]}]]);
  });
}

test("IMAP verifies before save and syncs only the new account",async({page})=>{
  await unlock(page);
  await mockMailExperience(page);
  const calls=[];
  await page.route("**/api/accounts/imap",r=>{
    calls.push(r.request().postDataJSON());
    return r.fulfill({json:{success:true,accountId:"imap-a"}});
  });
  await page.route("**/api/accounts",r=>r.fulfill({json:{accounts:[{id:"imap-a",username:"demo@gmail.com",provider:"imap",status:"active",readEnabled:true,syncEnabled:true,sendEnabled:true,smtpHost:"smtp.gmail.com"}]}}));
  await page.route("**/api/accounts/fetch-mail",r=>r.fulfill({json:{results:[{accountId:"imap-a",ok:true,archivedCount:1}]}}));
  await page.locator('[data-page="accounts"]').first().click();
  await page.locator('[data-more="accounts-head"]').click();
  await page.locator("#ih-add-imap").click();
  const dialog=page.locator("dialog[open]");
  await dialog.locator("[name=username]").fill("demo@gmail.com");
  await dialog.locator("[name=password]").fill("fixture-only");
  await expect(dialog.locator("[name=imapHost]")).toHaveValue("imap.gmail.com");
  await dialog.locator("[name=sendEnabled]").check();
  await dialog.getByRole("button",{name:"测试连接"}).click();
  await expect(dialog.getByRole("status")).toContainText("尚未保存");
  const body={username:"demo@gmail.com",password:"fixture-only",sendEnabled:true,imapHost:"imap.gmail.com",smtpHost:"smtp.gmail.com"};
  expect(calls).toEqual([{...body,verifyOnly:true}]);
  await dialog.getByRole("button",{name:"保存并同步"}).click();
  await expect(page.locator("#ih-first-sync")).toContainText("demo@gmail.com");
  await expect(page.locator("#ih-mail-account")).toHaveValue("demo@gmail.com");
  expect(calls).toEqual([{...body,verifyOnly:true},{...body,verifyOnly:false}]);
  expect(await page.evaluate(()=>JSON.stringify([localStorage,sessionStorage]))).not.toContain("fixture-only");
});

test("organize accounts, filter and pause only the selected page",async({page})=>{
  await unlock(page);
  await page.locator('[data-page="accounts"]').first().click();
  const names=["alpha","bravo","charlie"].map(n=>n+Date.now()+"@gmail.com");
  for(const username of names)await page.evaluate(async username=>{
    const res=await fetch("/api/accounts/add",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({username,provider:"google"})});
    if(!res.ok)throw Error("fixture");
  },username);
  await page.reload();
  const row=page.locator(".ih-account-row").filter({hasText:names[0]});
  await row.locator('[data-more="account-row"]').click();
  await row.getByRole("button",{name:"整理",exact:true}).click();
  const dialog=page.locator("dialog[open]");
  await dialog.locator("[name=groupName]").fill("工作组");
  await dialog.locator("[name=remark]").fill("主账户");
  await dialog.locator("[name=tags]").fill("订单，验证");
  await dialog.locator("[name=pinned]").check();
  await dialog.getByText("保存整理").click();
  await expect(row).toContainText("#订单");
  await page.reload();
  await expect(row).toContainText("主账户");
  await page.getByLabel('选择 '+names[0],{exact:true}).check();
  const file=page.waitForEvent('download');
  await page.locator('#ih-export-profiles').click();
  const download=await file;
  expect(download.suggestedFilename()).toBe('mailbox-profiles.json');
  const chunks=[];
  for await(const chunk of await download.createReadStream())chunks.push(chunk);
  const profiles=JSON.parse(Buffer.concat(chunks).toString());
  expect(profiles).toHaveLength(1);
  expect(profiles[0]).toMatchObject({username:names[0],remark:"主账户",groupName:"工作组",pinned:true});
  await page.getByLabel("邮箱分组",{exact:true}).selectOption({label:"工作组"});
  await expect(page.locator(".ih-account-row").filter({hasText:names[1]})).toHaveCount(0);
  await page.getByLabel("选择本页",{exact:true}).check();
  const list=page.locator("#ih-accounts-list");
  for(const [lang,caption,group,selected] of [["English","Mail accounts","Account group","Select "],["简体中文","邮箱账户","邮箱分组","选择 "]]){
    await page.locator(".ih-head").getByText(lang,{exact:true}).click();
    await expect(page.locator("#ih-accounts .ih-section-head h1")).toHaveText(caption);
    await expect(list.getByLabel(group,{exact:true})).toHaveValue("g:工作组");
    await expect(list.locator(".ih-org-check")).toHaveCount(1);
    await expect(row.getByLabel(selected+names[0],{exact:true})).toBeChecked();
    await expect(row).toContainText("主账户");
    await expect(row).toContainText("#订单");
    await expect(list.locator(".ih-org-bar input[type=checkbox]")).toBeChecked();
    await expect(list).not.toContainText(names[1]);
    if(lang==="English"){
      await row.locator('[data-more="account-row"]').click();
      await row.getByRole("button",{name:"Organize",exact:true}).click();
      await expect(dialog.getByLabel("Note",{exact:true})).toHaveValue("主账户");
      await dialog.getByRole("button",{name:"Cancel"}).click();
      for(const [id,heading] of [["ih-add","Add account"],["ih-csv","Import mail accounts"],["ih-add-imap","Connect an IMAP account"]]){
        if(id!=="ih-add")await page.locator('[data-more="accounts-head"]').click();
        await page.locator("#"+id).click();
        await expect(dialog.getByRole("heading")).toHaveText(heading);
        if(id==="ih-add-imap"){
          await expect(dialog.getByLabel("App password or authorization code")).toHaveAttribute("type","password");
          await expect(dialog.getByText("create an app password")).toHaveAttribute("href","https://myaccount.google.com/apppasswords");
        }
        await dialog.getByRole("button",{name:"Close",exact:true}).click();
      }
    }
  }
  await page.getByRole("button",{name:"暂停同步",exact:true}).click();
  await expect(page.locator("#ih-fetch-summary")).toContainText("1 个邮箱已暂停同步");
  await page.locator(".ih-head").getByText("English",{exact:true}).click();
  await expect(page.locator("#ih-fetch-summary")).toHaveText("Sync paused: 1");
  await page.locator(".ih-head").getByText("简体中文",{exact:true}).click();
  await expect(page.locator("#ih-fetch-summary")).toContainText("1 个邮箱已暂停同步");
  const enabled=await page.evaluate(async names=>{
    const {accounts}=await(await fetch("/api/accounts")).json();
    return names.map(n=>accounts.find(a=>a.username===n).syncEnabled);
  },names);
  expect(enabled).toEqual([false,true,true]);
  const pick=async()=>{for(const name of names.slice(0,2))await page.getByLabel('选择 '+name,{exact:true}).check();};
  const batch=name=>page.locator('.ih-org-bar').getByRole('button',{name,exact:true});
  const states=()=>page.evaluate(async names=>{
    const {accounts}=await (await fetch('/api/accounts')).json();
    return names.map(n=>{const a=accounts.find(x=>x.username===n);return [a.groupName||'',a.notificationsEnabled!==false,a.syncEnabled];});
  },names);
  await pick();await batch('调整分组').click();
  await dialog.locator('[name=groupName]').fill('联络组');
  await dialog.getByText('保存整理').click();await expect(dialog).toHaveCount(0);
  await expect(row).toContainText('主账户');await expect(row).toContainText('#订单');
  await pick();await batch('暂停通知').click();
  await expect.poll(states).toEqual([['联络组',false,false],['联络组',false,true],['',true,true]]);
  await page.reload();await pick();await batch('恢复通知').click();
  await expect.poll(states).toEqual([['联络组',true,false],['联络组',true,true],['',true,true]]);
  await expect(page.locator('#ih-fetch-summary')).toContainText('2 个邮箱已恢复通知');
});

test("CSV preview skips duplicates and invalid rows without writing before confirmation",async({page})=>{
  await unlock(page);
  await page.locator('[data-page="accounts"]').first().click();
  const username='csv'+Date.now()+'@gmail.com';
  const csv=[
    'username,provider,groupName,remark,tags',
    username+',google,工作组,"财务,主账户",订单',
    username+',google,工作组,重复记录,订单',
    'invalid-address,google,工作组,错误记录,订单',
  ].join('\r\n');
  const imported=()=>page.evaluate(async username=>{
    const {accounts}=await (await fetch('/api/accounts')).json();
    return accounts.filter(a=>a.username===username).map(({provider,remark})=>({provider,remark}));
  },username);
  await page.locator('[data-more="accounts-head"]').click();
  await page.locator('#ih-csv').click();
  const dialog=page.locator('dialog[open]');
  await dialog.locator('input[type=file]').setInputFiles({name:'accounts.csv',mimeType:'text/csv',buffer:Buffer.from(csv,'utf8')});
  for(const label of ['可导入 1','重复 1','错误 1'])await expect(dialog).toContainText(label);
  expect(await imported()).toEqual([]);
  await dialog.getByRole('button',{name:'导入 1 个邮箱',exact:true}).click();
  await expect(dialog).toHaveCount(0);
  expect(await imported()).toEqual([{provider:'google',remark:'财务,主账户'}]);
});

test('code center masks on entry, reload and exit; clipboard only on demand', async ({ page }) => {
  await unlock(page);
  const code='684219', account='codes@example.com';
  await page.route('**/api/v1/codes*', route=>route.fulfill({json:{
    success:true,accounts:[{address:account,id:"box"}],items:[
      {id:'code-test',code,platform:'Example Mail',account,receivedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+120000).toISOString(),domains:['verify.example.org']},
      {id:'old',code:"999888",platform:"Expired Mail",account,receivedAt:new Date(0).toISOString(),expiresAt:new Date(5000).toISOString(),domains:[]}]
  }}));
  await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async value=>{window.copiedCode=value;}}}));
  await page.locator('[data-page="codes"]').first().click();
  const list=page.locator('#ih-code-list');
  const button=name=>list.getByRole('button',{name,exact:true});
  await expect(list).toContainText('Example Mail');
  await expect(list).not.toContainText('Expired Mail');
  const language=name=>page.locator('.ih-head').getByRole('button',{name,exact:true}).click();
  const search=page.locator('#ih-codes input[type=search]');
  await search.fill('Example');
  await language('English');
  await expect(search).toHaveValue('Example');
  await expect(button('Show')).toBeVisible();
  await expect(list).toContainText('Estimated time left');
  await expect(list).toContainText('Link domains · verify.example.org');
  await expect(list).not.toContainText(code);
  await search.fill('');
  await expect(list).not.toContainText('Expired Mail');
  await page.getByRole('button',{name:'Recognition rules'}).click();
  await expect(page.locator('dialog[open] [name=keyword]')).toHaveAttribute('placeholder','Pickup ID');
  await page.getByRole('button',{name:'Close rules'}).click();
  await language('简体中文');
  await expect(list).toContainText('预计剩余');
  await expect(list).not.toContainText(code);
  await button('显示').click();
  await expect(list).toContainText(code);
  await button('隐藏').click();
  await expect(list).not.toContainText(code);
  expect(await page.evaluate(()=>window.copiedCode)).toBeUndefined();
  await button('复制').click();
  await expect.poll(()=>page.evaluate(()=>window.copiedCode)).toBe(code);
  await expect(list).not.toContainText(code);
  await button('显示').click();
  await expect(list).toContainText(code);
  await page.reload();
  await expect(button('显示')).toBeVisible();
  await expect(list).not.toContainText(code);
  await page.getByLabel("包含已过期").check();
  await expect(list).toContainText("Expired Mail");
  await expect(button("复制").last()).toBeDisabled();
  await page.locator('[data-page="overview"]').first().click();
  await expect(list).toBeEmpty();
  await page.setViewportSize({width:390,height:844});
  await page.locator('.ih-mobile [data-page="codes"]').click();
  await expect(list).toContainText("Example Mail");
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTruthy();
});

test("Owner updates sync settings, refreshes metrics without losing edits and undoes",async({page})=>{
  await unlock(page);
  await page.locator('[data-page="admin"]').first().click();
  const panel=page.locator("#ih-sync-settings");
  const concurrency=panel.locator('[name=concurrency]');
  await expect(concurrency).toBeEnabled();
  const idle=panel.locator('[name=idleMaxSeconds]');
  const watch=panel.locator('[name=imapIdleEnabled]');
  await expect(watch).toBeChecked();
  await watch.uncheck();
  const previousIdle=await idle.inputValue();
  await idle.fill('1800');
  const previous=await concurrency.inputValue();
  const next=previous==="2"?"3":"2";
  await concurrency.fill(next);
  const updates=[];
  page.on('request',r=>{if(r.method()==='PUT'&&r.url().endsWith('/system/sync'))updates.push(r.method());});
  for(const [lang,label] of [['English','Save sync settings'],['简体中文','保存同步设置']]){
    await page.locator('.ih-head').getByText(lang,{exact:true}).click();
    await expect(panel.getByRole('button',{name:label,exact:true})).toBeVisible();
    await expect(concurrency).toHaveValue(next);
    await expect(idle).toHaveValue('1800');
    await expect(watch).not.toBeChecked();
    expect(updates).toEqual([]);
  }
  await panel.getByText("保存同步设置").click();
  await expect(panel.getByRole("status")).toContainText("已保存");
  await page.reload();
  await expect(idle).toHaveValue("1800");await expect(watch).not.toBeChecked();
  await expect(concurrency).toHaveValue(next);
  await concurrency.fill("7");
  const refresh=page.waitForResponse(r=>r.url().endsWith("/api/v1/system/sync"));
  await panel.getByText("刷新运行状态").click();
  await refresh;
  await expect(concurrency).toBeEnabled();
  await expect(concurrency).toHaveValue("7");
  page.once("dialog",d=>d.accept());
  await panel.getByText("撤销上次修改").click();
  await expect(concurrency).toHaveValue(previous);
  await expect(idle).toHaveValue(previousIdle);await expect(watch).toBeChecked();
});

test('Owner loads diagnostics on demand and exports a JSON report in memory',async({page})=>{
  let reads=0;
  const isRead=req=>req.method()==='GET' && new URL(req.url()).pathname==='/api/v1/system/diagnostics';
  page.on('request',req=>{if(isRead(req))reads++;});
  await unlock(page);
  await page.locator('[data-page="admin"]').first().click();
  const panel=page.locator('#ih-diagnostics');
  await expect(panel).toBeVisible();
  expect(reads).toBe(0);
  const loaded=page.waitForResponse(res=>isRead(res.request()));
  await panel.getByRole('button',{name:'读取运行状态',exact:true}).click();
  const res=await loaded;
  expect(res.ok()).toBe(true);
  for(const label of ['数据库','可用空间','邮箱账户'])await expect(panel).toContainText(label);
  expect(reads).toBe(1);
  await page.locator('.ih-head').getByText('English',{exact:true}).click();
  await expect(panel).toContainText('Free space');
  await expect(panel.getByText('Download diagnostics')).toBeEnabled();
  await page.locator('.ih-head').getByText('简体中文',{exact:true}).click();
  expect(reads).toBe(1);
  await page.evaluate(()=>{
    const create=URL.createObjectURL.bind(URL),blobs=new Map();
    URL.createObjectURL=blob=>{const url=create(blob);blobs.set(url,blob);return url;};
    const click=HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click=function(){
      if(!this.hasAttribute('download'))return click.call(this);
      const blob=blobs.get(this.href);
      window.report={name:this.download,body:blob.text()};
    };
  });
  await panel.getByRole('button',{name:'下载诊断报告',exact:true}).click();
  const report=await page.evaluate(async()=>({name:window.report.name,body:await window.report.body}));
  expect(report.name.endsWith('.json')).toBe(true);
  expect(JSON.parse(report.body)).toEqual((await res.json()).report);
  expect(report.body).not.toContain('qa-owner@example.com');
  expect(report.body).not.toContain(token);
  await page.setViewportSize({width:390,height:844});
  expect(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBeTruthy();
});

test("Owner disables CSV import and undoes without a restart",async({page})=>{
  await unlock(page);
  await page.locator('[data-page="admin"]').first().click();
  const panel=page.locator("#ih-features");
  const csv=panel.locator('[name="csvImport"]');
  await expect(csv).toBeChecked();
  const profiles=panel.locator('[name=profileExport]');
  await expect(profiles).toBeChecked();
  const schedule=panel.locator('[name=scheduledSend]');
  await expect(schedule).toBeChecked();
  const lookup=panel.locator('[name=lookupApi]');
  await expect(lookup).toBeChecked();
  const automation=panel.locator('[name=automation]');
  await expect(automation).toBeChecked();
  await automation.uncheck();
  await lookup.uncheck();
  await schedule.uncheck();
  await profiles.uncheck();
  await csv.uncheck();
  const imap=page.locator('#ih-imap-settings'),push=page.locator('#ih-push-services');
  const fields=[[imap.locator('textarea'),'example.org imap.example.org smtp.example.org'],[push.locator('[name=ntfy]'),'https://ntfy.example.org/team'],[push.locator('[name=gotify]'),'https://push.example.org']];
  for(const [el,value] of fields)await el.fill(value);
  const writes=[];
  page.on('request',r=>{if(r.method()==='PUT'&&/\/(features|push-services|imap-servers)$/.test(r.url()))writes.push(r.url());});
  for(const [lang,save] of [['English',/^Save/i],['简体中文',/^保存/]]){
    await page.locator('.ih-head').getByText(lang,{exact:true}).click();
    for(const box of [panel,imap,push])await expect(box.getByRole('button',{name:save})).toBeVisible();
    for(const flag of [csv,profiles,schedule,lookup,automation])await expect(flag).not.toBeChecked();
    for(const [el,value] of fields)await expect(el).toHaveValue(value);
    expect(writes).toEqual([]);
  }
  const edits=panel.locator('.ih-feature-changes li');
  await expect(edits).toHaveCount(5);
  await expect(panel.locator('[data-feature-source]')).toContainText('无需重启');
  let prompt;
  page.once('dialog',async d=>{prompt=d.message();await d.dismiss();});
  await panel.getByText('保存功能开关').click();
  expect(prompt).toContain('CSV 导入 · 开启 → 关闭');
  expect(prompt).toContain('待发预约将停止');
  expect(prompt).not.toContain('公开邮件分享');
  expect(writes).toEqual([]);
  await expect(edits).toHaveCount(5);
  page.once('dialog',d=>d.dismiss());
  await panel.getByText('重新读取开关').click();
  await expect(csv).not.toBeChecked();
  page.once("dialog",d=>d.accept());
  await panel.getByText("保存功能开关").click();
  await expect(edits).toHaveCount(0);
  await expect(panel.locator('[data-feature-source]')).toContainText('5 项与默认值不同');
  await expect(panel.getByText('保存功能开关')).toBeDisabled();
  await expect(panel.getByRole("status")).toContainText("已保存");
  await page.locator('[data-page="accounts"]').first().click();
  await expect(page.locator("#ih-csv")).toBeHidden();
  await expect(page.locator("#ih-export-profiles")).toBeHidden();
  await page.reload();
  await expect(page.locator("#ih-add")).toBeVisible();
  await page.locator('.ih-nav [data-page="overview"]').click();
  await page.locator('#ih-compose').click();
  const compose=page.locator('.ih-compose-dialog[open]');
  await expect(compose.locator('[type=datetime-local]')).toBeDisabled();
  await expect(compose.locator('[type=datetime-local]')).toBeHidden();
  await compose.locator('.ih-dialog-close').click();
  await page.locator('.ih-nav [data-page="accounts"]').click();
  await expect(page.locator("#ih-csv")).toBeHidden();
  await expect(page.locator("#ih-export-profiles")).toBeHidden();
  await page.locator('[data-page="admin"]').first().click();
  page.once("dialog",async d=>{prompt=d.message();await d.accept();});
  await panel.getByText("撤销上次更改").click();
  expect(prompt).toContain('已有通知重试将恢复');
  await expect(automation).toBeChecked();
  expect(prompt).toContain('CSV 导入 · 关闭 → 开启');
  await expect(panel.locator('[data-feature-source]')).toContainText('0 项与默认值不同');
  await expect(csv).toBeChecked();
  await expect(schedule).toBeChecked();
  await expect(lookup).toBeChecked();
  await page.locator('[data-page="accounts"]').first().click();
  await page.locator('[data-more="accounts-head"]').click();
  await expect(page.locator("#ih-csv")).toBeVisible();
  await expect(page.locator("#ih-export-profiles")).toBeVisible();
});

test('Owner creates and validates a snapshot from settings',async({page})=>{
  await unlock(page);
  await page.locator('[data-page="admin"]').first().click();
  const box=page.locator('#ih-backups');
  await box.getByText('立即备份',{exact:true}).click();
  await expect(box.getByRole('status')).toContainText('备份已生成并校验',{timeout:15000});
  await expect(box.getByText('下载加密包').first()).toHaveAttribute('href',/\.ihb\/download$/);
  await box.locator("select").selectOption("12");
  await box.locator("input[type=number]").fill("13");
  await box.getByText('校验',{exact:true}).first().click();
  await expect(box.getByRole('status')).toContainText('校验通过',{timeout:15000});
  await expect(box.locator("select")).toHaveValue("12");
  await expect(box.locator("input[type=number]")).toHaveValue("13");
  await box.getByText('恢复预览',{exact:true}).first().click();
  await expect(box.getByRole('status')).toContainText('恢复演练完成',{timeout:15000});
  await expect(box.getByRole('table')).toContainText('恢复后');
  await expect(box.getByText('登录与发信检查')).toBeVisible();
  await expect(box).toContainText('恢复码会全部清除');
  await expect(box.getByRole('table')).toContainText('Owner 绑定');
  await expect(box.getByRole('row').filter({hasText:'待发与发送中'}).locator('td').last()).toHaveText('0');
  await expect(box.getByRole('row').filter({hasText:'会话'}).locator('td').last()).toHaveText('0');
  const lang=name=>page.locator(".ih-head").getByText(name,{exact:true}).click();
  const writes=[];
  page.on("request",r=>{if(r.method()!=="GET"&&new URL(r.url()).pathname.startsWith("/api/v1/system/backups"))writes.push(r.method());});
  const table=box.getByRole("table"),numbers=()=>table.locator("td").allTextContents();
  const before=await numbers();
  expect(before.length).toBeGreaterThan(0);
  await lang("English");
  await expect(table).toContainText("After restore");
  await expect(box).toContainText("All recovery codes will be cleared");
  await expect(box.getByText(/Unsaved backup schedule/)).toBeVisible();
  expect(await numbers()).toEqual(before);
  await lang("简体中文");
  await expect(table).toContainText("恢复后");
  expect(await numbers()).toEqual(before);
  await expect(box.locator("select")).toHaveValue("12");
  await expect(box.locator("input[type=number]")).toHaveValue("13");
  expect(writes).toEqual([]);
  await box.getByText('关闭预览',{exact:true}).click();
  await expect(box.getByRole('table')).toBeHidden();
});

test('Owner configures and clears WebDAV without echoing secrets',async({page})=>{
  await unlock(page);
  await page.locator('[data-page="admin"]').first().click();
  const box=page.locator('#ih-dav');
  await box.locator('input[type=url]').fill('https://dav.example.com/archive/');
  await box.locator('input[type=text]').fill('backup-user');
  const password=box.locator('input[type=password]');
  await password.fill('fixture-only');
  const lang=name=>page.locator(".ih-head").getByText(name,{exact:true}).click();
  const writes=[];
  page.on("request",r=>{if(r.method()!=="GET"&&new URL(r.url()).pathname.startsWith("/api/v1/system/backups"))writes.push(r.method());});
  for(const [name,caption] of [["English","Save WebDAV"],["简体中文","保存 WebDAV"]]){
    await lang(name);
    await expect(box.getByRole("button",{name:caption,exact:true})).toBeVisible();
    await expect(box.locator("input[type=url]")).toHaveValue("https://dav.example.com/archive/");
    await expect(box.locator("input[type=text]")).toHaveValue("backup-user");
    await expect(password).toHaveValue("fixture-only");
    await expect(password).toHaveAttribute("type","password");
    expect(writes).toEqual([]);
  }
  await box.getByText('保存 WebDAV').click();
  await expect(box.getByRole('status')).toContainText('尚未验证');
  await expect(password).toHaveValue('');
  await lang("English");
  await expect(password).toHaveValue("");
  await expect(box.getByRole("status")).toContainText("unverified");
  await lang("简体中文");
  expect(writes).toEqual(["PUT"]);
  page.once('dialog',d=>d.accept());
  await box.getByText('移除配置').click();
  await expect(box.getByRole('status')).toContainText('未配置异地备份');
});

test('Owner runs local upgrade preflight on demand',async({page})=>{
  const reads=[];
  page.on('request',req=>{if(req.url().includes('/system/version?check='))reads.push(req.method()+new URL(req.url()).search);});
  await unlock(page);
  await page.locator('[data-page="admin"]').first().click();
  const panel=page.locator('#ih-version');
  await expect(panel).toContainText('运行版本 v');
  expect(reads).toEqual([]);
  await panel.getByRole('button',{name:'升级前预检'}).click();
  await expect(panel).toContainText('数据卷可用空间');
  await expect(panel).toContainText('数据库结构版本');
  await page.locator('.ih-head').getByText('English',{exact:true}).click();
  await expect(panel).toContainText('Data volume free');
  await expect(panel).toContainText('store the master key separately');
  await page.locator('.ih-head').getByText('简体中文',{exact:true}).click();
  await panel.getByText('前往加密备份').click();
  await expect(page.locator('#ih-backups')).toBeInViewport();
  expect(reads).toEqual(['GET?check=preflight']);
});

test('Owner upgrade requires trusted target and clears password after submit',async({page})=>{
  let payload,posts=0,checks=0;
  page.on('request',req=>{if(req.url().includes('/system/version?check='))checks++;});
  const digest='sha256:'+'b'.repeat(64);
  await page.route('**/api/v1/system/upgrade',route=>{
    if(route.request().method()==='POST'){payload=route.request().postDataJSON();posts++;}
    return route.fulfill({json:route.request().method()==='POST'?{success:true}:payload?{phase:'reverted',ready:false}:{phase:'idle',ready:true}});
  });
  await page.route('**/api/v1/system/version?check=release',route=>route.fulfill({json:{state:'newer',tag:'v2.0.0',signature:{status:'verified',compatible:true,digest,targetSchema:10}}}));
  await page.route('**/api/v1/system/version?check=1',route=>route.fulfill({json:{status:'unavailable'}}));
  await unlock(page);
  await page.locator('[data-page="admin"]').first().click();
  const box=page.locator('#ih-version'),install=box.getByText('备份并升级',{exact:true});
  await expect(box).toContainText('升级服务就绪');
  await expect(install).toBeHidden();
  await box.getByText('检查更新',{exact:true}).click();
  const pass=box.locator('input[autocomplete="current-password"]');
  const language=name=>page.locator('.ih-head').getByText(name,{exact:true}).click();
  await pass.fill('test-only');
  await language('English');
  await expect(box.getByText('Back up and upgrade',{exact:true})).toBeVisible();
  await expect(box).toContainText('Release v2.0.0');
  await expect(box).toContainText('Valid release signature');
  await expect(pass).toHaveValue('test-only');
  await language('简体中文');
  expect(posts).toBe(0);
  expect(checks).toBe(2);
  page.once('dialog',d=>d.accept());
  await install.click();
  await expect(install).toBeHidden();
  expect(payload).toEqual({digest,password:'test-only'});
  await expect(pass).toHaveValue('');
  await language('English');
  await expect(box).toContainText('Previous image restored',{timeout:7000});
  await language('简体中文');
  await expect(box).toContainText('已回滚旧镜像');
  await expect(install).toBeHidden();
  expect(posts).toBe(1);
  expect(checks).toBe(2);
});

test('mail refresh preserves reader and scroll, suspends for batch and other views',async({page})=>{
  await unlock(page);
  await page.clock.install();
  await mockMailExperience(page);
  const rows=page.locator('#ih-mail-list .ih-mail-row');
  await expect(rows.first()).toContainText('登录验证码');
  let subjects=['第一封','正在阅读'],calls=0;
  await page.route('**/api/mails?*',route=>{
    calls++;
    const mails=subjects.map(subject=>({id:subject,subject,account:'a@example.com',sender:'alerts@example.com',content:subject.repeat(1200),preview:subject,category:'通知',receivedAt:'2026-09-28T10:01:00.000Z',direction:'received',isRead:true}));
    return route.fulfill({json:{mails,pagination:{page:1,pageSize:50,total:mails.length,totalPages:1},facets:{全部:mails.length,通知:mails.length}}});
  });
  await page.locator('#ih-mail-refresh').click();
  await rows.filter({hasText:'正在阅读'}).locator('strong').click();
  const reader=page.locator('#ih-mail-reader'),title=reader.locator('h2');
  await expect(title).toHaveText('正在阅读');
  await page.addStyleTag({content:'#ih-mail-reader {height:180px!important;max-height:180px!important;overflow:auto!important}'});
  await reader.evaluate(el=>el.scrollTop=90);
  subjects.unshift('新到邮件');
  await page.clock.fastForward(61000);
  await expect(rows.first()).toContainText('新到邮件');
  await expect(title).toHaveText('正在阅读');
  expect(await reader.evaluate(el=>el.scrollTop)).toBe(90);
  await rows.first().locator('input').check();
  const before=calls;
  await page.clock.fastForward(61000);
  expect(calls).toBe(before);
  await expect(rows.first().locator('input')).toBeChecked();
  await rows.first().locator('input').uncheck();
  await page.locator('#ih-mail-summary').click();
  await page.locator('#ih-mail-refresh').click();
  await expect(page.locator('#ih-mail-refresh')).toBeEnabled();
  await expect(title).toHaveText('正在阅读');
  await page.reload();
  await expect(title).toHaveText('正在阅读');
  await page.locator('[data-page="accounts"]').first().click();
  const hidden=calls;
  await page.clock.fastForward(61000);
  expect(calls).toBe(hidden);
  await page.locator('[data-page="overview"]').first().click();
  await page.locator('[data-more="overview-head"]').click();
  await page.locator('#ih-auto-refresh').selectOption('0');
  await page.clock.fastForward(61000);
  expect(calls).toBe(hidden);
  await page.reload();
  await expect(page.locator('#ih-auto-refresh')).toHaveValue('0');
});

test('a different active user locks the previous tab without clearing the new marker',async({page,context})=>{
  await unlock(page);
  await mockMailExperience(page);
  await expect(page.locator('#ih-mail-reader h2')).toHaveText('登录验证码');
  const other=await context.newPage();
  await other.goto('/');
  await expect(other.locator('#ih-mail-reader')).toBeVisible();
  await other.evaluate(()=>localStorage.setItem('inboxharbor.active-user','another-user'));
  await expect(page.locator('#ih-mail-reader')).toHaveCount(0);
  await expect(page.getByPlaceholder('邮箱地址')).toBeVisible();
  expect(await other.evaluate(()=>localStorage.getItem('inboxharbor.active-user'))).toBe('another-user');
  await other.close();
});

test('reply and forward use the original account, explicit recipient and safe quotes',async({page})=>{
  await unlock(page);
  await mockMailExperience(page);
  const sent=[];
  await page.route('**/api/mails/send',route=>{
    sent.push(route.request().postDataJSON());
    return route.fulfill({json:{success:true}});
  });
  const accounts=['b','a'].map(name=>({id:'account-'+name,username:name+'@example.com',provider:'google',status:'active',readEnabled:true,sendEnabled:true,syncEnabled:true,providerScopes:'https://www.googleapis.com/auth/gmail.send'}));
  await page.route('**/api/accounts',r=>r.fulfill({json:{accounts}}));
  await page.route('**/api/mails?*',r=>r.fulfill({json:{mails:[{id:'code',sender:'alerts@example.com',subject:'登录验证码 123456',content:'验证码 123456',account:'a@example.com',category:'验证码'}],pagination:{page:1,total:1,totalPages:1}}}));
  await page.reload();
  const reader=page.locator('#ih-mail-reader'),dialog=page.locator('.ih-compose-dialog[open]');
  const field=name=>dialog.locator('[name='+name+']');
  const click=name=>reader.getByRole('button',{name,exact:true}).click();
  await click('回复');
  await expect(field('accountId')).toHaveValue('account-a');
  await expect(field('to')).toHaveValue('alerts@example.com');
  await expect(field('subject')).toHaveValue('Re: 验证邮件');
  await expect(field('body')).toHaveValue('');
  await dialog.getByText('附上可能含敏感信息的原文').click();
  await expect(field('body')).toHaveValue(/验证码 123456/);
  await expect(dialog.getByRole('status')).toContainText('有未保存修改');
  page.once('dialog',d=>d.accept());
  await dialog.locator('.ih-compose-cancel').click();
  await expect(dialog).toHaveCount(0);
  await click('转发');
  await expect(field('subject')).toHaveValue('Fwd: 验证邮件');
  await expect(field('body')).toHaveValue('');
  await dialog.locator('.ih-compose-cancel').click();
  let content='原邮件正文',replyTo='Support <support@example.com>';
  await page.route('**/api/mails?*',r=>r.fulfill({json:{mails:[{id:'note',sender:'Alice <alice@example.org>',replyTo,subject:'Re: 新通知',content,account:'a@example.com',category:'通知',hasAttachments:true}],pagination:{page:1,total:1,totalPages:1}}}));
  await page.reload();
  await click('回复');
  await expect(field('subject')).toHaveValue('Re: 新通知');
  await expect(field('to')).toHaveValue('support@example.com');
  await expect(dialog).toContainText('回复地址与原发件人不同');
  await expect(field('body')).toHaveValue(/> 原邮件正文/);
  await dialog.locator('.ih-compose-cancel').click();
  content='https://example.org/login?token=private';
  await page.reload();
  await click('转发');
  await expect(field('subject')).toHaveValue('Fwd: 验证邮件');
  await expect(field('body')).toHaveValue('');
  await dialog.locator('.ih-compose-cancel').click();
  content='原邮件正文';
  replyTo='a@example.com, b@example.com';
  await page.reload();
  await click('回复');
  await expect(field('to')).toHaveValue('');
  await dialog.locator('.ih-compose-cancel').click();
  await click('转发');
  await expect(field('accountId')).toHaveValue('account-a');
  await expect(field('to')).toHaveValue('');
  await expect(field('subject')).toHaveValue('Fwd: Re: 新通知');
  await expect(field('body')).toHaveValue(/原邮件正文/);
  await expect(dialog).toContainText('附件不会随信发送');
  await field('to').fill('recipient@example.org');
  page.once('dialog',d=>d.dismiss());
  await dialog.locator('[type=submit]').click();
  expect(sent).toEqual([]);
  page.on('dialog',d=>d.accept());
  await dialog.locator('[type=submit]').click();
  await expect(dialog).toHaveCount(0);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({accountId:'account-a',to:'recipient@example.org',body:expect.stringContaining('原邮件正文')});
});

test('private drafts autosave, reopen and update without sending',async({page})=>{
  await unlock(page);
  let sent=0;
  await page.route('**/api/mails/send',r=>{sent++;return r.fulfill({json:{success:true}});});
  const subject='draft-'+Date.now(),body='第一行\n尚未定稿 <b>原样保留</b>';
  const form=page.locator('.ih-compose-dialog[open]');
  const field=name=>form.locator('[name='+name+']');
  async function resume(){
    await page.reload();
    await page.locator('[data-more="overview-head"]').click();
  await page.locator('#ih-drafts').click();
    const row=page.locator('.ih-draft-row').filter({hasText:subject});
    await expect(row).toHaveCount(1);
    await row.getByText('继续编辑').click();
    await expect(field('subject')).toHaveValue(subject);
  }
  await page.locator('#ih-compose').click();
  await field('subject').fill(subject);
  await field('body').fill(body);
  await expect(form.getByRole('status')).toContainText('草稿已保存',{timeout:8000});
  await resume();
  await expect(field('to')).toHaveValue('');
  await expect(field('body')).toHaveValue(body);
  await field('to').fill('recipient@example.org');
  await field('body').fill(body+' 已修改');
  await form.getByText('保存草稿',{exact:true}).click();
  await expect(form).toHaveCount(0);
  await resume();
  await expect(field('to')).toHaveValue('recipient@example.org');
  await expect(field('body')).toHaveValue(body+' 已修改');
  await form.locator('.ih-compose-cancel').click();
  await page.locator('[data-more="overview-head"]').click();
  await page.locator('#ih-drafts').click();
  page.once('dialog',d=>d.accept());
  await page.locator('.ih-draft-row').filter({hasText:subject}).getByText('删除草稿').click();
  await expect(page.locator('.ih-draft-row').filter({hasText:subject})).toHaveCount(0);
  expect(sent).toBe(0);
});

test('personal template and signature insert at cursor, preserve content and autosave',async({page})=>{
  await unlock(page);
  const subject='template-test-'+Date.now();
  await page.locator('#ih-compose').click();
  const form=page.locator('.ih-compose-dialog[open]');
  await form.getByText('管理签名与模板').click();
  const editor=page.locator('.ih-template-dialog[open]');
  await expect(editor.getByRole('status')).toContainText('共 ');
  await editor.getByLabel('名称').fill('测试签名');
  await editor.getByLabel('内容').fill('李明 <support@example.org>');
  await editor.getByText('保存条目').click();
  await expect(editor.getByRole('status')).toHaveText('已保存');
  await editor.getByLabel('类型').selectOption('template');
  await editor.getByLabel('名称').fill('测试模板');
  await editor.getByLabel('模板主题').fill('默认标题');
  await editor.getByLabel('内容').fill('收到，谢谢。');
  await editor.getByText('保存条目').click();
  await expect(editor.locator('select').first().locator('option')).toHaveCount(3);
  await editor.getByLabel('关闭管理').click();
  const body=form.locator('[name=body]'),title=form.locator('[name=subject]');
  await title.fill(subject);
  await body.fill('前文后文');
  await body.evaluate(el=>el.setSelectionRange(2,2));
  const picker=form.getByLabel('选择签名或模板'),insert=form.getByRole('button',{name:'插入',exact:true});
  await picker.selectOption({label:'模板 · 测试模板'});
  await insert.click();
  await expect(body).toHaveValue('前文收到，谢谢。后文');
  await expect(title).toHaveValue(subject);
  await picker.selectOption({label:'签名 · 测试签名'});
  await insert.click();await insert.click();
  await expect(form).toContainText('正文中已包含该签名');
  const text=await body.inputValue();
  expect(text.split('李明 <support@example.org>')).toHaveLength(2);
  await expect(form.getByRole('status')).toContainText('草稿已保存',{timeout:8000});
  await page.reload();
  await page.locator('[data-more="overview-head"]').click();
  await page.locator('#ih-drafts').click();
  await page.locator('.ih-draft-row').filter({hasText:subject}).getByText('继续编辑').click();
  await expect(body).toHaveValue(text);
  await expect(title).toHaveValue(subject);
});

test('trash supports undo and explicit restore without provider writes',async({page})=>{
  await unlock(page);
  await mockMailExperience(page);
  let trashed=false;
  const calls=[];
  const mail={id:'mail-a',subject:'测试回收站',content:'body',account:'a@example.com',sender:'alice@example.org',category:'通知'};
  await page.route('**/api/mails?*',r=>r.fulfill({json:{mails:trashed?[]:[mail],pagination:{page:1,total:trashed?0:1,totalPages:1}}}));
  await page.route('**/api/mails/mail-a',r=>{
    expect(r.request().method()).toBe('DELETE');
    calls.push('move');trashed=true;
    return r.fulfill({json:{success:true}});
  });
  await page.route('**/api/v1/trash**',r=>{
    const req=r.request();
    if(req.method()==='POST'){
      const action=new URL(req.url()).pathname.split('/').pop();
      calls.push(action);trashed=action==='move';
      return r.fulfill({json:{success:true}});
    }
    return r.fulfill({json:{items:trashed?[{...mail,removed:Date.now()}]:[],total:trashed?1:0,page:1,pages:1}});
  });
  await page.reload();
  await expect(page.locator('#ih-mail-reader h2')).toHaveText(mail.subject);
  page.on('dialog',d=>d.accept());
  await page.locator('[data-more="reader"]').click();
  await page.locator('#ih-mail-reader').getByText('删除邮件').click();
  await expect(page.locator('#ih-mail-list')).toContainText('暂无收件');
  await page.getByText('撤销移入').click();
  await expect(page.locator('#ih-mail-reader h2')).toHaveText(mail.subject);
  await page.locator('#ih-mail-select-page').check();
  await page.locator('#ih-trash-selected').click();
  await expect(page.locator('#ih-mail-list')).toContainText('暂无收件');
  await page.locator('[data-more="overview-head"]').click();
  await page.locator('#ih-trash').click();
  const box=page.locator('.ih-trash-dialog');
  await box.getByText(mail.subject).click();
  await box.getByText('恢复所选').click();
  await expect(box).toContainText('回收站为空');
  await box.getByLabel('关闭回收站').click();
  await expect(page.locator('#ih-mail-reader h2')).toHaveText(mail.subject);
  expect(calls).toEqual(['move','restore','move','restore']);
});

test('schedule explicitly instead of sending immediately',async({page})=>{
  await unlock(page);
  await mockMailExperience(page);
  const accounts=[{id:'account-a',username:'a@example.com',provider:'imap',status:'active',readEnabled:true,sendEnabled:true}];
  await page.route('**/api/accounts',r=>r.fulfill({json:{accounts}}));
  await page.route('**/api/v1/drafts**',r=>r.fulfill({json:{id:'draft-a',revision:1,updatedAt:Date.now()}}));
  const scheduled=[],sent=[];
  await page.route('**/api/mails/send',r=>{sent.push(1);return r.fulfill({json:{}});});
  await page.route('**/api/v1/outbox',r=>{
    scheduled.push(r.request().postDataJSON());
    return r.fulfill({json:{id:'queued',message:'已预约'}});
  });
  await page.reload();
  await page.locator('#ih-compose').click();
  const dialog=page.locator('.ih-compose-dialog[open]');
  await dialog.locator('select[name=accountId]').selectOption('account-a');
  for(const [key,value] of Object.entries({to:'demo@example.org',subject:'Hello',body:'Test'}))
    await dialog.locator('[name='+key+']').fill(value);
  const date=await page.evaluate(()=>{const d=new Date(Date.now()+3600000);return new Date(+d-d.getTimezoneOffset()*60000).toISOString().slice(0,16);});
  await dialog.locator('[type=datetime-local]').fill(date);
  page.on('dialog',d=>d.accept());
  await dialog.getByRole('button',{name:'预约发送'}).click();
  await expect(dialog).toHaveCount(0);
  expect(scheduled).toHaveLength(1);
  expect(scheduled[0]).toMatchObject({confirm:true,to:'demo@example.org',due:expect.any(Number)});
  expect(sent).toHaveLength(0);
});

test('reader loads selected conversation on demand as plain text',async({page})=>{
  await unlock(page);
  const calls=[];
  const item={id:'prior',subject:'前一封邮件',sender:'prior@example.org',content:'会话内容 <b>原样显示</b>'};
  await page.route('**/api/mails/*/thread',route=>{
    calls.push(new URL(route.request().url()).pathname);
    return route.fulfill({json:{items:[item],total:1}});
  });
  await mockMailExperience(page);
  const reader=page.locator('#ih-mail-reader');
  const toggle=reader.getByText('查看会话',{exact:true});
  await expect(toggle).toBeVisible();
  expect(calls).toEqual([]);
  await toggle.click();
  for(const value of [item.subject,item.sender,item.content])await expect(reader).toContainText(value);
  expect(calls).toEqual(['/api/mails/mail-a/thread']);
});

test('attachments download only after a user request and confirmation',async({page})=>{
  await unlock(page);
  await mockMailExperience(page);
  await page.route('**/api/mails?*',r=>r.fulfill({json:{mails:[{id:'files',sender:'from@example.org',subject:'Invoice',account:'a@example.com',hasAttachments:true,content:'test'}],pagination:{page:1,total:1,totalPages:1}}}));
  let reads=0;
  await page.route('**/api/mails/files/attachments',r=>{
    reads++;
    return r.fulfill({json:{items:[{name:'demo.txt',key:'k',size:4,available:true}]}});
  });
  await page.route('**/api/mails/files/attachments/0?key=k',r=>r.fulfill({contentType:'application/octet-stream',body:'test'}));
  await page.reload();
  const button=page.getByRole('button',{name:'读取附件',exact:true});
  await expect(button).toBeVisible();
  expect(reads).toBe(0);
  await button.click();
  page.once('dialog',d=>d.accept());
  const [file]=await Promise.all([page.waitForEvent('download'),page.getByRole('button',{name:/下载 demo/}).click()]);
  expect(file.suggestedFilename()).toBe('demo.txt');
  expect(reads).toBe(1);
});

test('mobile reading dialog preserves selection, size and text privacy',async({page})=>{
  await page.setViewportSize({width:390,height:844});
  await unlock(page);await mockMailExperience(page);
  const reader=page.locator('#ih-mail-reader'),dialog=page.locator('dialog.ih-reading-dialog');
  await expect(reader.locator('.ih-mail-body')).toHaveText('验证码 123456');
  await page.locator('[data-more="reader"]').click();
  await reader.getByRole('button',{name:'独立阅读'}).click();
  await expect(dialog.locator('.ih-mail-body')).toHaveText('验证码 123456');
  expect(await dialog.evaluate(d=>d.scrollWidth<=d.clientWidth)).toBeTruthy();
  await dialog.getByRole('button',{name:'放大正文'}).click();
  await expect(dialog.locator('.ih-mail-body')).toHaveCSS('font-size','18px');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(reader.locator('h2')).toHaveText('登录验证码');
  await page.reload();
  await expect(reader.locator('.ih-mail-body')).toHaveCSS('font-size','18px');
  await page.locator('[data-more="reader"]').click();
  await reader.getByRole('button',{name:'恢复默认字号'}).click();
  await expect(reader.locator('.ih-mail-body')).toHaveCSS('font-size','16px');
  await reader.getByRole('button',{name:'独立阅读'}).click();
  await page.evaluate(()=>window.dispatchEvent(new StorageEvent('storage',{key:'inboxharbor.active-user',newValue:'another'})));
  await expect(dialog).toHaveCount(0);
  await expect(reader).toHaveCount(0);
});

test('opt-in reader keys follow selection and ignore editing and batch selection',async({page})=>{
  await unlock(page);await mockMailExperience(page);
  const mails=['First','Next'].map(subject=>({id:subject,subject,sender:'demo@example.com',account:'a@example.com',isRead:true,content:'text'}));
  await page.route('**/api/mails?*',r=>r.fulfill({json:{mails,pagination:{page:1,total:2,totalPages:1}}}));
  await page.reload();
  const reader=page.locator('#ih-mail-reader'),title=reader.locator('h2');
  await expect(title).toHaveText('First');
  await page.keyboard.press('j');
  await expect(title).toHaveText('First');
  await page.locator('[data-more="reader"]').click();
  await reader.getByLabel('快捷键').check();
  await page.locator('[data-more="reader"]').click();
  await page.keyboard.press('j');
  await expect(title).toHaveText('Next');
  await page.keyboard.press('k');
  await expect(title).toHaveText('First');
  await page.keyboard.press('o');
  await expect(page.locator('.ih-reading-dialog')).toBeVisible();
  await page.keyboard.press('j');
  await page.keyboard.press('Escape');
  await expect(title).toHaveText('First');
  await page.keyboard.press('/');
  await expect(page.locator('#ih-mail-search')).toBeFocused();
  await page.keyboard.type('jko');
  await expect(page.locator('#ih-mail-search')).toHaveValue('jko');
  await page.reload();
  await expect(reader.getByLabel('快捷键')).toBeChecked();
  await page.locator('#ih-mail-select-page').check();
  await page.locator('#ih-mail-select-page').blur();
  await page.keyboard.press('j');
  await expect(title).toHaveText('First');
});

test('Owner sees backup failure advice and refreshed history without a reload',async({page})=>{
  await unlock(page);
  let failed=false;
  const message='解密与认证失败 [AUTH] 请核对另一份副本';
  await page.route('**/api/v1/system/backups',route=>{
    if(route.request().method()==='POST'){
      failed=true;
      return route.fulfill({status:500,json:{message}});
    }
    return route.fulfill({json:{items:[],settings:{intervalHours:0,keep:7},failures:failed?[{kind:'手动或升级前备份',at:'2026-10-20T12:00:00Z',message}]:[]}});
  });
  await page.reload();
  await page.locator('[data-page="admin"]').first().click();
  const box=page.locator('#ih-backups');
  await box.getByText('立即备份',{exact:true}).click();
  await expect(box.getByRole('status')).toContainText('[AUTH]');
  await box.getByText('近期备份失败记录（1）').click();
  await expect(box.locator('.ih-backup-history p')).toContainText(message);
});

test('browser alerts are opt-in and expose only counts, close on account switch',async({page})=>{
  await unlock(page);
  await page.addInitScript(()=>{
    const stats=window.alertStats={permission:0,notes:[],sounds:0,connections:0,closed:0};
    window.Notification=class {
      static permission='default';
      static async requestPermission(){stats.permission++;return this.permission='granted';}
      constructor(title,options){stats.notes.push({title,options});}
      close(){}
    };
    window.AudioContext=class {
      state='running';currentTime=0;destination={};
      async close(){}
      createGain(){return {gain:{setValueAtTime(){},linearRampToValueAtTime(){},exponentialRampToValueAtTime(){}},connect(){}};}
      createOscillator(){return {frequency:{},connect(){},start(){stats.sounds++;},stop(){}};}
    };
    const original=window.fetch;
    window.fetch=(url,opts)=>{
      if(url!=='/api/v1/browser-alerts')return original(url,opts);
      stats.connections++;
      const stream=new ReadableStream({start(controller){
        window.sendCount=()=>{
          const encoder=new TextEncoder();
          controller.enqueue(encoder.encode('data: {"cou'));
          controller.enqueue(encoder.encode('nt":2}'+String.fromCharCode(10,10)));
        };
        opts.signal.addEventListener('abort',()=>{stats.closed++;controller.close();});
      }});
      return Promise.resolve(new Response(stream,{headers:{'content-type':'text/event-stream'}}));
    };
  });
  await mockMailExperience(page);
  await page.locator('[data-page=notifications]').first().click();
  const panel=page.locator('#ih-browser-alerts');
  const stats=()=>page.evaluate(()=>window.alertStats);
  expect(await stats()).toEqual({permission:0,notes:[],sounds:0,connections:0,closed:0});
  await panel.getByText('开启浏览器通知').click();
  await panel.getByText('开启声音提醒').click();
  await expect.poll(async()=> (await stats()).connections).toBe(2);
  await page.evaluate(()=>window.sendCount());
  await expect.poll(async()=> (await stats()).sounds).toBe(1);
  const after=await stats();
  expect(after.permission).toBe(1);
  expect(after.notes).toHaveLength(1);
  expect(after.notes[0].options.body).toContain('2 封新邮件');
  expect(JSON.stringify(after.notes)).not.toMatch(/验证码|123456|example.com/);
  await page.locator('.ih-head').getByText('English',{exact:true}).click();
  await expect(panel.getByRole('status')).toHaveText('2 new messages');
  await expect(panel.getByText('Disable sound alerts')).toBeVisible();
  await expect(panel.getByText('Disable browser notifications')).toBeVisible();
  expect(await stats()).toEqual(after);
  await page.locator('.ih-head').getByText('简体中文',{exact:true}).click();
  await expect(panel.getByRole('status')).toContainText('2 封新邮件');
  expect(await stats()).toEqual(after);
  await page.evaluate(()=>window.dispatchEvent(new StorageEvent('storage',{key:'inboxharbor.active-user',newValue:'other'})));
  await expect(panel).toHaveCount(0);
  expect((await stats()).closed).toBe(2);
});

test('a standby tab takes over the alert stream when its peer closes',async({page,context})=>{
  await unlock(page);
  await context.addInitScript(()=>{
    window.Notification=class {
      static permission='granted';
      static async requestPermission(){return 'granted';}
    };
    window.streams=0;
    const original=window.fetch;
    window.fetch=(url,opts)=>{
      if(url!=='/api/v1/browser-alerts')return original(url,opts);
      window.streams++;
      return Promise.resolve(new Response(new ReadableStream({start(c){
        opts.signal.addEventListener('abort',()=>c.close());
      }}),{headers:{'content-type':'text/event-stream'}}));
    };
  });
  await page.reload();
  await page.locator('[data-page=notifications]').first().click();
  await page.getByText('开启浏览器通知',{exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>window.streams)).toBe(1);
  const other=await context.newPage();
  await other.goto('/');
  await expect(other.locator('#ih-browser-alerts [role=status]')).toContainText('待命');
  expect(await other.evaluate(()=>window.streams)).toBe(0);
  await page.close();
  await expect.poll(()=>other.evaluate(()=>window.streams)).toBe(1);
  await other.close();
});

test("workbench loads on demand, retries, remembers modules and returns to mail",async({page})=>{
  let calls=0;
  await page.route("**/api/stats",route=>++calls===1?route.fulfill({status:503,json:{}}):route.fulfill({json:{
    totalMails:321,totalCodes:23,totalAccounts:4,activeAccounts:3,invalidAccounts:1,
    syncFailures:1,notificationFailures:2,lastSuccessfulSyncAt:null
  }}));
  await unlock(page);
  expect(calls).toBe(0);
  await page.locator('.ih-nav [data-page="workbench"]').click();
  const panel=page.locator("#ih-workbench");
  await expect(panel.getByRole("status")).toContainText("统计暂不可用");
  await panel.getByRole("button",{name:"刷新统计"}).click();
  await expect(panel.getByText("321",{exact:true})).toBeVisible();
  await expect(panel.getByRole("status")).toContainText("检查连接");
  const stats=panel.getByRole("checkbox",{name:"邮件统计",exact:true});
  for(const checked of [false,true]){
    await stats.setChecked(checked);
    const prior=calls;
    await page.locator('.ih-head').getByText('English',{exact:true}).click();
    await expect(panel.getByRole('checkbox',{name:'Mail statistics'})).toBeChecked({checked});
    await expect(panel.getByText('321',{exact:true})).toBeVisible({visible:checked});
    await expect(panel.getByText('No activity yet')).toBeVisible();
    await expect(panel.getByRole('status')).toContainText('Check connections');
    await page.locator('.ih-head').getByText('简体中文',{exact:true}).click();
    expect(calls).toBe(prior);
    await expect(stats).toBeChecked({checked});
    await page.reload();
    await expect(panel).toBeVisible();
    await expect(stats).toBeChecked({checked});
    await expect(panel.getByRole("status")).toContainText("更新于");
    await expect(panel.getByText("321",{exact:true})).toBeVisible({visible:checked});
  }
  await page.setViewportSize({width:390,height:844});
  await expect(panel.getByRole("button",{name:"返回邮件中心"})).toBeVisible();
  expect(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  await panel.getByRole("button",{name:"返回邮件中心"}).click();
  await expect(panel).toBeHidden();
  await expect(page.locator("#ih-overview")).toBeVisible();
  await page.locator('.ih-mobile [data-page="workbench"]').click();
  await expect(panel).toBeVisible();
});

test("owner edits plain text announcements and dismisses a single revision",async({page})=>{
  let value={text:"",revision:0};
  await page.route("**/api/v1/notice",route=>{
    if(route.request().method()==="PUT"){
      const body=route.request().postDataJSON();
      if(body.revision!==value.revision)return route.fulfill({status:409,json:{message:"冲突"}});
      value={text:body.text,revision:value.revision+1};
    }
    return route.fulfill({json:value});
  });
  await unlock(page);
  await page.locator('.ih-nav [data-page="admin"]').click();
  const editor=page.locator("#ih-notice-editor");
  const banner=page.locator('aside[aria-label="站内公告"]');
  const input=editor.getByLabel("公告内容");
  await input.fill("<b>维护</b>");
  await page.locator(".ih-head").getByText("English",{exact:true}).click();
  await expect(editor.getByLabel("Announcement text")).toHaveValue("<b>维护</b>");
  await expect(editor.getByText("Publish announcement",{exact:true})).toBeVisible();
  await page.locator(".ih-head").getByText("简体中文",{exact:true}).click();
  await editor.getByText("发布公告",{exact:true}).click();
  await expect(banner).toContainText("<b>维护</b>");
  await expect(banner.locator("b")).toHaveCount(0);
  await banner.getByText("不再显示此公告").click();
  await page.reload();
  await expect(input).toHaveValue("<b>维护</b>");
  await expect(banner).toBeHidden();
  await input.fill("维护结束");
  await editor.getByText("发布公告",{exact:true}).click();
  await expect(banner).toBeVisible();
  await input.fill("");
  page.once("dialog",dialog=>dialog.accept());
  await editor.getByText("撤下公告",{exact:true}).click();
  await expect(banner).toBeHidden();
  await expect(editor.getByRole("status")).toHaveText("暂无公告");
});

test("Owner assigns per-member limits and reopens quota groups",async({page})=>{
  let value={revision:0,groups:[],users:[{id:"member",email:"member@example.com"}]};
  await page.route("**/api/v1/quota-groups",route=>{
    if(route.request().method()==="PUT"){
      const data=route.request().postDataJSON();
      value={...value,groups:data.groups,revision:data.revision+1};
    }
    return route.fulfill({json:value});
  });
  await unlock(page);
  await page.locator('.ih-nav [data-page="admin"]').click();
  const box=page.locator("#ih-quota-groups");
  await box.getByText("加载配额组",{exact:true}).click();
  await box.getByText("新增配额组").click();
  await box.getByLabel("组名",{exact:true}).fill("标准组");
  await box.getByLabel("每人邮箱上限").fill("0");
  await box.getByRole("combobox").selectOption({label:"标准组"});
  const invite=page.locator("#ih-invite-form");
  const email=invite.locator("[name=email]"),role=invite.locator("[name=role]"),ttl=invite.locator("[name=ttlHours]");
  let sent=0;
  await page.route("**/api/auth/invitations",r=>{
    if(r.request().method()!=="POST")return r.fallback();
    sent++;return r.fulfill({status:403,json:{success:false}});
  });
  await page.getByRole("button",{name:"创建邀请",exact:true}).click();
  await email.fill("unsaved@example.org");await role.selectOption("admin");await ttl.fill("48");
  await page.locator("#ih-invite-dialog .ih-dialog-close").click();
  for(const [lang,label,save] of [["English","Create invitation link","Save quota groups"],["简体中文","生成邀请链接","保存配额组"]]){
    await page.locator(".ih-head").getByText(lang,{exact:true}).click();
    await expect(invite.locator("[type=submit]")).toHaveText(label);
    await expect(box.locator("[type=submit]")).toHaveText(save);
    await expect(email).toHaveValue("unsaved@example.org");await expect(role).toHaveValue("admin");await expect(ttl).toHaveValue("48");
    await expect(box.getByRole("combobox")).toHaveValue("0");
    await expect(box.locator("option:checked")).toHaveText("标准组");
    await expect(box.locator("input[type=number]").first()).toHaveValue("0");
    expect(value.revision).toBe(0);expect(sent).toBe(0);
  }
  await box.getByText("保存配额组").click();
  await expect(box.getByRole("status")).toContainText("立即生效");
  expect(value.groups).toEqual([{name:"标准组",accounts:0,notifications:null,members:["member"]}]);
  await page.reload();
  await page.setViewportSize({width:390,height:844});
  await box.getByText("加载配额组",{exact:true}).click();
  await expect(box.getByRole("combobox")).toHaveValue("0");
  await expect(box.getByLabel("每人邮箱上限")).toHaveValue("0");
});

test("Owner previews, publishes and withdraws role-specific site help",async({page})=>{
  let data={revision:0,member:"",owner:""};
  await page.route("**/api/v1/site-help",route=>{
    if(route.request().method()==="PUT"){
      const body=route.request().postDataJSON();
      if(body.revision!==data.revision)return route.fulfill({status:409,json:{message:"版本冲突"}});
      data={...body,revision:data.revision+1};
    }
    return route.fulfill({json:data});
  });
  await unlock(page);
  const go=pageName=>page.locator('.ih-nav [data-page="'+pageName+'"]').click();
  await go("admin");
  const box=page.locator("#ih-help-editor");
  await box.getByText("加载帮助设置").click();
  const member=box.getByLabel("所有登录用户可见");
  const owner=box.getByLabel("仅 Owner 可见");
  await member.fill("<b>普通帮助</b>");
  await owner.fill("运维提示");
  await expect(box.locator("section p")).toHaveText(["<b>普通帮助</b>","运维提示"]);
  await expect(box.locator("b")).toHaveCount(0);
  const brand=page.locator('#ih-site-name'),legal=page.locator('#ih-legal-settings');
  const operator=legal.locator('form input').first(),email=legal.locator('input[type=email]');
  const writes=[];
  page.on('request',r=>{if(r.method()!=='GET'&&/branding|legal-settings|site-help/.test(r.url()))writes.push(r.url());});
  await brand.fill('邮件中心');await operator.fill('站点品牌');await email.fill('ops@example.org');
  for(const [lang,save,publish] of [['English','Save operator information','Publish help'],['简体中文','保存公开运营信息','发布帮助']]){
    await page.locator('.ih-head').getByText(lang,{exact:true}).click();
    await expect(legal.locator('button[type=submit]')).toHaveText(save);
    await expect(box.getByRole('button',{name:publish,exact:true})).toBeVisible();
    await expect(brand).toHaveValue('邮件中心');await expect(operator).toHaveValue('站点品牌');
    await expect(email).toHaveValue('ops@example.org');
    await expect(box.locator('textarea').first()).toHaveValue('<b>普通帮助</b>');
    await expect(box.locator('textarea').last()).toHaveValue('运维提示');
    await expect(box.locator('section p')).toHaveText(['<b>普通帮助</b>','运维提示']);
    await expect(box.locator('b')).toHaveCount(0);expect(writes).toEqual([]);expect(data.revision).toBe(0);
  }
  await box.getByText("发布帮助",{exact:true}).click();
  await expect(box.getByRole("status")).toContainText("帮助已发布");
  await go("guide");
  const display=page.locator("#ih-site-help");
  await expect(display).toContainText("运维提示");
  await expect(display.locator("b")).toHaveCount(0);
  await go("admin");
  await member.fill("");await owner.fill("");
  await box.getByText("发布帮助",{exact:true}).click();
  await expect(box.getByRole("status")).toContainText("帮助已发布");
  const loaded=page.waitForResponse(r=>r.url().endsWith("/api/v1/site-help"));
  await go("guide");await loaded;
  await expect(display).toBeEmpty();
  await expect(page.locator("#ih-guide")).toContainText("首次 Docker 手动启动");
});

test("login devices keeps the current session and confirms remote logout",async({page})=>{
  const now=new Date().toISOString();
  let sessions=["current","phone","second"].map(id=>({id,current:id==="current",device:id==="phone"?"Safari · iOS":"Chrome · Windows",createdAt:now,lastSeenAt:now,expiresAt:now}));
  await page.route("**/api/auth/sessions**",route=>{
    if(route.request().method()==="DELETE"){
      const id=route.request().url().split("/").pop();
      const total=sessions.length;
      sessions=sessions.filter(s=>s.current||(id!=="others"&&id!==s.id));
      return route.fulfill({json:{count:total-sessions.length}});
    }
    return route.fulfill({json:{sessions}});
  });
  await unlock(page);
  await page.locator('.ih-nav [data-page="profile"]').click();
  const box=page.locator("#ih-session-devices");
  const phone=box.locator(".ih-simple-row").filter({hasText:"Safari"});
  await expect(phone).toBeVisible();
  page.once("dialog",d=>d.dismiss());
  await phone.getByRole("button").click();
  await expect(phone).toBeVisible();
  page.once("dialog",d=>d.accept());
  await phone.getByRole("button").click();
  await expect(box.getByRole("status")).toContainText("当前有效登录 2 个");
  await expect(phone).toHaveCount(0);
  await page.setViewportSize({width:390,height:844});
  page.once("dialog",d=>d.accept());
  await box.getByText("退出其他设备").click();
  await expect(box.getByRole("status")).toContainText("当前有效登录 1 个");
  await expect(box.getByText("退出其他设备")).toBeDisabled();
  await expect(box.getByText("退出此登录")).toHaveCount(0);
  await expect(box.getByText(/当前登录/)).toBeVisible();
});

test("password confirmation for recovery rotation is masked, cancellable and cleared",async({page})=>{
  let count=0;
  await page.route("**/api/auth/recovery/regenerate",route=>{
    count++;
    expect(route.request().postDataJSON()).toEqual({currentPassword:"fixture password"});
    return route.fulfill({json:{recoveryCodes:["fixture-once"]}});
  });
  await unlock(page);
  await page.locator('.ih-nav [data-page="profile"]').click();
  const button=page.locator("#ih-recovery");
  await button.click();
  const dialog=page.getByRole("dialog",{name:"重新生成恢复码"});
  const input=dialog.getByLabel("验证当前密码");
  await expect(input).toHaveAttribute("type","password");
  await input.fill("cancelled");
  await dialog.getByText("取消").click();
  await expect(dialog).toHaveCount(0);
  expect(count).toBe(0);
  await page.setViewportSize({width:390,height:844});
  await button.click();
  await expect(input).toHaveValue("");
  await input.fill("fixture password");
  await dialog.getByText("确认生成").click();
  await expect(page.getByText("fixture-once")).toBeVisible();
  expect(count).toBe(1);
  await page.getByText("我已安全保存",{exact:true}).click();
  await expect(page.getByText("fixture-once")).toHaveCount(0);
});

test("profile language keeps unsaved inputs and does not change account security",async({page})=>{
  await unlock(page);
  await page.locator('.ih-nav [data-page="profile"]').click();
  await page.route("**/api/auth/users/*/quota",route=>route.fulfill({status:503,json:{success:false}}));
  await page.reload();
  await expect(page.locator("#ih-profile-quota")).toHaveText("暂时无法读取配额");
  const form=page.locator("#ih-password-form"),writes=[];
  await page.route("**/api/auth/**",r=>{
    const req=r.request();
    if(["GET","HEAD"].includes(req.method()))return r.fallback();
    writes.push([req.method(),new URL(req.url()).pathname]);
    return r.fulfill({status:403,json:{success:false}});
  });
  const old=form.locator("[name=currentPassword]"),next=form.locator("[name=newPassword]");
  await page.getByRole("button",{name:"修改密码",exact:true}).click();
  await old.fill("fixture-current");await next.fill("fixture-new-password");
  await page.locator("#ih-password-dialog .ih-dialog-close").click();
  await page.getByLabel("列表密度",{exact:true}).selectOption("compact");
  for(const [name,caption,density] of [["English","Update password","List density"],["简体中文","更新密码","列表密度"]]){
    await page.locator(".ih-head").getByText(name,{exact:true}).click();
    await expect(form.locator("[type=submit]")).toHaveText(caption);
    await expect(page.locator("#ih-profile-quota")).toHaveText(name==="English"?"Quotas unavailable":"暂时无法读取配额");
    await expect(old).toHaveValue("fixture-current");await expect(next).toHaveValue("fixture-new-password");
    await expect(page.getByLabel(density,{exact:true})).toHaveValue("compact");
    await expect(page.locator("#ih-profile-identity")).toContainText("qa-owner@example.com");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    expect(writes).toEqual([]);
  }
});

test("optional authenticator setup, recovery notice, login challenge and disable",async({page})=>{
  await unlock(page);
  let enabled=false;
  await page.route("**/api/auth/totp",route=>{
    if(route.request().method()==="GET")return route.fulfill({json:{enabled}});
    const body=route.request().postDataJSON();
    if(body.action==="start")return route.fulfill({json:{secret:"LOCALSETUPFIXTURE"}});
    enabled=body.action==="enable";
    return route.fulfill({json:{enabled,recoveryCodes:enabled?["fixture-recovery"]:undefined}});
  });
  await page.locator('.ih-nav [data-page="profile"]').click();
  const panel=page.locator("#ih-totp");
  const pass=panel.getByLabel("双重验证当前密码");
  await panel.getByText("查看双重验证状态").click();
  await pass.fill("fixture password");
  await panel.getByText("获取绑定密钥").click();
  await expect(panel).toContainText("LOCALSETUPFIXTURE");
  await pass.fill("fixture password");
  await panel.getByLabel("验证器动态码").fill("005924");
  const language=name=>page.locator(".ih-head").getByText(name,{exact:true}).click();
  await language("English");
  await expect(panel.getByLabel("Authenticator code",{exact:true})).toHaveValue("005924");
  await expect(panel).toContainText("LOCALSETUPFIXTURE");
  await language("简体中文");
  await panel.getByText("确认启用双重验证").click();
  await expect(page.getByText("fixture-recovery")).toBeVisible();
  await page.getByText("我已安全保存",{exact:true}).click();
  await expect(panel).not.toContainText("LOCALSETUPFIXTURE");
  await language("English");
  await expect(panel).not.toContainText("LOCALSETUPFIXTURE");
  await language("简体中文");
  await page.locator("#ih-recovery").click();
  await expect(page.getByLabel("恢复码轮换动态码")).toBeVisible();
  await page.getByRole("dialog",{name:"重新生成恢复码"}).getByText("取消").click();
  await page.locator(".ih-head").getByRole("button",{name:"退出",exact:true}).click();
  await page.route("**/api/auth/login",route=>{
    if(route.request().postDataJSON().otp!=="005924")return route.fulfill({json:{requiresTotp:true}});
    return route.continue();
  });
  await page.setViewportSize({width:390,height:844});
  await page.getByPlaceholder("邮箱地址").fill("qa-owner@example.com");
  await page.locator('#harbor-ui input[placeholder="密码"]').fill("qa safe password");
  const login=page.getByRole("button",{name:"登录",exact:true});
  await login.click();
  await page.getByLabel("登录动态码").fill("005924");
  await login.click();
  await page.locator('.ih-mobile [data-page="profile"]').click();
  await panel.getByText("查看双重验证状态").click();
  await pass.fill("fixture password");
  await panel.getByLabel("验证器动态码").fill("123456");
  await panel.getByText("确认关闭双重验证").click();
  await expect(panel).toContainText("双重验证已关闭");
});

test("audit filters and cursor paging remain independent of member management",async({page})=>{
  await unlock(page);
  let calls=0;
  await page.route("**/api/auth/audit**",route=>{
    const params=new URL(route.request().url()).searchParams;
    if(++calls===1)return route.fulfill({status:500,json:{message:"fixture"}});
    const older=params.has("before");
    const event={created_at:"2025-01-01T00:00:00.000Z",actor_email:"monitor@example.com",action:older?"session.revoked":"login.success"};
    return route.fulfill({json:{events:params.has("action")?[]:[event],next:older?null:"2025-01-01T00:00:00.000Z|test"}});
  });
  expect(calls).toBe(0);
  await page.locator('.ih-nav [data-page="admin"]').click();
  const box=page.locator("#ih-audit");
  await expect(box.getByRole("status")).toContainText("审计读取失败");
  await expect(page.locator("#ih-users")).toContainText("qa-owner@example.com");
  await box.getByLabel("审计类别").selectOption("security");
  await expect(box).toContainText("登录成功");
  await box.getByText("加载更早记录").click();
  await expect(box).toContainText("撤销登录");
  await expect(box.getByRole("status")).toContainText("已显示 2 条");
  const before=calls;
  await page.locator(".ih-head").getByText("English",{exact:true}).click();
  await expect(box.getByLabel("Audit category")).toHaveValue("security");
  await expect(box).toContainText("Signed in · login.success");
  await expect(box).toContainText("Session revoked · session.revoked");
  await page.locator(".ih-head").getByText("简体中文",{exact:true}).click();
  await expect(box.getByRole("status")).toContainText("已显示 2 条");
  expect(calls).toBe(before);
  await page.setViewportSize({width:390,height:844});
  await box.getByLabel("审计事件代码").fill("none");
  await box.getByRole("button",{name:"查询审计",exact:true}).click();
  await expect(box.getByRole("status")).toContainText("没有符合条件");
  await box.getByText("重置查询").click();
  await expect(box).toContainText("登录成功");
  expect(await box.evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
});

test("sidebar memory and mobile navigation keep the active page in view",async({page})=>{
  await page.setViewportSize({width:1440,height:900});
  await unlock(page);
  const toggle=page.locator(".ih-side-toggle");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded","false");
  await expect(page.locator(".ih-main")).toHaveCSS("margin-left","124px");
  await page.locator(".ih-nav [data-page=guide]").click();
  await page.reload();
  await expect(toggle).toHaveAttribute("aria-expanded","false");
  await expect(page.locator("#ih-guide")).toBeVisible();
  await page.setViewportSize({width:390,height:844});
  const active=page.locator('.ih-mobile [aria-current="page"]');
  const visible=()=>active.evaluate(b=>{
    const outer=b.parentElement.getBoundingClientRect(),rect=b.getBoundingClientRect();
    return rect.left>=outer.left-1&&rect.right<=outer.right+1;
  });
  // Guide is not one of the five tab-bar pages, so no tab is current.
  await expect(active).toHaveCount(0);
  await page.reload();
  await expect(page.locator(".ih-page.active")).toHaveAttribute("id","ih-guide");
  await expect(active).toHaveCount(0);
  await page.getByRole("button",{name:"全部页面"}).click();
  const dialog=page.getByRole("dialog",{name:"全部页面"});
  await dialog.getByRole("button",{name:"工作台"}).click();
  await expect(dialog).toHaveCount(0);
  await expect(active).toHaveAttribute("data-page","workbench");
  await expect.poll(visible).toBe(true);
  await page.setViewportSize({width:760,height:900});
  await expect(toggle).toBeHidden();
  await page.setViewportSize({width:761,height:900});
  await expect(toggle).toHaveAttribute("aria-expanded","false");
  await toggle.click();
  await expect(page.locator(".ih-main")).toHaveCSS("margin-left","288px");
});

test("appearance follows the system, preserves manual settings and resets on logout",async({page})=>{
  await page.emulateMedia({colorScheme:"light"});
  await unlock(page);
  await mockMailExperience(page);
  const nav=p=>page.locator('.ih-nav [data-page="'+p+'"]').click();
  const row=page.locator("#ih-mail-list .ih-mail-row").first();
  await expect(row).toBeVisible();
  const height=()=>row.evaluate(el=>el.getBoundingClientRect().height);
  const original=await height();
  await nav("profile");
  const theme=page.getByLabel("主题模式");
  const root=page.locator("#harbor-ui");
  await theme.selectOption("system");
  await expect(root).toHaveCSS("color-scheme","light");
  await page.emulateMedia({colorScheme:"dark"});
  await expect(root).toHaveCSS("color-scheme","dark");
  await expect(theme).toHaveCSS("color","rgb(237, 244, 252)");
  await theme.selectOption("light");
  await expect(root).toHaveCSS("color-scheme","light");
  await theme.selectOption("dark");
  await page.emulateMedia({colorScheme:"light"});
  await page.getByLabel("列表密度").selectOption("compact");
  await nav("overview");
  await page.reload();
  await expect(root).toHaveCSS("color-scheme","dark");
  await expect(row).toBeVisible();
  await expect.poll(height).toBeLessThan(original);
  await nav("profile");
  await page.getByLabel("邮件列表字号").selectOption("large");
  await nav("overview");
  await expect(row.locator("strong").first()).toHaveCSS("font-size","17px");
  await page.setViewportSize({width:390,height:844});
  await page.getByRole("button",{name:"全部页面"}).click();
  const dialog=page.getByRole("dialog",{name:"全部页面"});
  await expect(dialog).toHaveCSS("background-color","rgb(20, 35, 55)");
  await dialog.getByRole("button",{name:"个人中心"}).click();
  await page.getByText("恢复默认外观",{exact:true}).click();
  await expect(theme).toHaveValue("dark");
  await expect(page.getByLabel("列表密度")).toHaveValue("comfortable");
  await theme.selectOption("dark");
  await page.getByRole("button",{name:"全部页面"}).click();
  await page.getByRole("dialog",{name:"全部页面"}).getByRole("button",{name:"退出",exact:true}).click();
  await expect(page.getByPlaceholder("邮箱地址")).toBeVisible();
  await expect(root).toHaveCSS("color-scheme","dark");
});

test("phone swipes respect gesture boundaries, batch mode and independent reading",async({page})=>{
  await page.setViewportSize({width:390,height:844});
  await unlock(page);await mockMailExperience(page);
  const mails=["First","Next"].map(subject=>({id:subject,subject,content:subject,account:"a@example.com",isRead:true,sender:"demo@example.org"}));
  await page.route("**/api/mails?*",r=>r.fulfill({json:{mails,pagination:{page:1,total:2,totalPages:1},facets:{全部:2}}}));
  await page.reload();
  const reader=page.locator("#ih-mail-reader"),title=reader.locator("h2");
  const swipe=(x,y=0,host=reader,origin=190)=>host.locator(".ih-mail-body").evaluate((el,[x,y,origin])=>{
    for(const type of ["touchstart","touchmove","touchend"]){
      const end=type!=="touchstart";
      const touch=new Touch({identifier:1,target:el,clientX:origin+(end?x:0),clientY:350+(end?y:0)});
      el.dispatchEvent(new TouchEvent(type,{bubbles:true,cancelable:true,touches:type==="touchend"?[]:[touch],changedTouches:[touch]}));
    }
  },[x,y,origin]);
  await expect(title).toHaveText("First");
  await swipe(-120);
  await expect(title).toHaveText("First");
  await page.locator('.ih-mobile [data-page="profile"]').click();
  await page.getByLabel("手机正文滑动").selectOption("on");
  await page.locator('.ih-mobile [data-page="overview"]').click();
  await page.reload();
  await expect(title).toHaveText("First");
  await swipe(-22);await swipe(-95,135);await swipe(-120,0,reader,380);
  await expect(title).toHaveText("First");
  await page.locator("#ih-mail-select-page").check();
  await swipe(-120);
  await expect(title).toHaveText("First");
  await page.locator("#ih-mail-select-page").uncheck();
  await swipe(-120,4);
  await expect(title).toHaveText("Next");
  await swipe(-120);
  await expect(reader).toContainText("本页最后一封");
  await page.locator('[data-more="reader"]').click();
  await reader.getByRole("button",{name:"独立阅读"}).click();
  const dialog=page.locator(".ih-reading-dialog");
  await swipe(110,0,dialog);
  await expect(dialog.locator("h2")).toHaveText("First");
  await expect(dialog.locator(".ih-mail-body")).toHaveText("First");
  await page.keyboard.press("Escape");
  await expect(title).toHaveText("First");
  await reader.getByRole("button",{name:"下一封",exact:true}).click();
  await expect(title).toHaveText("Next");
});

test("opening an unread message retries after a failed read update",async({page})=>{
  await unlock(page);await mockMailExperience(page);
  const mails=["First","Next"].map(subject=>({id:subject,subject,content:subject,isRead:subject==="First"}));
  await page.route("**/api/mails?*",r=>r.fulfill({json:{mails,pagination:{page:1,total:2,totalPages:1}}}));
  let attempts=0;
  await page.route("**/api/mails/Next/state",r=>++attempts===1?
    r.fulfill({status:503,json:{message:"测试写入失败"}}):r.fulfill({json:{mail:{isRead:true}}}));
  await page.reload();
  const target=page.locator("#ih-mail-list .ih-mail-row").last();
  await target.click();
  await expect(page.locator(".ih-toast-error").filter({hasText:"测试写入失败"})).toContainText("测试写入失败");
  await target.click();
  await expect.poll(()=>attempts).toBe(2);
});

test("install entry and offline root never replay private API data",async({page,context})=>{
  await unlock(page);
  await page.evaluate(async()=>{await navigator.serviceWorker.ready;});
  await page.reload({waitUntil:"domcontentloaded"});
  await page.waitForFunction(()=>!!navigator.serviceWorker.controller);
  await page.locator('.ih-nav [data-page="profile"]').click();
  const panel=page.locator("#ih-install");
  await expect(panel).toContainText("添加到主屏幕");
  await page.evaluate(()=>{
    const event=new Event("beforeinstallprompt",{cancelable:true});
    event.prompt=async()=>{};
    event.userChoice=Promise.resolve({outcome:"dismissed"});
    window.dispatchEvent(event);
  });
  await panel.getByRole("button",{name:"安装到此设备"}).click();
  await expect(panel).toContainText("已取消");
  await page.locator(".ih-head").getByText("English",{exact:true}).click();
  await expect(panel.getByRole("status")).toContainText("Cancelled");
  await expect(panel).toContainText("Add to Home Screen");
  const probe=()=>page.evaluate(async()=>Promise.all(["/api/auth/me","/api/mails?page=1"].map(async url=>{
    try{return (await fetch(url,{cache:"no-store"})).status;}catch{return "offline";}
  })));
  expect(await probe()).toEqual([200,200]);
  try{
    await context.setOffline(true);
    await expect(page.locator("#ih-network")).toBeVisible();
    await expect(page.locator("#ih-network")).toContainText("Offline.");
    await page.locator(".ih-head").getByText("简体中文",{exact:true}).click();
    await expect(page.locator("#ih-network")).toContainText("网络已断开");
    expect(await probe()).toEqual(["offline","offline"]);
    const response=await page.goto("/",{waitUntil:"domcontentloaded"});
    expect(response.fromServiceWorker()).toBe(true);
    await expect(page.getByRole("link",{name:"Reconnect",exact:true})).toHaveAttribute("href","/");
    await expect(page.locator("body")).toContainText("离线");
    await expect(page.locator("body")).not.toContainText("qa-owner@example.com");
    expect(await page.evaluate(async()=>await caches.keys())).toEqual([]);
  }finally{await context.setOffline(false);}
  await page.getByText("重新连接").click();
  await expect(page.locator("#ih-profile")).toBeVisible();
});

test('background alerts require opt in and allow server-side cancellation',async({page})=>{
  await page.addInitScript(()=>{
    window.permissionCalls=0;
    Object.defineProperty(window,'Notification',{value:{permission:'granted',requestPermission:async()=>{window.permissionCalls++;return 'granted';}}});
    let sub=null;
    PushManager.prototype.getSubscription=async()=>sub;
    PushManager.prototype.subscribe=async options=>sub={options,endpoint:'https://fcm.googleapis.com/fcm/send/abcdefghijklmnopqrst'};
  });
  await unlock(page);
  const calls=[];
  await page.route('**/api/v1/web-push',route=>{
    calls.push(route.request().method());
    return route.fulfill({json:{publicKey:'BAAA',subscribed:calls.includes('PUT')}});
  });
  await page.locator('[data-page=notifications]').first().click();
  const panel=page.locator('#ih-web-push');
  await expect(panel).toBeVisible();
  expect(calls).toEqual([]);
  const language=name=>page.locator('.ih-head').getByText(name,{exact:true}).click();
  await language('English');
  await expect(panel.getByText('Enable background alerts')).toBeVisible();
  await language('简体中文');
  expect(await page.evaluate(()=>window.permissionCalls)).toBe(0);
  expect(calls).toEqual([]);
  await panel.getByText('开启后台提醒',{exact:true}).click();
  await expect(panel.getByRole('status')).toContainText('已开启');
  await panel.getByText('检查状态',{exact:true}).click();
  await expect(panel.getByRole('status')).toContainText('已订阅');
  await language('English');
  await expect(panel.getByText('Check status')).toBeVisible();
  await expect(panel.getByRole('status')).toContainText('Subscribed for this session');
  await language('简体中文');
  await expect(panel.getByRole('status')).toContainText('已订阅');
  expect(calls).toEqual(['GET','PUT','GET']);
  expect(await page.evaluate(()=>window.permissionCalls)).toBe(1);
  await panel.getByText('关闭后台提醒',{exact:true}).click();
  await expect(panel.getByRole('status')).toContainText('已取消');
  expect(calls).toEqual(['GET','PUT','GET','DELETE']);
});

test('privacy screen covers the viewport, survives reload and preserves dialogs',async({page})=>{
  await unlock(page);
  await mockMailExperience(page);
  const body=page.locator('#ih-mail-reader .ih-mail-body');
  await expect(body).toContainText('123456');
  const screen=page.locator('#ih-privacy-screen');
  const restore=()=>screen.getByRole('button',{name:'恢复显示'}).click();
  await page.locator('#ih-privacy-toggle').click();
  await expect(screen).toBeVisible();
  await expect(screen).not.toContainText(/123456|a@example|qa-owner/);
  await page.keyboard.press('Escape');
  await expect(screen).toBeVisible();
  const covered=()=>screen.evaluate(el=>el.matches(':modal')&&[1,innerWidth-2].every(x=>[1,innerHeight-2].every(y=>el.contains(document.elementFromPoint(x,y)))));
  expect(await covered()).toBe(true);
  await page.evaluate(()=>{
    const d=document.createElement('dialog');
    d.id='late-dialog';
    d.innerHTML='<textarea>unfinished</textarea>';
    document.body.append(d);d.showModal();
  });
  await expect(page.locator('#late-dialog')).toBeHidden();
  expect(await covered()).toBe(true);
  await restore();
  await expect(page.locator('#late-dialog textarea')).toHaveValue('unfinished');
  await page.keyboard.press('Alt+Shift+h');
  await expect(screen).toBeVisible();
  await restore();
  await page.keyboard.press('Escape');
  await expect(body).toContainText('123456');
  await page.locator('.ih-nav [data-page=profile]').click();
  await page.getByLabel('切到后台自动遮挡').selectOption('on');
  await page.evaluate(()=>window.dispatchEvent(new Event('pagehide')));
  await expect(screen).toBeVisible();
  await page.reload();
  await expect(screen).toBeVisible();
  await page.setViewportSize({width:360,height:740});
  expect(await covered()).toBe(true);
  await restore();
  await expect(page.locator('#ih-privacy-toggle')).toBeVisible();
  await expect(page.getByLabel('切到后台自动遮挡')).toHaveValue('on');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});

test('switching accounts removes covered OAuth input before showing login',async({page})=>{
  await unlock(page);
  await page.locator('.ih-nav [data-page=accounts]').click();
  await page.locator('#ih-add').click();
  await page.locator('dialog[open] textarea[name=emails]').fill('private@example.com');
  await page.keyboard.press('Alt+Shift+h');
  await expect(page.locator('#ih-privacy-screen')).toBeVisible();
  await page.evaluate(()=>window.dispatchEvent(new StorageEvent('storage',{key:'inboxharbor.active-user',newValue:'another'})));
  await expect(page.getByPlaceholder('邮箱地址')).toBeVisible();
  await expect(page.locator('dialog textarea[name=emails],#ih-privacy-screen')).toHaveCount(0);
});

test('manual timed sharing needs consent and supports immediate revocation',async({page})=>{
  await unlock(page);await mockMailExperience(page);
  const sent=[];
  await page.route('**/api/mails/mail-a/share-links',route=>{
    sent.push(route.request().postDataJSON());
    return route.fulfill({status:201,json:{id:'link1',url:'https://example.test/shared/mail/random',expiresAt:new Date(Date.now()+900000).toISOString(),maxAccesses:1}});
  });
  await page.route('**/api/share-links/link1/revoke',route=>route.fulfill({json:{success:true}}));
  await page.locator('[data-more="reader"]').click();
  await page.getByRole('button',{name:'限时分享'}).click();
  const dialog=page.locator('#ih-timed-share');
  const create=dialog.getByText('生成链接');
  await expect(create).toBeDisabled();
  await expect(dialog).toContainText('验证码');
  await dialog.getByRole('checkbox').check();
  await create.click();
  const address=dialog.getByLabel('分享地址');
  await expect(address).toHaveValue('https://example.test/shared/mail/random');
  expect(sent).toEqual([{minutes:15,maxAccesses:1,confirmed:true}]);
  await dialog.getByText('立即撤销').click();
  await expect(dialog).toContainText('链接已撤销');
  await expect(address).toHaveCount(0);
});

test('mail alias suggestion requires explicit confirmation and supports editing and removal',async({page})=>{
  await unlock(page);await mockMailExperience(page);
  let entries=[],revision=0;
  await page.route('**/api/v1/accounts/account-a/aliases',r=>{
    if(r.request().method()==='PUT'){
      const data=r.request().postDataJSON();
      expect(data.confirmed).toBe(true);expect(data.revision).toBe(revision);
      entries=data.entries;revision++;
    }
    return r.fulfill({json:{entries,revision}});
  });
  await page.locator('[data-more="reader"]').click();
  await page.getByRole('button',{name:'记录别名与网站'}).click();
  const dialog=page.locator('#ih-aliases');
  await expect(dialog.locator('[name=website]')).toHaveValue('example.com');
  await expect(dialog.locator('[name=alias]')).toHaveValue('a@example.com');
  await expect(dialog.getByRole('status')).toContainText('共 0 条');
  expect(revision).toBe(0);
  await dialog.locator('[name=alias]').fill('a+shop@example.com');
  await dialog.getByText('确认保存关联').click();
  await expect(dialog).toContainText('a+shop@example.com');
  await page.keyboard.press('Escape');
  await page.locator('.ih-nav [data-page=accounts]').click();
  await page.locator('[data-more="accounts-head"]').click();
  await page.getByRole('button',{name:'别名与网站',exact:true}).click();
  await dialog.getByText('编辑').click();
  await dialog.locator('[name=note]').fill('测试备注');
  await dialog.getByText('确认修改关联').click();
  await expect(dialog).toContainText('测试备注');
  await dialog.getByRole('searchbox').fill('missing');
  await expect(dialog).toContainText('没有匹配记录');
  await dialog.getByRole('searchbox').fill('');
  page.once('dialog',d=>d.accept());
  await dialog.getByText('移除',{exact:true}).click();
  await expect(dialog).toContainText('暂无记录');
  expect(revision).toBe(3);
});

test('reminder shortcut, due banner, original mail, snooze and completion',async({page})=>{
  await unlock(page);await mockMailExperience(page);
  let items=[],version=0;
  await page.route('**/api/v1/reminders**',route=>{
    const req=route.request();
    const now=Date.now();
    if(req.url().endsWith('/mail'))return route.fulfill({json:{id:'mail-a',subject:'提醒原文',content:'仍可查看正文'}});
    if(req.method()==='PUT'){
      const data=req.postDataJSON();
      expect(data.revision).toBe(version);
      expect(data.dueAt).toBeGreaterThan(now);
      items=[{mailId:'mail-a',subject:'提醒原文',revision:++version,dueAt:version===1?now-100:data.dueAt}];
    }
    if(req.method()==='DELETE'){expect(req.postDataJSON().revision).toBe(version);items=[];}
    return route.fulfill({json:{items,serverTime:now,due:items.filter(i=>i.dueAt<=now).length,total:items.length,next:items.find(i=>i.dueAt>now)?.dueAt}});
  });
  const dialog=page.locator('#ih-reminders'),banner=page.locator('#ih-reminder-banner');
  await page.locator('[data-more="reader"]').click();
  await page.getByRole('button',{name:'稍后提醒',exact:true}).click();
  await dialog.getByText('15 分钟后').click();
  await expect(banner).toBeVisible();
  await banner.click();
  await dialog.getByText('查看邮件').click();
  await expect(page.locator('.ih-reading-dialog')).toContainText('仍可查看正文');
  await page.keyboard.press('Escape');
  await page.locator('.ih-nav [data-page=workbench]').click();
  await page.locator('#ih-workbench .ih-reminder-open').click();
  await dialog.getByText('稍后再提醒').click();
  await dialog.getByText('1 小时后',{exact:true}).click();
  await expect(dialog).toContainText('待提醒');
  await expect(banner).toBeHidden();
  await dialog.getByText('完成',{exact:true}).click();
  await expect(dialog).toContainText('暂无提醒');
});

test('global search follows empty batches and reads results without replacing current filters',async({page})=>{
  await unlock(page);await mockMailExperience(page);
  const calls=[];
  await page.route('**/api/v1/search',r=>{
    const data=r.request().postDataJSON();calls.push(data);
    return r.fulfill({json:data.cursor?{items:[{type:'mail',id:'other',title:'搜索命中',detail:'收件'}],next:null}:{items:[],next:{type:'mail',before:12,skip:0}}});
  });
  await page.route('**/api/v1/search/mail/other',r=>r.fulfill({json:{id:'other',subject:'搜索命中',content:'结果正文'}}));
  await page.keyboard.press('Control+k');
  const box=page.locator('#ih-global-search');
  await box.getByLabel('搜索范围').selectOption('mail');
  await box.getByRole('searchbox').fill('命中');
  await box.getByRole('searchbox').press('Enter');
  await box.getByText('邮件 · 搜索命中').click();
  expect(calls).toHaveLength(2);
  expect(calls[0]).toEqual({scope:'mail',q:'命中',cursor:null});
  await expect(page.locator('.ih-reading-dialog')).toContainText('结果正文');
  await page.keyboard.press('Escape');
  await expect(page.locator('#ih-mail-reader .ih-mail-body')).toContainText('123456');
  await page.setViewportSize({width:360,height:740});
  await page.getByRole('button',{name:'全局搜索',exact:true}).click();
  await expect(box).toBeVisible();
  expect(await box.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
});

test('junk sender shortcut requires confirmation and rule editor restores saved values',async({page})=>{
  await unlock(page);await mockMailExperience(page);
  let saved={revision:0,senders:[],domains:[],allowed:[],subjects:[]},writes=0;
  await page.route('**/api/v1/junk-rules',route=>{
    if(route.request().method()==='PUT'){saved=route.request().postDataJSON();writes++;}
    return route.fulfill({json:saved});
  });
  const dialog=page.locator('dialog[open]');
  await page.locator('[data-more="reader"]').click();
  await page.getByRole('button',{name:'拦截此发件人'}).click();
  await expect(dialog.locator('[name=senders]')).toHaveValue('alerts@example.com');
  expect(writes).toBe(0);
  await dialog.locator('[name=domains]').fill('promo.test');
  await dialog.locator('[name=allowed]').fill('vip@promo.test');
  await dialog.locator('[name=subjects]').fill('促销');
  await dialog.getByRole('button',{name:'保存规则'}).click();
  await expect(dialog).toHaveCount(0);
  expect(saved).toMatchObject({senders:['alerts@example.com'],allowed:['vip@promo.test'],domains:['promo.test'],subjects:['促销']});
  await page.locator('[data-more="overview-head"]').click();
  await page.locator('#ih-junk-rules').click();
  await expect(dialog.locator('[name=domains]')).toHaveValue('promo.test');
  await page.keyboard.press('Escape');
  await expect(page.locator('#ih-mail-categories')).toContainText('垃圾邮件');
});

test('Owner can preview retention without enabling cleanup, save and undo',async({page})=>{
  const writes=[];
  page.on('request',r=>{if(r.method()==='PUT'&&r.url().endsWith('/system/retention'))writes.push(r.postDataJSON());});
  await unlock(page);await page.locator('[data-page="admin"]').first().click();
  const panel=page.locator('#ih-retention'),days=panel.locator('[name=days]'),enabled=panel.locator('[name=enabled]');
  const button=name=>panel.getByRole('button',{name,exact:true});
  await expect(days).toBeEnabled();await expect(enabled).not.toBeChecked();
  const before=await days.inputValue(),next=before==='120'?'180':'120';
  await days.fill(next);await button('预览影响').click();
  await expect(panel.getByRole('status')).toContainText('封');
  expect(writes).toHaveLength(0);
  const status=panel.getByRole('status');
  const numbers=async()=> (await status.innerText()).match(/\d+/g);
  const preview=await numbers();
  expect(preview).toBeTruthy();
  const language=name=>page.locator('.ih-head').getByText(name,{exact:true}).click();
  await language('English');
  await expect(button('Save retention policy')).toBeVisible();
  await expect(days).toHaveValue(next);
  await expect(enabled).not.toBeChecked();
  expect(await numbers()).toEqual(preview);
  await enabled.check();
  await expect(status).toBeEmpty();
  await button('Save retention policy').click();
  const dialog=page.getByRole('dialog',{name:'Confirm automatic trash cleanup'});
  await expect(dialog).toContainText('This cannot be undone.');
  await expect(dialog.getByLabel('Verify current password')).toHaveAttribute('type','password');
  await dialog.getByRole('button',{name:'Cancel',exact:true}).click();
  await enabled.uncheck();
  await language('简体中文');
  await expect(status).toBeEmpty();
  await expect(days).toHaveValue(next);
  expect(writes).toEqual([]);
  await button('保存保留策略').click();await expect(panel.getByRole('status')).toContainText('已保存');
  await page.reload();await expect(days).toHaveValue(next);await expect(enabled).not.toBeChecked();
  page.once('dialog',d=>d.accept());await button('撤销上次修改').click();
  await expect(days).toHaveValue(before);await expect(enabled).not.toBeChecked();
});

test('language switching preserves credentials, route and preference',async({page})=>{
  await unlock(page);
  const button=name=>page.getByRole('button',{name,exact:true});
  await button('退出').click();
  const email=page.locator('#harbor-ui input[autocomplete=username]');
  const password=page.locator('#harbor-ui input[autocomplete=current-password]');
  await email.fill('qa-owner@example.com');
  await password.fill('qa safe password');
  await button('English').click();
  await expect(email).toHaveValue('qa-owner@example.com');
  await expect(password).toHaveValue('qa safe password');
  await expect(page.locator('html')).toHaveAttribute('lang','en');
  await button('Sign in').click();
  const accounts=page.locator('.ih-nav [data-page="accounts"] .ih-nav-label');
  await expect(accounts).toHaveText('Mail accounts');
  await accounts.click();
  await page.reload();
  await expect(accounts).toHaveText('Mail accounts');
  await expect(page.locator('#ih-accounts-list')).toBeVisible();
  await button('简体中文').click();
  await expect(accounts).toHaveText('邮箱账户');
  await expect(page.locator('#ih-accounts-list')).toBeVisible();
});

test('personal code rules persist, refresh masked results and can be removed',async({page})=>{
  await unlock(page);
  const item={id:'custom',custom:true,code:'673921',platform:'fixture.example.org',account:'codes@example.org',receivedAt:new Date().toISOString(),expiresAt:null,domains:[]};
  await page.route('**/api/v1/codes*',async r=>{
    const data=await (await page.request.get('/api/v1/code-rules')).json();
    await r.fulfill({json:{success:true,accounts:[],items:data.rules.some(rule=>rule.keyword==='取件号')?[item]:[]}});
  });
  await page.locator('.ih-nav [data-page="codes"]').click();
  const list=page.locator('#ih-code-list'),dialog=page.locator('dialog[open]');
  const open=()=>page.getByRole('button',{name:'识别规则',exact:true}).click();
  const save=()=>dialog.getByRole('button',{name:'保存规则'}).click();
  await open();
  await dialog.locator('[name=domain]').fill(item.platform);
  await dialog.locator('[name=keyword]').fill('取件号');
  await save();
  await expect(list).toContainText(item.platform);
  await expect(list).not.toContainText(item.code);
  await open();await expect(dialog.locator('[name=keyword]')).toHaveValue('取件号');
  await dialog.getByRole('button',{name:'移除'}).click();
  await save();
  await expect(list).toContainText('暂无符合条件');
});

test("mailbox health alerts preserve selections and open only actionable accounts",async({page})=>{
  await unlock(page);
  const accounts=["normal","network","authorization","paused"].map(state=>({
    id:state,username:state+"@example.org",provider:"google",status:state==="authorization"?"invalid":"active",
    syncEnabled:state!=="paused",readEnabled:true,health:{state},attentionRequired:["network","authorization"].includes(state)
  }));
  await page.route("**/api/accounts",r=>r.fulfill({json:{success:true,accounts}}));
  let count=2;
  await page.route("**/api/v1/account-health",r=>r.fulfill({json:{success:true,count}}));
  await page.reload();
  const banner=page.locator("#ih-account-health");
  const rows=page.locator("#ih-accounts-list .ih-account-row:not(.ih-account-row-head)");
  await expect(banner).toContainText("2 个邮箱需要处理");
  await expect(banner).not.toContainText("@");
  await page.locator('.ih-nav [data-page="accounts"]').click();
  await page.getByLabel("搜索邮箱账户").fill("normal");
  await expect(rows).toHaveCount(1);
  await banner.getByText("查看异常").click();
  await expect(rows).toHaveCount(2);
  await expect(rows.filter({hasText:"network@example.org"})).toHaveCount(1);
  const selected=page.getByLabel("选择 network@example.org",{exact:true});
  await selected.check();
  count=0;
  await page.evaluate(()=>window.dispatchEvent(new Event("online")));
  await expect(banner).toContainText("当前没有需要处理的邮箱");
  await expect(selected).toBeChecked();
  await selected.uncheck();
  accounts.forEach(a=>a.attentionRequired=false);
  await banner.getByText("显示全部邮箱").click();
  await expect(rows).toHaveCount(4);
  await expect(banner).toBeHidden();
});

test('bulk pin undo restores mixed original states',async({page})=>{
  await unlock(page);await mockMailExperience(page);
  const mails=['already','fresh','other'].map((id,i)=>({id,subject:id,account:'a@example.com',sender:'alerts@example.com',content:id,isRead:true,isPinned:i===0,direction:'received'}));
  await page.route('**/api/mails?*',r=>r.fulfill({json:{mails,pagination:{page:1,pageSize:50,total:3,totalPages:1},facets:{全部:3}}}));
  await page.route('**/api/mails/batch-state',r=>{
    const {ids,state}=r.request().postDataJSON();
    for(const m of mails)if(ids.includes(m.id))Object.assign(m,state);
    return r.fulfill({json:{success:true,mails,changedCount:1,undoToken:'fixture'}});
  });
  await page.route('**/api/mails/undo-state',r=>{
    if(r.request().postDataJSON().token==='fixture')mails[1].isPinned=false;
    return r.fulfill({json:{success:true,restored:1}});
  });
  await page.reload();
  for(const name of ['already','fresh'])await page.getByLabel('选择邮件 '+name,{exact:true}).check();
  const pinned=page.locator('#ih-mail-list').getByText('已置顶',{exact:true});
  await expect(pinned).toHaveCount(1);
  await page.locator('#ih-mail-batch').getByText('批量置顶',{exact:true}).click();
  await expect(pinned).toHaveCount(2);
  await page.getByRole('button',{name:'撤销批量操作',exact:true}).click();
  await expect(pinned).toHaveCount(1);
  expect(mails.map(m=>m.isPinned)).toEqual([true,false,false]);
});

test('mail language keeps query values, selection, original text and page navigation',async({page})=>{
  await unlock(page);await mockMailExperience(page);
  const sender='alerts@example.com';
  const mails=['第一封','第二封'].map(subject=>({id:subject,subject,sender,account:'a@example.com',content:'邮箱账户',direction:'received',isRead:true,category:'通知'}));
  await page.route('**/api/mails?*',r=>{
    const params=new URL(r.request().url()).searchParams;
    return r.fulfill({json:{mails,pagination:{page:Number(params.get('page')),pageSize:50,total:52,totalPages:2},facets:{全部:52,通知:52}}});
  });
  const filter=page.locator('#ih-mail-sender');
  await filter.fill(sender);
  await expect(page.locator('#ih-mail-pager')).toContainText('52');
  await page.locator('#ih-mail-list').getByText('第二封',{exact:true}).click();
  await page.getByLabel('选择邮件 第二封',{exact:true}).check();
  const language=name=>page.locator('.ih-head').getByRole('button',{name,exact:true}).click();
  await language('English');
  await expect(page.getByLabel('Select message 第二封',{exact:true})).toBeChecked();
  await expect(page.locator('#ih-mail-selected-count')).toHaveText('1 selected');
  await expect(page.locator('#ih-mail-reader h2')).toHaveText('第二封');
  await expect(page.locator('#ih-mail-reader .ih-mail-body')).toHaveText('邮箱账户');
  await expect(page.locator('#ih-mail-reader .ih-reader-actions select')).toHaveValue('通知');
  await expect(filter).toHaveValue(sender);
  await expect(page.locator('#ih-mail-account')).toHaveValue('全部');
  await expect(page.locator('#ih-mail-reset')).toHaveText('Reset filters');
  const request=page.waitForRequest(r=>new URL(r.url()).searchParams.get('category')==='通知');
  await page.locator('#ih-mail-categories').getByText('Notifications 52').click();
  expect(new URL((await request).url()).searchParams.get('sender')).toBe(sender);
  await expect(page.locator('#ih-mail-categories .active')).toHaveText('Notifications 52');
  await page.locator('#ih-mail-pager').getByText('Next').click();
  await expect(page.locator('#ih-mail-pager')).toContainText('Page 2 of 2');
  await language('简体中文');
  await expect(page.locator('#ih-mail-pager')).toContainText('第 2 / 2 页');
  await expect(filter).toHaveValue(sender);
  await expect(page.locator('#ih-mail-categories .active')).toHaveText('通知 52');
});

for(const success of [false,true])test("authenticator key clears before late verification "+(success?"success":"failure"),async({page})=>{
  await unlock(page);
  await page.clock.install();
  let release,received;
  const pending=new Promise(resolve=>release=resolve);
  const started=new Promise(resolve=>received=resolve);
  await page.route("**/api/auth/totp",async route=>{
    if(route.request().method()==="GET")return route.fulfill({json:{enabled:false}});
    if(route.request().postDataJSON().action==="start")return route.fulfill({json:{secret:"EXPIRYFIXTURE"}});
    received();
    await pending;
    if(success)return route.fulfill({json:{enabled:true,recoveryCodes:["late-recovery-fixture"]}});
    await route.fulfill({status:400,json:{success:false,error:"expired"}});
  });
  await page.locator('.ih-nav [data-page="profile"]').click();
  const panel=page.locator("#ih-totp");
  await panel.getByText("查看双重验证状态").click();
  await panel.getByLabel("双重验证当前密码").fill("fixture");
  await panel.getByText("获取绑定密钥").click();
  await expect(panel).toContainText("EXPIRYFIXTURE");
  await panel.getByLabel("双重验证当前密码").fill("fixture");
  await panel.getByLabel("验证器动态码").fill("123456");
  await panel.getByText("确认启用双重验证").click();
  await started;
  try{
    await page.clock.fastForward(300001);
    await expect(panel).not.toContainText("EXPIRYFIXTURE");
    await expect(panel).toContainText("正在等待验证结果");
  }finally{release();}
  if(success){
    await expect(page.getByText("late-recovery-fixture")).toBeVisible();
    await page.getByText("我已安全保存",{exact:true}).click();
    await expect(panel).toContainText("已启用");
  }else await expect(panel).toContainText("绑定超时");
  await expect(panel).not.toContainText("EXPIRYFIXTURE");
  await expect(panel.getByRole("button",{name:"查看双重验证状态",exact:true})).toBeVisible();
});

test("saved backup schedule survives a failed list refresh without another write",async({page})=>{
  let writes=0,fail=false;
  await page.route("**/api/v1/system/backups",route=>{
    if(route.request().method()==="PUT"){
      writes++;fail=true;
      return route.fulfill({json:{success:true}});
    }
    if(fail){fail=false;return route.fulfill({status:503,json:{message:"fixture"}});}
    return route.fulfill({json:{items:[],settings:{intervalHours:writes?12:0,keep:writes?10:7}}});
  });
  await unlock(page);
  await page.locator('.ih-nav [data-page="admin"]').click();
  const box=page.locator("#ih-backups");
  await box.locator("select").selectOption("12");
  await box.locator("input[type=number]").fill("9");
  await box.getByText("保存备份计划",{exact:true}).click();
  await expect(box.getByRole("status")).toContainText("备份计划已保存，但列表刷新失败");
  await expect(box.getByText(/备份计划尚未保存/)).toBeHidden();
  await page.locator(".ih-head").getByText("English",{exact:true}).click();
  await expect(box.getByRole("status")).toContainText("Backup schedule saved. List refresh failed");
  await box.getByText("Refresh backups",{exact:true}).click();
  await expect(box.locator("input[type=number]")).toHaveValue("10");
  expect(writes).toBe(1);
});

test('custom mail server edits survive a delayed save failure',async({page})=>{
  await unlock(page);
  await page.locator('.ih-nav [data-page="admin"]').click();
  const box=page.locator('#ih-imap-settings'),input=box.locator('textarea');
  const draft='example.org imap.example.org smtp.example.org';
  await input.fill(draft);
  let release;
  const pending=new Promise(resolve=>release=resolve),writes=[];
  await page.route('**/api/v1/imap-servers',async route=>{
    if(route.request().method()!=='PUT')return route.fallback();
    writes.push(route.request().postDataJSON());
    await pending;
    await route.fulfill({status:503,json:{message:'fixture unavailable'}});
  });
  await box.getByRole('button').click();
  try{
    await expect(input).toBeDisabled();
    await page.locator('.ih-head').getByText('English',{exact:true}).click();
    await expect(box.getByRole('status')).toHaveText('Saving…');
    await expect(input).toHaveValue(draft);
  }finally{release();}
  await expect(input).toBeEnabled();
  await expect(input).toHaveValue(draft);
  await expect(box.getByRole('button',{name:'Save servers'})).toBeEnabled();
  expect(writes).toEqual([{rules:draft}]);
});

test("late logo reset does not overwrite a newer site name",async({page})=>{
  await unlock(page);
  await page.locator('.ih-nav [data-page="admin"]').click();
  let release;
  const pending=new Promise(resolve=>release=resolve);
  await page.route("**/api/v1/branding",async route=>{
    if(route.request().method()!=="PUT")return route.fallback();
    const {siteName}=route.request().postDataJSON();
    if(!siteName)await pending;
    await route.fulfill({json:{siteName:siteName||"Older name",logoDataUrl:"",fields:{siteName:{revision:"n"},logoDataUrl:{revision:"l"}}}});
  });
  const panel=page.locator(".ih-branding-settings");
  await panel.getByText("恢复默认 Logo",{exact:true}).click();
  try{
    await expect(panel.locator("#ih-logo-upload")).toBeDisabled();
    await panel.locator("#ih-site-name").fill("Test Harbor");
    await panel.getByText("保存站点名称",{exact:true}).click();
    await expect(page).toHaveTitle("Test Harbor");
  }finally{release();}
  await expect(panel.locator("#ih-logo-upload")).toBeEnabled();
  await expect(page).toHaveTitle("Test Harbor");
  await expect(panel.locator("#ih-site-name")).toHaveValue("Test Harbor");
});

test('Owner sees automatic backup timing independently of unsaved edits',async({page})=>{
  let uploads=0;
  const now=Date.now();
  await page.route('**/api/v1/system/backups',async route=>{
    if(route.request().method()!=='GET'){uploads++;return route.abort();}
    await route.fulfill({json:{success:true,items:[],settings:{intervalHours:24,keep:7},
      schedule:{asOf:now,lastAt:now-1000,nextAt:now+86399000,remote:'pending',uploadAt:now+900000}}});
  });
  await unlock(page);
  await page.locator('.ih-nav [data-page="admin"]').click();
  const box=page.locator('#ih-backups'),timing=box.locator('[data-backup-timing]');
  await expect(timing).toContainText('最早重试时间');
  await box.locator('select').selectOption('0');
  await expect(timing).toContainText('下次自动备份最早时间');
  await page.locator('.ih-head').getByText('English',{exact:true}).click();
  await expect(timing).toContainText('Earliest retry');
  await box.getByRole('button',{name:'Refresh backups',exact:true}).click();
  await expect(box.locator('select')).toHaveValue('0');
  await expect(timing).toContainText('Next automatic backup');
  expect(uploads).toBe(0);
});

test('a delayed backup list cannot overwrite a newer WebDAV change',async({page})=>{
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  await page.route('**/api/v1/system/backups',async route=>{
    await gate;
    await route.fulfill({json:{items:[],settings:{intervalHours:0,keep:7},
      schedule:{asOf:Date.now(),nextAt:null,remote:'off'}}});
  });
  const pending=page.waitForRequest(r=>new URL(r.url()).pathname==='/api/v1/system/backups');
  await unlock(page);
  await page.locator('.ih-nav [data-page="admin"]').click();
  await pending;
  const box=page.locator('#ih-dav');
  const timing=page.locator('[data-backup-timing]');
  try{
    await box.locator('input[type=url]').fill('https://dav.example.com/archive/');
    await box.locator('input[type=text]').fill('fixture-user');
    await box.locator('input[type=password]').fill('fixture-only');
    await box.getByText('保存 WebDAV').click();
    await expect(timing).toContainText('请刷新备份列表');
  }finally{release();}
  await expect(page.locator('#ih-backups [role=status]')).toHaveText('还没有备份');
  await expect(timing).toContainText('请刷新备份列表');
});

test('English composer and scheduled mail preserve draft text across languages',async({page})=>{
  await unlock(page);
  const outbound=[];
  await page.route('**/api/mails/send',r=>{outbound.push('send');return r.abort();});
  await page.route('**/api/v1/outbox',r=>{
    if(r.request().method()!=='GET')outbound.push('schedule');
    return r.fulfill({json:{items:[],paused:false}});
  });
  const lang=name=>page.locator('.ih-head').getByText(name,{exact:true}).click();
  await lang('English');
  await page.locator('[data-more="overview-head"]').click();
  await page.locator('#ih-outbox').click();
  const list=page.locator('.ih-draft-dialog[open]');
  await expect(list).toContainText('No scheduled messages');
  await list.getByRole('button',{name:'Close'}).click();
  await page.locator('#ih-compose').click();
  const form=page.locator('.ih-compose-dialog[open]');
  await expect(form.getByRole('heading')).toHaveText('Compose');
  await form.getByText('Manage signatures and templates',{exact:true}).click();
  const manager=page.locator('.ih-template-dialog[open]');
  await expect(manager.getByRole('status')).toContainText('Entries');
  await manager.getByRole('button',{name:'Close manager'}).click();
  const subject='原样保留-'+Date.now(),body='草稿箱 <b>发送邮件</b>\nLine 2';
  const values={to:'draft@example.test',subject,body};
  for(const [name,value] of Object.entries(values))await form.locator('[name='+name+']').fill(value);
  await expect(form.getByRole('status')).toContainText('Draft saved',{timeout:8000});
  await form.getByRole('button',{name:'Cancel',exact:true}).click();
  for(const [language,edit] of [['简体中文','继续编辑'],['English','Continue editing']]){
    await lang(language);
    await page.locator('[data-more="overview-head"]').click();
  await page.locator('#ih-drafts').click();
    const row=list.locator('.ih-draft-row').filter({hasText:subject});
    await row.getByText(edit).click();
    for(const [name,value] of Object.entries(values))await expect(form.locator('[name='+name+']')).toHaveValue(value);
    await form.locator('.ih-compose-cancel').click();
  }
  expect(outbound).toEqual([]);
});

test('backup schedule conflicts retain the draft until explicit reload and support one undo',async({page})=>{
  let revision=0,settings={intervalHours:24,keep:10},previous=null;
  const defaults={intervalHours:0,keep:7},actions=[];
  await page.route('**/api/v1/system/backups',r=>{
    if(r.request().method()==='PUT'){
      const data=r.request().postDataJSON();
      actions.push(data.action);
      if(data.revision!==revision)return r.fulfill({status:409,json:{code:'SCHEDULE_CHANGED',message:'Conflict'}});
      const old=settings;
      settings=data.action==='undo'?previous:defaults;
      previous=data.action==='undo'?null:old;
      revision++;
    }
    return r.fulfill({json:{items:[],settings,policy:{revision,defaults,previous,source:'site'}}});
  });
  await unlock(page);
  await page.locator('.ih-nav [data-page="admin"]').click();
  const box=page.locator('#ih-backups'),keep=box.locator('input[type=number]');
  const button=name=>box.getByRole('button',{name,exact:true});
  await expect(keep).toHaveValue('10');
  await keep.fill('12');
  settings={intervalHours:6,keep:8};revision++;
  await button('保存备份计划').click();
  await expect(box).toContainText('计划已在其他页面更改');
  await button('刷新备份列表').click();
  await expect(keep).toHaveValue('12');
  await expect(button('保存备份计划')).toBeDisabled();
  page.once('dialog',d=>d.dismiss());
  await button('重新读取计划').click();
  await expect(keep).toHaveValue('12');
  page.on('dialog',d=>d.accept());
  await button('重新读取计划').click();
  await expect(keep).toHaveValue('8');
  await button('恢复默认计划').click();
  await expect(keep).toHaveValue('7');
  await button('撤销计划更改').click();
  await expect(keep).toHaveValue('8');
  await expect(box.locator('select')).toHaveValue('6');
  await expect(button('撤销计划更改')).toBeDisabled();
  expect(actions).toEqual(['save','reset','undo']);
});

test('mobile mail timeout preserves reading and retries only the failed read',async({page})=>{
  await page.setViewportSize({width:390,height:844});
  await unlock(page);
  await page.clock.install();
  await mockMailExperience(page);
  const reader=page.locator('#ih-mail-reader'),title=reader.locator('h2');
  await expect(title).toHaveText('登录验证码');
  await page.locator('[data-more="overview-head"]').click();
  await page.locator('#ih-auto-refresh').selectOption('0');
  const refresh=page.locator('#ih-mail-refresh'),notice=page.locator('#ih-refresh-notice');
  const retry=notice.getByRole('button',{name:'重试加载列表'});
  let release;
  const gate=new Promise(resolve=>release=resolve);
  let calls=0;
  await page.route('**/api/mails?*',async r=>{
    calls++;
    if(calls===1){await gate;return r.abort();}
    return r.fallback();
  });
  const pending=page.waitForRequest('**/api/mails?*');
  await refresh.click();
  await pending;
  try{
    await page.clock.fastForward(2000);
    await expect(notice).toContainText('加载较慢');
    await expect(title).toHaveText('登录验证码');
    await page.clock.fastForward(25000);
    await expect(notice).toContainText('加载超时');
    await expect(refresh).toBeEnabled();
    await expect(title).toHaveText('登录验证码');
  }finally{release();}
  await retry.click();
  await expect(retry).toBeHidden();
  await expect.poll(()=>calls).toBe(2);
  await expect(title).toHaveText('登录验证码');
});

test('new mail search cancels slow reads and retries the exact filter after failure',async({page})=>{
  await page.setViewportSize({width:390,height:844});
  await unlock(page);
  await mockMailExperience(page);
  await expect(page.locator('#ih-mail-reader h2')).toHaveText('登录验证码');
  const search=page.locator('#ih-mail-search'),notice=page.locator('#ih-refresh-notice');
  let release;
  const gate=new Promise(resolve=>release=resolve);
  const queries=[];
  await page.route('**/api/mails?*',async r=>{
    const q=new URL(r.request().url()).searchParams.get('q');
    queries.push(q);
    if(q==='slow'){await gate;return r.abort();}
    if(queries.length===2)return r.abort('internetdisconnected');
    return r.fallback();
  });
  const cancelled=page.waitForEvent('requestfailed',r=>new URL(r.url()).searchParams.get('q')==='slow');
  await search.fill('slow');
  await expect.poll(()=>queries.length).toBe(1);
  try{
    await search.fill('登录');
    await expect(notice).toContainText('列表尚未更新');
    await expect(search).toHaveValue('登录');
  }finally{release();}
  await cancelled;
  await notice.getByRole('button').click();
  await expect.poll(()=>queries).toEqual(['slow','登录','登录']);
  await expect(notice).toBeEmpty();
  await expect(search).toHaveValue('登录');
});

test('personal classification rules persist, update and delete without changing the remote mailbox',async({page})=>{
  await unlock(page);await mockMailExperience(page);
  const dialog=page.locator('#ih-classification-editor[open]');
  await page.locator('[data-more="reader"]').click();
  await page.getByRole('button',{name:'按发件人分类'}).click();
  const value=dialog.locator('[name=value]');
  await expect(value).toBeEnabled();
  await expect(value).toHaveValue('alerts@example.com');
  await dialog.locator('[name=type]').selectOption('domain');
  await expect(value).toHaveValue('example.com');
  await value.fill('classification-test.example.org');
  const category=dialog.locator('[name=category]');
  await category.selectOption('账单');
  await dialog.getByText('保存规则').click();
  await expect(dialog.getByText('classification-test.example.org → 账单')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.locator('[data-more="overview-head"]').click();
  await page.locator('#ih-classification').click();
  await dialog.locator('.ih-org-bar').filter({hasText:'classification-test.example.org'}).getByText('编辑',{exact:true}).click();
  await expect(value).toHaveValue('classification-test.example.org');
  await category.selectOption('社交');
  await dialog.getByText('保存规则').click();
  await expect(dialog.getByText('classification-test.example.org → 社交')).toBeVisible();
  await expect(dialog.getByText('classification-test.example.org → 账单')).toHaveCount(0);
  await page.setViewportSize({width:360,height:740});
  expect(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBeTruthy();
  page.once('dialog',d=>d.accept());
  await dialog.locator('.ih-org-bar').filter({hasText:'classification-test.example.org'}).getByText('删除',{exact:true}).click();
  await expect(dialog.getByText('classification-test.example.org → 社交')).toHaveCount(0);
});

test('Owner registration confirms opening and refuses stale changes',async({page})=>{
  await unlock(page);
  await page.locator('[data-page="admin"]').first().click();
  const panel=page.locator('#ih-public-registration'),toggle=panel.locator('#ih-public-toggle');
  await expect(toggle).toBeEnabled();
  await expect(toggle).not.toBeChecked();
  page.once('dialog',d=>d.dismiss());
  await toggle.evaluate(el=>el.click());
  await expect(toggle).not.toBeChecked();
  page.once('dialog',d=>d.accept());
  await toggle.evaluate(el=>el.click());
  await expect(panel).toContainText('当前开启');
  await panel.getByText('恢复默认关闭').click();
  await expect(panel).toContainText('当前关闭');
  page.once('dialog',d=>d.dismiss());
  await panel.getByText('撤销注册设置').click();
  await expect(toggle).not.toBeChecked();
  const path='/api/auth/settings/public-registration';
  await page.route('**'+path,r=>r.fulfill({status:409,json:{code:'REGISTRATION_CONFLICT'}}),{times:1});
  page.once('dialog',d=>d.accept());
  await toggle.evaluate(el=>el.click());
  await expect(panel).toContainText('本次未覆盖');
  await expect(toggle).toBeDisabled();
  await panel.getByText('重新读取注册设置',{exact:true}).click();
  await expect(toggle).toBeEnabled();
  await expect(toggle).not.toBeChecked();
});

test('Owner can restore a site name after a conflict without losing the draft',async({page})=>{
  await unlock(page);
  await page.locator('.ih-nav [data-page="admin"]').click();
  const panel=page.locator('.ih-branding-settings'),name=panel.locator('#ih-site-name');
  await expect(name).toBeEnabled();
  const original=await name.inputValue();
  await name.fill('Harbor draft');
  await page.route('**/api/v1/branding',r=>r.fulfill({status:409,json:{message:'品牌设置已变化，请重新读取并核对。'}}),{times:1});
  await panel.getByText('保存站点名称',{exact:true}).click();
  await expect(panel).toContainText('品牌设置已变化');
  await expect(name).toHaveValue('Harbor draft');
  page.once('dialog',d=>d.accept());
  await panel.getByText('重新读取名称',{exact:true}).click();
  await expect(name).toHaveValue(original);
  await name.fill('Harbor updated');
  await panel.getByText('保存站点名称',{exact:true}).click();
  await expect(page).toHaveTitle('Harbor updated');
  page.once('dialog',d=>d.accept());
  await panel.getByText('撤销名称',{exact:true}).click();
  await expect(name).toHaveValue(original);
  await expect(panel.getByText('撤销名称',{exact:true})).toBeDisabled();
});

test('Owner reviews public contact before undo and retains edits on conflict',async({page})=>{
  await unlock(page);
  await page.locator('.ih-nav [data-page="admin"]').click();
  const panel=page.locator('#ih-legal-settings'),email=panel.locator('input[type=email]');
  await expect(email).toBeEnabled();
  const original=await email.inputValue();
  await email.fill('draft@example.org');
  await page.route('**/api/v1/legal-settings',r=>r.fulfill({status:409,json:{code:'LEGAL_CONFLICT'}}),{times:1});
  await panel.getByText('保存公开运营信息',{exact:true}).click();
  await expect(panel).toContainText('草稿已保留');
  await expect(email).toHaveValue('draft@example.org');
  page.once('dialog',d=>d.accept());
  await panel.getByText('重新读取运营信息',{exact:true}).click();
  await expect(email).toHaveValue(original);
  await email.fill('ops-test@example.org');
  await panel.getByText('保存公开运营信息',{exact:true}).click();
  await expect(panel).toContainText('公开页面已同步更新');
  let prompt;
  page.once('dialog',async d=>{prompt=d.message();await d.accept();});
  await panel.getByText('撤销运营信息修改',{exact:true}).click();
  await expect(email).toHaveValue(original);
  expect(prompt).toContain(original);
  await expect(panel.getByText('撤销运营信息修改',{exact:true})).toBeDisabled();
});

test('Owner retries initial operator settings read without submitting',async({page})=>{
  const requests=[];
  await page.route('**/api/v1/legal-settings',r=>{
    requests.push(r.request().method());
    return requests.length===1?r.fulfill({status:503,json:{message:'暂时无法读取'}}):r.continue();
  });
  await unlock(page);
  await page.locator('.ih-nav [data-page="admin"]').click();
  const panel=page.locator('#ih-legal-settings'),email=panel.locator('input[type=email]');
  await expect(panel).toContainText('暂时无法读取');
  await expect(email).toBeDisabled();
  await panel.getByText('重新读取运营信息',{exact:true}).click();
  await expect(email).toBeEnabled();
  expect(requests).toEqual(['GET','GET']);
});

test('Owner checks uncertain upgrade submission and gets stage-specific guidance',async({page})=>{
  let posts=0,state={phase:'idle',ready:true};
  const digest='sha256:'+'c'.repeat(64);
  await page.route('**/api/v1/system/upgrade',r=>{
    if(r.request().method()==='POST'){posts++;return r.fulfill({status:503,json:{message:'结果未确认'}});}
    return r.fulfill({json:state});
  });
  await page.route('**/api/v1/system/version?check=release',r=>r.fulfill({json:{state:'newer',tag:'v2.0.0',signature:{status:'verified',compatible:true,digest,targetSchema:10}}}));
  await page.route('**/api/v1/system/version?check=1',r=>r.fulfill({json:{status:'unavailable'}}));
  await unlock(page);
  await page.locator('[data-page="admin"]').first().click();
  const box=page.locator('#ih-version'),refresh=box.getByText('刷新升级状态',{exact:true});
  const check=box.getByText('检查更新',{exact:true}),install=box.getByText('备份并升级',{exact:true});
  await expect(box).toContainText('升级服务就绪');
  await check.click();
  await box.locator('input[autocomplete="current-password"]').fill('test-only');
  page.once('dialog',d=>d.accept());
  await install.click();
  await expect(box).toContainText('请先刷新升级状态');
  await check.click();
  await expect(install).toBeHidden();
  state={phase:'offline'};
  await refresh.click();
  await expect(box).toContainText('5 秒后重新查询');
  state={phase:'failed',failure:'backup',ready:true};
  await expect(box).toContainText('备份复核失败',{timeout:10000});
  state={phase:'emergency',ready:false};
  await refresh.click();
  await expect(box).toContainText('保留原卷');
  await expect(install).toBeHidden();
  expect(posts).toBe(1);
});

test('account batches preserve exact IDs across pages and clear on filtering',async({page})=>{
  const accounts=Array.from({length:101},(_,i)=>({id:'batch-'+i,username:'batch'+i+'@example.org',provider:'google',status:'active',syncEnabled:true,readEnabled:true}));
  const writes=[];
  await page.route('**/api/accounts',r=>r.fulfill({json:{success:true,accounts}}));
  let release;
  const hold=new Promise(resolve=>release=resolve);
  await page.route('**/api/accounts/organize',async r=>{writes.push(r.request().postDataJSON());await hold;return r.fulfill({json:{success:true}});});
  await unlock(page);
  await page.locator('[data-page="accounts"]').first().click();
  const list=page.locator('#ih-accounts-list'),bar=list.locator('.ih-org-bar');
  const pick=i=>list.getByLabel('选择 '+accounts[i].username,{exact:true});
  const go=n=>list.getByRole('button',{name:'第 '+n+' 页',exact:true}).click();
  const master=bar.getByLabel('选择本页',{exact:true});
  await pick(0).check();await go(2);
  await expect(master).not.toBeChecked();
  await master.check();await master.uncheck();
  await expect(bar).toContainText('其他页 1 个');
  await pick(11).check();await go(1);
  await expect(pick(0)).toBeChecked();await expect(pick(1)).not.toBeChecked();
  const pause=bar.getByRole('button',{name:'暂停同步',exact:true});
  page.once('dialog',d=>d.dismiss());await pause.click();expect(writes).toHaveLength(0);
  page.once('dialog',d=>d.accept());await pause.click();
  await expect.poll(()=>writes.length).toBe(1);
  expect(writes[0].ids).toEqual(['batch-0','batch-11']);
  try{
    await go(2);
    await expect(pause).toBeDisabled();
    await expect(pick(11)).toBeDisabled();
    await expect(master).toBeDisabled();
    await expect(bar.getByText('恢复同步',{exact:true})).toBeDisabled();
    await go(1);
  }finally{release();}
  await expect(bar).toContainText('已选 0 个');
  await pick(0).check();
  await list.getByLabel('每页展示数量').selectOption('50');
  await expect(pick(0)).toBeChecked();
  await master.check();await go(2);await master.check();await go(3);
  await master.click();
  await expect(page.locator('.ih-toast-error').filter({hasText:'100'})).toContainText('一次最多选择 100 个邮箱');
  await expect(pick(100)).not.toBeChecked();
  await expect(bar).toContainText('已选 100 个');
  await bar.getByText('清空选择',{exact:true}).click();
  await expect(pause).toBeDisabled();
  await pick(100).check();await go(1);
  await list.locator('input[type=search]').fill('batch10');
  await expect(bar).toContainText('已选 0 个');
  await expect(pause).toBeDisabled();
  expect(writes).toHaveLength(1);
});

test('mail selection spans pages with exact IDs, limits, confirmation and undo',async({page})=>{
  await unlock(page);await mockMailExperience(page);
  const rows=Array.from({length:201},(_,i)=>({id:'m'+i,subject:'m'+i,account:'a@example.com',sender:'alerts@example.com',isRead:true,direction:'received',content:'demo'}));
  const writes=[];
  let undos=0;
  await page.route('**/api/mails?*',r=>{
    const n=Number(new URL(r.request().url()).searchParams.get('page'));
    return r.fulfill({json:{mails:rows.slice((n-1)*50,n*50),pagination:{page:n,pageSize:50,total:201,totalPages:5},facets:{全部:201}}});
  });
  await page.route('**/api/mails/batch-state',r=>{
    const data=r.request().postDataJSON();writes.push(data);
    return r.fulfill({json:{success:true,mails:[],changedCount:2,undoToken:'pair'}});
  });
  await page.route('**/api/mails/undo-state',r=>{
    expect(r.request().postDataJSON().token).toBe('pair');undos++;
    return r.fulfill({json:{success:true,restored:2}});
  });
  await page.reload();
  const pick=i=>page.getByLabel('选择邮件 m'+i,{exact:true});
  const turn=async(n,back=false)=>{
    await page.locator('#ih-mail-pager').getByText(back?'上一页':'下一页',{exact:true}).click();
    await expect(pick(n)).toBeVisible();
  };
  const all=page.locator('#ih-mail-select-page'),count=page.locator('#ih-mail-selected-count');
  await pick(0).check();await turn(50);await all.check();await all.uncheck();
  await expect(count).toContainText('其他页 1 封');
  await pick(51).check();await turn(0,true);
  await expect(pick(0)).toBeChecked();
  const pin=page.locator('#ih-mail-batch').getByText('批量置顶',{exact:true});
  page.once('dialog',d=>d.dismiss());await pin.click();expect(writes).toHaveLength(0);
  page.once('dialog',d=>d.accept());await pin.click();
  await expect(count).toHaveText('已选择 0 封');
  expect(writes).toEqual([{ids:['m0','m51'],state:{isPinned:true}}]);
  await page.getByRole('button',{name:'撤销批量操作',exact:true}).click();
  await expect.poll(()=>undos).toBe(1);await expect(all).toBeEnabled();
  for(let i=1;i<=4;i++){await all.check();await turn(i*50);}
  await all.click();
  await expect(page.locator('.ih-toast').filter({hasText:'200'})).toContainText('最多选择 200 封');
  await expect(pick(200)).not.toBeChecked();
  await page.locator('#ih-trash-selected').click();
  await expect(page.locator('.ih-toast').filter({hasText:'100'})).toContainText('移入回收站每次最多 100 封');
  await page.locator('#ih-mail-clear-selection').click();await expect(pin).toBeDisabled();
  await pick(200).check();await page.locator('#ih-mail-search').fill('different');
  await expect(count).toHaveText('已选择 0 封');
});

test('manual backup published before audit failure becomes visible without a second write',async({page})=>{
  const id='manual-1700000000000-0123456789abcdef01234567.ihb';
  let writes=0;
  await page.route('**/api/v1/system/backups',r=>{
    if(r.request().method()==='POST'){
      writes++;
      return r.fulfill({status:500,json:{stage:'audit',publishedId:id,message:'加密包已生成并校验，但审计写入失败。'}});
    }
    return r.fulfill({json:{success:true,settings:{intervalHours:0,keep:7},items:writes?[{id,created:1700000000000,bytes:512}]:[],failures:[]}});
  });
  await unlock(page);
  await page.locator('[data-page="admin"]').first().click();
  const panel=page.locator('#ih-backups');
  await panel.getByText('立即备份',{exact:true}).click();
  await expect(panel.getByRole('status')).toContainText('审计写入失败');
  await expect(panel.getByText('下载加密包',{exact:true})).toHaveAttribute('href','/api/v1/system/backups/'+id+'/download');
  expect(writes).toBe(1);
});

test("v1.2.1 collapse defaults: folds closed, menus hidden, dialogs on demand, tabbar renamed", async ({ page }) => {
  await unlock(page);
  // Turn the business-test reveal off and restore collapsed defaults.
  await page.evaluate(() => {
    window.__ihRevealOff = true;
    document.querySelectorAll("details.ih-fold[open]").forEach(d => { d.open = false; });
    document.querySelectorAll(".ih-channel-body,.ih-more-menu").forEach(b => { b.hidden = true; });
  });
  // Overview: secondary actions behind More, filters folded, batch bar hidden.
  await expect(page.locator("#ih-trash")).toBeHidden();
  await expect(page.locator("#ih-mail-sender")).toBeHidden();
  await expect(page.locator("#ih-mail-batch")).toBeHidden();
  await page.locator('[data-more="overview-head"]').click();
  await expect(page.locator("#ih-trash")).toBeVisible();
  await page.locator("body").click({ position: { x: 20, y: 20 } });
  await expect(page.locator("#ih-trash")).toBeHidden();
  // Mobile tabbar second item is Workbench, not Mail.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('.ih-mobile [data-page="workbench"]')).toContainText("工作台");
  await page.setViewportSize({ width: 1440, height: 960 });
  // Admin: owner cards and audit folded; invite is a dialog.
  await page.locator('.ih-nav [data-page="admin"]').click();
  await expect(page.locator("#ih-audit")).toBeHidden();
  await expect(page.locator("#ih-invite-form")).toBeHidden();
  await page.getByRole("button", { name: "创建邀请", exact: true }).click();
  await expect(page.locator("#ih-invite-form")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#ih-invite-form")).toBeHidden();
  // Profile: password is a dialog, appearance folded.
  await page.locator('.ih-nav [data-page="profile"]').click();
  await expect(page.locator("#ih-password-form")).toBeHidden();
  await page.getByRole("button", { name: "修改密码", exact: true }).click();
  await expect(page.locator("#ih-password-form")).toBeVisible();
  await page.keyboard.press("Escape");
  // Codes: long explanation behind the "!" dialog only.
  await page.locator('.ih-nav [data-page="codes"]').click();
  await page.locator(".ih-help-button").first().click();
  await expect(page.locator(".ih-help-dialog")).toContainText("核对原文");
  await page.keyboard.press("Escape");
  await expect(page.locator(".ih-help-dialog")).toHaveCount(0);
});

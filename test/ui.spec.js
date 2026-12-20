const { test, expect } = require("@playwright/test");

const baseURL = process.env.INBOXHARBOR_TEST_URL || "http://127.0.0.1:5555";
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
  await page.goto(baseURL);
  await expect(page).toHaveTitle(/InboxHarbor/);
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
  const recoveryNotice = page.getByRole("dialog", { name: "请保存恢复码" });
  if (await recoveryNotice.isVisible()) await recoveryNotice.getByRole("button", { name: "我已安全保存" }).click();
}

test("owner creates an invitation and a member has no management entry on mobile", async ({ page }) => {
  await unlock(page);
  await page.getByRole("button", { name: "管理后台" }).click();
  await expect(page.locator('#ih-users')).not.toBeEmpty();
  await page.getByRole("button", { name: "创建邀请", exact: true }).click();
  await page.locator('#ih-invite-form input[name="email"]').fill("invited-ui@example.com");
  await page.locator('#ih-invite-form').getByRole("button", { name: "生成邀请链接" }).click();
  await expect(page.locator('#ih-invite-result')).toContainText("?invite=");
  const inviteUrl = await page.locator('#ih-invite-result').textContent();
  expect(inviteUrl).toContain("?invite=");
  await page.getByRole("button", { name: "退出" }).click();
  await page.goto(inviteUrl);
  await page.getByRole("button", { name: "接受邀请" }).click();
  await page.getByPlaceholder("邮箱地址").fill("invited-ui@example.com");
  await page.getByPlaceholder("至少 12 位密码").fill("invited safe password");
  await page.getByRole("button", { name: "继续" }).click();
  await expect(page.getByRole("heading", { name: "邮件中心" })).toBeVisible();
  const recoveryNotice = page.getByRole("dialog", { name: "请保存恢复码" });
  if (await recoveryNotice.isVisible()) await recoveryNotice.getByRole("button", { name: "我已安全保存" }).click();
  await expect(page.getByRole("button", { name: "管理后台" })).toHaveCount(0);
  expect(await page.evaluate(() => fetch('/api/auth/users').then(response => response.status))).toBe(403);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('.ih-mobile').getByRole('button',{name:'我的'})).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)).toBe(false);
});

test("desktop notification settings render and expose channel guidance", async ({
  page,
}) => {
  const errors = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await page.setViewportSize({ width: 1440, height: 960 });
  await unlock(page);
  await page.getByRole("button", { name: "通知渠道" }).click();
  await expect(page.locator(".ih-channel")).toHaveCount(9);
  await expect(page.getByText("电子邮件（SMTP）")).toBeVisible();
  await page.locator(".ih-channel").filter({ hasText: "Bark (iOS)" }).click();
  await expect(page.locator("#ih-channel-guide")).toContainText("Device Key");
  await expect(page.getByLabel("查看链接有效期（天）")).toHaveValue("30");
  await page.screenshot({
    path: "test-results/qa/inboxharbor-desktop.png",
    fullPage: true,
  });
  expect(errors).toEqual([]);
});

test("mobile layout has bottom navigation and no horizontal overflow", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await unlock(page);
  await page.getByRole("button", { name: "全部页面" }).click();
  await page
    .getByRole("dialog", { name: "全部页面" })
    .getByRole("button", { name: "通知渠道", exact: true })
    .click();
  await expect(page.locator(".ih-mobile")).toBeVisible();
  const overflows = await page.evaluate(
    () =>
      document.documentElement.scrollWidth >
      document.documentElement.clientWidth,
  );
  expect(overflows).toBe(false);
  await page.screenshot({
    path: "test-results/qa/inboxharbor-mobile.png",
    fullPage: true,
  });
});

test("account page exposes read and send permission switches", async ({
  page,
}) => {
  const accounts = Array.from({ length: 23 }, (_, index) => ({
    id: `fixture-${index + 1}`,
    username:
      index % 2
        ? `microsoft-${index + 1}@outlook.com`
        : `google-${index + 1}@gmail.com`,
    provider: index % 2 ? "microsoft" : "google",
    status: index < 3 ? "pending" : "active",
    readEnabled: true,
    sendEnabled: index % 3 === 0,
    lastChecked: "2026-09-05T08:00:00.000Z",
  }));
  accounts.push({
    id: "legacy-1",
    username: "legacy@example.net",
    provider: "other",
    status: "unsupported",
    lastChecked: "2026-09-05T08:00:00.000Z",
  });
  const additions = [];
  await page.route("**/api/accounts", (route) =>
    route.fulfill({ json: { success: true, accounts } }),
  );
  await page.route("**/api/accounts/add", async (route) => {
    additions.push(route.request().postDataJSON());
    await route.fulfill({ json: { success: true } });
  });
  await unlock(page);
  await page.getByRole("button", { name: "邮箱账户" }).click();
  await expect(page.getByRole("button", { name: "添加邮箱" })).toBeVisible();
  await expect(
    page.locator(".ih-account-row:not(.ih-account-row-head)"),
  ).toHaveCount(10);
  await expect(page.getByRole("button", { name: "Google  12" })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Microsoft  11" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "全部账户  24" }),
  ).toBeVisible();
  await page.getByLabel("授权状态").selectOption("unsupported");
  const legacyRow = page
    .locator(".ih-account-row:not(.ih-account-row-head)")
    .filter({ hasText: "legacy@example.net" });
  await expect(legacyRow).toContainText("仅可清理");
  await expect(legacyRow.getByRole("button", { name: "授权" })).toHaveCount(0);
  await legacyRow.locator('[data-more="account-row"]').click();
  await expect(legacyRow.getByRole("button", { name: "删除" })).toBeVisible();
  await legacyRow.locator('[data-more="account-row"]').click();
  await page.getByLabel("授权状态").selectOption("all");
  await page.getByRole("button", { name: "下一页" }).click();
  await expect(page.getByRole("button", { name: "第 2 页" })).toHaveClass(
    /active/,
  );
  await page.getByLabel("每页展示数量").selectOption("20");
  await expect(
    page.locator(".ih-account-row:not(.ih-account-row-head)"),
  ).toHaveCount(20);
  await page.getByRole("button", { name: "Google  12" }).click();
  await expect(
    page.locator(".ih-account-row:not(.ih-account-row-head)"),
  ).toHaveCount(12);
  await page.screenshot({
    path: "test-results/qa/inboxharbor-accounts-desktop.png",
    fullPage: true,
  });
  await page.getByRole("button", { name: "添加邮箱" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByLabel("授权服务商").selectOption("microsoft");
  await page
    .getByLabel("邮箱地址")
    .fill("first@outlook.com\nsecond@company.example");
  await page.screenshot({
    path: "test-results/qa/inboxharbor-add-accounts.png",
    fullPage: true,
  });
  await page.getByRole("button", { name: "添加账户" }).click();
  await expect.poll(() => additions.length).toBe(2);
  expect(additions.every((item) => item.provider === "microsoft")).toBe(true);
});

for (const width of [900, 1024, 1280, 1366]) {
  test(`account actions stay visible with unwrapped labels at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.route("**/api/accounts", (route) =>
      route.fulfill({
        json: {
          success: true,
          accounts: [{
            id: "responsive-account",
            username: "responsive@gmail.com",
            provider: "google",
            status: "active",
            readEnabled: true,
            sendEnabled: true,
            syncEnabled: true,
            lastSyncAt: "2026-09-22T08:00:00.000Z",
          }],
        },
      }),
    );
    await unlock(page);
    await page.getByRole("button", { name: "邮箱账户" }).click();
    const row = page.locator(".ih-account-row:not(.ih-account-row-head)").first();
    const actions = row.locator(".ih-account-actions");
    await expect(actions).toBeInViewport();
    for (const button of await actions.locator(":scope > button, :scope > .ih-more-wrap > button").all()) {
      await expect(button).toBeInViewport();
      const metrics = await button.evaluate((node) => ({
        scrollWidth: node.scrollWidth,
        clientWidth: node.clientWidth,
        height: node.getBoundingClientRect().height,
      }));
      expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth + 1);
      expect(metrics.height).toBeLessThanOrEqual(46);
    }
    const overflows = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(overflows).toBe(false);
  });
}

test("account authorization errors are visible and mobile account layout does not overflow", async ({
  page,
}) => {
  await page.route("**/api/accounts", (route) =>
    route.fulfill({
      json: {
        success: true,
        accounts: [
          {
            id: "google-1",
            username: "owner@gmail.com",
            provider: "google",
            status: "pending",
            readEnabled: true,
            sendEnabled: false,
          },
        ],
      },
    }),
  );
  await page.route("**/api/auth/google/url**", (route) =>
    route.fulfill({
      status: 503,
      json: { success: false, message: "尚未配置 Google OAuth" },
    }),
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await unlock(page);
  await page
    .locator(".ih-mobile")
    .getByRole("button", { name: "账户" })
    .click();
  page.once("dialog", async (dialog) => {
    expect(dialog.message()).toContain("尚未配置 Google OAuth");
    await dialog.dismiss();
  });
  await page.getByRole("button", { name: "授权", exact: true }).click();
  await expect(
    page.locator(".ih-account-row:not(.ih-account-row-head)"),
  ).toHaveCount(1);
  await expect(page.locator(".ih-account-row-head")).toBeHidden();
  const overflows = await page.evaluate(
    () =>
      document.documentElement.scrollWidth >
      document.documentElement.clientWidth,
  );
  expect(overflows).toBe(false);
  const separated = await page
    .locator(".ih-account-row:not(.ih-account-row-head)")
    .evaluate((row) => {
      const parts = [
        ".ih-account-identity",
        ".ih-permissions",
        ".ih-last-checked",
        ".ih-account-actions",
      ].map((selector) => row.querySelector(selector).getBoundingClientRect());
      return parts.every(
        (rect, index) => index === 0 || rect.top >= parts[index - 1].bottom,
      );
    });
  expect(separated).toBe(true);
  await page.screenshot({
    path: "test-results/qa/inboxharbor-accounts-mobile.png",
    fullPage: true,
  });
});

test("connector setup guides beginners, saves once, and supports multiple mailbox authorization", async ({
  page,
}) => {
  let configuration = {
    microsoft: { configured: false, clientId: "", managedByEnvironment: false },
    google: {
      clientIdConfigured: false,
      clientId: "",
      clientSecretConfigured: false,
      clientIdManagedByEnvironment: false,
      clientSecretManagedByEnvironment: false,
    },
    publicBaseUrl: "http://localhost:5555",
    publicBaseUrlManagedByEnvironment: false,
    googleCallbackUrl: "http://localhost:5555/auth/google/callback",
  };
  let savedBody;
  await page.route("**/api/v1/connectors", async (route) => {
    if (route.request().method() === "PUT") {
      savedBody = route.request().postDataJSON();
      configuration = {
        microsoft: {
          configured: true,
          clientId: savedBody.microsoftClientId,
          managedByEnvironment: false,
        },
        google: {
          clientIdConfigured: true,
          clientId: savedBody.googleClientId,
          clientSecretConfigured: true,
          clientIdManagedByEnvironment: false,
          clientSecretManagedByEnvironment: false,
        },
        publicBaseUrl: savedBody.publicBaseUrl,
        publicBaseUrlManagedByEnvironment: false,
        googleCallbackUrl: `${savedBody.publicBaseUrl}/auth/google/callback`,
      };
    }
    await route.fulfill({ json: { success: true, configuration } });
  });
  await page.route("**/api/v1/connectors/check", (route) =>
    route.fulfill({
      json: {
        success: true,
        ready: true,
        results: {
          microsoft: { ready: true, message: "可以逐个授权 Microsoft 邮箱。" },
          google: { ready: true, message: "配置完整。" },
        },
        configuration,
      },
    }),
  );
  await page.setViewportSize({ width: 1440, height: 960 });
  await unlock(page);
  await page.getByRole("button", { name: "连接器设置" }).click();
  await expect(page.getByText("每个平台只配置一次应用")).toBeVisible();
  await expect(page.getByText("如何授权多个邮箱")).toBeVisible();
  await page.getByText("Google 新手配置教程（长期使用 · 展开逐步操作）").click();
  await expect(page.getByRole("link", { name: "新建项目" })).toHaveAttribute(
    "href",
    "https://console.cloud.google.com/projectcreate",
  );
  await expect(page.getByRole("link", { name: "Gmail API 配置页", exact: true })).toHaveAttribute(
    "href",
    "https://console.cloud.google.com/apis/library/gmail.googleapis.com",
  );
  await page.getByText("Microsoft 新手配置教程（展开逐步操作）").click();
  await expect(page.getByRole("link", { name: "Microsoft Entra 应用注册" })).toHaveAttribute(
    "href",
    /entra\.microsoft\.com/,
  );
  await page.getByLabel("PUBLIC_BASE_URL").fill("https://mail.example.com");
  await page
    .getByLabel("Application (client) ID")
    .fill("00001111-aaaa-2222-bbbb-3333cccc4444");
  await page
    .getByLabel("Google Client ID")
    .fill("123456789012-abcdef.apps.googleusercontent.com");
  await page.locator("#cx-secret").fill("GOCSPX-example-secret");
  const calls=[];
  page.on("request",req=>{if(/^\/api\/v1\/connectors(?:\/check)?$/.test(new URL(req.url()).pathname))calls.push(req.method());});
  const language=name=>page.locator(".ih-head").getByText(name,{exact:true}).click();
  await language("English");
  await expect(page.locator("#cx-save")).toHaveText("Save and check settings");
  await expect(page.getByRole("link",{name:"Create project",exact:true})).toHaveAttribute("href","https://console.cloud.google.com/projectcreate");
  await expect(page.getByRole("link",{name:"Microsoft Entra app registrations",exact:true})).toBeVisible();
  await expect(page.locator("#cx-base")).toHaveValue("https://mail.example.com");
  await expect(page.locator("#cx-ms")).toHaveValue("00001111-aaaa-2222-bbbb-3333cccc4444");
  await expect(page.locator("#cx-google")).toHaveValue("123456789012-abcdef.apps.googleusercontent.com");
  await expect(page.locator("#cx-secret")).toHaveAttribute("type","password");
  await language("简体中文");
  await expect(page.locator("#cx-secret")).toHaveValue("GOCSPX-example-secret");
  await expect(page.locator("#cx-form details.ih-tutorial[open]")).toHaveCount(2);
  expect(calls).toEqual([]);
  expect(savedBody).toBeUndefined();
  await page.getByRole("button", { name: "保存并检测配置" }).click();
  await expect(page.locator("#cx-result")).toContainText("保存成功");
  expect(savedBody.googleClientSecret).toBe("GOCSPX-example-secret");
  await expect(page.locator("#cx-secret")).toHaveValue("");
  await expect(page.locator("#cx-summary")).toContainText(
    "可授权多个 Google 邮箱",
  );
  await page.screenshot({
    path: "test-results/qa/inboxharbor-connectors-desktop.png",
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator(".ih-mobile").getByRole("button")).toHaveCount(5);
  await page.getByRole("button", { name: "全部页面" }).click();
  await expect(
    page.getByRole("dialog", { name: "全部页面" }).getByRole("button", { name: "连接器设置", exact: true }),
  ).toBeVisible();
  await page.getByRole("dialog", { name: "全部页面" }).getByRole("button", { name: "关闭导航" }).click();
  const overflows = await page.evaluate(
    () =>
      document.documentElement.scrollWidth >
      document.documentElement.clientWidth,
  );
  expect(overflows).toBe(false);
  await page.screenshot({
    path: "test-results/qa/inboxharbor-connectors-mobile.png",
    fullPage: true,
  });
});

test("mail center filters, reads verification codes, and sends composed mail", async ({
  page,
}) => {
  const sent = [];
  const deleted = [];
  const accounts = [
    {
      id: "sender-google",
      username: "owner@gmail.com",
      provider: "google",
      status: "active",
      readEnabled: true,
      sendEnabled: true,
      providerScopes:
        "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send",
    },
  ];
  const mails = [
    {
      id: "verify-1",
      account: "owner@gmail.com",
      sender: "security@example.com",
      subject: "登录验证码",
      content: "请使用验证码 591845 完成登录。\n十分钟内有效。",
      preview: "请使用验证码 591845 完成登录。",
      category: "验证码",
      code: "591845",
      receivedAt: "2026-09-05T08:00:00.000Z",
    },
    {
      id: "promo-1",
      account: "owner@gmail.com",
      sender: "shop@example.com",
      subject: "本周优惠",
      content: "新品推广邮件",
      preview: "新品推广邮件",
      category: "推广",
      code: "未发现验证码",
      receivedAt: "2026-09-04T08:00:00.000Z",
    },
    {
      id: "bill-1",
      account: "owner@gmail.com",
      sender: "billing@example.com",
      subject: "Invoice #397528",
      content: "Amount Due: ¥96.51\nDue Date: 2026-09-21",
      preview: "Amount Due: ¥96.51",
      category: "账单",
      code: "397528",
      receivedAt: "2026-09-03T08:00:00.000Z",
    },
  ];
  await page.route("**/api/accounts", (route) =>
    route.fulfill({ json: { success: true, accounts } }),
  );
  await page.route("**/api/mails?*", (route) => {
    const url = new URL(route.request().url());
    const category = url.searchParams.get("category");
    const direction = url.searchParams.get("direction");
    const query = (url.searchParams.get("q") || "").toLowerCase();
    const account = url.searchParams.get("account");
    const filtered = mails.filter((mail) =>
      (!query || [mail.subject,mail.sender,mail.content,mail.code,mail.recipient,mail.account].some(value=>String(value||"").toLowerCase().includes(query))) &&
      (!account || mail.account === account) &&
      (!category || mail.category === category) &&
      (!direction || direction === "all" || (direction === "sent") === (mail.direction === "sent")),
    );
    return route.fulfill({ json: { success: true, mails: filtered, pagination: { page: 1, pageSize: 50, total: filtered.length, totalPages: 1 }, facets: { 全部: 3, 验证码: 1, 账单: 1, 推广: 1, 已发送: 0 } } });
  });
  await page.route("**/api/mails", (route) =>
    route.fulfill({ json: { success: true, mails, pagination: { page: 1, pageSize: 50, total: mails.length, totalPages: 1 }, facets: { 全部: 3, 验证码: 1, 账单: 1, 推广: 1, 已发送: 0 } } }),
  );
  await page.route("**/api/mails/send", async (route) => {
    const body = route.request().postDataJSON();
    if (body.to === "blocked@example.com") {
      await route.fulfill({
        status: 403,
        json: { success: false, message: "发信授权无效，请重新授权" },
      });
      return;
    }
    sent.push(body);
    await route.fulfill({
      json: {
        success: true,
        message: "邮件已发送",
        mail: {
          id: "sent-1",
          direction: "sent",
          account: "owner@gmail.com",
          recipient: body.to,
          sender: "owner@gmail.com",
          subject: body.subject,
          content: body.body,
          preview: body.body,
          category: "已发送",
          code: "未发现验证码",
          receivedAt: "2026-09-06T08:00:00.000Z",
        },
      },
    });
  });
  await page.route("**/api/mails/*", async (route) => {
    if (route.request().method() !== "DELETE") return route.fallback();
    deleted.push(route.request().url());
    await route.fulfill({ json: { success: true, message: "邮件已从本地归档删除" } });
  });
  page.on("dialog", (dialog) => dialog.accept());
  await page.setViewportSize({ width: 1440, height: 960 });
  await unlock(page);
  await expect(page.getByRole("heading", { name: "邮件中心" })).toBeVisible();
  const recoveryNotice = page.getByRole("dialog", { name: "请保存恢复码" });
  if (await recoveryNotice.isVisible()) await recoveryNotice.getByRole("button", { name: "我已安全保存" }).click();
  await expect(page.locator(".ih-side")).toHaveCSS("position", "fixed");
  await page.getByRole("button", { name: "验证码 1" }).click();
  await expect(page.locator("#ih-mail-list")).toContainText("登录验证码");
  await expect(page.locator("#ih-mail-list")).not.toContainText("本周优惠");
  await expect(page.locator("#ih-mail-reader")).toContainText("591845");
  await page.getByRole("button", { name: "复制验证码" }).click();
  await expect(page.getByRole("button", { name: "已复制" })).toBeVisible();
  await page.getByPlaceholder("搜索主题、发件人或正文").fill("不存在的内容");
  await expect(page.locator("#ih-mail-list")).toContainText("没有符合条件的邮件");
  await page.getByPlaceholder("搜索主题、发件人或正文").fill("");
  await page.locator("#ih-mail-account").selectOption("owner@gmail.com");
  await expect(page.locator("#ih-mail-list")).toContainText("登录验证码");
  await page.getByRole("button", { name: "写邮件", exact: true }).click();
  await page.getByLabel("发件账户").selectOption("sender-google");
  await page.getByLabel("收件人").fill("blocked@example.com");
  await page.locator(".ih-compose-dialog[open]").getByLabel("主题",{exact:true}).fill("测试主题");
  await page.getByRole("textbox", { name: "正文", exact: true }).fill("这是一封测试邮件。");
  await page.getByRole("button", { name: "发送邮件" }).click();
  await expect(page.locator(".ih-dialog-help")).toContainText("发信授权无效");
  await page.getByLabel("收件人").fill("friend@example.com");
  await page.screenshot({
    path: "test-results/qa/inboxharbor-compose-desktop.png",
    fullPage: false,
  });
  await page.getByRole("button", { name: "发送邮件" }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({
    accountId: "sender-google",
    to: "friend@example.com",
    subject: "测试主题",
  });
  await expect(page.getByRole("button", { name: "已发送 1" })).toHaveClass(/active/);
  await expect(page.locator("#ih-mail-reader")).toContainText("发送至 friend@example.com");
  await expect(page.locator(".ih-mail-reader")).toHaveCSS("overflow-y", "auto");
  await page.screenshot({
    path: "test-results/qa/inboxharbor-mail-center-sent-desktop.png",
    fullPage: true,
  });
  await page.locator('[data-more="reader"]').click();
  await page.getByRole("button", { name: "删除邮件" }).click();
  await expect.poll(() => deleted.length).toBe(1);
  await expect(page.getByRole("button", { name: "已发送 0" })).toBeVisible();
  await page.screenshot({
    path: "test-results/qa/inboxharbor-mail-center-desktop.png",
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  const overflows = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
  );
  expect(overflows).toBe(false);
  await page.screenshot({
    path: "test-results/qa/inboxharbor-mail-center-mobile.png",
    fullPage: true,
  });
});

test("deployment guide shows controlled upgrade and manual startup commands responsively", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  await unlock(page);
  await page.getByRole("button", { name: "使用说明" }).click();
  await expect(page.getByText("首次 Docker 手动启动")).toBeVisible();
  await expect(page.getByText("受控升级（推荐）")).toBeVisible();
  await expect(page.locator("#ih-guide")).toContainText("/opt/inbox-harbor");
  await expect(page.locator("#ih-guide")).not.toContainText("/www/wwwroot");
  await expect(page.locator("#ih-guide")).not.toContainText("git pull");
  await expect(page.locator("#ih-guide")).toContainText("npm ci --omit=dev");
  await page.screenshot({
    path: "test-results/qa/inboxharbor-guide-desktop.png",
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "全部页面" }).click();
  await page.getByRole("dialog", { name: "全部页面" }).getByRole("button", { name: "使用说明", exact: true }).click();
  const overflows = await page.evaluate(
    () =>
      document.documentElement.scrollWidth >
      document.documentElement.clientWidth,
  );
  expect(overflows).toBe(false);
  await page.screenshot({
    path: "test-results/qa/inboxharbor-guide-mobile.png",
    fullPage: true,
  });
});

test("connector save clears the secret even when the follow-up check fails",async({page})=>{
  await unlock(page);
  await page.locator('.ih-nav [data-page="connectors"]').click();
  const secret=page.locator("#cx-secret"),result=page.locator("#cx-result");
  await secret.fill("fixture-only");
  let saves=0,checks=0;
  await page.route("**/api/v1/connectors",route=>{
    if(route.request().method()!=="PUT")return route.fallback();
    saves++;
    return route.fulfill({json:{success:true}});
  });
  await page.route("**/api/v1/connectors/check",route=>{
    checks++;
    return checks===1?route.fulfill({status:503,json:{message:"fixture"}}):route.fulfill({json:{results:{google:{ready:true,message:"fixture ok"}}}});
  });
  await page.locator("#cx-save").click();
  await expect(result).toContainText("保存成功。检测失败");
  await expect(secret).toHaveValue("");
  await page.locator(".ih-head").getByText("English",{exact:true}).click();
  await expect(result).toContainText("Saved. Check failed.");
  await page.locator("#cx-check").click();
  await expect(result).toContainText("fixture ok");
  expect([saves,checks]).toEqual([1,2]);
});
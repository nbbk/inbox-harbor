const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { tokenizeMailText, renderMailTextHtml } = require("../public/mail-text-render.js");
const { cleanMailText, publicMail } = require("../mail-utils");

const links = (text) => tokenizeMailText(text).filter((t) => t.type === "link");

test("angle autolink renders as a clickable link without brackets", () => {
  const html = renderMailTextHtml("您的账号 <https://example.com/help> 帮助中心");
  assert.match(html, /<a href="https:\/\/example\.com\/help" target="_blank" rel="noopener noreferrer">https:\/\/example\.com\/help<\/a>/);
  assert.ok(!html.includes("&lt;https"));
  assert.ok(!html.includes("<https"));
});

test("bare URL, www host, mailto and bare e-mail linkify", () => {
  assert.deepEqual(links("访问 https://example.com/a?x=1&y=2 好").map((t) => t.href),
    ["https://example.com/a?x=1&y=2"]);
  assert.deepEqual(links("www.example.com/help").map((t) => [t.href, t.text]),
    [["https://www.example.com/help", "www.example.com/help"]]);
  assert.deepEqual(links("<mailto:help@example.com>").map((t) => [t.href, t.text]),
    [["mailto:help@example.com", "help@example.com"]]);
  assert.deepEqual(links("写信给 help@example.com 吧").map((t) => t.href),
    ["mailto:help@example.com"]);
  assert.deepEqual(links("<help@example.com>").map((t) => [t.href, t.text]),
    [["mailto:help@example.com", "help@example.com"]]);
});

test("markdown link keeps its label as the clickable text", () => {
  const html = renderMailTextHtml("您的账号 [帮助中心](https://example.com/help) 与 [Google Voice](https://example.com/voice)");
  assert.match(html, /<a href="https:\/\/example\.com\/help"[^>]*>帮助中心<\/a>/);
  assert.match(html, /<a href="https:\/\/example\.com\/voice"[^>]*>Google Voice<\/a>/);
  assert.ok(!html.includes("[帮助中心]"));
});

test("mailparser bracketed URL form linkifies without brackets", () => {
  const html = renderMailTextHtml("您的账号 帮助中心 [https://example.com/help]");
  assert.match(html, /<a href="https:\/\/example\.com\/help"[^>]*>https:\/\/example\.com\/help<\/a>/);
  assert.ok(!html.includes("[https"));
});

test("trailing punctuation and unbalanced closers stay outside the link", () => {
  assert.equal(links("见 https://example.com/help。后续")[0].href, "https://example.com/help");
  assert.equal(links("见 https://example.com/help，后续")[0].href, "https://example.com/help");
  assert.equal(links("see https://example.com/help, then")[0].href, "https://example.com/help");
  assert.equal(links("(https://example.com/a_(b))")[0].href, "https://example.com/a_(b)");
  assert.equal(links("https://example.com/path）中文")[0].href, "https://example.com/path");
  assert.equal(links("请访问https://example.com查看详情")[0].href, "https://example.com");
  const html = renderMailTextHtml("见 https://example.com/help。");
  assert.ok(html.endsWith("</a>。"));
});

test("dangerous schemes never become links", () => {
  for (const text of [
    "[点我](javascript:alert(1))",
    "<javascript:alert(1)>",
    "javascript:alert(1)",
    "[点我](data:text/html;base64,PHNjcmlwdD4=)",
    "[点我](vbscript:msgbox)",
    "![图](https://example.com/i.png)",
  ]) assert.equal(links(text).length, 0, text);
});

test("script markup and ordinary angle text are escaped, not executed", () => {
  const html = renderMailTextHtml("<script>alert(1)</script> a < b > c <3");
  assert.ok(!html.includes("<script>"));
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt; a &lt; b &gt; c &lt;3/);
  const attr = renderMailTextHtml('[x](https://example.com/?q="onmouseover="alert(1))');
  assert.ok(!attr.includes('onmouseover="alert'));
});

test("HTML mail anchors keep label and href through cleaning", () => {
  const cleaned = cleanMailText(
    '<p>您的账号 <a href="https://example.com/help">帮助中心</a> 与 <a class="x" href="https://example.com/voice">Google Voice</a></p>',
  );
  assert.equal(cleaned,
    "您的账号 [帮助中心](https://example.com/help) 与 [Google Voice](https://example.com/voice)");
  const html = renderMailTextHtml(cleaned);
  assert.match(html, />帮助中心<\/a>/);
  assert.match(html, />Google Voice<\/a>/);
  // Idempotent: stored cleaned content cleaned again on read stays put.
  assert.equal(cleanMailText(cleaned), cleaned);
});

test("HTML anchors with dangerous or relative hrefs keep only the label", () => {
  assert.equal(cleanMailText('<a href="javascript:alert(1)">点我</a>'), "点我");
  assert.equal(cleanMailText('<a href="data:text/html,x">点我</a>'), "点我");
  assert.equal(cleanMailText('<a href="/settings">设置</a>'), "设置");
  assert.equal(cleanMailText('<a href="#top">顶部</a>'), "顶部");
  assert.equal(cleanMailText("<a href='https://example.com/?a=1&amp;b=2'>参数</a>"),
    "[参数](https://example.com/?a=1&b=2)");
});

test("plain-text autolinks survive cleaning instead of being stripped as tags", () => {
  assert.equal(cleanMailText("您的账号 <https://example.com> 帮助中心"),
    "您的账号 <https://example.com> 帮助中心");
  assert.equal(cleanMailText("a < b > c"), "a < b > c");
  const mail = publicMail({
    subject: "通知",
    content: "您的账号 <https://example.com> 帮助中心",
  });
  assert.match(renderMailTextHtml(mail.content), /<a href="https:\/\/example\.com"/);
  assert.equal(mail.preview, "您的账号 https://example.com 帮助中心");
});

test("preview and label mode collapse link markup to readable text", () => {
  const mail = publicMail({
    subject: "通知",
    content: '<p>您的账号 <a href="https://example.com/help">帮助中心</a></p>',
  });
  assert.equal(mail.preview, "您的账号 帮助中心");
  assert.equal(cleanMailText("[帮助中心](https://example.com/help)", { links: "label" }), "帮助中心");
});

test("front end builds body links from DOM nodes, shared tokenizer loaded first", () => {
  const root = path.join(__dirname, "..");
  const index = fs.readFileSync(path.join(root, "public/index.html"), "utf8");
  assert.ok(index.indexOf("mail-text-render.js") < index.indexOf("harbor.js"));
  const harbor = fs.readFileSync(path.join(root, "public/harbor.js"), "utf8");
  assert.match(harbor, /tokenizeMailText/);
  assert.match(harbor, /document\.createTextNode\(token\.text\)/);
  assert.equal((harbor.match(/mailBodyElement\("ih-(?:mail-body|thread-text)"/g) || []).length, 3);
});

test("shared mail page renders clickable links and no raw angle URL", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ih-share-link-"));
  process.env.DATA_DIR = dir;
  delete require.cache[require.resolve("../server")];
  const { app, __storage, getOrCreateShare, closeStorage } = require("../server");
  const { UserRepository } = require("../repository");
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  try {
    __storage.db.prepare("INSERT INTO users VALUES (?,?,?,?,?,?,?)")
      .run("a", "a@example.com", "h", "user", 1, "n", "n");
    const repo = new UserRepository(__storage, "a");
    const plain = repo.insert("messages", {
      subject: "账号通知", sender: "noreply@example.com",
      content: "您的账号 <https://example.com/help> 帮助中心\n<script>alert(1)</script>",
    }, { account_id: null });
    const htmlMail = repo.insert("messages", {
      subject: "账号通知", sender: "noreply@example.com",
      content: '<p>您的账号 <a href="https://example.com/help">帮助中心</a> 与 <a href="javascript:alert(1)">危险</a></p>',
    }, { account_id: null });
    const base = `http://127.0.0.1:${server.address().port}/shared/mail/`;
    const plainHtml = await (await fetch(base + getOrCreateShare("a", plain, 1).token)).text();
    assert.match(plainHtml, /<a href="https:\/\/example\.com\/help" target="_blank" rel="noopener noreferrer">https:\/\/example\.com\/help<\/a>/);
    assert.ok(!plainHtml.includes("&lt;https"));
    assert.ok(!plainHtml.includes("<script>alert"));
    assert.ok(!plainHtml.includes("alert(1)"));
    const richHtml = await (await fetch(base + getOrCreateShare("a", htmlMail, 1).token)).text();
    assert.match(richHtml, /<a href="https:\/\/example\.com\/help"[^>]*>帮助中心<\/a>/);
    assert.ok(!richHtml.includes("javascript:"));
  } finally {
    server.close();
    closeStorage();
  }
});

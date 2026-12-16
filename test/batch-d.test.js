"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const root = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

// Item 26: bilingual error codes + dates + help page
test("error catalog classifies server messages and renders English", () => {
  const errors = require("../public/error-messages.js");
  assert.equal(errors.classify(403, "仅 Owner 可以管理服务器"), "OWNER_ONLY");
  assert.equal(errors.classify(409, "设置已变化，请重新读取后再操作。"), "CONFLICT");
  assert.equal(errors.classify(429, "尝试过于频繁"), "RATE_LIMITED");
  assert.equal(errors.classify(400, "当前密码错误"), "PASSWORD_WRONG");
  assert.equal(errors.classify(500, "未知内部问题"), "SERVER_ERROR");
  assert.equal(errors.classify(404, ""), "NOT_FOUND");
  for (const code of errors.codes) {
    assert.equal(errors.hasCjk(errors.text(code, true)), false, code);
    assert.ok(errors.text(code, false).length > 0, code);
  }
  assert.match(errors.text("CONFLICT", true), /Reload/);
  assert.equal(errors.text("CONFLICT", false, "设置已变化"), "设置已变化");
});

test("front end has English help, language dates, no native alert/confirm", () => {
  const harbor = read("public/harbor.js");
  assert.match(harbor, /Mail help/);
  assert.match(harbor, /Controlled upgrades \(recommended\)/);
  assert.match(harbor, /Weak networks and offline changes/);
  assert.match(harbor, /fmtDateTime/);
  assert.doesNotMatch(harbor, /toLocaleString\("zh-CN"\)/);
  assert.doesNotMatch(harbor, /(?<![\w.])alert\(/);
  assert.doesNotMatch(harbor, /(?<![\w.])confirm\(/);
  assert.match(harbor, /confirmAction/);
  assert.match(harbor, /function toast\(/);
  assert.match(harbor, /statusError\(status/);
  const index = read("public/index.html");
  assert.ok(index.indexOf("error-messages.js") < index.indexOf("harbor.js"));
  assert.ok(index.indexOf("write-queue.js") < index.indexOf("harbor.js"));
  const server = read("server.js");
  assert.match(server, /ihErrors\.classify/);
});

// Item 31: offline write queue idempotency contract
test("write queue only accepts idempotent, non-sensitive writes", async () => {
  const queue = require("../public/write-queue.js");
  assert.equal(queue.queueable("PATCH", "/api/mails/abc/state", '{"isRead":true}'), true);
  assert.equal(queue.queueable("POST", "/api/mails/batch-state", '{"ids":[]}'), true);
  assert.equal(queue.queueable("DELETE", "/api/mails/abc"), true);
  assert.equal(queue.queueable("PUT", "/api/v1/notice", '{"revision":1}'), true);
  assert.equal(queue.queueable("POST", "/api/mails/send", '{"to":"a@b.c"}'), false);
  assert.equal(queue.queueable("POST", "/api/accounts/fetch-mail", "{}"), false);
  assert.equal(queue.queueable("DELETE", "/api/auth/me", '{"currentPassword":"x"}'), false);
  assert.equal(queue.queueable("PUT", "/api/v1/notice", '{"token":"x"}'), false);
  assert.equal(queue.queueable("GET", "/api/mails"), false);

  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
  let now = 1000;
  const q = queue.createQueue(storage, "k", () => now);
  assert.equal(q.enqueue("PATCH", "/api/mails/a/state", '{"isRead":true}'), true);
  assert.equal(q.enqueue("PATCH", "/api/mails/a/state", '{"isRead":false}'), true);
  assert.equal(q.list().length, 1); // newest intent wins
  assert.equal(q.list()[0].body, '{"isRead":false}');
  q.enqueue("DELETE", "/api/mails/b");
  q.enqueue("PUT", "/api/v1/notice", '{"revision":1}');
  const sent = [];
  const result = await queue.flush(q, async (entry) => {
    sent.push(entry.url);
    return { status: entry.url.includes("notice") ? 409 : 200 };
  });
  assert.deepEqual(result, { done: 3, dropped: 0, remaining: 0 });
  // Network failure keeps entries; expiry drops them.
  q.enqueue("DELETE", "/api/mails/c");
  const offline = await queue.flush(q, async () => { throw new TypeError("offline"); });
  assert.equal(offline.remaining, 1);
  now += queue.MAX_AGE_MS + 1;
  assert.equal(q.list().length, 0);
});

// Items 33/35: schema v10 indexes, version triggers, pager behaviour
test("schema v10 adds mail indexes and version triggers", () => {
  const { Storage } = require("../storage");
  const { schema } = require("../release-manifest");
  assert.equal(schema, 10);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ih-batch-d-"));
  const storage = new Storage(dir, { key: Buffer.alloc(32, 5) });
  try {
    assert.equal(storage.db.prepare("SELECT max(version) AS v FROM schema_migrations").get().v, 10);
    const indexes = storage.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='mail_messages'").all().map((r) => r.name);
    assert.ok(indexes.includes("idx_mail_messages_user_created"));
    assert.ok(indexes.includes("idx_mail_messages_user_account_created"));
    const plan = storage.db.prepare("EXPLAIN QUERY PLAN SELECT id FROM mail_messages WHERE user_id=? ORDER BY created_at DESC").all("u")
      .map((r) => r.detail).join(" ");
    assert.match(plan, /idx_mail_messages_user_created/);
  } finally { storage.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("pager serves pages and filtered queries, cache follows writes", () => {
  const { Storage } = require("../storage");
  const { UserRepository } = require("../repository");
  const { loadTenantState } = require("../tenant-state");
  const { createPager } = require("../mail-pager");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ih-batch-d-pager-"));
  const storage = new Storage(dir, { key: Buffer.alloc(32, 6) });
  try {
    storage.db.exec("CREATE TABLE IF NOT EXISTS junk_rules(user_id TEXT PRIMARY KEY,payload TEXT NOT NULL)");
    storage.db.prepare("INSERT INTO users VALUES(?,?,?,?,?,?,?)")
      .run("u1", "u1@example.com", "hash", "user", 1, "2026-01-01", "2026-01-01");
    const repo = new UserRepository(storage, "u1");
    const accountId = repo.insert("accounts", { username: "a@example.com", provider: "imap" }, { provider: "imap", address: "a@example.com" });
    const ids = [];
    for (let i = 0; i < 5; i++) {
      ids.push(repo.insert("messages", {
        subject: i === 3 ? "needle subject" : "mail " + i,
        sender: "s" + i + "@example.com", recipient: "a@example.com", account: "a@example.com",
        content: "body " + i, preview: "body " + i, receivedAt: "2026-01-0" + (i + 1) + "T00:00:00.000Z",
        isRead: i % 2 === 0, code: i === 3 ? "123456" : "未发现验证码",
      }, { account_id: accountId }));
    }
    const version = () => storage.db.prepare("SELECT version FROM mail_list_versions WHERE user_id='u1'").get().version;
    const before = version();
    assert.ok(before >= 5);
    const pager = createPager(storage);
    const tenant = () => loadTenantState(storage, "u1");
    const page1 = pager.read("u1", tenant(), { page: 1, pageSize: 2 }, null, null);
    assert.equal(page1.pagination.total, 5);
    assert.equal(page1.mails.length, 2);
    assert.equal(page1.mails[0].subject, "mail 4"); // newest first
    const filtered = pager.read("u1", tenant(), { q: "needle" }, null, null);
    assert.equal(filtered.pagination.total, 1);
    assert.equal(filtered.mails[0].id, ids[3]);
    const byAccount = pager.read("u1", tenant(), { account: "a@example.com" }, null, null);
    assert.equal(byAccount.pagination.total, 5);
    const unread = pager.read("u1", tenant(), {}, true, null);
    assert.equal(unread.pagination.total, 2);
    // A state write bumps the trigger version and the next page reflects it.
    const row = repo.get("messages", ids[4]);
    repo.update("messages", ids[4], { ...row.payload, isRead: false });
    assert.ok(version() > before);
    assert.equal(pager.read("u1", tenant(), {}, true, null).pagination.total, 3);
    pager.clear();
  } finally { storage.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// Item 34: gzip + cache headers + compose limits
test("static assets gzip, ETag revalidate, html no-cache", async () => {
  const express = require("express");
  const { createStatic } = require("../static-assets");
  const app = express();
  app.use(createStatic(path.join(root, "public")));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  try {
    const gz = await new Promise((resolve, reject) => {
      require("node:http").get(base + "/harbor.js", { headers: { "Accept-Encoding": "gzip" } }, (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      }).on("error", reject);
    });
    assert.equal(gz.status, 200);
    assert.equal(gz.headers["content-encoding"], "gzip");
    assert.match(gz.headers["cache-control"], /must-revalidate/);
    const etag = gz.headers.etag;
    assert.ok(etag);
    const body = gz.body;
    assert.ok(body.length < fs.statSync(path.join(root, "public/harbor.js")).size / 2);
    assert.match(zlib.gunzipSync(body).toString(), /harbor-ui|ih-toasts/);
    const cached = await fetch(base + "/harbor.js", { headers: { "If-None-Match": etag } });
    assert.equal(cached.status, 304);
    const html = await fetch(base + "/");
    assert.match(html.headers.get("cache-control"), /no-cache/);
    const traversal = await fetch(base + "/../server.js");
    assert.equal(traversal.status, 404);
  } finally { server.close(); }
  const compose = read("compose.yaml");
  assert.match(compose, /mem_limit: \$\{INBOXHARBOR_MEM_LIMIT:-768m\}/);
  assert.match(compose, /cpus: \$\{INBOXHARBOR_CPUS:-1\.0\}/);
  assert.match(compose, /max-old-space-size=/);
});

// Item 14: IDLE folders, re-idle, eligibility; junk-folder sync batch
test("IDLE watches inbox and junk, re-enters idle, tolerates few failures", async () => {
  const { EventEmitter } = require("node:events");
  const { createIdle } = require("../imap-idle");
  const clients = [];
  class Client extends EventEmitter {
    constructor() { super(); clients.push(this); this.capabilities = new Set(["IDLE"]); this.idleCalls = 0; }
    async connect() {}
    async list() { return [{ path: "Junk", specialUse: "\\Junk" }, { path: "INBOX" }]; }
    async mailboxOpen(pathname) { this.opened = pathname; }
    idle() { this.idleCalls++; return new Promise((resolve) => { this.finishIdle = resolve; }); }
    close() { this.closed = true; this.finishIdle?.(); }
  }
  const account = { id: "a", username: "a@example.com", password: "fixture", provider: "imap",
    syncStatus: "failed", syncFailures: 2, lastSyncAt: new Date().toISOString() };
  const pool = createIdle({ current: (_, a) => a, validate() {}, resolve: async () => ({}), Client });
  assert.deepEqual(pool.foldersOf(account), ["INBOX", "JUNK"]);
  pool.reconcile([{ userId: "u", account }], 2);
  await new Promise((r) => setImmediate(r));
  assert.equal(clients.length, 2);
  assert.deepEqual(clients.map((c) => c.opened).sort(), ["INBOX", "Junk"]);
  // Normal IDLE end re-enters on the same connection, no failure backoff.
  clients[0].finishIdle();
  await new Promise((r) => setImmediate(r));
  assert.equal(clients[0].idleCalls, 2);
  assert.equal(clients[0].closed, undefined);
  pool.stop();
  assert.ok(clients.every((c) => c.closed));
});

test("IMAP junk batch uses its own cursor and marks folder", async () => {
  const imap = require("../imap");
  const source = Buffer.from("From: s@example.org\r\nSubject: Spam code\r\n\r\ncode 123456");
  const box = { uidValidity: 7n, uidNext: 3, exists: 2 };
  const client = {
    fetchAll: async () => [{ uid: 2, size: source.length }],
    fetchOne: async () => ({ source }),
  };
  const account = { username: "a@example.com", syncCursor: { folders: { INBOX: { validity: "1", uid: 9 } } } };
  const result = await imap.readBatch(account, client, box, () => ({ code: "123456" }), "JUNK");
  assert.equal(result.bootstrap, true);
  assert.equal(result.mails[0].folder, "junk");
  assert.match(result.mails[0].id, /^imap_junk_7_2$/);
  assert.deepEqual(result.cursor, { uid: 2, validity: "7" });
  const next = await imap.readBatch(
    { ...account, syncCursor: { folders: { JUNK: result.cursor } } }, client, box, () => ({}), "JUNK");
  assert.deepEqual(next.mails, []);
  // Junk mail is categorised as junk and excluded from the default list.
  const { prepareMail, pagePrepared } = require("../mail-utils");
  const prepared = prepareMail(result.mails[0], [], null);
  assert.equal(prepared.category, "垃圾邮件");
  assert.equal(pagePrepared([prepared], {}).pagination.total, 0);
  assert.equal(pagePrepared([prepared], { category: "垃圾邮件" }).pagination.total, 1);
});

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");

// ---- Item 15: Retry-After parsing, jittered backoff, dedupe ----

test("Retry-After parses delta-seconds, HTTP-date and clamps", () => {
  const { parseRetryAfter, retryAfterFromHeaders, retryAfterFromText, isRateLimitError } = require("../rate-limit");
  const now = Date.parse("2026-01-01T00:00:00Z");
  assert.equal(parseRetryAfter("120", now), 120);
  assert.equal(parseRetryAfter("Thu, 01 Jan 2026 00:02:00 GMT", now), 120);
  assert.equal(parseRetryAfter("99999999", now), 86400);
  assert.equal(parseRetryAfter("Wed, 31 Dec 2025 23:59:00 GMT", now), 0);
  assert.equal(parseRetryAfter("soon", now), null);
  assert.equal(parseRetryAfter(null, now), null);
  assert.equal(retryAfterFromHeaders(new Headers({ "Retry-After": "45" }), now), 45);
  assert.equal(retryAfterFromHeaders({ "retry-after": ["30"] }, now), 30);
  assert.equal(retryAfterFromText("[UNAVAILABLE] Too many connections, try again in 2 minutes"), 120);
  assert.equal(retryAfterFromText("421 4.7.0 Try again later"), null);
  assert.equal(retryAfterFromText("450 mailbox busy, wait 30 seconds"), 30);
  assert.equal(isRateLimitError({ status: 429 }), true);
  assert.equal(isRateLimitError({ responseCode: 421, message: "service not available" }), true);
  assert.equal(isRateLimitError({ responseText: "[UNAVAILABLE] Too many simultaneous connections" }), true);
  assert.equal(isRateLimitError({ status: 500, message: "boom" }), false);
});

test("Gmail quota 403 and Graph 429 surface retryAfterSeconds", async () => {
  const { fetchGmailIncremental, fetchMicrosoftDelta } = require("../mail-sync");
  const quota = {
    ok: false, status: 403, headers: new Headers({ "Retry-After": "90" }),
    clone() { return this; },
    async json() { return { error: { errors: [{ reason: "userRateLimitExceeded" }] } }; },
  };
  await assert.rejects(
    fetchGmailIncremental({ accessToken: "t", cursor: "123", fetchImpl: async () => quota }),
    (e) => e.status === 403 && e.rateLimited === true && e.retryAfterSeconds === 90 && e.reason === "userRateLimitExceeded");
  const throttled = {
    ok: false, status: 429, headers: new Headers({ "Retry-After": "17" }),
    clone() { return this; }, async json() { return { error: { code: "ErrorThrottled" } }; },
  };
  await assert.rejects(
    fetchMicrosoftDelta({ accessToken: "t", cursor: null, fetchImpl: async () => throttled }),
    (e) => e.status === 429 && e.rateLimited === true && e.retryAfterSeconds === 17);
});

test("Microsoft delta dedupes repeated ids across pages", async () => {
  const { fetchMicrosoftDelta } = require("../mail-sync");
  const pages = [
    { value: [{ id: "a" }, { id: "b" }], "@odata.nextLink": "https://graph.microsoft.com/p2" },
    { value: [{ id: "b" }, { id: "c" }], "@odata.deltaLink": "https://graph.microsoft.com/d?$deltatoken=x" },
  ];
  const result = await fetchMicrosoftDelta({
    accessToken: "t", cursor: null,
    fetchImpl: async () => ({ ok: true, status: 200, async json() { return pages.shift(); } }),
  });
  assert.deepEqual(result.messages.map((m) => m.id), ["a", "b", "c"]);
});

test("schedule honors Retry-After over backoff and jitters failures", () => {
  const { schedule, delaySeconds, defaults } = require("../system-sync");
  const settings = { ...defaults, minSeconds: 30, maxRetrySeconds: 300 };
  assert.equal(delaySeconds({ pollIntervalSeconds: 60, syncFailures: 3 }, settings), 300);
  assert.equal(delaySeconds({ pollIntervalSeconds: 60, syncFailures: 3 }, settings, () => 0), 225);
  assert.equal(delaySeconds({ pollIntervalSeconds: 60, syncFailures: 0 }, settings, () => 0), 60);
  const account = { pollIntervalSeconds: 60, syncFailures: 1, syncStatus: "failed", retryAfterSeconds: 900 };
  const before = Date.now();
  schedule(account, settings, 0, undefined, () => 0);
  const delay = (Date.parse(account.nextSyncAt) - before) / 1000;
  assert.ok(delay >= 900 && delay <= 901, String(delay));
  assert.equal(account.retryAfterSeconds, undefined);
  assert.ok(account.rateLimitedUntil);
  const jittered = { pollIntervalSeconds: 60, syncFailures: 2, syncStatus: "failed" };
  schedule(jittered, settings, 0, undefined, () => 0);
  const jitterDelay = (Date.parse(jittered.nextSyncAt) - before) / 1000;
  assert.ok(jitterDelay >= 179 && jitterDelay <= 181, String(jitterDelay)); // 240 * 0.75
});

// ---- Item 13: custom ports, STARTTLS, IPv6, presets ----

test("IMAP presets cover foxmail/yeah/188 and rules parse port/security/family", () => {
  const imap = require("../imap");
  assert.deepEqual(imap.presets["foxmail.com"], ["imap.qq.com", "smtp.qq.com"]);
  assert.deepEqual(imap.presets["yeah.net"], ["imap.yeah.net", "smtp.yeah.net"]);
  assert.deepEqual(imap.presets["188.com"], ["imap.188.com", "smtp.188.com"]);
  const rules = imap.parseRules(
    "example.org imap.example.org:143/starttls smtp.example.org:587/starttls6\n" +
    "corp.example mail.corp.example:1993/tls\n" +
    "plain.example imap.plain.example");
  assert.deepEqual(rules.get("example.org")[2], {
    imap: { host: "imap.example.org", port: 143, security: "starttls", family: 4 },
    smtp: { host: "smtp.example.org", port: 587, security: "starttls", family: 6 },
  });
  assert.equal(rules.get("corp.example")[2].imap.port, 1993);
  assert.equal(rules.get("corp.example")[2].smtp, null);
  assert.deepEqual(rules.get("plain.example")[2].imap,
    { host: "imap.plain.example", port: 993, security: "tls", family: 4 });
  for (const bad of [
    "example.org imap.example.org:0", "example.org imap.example.org:70000",
    "example.org imap.example.org/none", "example.org imap.example.org:143/plain",
    "foxmail.com imap.example.org",
  ]) assert.throws(() => imap.parseRules(bad), bad);
});

test("validate pins account port/security to preset or rule", () => {
  const imap = require("../imap");
  const rules = imap.parseRules("example.org imap.example.org:143/starttls smtp.example.org:587/starttls");
  const account = { username: "a@example.org", imapHost: "imap.example.org", smtpHost: "smtp.example.org",
    password: "secret", sendEnabled: true };
  const cfg = imap.validate(account, rules);
  assert.equal(cfg.imap.port, 143);
  assert.throws(() => imap.validate({ ...account, imapPort: 993 }, rules));
  assert.throws(() => imap.validate({ ...account, imapSecurity: "tls" }, rules));
  assert.throws(() => imap.validate({ ...account, smtpFamily: 6 }, rules));
  imap.validate({ ...account, imapPort: 143, imapSecurity: "starttls", smtpPort: 587 }, rules);
  const fox = { username: "a@foxmail.com", imapHost: "imap.qq.com", smtpHost: "smtp.qq.com",
    password: "secret", sendEnabled: true };
  imap.validate(fox, new Map());
  assert.throws(() => imap.validate({ ...fox, imapPort: 1143 }, new Map()));
});

test("endpoint pins public IPv6, prefers family, refuses private answers", async () => {
  const imap = require("../imap");
  const both = { resolve4: async () => ["8.8.8.8"], resolve6: async () => ["2606:4700:4700::1111"] };
  assert.equal((await imap.endpoint("imap.example.org", both)).host, "8.8.8.8");
  const v6 = await imap.endpoint("imap.example.org", { ...both, family: 6, port: 143, security: "starttls" });
  assert.equal(v6.host, "2606:4700:4700::1111");
  assert.equal(v6.family, 6);
  assert.equal(v6.secure, false);
  assert.equal(v6.requireTLS, true);
  assert.equal(v6.doSTARTTLS, true);
  assert.equal(v6.tls.servername, "imap.example.org");
  const v6Only = await imap.endpoint("imap.example.org",
    { resolve4: async () => { throw Object.assign(Error(), { code: "ENODATA" }); },
      resolve6: async () => ["2606:4700:4700::1111"] });
  assert.equal(v6Only.family, 6);
  for (const bad of ["::1", "fe80::1", "fd00::1", "ff02::1", "::ffff:127.0.0.1", "64:ff9b::a00:1", "2001:db8::1"])
    await assert.rejects(imap.endpoint("imap.example.org",
      { resolve4: async () => ["8.8.8.8"], resolve6: async () => [bad] }), bad);
});

// ---- Item 16: outgoing normalization + MIME ----

test("outgoing normalization: recipients, cc/bcc, html/text derivation, attachments", () => {
  const { normalizeOutgoing, parseRecipients } = require("../outgoing-mail");
  assert.deepEqual(parseRecipients("a@example.org, b@example.org; a@example.org"), ["a@example.org", "b@example.org"]);
  assert.throws(() => parseRecipients("not-an-address"));
  assert.throws(() => parseRecipients("a@example.org\r\nBcc: x@example.org"));
  const message = normalizeOutgoing({
    to: "a@example.org,b@example.org", cc: ["c@example.org"], bcc: "d@example.org",
    subject: "Hi", body: "line1\n\nline2 <b>",
    attachments: [{ filename: "../note.txt", contentType: "text/plain", contentBase64: Buffer.from("hello").toString("base64") }],
  });
  assert.deepEqual(message.to, ["a@example.org", "b@example.org"]);
  assert.deepEqual(message.cc, ["c@example.org"]);
  assert.deepEqual(message.bcc, ["d@example.org"]);
  assert.match(message.html, /line2 &lt;b&gt;/);
  assert.equal(message.attachments[0].filename, "note.txt");
  assert.equal(message.attachments[0].size, 5);
  const htmlOnly = normalizeOutgoing({ to: "a@example.org", subject: "Hi", htmlBody: "<p>Hello<br>world</p>" });
  assert.equal(htmlOnly.text, "Hello\nworld");
  assert.throws(() => normalizeOutgoing({ to: "a@example.org", subject: "Hi", body: "x",
    attachments: [{ filename: "x.bin", contentBase64: "!!!not-base64!!!" }] }));
  assert.throws(() => normalizeOutgoing({ to: "a@example.org", subject: "Hi", body: "x",
    attachments: Array.from({ length: 11 }, (_, i) => ({ filename: `${i}.txt`, contentBase64: "aGk=" })) }));
});

test("buildMime round-trips through mailparser with thread headers and attachment", async () => {
  const { buildMime, threadHeaders } = require("../outgoing-mail");
  const { simpleParser } = require("mailparser");
  const thread = threadHeaders({ messageId: "<parent@example.org>", inReplyTo: "<grand@example.org>",
    references: ["<root@example.org>", "<grand@example.org>"] });
  assert.deepEqual(thread, { inReplyTo: "<parent@example.org>",
    references: ["<root@example.org>", "<grand@example.org>", "<parent@example.org>"] });
  const mime = buildMime({
    from: "me@example.org", to: ["a@example.org"], cc: ["c@example.org"], bcc: ["d@example.org"],
    subject: "回复：测试", text: "纯文本正文", html: "<p>HTML 正文</p>",
    attachments: [{ filename: "报告.txt", contentType: "text/plain", content: Buffer.from("attachment-body") }],
    inReplyTo: thread.inReplyTo, references: thread.references, messageId: "<mine@example.org>",
  });
  assert.ok(!/^Bcc:/m.test(mime), "bcc must not appear in SMTP MIME headers");
  const parsed = await simpleParser(mime);
  assert.equal(parsed.subject, "回复：测试");
  assert.equal(parsed.inReplyTo, "<parent@example.org>");
  assert.deepEqual(parsed.references, thread.references);
  assert.match(parsed.text, /纯文本正文/);
  assert.match(parsed.html, /HTML 正文/);
  assert.equal(parsed.attachments.length, 1);
  assert.equal(parsed.attachments[0].content.toString(), "attachment-body");
  assert.equal(parsed.to.value[0].address, "a@example.org");
  assert.equal(parsed.cc.value[0].address, "c@example.org");
});

// ---- Integration: send paths + dedupe through the real server ----

test("send paths carry thread headers, cc/bcc, attachments; forward defaults; dedupe by Message-ID", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ih-batch-b-"));
  process.env.DATA_DIR = dir;
  process.env.INBOXHARBOR_ADMIN_TOKEN = "batch-b-test-token";
  delete require.cache[require.resolve("../server")];
  const imap = require("../imap");
  const { app, __auth, __storage, __outbox, mergeFetchedMails, closeStorage } = require("../server");
  const { UserRepository } = require("../repository");
  const owner = await __auth.bootstrapOwner("owner@example.org", "strong test password");
  const cookie = "inboxharbor_session=" + __auth.createSession(owner);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = "http://127.0.0.1:" + server.address().port;
  const call = (url, data, method = data ? "POST" : "GET") =>
    fetch(base + url, { method, headers: { cookie, origin: base, "content-type": "application/json", connection: "close" },
      body: data ? JSON.stringify(data) : undefined });
  const repo = new UserRepository(__storage, owner.id);
  try {
    // IMAP account with captured SMTP message
    t.mock.method(imap, "verify", async () => true);
    const smtpSent = [];
    t.mock.method(imap, "smtp", async (a, msg, check) => { assert.ok(check()); smtpSent.push(msg); });
    const saved = await (await call("/api/accounts/imap", {
      username: "demo@foxmail.com", password: "test-only-secret",
      imapHost: "imap.qq.com", smtpHost: "smtp.qq.com", sendEnabled: true, verifyOnly: false,
    })).json();
    assert.ok(saved.accountId, JSON.stringify(saved));
    const parentId = repo.insert("messages", {
      account: "demo@foxmail.com", provider: "imap", sender: "Sender <sender@example.org>",
      replyTo: "reply@example.org", subject: "Original", content: "Original body",
      messageId: "<parent@example.org>", references: ["<root@example.org>"],
      receivedAt: new Date().toISOString(),
    }, { account_id: saved.accountId });
    const attachment = { filename: "note.txt", contentType: "text/plain",
      contentBase64: Buffer.from("hello attachment").toString("base64") };
    const reply = await call("/api/mails/send", {
      accountId: saved.accountId, mode: "reply", parentMailId: parentId,
      to: "reply@example.org, second@example.org", cc: "cc@example.org", bcc: ["bcc@example.org"],
      subject: "Re: Original", body: "Thanks", attachments: [attachment],
    });
    assert.equal(reply.status, 200, await reply.clone().text());
    assert.equal(smtpSent.length, 1);
    assert.deepEqual(smtpSent[0].to, ["reply@example.org", "second@example.org"]);
    assert.deepEqual(smtpSent[0].cc, ["cc@example.org"]);
    assert.deepEqual(smtpSent[0].bcc, ["bcc@example.org"]);
    assert.equal(smtpSent[0].inReplyTo, "<parent@example.org>");
    assert.deepEqual(smtpSent[0].references, ["<root@example.org>", "<parent@example.org>"]);
    assert.match(smtpSent[0].html, /Thanks/);
    assert.equal(smtpSent[0].attachments[0].content.toString(), "hello attachment");
    assert.match(smtpSent[0].messageId, /^<[^@]+@foxmail\.com>$/);

    // Forward with backend defaults (no subject/body supplied)
    const forward = await call("/api/mails/send", {
      accountId: saved.accountId, mode: "forward", forwardOfMailId: parentId, to: "fwd@example.org",
    });
    assert.equal(forward.status, 200, await forward.clone().text());
    assert.equal(smtpSent[1].subject, "Fwd: Original");
    assert.match(smtpSent[1].text, /转发邮件/);
    assert.match(smtpSent[1].text, /Original body/);
    assert.equal(smtpSent[1].inReplyTo, undefined);

    // Gmail raw MIME + threadId; Graph native reply endpoint
    const providerCalls = [];
    const realFetch = global.fetch;
    t.mock.method(global, "fetch", async (url, options = {}) => {
      const address = String(url);
      if (address.startsWith("https://gmail.googleapis.com/") || address.startsWith("https://graph.microsoft.com/")) {
        providerCalls.push({ url: address, body: JSON.parse(options.body) });
        return new Response(JSON.stringify({ id: "sent-1" }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return realFetch(url, options);
    });
    const cached = { _cachedToken: "cached-token", _cachedExpiresAt: Date.now() + 3600000,
      _cachedOAuthGeneration: 0, oauthGeneration: 0, note: "refresh", status: "active",
      readEnabled: true, sendEnabled: true, syncEnabled: false };
    const googleId = repo.insert("accounts",
      { username: "g@example.org", provider: "google", providerScopes: "https://www.googleapis.com/auth/gmail.send", ...cached },
      { provider: "google", address: "g@example.org" });
    const googleParent = repo.insert("messages", {
      account: "g@example.org", provider: "google", sender: "sender@example.org", subject: "G",
      content: "g body", messageId: "<g-parent@example.org>", nativeThread: "thread-9",
      providerMessageId: "mail_gmail_abc", sourceId: "mail_gmail_abc", receivedAt: new Date().toISOString(),
    }, { account_id: googleId });
    const gmailSend = await call("/api/mails/send", {
      accountId: googleId, mode: "reply", parentMailId: googleParent, to: "sender@example.org",
      cc: "cc@example.org", bcc: "bcc@example.org", subject: "Re: G", body: "hi",
      htmlBody: "<p>hi <b>html</b></p>", attachments: [attachment],
    });
    assert.equal(gmailSend.status, 200, await gmailSend.clone().text());
    const gmailCall = providerCalls.find((c) => c.url.includes("gmail.googleapis.com"));
    assert.equal(gmailCall.body.threadId, "thread-9");
    const raw = Buffer.from(gmailCall.body.raw, "base64url").toString();
    assert.match(raw, /In-Reply-To: <g-parent@example\.org>/);
    assert.match(raw, /References: <g-parent@example\.org>/);
    assert.match(raw, /Bcc: bcc@example\.org/);
    assert.match(raw, /multipart\/mixed/);
    assert.match(raw, /text\/html/);

    const msId = repo.insert("accounts",
      { username: "m@example.org", provider: "microsoft", providerScopes: "Mail.Send", ...cached },
      { provider: "microsoft", address: "m@example.org" });
    const msParent = repo.insert("messages", {
      account: "m@example.org", provider: "microsoft", sender: "sender@example.org", subject: "M",
      content: "m body", messageId: "<m-parent@example.org>",
      providerMessageId: "mail_graph-1", sourceId: "mail_graph-1", receivedAt: new Date().toISOString(),
    }, { account_id: msId });
    const msSend = await call("/api/mails/send", {
      accountId: msId, mode: "reply", parentMailId: msParent, to: "sender@example.org",
      cc: "cc@example.org", subject: "Re: M", body: "hi", attachments: [attachment],
    });
    assert.equal(msSend.status, 200, await msSend.clone().text());
    const graphCall = providerCalls.find((c) => c.url.includes("graph.microsoft.com"));
    assert.match(graphCall.url, /\/me\/messages\/graph-1\/reply$/);
    assert.deepEqual(graphCall.body.message.ccRecipients, [{ emailAddress: { address: "cc@example.org" } }]);
    assert.equal(graphCall.body.message.attachments[0].name, "note.txt");
    assert.equal(Buffer.from(graphCall.body.message.attachments[0].contentBytes, "base64").toString(), "hello attachment");
    assert.equal(graphCall.body.message.body.contentType, "HTML");

    // Drafts and scheduled mail carry cc/bcc/html/attachments through.
    const draftBody = { accountId: saved.accountId, mode: "new", to: "draft@example.org",
      cc: "cc@example.org", bcc: "", subject: "Draft", body: "draft body", htmlBody: "<p>draft</p>",
      attachments: [attachment] };
    const draft = await (await call("/api/v1/drafts", draftBody)).json();
    const draftSend = await call("/api/mails/send", { ...draftBody, draftId: draft.id, revision: draft.revision });
    assert.equal(draftSend.status, 200, await draftSend.clone().text());
    assert.deepEqual(smtpSent.at(-1).cc, ["cc@example.org"]);
    assert.equal(smtpSent.at(-1).html, "<p>draft</p>");
    assert.equal(smtpSent.at(-1).attachments[0].filename, "note.txt");
    const schedDraft = await (await call("/api/v1/drafts", { ...draftBody, subject: "Scheduled" })).json();
    const due = Date.now() + 600000;
    const scheduled = await call("/api/v1/outbox", { ...draftBody, subject: "Scheduled",
      due, confirm: true, draftId: schedDraft.id, revision: schedDraft.revision });
    assert.equal(scheduled.status, 201, await scheduled.clone().text());
    await __outbox.tick(due);
    assert.equal(smtpSent.at(-1).subject, "Scheduled");
    assert.deepEqual(smtpSent.at(-1).cc, ["cc@example.org"]);
    assert.equal(smtpSent.at(-1).attachments[0].content.toString(), "hello attachment");

    // Incremental dedupe: same Message-ID under a new provider id is dropped
    // for this account, kept for another account, and tombstoned after trash.
    const account = { id: saved.accountId, username: "demo@foxmail.com", provider: "imap" };
    const state = { mails: [], clearedMailIds: [] };
    const fetched = (id) => [{ id, provider: "imap", account: account.username,
      sender: "sender@example.org", subject: "Dup", messageId: "<dup@example.org>",
      receivedAt: new Date().toISOString() }];
    assert.equal(mergeFetchedMails(account, state, fetched("imap_1_1"), false).length, 1);
    assert.equal(mergeFetchedMails(account, state, fetched("imap_2_1"), false).length, 0);
    const other = { id: "other-account", username: "demo@foxmail.com", provider: "imap" };
    assert.equal(mergeFetchedMails(other, { mails: [], clearedMailIds: [] }, fetched("imap_2_1"), false).length, 1);
    const { digest } = require("../mail-trash");
    const { messageIdKey } = require("../mail-threads");
    const tombstoned = { mails: [], clearedMailIds: [digest(messageIdKey(fetched("x")[0], account.id))] };
    assert.equal(mergeFetchedMails(account, tombstoned, fetched("imap_3_1"), false).length, 0);
  } finally {
    await new Promise((r) => server.close(r));
    closeStorage();
    fs.rmSync(dir, { force: true, recursive: true });
  }
});

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { normalizePolicy, matchingChannelIds, isQuiet } = require("../notification-policy");
const { UserRepository } = require("../repository");

function boot() {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ih-policy-"));
  process.env.INBOXHARBOR_ADMIN_TOKEN = "policy-token";
  delete require.cache[require.resolve("../server")];
  return require("../server");
}
function user(storage, id, role = "user") { storage.db.prepare("INSERT INTO users VALUES (?,?,?,?,?,?,?)").run(id, id+"@example.test", "hash", role, 1, "now", "now"); }
function sessionCookie(auth, id, role = "user") {
  return `inboxharbor_session=${auth.createSession({ id, email: id + "@example.test", role })}`;
}
async function withHttp(work) {
  const instance = boot(), server = instance.app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  try { return await work({ ...instance, base: `http://127.0.0.1:${server.address().port}` }); }
  finally { await new Promise((resolve) => server.close(resolve)); instance.closeStorage(); }
}
async function api(base, cookie, pathname, method = "GET", body) {
  const response = await fetch(base + pathname, {
    method,
    headers: { cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { response, body: await response.json() };
}

test("notification policy validates tenant references and unions matching channels", () => {
  const policy = normalizePolicy({ dedupeMinutes: 10, quietHours: { enabled: false, start: "22:00", end: "08:00", timeZone: "UTC" }, rules: [
    { id: "a", accountId: "account-a", sender: "alerts@", channelIds: ["one"] },
    { id: "b", keyword: "code", channelIds: ["two", "one"] },
  ] }, { accountIds: new Set(["account-a"]), channelIds: new Set(["one", "two"]) });
  assert.deepEqual(matchingChannelIds(policy, { accountId: "account-a", sender: "alerts@example.test", subject: "Your code" }, [{ id: "one", enabled: true }, { id: "two", enabled: true }]).sort(), ["one", "two"]);
  assert.equal(isQuiet({ ...policy, quietHours: { enabled: true, start: "00:00", end: "23:59", timeZone: "UTC" } }, Date.parse("2026-01-01T12:00:00Z")), true);
  assert.throws(() => normalizePolicy({ rules: [{ channelIds: ["other"] }] }, { accountIds: new Set(), channelIds: new Set() }), /渠道/);
});

test("policy delivery is tenant-scoped, deduplicates successful repeats, queues quiet hours, and brands messages", async () => {
  const { __storage, __auth, pushTenantNotifications, closeStorage } = boot();
  try {
    user(__storage, "alice"); user(__storage, "bob");
    __auth.setSetting("branding_site_name", "收件塔");
    const alice = new UserRepository(__storage, "alice"), bob = new UserRepository(__storage, "bob");
    const account = alice.insert("accounts", { username: "a@example.test", provider: "google" }, { provider: "google", address: "a@example.test" });
    const one = alice.insert("channels", { enabled: true, type: "telegram", config: { token: "t", chatId: "1" } }, { type: "telegram" });
    const two = alice.insert("channels", { enabled: true, type: "telegram", config: { token: "u", chatId: "2" } }, { type: "telegram" });
    const bobChannel = bob.insert("channels", { enabled: true, type: "telegram", config: { token: "v", chatId: "3" } }, { type: "telegram" });
    __storage.db.prepare("INSERT INTO instance_settings (key,value) VALUES (?,?)").run("user:alice:notificationPolicy", JSON.stringify({ dedupeMinutes: 10, quietHours: { enabled: false, start: "22:00", end: "08:00", timeZone: "UTC" }, rules: [{ id: "match", accountId: account, sender: "alerts@", keyword: "code", channelIds: [one, two] }] }));
    let sent = [], messageInputs = [];
    const first = alice.insert("messages", { accountId: account, sender: "alerts@example.test", subject: "Your code", content: "1234" }, { account_id: account });
    await pushTenantNotifications([{ userId: "alice", mail: { id: first, accountId: account, sender: "alerts@example.test", subject: "Your code", content: "1234" } }], { now: Date.parse("2026-01-01T12:00:00Z"), sendFn: async (channel, message) => { sent.push([channel.id, message.subject]); }, messageForFn: (mail) => { messageInputs.push(mail.siteName); return { subject: `${mail.siteName}：新邮件` }; } });
    assert.deepEqual(sent.sort(), [[one, "收件塔：新邮件"], [two, "收件塔：新邮件"]].sort());
    assert.deepEqual(messageInputs.sort(), ["收件塔", "收件塔"]);
    const second = alice.insert("messages", { accountId: account, sender: "alerts@example.test", subject: "Your code", content: "1234" }, { account_id: account });
    await pushTenantNotifications([{ userId: "alice", mail: { id: second, accountId: account, sender: "alerts@example.test", subject: "Your code", content: "1234" } }], { now: Date.parse("2026-01-01T12:01:00Z"), sendFn: async () => { throw new Error("should dedupe"); }, messageForFn: (mail) => mail });
    assert.equal(__storage.db.prepare("SELECT count(*) AS count FROM notification_deliveries WHERE user_id=? AND message_id=?").get("alice", second).count, 2);
    const quiet = { dedupeMinutes: 0, quietHours: { enabled: true, start: "00:00", end: "23:59", timeZone: "UTC" }, rules: [{ id: "all", channelIds: [one] }] };
    __storage.db.prepare("INSERT OR REPLACE INTO instance_settings (key,value) VALUES (?,?)").run("user:alice:notificationPolicy", JSON.stringify(quiet));
    const third = alice.insert("messages", { accountId: account, sender: "other@example.test", subject: "later", content: "body" }, { account_id: account });
    await pushTenantNotifications([{ userId: "alice", mail: { id: third, accountId: account, sender: "other@example.test", subject: "later", content: "body" } }], { now: Date.parse("2026-01-01T12:00:00Z"), sendFn: async () => { throw new Error("quiet"); }, messageForFn: (mail) => mail });
    const pending = __storage.db.prepare("SELECT status FROM notification_deliveries WHERE user_id=? AND message_id=? AND channel_id=?").get("alice", third, one);
    const pendingStatus = JSON.parse(pending.status);
    assert.deepEqual({ state: pendingStatus.state, attempts: pendingStatus.attempts, deferredReason: pendingStatus.deferredReason }, { state: "pending", attempts: 0, deferredReason: "quiet_hours" });
    assert.equal(__storage.db.prepare("SELECT count(*) AS count FROM notification_deliveries WHERE user_id=?").get("bob").count, 0);
    assert.equal(bobChannel.length > 0, true);
  } finally { closeStorage(); }
});


test("batch pin reorders cached pages and undo rejects foreign, stale and reused tokens",async()=>{
  await withHttp(async({__storage,__auth,base})=>{
    user(__storage,"alice");user(__storage,"bob");
    const alice=new UserRepository(__storage,"alice");
    const cookie=sessionCookie(__auth,"alice"),other=sessionCookie(__auth,"bob");
    const add=(day,isPinned)=>alice.insert("messages",{subject:"fixture",receivedAt:new Date(2026,0,day).toISOString(),isPinned},{account_id:null});
    const original=add(1,true),old=add(2,false),recent=add(3,false);
    const page=async n=>(await api(base,cookie,"/api/mails?pageSize=1&page="+n)).body.mails[0].id;
    const batch=async(ids,state)=>api(base,cookie,"/api/mails/batch-state","POST",{ids,state});
    const undo=async(token,c=cookie)=>(await api(base,c,"/api/mails/undo-state","POST",{token})).response.status;
    assert.equal(await page(1),original);
    assert.equal(await page(3),old);
    assert.equal((await batch([old],{isPinned:"true"})).response.status,400);
    const result=await batch([old,original],{isPinned:true});
    assert.equal(result.body.changedCount,1);
    assert.equal(await page(1),old);
    assert.equal(await undo(result.body.undoToken,other),409);
    assert.equal(await undo(result.body.undoToken),200);
    assert.equal(await page(1),original);
    assert.equal(await page(3),old);
    assert.equal(await undo(result.body.undoToken),409);
    const second=await batch([old,recent],{isRead:true,isStarred:true});
    await batch([recent],{isStarred:false});
    assert.equal(await undo(second.body.undoToken),409);
    assert.equal(alice.get("messages",old).payload.isStarred,true);
    assert.equal(alice.get("messages",recent).payload.isStarred,false);
    const third=await batch([old,recent],{isRead:false});
    assert.equal(await undo(third.body.undoToken),200);
    assert.equal(alice.get("messages",old).payload.isRead,true);
  });
});

test("batch state HTTP filters unread and starred without writing foreign or unknown mail IDs", async () => {
  await withHttp(async ({ __storage, __auth, base }) => {
    user(__storage, "alice"); user(__storage, "bob");
    const alice = new UserRepository(__storage, "alice"), bob = new UserRepository(__storage, "bob");
    const own = alice.insert("messages", { subject: "own", isRead: false, isStarred: false }, { account_id: null });
    const foreign = bob.insert("messages", { subject: "foreign", isRead: false, isStarred: false }, { account_id: null });
    const cookie = sessionCookie(__auth, "alice");

    const changed = await api(base, cookie, "/api/mails/batch-state", "POST", { ids: [own, foreign, "missing"], state: { isRead: true, isStarred: true } });
    assert.equal(changed.response.status, 200);
    assert.equal(changed.body.updatedCount, 1);
    assert.equal(changed.body.localOnly, true);
    const ownRow = alice.get("messages", own).payload, foreignRow = bob.get("messages", foreign).payload;
    assert.equal(ownRow.isRead, true); assert.equal(ownRow.isStarred, true);
    assert.equal(foreignRow.isRead, false); assert.equal(foreignRow.isStarred, false);
    assert.deepEqual(changed.body.mails.map((mail) => mail.id), [own]);
    const noOwnedSelection = await api(base, cookie, "/api/mails/batch-state", "POST", { ids: [foreign, "missing"], state: { isRead: false } });
    assert.equal(noOwnedSelection.response.status, 200);
    assert.equal(noOwnedSelection.body.updatedCount, 0);
    assert.equal(alice.get("messages", own).payload.isRead, true);
    const malformedBatch = await api(base, cookie, "/api/mails/batch-state", "POST", { ids: [own], state: { isRead: "yes" } });
    assert.equal(malformedBatch.response.status, 400);

    const unread = await api(base, cookie, "/api/mails?unread=true");
    assert.equal(unread.response.status, 200);
    assert.equal(unread.body.mails.some((mail) => mail.id === own), false);
    const starred = await api(base, cookie, "/api/mails?starred=true");
    assert.equal(starred.response.status, 200);
    assert.deepEqual(starred.body.mails.map((mail) => mail.id), [own]);
    const invalid = await api(base, cookie, "/api/mails?unread=perhaps");
    assert.equal(invalid.response.status, 400);
  });
});

test("notification policy HTTP rejects malformed and cross-tenant channel references", async () => {
  await withHttp(async ({ __storage, __auth, base }) => {
    user(__storage, "alice"); user(__storage, "bob");
    const alice = new UserRepository(__storage, "alice"), bob = new UserRepository(__storage, "bob");
    const account = alice.insert("accounts", { username: "a@example.test", provider: "google" }, { provider: "google", address: "a@example.test" });
    const ownChannel = alice.insert("channels", { enabled: true, type: "telegram", config: { token: "a", chatId: "1" } }, { type: "telegram" });
    const foreignChannel = bob.insert("channels", { enabled: true, type: "telegram", config: { token: "b", chatId: "2" } }, { type: "telegram" });
    const cookie = sessionCookie(__auth, "alice");

    const malformed = await api(base, cookie, "/api/v1/notification-rules", "PUT", { rules: "not-an-array" });
    assert.equal(malformed.response.status, 400);
    const foreign = await api(base, cookie, "/api/v1/notification-rules", "PUT", {
      rules: [{ id: "foreign", accountId: account, channelIds: [foreignChannel] }],
    });
    assert.equal(foreign.response.status, 400);
    const accepted = await api(base, cookie, "/api/v1/notification-rules", "PUT", {
      dedupeMinutes: 5,
      quietHours: { enabled: true, start: "22:00", end: "08:00", timeZone: "UTC" },
      rules: [{ id: "own", accountId: account, channelIds: [ownChannel] }],
    });
    assert.equal(accepted.response.status, 200);
    assert.deepEqual(accepted.body.policy.rules[0].channelIds, [ownChannel]);
    assert.equal(JSON.stringify(accepted.body.policy).includes(foreignChannel), false);
  });
});

test("quiet-hours delivery resumes after a cross-midnight window without spending an attempt", async () => {
  const { __storage, pushTenantNotifications, retryTenantNotifications, closeStorage } = boot();
  try {
    user(__storage, "alice");
    const alice = new UserRepository(__storage, "alice");
    const account = alice.insert("accounts", { username: "a@example.test", provider: "google" }, { provider: "google", address: "a@example.test" });
    const channel = alice.insert("channels", { enabled: true, type: "telegram", config: { token: "a", chatId: "1" } }, { type: "telegram" });
    __storage.db.prepare("INSERT INTO instance_settings (key,value) VALUES (?,?)").run("user:alice:notificationPolicy", JSON.stringify({
      dedupeMinutes: 0,
      quietHours: { enabled: true, start: "22:00", end: "08:00", timeZone: "UTC" },
      rules: [{ id: "all", channelIds: [channel] }],
    }));
    const message = alice.insert("messages", { accountId: account, sender: "alert@example.test", subject: "overnight", content: "body" }, { account_id: account });
    const queuedAt = Date.parse("2026-01-01T23:30:00Z");
    await pushTenantNotifications([{ userId: "alice", mail: { id: message, accountId: account, sender: "alert@example.test", subject: "overnight", content: "body" } }], {
      now: queuedAt, sendFn: async () => { throw new Error("must not send in quiet hours"); }, messageForFn: (mail) => mail,
    });
    const pending = JSON.parse(__storage.db.prepare("SELECT status FROM notification_deliveries WHERE user_id=? AND channel_id=? AND message_id=?").get("alice", channel, message).status);
    assert.equal(pending.state, "pending"); assert.equal(pending.attempts, 0); assert.equal(pending.deferredReason, "quiet_hours");
    const sent = [];
    await retryTenantNotifications({
      now: Date.parse("2026-01-02T08:01:00Z"),
      sendFn: async (_channel, mail) => { sent.push(mail.id); },
      messageForFn: (mail) => mail,
    });
    assert.deepEqual(sent, [message]);
    const delivered = JSON.parse(__storage.db.prepare("SELECT status FROM notification_deliveries WHERE user_id=? AND channel_id=? AND message_id=?").get("alice", channel, message).status);
    assert.equal(delivered.state, "delivered"); assert.equal(delivered.attempts, 1);
  } finally { closeStorage(); }
});

test("in-flight duplicates wait for the lease, then produce one successful delivery and a skipped duplicate", async () => {
  const { __storage, pushTenantNotifications, retryTenantNotifications, closeStorage } = boot();
  try {
    user(__storage, "alice");
    const alice = new UserRepository(__storage, "alice");
    const account = alice.insert("accounts", { username: "a@example.test", provider: "google" }, { provider: "google", address: "a@example.test" });
    const channel = alice.insert("channels", { enabled: true, type: "telegram", config: { token: "a", chatId: "1" } }, { type: "telegram" });
    __storage.db.prepare("INSERT INTO instance_settings (key,value) VALUES (?,?)").run("user:alice:notificationPolicy", JSON.stringify({
      dedupeMinutes: 10, quietHours: { enabled: false, start: "22:00", end: "08:00", timeZone: "UTC" }, rules: [{ id: "all", channelIds: [channel] }],
    }));
    const first = alice.insert("messages", { accountId: account, sender: "alert@example.test", subject: "code", content: "1234" }, { account_id: account });
    const second = alice.insert("messages", { accountId: account, sender: "alert@example.test", subject: "code", content: "1234" }, { account_id: account });
    let firstStarted, release;
    const started = new Promise((resolve) => { firstStarted = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    const now = Date.parse("2026-01-01T12:00:00Z");
    const failed = pushTenantNotifications([{ userId: "alice", mail: { id: first, accountId: account, sender: "alert@example.test", subject: "code", content: "1234" } }], {
      now, sendFn: async () => { firstStarted(); await gate; throw new Error("down"); }, messageForFn: (mail) => mail,
    });
    await started;
    await pushTenantNotifications([{ userId: "alice", mail: { id: second, accountId: account, sender: "alert@example.test", subject: "code", content: "1234" } }], {
      now, sendFn: async () => { throw new Error("in-flight duplicate must wait"); }, messageForFn: (mail) => mail,
    });
    const deferred = JSON.parse(__storage.db.prepare("SELECT status FROM notification_deliveries WHERE user_id=? AND channel_id=? AND message_id=?").get("alice", channel, second).status);
    assert.deepEqual({ state: deferred.state, attempts: deferred.attempts, deferredReason: deferred.deferredReason, nextRetryAt: deferred.nextRetryAt }, {
      state: "pending", attempts: 0, deferredReason: "dedupe_retry", nextRetryAt: now + 120000,
    });
    release(); await failed;
    const sent = [];
    await retryTenantNotifications({
      now: now + 120000,
      sendFn: async (_channel, mail) => { sent.push(mail.id); },
      messageForFn: (mail) => mail,
    });
    assert.equal(sent.length, 1);
    assert.ok([first, second].includes(sent[0]));
    const states = [first, second].map((id) => JSON.parse(__storage.db.prepare("SELECT status FROM notification_deliveries WHERE user_id=? AND channel_id=? AND message_id=?").get("alice", channel, id).status).state).sort();
    assert.deepEqual(states, ["delivered", "skipped"]);
  } finally { closeStorage(); }
});

test("deleting a policy channel reference does not broaden delivery to another channel", async () => {
  const { __storage, pushTenantNotifications, closeStorage } = boot();
  try {
    user(__storage, "alice");
    const alice = new UserRepository(__storage, "alice");
    const account = alice.insert("accounts", { username: "a@example.test", provider: "google" }, { provider: "google", address: "a@example.test" });
    const removed = alice.insert("channels", { enabled: true, type: "telegram", config: { token: "removed", chatId: "1" } }, { type: "telegram" });
    const remaining = alice.insert("channels", { enabled: true, type: "telegram", config: { token: "remaining", chatId: "2" } }, { type: "telegram" });
    __storage.db.prepare("INSERT INTO instance_settings (key,value) VALUES (?,?)").run("user:alice:notificationPolicy", JSON.stringify({
      dedupeMinutes: 0, quietHours: { enabled: false, start: "22:00", end: "08:00", timeZone: "UTC" }, rules: [{ id: "only-removed", channelIds: [removed] }],
    }));
    assert.equal(alice.delete("channels", removed), true);
    const mail = alice.insert("messages", { accountId: account, sender: "alerts@example.test", subject: "no broadening", content: "body" }, { account_id: account });
    const sent = [];
    await pushTenantNotifications([{ userId: "alice", mail: { id: mail, accountId: account, sender: "alerts@example.test", subject: "no broadening", content: "body" } }], {
      sendFn: async (channel) => { sent.push(channel.id); }, messageForFn: (value) => value,
    });
    assert.deepEqual(sent, []);
    assert.equal(__storage.db.prepare("SELECT count(*) AS count FROM notification_deliveries WHERE user_id=? AND channel_id=?").get("alice", remaining).count, 0);
  } finally { closeStorage(); }
});

test("a failed delivery due during quiet hours remains queued without another attempt", async () => {
  const { __storage, pushTenantNotifications, retryTenantNotifications, closeStorage } = boot();
  try {
    user(__storage, "alice");
    const alice = new UserRepository(__storage, "alice");
    const account = alice.insert("accounts", { username: "a@example.test", provider: "google" }, { provider: "google", address: "a@example.test" });
    const channel = alice.insert("channels", { enabled: true, type: "telegram", config: { token: "a", chatId: "1" } }, { type: "telegram" });
    __storage.db.prepare("INSERT INTO instance_settings (key,value) VALUES (?,?)").run("user:alice:notificationPolicy", JSON.stringify({
      dedupeMinutes: 0, quietHours: { enabled: true, start: "22:00", end: "08:00", timeZone: "UTC" }, rules: [{ id: "all", channelIds: [channel] }],
    }));
    const mail = alice.insert("messages", { accountId: account, sender: "alerts@example.test", subject: "late", content: "body" }, { account_id: account });
    const failedAt = Date.parse("2026-01-01T21:59:30Z");
    // Create a failed row before quiet hours, as would a completed first attempt.
    __storage.db.prepare("INSERT INTO notification_deliveries VALUES (?,?,?,?,?,?)").run(
      "failed-row", "alice", channel, mail, JSON.stringify({ state: "failed", attempts: 1, nextRetryAt: failedAt + 30000 }), new Date(failedAt).toISOString(),
    );
    const sent = [];
    await retryTenantNotifications({
      now: Date.parse("2026-01-01T22:01:00Z"),
      sendFn: async (_channel, value) => { sent.push(value.id); },
      messageForFn: (value) => value,
    });
    assert.deepEqual(sent, []);
    const queued = JSON.parse(__storage.db.prepare("SELECT status FROM notification_deliveries WHERE id=?").get("failed-row").status);
    assert.deepEqual({ state: queued.state, attempts: queued.attempts, deferredReason: queued.deferredReason }, { state: "pending", attempts: 1, deferredReason: "quiet_hours" });
  } finally { closeStorage(); }
});

test("retry worker delivers due pending rows and recovers expired sending leases", async () => {
  const { __storage, retryTenantNotifications, closeStorage } = boot();
  try {
    user(__storage, "alice");
    const alice = new UserRepository(__storage, "alice");
    const account = alice.insert("accounts", { username: "a@example.test", provider: "google" }, { provider: "google", address: "a@example.test" });
    const channel = alice.insert("channels", { enabled: true, type: "telegram", config: { token: "a", chatId: "1" } }, { type: "telegram" });
    const pendingMail = alice.insert("messages", { accountId: account, sender: "a@example.test", subject: "pending", content: "body" }, { account_id: account });
    const crashedMail = alice.insert("messages", { accountId: account, sender: "a@example.test", subject: "crashed", content: "body" }, { account_id: account });
    const now = Date.parse("2026-01-01T12:00:00Z");
    __storage.db.prepare("INSERT INTO notification_deliveries VALUES (?,?,?,?,?,?)").run("pending-row", "alice", channel, pendingMail, JSON.stringify({ state: "pending", attempts: 0, nextRetryAt: now, deferredReason: "dedupe_retry" }), new Date(now).toISOString());
    __storage.db.prepare("INSERT INTO notification_deliveries VALUES (?,?,?,?,?,?)").run("crashed-row", "alice", channel, crashedMail, JSON.stringify({ state: "sending", attempts: 1, claimedAt: now - 120001 }), new Date(now - 120001).toISOString());
    const sent = [];
    await retryTenantNotifications({ now, claimTtlMs: 120000, sendFn: async (_channel, mail) => { sent.push(mail.id); }, messageForFn: (mail) => mail });
    assert.deepEqual(sent.sort(), [pendingMail, crashedMail].sort());
    const pending = JSON.parse(__storage.db.prepare("SELECT status FROM notification_deliveries WHERE id=?").get("pending-row").status);
    const crashed = JSON.parse(__storage.db.prepare("SELECT status FROM notification_deliveries WHERE id=?").get("crashed-row").status);
    assert.deepEqual({ state: pending.state, attempts: pending.attempts }, { state: "delivered", attempts: 1 });
    assert.deepEqual({ state: crashed.state, attempts: crashed.attempts }, { state: "delivered", attempts: 2 });
  } finally { closeStorage(); }
});

test("connector check stays secret-free and only an owner may change connector configuration", async () => {
  await withHttp(async ({ __storage, __auth, base }) => {
    user(__storage, "owner", "owner"); user(__storage, "member");
    const ownerCookie = sessionCookie(__auth, "owner", "owner"), memberCookie = sessionCookie(__auth, "member");
    const denied = await api(base, memberCookie, "/api/v1/connectors", "PUT", {
      googleClientId: "123456789012-abcdef.apps.googleusercontent.com", googleClientSecret: "GOCSPX-secret-value",
    });
    assert.equal(denied.response.status, 403);
    const saved = await api(base, ownerCookie, "/api/v1/connectors", "PUT", {
      googleClientId: "123456789012-abcdef.apps.googleusercontent.com", googleClientSecret: "GOCSPX-secret-value",
    });
    assert.equal(saved.response.status, 200);
    const memberCheck = await api(base, memberCookie, "/api/v1/connectors/check");
    assert.equal(memberCheck.response.status, 403);
    const checked = await api(base, ownerCookie, "/api/v1/connectors/check");
    assert.equal(checked.response.status, 200);
    assert.equal(checked.body.results.google.ready, true);
    assert.equal(JSON.stringify(checked.body).includes("GOCSPX-secret-value"), false);
    assert.equal(Object.hasOwn(checked.body.configuration.google, "clientSecret"), false);
    assert.match(checked.body.limitations.join(" "), /不会验证 OAuth 同意屏/);
  });
});

test('preview uses tenant-only channels, draft rules and read-only dedupe state',()=>withHttp(async({base,__storage,__auth})=>{
  user(__storage,'alice');user(__storage,'bob');
  const cookie=sessionCookie(__auth,'alice'),path='/api/v1/notification-rules';
  function seed(id){
    const repo=new UserRepository(__storage,id),username=id+'@example.test';
    const accountId=repo.insert('accounts',{username,provider:'google'},{provider:'google',address:username});
    const channel=repo.insert('channels',{enabled:true,type:'bark',config:{deviceKey:'private-fixture'}},{type:'bark'});
    const mailId=repo.insert('messages',{subject:'code',sender:'alerts@example.test',content:'private-text'},{account_id:accountId});
    return {accountId,channel,mailId};
  }
  const a=seed('alice'),b=seed('bob');
  const rule={accountId:a.accountId,sender:'alerts@',keyword:'code',channelIds:[a.channel]};
  const sample={accountId:a.accountId,sender:'alerts@example.test',subject:'Your CODE',content:'fixture'};
  const at=Date.parse('2026-10-10T23:00:00Z');
  const preview=(policy={rules:[rule]},input={sample})=>api(base,cookie,path+'/preview','POST',{policy,...input,at});
  const before=(await api(base,cookie,path)).body.policy;
  const hit=await preview({rules:[rule,rule]});
  assert.equal(hit.response.status,200);assert.deepEqual(hit.body.channelIds,[a.channel]);
  assert.equal(hit.body.outcomes[0].state,'candidate');
  const real=await preview(undefined,{mailId:a.mailId});
  assert.deepEqual(real.body.channelIds,[a.channel]);
  assert.doesNotMatch(JSON.stringify(real.body),/private-text|private-fixture|alerts@/);
  assert.equal((await preview(undefined,{mailId:b.mailId})).response.status,404);
  assert.deepEqual((await preview({rules:[{...rule,keyword:'missing'}]})).body.channelIds,[]);
  for(const r of [{...rule,accountId:b.accountId},{...rule,channelIds:[a.channel,b.channel]}])
    assert.equal((await preview({rules:[r]})).response.status,400);
  assert.equal((await preview(undefined,{sample:{...sample,accountId:b.accountId}})).response.status,400);
  const quiet=await preview({rules:[],quietHours:{enabled:true,start:'22:00',end:'07:00',timeZone:'UTC'}});
  assert.equal(quiet.body.fallback,true);
  assert.equal(quiet.body.outcomes[0].state,'quiet');
  const key=a.channel+':'+require('node:crypto').createHash('sha256').update(require('../notification-policy').dedupeKey(sample)).digest('hex');
  const saved=JSON.stringify({[key]:{state:'delivered',at:at-5000}});
  __auth.setSetting('user:alice:notificationDedupe',saved);
  assert.equal((await preview({rules:[rule],dedupeMinutes:5})).body.outcomes[0].state,'duplicate');
  assert.equal(__auth.setting('user:alice:notificationDedupe'),saved);
  assert.deepEqual((await api(base,cookie,path)).body.policy,before);
  for(const table of ['notification_deliveries','share_links'])assert.equal(__storage.db.prepare('SELECT count(*) n FROM '+table).get().n,0);
}));

test('notification disclosure is per channel, opt-in, and rechecked before retry',()=>withHttp(async({base,__storage,__auth,pushTenantNotifications,retryTenantNotifications})=>{
  user(__storage,'alice');
  const repo=new UserRepository(__storage,'alice'),cookie=sessionCookie(__auth,'alice');
  const url='/api/v1/notifications';
  const legacy={type:'telegram',enabled:true,config:{token:'t',chatId:'1'}};
  const id=repo.insert('channels',legacy,{type:'telegram'});
  const count=()=>__storage.db.prepare('SELECT count(*) n FROM share_links').get().n;
  const get=async()=> (await api(base,cookie,url)).body.configuration.channels[0];
  assert.equal((await get()).disclosure,'private');
  const save=async(disclosure,confirmed=true)=>api(base,cookie,url,'PUT',{channels:[{id,type:'telegram',enabled:true,disclosure,confirmDisclosure:confirmed}]});
  assert.equal((await save('link',false)).response.status,400);
  assert.equal((await get()).disclosure,'private');
  const secret={account:'private-inbox@example.test',sender:'private-sender@example.test',subject:'private-subject',preview:'private-preview 934721',content:'private-body',code:'934721'};
  const payloads=[];
  const sendFn=async(c,payload)=>{payloads.push(JSON.stringify(payload));};
  const push=async(fail=false)=>{
    const mail={...secret,id:repo.insert('messages',secret)};
    await pushTenantNotifications([{userId:'alice',mail}],{sendFn:async(c,p)=>{await sendFn(c,p);if(fail)throw Error('offline');}});
    return mail.id;
  };
  await push();
  assert.equal(count(),0);
  assert.match(payloads[0],/收到新邮件/);
  assert.doesNotMatch(payloads[0],/private-|934721|shared\/mail/);
  assert.equal((await save('summary')).response.status,200);
  await push();
  assert.match(payloads[1],/private-subject/);
  assert.doesNotMatch(payloads[1],/shared\/mail/);
  assert.equal(count(),0);
  assert.equal((await save('link')).response.status,200);
  const failed=await push(true);
  assert.match(payloads[2],/shared\/mail/);
  assert.equal(count(),1);
  const meta=JSON.parse(__storage.db.prepare('SELECT status FROM notification_deliveries WHERE message_id=?').get(failed).status);
  assert.equal((await save('private')).response.status,200);
  await retryTenantNotifications({now:meta.nextRetryAt+1,sendFn});
  assert.equal(payloads.length,4);
  assert.doesNotMatch(payloads[3],/private-|934721|shared\/mail/);
  assert.equal(count(),1);
  assert.equal((await api(base,cookie,url,'PUT',{channels:[]})).response.status,200);
  assert.equal(await get(),undefined);
}));

test('disabling a user during the first delivery prevents the next share and push',()=>withHttp(async({__storage,pushTenantNotifications})=>{
  user(__storage,'alice');
  const repo=new UserRepository(__storage,'alice');
  const channel={enabled:true,type:'telegram',config:{token:'t',chatId:'1'}};
  for(let i=0;i<2;i++)repo.insert('channels',channel,{type:'telegram'});
  const [first,second]=repo.list('channels');
  repo.update('channels',second.id,{...channel,disclosure:'link'},{type:'telegram'});
  const mail={subject:'private-test',content:'private-body'};
  mail.id=repo.insert('messages',mail);
  const sent=[];
  await pushTenantNotifications([{userId:'alice',mail}],{sendFn:async c=>{
    sent.push(c.id);
    __storage.db.prepare('UPDATE users SET enabled=0 WHERE id=?').run('alice');
  }});
  assert.deepEqual(sent,[first.id]);
  assert.equal(__storage.db.prepare('SELECT count(*) n FROM share_links').get().n,0);
}));

test('Owner controls push service destinations and rotation invalidates prior tokens',()=>withHttp(async({base,__storage,__auth})=>{
  const path='/api/v1/notifications',url='/api/v1/system/push-services';
  user(__storage,'root','owner');user(__storage,'alice');
  const owner=sessionCookie(__auth,'root','owner'),member=sessionCookie(__auth,'alice');
  const input={revision:0,ntfy:'https://ntfy.example.org',gotify:'https://push.example.org'};
  assert.equal((await api(base,member,url,'PUT',input)).response.status,403);
  const initial=await api(base,owner,url,'PUT',input);
  assert.equal(initial.response.status,200);
  const channels=['ntfy','gotify'].map(type=>({type,serviceId:initial.body[type].id,enabled:true,config:{token:'private-'+type,...(type==='ntfy'?{topic:'my-topic'}:{})}}));
  const save=items=>api(base,member,path,'PUT',{channels:items});
  const saved=await save(channels);
  assert.equal(saved.response.status,200);
  const info=(await api(base,member,path)).body;
  for(const c of channels){
    const row=info.configuration.channels.find(x=>x.type===c.type);
    assert.equal(row.disclosure,'private');
    assert.equal(row.configured.token,true);
    assert.ok(!JSON.stringify([saved.body,info]).includes(c.config.token));
  }
  assert.equal((await save([{...channels[0],config:{serverUrl:'https://other.example.org'}}])).response.status,400);
  const edited=await save(channels.map(c=>({...c,config:{}})));
  assert.equal(edited.response.status,200);
  const next=await api(base,owner,url,'PUT',{...input,revision:1,gotify:'https://different.example.org'});
  assert.equal(next.response.status,200);
  assert.equal(next.body.ntfy.id,initial.body.ntfy.id);
  assert.notEqual(next.body.gotify.id,initial.body.gotify.id);
  assert.equal((await save(channels)).response.status,400);
  const old=new UserRepository(__storage,'alice').list('channels').find(c=>c.type==='gotify');
  assert.throws(()=>require('../push-services').resolve(__auth,old.payload));
  assert.equal((await save([{...channels[1],serviceId:next.body.gotify.id,config:{}}])).response.status,400);
  assert.equal((await save([{...channels[1],serviceId:next.body.gotify.id,config:{token:'replacement'}}])).response.status,200);
}));

test('blank push cards do not block a full-quota user from disabling an existing channel',()=>withHttp(async({base,__storage,__auth})=>{
  user(__storage,'alice');
  const repo=new UserRepository(__storage,'alice');
  const id=repo.insert('channels',{type:'telegram',enabled:true,disclosure:'summary',config:{token:'token',chatId:'1'}},{type:'telegram'});
  __storage.db.prepare('INSERT INTO quotas(user_id,notification_limit) VALUES(?,?)').run('alice',1);
  __auth.setSetting('push_services_v1',JSON.stringify({revision:1,ntfy:{id:'n',url:'https://push.example.org'},gotify:{id:'g',url:''}}));
  const cookie=sessionCookie(__auth,'alice');
  __auth.setSetting('quota_groups_v1',JSON.stringify({revision:1,groups:[{name:'暂停',accounts:null,notifications:0,members:['alice']}]}));
  const swap=await api(base,cookie,'/api/v1/notifications','PUT',{channels:[{type:'ntfy',enabled:true,serviceId:'n',config:{topic:'test'}}]});
  assert.equal(swap.response.status,400);
  assert.match(swap.body.message,/配额/);
  assert.equal(repo.get('channels',id).payload.enabled,true);
  const save=channel=>api(base,cookie,'/api/v1/notifications','PUT',{channels:[{id,type:'telegram',enabled:false,disclosure:'private'},channel]});
  const empty={type:'ntfy',enabled:false,serviceId:'n',config:{}};
  assert.equal((await save(empty)).response.status,200);
  assert.equal(repo.list('channels').length,1);
  assert.equal(repo.get('channels',id).payload.enabled,false);
  assert.equal(repo.get('channels',id).payload.disclosure,'private');
  assert.equal((await save({...empty,enabled:true,config:{topic:'test'}})).response.status,400);
  const push=require('../push-services');
  const bound=push.resolve(__auth,{...empty,enabled:true,config:{topic:'test'}});
  let connected=false;
  await assert.rejects(push.publish(bound,{title:'test',content:'test'},async()=>{
    __auth.setSetting('push_services_v1',JSON.stringify({ntfy:{id:'next',url:''}}));
    return ['8.8.8.8'];
  },()=>{connected=true;}),/服务已变更/);
  assert.equal(connected,false);
}));

test('live alerts only publish committed new mail once per session and stop after revocation',()=>withHttp(async({base,__storage,__auth,syncAndPersistAccount,setSyncCoreForTest})=>{
  user(__storage,'alice');user(__storage,'bob');
  const cookie=sessionCookie(__auth,'alice'),other=sessionCookie(__auth,'bob');
  const repo=new UserRepository(__storage,'alice');
  const accountId=repo.insert('accounts',{username:'a@example.test',provider:'google'},{provider:'google',address:'a@example.test'});
  const url=base+'/api/v1/browser-alerts';
  const controllers=[];
  async function open(cookie,user){
    const ctrl=new AbortController();controllers.push(ctrl);
    const response=await fetch(url,{headers:{cookie,'X-InboxHarbor-User':user},signal:ctrl.signal});
    assert.equal(response.status,200);
    const reader=response.body.getReader();
    assert.match(Buffer.from((await reader.read()).value).toString(),/connected/);
    return reader;
  }
  try{
    assert.equal((await fetch(url,{headers:{cookie,'X-InboxHarbor-User':'bob'}})).status,401);
    const first=await open(cookie,'alice'),second=await open(cookie,'alice'),bob=await open(other,'bob');
    let seq=0;
    const sync=async(n,bootstrap=false)=>{
      setSyncCoreForTest(async(account,store)=>{
        const rows=Array.from({length:n},()=>({id:'private-'+(++seq),account:account.username,provider:'google',sender:'private@example.test',subject:'secret',content:'123456'}));
        store.mails.push(...rows);
        return bootstrap?[]:rows;
      });
      return syncAndPersistAccount('alice',accountId);
    };
    await sync(1,true);
    const policy='user:alice:notificationPolicy';
    __auth.setSetting(policy,JSON.stringify({rules:[{sender:'no-match',channelIds:['c']}]}));
    await sync(1);
    const now=new Date();
    const end=new Date(+now+3600000).toISOString().slice(11,16);
    __auth.setSetting(policy,JSON.stringify({rules:[],quietHours:{enabled:true,start:now.toISOString().slice(11,16),end,timeZone:'UTC'}}));
    await sync(1);
    __auth.setSetting(policy,JSON.stringify({rules:[]}));
    await sync(2);
    const read=async reader=>{
      const timer=setTimeout(()=>controllers.forEach(c=>c.abort()),3000);
      try{return await reader.read();}finally{clearTimeout(timer);}
    };
    assert.equal(Buffer.from((await read(first)).value).toString(),'data: {"count":2}\n\n');
    __auth.logout(cookie.split('=')[1]);
    await sync(1);
    assert.equal((await read(second)).done,true);
    assert.equal((await read(first)).done,true);
    controllers[2].abort();
    await bob.cancel().catch(()=>{});
  }finally{controllers.forEach(c=>c.abort());}
}));

test('background push is session bound, encrypted and revocation survives DNS races',()=>withHttp(async({__storage:storage,__auth:authService,base})=>{
  const push=require('../web-push'),db=storage.db;
  user(storage,'push1');user(storage,'push2');
  const cookie=sessionCookie(authService,'push1'),other=sessionCookie(authService,'push2');
  const url='https://fcm.googleapis.com/fcm/send/abcdefghijklmnopqrstuvwxyz';
  const call=(method,endpoint=url,c=cookie,id='push1')=>fetch(base+'/api/v1/web-push',{method,headers:{cookie:c,'X-InboxHarbor-User':id,'Content-Type':'application/json',origin:base},body:method==='PUT'?JSON.stringify({endpoint}):undefined});
  assert.equal((await call('PUT','https://localhost/test')).status,400);
  assert.equal((await call('PUT')).status,200);
  assert.equal((await call('PUT',url,other,'push2')).status,409);
  assert.equal((await (await call('GET',url,other,'push2')).json()).subscribed,false);
  const state=await (await call('GET')).json();
  assert.equal(state.subscribed,true);
  assert.ok(!db.prepare('SELECT payload FROM web_push').get().payload.includes(url));
  let count=0,revoke=false;
  const publish=push.register({get(){},put(){},delete(){}},storage,{enabled:()=>true},null,()=>({quietHours:{enabled:false}}),{
    lookup:async()=>{if(revoke)db.exec("DELETE FROM sessions WHERE user_id='push1'");return ['8.8.8.8'];},
    dispatch:async(u,pin,key,contact)=>{
      count++;
      assert.equal(u.href,url);
      await push.send(u,pin,key,contact,opts=>{
        assert.equal(opts.headers['Content-Length'],'0');
        const [token,k]=opts.headers.Authorization.slice(8).split(', k=');
        assert.equal(k,state.publicKey);
        const [a,b,sig]=token.split('.');
        assert.equal(JSON.parse(Buffer.from(b,'base64url')).aud,u.origin);
        const crypto=require('node:crypto');
        assert.ok(crypto.verify('sha256',Buffer.from(a+'.'+b),{key:crypto.createPublicKey({key,format:'jwk'}),dsaEncoding:'ieee-p1363'},Buffer.from(sig,'base64url')));
        count++;
        return {on(){},end(){throw Error('mock stop');}};
      });
    }
  });
  await publish('push2',new Map());
  await publish('push1',new Map([[db.prepare("SELECT token_hash FROM sessions WHERE user_id='push1'").get().token_hash,true]]));
  assert.equal(count,0);
  await publish('push1',new Map());
  assert.equal(count,2);
  assert.equal((await call('DELETE')).status,200);
  assert.equal((await call('PUT')).status,200);
  revoke=true;
  await publish('push1',new Map());
  assert.equal(count,2);
  assert.equal(db.prepare('SELECT count(*) AS n FROM web_push').get().n,0);
}));

test('manual timed links are independent, capped, private to manage and expire',()=>withHttp(async({base,__storage,__auth,getOrCreateShare})=>{
  user(__storage,'alpha');user(__storage,'beta');
  const mine=sessionCookie(__auth,'alpha'),other=sessionCookie(__auth,'beta');
  const id=new UserRepository(__storage,'alpha').insert('messages',{subject:'shared title',sender:'alice@example.test',content:'body <script>unsafe</script>'});
  const path='/api/mails/'+id+'/share-links',body={minutes:15,maxAccesses:1,confirmed:true};
  const post=(data,cookie=mine)=>api(base,cookie,path,'POST',data);
  assert.equal((await post(body,other)).response.status,404);
  for(const invalid of [{confirmed:false},{minutes:0},{minutes:9999999},{maxAccesses:-1},{days:1}]){
    assert.equal((await post({...body,...invalid})).response.status,400);
  }
  assert.equal((await post({minutes:15,confirmed:true})).body.maxAccesses,1);
  const previous=getOrCreateShare('alpha',id,30);
  const start=Date.now(),first=await post(body);
  assert.equal(first.response.status,201);
  const one=first.body,two=(await post({...body,maxAccesses:null})).body;
  assert.notEqual(one.id,two.id);assert.notEqual(one.id,previous.id);
  assert.equal(getOrCreateShare('alpha',id).id,previous.id);
  const end=Date.parse(one.expiresAt);
  assert.ok(end>=start+900000&&end<=Date.now()+900000);
  const view=share=>fetch(base+new URL(share.url).pathname);
  const res=await view(one);
  assert.equal(res.status,200);
  const html=await res.text();
  assert.match(html,/shared title/);assert.match(html,/<article>body<\/article>/);assert.ok(!html.includes('unsafe'));
  assert.equal((await view(one)).status,404);
  const links=(await api(base,mine,'/api/share-links')).body.links;
  assert.equal(links.find(l=>l.id===one.id).access_count,1);
  assert.ok(!JSON.stringify(links).includes(one.url.split('/').pop()));
  assert.equal((await api(base,other,'/api/share-links/'+two.id+'/revoke','POST')).response.status,404);
  assert.equal((await view(two)).status,200);
  __storage.db.prepare('UPDATE share_links SET expires_at=? WHERE id=?').run(new Date(start-1).toISOString(),two.id);
  assert.equal((await view(two)).status,404);
  const daily=(await post({days:1})).body;
  assert.equal((await api(base,mine,'/api/share-links/'+daily.id+'/revoke','POST')).response.status,200);
  assert.equal((await view(daily)).status,404);
}));

test('alias directory is encrypted, confirmed, revisioned and removed on disconnect',()=>withHttp(async({base,__storage,__auth})=>{
  user(__storage,'one');user(__storage,'two');
  const mine=sessionCookie(__auth,'one'),other=sessionCookie(__auth,'two');
  const repo=new UserRepository(__storage,'one');
  const bind=()=>repo.insert('accounts',{username:'a@example.test'},{provider:'google',address:'a@example.test'});
  const account=bind(),path='/api/v1/accounts/'+account+'/aliases';
  const item={alias:'a+shop@example.test',website:'Shop.Example.org',note:'private remark'};
  const data={revision:0,entries:[item],confirmed:true};
  const put=(body,c=mine)=>api(base,c,path,'PUT',body);
  assert.equal((await api(base,other,path)).response.status,404);
  assert.equal((await put(data,other)).response.status,404);
  assert.equal((await put({...data,confirmed:false})).response.status,400);
  for(const website of ['https://example.org','a@b.test','x.test/abc','127.0.0.1']){
    assert.equal((await put({...data,entries:[{...item,website}]})).response.status,400);
  }
  assert.equal((await put({...data,entries:[item,item]})).response.status,400);
  const saved=await put(data);
  assert.equal(saved.response.status,200);
  assert.equal(saved.body.revision,1);
  assert.equal(saved.body.entries[0].website,'shop.example.org');
  assert.equal((await put(data)).response.status,409);
  assert.doesNotMatch(__storage.db.prepare('SELECT payload FROM account_aliases').get().payload,/shop|private remark/i);
  assert.equal((await api(base,mine,path)).body.entries[0].alias,item.alias);
  __storage.db.prepare('DELETE FROM mail_accounts WHERE id=?').run(account);
  assert.equal(__storage.db.prepare('SELECT count(*) n FROM account_aliases').get().n,0);
  assert.deepEqual((await api(base,mine,'/api/v1/accounts/'+bind()+'/aliases')).body.entries,[]);
}));

test('reminders isolate tenants, preserve deadlines and reject stale snooze or completion',()=>withHttp(async({base,__storage,__auth})=>{
  user(__storage,'early');user(__storage,'late');
  const mine=sessionCookie(__auth,'early'),other=sessionCookie(__auth,'late');
  const id=new UserRepository(__storage,'early').insert('messages',{subject:'reminder',content:'private-body',secret:'never send'});
  const path='/api/v1/reminders',target=path+'/'+id;
  const dueAt=Date.now()+3600000,data={dueAt,revision:0};
  const call=(suffix='',method='GET',body,cookie=mine)=>api(base,cookie,path+suffix,method,body);
  const put=(d,c=mine)=>api(base,c,target,'PUT',d);
  assert.equal((await put(data,other)).response.status,404);
  for(const value of ['invalid',Date.now()-1,Date.now()+367*86400000])assert.equal((await put({...data,dueAt:value})).response.status,400);
  const first=await put(data);
  assert.equal(first.response.status,200);
  assert.equal(first.body.next,dueAt);
  assert.equal((await put(data)).response.status,409);
  assert.equal((await call('', 'GET',undefined,other)).body.total,0);
  assert.equal((await api(base,other,target+'/mail')).response.status,404);
  const list=(await call()).body;
  assert.equal(list.items[0].subject,'reminder');
  assert.ok(!JSON.stringify(list).includes('private-body'));
  const full=(await api(base,mine,target+'/mail')).body;
  assert.equal(full.content,'private-body');assert.equal(full.secret,undefined);
  __storage.db.prepare('UPDATE mail_reminders SET due_at=0 WHERE mail_id=?').run(id);
  assert.equal((await call('/summary')).body.due,1);
  const revision=first.body.revision;
  const moved=await put({revision,dueAt});
  assert.equal(moved.body.due,0);
  assert.equal((await api(base,mine,target,'DELETE',{revision})).response.status,409);
  assert.equal((await api(base,mine,target,'DELETE',{revision:moved.body.revision})).body.total,0);
  assert.equal((await put(data)).response.status,200);
  assert.equal((await put({revision,dueAt})).response.status,409);
  assert.equal((await api(base,mine,'/api/mails/'+id,'DELETE')).response.status,200);
  assert.equal((await call()).body.total,0);
}));

test('global search scopes, encrypted fields, pagination, trash and ownership',()=>withHttp(async({base,__storage,__auth})=>{
  user(__storage,'find');user(__storage,'outsider','owner');
  const cookie=sessionCookie(__auth,'find'),other=sessionCookie(__auth,'outsider','owner');
  const repo=new UserRepository(__storage,'find');
  const account=repo.insert('accounts',{username:'mail@example.test',note:'private-token'},{provider:'google',address:'mail@example.test'});
  const path='/api/v1/search';
  const search=(q,scope='all',cursor=null,c=cookie)=>api(base,c,path,'POST',{q,scope,cursor});
  await api(base,cookie,'/api/accounts/organize','PUT',{ids:[account],changes:{tags:['测试分组']}});
  await api(base,cookie,'/api/v1/accounts/'+account+'/aliases','PUT',{revision:0,confirmed:true,entries:Array.from({length:21},(_,i)=>({alias:'m+'+i+'@example.test',website:'shop.test',note:'测试别名'}))});
  await api(base,cookie,'/api/v1/drafts','POST',{subject:'draft',body:'测试草稿'});
  const id=repo.insert('messages',{subject:'sent mail',direction:'sent',content:'测试正文',secret:'hidden'});
  assert.equal((await search('  ')).response.status,400);
  assert.equal((await search('测试','unknown')).response.status,400);
  assert.deepEqual((await search('private-token')).body.items,[]);
  assert.deepEqual((await search('测试','all',null,other)).body.items,[]);
  const hits=(await search('测试')).body;
  assert.equal(hits.items.length,20);
  assert.equal(hits.items[0].type,'account');
  const next=(await search('测试','all',hits.next)).body;
  assert.equal(next.next,null);
  const items=hits.items.concat(next.items);
  assert.equal(new Set(items.filter(x=>x.type==='alias').map(x=>x.title)).size,21);
  assert.deepEqual(items.slice(-2).map(x=>x.type),['draft','mail']);
  assert.doesNotMatch(JSON.stringify(items),/测试正文|测试草稿|hidden/);
  assert.equal((await api(base,other,path+'/mail/'+id)).response.status,404);
  const value=(await api(base,cookie,path+'/mail/'+id)).body;
  assert.equal(value.content,'测试正文');assert.equal(value.secret,undefined);
  for(let i=0;i<201;i++)repo.insert('messages',{subject:'unrelated'});
  const page=(await search('测试正文','mail')).body;
  assert.deepEqual(page.items,[]);assert.ok(page.next);
  assert.equal((await search('测试正文','mail',page.next)).body.items[0].id,id);
  await api(base,cookie,'/api/mails/'+id,'DELETE');
  assert.equal((await api(base,cookie,path+'/mail/'+id)).response.status,404);
  assert.deepEqual((await search('测试正文','mail',page.next)).body.items,[]);
}));

test('local junk filters existing mail, suppresses retries and restores without deletion',()=>withHttp(async({base,__storage,__auth,pushTenantNotifications,retryTenantNotifications})=>{
  user(__storage,'filter');user(__storage,'neighbor');
  const repo=new UserRepository(__storage,'filter'),cookie=sessionCookie(__auth,'filter');
  const path='/api/v1/junk-rules';
  const put=body=>api(base,cookie,path,'PUT',body);
  const get=async path=>(await api(base,cookie,path)).body;
  const add=(sender,subject,direction='received')=>{
    const value={sender,subject,direction,receivedAt:new Date().toISOString(),content:'body'};
    return {...value,id:repo.insert('messages',value)};
  };
  const mail=add('News <ads@promo.test>','验证码 123456');
  add('vip@promo.test','Discount');add('a@example.test','DISCOUNT');add('x@sub.promo.test','keep');
  add('blocked@example.test','hello');add('ads@promo.test','Discount','sent');
  repo.insert('channels',{type:'telegram',enabled:true,config:{token:'t',chatId:'1'}},{type:'telegram'});
  let sent=0;
  const sendFn=async()=>{sent++;throw Error('offline');};
  await pushTenantNotifications([{userId:'filter',mail}],{sendFn});
  const meta=()=>JSON.parse(__storage.db.prepare('SELECT status FROM notification_deliveries WHERE message_id=?').get(mail.id).status);
  const retry=meta().nextRetryAt+1;
  const data={revision:0,allowed:['vip@promo.test'],senders:['blocked@example.test'],domains:['PROMO.test'],subjects:['Discount']};
  assert.equal((await put({...data,domains:['*.test']})).response.status,400);
  const saved=(await put(data)).body;
  assert.equal((await put(data)).response.status,409);
  assert.deepEqual((await api(base,sessionCookie(__auth,'neighbor'),path)).body.domains,[]);
  const inbox=await get('/api/mails?direction=received');
  assert.equal(inbox.facets['垃圾邮件'],3);assert.equal(inbox.facets['全部'],2);
  assert.deepEqual(inbox.mails.map(m=>m.sender).sort(),['vip@promo.test','x@sub.promo.test']);
  assert.equal((await get('/api/mails?direction=sent')).mails.length,1);
  const junk=await get('/api/mails?category='+encodeURIComponent('垃圾邮件'));
  assert.equal(junk.mails.length,3);
  const preview=await api(base,cookie,'/api/v1/notification-rules/preview','POST',{policy:{rules:[]},mailId:mail.id});
  assert.equal(preview.body.junkReason,'发件域名');
  assert.equal(preview.body.outcomes[0].state,'local_junk');
  assert.equal(junk.mails.find(m=>m.id===mail.id).junkReason,'发件域名');
  assert.equal((await get('/api/v1/codes')).items.length,0);
  await retryTenantNotifications({now:retry,sendFn});
  assert.equal(meta().skippedReason,'local_junk');assert.equal(sent,1);
  await put({...saved,domains:[]});
  assert.equal((await get('/api/v1/codes')).items[0].id,mail.id);
  await retryTenantNotifications({now:retry+100000,sendFn});assert.equal(sent,1);
}));

test('FTS5 skips unchanged nonmatches, validates ciphertext and isolates tenants',t=>withHttp(async({base,__storage,__auth})=>{
  user(__storage,'reader');user(__storage,'another');
  const repo=new UserRepository(__storage,'reader');
  const id=repo.insert('messages',{subject:'target',content:'needlealpha NEEDLEbeta 验证码 "中英" 😃OK'});
  for(let i=0;i<95;i++)repo.insert('messages',{subject:'other'+i,content:'ordinary text'});
  const cookie=sessionCookie(__auth,'reader'),other=sessionCookie(__auth,'another');
  const decrypt=t.mock.method(__storage,'decrypt');
  const search=async(q,c=cookie)=>{
    decrypt.mock.resetCalls();
    const {body,response}=await api(base,c,'/api/v1/search','POST',{scope:'mail',q});
    assert.equal(response.status,200);
    return {ids:body.items.map(x=>x.id),calls:decrypt.mock.callCount()};
  };
  const cold=await search('needlealpha'),warm=await search('needlebeta');
  assert.deepEqual(cold.ids,[id]);assert.deepEqual(warm.ids,[id]);
  t.diagnostic('96 messages: cold decrypts='+cold.calls+', warm decrypts='+warm.calls);
  assert.ok(cold.calls>=96);assert.ok(warm.calls<=2);
  for(const q of ['验证码','验证','"中英"','😃ok','NEEDLE'])assert.deepEqual((await search(q)).ids,[id]);
  assert.deepEqual((await search('NEAR(a b) OR *')).ids,[]);
  repo.update('messages',id,{subject:'edited',content:'freshphrase'});
  assert.deepEqual((await search('freshphrase')).ids,[id]);
  assert.deepEqual((await search('needlebeta')).ids,[]);
  assert.deepEqual((await search('freshphrase',other)).ids,[]);
  assert.deepEqual((await search('freshphrase')).ids,[id]);
  repo.delete('messages',id);
  assert.deepEqual((await search('freshphrase')).ids,[]);
  assert.equal(__storage.db.prepare("SELECT count(*) n FROM sqlite_master WHERE name LIKE 'grams%'").get().n,0);
}));
test('FTS filter fails open for unavailable builds, short terms, unindexed rows and idle expiry',async()=>{
  const {createIndex}=require('../mail-search-index');
  const unavailable=createIndex({Database:class {constructor(){throw Error('unavailable');}}});
  assert.equal(unavailable.begin('a','needle'),null);
  const cache=createIndex({maxRows:1,idleMs:10});
  try{
    const a={id:'a',payload:'cipher1'},b={id:'b',payload:'cipher2'};
    assert.equal(cache.begin('a','短词'),null);
    const initial=cache.begin('a','xyz');
    initial.remember(a,['abc']);initial.remember(b,['xyz']);
    const filter=cache.begin('a','xyz');
    assert.equal(filter.miss(a),true);assert.equal(filter.miss(b),false);
    assert.equal(filter.miss({...a,payload:'changed'}),false);
    await new Promise(resolve=>setTimeout(resolve,30));
    assert.equal(filter.miss(a),false);
    assert.equal(cache.begin('a','xyz').miss(a),false);
  }finally{cache.close();}
});

test('tenant projections skip unrelated encrypted rows and retain request-local mail edits',()=>withHttp(async({base,__storage,__auth})=>{
  user(__storage,'lazy');
  const cookie=sessionCookie(__auth,'lazy'),repo=new UserRepository(__storage,'lazy');
  const id=repo.insert('messages',{subject:'first'});
  const ciphertext=__storage.db.prepare('SELECT payload FROM mail_messages WHERE id=?').get(id).payload;
  const decrypt=__storage.decrypt.bind(__storage);
  let hits=0;
  __storage.decrypt=value=>{if(value===ciphertext)hits++;return decrypt(value);};
  for(const url of ['/api/accounts','/api/v1/notifications','/api/v1/notification-rules']){
    assert.equal((await api(base,cookie,url)).response.status,200);
  }
  assert.equal(hits,0);
  const {loadTenantState}=require('../tenant-state');
  const state=loadTenantState(__storage,'lazy');
  assert.equal(hits,0);
  state.mails.push({subject:'unsaved'});
  assert.equal(state.mails.length,2);
  assert.equal(hits,1);
  assert.equal(loadTenantState(__storage,'lazy').mails.length,1);
  assert.equal(hits,2);
}));

test('mail paging agrees with full projection and refreshes on edits, rules and tenant change',()=>withHttp(async({base,__storage,__auth})=>{
  const {loadTenantState}=require('../tenant-state'),{queryMails}=require('../mail-utils');
  user(__storage,'pages');user(__storage,'otherpages');
  const a=sessionCookie(__auth,'pages'),b=sessionCookie(__auth,'otherpages');
  const repo=new UserRepository(__storage,'pages'),foreign=new UserRepository(__storage,'otherpages');
  const insert=(i,r=repo)=>r.insert('messages',{subject:'item'+i,content:'body '+i,account:'a@example.test',sender:'news@example.test',
    code:i===3?'123456':'',direction:i===4?'sent':'received',isPinned:i===1,isRead:i===2,isStarred:i%2===0,
    receivedAt:new Date(1700000000000+Math.floor(i/2)*1000).toISOString()});
  const ids=[1,2,3,4,5,6,7].map(i=>insert(i));
  const other=insert(10,foreign);
  async function check(query){
    const state=loadTenantState(__storage,'pages');
    const filtered=state.mails.filter(m=>(!query.unread||!m.isRead)&&(!query.starred||m.isStarred));
    const expected=queryMails(filtered,query,state.rules,require('../junk-rules').matcher(__storage,'pages'));
    const {response,body}=await api(base,a,'/api/mails?'+new URLSearchParams(query));
    assert.equal(response.status,200);
    for(const k of ['mails','pagination','facets'])assert.deepEqual(body[k],JSON.parse(JSON.stringify(expected[k])));
  }
  for(const query of [{pageSize:2},{direction:'received',page:2,pageSize:2},{starred:true},{unread:true},{hasCode:true},{direction:'sent'},{from:'news'},{q:'body 3'},{account:'example'},{dateFrom:'2023-11-14'}])await check(query);
  assert.deepEqual((await api(base,b,'/api/mails')).body.mails.map(m=>m.id),[other]);
  await check({pageSize:2});
  repo.update('messages',ids[0],{subject:'changed',isRead:true,receivedAt:new Date().toISOString()});
  await check({unread:true});
  insert(9);repo.delete('messages',ids[2]);await check({pageSize:3});
  repo.insert('rules',{type:'sender',value:'news@example.test',category:'社交'});
  await check({category:'社交'});
  await api(base,a,'/api/v1/junk-rules','PUT',{revision:0,domains:['example.test'],subjects:[],senders:[],allowed:[]});
  await check({category:'垃圾邮件'});await check({direction:'received'});
}));

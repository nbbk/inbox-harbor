"use strict";
/* Offline write-retry queue (item 31).
 * Idempotency contract: only operations whose replay is a no-op or a safe
 * conflict are queued — mail state/category/batch-state (set-to-value),
 * mail/draft/reminder/share/invitation/channel deletes (second delete is
 * 404, treated as done), account organize, and revision-guarded settings
 * PUTs (replay after a lost response yields 409, treated as done).
 * Never queued: sending/scheduling mail, creating accounts/invitations/
 * share links, fetch/sync triggers, anything under /api/auth/, and any
 * body carrying password/token/code/secret fields (never persisted). */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.IH_WRITE_QUEUE = api;
})(typeof self !== "undefined" ? self : this, function () {
  const MAX_ENTRIES = 50;
  const MAX_AGE_MS = 24 * 60 * 60 * 1000;
  const SENSITIVE = /password|token|secret|otp|recovery|credential|api[_-]?key/i;
  function queueable(method, url, body) {
    const verb = String(method || "GET").toUpperCase();
    const path = String(url || "").split("?")[0];
    if (!["POST", "PUT", "PATCH", "DELETE"].includes(verb)) return false;
    if (path.startsWith("/api/auth/") && !/^\/api\/auth\/invitations\/[^/]+$/.test(path)) return false;
    if (body && SENSITIVE.test(String(body))) return false;
    if (verb === "PATCH" && /^\/api\/mails\/[^/]+\/(state|category)$/.test(path)) return true;
    if (verb === "POST" && path === "/api/mails/batch-state") return true;
    if (verb === "DELETE" && /^\/(api\/mails|api\/v1\/(drafts|reminders|share-links|notification-channels)|api\/auth\/invitations)\//.test(path)) return true;
    if (verb === "PUT" && (path === "/api/accounts/organize" || path.startsWith("/api/v1/"))) return true;
    return false;
  }
  function createQueue(storage, key, now = Date.now) {
    const load = () => {
      try {
        const rows = JSON.parse(storage.getItem(key) || "[]");
        return Array.isArray(rows) ? rows.filter((row) =>
          row && queueable(row.method, row.url, row.body) &&
          now() - row.queuedAt < MAX_AGE_MS) : [];
      } catch { return []; }
    };
    const save = (rows) => { try { storage.setItem(key, JSON.stringify(rows.slice(-MAX_ENTRIES))); } catch {} };
    return {
      list: load,
      enqueue(method, url, body) {
        if (!queueable(method, url, body)) return false;
        const rows = load();
        // Same target+verb: keep only the newest intent.
        const kept = rows.filter((row) => !(row.method === method && row.url === url));
        kept.push({ method, url, body: body || null, queuedAt: now(), attempts: 0 });
        save(kept);
        return true;
      },
      remove(entry) {
        save(load().filter((row) => !(row.method === entry.method && row.url === entry.url && row.queuedAt === entry.queuedAt)));
      },
      clear() { try { storage.removeItem(key); } catch {} },
    };
  }
  // Flush sequentially. send(entry) resolves {status}; network failure
  // rejects. 2xx/404/409 count as done (see contract above); other 4xx are
  // dropped as permanently rejected; 5xx/network stops the flush keeping
  // the remaining entries for the next reconnect.
  async function flush(queue, send) {
    let done = 0, dropped = 0;
    for (const entry of queue.list()) {
      let status;
      try { status = (await send(entry)).status; }
      catch { break; }
      if (status >= 500) break;
      queue.remove(entry);
      if (status < 300 || status === 404 || status === 409) done++;
      else dropped++;
    }
    return { done, dropped, remaining: queue.list().length };
  }
  return { queueable, createQueue, flush, MAX_ENTRIES, MAX_AGE_MS };
});

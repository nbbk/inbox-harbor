"use strict";
/* Static front-end assets with gzip + ETag revalidation (item 34).
 * Asset URLs are unversioned, so browsers must revalidate: ETag/304 keeps
 * repeat loads cheap without serving a stale harbor.js after an upgrade.
 * gzip bodies are cached per file version (mtime+size) in memory; the whole
 * public/ tree is well under 1 MB. */
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const crypto = require("node:crypto");

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};
const COMPRESSIBLE = new Set([".html", ".js", ".css", ".json", ".webmanifest", ".svg", ".txt"]);

function createStatic(root) {
  const cache = new Map();
  return function serve(req, res, next) {
    if (!["GET", "HEAD"].includes(req.method)) return next();
    let pathname;
    try { pathname = decodeURIComponent(new URL(req.url, "http://x").pathname); }
    catch { return next(); }
    if (pathname === "/") pathname = "/index.html";
    const file = path.resolve(root, "." + pathname);
    if (file !== root && !file.startsWith(root + path.sep)) return next();
    let stat;
    try { stat = fs.statSync(file); } catch { return next(); }
    if (!stat.isFile()) return next();
    const ext = path.extname(file).toLowerCase();
    const type = TYPES[ext];
    if (!type) return next();
    const key = file + "|" + stat.mtimeMs + "|" + stat.size;
    let entry = cache.get(key);
    if (!entry) {
      const body = fs.readFileSync(file);
      entry = {
        body,
        etag: '"' + crypto.createHash("sha256").update(body).digest("base64url").slice(0, 27) + '"',
        gzip: COMPRESSIBLE.has(ext) && body.length >= 1024 ? zlib.gzipSync(body, { level: 6 }) : null,
      };
      if (cache.size >= 32) cache.clear();
      cache.set(key, entry);
    }
    const noCache = ext === ".html" || pathname === "/sw.js";
    res.set({
      "Content-Type": type,
      "Cache-Control": noCache ? "no-cache" : "public, max-age=0, must-revalidate",
      ETag: entry.etag,
      Vary: "Accept-Encoding",
    });
    if (req.headers["if-none-match"] === entry.etag) return res.status(304).end();
    const useGzip = entry.gzip && /\bgzip\b/.test(req.headers["accept-encoding"] || "");
    const body = useGzip ? entry.gzip : entry.body;
    if (useGzip) res.set("Content-Encoding", "gzip");
    res.set("Content-Length", String(body.length));
    return req.method === "HEAD" ? res.end() : res.end(body);
  };
}
module.exports = { createStatic };

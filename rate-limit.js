"use strict";

// Provider rate-limit handling shared by the Gmail / Microsoft Graph / IMAP /
// SMTP paths. Providers signal throttling in three ways:
//   1. HTTP 429 (or a quota 403) with a Retry-After header (delta-seconds or
//      an HTTP-date) — Gmail and Graph both do this.
//   2. IMAP tagged NO/BAD responses whose text says when to retry, e.g.
//      "[UNAVAILABLE] Too many simultaneous connections. (Failure)".
//   3. SMTP 421/450/451/452 replies, sometimes with a wait hint in the text.
// Everything here only extracts a wait in seconds; scheduling/backoff policy
// lives in system-sync.js.

const MAX_RETRY_AFTER_SECONDS = 86400;

function clampSeconds(value) {
  if (!Number.isFinite(value)) return null;
  if (value < 0) return 0;
  return Math.min(MAX_RETRY_AFTER_SECONDS, Math.ceil(value));
}

// Parse a Retry-After header value: delta-seconds or HTTP-date (RFC 9110).
function parseRetryAfter(value, now = Date.now()) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) return clampSeconds(Number(text));
  const at = Date.parse(text);
  if (Number.isFinite(at)) return clampSeconds((at - now) / 1000);
  return null;
}

function headerValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") {
    try { return headers.get(name); } catch { return null; }
  }
  if (typeof headers === "object") {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === name) return Array.isArray(value) ? value[0] : value;
    }
  }
  return null;
}

function retryAfterFromHeaders(headers, now = Date.now()) {
  return parseRetryAfter(headerValue(headers, "retry-after"), now);
}

// Extract a wait hint from free-form provider text (IMAP responseText, SMTP
// reply, error message). Only explicit durations count; a bare "try again
// later" yields null so normal exponential backoff applies.
function retryAfterFromText(text) {
  if (typeof text !== "string" || !text) return null;
  const header = /retry[- ]after[:\s]+(\d+)\s*(?:s|sec|seconds?)?\b/i.exec(text);
  if (header) return clampSeconds(Number(header[1]));
  const wait = /(?:(?:try again|retry|back off|come back)(?:\s+\w+){0,3}?\s+(?:in|after)|wait)\s+(\d+)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\b/i.exec(text);
  if (wait) {
    const unit = wait[2].toLowerCase();
    const factor = unit.startsWith("h") ? 3600 : unit.startsWith("m") ? 60 : 1;
    return clampSeconds(Number(wait[1]) * factor);
  }
  return null;
}

const RATE_LIMIT_CODES = new Set([
  "rateLimitExceeded", "userRateLimitExceeded", "dailyLimitExceeded",
  "quotaExceeded", "ErrorThrottled", "ApplicationThrottled", "MailboxConcurrency",
]);

// Best-effort extraction from any thrown provider error. Returns seconds or
// null. Also reports whether the failure looks like throttling at all, so
// callers can label it even when no wait hint was supplied.
function retryAfterFromError(error, now = Date.now()) {
  if (!error || typeof error !== "object") return null;
  if (Number.isFinite(error.retryAfterSeconds)) return clampSeconds(error.retryAfterSeconds);
  const fromHeaders = retryAfterFromHeaders(error.headers, now) ??
    retryAfterFromHeaders(error.response?.headers, now);
  if (fromHeaders !== null) return fromHeaders;
  for (const text of [error.responseText, error.response, error.message]) {
    const parsed = retryAfterFromText(typeof text === "string" ? text : "");
    if (parsed !== null) return parsed;
  }
  return null;
}

function isRateLimitError(error) {
  if (!error || typeof error !== "object") return false;
  if (error.rateLimited === true || error.status === 429 || error.responseCode === 429) return true;
  if (RATE_LIMIT_CODES.has(error.code) || RATE_LIMIT_CODES.has(error.reason)) return true;
  // SMTP transient throttling replies.
  if ([421, 450, 451, 452].includes(error.responseCode)) return true;
  const text = `${error.responseText || ""} ${error.message || ""}`;
  return /rate limit|too many (?:requests|connections|simultaneous)|throttl|quota exceeded|\[UNAVAILABLE\]/i.test(text);
}

// Attach parsed throttling metadata to an error being rethrown, preserving
// the original status/reason so upper layers can schedule around it.
function annotateRateLimit(error, { status, headers, now = Date.now(), rateLimited } = {}) {
  if (status !== undefined && error.status === undefined) error.status = status;
  const seconds = retryAfterFromHeaders(headers, now) ?? retryAfterFromError(error, now);
  if (seconds !== null) error.retryAfterSeconds = seconds;
  if (rateLimited === true || isRateLimitError(error)) error.rateLimited = true;
  return error;
}

// Equal jitter in [0.75, 1.0] of the nominal delay: spreads retries from
// many accounts without ever retrying later than the computed backoff cap.
function jitterSeconds(base, random = Math.random) {
  const seconds = Math.max(0, Number(base) || 0);
  const roll = Math.min(1, Math.max(0, Number(random()) || 0));
  return Math.max(1, Math.ceil(seconds * (0.75 + 0.25 * roll)));
}

module.exports = {
  MAX_RETRY_AFTER_SECONDS,
  parseRetryAfter,
  retryAfterFromHeaders,
  retryAfterFromText,
  retryAfterFromError,
  isRateLimitError,
  annotateRateLimit,
  jitterSeconds,
};

"use strict";
const { randomUUID } = require("node:crypto");

// Outgoing mail normalization + RFC 5322 / MIME construction shared by the
// SMTP (nodemailer), Gmail (raw MIME) and Microsoft Graph (JSON) send paths.
// Recipients: to/cc/bcc each accept a comma/semicolon separated string or an
// array of addresses. Attachments travel as base64 in JSON so drafts and
// scheduled mail can persist them encrypted alongside the message.

const MAX_RECIPIENTS = 50;
const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const MAX_ATTACHMENTS_TOTAL_BYTES = 10 * 1024 * 1024;
const ADDRESS = /^[^@\s,;<>:"()\[\]\\]+@[^@\s,;<>:"()\[\]\\]+\.[^@\s,;<>:"()\[\]\\]+$/;

class OutgoingError extends Error {
  constructor(message) { super(message); this.status = 400; }
}

function parseRecipients(input, field = "收件人") {
  if (input === undefined || input === null || input === "") return [];
  const parts = Array.isArray(input) ? input : String(input).split(/[,;，；]/);
  const seen = new Set(), out = [];
  for (const part of parts) {
    const address = String(part ?? "").trim();
    if (!address) continue;
    if (address.length > 254 || !ADDRESS.test(address))
      throw new OutgoingError(`${field}地址无效：${address.slice(0, 80)}`);
    const key = address.toLowerCase();
    if (!seen.has(key)) { seen.add(key); out.push(address); }
  }
  return out;
}

function sanitizeFilename(name) {
  const base = String(name || "attachment").split(/[\\/]/).pop()
    .replace(/[\x00-\x1f\x7f"]/g, "").trim().slice(0, 200);
  return base || "attachment";
}

function normalizeAttachments(input) {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input) || input.length > MAX_ATTACHMENTS)
    throw new OutgoingError(`附件最多 ${MAX_ATTACHMENTS} 个`);
  let total = 0;
  return input.map((item) => {
    if (!item || typeof item !== "object") throw new OutgoingError("附件格式无效");
    const filename = sanitizeFilename(item.filename ?? item.name);
    const contentType = String(item.contentType || item.mimeType || "application/octet-stream").trim().toLowerCase();
    if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(contentType))
      throw new OutgoingError("附件类型无效");
    const encoded = item.contentBase64 ?? item.content;
    if (typeof encoded !== "string" || !encoded || encoded.length % 4 === 1 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded.replace(/\s/g, "")))
      throw new OutgoingError(`附件「${filename}」内容无效`);
    const content = Buffer.from(encoded, "base64");
    if (!content.length || content.length > MAX_ATTACHMENT_BYTES)
      throw new OutgoingError(`附件「${filename}」须在 1 字节到 8 MiB 之间`);
    total += content.length;
    if (total > MAX_ATTACHMENTS_TOTAL_BYTES)
      throw new OutgoingError("附件总大小不能超过 10 MiB");
    return { filename, contentType, size: content.length, content, contentBase64: content.toString("base64") };
  });
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (ch) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

// Plain text -> minimal HTML alternative (escaped, line breaks preserved).
function htmlFromText(text) {
  const paragraphs = String(text || "").split(/\r?\n\r?\n/);
  return paragraphs.map((p) => `<p>${escapeHtml(p).replace(/\r?\n/g, "<br>")}</p>`).join("\n");
}

// HTML -> plain text fallback when only an HTML body was supplied.
function textFromHtml(html) {
  return String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p\s*>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&amp;/gi, "&")
    .replace(/\n{3,}/g, "\n\n").trim();
}

// Validate + normalize a compose payload. `body` is the plain-text part;
// `htmlBody`/`html` is the HTML part. When only one is given the other is
// derived so every send carries both formats.
function normalizeOutgoing(input = {}) {
  const to = parseRecipients(input.to, "收件人");
  const cc = parseRecipients(input.cc, "抄送");
  const bcc = parseRecipients(input.bcc, "密送");
  if (!to.length) throw new OutgoingError("请填写有效收件人");
  if (to.length + cc.length + bcc.length > MAX_RECIPIENTS)
    throw new OutgoingError(`收件人、抄送与密送合计最多 ${MAX_RECIPIENTS} 个地址`);
  const subject = String(input.subject || "").trim();
  if (!subject || subject.length > 200 || /[\r\n\0]/.test(subject))
    throw new OutgoingError("主题必填且最多 200 字");
  let text = typeof input.body === "string" ? input.body.trim() : "";
  let html = typeof (input.htmlBody ?? input.html) === "string" ? String(input.htmlBody ?? input.html).trim() : "";
  if (text.length > 100000 || html.length > 200000)
    throw new OutgoingError("正文过长（纯文本最多 100000 字，HTML 最多 200000 字）");
  if (!text && html) text = textFromHtml(html);
  if (!text) throw new OutgoingError("请填写正文");
  if (!html) html = htmlFromText(text);
  const mode = input.mode === "reply" || input.mode === "forward" ? input.mode : "new";
  return {
    to, cc, bcc, subject, text, html, mode,
    attachments: normalizeAttachments(input.attachments),
    parentMailId: typeof input.parentMailId === "string" ? input.parentMailId : undefined,
    forwardOfMailId: typeof input.forwardOfMailId === "string" ? input.forwardOfMailId : undefined,
  };
}

// Serializable form for drafts / scheduled mail (attachments keep base64).
function outgoingToStored(message) {
  return {
    to: message.to.join(", "), cc: message.cc.join(", "), bcc: message.bcc.join(", "),
    subject: message.subject, body: message.text, htmlBody: message.html,
    mode: message.mode, parentMailId: message.parentMailId,
    forwardOfMailId: message.forwardOfMailId,
    attachments: message.attachments.map(({ filename, contentType, contentBase64 }) =>
      ({ filename, contentType, contentBase64 })),
  };
}

const MESSAGE_ID = /^<[^<>\s@]{1,240}@[^<>\s@]{1,240}>$/;
function validMessageId(value) {
  return typeof value === "string" && MESSAGE_ID.test(value.trim()) ? value.trim() : null;
}

// Thread headers for a reply: In-Reply-To is the parent's Message-ID and
// References is the parent's chain plus the parent itself (RFC 5322 §3.6.4).
function threadHeaders(parent) {
  const parentId = validMessageId(parent?.messageId);
  if (!parentId) return {};
  const chain = [...(Array.isArray(parent.references) ? parent.references : []),
    validMessageId(parent.inReplyTo)].filter(Boolean);
  const references = [...new Set([...chain.map(validMessageId).filter(Boolean), parentId])].slice(-20);
  return { inReplyTo: parentId, references };
}

function newMessageId(fromAddress) {
  const domain = String(fromAddress || "").split("@")[1] || "inboxharbor.local";
  return `<${randomUUID()}@${domain}>`;
}

function encodeHeaderWord(value) {
  const text = String(value);
  return /^[\x20-\x7e]*$/.test(text) ? text
    : `=?UTF-8?B?${Buffer.from(text).toString("base64")}?=`;
}

function wrapBase64(buffer) {
  return buffer.toString("base64").replace(/.{1,76}/g, "$&\r\n").trimEnd();
}

function boundary() {
  return `----=_InboxHarbor_${randomUUID().replace(/-/g, "")}`;
}

// Build a complete RFC 5322 message: multipart/mixed wrapping
// multipart/alternative (text + html) plus attachment parts. Bcc is only
// emitted when includeBcc is set (Gmail raw API, which strips it before
// delivery); SMTP envelope recipients carry bcc instead.
function buildMime({ from, to, cc = [], bcc = [], subject, text, html, attachments = [],
  inReplyTo, references = [], messageId, date = new Date(), includeBcc = false }) {
  const alt = boundary();
  const lines = [
    `From: ${from}`,
    `To: ${to.join(", ")}`,
  ];
  if (cc.length) lines.push(`Cc: ${cc.join(", ")}`);
  if (includeBcc && bcc.length) lines.push(`Bcc: ${bcc.join(", ")}`);
  lines.push(`Subject: ${encodeHeaderWord(subject)}`);
  lines.push(`Date: ${date.toUTCString()}`);
  if (messageId) lines.push(`Message-ID: ${messageId}`);
  if (inReplyTo) lines.push(`In-Reply-To: ${inReplyTo}`);
  if (references.length) lines.push(`References: ${references.join(" ")}`);
  lines.push("MIME-Version: 1.0");

  const alternative = [
    `--${alt}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(Buffer.from(text || "", "utf8")),
    `--${alt}`,
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(Buffer.from(html || htmlFromText(text || ""), "utf8")),
    `--${alt}--`,
  ].join("\r\n");

  if (!attachments.length) {
    lines.push(`Content-Type: multipart/alternative; boundary="${alt}"`, "", alternative);
    return lines.join("\r\n");
  }
  const mixed = boundary();
  lines.push(`Content-Type: multipart/mixed; boundary="${mixed}"`, "");
  lines.push(`--${mixed}`, `Content-Type: multipart/alternative; boundary="${alt}"`, "", alternative);
  for (const file of attachments) {
    const name = encodeHeaderWord(file.filename);
    lines.push(
      `--${mixed}`,
      `Content-Type: ${file.contentType}; name="${name}"`,
      "Content-Transfer-Encoding: base64",
      `Content-Disposition: attachment; filename="${name}"`,
      "",
      wrapBase64(file.content),
    );
  }
  lines.push(`--${mixed}--`);
  return lines.join("\r\n");
}

module.exports = {
  OutgoingError, parseRecipients, normalizeAttachments, normalizeOutgoing,
  outgoingToStored, threadHeaders, newMessageId, validMessageId,
  htmlFromText, textFromHtml, escapeHtml, buildMime, sanitizeFilename,
  MAX_RECIPIENTS, MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_TOTAL_BYTES,
};

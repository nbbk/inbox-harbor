"use strict";
/* Plain-text mail body linkification, shared by the server (shared-mail page
 * HTML) and the front end (reading pane / thread / standalone reader DOM).
 * One tokenizer feeds both renderers so the two never drift apart.
 *
 * Recognised forms: angle autolinks <https://…>, <mailto:…>, <name@host>,
 * bare http(s):// and mailto: URLs, www. hosts, bare e-mail addresses and
 * Markdown [label](url). Only http/https/mailto become links; anything else
 * (javascript:, data:, …) stays literal text. Callers must still treat text
 * tokens as text: the HTML renderer escapes them, the front end builds DOM
 * text nodes — user content is never spliced into innerHTML. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.IH_MAIL_TEXT = api;
})(typeof self !== "undefined" ? self : this, function () {
  const EMAIL = "[A-Za-z0-9._%+-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\\.[A-Za-z]{2,}";
  // Alternation order matters at a shared start position: Markdown and angle
  // autolinks begin earlier than the bare URL inside them, so they win.
  // A bare URL ends at CJK text/punctuation and full-width symbols: Chinese
  // mail often glues them straight onto the address with no space, while a
  // real non-ASCII path arrives percent-encoded or inside <> / Markdown,
  // which keep their full contents.
  const BARE_STOP = "\\s<>\"'`\\u00b7\\u2013\\u2014\\u2018-\\u201f\\u2026" +
    "\\u3001-\\u303f\\u3040-\\u30ff\\u3400-\\u9fff\\uac00-\\ud7af\\ud800-\\udfff\\uf900-\\ufaff" +
    "\\uff01-\\uff0f\\uff1a-\\uff20\\uff3b-\\uff40\\uff5b-\\uff65";
  const PATTERN = new RegExp(
    "(!?)\\[([^\\]\\n]{1,300})\\]\\(\\s*(?:<([^<>\\s]+)>|((?:[^\\s()]|\\([^\\s()]*\\))+?)(?:\\s+\"[^\"\\n]*\")?)\\s*\\)" +
    "|<((?:https?:\\/\\/|mailto:)[^\\s<>]+)>" +
    "|\\[((?:https?:\\/\\/|mailto:)[^\\s\\[\\]<>]+)\\]" +
    "|<(" + EMAIL + ")>" +
    "|((?:https?:\\/\\/|mailto:)[^" + BARE_STOP + "]+)" +
    "|\\b(www\\.[^" + BARE_STOP + "]+)" +
    "|\\b(" + EMAIL + ")",
    "gi"
  );
  // Sentence punctuation that plain-text mail commonly glues onto a bare URL.
  const TRAILING = new Set([...".,;:!?#*'\"。、，；：？！…·」』】》〉”’"]);
  const CLOSERS = { ")": "(", "]": "[", "}": "{" };

  function trimBare(raw) {
    let end = raw.length;
    for (;;) {
      while (end > 0 && TRAILING.has(raw[end - 1])) end--;
      const last = raw[end - 1];
      if (!CLOSERS[last]) break;
      const slice = raw.slice(0, end);
      const opens = slice.split(CLOSERS[last]).length - 1;
      const closes = slice.split(last).length - 1;
      if (closes <= opens) break;
      end--;
    }
    return raw.slice(0, end);
  }

  const EMAIL_RE = new RegExp("^" + EMAIL + "$");
  function validHref(href) {
    if (/[\s<>"'`\\]/.test(href) || /[\u0000-\u001f\u007f]/.test(href)) return false;
    if (/^mailto:/i.test(href)) {
      const rest = href.slice(7);
      const address = rest.split("?")[0];
      return EMAIL_RE.test(address);
    }
    if (!/^https?:\/\//i.test(href)) return false;
    let url;
    try { url = new URL(href); } catch { return false; }
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const host = url.hostname;
    if (host.startsWith("[")) return host.endsWith("]") && host.length > 2;
    return /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/i.test(host);
  }

  function displayFor(href) {
    // <mailto:name@host> reads as the address itself, not as raw markup.
    if (/^mailto:/i.test(href)) return href.slice(7).split("?")[0];
    return href;
  }

  /* Returns [{type:"text",text} | {type:"link",href,text}]. Concatenating the
   * text of every token reproduces the input minus link markup characters
   * (angle brackets, Markdown syntax, a mailto: prefix). */
  function tokenizeMailText(input) {
    const source = String(input ?? "");
    const tokens = [];
    let cursor = 0;
    const pushText = (text) => {
      if (!text) return;
      const last = tokens[tokens.length - 1];
      if (last && last.type === "text") last.text += text;
      else tokens.push({ type: "text", text });
    };
    PATTERN.lastIndex = 0;
    let match;
    while ((match = PATTERN.exec(source)) !== null) {
      const [whole, bang, label, mdAngle, mdBare, angle, bracketed, angleEmail, bare, www, email] = match;
      const start = match.index;
      let consumed = whole.length;
      let link = null;
      if (label !== undefined) {
        const href = mdAngle || mdBare;
        if (!bang && label.trim() && validHref(href)) link = { href, text: label };
      } else if (angle !== undefined || bracketed !== undefined) {
        // Angle autolinks, plus the "label [https://…]" form mailparser
        // produces for HTML-only IMAP mail.
        const href = angle ?? bracketed;
        if (validHref(href)) link = { href, text: displayFor(href) };
      } else if (angleEmail !== undefined) {
        link = { href: "mailto:" + angleEmail, text: angleEmail };
      } else if (bare !== undefined || www !== undefined) {
        const trimmed = trimBare(bare || www);
        const href = www !== undefined ? "https://" + trimmed : trimmed;
        if (trimmed && validHref(href)) {
          link = { href, text: displayFor(trimmed) };
          consumed = trimmed.length;
        }
      } else if (email !== undefined) {
        link = { href: "mailto:" + email, text: email };
      }
      if (!link) {
        // Not a link (dangerous scheme, image syntax, malformed host):
        // keep the literal characters and move past them so an inner bare
        // URL is not linkified out of context.
        pushText(source.slice(cursor, start + whole.length));
        cursor = start + whole.length;
        continue;
      }
      pushText(source.slice(cursor, start));
      tokens.push({ type: "link", href: link.href, text: link.text });
      cursor = start + consumed;
      // Re-scan any trimmed trailing punctuation as ordinary text.
      PATTERN.lastIndex = cursor;
    }
    pushText(source.slice(cursor));
    return tokens;
  }

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  function renderMailTextHtml(input) {
    return tokenizeMailText(input).map((token) => token.type === "link"
      ? `<a href="${escapeHtml(token.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(token.text)}</a>`
      : escapeHtml(token.text)).join("");
  }

  return { tokenizeMailText, renderMailTextHtml, validHref };
});

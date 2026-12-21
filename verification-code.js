"use strict";

// Verification-code extraction is deliberately conservative: a bare number in
// a mail is far more often a year, date, amount, order number or phone tail
// than a code. A candidate is only accepted with strong context — a code
// keyword next to it, or a standalone code line in a mail whose subject/body
// is about verification. There is no "any 4-8 digit number" fallback.
//
// Keywords cover the common verification / one-time-password phrasings in
// Chinese (simplified and traditional), English, Japanese, Korean, Russian,
// Spanish, French, German, Portuguese, Italian, Arabic, Thai, Vietnamese,
// Indonesian, Hindi, Turkish, Dutch and Polish. Generic words such as
// "código" or "Code" are only accepted bound to a verification meaning
// (a full phrase, or a possessive such as "tu código" / "Ihr Code"), never
// on their own, so promo and order codes stay unrecognised.

const KEYWORDS = [
  // Chinese (simplified)
  "验证码", "校验码", "动态码", "安全码", "安全代码", "验证代码", "登录码",
  "一次性密码", "一次性验证码",
  // Chinese (traditional)
  "驗證碼", "校驗碼", "動態碼", "安全碼", "驗證代碼", "登入碼", "一次性密碼",
  // English
  "\\botp\\b", "\\bpin\\b", "verification code", "security code", "login code",
  "sign[ -]in code", "one[ -]time (?:passcode|password|code)", "passcode",
  "your (?:\\w+ )?code",
  // Japanese
  "認証コード", "確認コード", "セキュリティコード", "ワンタイムパスワード",
  "ワンタイムコード", "認証番号", "確認番号",
  // Korean
  "인증\\s*코드", "인증번호", "확인\\s*코드", "보안\\s*코드", "일회용\\s*비밀번호",
  // Russian
  "код подтверждения", "код проверки", "код безопасности", "код входа",
  "одноразовый пароль", "ваш код",
  // Spanish
  "código de verificación", "código de confirmación", "código de seguridad",
  "código de inicio de sesión", "clave de verificación",
  "contraseña de un solo uso", "tu código", "su código",
  // French
  "code de vérification", "code de confirmation", "code de sécurité",
  "code de connexion", "mot de passe à usage unique", "votre code",
  // German
  "bestätigungscode", "verifizierungscode", "sicherheitscode", "anmeldecode",
  "einmalpasswort", "ihr code", "dein code",
  // Portuguese
  "código de verificação", "código de confirmação", "código de segurança",
  "senha de uso único", "seu código",
  // Italian
  "codice di verifica", "codice di conferma", "codice di sicurezza",
  "password monouso", "il tuo codice",
  // Arabic
  "رمز التحقق", "رمز التأكيد", "رمز الأمان", "رمز تسجيل الدخول",
  "كلمة المرور لمرة واحدة",
  // Thai
  "รหัสยืนยัน", "รหัสความปลอดภัย", "รหัสเข้าสู่ระบบ", "รหัสผ่านครั้งเดียว",
  // Vietnamese
  "mã xác thực", "mã xác minh", "mã bảo mật", "mã đăng nhập",
  "mật khẩu một lần",
  // Indonesian
  "kode verifikasi", "kode konfirmasi", "kode keamanan", "kode masuk",
  "kata sandi sekali pakai",
  // Hindi
  "सत्यापन कोड", "सुरक्षा कोड", "वन-टाइम पासवर्ड",
  // Turkish
  "doğrulama kodu", "onay kodu", "güvenlik kodu", "tek kullanımlık şifre",
  // Dutch
  "verificatiecode", "bevestigingscode", "beveiligingscode",
  "eenmalig wachtwoord",
  // Polish
  "kod weryfikacyjny", "kod potwierdzający", "kod bezpieczeństwa",
  "jednorazowe hasło",
  // Generic English "code" last, after every longer phrase.
  "\\bcode\\b",
];
const KEYWORD = "(?:" + KEYWORDS.join("|") + ")";
// A value must contain a digit; without the lookaheads the alphanumeric
// alternative would swallow a plain word between keyword and value
// ("tu código de verificación es 123456" matching "verificaci").
// Letter-prefixed forms (G-431945 from Google Voice / SMS relays) come
// first so the plain alphanumeric alternative cannot clip them.
const VALUE =
  "((?:[a-z]{1,3}-\\d{4,8}|\\d{3}[- ]\\d{3}|(?=[a-z0-9-]*\\d)[a-z0-9]{3,4}-[a-z0-9]{3,4}|(?=[a-z0-9]*\\d)[a-z0-9]{4,10}))";
// Words that may sit between a keyword and its value ("code for X is 123456",
// "验证码有效期5分钟，请输入123456" is handled by the standalone-line rule).
const FILLER = "(?:\\s*(?:is|为|是|如下|为以下|[:：=\\-]))?";
// Promo / coupon wording in the same languages; a code next to it is a
// discount code, not a verification code.
const PROMO =
  /(?:promo|coupon|discount|优惠|折扣|促销|優惠|折扣|promocional|promoción|promotion|réduction|gutschein|rabatt|descuento|desconto|sconto|скидк|промокод|쿠폰|クーポン|ส่วนลด|khuyến mãi|diskon)/i;

function clean(text) {
  return String(text || "")
    .replace(/https?:\/\/[^\s<>"']+/gi, " ")
    // Never lift a password value as a code. The label must be followed by
    // a separator (colon / equals / "is" and equivalents), so one-time
    // password phrases — "contraseña de un solo uso: 123456",
    // "一次性密码：123456" — keep their keyword intact; the lookbehinds
    // cover the languages where the one-time modifier precedes the noun.
    .replace(
      /(?<!一次性)(?<!one[ -]time )(?<!ワンタイム)(?<!일회용\s*)(?<!одноразовый )(?<!одноразового )(?:密码|密碼|口令|\bpassword\b|\bcontraseña\b|\bmot de passe\b|\bpasswort\b|\bsenha\b|\bparola\b|пароль|비밀번호|パスワード|รหัสผ่าน|mật khẩu|kata sandi|كلمة المرور|\bsecret\b|\btoken\b)\s*(?:[:：=]|\b(?:is|es|est|ist|é|è)\b|为|是)\s*[^\s]+/gi,
      " ",
    );
}

function validValue(value) {
  return (
    typeof value === "string" &&
    /^(?:[a-z]{1,3}-\d{4,8}|[a-z0-9]{4,10}|[a-z0-9]{3,4}[- ][a-z0-9]{3,4})$/i.test(value) &&
    /\d/.test(value) &&
    !/^[a-z]+$/i.test(value)
  );
}

// Reject candidates that are really part of a date, time, amount, phone
// number or copyright year, based on the characters around the match.
function looksLikeNonCode(text, start, end, value) {
  const before = text.slice(Math.max(0, start - 24), start);
  const after = text.slice(end, end + 16);
  // Glued to more digits / date-time separators: 2026-12-21, 12/21/2026,
  // 10:36, 1,234.56, +86 138..., order ids with dashes.
  if (/[\d/:.,+\-]$/.test(before) && !/[:：=]\s*$/.test(before)) {
    if (/[:：]\s*$/.test(before)) return false;
    return true;
  }
  if (/^[\d/:,]/.test(after)) return true;
  if (/^\.\d/.test(after)) return true; // decimal amount, not sentence end
  if (/^[-/]\d/.test(after)) return true;
  // Money: ¥1234 / $1234 / 1234元 / 1234.00
  if (/[¥￥$€£]\s*$/.test(before)) return true;
  if (/^\s*(?:元|美元|人民币|usd|cny|rmb)\b/i.test(after)) return true;
  // Copyright / year context: © 2026, 版权所有 2026, 2026年
  if (/(?:©|\(c\)|copyright|版权)/i.test(before)) return true;
  if (/^(?:19|20)\d{2}$/.test(value) && /^\s*(?:年|[-/.]\d|©)/.test(after)) return true;
  // Explicit non-code labels right before the number.
  if (/(?:订单号|订单编号|单号|金额|总计|合计|电话|手机|尾号|日期|时间|order\s*(?:no|number|#)?|amount|total|phone|tel)\s*[:：#]?\s*$/i.test(before))
    return true;
  return false;
}

function accept(text, match, value) {
  if (!validValue(value)) return "";
  const start = match.index + match[0].lastIndexOf(value);
  if (looksLikeNonCode(text, start, start + value.length, value)) return "";
  // Letter prefixes are sender formatting, not part of the code:
  // Google's "G-431945" is the code 431945.
  const prefixed = value.match(/^[a-z]{1,3}-(\d{4,8})$/i);
  return prefixed ? prefixed[1] : value;
}

function extractVerificationCode(subject, body) {
  const subjectText = clean(subject).slice(0, 500);
  const bodyText = clean(body).slice(0, 8192);
  const text = subjectText + "\n" + bodyText;

  // 1. Keyword directly before the value: 验证码：123456 / code is 123456.
  //    Allow a short filler phrase ("code for your account is ...") but no
  //    other digits in between, so dates/amounts elsewhere cannot bind.
  const direct = new RegExp(
    KEYWORD + "(?:[^\\d\\n]{0,24}?)" + FILLER + "[\\s:：=\\-]{0,4}" + VALUE + "(?![a-z0-9])",
    "gi",
  );
  for (const match of text.matchAll(direct)) {
    // Promo / coupon codes are not verification codes, whether the promo
    // wording sits before the keyword ("promo code 202612") or between the
    // keyword and the value ("code promo ABC123").
    const before = text.slice(Math.max(0, match.index - 12), match.index);
    const segment = match[0].slice(0, match[0].lastIndexOf(match[1]));
    if (PROMO.test(before) || PROMO.test(segment)) continue;
    const code = accept(text, match, match[1]);
    if (code) return code;
  }

  // 2. Value directly before the keyword: 123456 是您的验证码 /
  //    123456 is your verification code / 123456 es tu código de verificación.
  const reversed = new RegExp(
    "(?<![a-z0-9])" + VALUE +
      "\\s*(?:is\\s+your\\s+|是您的|是你的|为您的|es\\s+(?:tu|su)\\s+|est\\s+votre\\s+|ist\\s+(?:Ihr|dein)\\s+|é\\s+o\\s+seu\\s+|è\\s+il\\s+tuo\\s+|ваш\\s+|が|は|은\\s*|는\\s*|คือ\\s*|là\\s+|adalah\\s+|هو\\s+)?\\s*(?:[a-z][a-z0-9.-]*\\s+){0,2}" +
      KEYWORD,
    "gi",
  );
  for (const match of text.matchAll(reversed)) {
    const code = accept(text, match, match[1]);
    if (code) return code;
  }

  // 3. Standalone code line, only when the mail is about verification
  //    (keyword in subject or body). Promotional mail without a keyword
  //    never reaches here, so footer years stay unrecognised.
  const keywordRe = new RegExp(KEYWORD, "i");
  if (keywordRe.test(subjectText) || keywordRe.test(bodyText)) {
    for (const line of bodyText.split(/\r?\n/)) {
      const trimmed = line.trim();
      const match = trimmed.match(/^(\d{4,8}|[a-z]{1,3}-\d{4,8}|[a-z0-9]{3,4}[- ][a-z0-9]{3,4})$/i);
      if (!match) continue;
      // A lone year-like line is not a code unless it is 6+ digits.
      if (/^(?:19|20)\d{2}$/.test(match[1])) continue;
      if (validValue(match[1])) {
        const prefixed = match[1].match(/^[a-z]{1,3}-(\d{4,8})$/i);
        return prefixed ? prefixed[1] : match[1];
      }
    }
    // Subject carries the keyword and the body has one clear 6-digit
    // candidate that is not a date/amount/year.
    if (keywordRe.test(subjectText)) {
      const candidates = [...bodyText.matchAll(/(?<![\d/:.,+\-])(\d{6})(?![\d/:.,]|[-\/]\d)/g)]
        .map((m) => accept(bodyText, m, m[1]))
        .filter(Boolean);
      if (candidates.length === 1) return candidates[0];
    }
  }

  return "";
}

// Shared with mail classification so a multilingual verification mail is
// categorised the same way its code is extracted.
function hasVerificationKeyword(text) {
  return new RegExp(KEYWORD, "i").test(String(text || ""));
}

module.exports = { extractVerificationCode, hasVerificationKeyword };

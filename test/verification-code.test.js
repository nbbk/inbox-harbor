"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { extractVerificationCode: extract } = require("../verification-code");
const { describe } = require("../code-center");

test("footer years and promotional mail are not codes", () => {
  // Screenshot scenario: Google promo mail, footer "© 2026 Google LLC ...".
  assert.equal(
    extract("快在您的 Windows 上完成 Google 设置吧",
      "请花点时间在新设备上设置 Google 应用\n如果不想再收到此类电子邮件，请退订。\n© 2026 Google LLC 1600 Amphitheatre Parkway, Mountain View, CA 94043"),
    "",
  );
  assert.equal(extract("推广", "限时优惠，退订请点击\n© 2026 Example Inc."), "");
  assert.equal(extract("", "Copyright 2025-2026 Example. All rights reserved."), "");
});

test("dates, times, amounts, order numbers and phone tails are not codes", () => {
  assert.equal(extract("订单通知", "订单号 123456，金额 ¥2026.00，下单时间 2026-12-21 10:36"), "");
  assert.equal(extract("账单", "本期应还 1234.56 元，到期日 2026/01/15"), "");
  assert.equal(extract("通知", "您的手机尾号 1234 于 12月21日 10:36 登录"), "");
  assert.equal(extract("Invoice", "Invoice 123456 total $2026.00 due 2026-01-15"), "");
  assert.equal(extract("", "会议时间 2026年12月21日 14:30，会议室 1234"), "");
});

test("real codes with strong context are recognised", () => {
  assert.equal(extract("", "验证码为 A8Q19B，5分钟内有效"), "A8Q19B");
  assert.equal(extract("", "您的验证码是 123456，请勿泄露"), "123456");
  assert.equal(extract("", "123456 是您的验证码，10分钟内有效"), "123456");
  assert.equal(extract("", "Your login code is 012345. Expires in 45 seconds"), "012345");
  assert.equal(extract("", "Your one-time password is 042357"), "042357");
  assert.equal(extract("", "OTP 543210"), "543210");
  assert.equal(extract("Your verification code", "123456"), "123456");
  assert.equal(extract("验证码", "请使用以下验证码完成登录：\n654321\n有效期5分钟"), "654321");
  assert.equal(extract("", "验证码：123-456"), "123-456");
});

test("weak or misleading context does not produce a code", () => {
  assert.equal(extract("", "Security code reminder. Password: 123456"), "");
  assert.equal(extract("优惠", "promo code 202612 立享八折"), "");
  assert.equal(extract("", "invoice 123456"), "");
});

test("multilingual verification keywords are recognised", () => {
  const cases = [
    "您的驗證碼是 123456，請勿洩露", // traditional Chinese
    "一次性密码：123456",
    "一次性密碼：123456",
    "認証コードは 123456 です", // Japanese
    "ワンタイムパスワードは123456です",
    "인증 코드는 123456입니다", // Korean
    "일회용 비밀번호는 123456입니다",
    "Ваш код подтверждения: 123456", // Russian
    "одноразовый пароль: 123456",
    "Tu código de verificación es 123456", // Spanish
    "123456 es tu código de verificación",
    "contraseña de un solo uso: 123456",
    "Votre code de vérification est 123456", // French
    "mot de passe à usage unique : 123456",
    "Ihr Bestätigungscode lautet 123456", // German
    "Seu código de verificação é 123456", // Portuguese
    "Il tuo codice di verifica è 123456", // Italian
    "رمز التحقق الخاص بك هو 123456", // Arabic
    "รหัสยืนยันของคุณคือ 123456", // Thai
    "Mã xác thực của bạn là 123456", // Vietnamese
    "Kode verifikasi Anda adalah 123456", // Indonesian
    "आपका सत्यापन कोड 123456 है", // Hindi
    "Doğrulama kodunuz: 123456", // Turkish
    "Uw verificatiecode is 123456", // Dutch
    "Twój kod weryfikacyjny to 123456", // Polish
  ];
  for (const body of cases) assert.equal(extract("", body), "123456", body);
  // Standalone line under a multilingual subject keyword.
  assert.equal(extract("認証コード", "123456"), "123456");
  assert.equal(extract("Código de verificación", "123456"), "123456");
});

test("multilingual promo and password wording does not produce a code", () => {
  assert.equal(extract("", "código promocional: ABC123"), "");
  assert.equal(extract("", "code promo ABC123"), "");
  assert.equal(extract("", "Gutscheincode: ABC123"), "");
  assert.equal(extract("Promoción", "Usa el código 202612 con descuento\n© 2026 Example"), "");
  assert.equal(extract("", "Tu contraseña es 123456"), "");
  assert.equal(extract("", "Votre mot de passe est 123456"), "");
  assert.equal(extract("", "您的密碼是 123456"), "");
});

test("code center ignores legacy stored false positives", () => {
  const receivedAt = "2026-12-21T02:36:00.000Z";
  const promo = describe(
    { receivedAt, subject: "完成 Google 设置", sender: "Google <no-reply@google.com>",
      content: "请退订。\n© 2026 Google LLC", code: "2026" },
    "mail",
  );
  assert.equal(promo, null);
  const real = describe(
    { receivedAt, subject: "登录验证", sender: "A <notify@example.org>",
      content: "您的验证码是 123456，5分钟内有效", code: "2026" },
    "mail",
  );
  assert.equal(real.code, "123456");
});

test("letter-prefixed codes with brand between value and keyword", () => {
  assert.equal(
    extract("收到来自 22000 的新短信", "G-431945 是您的 Google 验证码。请勿与任何人分享此码。"),
    "431945",
  );
  assert.equal(extract("", "您的验证码是 G-431945"), "431945");
  assert.equal(extract("", "AB-123456 is your verification code"), "123456");
  assert.equal(extract("验证码", "G-431945"), "431945");
  // Prefixed order numbers without verification context stay unrecognised.
  assert.equal(extract("", "订单号：G-431945，金额 100 元"), "");
  assert.equal(extract("", "Your order G-431945 has shipped"), "");
});

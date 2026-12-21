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

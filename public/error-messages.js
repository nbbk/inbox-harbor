"use strict";
/* Shared server/front-end error catalog (item 26).
 * The server keeps returning its Chinese `message` for zh users and adds a
 * stable `code`; the front end renders the English text for the code so an
 * English UI never shows a raw Chinese server error. Classification is by
 * message pattern because the ~340 distinct server messages are raised from
 * many modules; exact wording stays available in Chinese, English shows the
 * category text. Unknown messages fall back to a per-status code. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.IH_ERRORS = api;
})(typeof self !== "undefined" ? self : this, function () {
  const MESSAGES = {
    OWNER_ONLY: ["仅站点所有者可执行此操作", "Only the site owner can do this."],
    FORBIDDEN: ["没有权限执行此操作", "You do not have permission to do this."],
    UNAUTHORIZED: ["请重新登录", "Please sign in again."],
    SESSION_CHANGED: ["登录账号已切换，请重新登录", "The signed-in account changed. Please sign in again."],
    RATE_LIMITED: ["请求过于频繁，请稍后重试", "Too many requests. Please try again later."],
    CONFLICT: ["内容已变化，请重新读取后再操作", "This changed elsewhere. Reload and try again."],
    NOT_FOUND: ["未找到该内容，可能已被删除", "Not found. It may have been deleted."],
    VALIDATION: ["请检查填写内容", "Please check the values you entered."],
    QUOTA: ["已达到配额上限", "Quota limit reached."],
    FEATURE_DISABLED: ["站点所有者已暂停此功能", "The site owner has paused this feature."],
    OAUTH_CONFIG: ["OAuth 连接器尚未配置完整", "The OAuth connector is not fully configured."],
    OAUTH_EXPIRED: ["授权已失效，请重新授权", "Authorization expired. Please authorize again."],
    SEND_UNCERTAIN: ["发信结果未确认，请先检查已发送邮件，勿重复发送", "Sending is unconfirmed. Check Sent mail before retrying."],
    BACKUP_INVALID: ["备份无效或已损坏", "The backup is invalid or corrupted."],
    PASSWORD_WRONG: ["密码错误", "Incorrect password."],
    TOTP_INVALID: ["动态码无效或已使用", "The one-time code is invalid or already used."],
    INVITE_INVALID: ["邀请无效、已过期或已使用", "The invitation is invalid, expired, or already used."],
    ACCOUNT_UNAVAILABLE: ["邮箱账户不可用，请检查后重试", "The mail account is unavailable. Check it and retry."],
    MAIL_UNAVAILABLE: ["邮件不可用，请刷新列表后重试", "The message is unavailable. Refresh and retry."],
    CHANNEL_INVALID: ["通知渠道配置无效", "The notification channel configuration is invalid."],
    URL_INVALID: ["地址无效或不被允许", "The address is invalid or not allowed."],
    LOGO_INVALID: ["Logo 图片无效", "The logo image is invalid."],
    LEGACY_DISABLED: ["此旧入口已停用", "This legacy endpoint is disabled."],
    BUSY: ["任务进行中，请稍后重试", "A task is in progress. Please try again later."],
    BAD_REQUEST: ["请求无效", "Invalid request."],
    SERVER_ERROR: ["操作失败，请稍后重试", "Something went wrong. Please try again later."],
    NETWORK: ["网络连接失败，请检查网络后重试", "Network connection failed. Check your connection and retry."],
    QUEUED_OFFLINE: ["当前离线，操作已暂存，联网后将自动重试", "You are offline. This change is queued and will retry automatically when you reconnect."],
  };
  // Ordered: first match wins. Patterns cover the server message families.
  const RULES = [
    [/仅.*Owner|只有 Owner|仅站点所有者|仅限 Owner/, "OWNER_ONLY"],
    [/跨站写操作|没有权限|不属于当前用户|管理员只能|不能删除 Owner|不能禁用自己|不可修改/, "FORBIDDEN"],
    [/登录账号已切换|会话已过期|登录或账户状态已变化/, "SESSION_CHANGED"],
    [/未登录|请重新登录|请输入本机访问口令|需要紧急恢复口令|邮箱或密码错误|邮箱或恢复码错误/, "UNAUTHORIZED"],
    [/过于频繁|认证繁忙/, "RATE_LIMITED"],
    [/当前密码错误/, "PASSWORD_WRONG"],
    [/动态码/, "TOTP_INVALID"],
    [/邀请/, "INVITE_INVALID"],
    [/已变化|已变更|已更改|重新读取|重新加载|重新打开|刷新.*核对|请刷新/, "CONFLICT"],
    [/配额|已达 .*上限|最多保留|最多设置|最多 .*条|已满/, "QUOTA"],
    [/已暂停|已关闭|未开放/, "FEATURE_DISABLED"],
    [/未配置 (GOOGLE|MICROSOFT)|连接器.*未|未选择 .*连接器|Client (ID|Secret) 格式/, "OAUTH_CONFIG"],
    [/授权.*(失效|过期|无效)|事务不存在|事务已过期|重新授权/, "OAUTH_EXPIRED"],
    [/发信未确认|归档未完成|可能已发出/, "SEND_UNCERTAIN"],
    [/备份|manifest|恢复.*(无效|失败|不安全)|主密钥/, "BACKUP_INVALID"],
    [/旧.*接口已停用|入口已弃用|已移除。$/, "LEGACY_DISABLED"],
    [/任务进行中|正在读取附件/, "BUSY"],
    [/Logo/, "LOGO_INVALID"],
    [/通知渠道|通知规则|通知策略|未知通知|推送/, "CHANNEL_INVALID"],
    [/地址|域名|URL|公网|内网|本机.*地址|Webhook|Headers JSON/, "URL_INVALID"],
    [/邮件不存在|邮件已不存在|邮件不可用|当前邮件|草稿|分类规则不存在|提醒已|条目|备份不存在/, "NOT_FOUND"],
    [/邮箱.*(不存在|不可用|未找到)|账户.*(变更|移除|不可用)|账号不存在|未找到.*账号|发件账户|关联邮箱/, "ACCOUNT_UNAVAILABLE"],
    [/不存在|未找到|已失效|不可用/, "NOT_FOUND"],
    [/请检查|请填写|请提供|请确认|请选择|请输入|格式无效|无效|必须|不能包含|最多|至少|长度/, "VALIDATION"],
  ];
  function classify(status, message) {
    const text = String(message || "");
    for (const [pattern, code] of RULES) if (pattern.test(text)) return code;
    if (status === 401) return "UNAUTHORIZED";
    if (status === 403) return "FORBIDDEN";
    if (status === 404) return "NOT_FOUND";
    if (status === 409) return "CONFLICT";
    if (status === 429) return "RATE_LIMITED";
    if (status >= 500) return "SERVER_ERROR";
    return "BAD_REQUEST";
  }
  function text(code, english, fallback) {
    const entry = MESSAGES[code];
    if (entry) return english ? entry[1] : (fallback || entry[0]);
    return english ? MESSAGES.SERVER_ERROR[1] : (fallback || MESSAGES.SERVER_ERROR[0]);
  }
  const hasCjk = (value) => /[㐀-鿿]/.test(String(value || ""));
  return { MESSAGES, classify, text, hasCjk, codes: Object.keys(MESSAGES) };
});

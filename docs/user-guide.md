# 普通用户手册

面向受邀加入站点的普通成员。站点部署、连接器与备份由 Owner 负责，见[管理员手册](admin-guide.md)。English essentials are at the end of this page.

## 登录与账号安全

- 用 Owner 邀请（或站点开启的公开注册）创建本站账号，登录密码与邮箱密码无关，不要复用邮箱登录密码。
- 注册时显示的一次性恢复码只出现一次，立即存到离线密码管理器。忘记密码时在登录页用邮箱 + 一个未用恢复码重置，全部设备会退出登录。
- 个人中心可绑定 TOTP 双重验证（验证器 App 免费即可）、重新生成恢复码（旧码立即失效）、查看与退出登录设备。发现陌生登录先退出该设备并改密码。
- 界面支持中文/英文切换、深浅主题、列表密度与字号，偏好保存在当前浏览器并按账号区分。

## 连接邮箱

在「邮箱账户」添加邮箱，可一次粘贴多个地址。三种方式：

1. **OAuth（推荐）**：Gmail、Outlook/Hotmail/Microsoft 365 点授权，在服务商官方页面登录确认。发信默认关闭；需要发信时先在账户页开启「允许发信」再重新授权。
2. **IMAP/SMTP 应用密码**：QQ、163、126、139、新浪、Yahoo、Foxmail、Yeah、188 等按预设自动匹配服务器；填服务商生成的应用专用密码/授权码，不要填日常登录密码。仅收信可不开 SMTP。
3. **企业/自建邮箱**：域名需先由 Owner 登记服务器（含自定义端口、STARTTLS、IPv6 等配置），登记后按 IMAP 方式添加；连接信息以 Owner 登记为准，自己改不了端口或降级加密。

授权失效（改密码、服务商撤销、长期未用）时账户会显示异常，点重新连接按原方式再授权一次。移除本站连接后，记得也去服务商处撤销不再使用的应用密码。

## 收信、搜索与验证码

- 后台自动增量收信，邮件中心刷新只读本站归档；「手动取件」才立即访问服务商。服务商限流时系统会自动退避等待，短暂延迟属正常，不要反复手动取件。
- 按分类（验证码、通知、账单、社交、推广、垃圾等）、邮箱、关键词、发件人、日期筛选；顶部全局搜索可跨邮箱、草稿、别名等查找。翻页勾选可跨页批量已读、收藏、置顶、移入回收站（本站回收站不影响原邮箱）。
- 验证码中心默认遮罩，点复制直接写入剪贴板；验证码有效期以服务商为准，本站推算仅供参考。识别支持中英文及繁体中文、日文、韩文、俄文、西班牙文、法文、德文、葡萄牙文、意大利文、阿拉伯文、泰文、越南文、印尼文等常见语言的验证码关键词，仅在关键词与码值相邻等强上下文下提取，年份、日期、金额、优惠码等不会误报。
- HTML 邮件以安全纯文本呈现，不加载远程图片；正文中的链接（HTML 链接文字、纯文本尖括号地址、裸地址与邮箱地址）在阅读区、独立阅读、会话线程与共享邮件页均可点击，仅 http、https 与 mailto 可点，其他协议只显示文字；附件在阅读区点「读取附件」后下载（单文件上限以页面提示为准），下载前核对发件人与文件名。限时分享链接持有者免登录可看全文，不要分享含验证码或重置链接的邮件。

## 写信、回复与转发

- 点「写邮件」选择已开启发信权限的账户。收件人、抄送、密送都可填多个地址（逗号或分号分隔，合计上限以页面提示为准）。
- 正文可写纯文本，也可展开可选 HTML 正文；只填一份时系统自动生成另一份。附件可多选（数量与大小上限以页面提示为准；经 Microsoft 账户发送时超大附件可能被服务商拒绝，改用较小附件或网盘链接）。
- 回复自动带原信线程信息，优先回 Reply-To；转发需填新收件人，原信附件默认不随转发发送（Microsoft 账户原生转发由服务商携带的除外），需要时重新添加。含验证码/重置链接的邮件转发时默认替换主题且不附原文，发送前仍须检查。
- 草稿自动保存（停顿约 2 秒），在草稿箱继续编辑；签名与模板在个人中心或写信窗口管理。定时发送可选未来时间，取消后转回草稿；发送结果不确定时先查原邮箱「已发送」，不要直接重发，避免重复投递。

## 通知

- 在「通知渠道」配置 Telegram、Bark、WxPusher、PushPlus、Server酱、企业微信、钉钉、通用 Webhook、浏览器/Web Push 等渠道，先点测试确认收到再启用。
- 通知内容默认仅提醒（不含邮件内容）；可选摘要或免登录全文链接，开启前想清楚接收方是否可信。规则可按发件人/关键词/邮箱匹配，支持免打扰时段；保存前可用规则预览检查命中情况（预览不真发）。
- 浏览器本机提醒需保持页面打开并允许通知权限；后台推送需按页面提示把站点添加到主屏幕/安装应用。通知失败会自动重试，长期收不到先查渠道凭据与免打扰，再联系 Owner 看失败任务。

## 手机与 PWA

- 手机浏览器打开站点即可用，底栏切换页面；支持添加到主屏幕/安装应用。断网时已显示内容可能保留，但不能离线读新邮件或发信；恢复联网后刷新，发信中断先查已发送与草稿避免重复提交。
- 隐私模式可临时遮挡当前标签页（视觉遮挡，离开设备仍应锁屏）。

## 常见问题

| 现象 | 处理 |
|---|---|
| 邮箱显示异常/授权失效 | 重新连接该邮箱；IMAP 检查应用密码是否被撤销；仍失败把时间与提示发给 Owner，不要把密码发给任何人 |
| 新邮件迟迟不来 | 先手动取件一次；服务商限流或自动收信被 Owner 暂停时会有延迟；检查该账户同步开关 |
| 发信被拒 | 确认账户已开启发信并重新授权、全站发信未被关闭、收件人地址无误；附件过大时缩小后重试 |
| 通知收不到 | 查渠道测试、规则、免打扰、浏览器通知权限；摘要/链接档位与分享开关有关 |
| 忘记密码/丢验证器 | 用恢复码在登录页重置；恢复码也丢了只能联系 Owner，Owner 也无法查看你的原密码 |
| 想删除账号 | 个人中心自助注销（站点开启时）会清除你的邮件、连接、通知与会话，不可恢复 |

---

## English essentials

InboxHarbor is a self-hosted multi-user mailbox hub. Your site Owner deploys it and configures connectors and backups; members only connect their own mailboxes. The full manual above is in Chinese; the essentials:

- **Account**: Join via the Owner's invite (public registration is off by default). Save the one-time recovery codes offline immediately. Enable TOTP two-factor authentication in your profile, and review signed-in devices there.
- **Connect a mailbox**: Gmail and Outlook/Microsoft 365 use OAuth on the provider's own page. Sending is off by default; enable "allow sending" on the account, then re-authorize. Other providers (QQ, 163, Yahoo, etc.) use IMAP/SMTP with an app password, never your daily login password. Company/self-hosted domains must be registered by the Owner first (custom ports, STARTTLS and IPv6 are supported through that registration).
- **Reading**: Mail syncs incrementally in the background; provider rate limits cause automatic backoff, so brief delays are normal. Use filters, global search and the verification-code center (codes are masked by default). HTML mail is shown as safe plain text; attachments download on demand.
- **Sending**: To/Cc/Bcc accept multiple addresses. Plain text and optional HTML body are supported, with attachments (size limits shown in the UI; very large attachments via Microsoft accounts may be rejected by the provider). Replies keep threading headers; forwards do not carry original attachments by default. Drafts auto-save; scheduled sending is available. If a send result is uncertain, check the provider's Sent folder before retrying.
- **Notifications**: Telegram, Bark, WxPusher, PushPlus, Server酱, WeCom, DingTalk, generic Webhook and browser/Web Push are supported. Content defaults to reminder-only; summaries and sign-in-free links are opt-in. Test each channel before enabling it, and check rules and quiet hours if nothing arrives.
- **Mobile/PWA**: The site works in mobile browsers and can be added to the home screen. There is no offline mailbox; reconnect and refresh after being offline.
- **Help**: For authorization failures, re-connect the mailbox first. Never send your mailbox password or recovery codes to anyone, including the Owner.

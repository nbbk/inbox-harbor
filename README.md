<div align="center">

# ⚓ InboxHarbor（收件港）
### 本机优先的个人邮箱管理台

[![Node.js Version](https://img.shields.io/badge/node-%3E%3D24-brightgreen.svg?style=flat-square&logo=node.js)](https://nodejs.org/)
[![License](https://img.shields.io/badge/license-MIT-blue.svg?style=flat-square)](LICENSE)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-orange.svg?style=flat-square)](https://github.com/nbbk/inbox-harbor)

**为个人邮箱收件、验证码、完整正文通知而设计的本机优先管理台。默认只读，可按账户开启发信权限。**

[功能特性](#-核心功能特性) • [Docker 部署](docs/deployment.md) • [OAuth 配置](docs/oauth.md) • [运维](docs/operations.md) • [安全与隐私](#-安全与隐私声明)

</div>

---

## 🌟 核心功能特性

- 🌐 **多邮局统一集成管理**
  - 原生支持 **Microsoft (Outlook / Hotmail / Office365)** 与 **Google (Gmail)** 双平台。
  - 批量监控账号活跃状态，一键在线健康检测。
- ⚡ **克制的增量取件**
  - Gmail 使用官方 `historyId`，Microsoft 使用 Graph `deltaLink`，只获取自上次同步以来的变化。
  - 首次建立增量游标或游标失效重建时，历史邮件仅归档、不当作新邮件推送；同步账户之间并发，单账户内部防止重入。
- 🔑 **智能验证码与链接剥离**
  - 内置智能解析引擎，自动从邮件正文中精确提取 4~8 位数字/字母验证码以及一次性激活/解封跳转链接。
- 📋 **清晰的账户与权限管理**
  - 按账户查看读取/发信权限，敏感凭据不通过普通列表接口回显。
- 📢 **多渠道完整正文通知**
  - 支持 Telegram、Bark（iOS）、WxPusher、PushPlus、Server酱、企业微信、钉钉及通用 Webhook。
  - 内置指纹级去重机制与本地代理网络支持（HTTP / SOCKS5），在国内网络环境亦可稳定推送。
- 📥 **OAuth-only 账户接入**
  - 只填写邮箱地址，再通过 Microsoft 或 Google 官方 OAuth 授权；不保存邮箱登录密码。
- 🎨 **克制的响应式界面**
  - 白底、深海军蓝与海蓝强调色；适配桌面、平板和手机。

---

## 🚀 快速开始

### 第一次进入与多用户

访问站点后用终端 `npm run credentials` 显示的本机管理口令完成唯一 Owner 初始化；它只用于首次 bootstrap 初始化，不是日常登录密码。初始化会一次性展示恢复码，立即复制到离线密码管理器。随后所有人使用邮箱与密码登录；Owner 可邀请成员，或在管理后台显式开启公开注册。详见 [运维速查](docs/operations.md#多用户与恢复码)。

不要手工填写 Google/Microsoft Client 环境变量：以 Owner 身份在“连接器设置”页面填写并加密保存。环境变量只适用于容器管理员强制托管配置。

### 默认方式：Docker Compose

生产与宝塔部署请使用 Docker Compose，而不是直接运行 Node。仓库为公开仓库，无需 GitHub 账号、密码、Token 或 SSH Key，直接执行：

```sh
git clone https://github.com/nbbk/inbox-harbor.git /www/wwwroot/InboxHarbor
cd /www/wwwroot/InboxHarbor
chmod +x scripts/start-linux.sh
./scripts/start-linux.sh
```

Compose 仅发布 `127.0.0.1:5555`，适合再由宝塔/Nginx 反向代理。完整的源码下载、宝塔 Docker、OAuth、更新、备份恢复与卸载说明见 [部署指南](docs/deployment.md)。

### 手动启动（不使用一键脚本）

```sh
cd /www/wwwroot/InboxHarbor
INBOXHARBOR_REVISION=$(git rev-parse HEAD) docker compose build --pull
docker compose up -d
docker compose ps
docker compose exec -T inboxharbor npm run credentials
```

### 更新到最新版

第一次更新或遇到 `detected dubious ownership` 时执行下面的完整命令。这里只信任 InboxHarbor 的准确目录，不要使用 `safe.directory '*'`：

```sh
git config --global --add safe.directory /www/wwwroot/InboxHarbor
cd /www/wwwroot/InboxHarbor
git remote set-url origin https://github.com/nbbk/inbox-harbor.git
git pull --ff-only origin main
INBOXHARBOR_REVISION=$(git rev-parse HEAD) docker compose up -d --build
docker compose ps
```

完成这次更新后，也可使用项目自带更新脚本：

```sh
cd /www/wwwroot/InboxHarbor
chmod +x scripts/update-linux.sh
./scripts/update-linux.sh
```

### 非 Docker 备用方式

仅用于开发或没有 Docker 的机器：

```sh
node --version
npm --version
npm ci --omit=dev
npm start
```

`node --version` 必须显示 `v24` 或更高版本。`npm start` 为前台运行，关闭终端程序会停止；生产服务器优先使用上面的 Docker Compose 方式。

首次启动会自动生成高强度管理口令，持久保存在项目目录的 `inboxharbor.admin-token`，并在终端显示一次。以后重启继续使用同一个口令；忘记时运行 `npm run credentials` 查询。该文件已被 Git 忽略，请勿上传或公开。

服务在没有 OAuth 配置时也能正常启动。首次登录后进入“连接器设置”，页面会自动生成 Google 回调地址，并提供 Microsoft、Google 的逐步配置教程、格式示例、保存和检测功能。Microsoft/Google Client ID（以及 Google Client Secret）仍需由对应平台签发，无法由本机自动生成；每个平台只需配置一次，此后列表中的每个邮箱都可以分别授权。页面保存的 Secret 会进入 AES-256-GCM 加密数据库且不会回显。环境变量仍可作为高级部署方式使用，并优先于页面配置：`MICROSOFT_CLIENT_ID`、`GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`、`PUBLIC_BASE_URL`。

### 本地加密存储与备份

状态（包括 OAuth refresh token 与通知凭据）保存在 `inboxharbor.db`，并由 AES-256-GCM 加密。主密钥优先使用 `INBOXHARBOR_MASTER_KEY`（64 位 hex 或 32 字节 base64）；未设置时首次启动会生成同目录的 `inboxharbor.key`。备份或迁移时必须同时保存数据库和对应主密钥：默认模式备份 `inboxharbor.db` 与 `inboxharbor.key`，环境变量模式则备份包含原主密钥的 `.env`。遗失主密钥将无法恢复已保存的凭据。旧版 `data.json` 会在第一次启动时导入，原文件会保留且不会被删除。

### 运行环境
- **Node.js**: >= 24（使用内置 SQLite）
- **操作系统**: Windows / macOS / Linux

Docker 环境无需在宿主机安装 Node.js。直接运行模式才需要 Node.js 24；Windows 可使用 `install.bat` 与 `start.bat`，详细限制见部署指南的“非 Docker 备用方式”。

## 邮箱权限

- 读取邮件默认开启；Microsoft 使用 `Mail.Read`，Google 使用 `gmail.readonly`。
- 发信权限默认关闭。只有在账户页主动开启后，下一次 OAuth 授权才会申请 Microsoft `Mail.Send` 或 Google `gmail.send`。
- 修改发信开关后必须重新授权该账户；服务端也会拒绝未开启发信权限的发送请求。

## 邮件中心与发信

- 邮件中心会把 HTML 邮件转换为安全、可读且保留段落的纯文本，不执行邮件里的脚本、样式或远程图片。
- 邮件会按内容自动归入验证码、通知、账单、社交、推广或其他；可按分类、邮箱账户和关键词筛选。
- 验证码邮件会单独突出验证码并提供复制按钮。
- 点击邮件中心右上角“写邮件”，选择已开启发信权限且重新授权成功的账户，填写收件人、主题和正文即可发送。
- 发送成功的邮件会进入“已发送”分类，显示发件账户、收件人、主题、正文和发送时间。
- 阅读面板提供“删除邮件”；删除仅作用于 InboxHarbor 本地归档，不会删除邮箱服务商服务器上的原邮件，并会避免同一封收件再次被同步回来。
- 邮件接口支持分页与高级筛选：关键词、发件人、收件人、账户、分类、日期、验证码和收发方向；页面提供上一页、下一页。
- 邮件详情支持手动纠正分类、收藏、置顶、已读状态，以及收件人、抄送和附件元信息展示；可建立发件人或域名分类规则。
- 每个邮箱独立显示同步状态、最后同步时间与错误，并支持暂停同步和单独取件；后台采用至少 30 秒的账户级调度与失败退避，避免高频请求触发服务商限流。
- 当前发送正文为纯文本。Google 通过 Gmail API 发送，Microsoft 通过 Microsoft Graph 发送；上游拒绝时页面会显示失败，不会伪报成功。

## 通知渠道配置

所有通知渠道只发送发件人、账户、时间、标题、摘要和签名查看链接，不直接塞入冗长正文。查看链接默认 30 天有效，可在通知设置中配置为 1–365 天；链接免登录且只读。通知投递按“邮件 × 渠道”去重，失败最多自动重试 3 次。所有密钥字段均为只写：保存后界面只显示“已配置”，不会回显原值。

| 渠道 | 必填参数 | 格式示例 |
| --- | --- | --- |
| Telegram | `token`, `chatId` | `123456:AA...`, `-1001234567890` |
| Bark（iOS） | `deviceKey` | `YOUR_BARK_DEVICE_KEY`；服务器默认为 `https://api.day.app` |
| WxPusher | `appToken`, `uids` | `AT_xxx`, `UID_xxx,UID_yyy` |
| PushPlus | `token` | PushPlus 个人 Token |
| Server酱 | `sendKey` | `SCTxxxxxxxxxxxx` |
| SMTP 邮件 | `host`, `port`, `secure`, `username`, `password`, `from`, `to` | `smtp.example.com`, `465`, `true` |
| 企业微信群机器人 | `webhookUrl` | `https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...` |
| 钉钉群机器人 | `webhookUrl` | `https://oapi.dingtalk.com/robot/send?access_token=...` |
| 通用 Webhook | `url`, 可选 `headers` | `https://hooks.example.com/inboxharbor`，Headers 为 JSON 对象 |

各渠道的“配置”说明：

1. Telegram：向 `@BotFather` 创建机器人并取得 Bot Token；把机器人加入目标私聊或群组后填写 Chat ID。
2. Bark：在 iPhone 安装 Bark，复制应用显示的 Device Key。自建 Bark 服务时再填写服务器地址。
3. WxPusher：在 WxPusher 后台创建应用，复制 AppToken；在用户管理中复制 UID，多个 UID 用英文逗号分隔。
4. PushPlus：登录 PushPlus 后复制个人 Token。
5. Server酱：在 Server酱 Turbo 后台复制 SendKey。
6. 企业微信：在目标企业微信群中添加群机器人，复制完整 Webhook URL。
7. SMTP：从邮箱服务商获取 SMTP 主机、端口和应用专用密码；465 通常设 `secure=true`，587 通常设 `false`。
8. 钉钉：在目标群中添加自定义机器人；如启用加签，同时填写 Secret。
9. 通用 Webhook：接收端需接受 JSON `POST`。发送体包含 `title`、`content` 和 `source`，可直接接入飞书中转服务、n8n 或自建接口。Headers 示例：`{"Authorization":"Bearer YOUR_TOKEN"}`。

每个渠道都提供独立“测试”按钮。请先填参数并测试，再启用并保存。

## 站点 Logo

Owner 可在“管理后台 → 站点 Logo”上传 PNG、JPEG 或 WebP 图片（最大 128 KB），保存后统一显示在登录页和侧边栏；“恢复默认 Logo”切回 IH 标志。管理员和普通成员不能修改全局 Logo。

## 开发验证

```bash
npm test
npm run test:ui
```

UI 测试覆盖桌面与 390px 手机布局，由 Playwright 自动启动隔离的测试服务与临时数据目录。运行全部浏览器测试可执行 `npx playwright test`（首次需 `npx playwright install chromium`）。GitHub Actions 自动执行后端和浏览器测试，截图与报告保存在每次运行的 `ui-evidence` 附件中，无需在个人电脑检出项目。

---

## 📖 使用指南

1. 在“邮箱账户”页点击“添加邮箱”；可一次粘贴多个地址，以换行、逗号或分号分隔，系统会自动识别平台并去重。
2. 点击账户的“授权”，在 Microsoft 或 Google 官方页面完成 OAuth。
3. 需要发信时打开“允许发信”，然后重新授权；回到“概览”点击“写邮件”。
4. 在邮件中心可按验证码、通知、账单、社交、推广和其他类别筛选，也可按账户或关键词查找。
5. 使用“手动取件”同步邮件，或启用任一通知渠道进行后台轮询。

---

## 🛡️ 安全与隐私声明

- 🔒 **本地自托管**：InboxHarbor 默认仅监听 `127.0.0.1`，状态加密保存在 `inboxharbor.db`。
- 🚫 **零云端遥测与上传**：本开源仓库不包含任何私有遥测、后门或云端上报逻辑，不会向任何未授权的第三方服务器发送您的凭据。
- ⚠️ **安全警告**：请同时保管 `inboxharbor.db` 和 `inboxharbor.key`，切勿上传到代码托管平台。旧 `data.json` 如存在，仅作迁移备份处理。

---

## 🤝 贡献与反馈

欢迎提交 Issue 与 Pull Request！如果您觉得这个项目对您有所帮助，请为它点亮一个 ⭐️ **Star**！

---

## 📄 开源协议

本项目采用 [MIT License](LICENSE) 开源协议。


### 后台检查版本

Owner 打开「管理后台 → 系统版本」即可查看包版本和构建提交。首次部署和更新请在干净的 Git 仓库使用上面的构建命令，或使用新版 scripts/update-linux.sh 更新。直接构建且未传入提交号的镜像显示未知。

点击「检查更新」才会向 GitHub 查询 nbbk/inbox-harbor 的 main 提交，结果缓存一分钟。不同提交也可能是自定义分支，请先核对记录。检查不会修改数据或执行部署。本次改动不涉及数据迁移，可恢复原镜像。


### 使用应用专用密码连接邮箱

1. 确认站点使用 HTTPS 并且你信任运营者。Gmail 用户先打开 [Google 安全设置](https://myaccount.google.com/security) 启用两步验证，在 [应用专用密码](https://myaccount.google.com/apppasswords) 创建收件港凭据。该入口不可用时请继续使用 OAuth。其他服务商请先启用 IMAP 并生成客户端授权码。
2. 打开「邮箱账户 → 添加 IMAP 邮箱」，输入完整邮箱地址，检查自动匹配的服务器，填写专用密码。不要使用 Google 登录密码。相同地址不能重复添加，请保留原有 OAuth 账户，先用另一个邮箱测试。
3. 如需发信，在保存前勾选 SMTP。点击「测试连接」会实际登录并检查收件箱及选中的 SMTP 服务，不发测试邮件也不保存。点击「保存并同步」会再次验证，将凭据保存在加密账户数据中。
4. 首次读取 INBOX 最近 15 封，后续按 UID 定时增量同步。超过 3 MiB 的邮件仅记录信封信息。若更改了密码，请到服务商处核对授权。停止使用时在服务商处撤销专用密码并删除本站连接。
5. 自定义域名由 Owner 在「管理后台 → 自定义邮箱服务器」按行填写，例如 `example.org imap.example.org smtp.example.org`。只支持公网 IPv4、可信证书及隐式 TLS，收信 993、发信 465。两者使用同一地址与凭据。只填前两列表示仅收信。移除域名会影响现有用户。更换服务器后需重新核验连接，已保存的密码不会自动改投新主机。

本版本无需迁移数据库。回退旧版前请暂停 IMAP 账户同步并备份数据。


### 邮箱分组与批量管理

打开「邮箱账户」，点击邮箱地址下的「整理」即可填写分组、备注、标签及排序值。分组名留空可移出分组。已置顶的账户排在前面，同一层级按排序值从小到大排列。可以按分组筛选，也可以搜索备注和标签。

「选择本页」只作用于当前筛选后的这一页。换页或切换筛选时会清空选择。勾选多个账户后可调整分组、暂停或恢复同步、立即取件、检测连接。恢复同步不会改变读取和发信权限。检测连接会跳过禁用读取的邮箱。导出的 JSON 仅包含邮箱地址、服务商、分组、备注、标签和排序信息，仍应妥善保管，请勿在备注或标签中记录密码。

升级时自动创建加密整理信息表，原有凭据和邮件无需迁移，删除邮箱会一并清理整理信息。回退旧版时该表不再显示，升级前建议先备份。


### 从 CSV 批量建立邮箱

1. 在「邮箱账户 → CSV 导入」下载模板。使用 UTF-8 保存，最多 100 条记录、64 KiB，保留首行及列顺序。每行一个邮箱，含英文逗号的备注使用双引号包住，双引号本身写两次。不支持单元格内换行。
2. 依次填写邮箱地址、服务商、分组、备注、标签。后三列可空，多个标签用竖线隔开。服务商填写 google、microsoft 或 imap。自定义 IMAP 域名先由 Owner 配置。以下示例仅展示格式。

```csv
username,provider,groupName,remark,tags
alice@gmail.com,google,工作,"账单,订单",财务|海外
bob@outlook.com,microsoft,,,
carol@qq.com,imap,个人,备用,
```

3. 不要在文件中放入密码、令牌或授权码。选择文件后本站服务器会预检，确认前不会创建账户。已有邮箱、重复和错误行会跳过，按文件顺序使用剩余名额。若配额或可导入行变化，请重新选择文件核对。
4. 确认后在邮箱列表逐一完成 OAuth 授权，或为 IMAP 账户点击「完成连接」填写专用密码。待连接 IMAP 账户占用配额，验证前不会同步。如填写错误请在授权前移除错误记录。

不涉及数据库结构变更。回退到旧版前先完成待连接邮箱的配置。


### 验证码中心

在侧栏或手机底部导航进入「验证码中心」。默认遮罩，点击「复制」可直接写入剪贴板。点击「显示」仅展开当前一条。切换页面、隐藏标签页或刷新列表后恢复遮罩。复制过的内容由系统剪贴板管理，公用设备请自行清除。

可按邮箱精确过滤或搜索平台与邮箱地址。前台每 30 秒读取一次本站归档，展示最近归档的 500 封邮件中按收件时间排序的前 100 条匹配结果。该操作不会直接触发服务商收信。中英文关键词和发件域名仅用于辅助识别。若邮件含明确有效时长，会按收件时间推算到期并默认隐藏过期项，实际期限以服务商为准。

列表显示验证链接域名。点击「查看原文」才会读取正文和链接，请核对来源和目标域名再继续。此功能沿用既有邮件和账户，无需迁移，回退原版本不影响邮件。


### 后台管理自动收信

Owner 打开「管理后台 → 全站自动收信」即可修改全站自动取件开关、后台并发上限、最短同步间隔和失败重试上限。默认开启、最多 5 个邮箱并发、最短 30 秒、重试上限 3600 秒。小型服务器可先选 2 个并发。间隔取全站下限与邮箱设置中的较大值。失败后指数退避，重试上限不会缩短邮箱自身的正常间隔。

每 5 秒检查一次到期任务。保存后下一轮使用新的开关和并发值，已有任务继续运行，已排定的时间保持不变。暂停自动收信仍可手动取件，通知重试继续执行。无需 SSH 或重启。刷新运行状态不会覆盖未保存的表单；重新读取设置会丢弃当前草稿。诊断提供本次进程的汇总，不展示邮件、凭据和地址。

修改和恢复默认都可撤销一次。多个窗口发生冲突时重新读取后再保存。无需数据库迁移，旧版本忽略此配置，回退旧版会恢复旧的自动收信行为。


### 系统监控与诊断

Owner 在「管理后台 → 系统监控与诊断」点击「读取运行状态」，无需登录服务器即可查看当前进程 CPU、常驻内存、运行时长、数据分区容量、数据库文件、启用用户、会话、邮箱、归档邮件、后台任务及通知统计。10 秒内复用最近的报告。CPU 以单核为 100%，仅为一次短时采样。活跃用户按启用用户过去 15 分钟内使用过的有效会话去重。数据卷内的快照目录仅计数，未验证可恢复性，不能代替异地备份。

可用空间低于 512 MiB 或分区容量的 5% 时会提示。故障排查可下载本次 JSON 汇总，文件不含账户地址、邮件、原始日志、密钥、主机名和路径。统计数据仍能反映站点规模，请妥善保管。只读功能无需数据库迁移，可直接回退。


### 全站功能开关

Owner 在「管理后台 → 全站功能开关」可控制新增 Google、Microsoft、IMAP 邮箱、CSV 导入、发信、通知、分享、邀请和普通用户自助注销。默认保持已有行为。公开注册仍在独立设置中管理。保存会立即影响新请求，已开始的操作可能完成，其他用户刷新后更新入口。修改有审计记录，支持撤销一次或恢复全部开启。

- 关闭新增邮箱不会停用已绑定账户及其收信、重新授权和续期。关闭 IMAP 同时暂停待连接账户的验证。
- 邮箱发信和通知分开控制。通知含 SMTP 通知渠道。暂停期间新邮件不排队，恢复后已有的待重试记录继续处理。
- 关闭分享后原链接暂时返回 404，新通知仅指向登录入口。用户仍能撤销链接。重新启用会恢复未撤销且未过期的链接。暂停邀请也不会删除原邀请。
- 不涉及数据库迁移。回退旧版将不执行新开关，原有分享等功能可能重新可用，必要时请先撤销有效链接。

### Owner 在线备份和隔离恢复

1. 进入管理后台 → 加密备份 → 立即备份。等待生成并校验完成，再点下载加密包。可随时点击校验比对当时的用户、邮箱和邮件数。请异地保管下载文件。所有用户的数据均在其中，按敏感资料管理。
2. 自动计划默认关闭。可选 6、12、24、168 小时，保留 1–30 份。保存后运行中每分钟检查，到期生成，失败 15 分钟后重试。仅在新自动包校验成功后轮转，手动包需运维人员自行归档清理。预留至少两倍数据库大小的额外工作空间及增长余量。异常断电后在停机时检查 DATA_DIR/online-backups 下的 .stage- 临时目录，可能含明文数据库，限制访问。
3. .ihb 只含 SQLite 快照（含邮件、账号凭据密文、站点设置等），不含外部文件、环境配置和主密钥。**先单独安全托管原 INBOXHARBOR_MASTER_KEY 或原 DATA_DIR/inboxharbor.key**。没有对应密钥无法恢复。旧版停机备份工具不适用于 .ihb。
4. 在隔离环境用相同版本和 Node 24 演练。使用原环境密钥时执行 `node snapshot.js /safe/archive.ihb /safe/new-data`，文件密钥模式追加第三个参数 `/safe/inboxharbor.key`。目标目录必须不存在。认证、数据库检查通过后输出计数。恢复会清理会话、邀请、分享链接、恢复码和自动备份计划。保留原账户密码，确认 Owner 可登录并重新生成恢复码。
5. 先停原服务并保留旧数据卷。为新目录配置同一环境密钥，或安全复制原二进制密钥到新目录 inboxharbor.key（权限 0600）。核对外部配置及快照后发生的账号禁用、密码和凭据变更，在隔离网络验证后再切换 DATA_DIR 并启动，重新设置计划。不要同时运行两份同步或通知服务。失败则停机切回原卷。后台不会直接覆盖运行中的数据库。

### WebDAV 异地备份（可选）

1. 在自己的 WebDAV 服务创建专用目录和独立读写账号，使用应用密码。支持公网 HTTPS 域名、443 端口、有效证书、IPv4、Basic 认证。需允许 PUT 新文件和 GET 回读，不跟随重定向。
2. 在 Owner 管理后台 → WebDAV 异地备份填写完整目录 URL、用户名和密码。每次保存都需重新输入密码。保存只验证格式。配置在数据库内加密，备份中也含该密文，恢复时清除配置。
3. 在加密备份列表点击“上传到 WebDAV”，确认后等待 SHA-256 回读校验。每次上传消耗约两倍包大小的流量，最长约五分钟。使用 If-None-Match 防止覆盖，同名文件可能被拒绝。校验失败仍可能留下远端文件，请在远端核实。
4. 如需自动上传，同时启用本地计划及异地自动选项。仅新自动包联动，失败不阻止本地轮转；点击“刷新远端状态”查看最近一次结果，失败可手动补传。远端保留和清理自行管理。移除配置不会删除已有远端文件。请独立保管原主密钥，恢复前下载 .ihb 按上文隔离恢复。

### 正式版本发布与信任配置

- 默认只查询版本，不会自动安装。Owner 在管理后台 → 系统版本 → 检查更新查看签名状态。仅信任管理员独立配置的 Ed25519 公钥。发布说明正文不参与签名，签名覆盖版本、完整提交、固定镜像仓库和 SHA-256 摘要、平台和数据库版本。仅支持 Linux AMD64 同库结构升版。标签移动、签名重复或密钥不符均不可用于自动安装。
- 维护者首次在受控环境生成 Ed25519 密钥对，私钥使用 PKCS#8 PEM，公钥使用 SPKI PEM。在 GitHub 的 release 环境中限制仅 main、设置审批人，将私钥存入环境 Secret `RELEASE_SIGNING_KEY`，公钥存入环境变量 `RELEASE_PUBLIC_KEY`。禁止把私钥放入项目、运行实例或构建上下文。通过独立可信渠道分发公钥并核对指纹。
- 部署者在 Compose 的 .env 中用单引号包裹完整多行公钥，变量名为 `INBOXHARBOR_RELEASE_PUBLIC_KEY`，重建容器使配置生效。更换受信公钥也需部署者操作。未设置时仍可使用原有本地构建及查询功能。
- 每次发版前同步修改 package.json 和锁文件版本。迁移变化时同步调整 release-manifest.js 的 schema。合并后从 Actions → Signed release 手动选择 main，输入准确的三段版本号（不含 v）。工作流重跑测试、构建并启动容器检查、推送 GHCR、签名自检、创建标签及 Release。首次发布后检查包可见性和目标主机拉取权限。
- 若签名或发布失败，可能已留下镜像或标签。先检查摘要和标签对应的提交，勿覆盖既有正式版本。首次发布前没有可安装版本。签名只证明清单来源，无法代替部署时重新验签、备份及健康检查。

### 可选的独立升级服务（Linux AMD64）

默认关闭。仅适用于使用本仓库 Compose、服务名 inboxharbor、命名卷 inboxharbor-data、当前数据库与发布清单同结构的部署。宿主机需要 Node.js 24、systemd、Docker 和支持 up --wait 的 Compose v2。独立升级器拥有宿主 Docker 控制权，禁止将 Docker socket 挂入网页服务。使用前在隔离环境演练。旧版 scripts/update-linux.sh 不读取活动镜像覆盖文件，启用后请勿混用。

1. 先下载已校验备份并独立保管主密钥。核对原 Compose 项目名、卷名和环境文件。将受信的本版代码安装到 /opt/inbox-harbor，目录、父目录、脚本、Compose 和 .env 均由 root 管理，普通用户和应用容器不得写入。将原项目名设置为 .env 的 COMPOSE_PROJECT_NAME，避免创建第二个实例。已有部署迁移时安排维护窗口，先停止旧服务，不删除卷。
2. 将独立核验的发布公钥保存为 /opt/inbox-harbor/release-public.pem，同时按上文设置容器公钥。确认 GHCR 镜像可拉取，宿主机和数据卷有足够空间。服务文件使用 GID 1000，对应容器 node 用户的组，需核实该组没有其他不受信成员。服务目录只允许该组访问。若 UID 映射或组不匹配，先调整部署隔离再启用。
3. 以宿主机管理员身份进行一次安装。确认 /usr/bin/node 为 Node 24，首次启用时在项目目录执行以下命令。
```sh
cd /opt/inbox-harbor
install -m 0644 scripts/inboxharbor-updater.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now inboxharbor-updater
docker compose -f compose.yaml -f compose.upgrade.yaml up -d --build --wait
```
4. 在后台系统版本检查更新。仅在已连接升级服务、存在更高版本且验签和平台、数据库版本匹配时显示升级按钮。确认主密钥已另存后输入当前 Owner 密码。会重新检查版本、生成新的加密手动包、独立查验发布、拉取固定摘要、复核备份，再短暂停机切换。点击刷新升级状态查看进度。服务中断时稍后重新打开页面。手动包不会被计划轮转。
5. 切换后核验容器健康、实际镜像 ID、版本、提交和数据库结构。失败时切回保留的本地旧镜像，不覆盖数据库。切换中断后重启升级器会尝试回退。出现回滚未确认时停止自动操作，检查 journalctl -u inboxharbor-updater、.upgrade-state.json 及 Docker 状态，核对旧镜像 ID 后由运维人员恢复。不要清理 rollback 镜像、删除数据卷或直接覆盖数据库。需要数据恢复时按隔离恢复流程执行。
6. 首次切换后日常重建须使用 `docker compose -f compose.yaml -f compose.upgrade.yaml -f compose.active.yaml up -d --no-build --pull never --wait`。升级器本身和公钥更新仍由宿主机管理员维护。若关闭服务，先确认无任务，保留当前镜像覆盖文件，停止并禁用 systemd 服务，重建时去掉 compose.upgrade.yaml。

### 回复和转发

在邮件中心选择邮件，在阅读区点击“回复”或“转发”。仅全站开启发信时显示。原邮箱具备发信权限时会自动选中，否则请手动选择。首次使用 OAuth 发信可能需要重新授权，IMAP 邮箱需要配置 SMTP。
- 回复优先使用新收件保存的 Reply-To，历史邮件缺少该字段时使用发件人。回复已发送邮件时使用原收件人。无法确认单一地址时请自行填写。请核对回复地址与发件人差异。
- 转发需填写新收件人。引用仅包含归档的纯文本，不含原附件。识别到验证码或登录、密码重置链接时默认替换为通用主题且不附原文，仍须检查主题和正文是否含敏感信息。
- 点击发送后再次核对账户与收件人，确认才会提交。仅支持单个收件人，不保证服务商会将回复归入原会话。发送状态不确定时先查看原邮箱的已发送目录，避免重复发送。

### 本站草稿箱

- 在邮件中心写邮件、回复或转发，修改输入后停顿约 2 秒自动保存。看到“草稿已保存”再刷新或退出。也可点击“保存草稿”立即保存并关闭。仅预填但未编辑的内容需手动保存。
- 无需填完所有字段即可保存。进入“草稿箱”点击“继续编辑”，若原账户已移除或无发信权限，请重新选择。多个窗口同时编辑同一草稿时，冲突后可另存副本，旧版本无法覆盖新版本。
- 每个用户最多 50 份，内容加密保存在本站数据库内，纳入数据库备份，不同步到服务商。取消编辑不会删除已保存版本。手动删除需要确认。发送成功并归档后清除对应版本。发信结果不确定时先查服务商已发送目录再重试。
- 首次启动自动创建 mail_drafts 表，无需手工迁移。旧版无法显示新草稿。回退到不支持草稿的版本后，应保留数据卷并避免在旧版本中管理草稿。

### 个人签名和常用模板

1. 在个人中心或写邮件窗口点击“管理签名与模板”。选择新增条目，填写类型、名称和纯文本内容，点击保存条目。每人最多 30 条，保存在本站加密数据库中。修改已有条目时先从列表选中它。
2. 签名最多 2000 字符，可限定发件账户。邮件模板最多 10000 字符，可附带主题。写信时选择签名或模板并点击插入，文字会插到光标或选区末尾。模板仅填入空白主题，收件人由你填写。插入后的文字与普通正文一样会随草稿保存。
3. 更换发件账户时请核对正文已有签名，系统不会删除已插入的文字。多窗口冲突时先复制未保存的修改，再重新打开管理窗口。删除条目不会修改已有邮件、草稿或历史备份。

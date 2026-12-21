# 部署指南

本指南以 Linux、Docker Engine 和 Compose v2 为例。普通安装不要求宿主机 Node.js。可使用宝塔终端或 SSH 完成首次部署。命令在服务器运行，不需要在个人电脑保存源码。

## 先确定部署模式

- 第一次安装使用下方流程。已安装请转到[运维手册](operations.md)，先确认项目名、卷和密钥。不要重新初始化 Owner。
- 需要从后台安装签名版本时，另按[受控升级](operations.md#受控升级)配置独立服务。未启用时仍可在网页查看版本。
- 默认卷名固定为 `inboxharbor-data`。同一 Docker 主机不要按本指南启动第二套实例，改目录名也会复用这个卷。

## 一键部署（两种情况选一种）

全新部署可直接用下面两条命令之一，在服务器 root 终端（宝塔终端或 SSH）整段复制执行。共同前提：已装 Git、Docker Engine 与 Compose v2；域名已解析到服务器；`/opt/inbox-harbor` 目录尚不存在，且没有正在使用的同名数据卷 `inboxharbor-data`（已有旧部署时先按[运维手册](operations.md)处理，不要直接覆盖）。命令里的 `https://mail.example.com` 换成自己的站点 HTTPS 根地址（无路径、无尾部斜杠）；`v1.2.2` 是要部署的正式版标签，部署其他正式版时把两处 `--branch v1.2.3` 的版本号换成目标版本即可。

### 情况一：最简一键部署（不装独立升级服务）

适合只想快速部署、以后手动升级的站点：宿主机不需要 Node.js，后台「系统版本」可查看版本与检查更新，但不能在后台直接安装升级，升级时按[运维手册](operations.md)手动拉新版重建。

```sh
BASE=https://mail.example.com; git clone --branch v1.2.3 --depth 1 https://github.com/nbbk/inbox-harbor.git /opt/inbox-harbor && cd /opt/inbox-harbor && printf 'PUBLIC_BASE_URL=%s\n' "$BASE" > .env && docker compose up -d --build --wait && docker compose ps
```

### 情况二：一键部署并安装独立升级服务（后台点击升级）

适合希望以后在后台「系统版本」点「检查更新」直接升级的站点：除共同前提外，宿主机还须装 Node.js 24（`/usr/bin/node`，独立升级服务由 systemd 以它运行）。命令会同时写入发布公钥 `release-public.pem` 与 `.env` 中的 `INBOXHARBOR_RELEASE_PUBLIC_KEY`、安装并启用 `inboxharbor-updater` 服务，并用 `compose.upgrade.yaml` 重建容器；启用后不要再混用普通源码更新脚本手动升级。

```sh
BASE=https://mail.example.com; git clone --branch v1.2.3 --depth 1 https://github.com/nbbk/inbox-harbor.git /opt/inbox-harbor && cd /opt/inbox-harbor && printf -- '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA8BadW6g/n5hMuN545ZpCewPoiF1CZRPuFT4LLL0KYUY=\n-----END PUBLIC KEY-----\n' > release-public.pem && printf "PUBLIC_BASE_URL=%s\nINBOXHARBOR_RELEASE_PUBLIC_KEY='-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA8BadW6g/n5hMuN545ZpCewPoiF1CZRPuFT4LLL0KYUY=\n-----END PUBLIC KEY-----'\n" "$BASE" > .env && install -m 0644 scripts/inboxharbor-updater.service /etc/systemd/system/ && systemctl daemon-reload && systemctl enable --now inboxharbor-updater && INBOXHARBOR_REVISION=$(git rev-parse HEAD) docker compose -f compose.yaml -f compose.upgrade.yaml up -d --build --wait && docker compose -f compose.yaml -f compose.upgrade.yaml ps
```

### 部署后下一步（两种情况相同）

1. `docker compose ps` 显示 `healthy` 后，把域名反向代理到 `http://127.0.0.1:5555`（宝塔步骤见下方[宝塔部署完整步骤](#宝塔部署完整步骤)），应用端口 5555 不要对公网开放。
2. 打开站点地址，首次设置 Owner（管理口令在项目目录用 `docker compose exec -T inboxharbor npm run credentials -- --reveal` 查看原文（不加 `--reveal` 只显示配置状态、不打印口令原文，首次设置 Owner 时需加）；口令与主密钥按[恢复手册](recovery.md)独立保管）。
3. 情况二部署的站点，以后升级在后台「系统版本」点「检查更新」完成；情况一部署的站点按[运维手册](operations.md)手动升级。

## 安装前检查

1. 准备独立域名，解析到服务器。宝塔可从软件商店安装 Docker 管理器和 Nginx。只向用户开放 HTTPS，应用端口 5555 保留回环绑定。
2. 以服务器管理员身份检查工具和空间。Compose 帮助中应有 `--wait-timeout`。如果已存在同名卷或容器，先查清来源。

```sh
git --version
docker version
docker compose version
docker compose up --help | grep -- --wait-timeout
docker volume ls --filter name=inboxharbor-data
docker ps -a --filter volume=inboxharbor-data
df -h
```

3. 将代码置于静态站点目录之外。先确认来源、分支和提交。目录已存在时停止，不覆盖旧文件。

```sh
git clone --branch main https://github.com/nbbk/inbox-harbor.git /opt/inbox-harbor
cd /opt/inbox-harbor
git remote get-url origin
git log -1 --oneline
git status --short
```

## 首次启动

先把下面示例域名替换成自己的 HTTPS 根地址。不要加路径、查询参数或尾部斜杠。首次登录会检查请求来源，不能等登录后再修正错误域名。已有 .env 时用编辑器修改，保留其他内容。

```sh
cd /opt/inbox-harbor
(umask 077; set -C; printf '%s\n' 'PUBLIC_BASE_URL=https://mail.example.com' > .env)
docker compose config --quiet
sh scripts/start-linux.sh
docker compose ps
curl -fsS -o /dev/null http://127.0.0.1:5555/
```

脚本会构建 Node 24 镜像、等待容器健康并显示管理口令。请使用私人终端，不要录屏或上传输出。干净的 Git 仓库会记录构建提交。首次构建需要能访问镜像仓库及 npm。失败时核对磁盘、容器状态及本机日志，避免清空卷重试。

默认在卷内生成主密钥和管理口令。也可在**新建数据库前**通过受保护的 .env 配置 `INBOXHARBOR_MASTER_KEY`（64 个十六进制字符或 32 字节的 Base64）和 `INBOXHARBOR_ADMIN_TOKEN`。不要在已有数据库上直接更换密钥。立即按[恢复手册](recovery.md)独立保存原密钥。

## 用 GHCR 镜像部署（免本地构建）

正式发布后，镜像同时推到 GitHub Container Registry，三个标签指向同一镜像：

| 标签 | 含义 | 适用 |
|---|---|---|
| `ghcr.io/nbbk/inbox-harbor:v<版本号>` | 该正式版（如 `v1.0.1`） | **推荐**：版本明确，可回退到指定版 |
| `ghcr.io/nbbk/inbox-harbor:latest` | 最近一次正式发布 | 试用；生产不建议，升级时机不可控 |
| `ghcr.io/nbbk/inbox-harbor:sha-<完整提交号>` | 构建提交 | 排查与对版 |
| `ghcr.io/nbbk/inbox-harbor@sha256:<摘要>` | 不可变摘要 | 签名清单与后台受控升级固定使用这一形式 |

`v<版本号>` 与 `latest` 是可变别名，方便手动部署；签名清单和后台在线升级仍按摘要（digest）拉取并验签，不受别名移动影响，口径不变。

GHCR 方式不需要在服务器上构建，也不需要 npm，但仍需要本仓库的 `compose.yaml`（含卷名、端口与环境变量定义）。步骤：

```sh
git clone --branch main https://github.com/nbbk/inbox-harbor.git /opt/inbox-harbor
cd /opt/inbox-harbor
# .env 中除 PUBLIC_BASE_URL 外再写一行指定镜像（版本号换成实际正式版）：
#   INBOXHARBOR_IMAGE=ghcr.io/nbbk/inbox-harbor:v1.0.1
docker compose config --quiet
docker compose pull
docker compose up -d --no-build --wait
docker compose ps
curl -fsS -o /dev/null http://127.0.0.1:5555/
```

要点：

- `INBOXHARBOR_IMAGE` 未设置时默认 `inboxharbor:local`，即下方本地构建方式；两种方式共用同一 `compose.yaml` 与同一数据卷，切换镜像来源不影响数据。
- GHCR 方式务必带 `--no-build`，否则 Compose 会用本地源码重新构建并覆盖同名标签，拉到的就不是发布镜像。升级到新版时改 `.env` 里的版本号，再 `docker compose pull && docker compose up -d --no-build --wait`；回退改回旧版本号重复同样两步（数据库结构不兼容时先按[恢复手册](recovery.md)处理，不要直接降版启动）。
- 首次拉取前确认该 GHCR 包为公开，或已用有 `read:packages` 权限的令牌 `docker login ghcr.io`。拉取失败先查包可见性与网络，不要改用来路不明的镜像源。
- 用 `latest` 时，每次 `pull` 都可能换到新版本；生产环境请固定 `v<版本号>` 或摘要，并在升级前按[运维手册](operations.md#更新前检查)做备份。
- 已启用后台受控升级（独立升级服务）的站点不要再手动改 `INBOXHARBOR_IMAGE` 混用两条升级路径，见[受控升级](operations.md#受控升级)。

本地构建方式保留不变：不设 `INBOXHARBOR_IMAGE`，按上节 `sh scripts/start-linux.sh` 构建并启动；源码更新见[运维手册](operations.md#普通源码更新)。

## 宝塔部署完整步骤

宝塔只负责三件事：装 Docker 与 Nginx、管域名与证书、做反向代理。InboxHarbor 本体始终跑在 Docker 容器里，不要把项目文件放进宝塔网站根目录，也不要用宝塔的 PHP/静态站点方式直接托管项目目录。

### 1. 准备服务器与域名

1. 一台 Linux 服务器（建议 1 核 1 GiB 起，长期多邮箱适当加内存与磁盘），已装宝塔面板。安全组/防火墙只放行 80、443 与宝塔面板端口；应用端口 5555 不要对公网开放（Compose 默认只绑定 `127.0.0.1`）。
2. 准备一个独立子域名（示例 `mail.example.com`，下文都用它占位，替换成自己的），在域名服务商处添加 A 记录指向服务器公网 IP；有 IPv6 且确认可用时再加 AAAA。等解析生效后再申请证书（可用宝塔终端 `ping mail.example.com` 或在线 DNS 查询核对）。
3. 在宝塔「软件商店」安装 Docker 管理器与 Nginx；确认 Docker 与 Compose v2 可用（宝塔终端执行 `docker version`、`docker compose version`）。

### 2. 拉代码并首次启动容器

在宝塔终端（或 SSH）执行。目录选静态站点目录之外，如 `/opt/inbox-harbor`：

```sh
git clone --branch main https://github.com/nbbk/inbox-harbor.git /opt/inbox-harbor
cd /opt/inbox-harbor
(umask 077; set -C; printf '%s\n' 'PUBLIC_BASE_URL=https://mail.example.com' > .env)
docker compose config --quiet
sh scripts/start-linux.sh
docker compose ps
curl -fsS -o /dev/null http://127.0.0.1:5555/
```

- 不想在服务器构建时，改用上节 GHCR 镜像方式：`.env` 里加 `INBOXHARBOR_IMAGE=ghcr.io/nbbk/inbox-harbor:v<版本号>`，执行 `docker compose pull && docker compose up -d --no-build --wait`。
- `start-linux.sh` 会构建镜像、等容器健康并在终端显示管理口令。用私人终端操作，不要录屏或把输出发到聊天/工单。管理口令之后也可在项目目录用 `docker compose exec -T inboxharbor npm run credentials -- --reveal` 查看原文（不加 `--reveal` 只显示配置状态、不打印口令原文）。
- `PUBLIC_BASE_URL` 必须是最终对外 HTTPS 根地址（无路径、无尾部斜杠），首次登录会校验请求来源，域名定错要先改 `.env` 并重建容器再初始化 Owner。
- 容器健康检查通过（`docker compose ps` 显示 healthy）且本机 `curl` 成功，再继续配宝塔反代；这一步失败先看 `docker compose logs --tail=100 inboxharbor`，不要清空数据卷重试。

### 3. 宝塔建站、申请证书、强制 HTTPS

1. 宝塔「网站 → 添加站点」：域名填 `mail.example.com`，根目录保持宝塔默认的空目录即可（它只用来放证书校验文件，不要指向 `/opt/inbox-harbor`、备份或数据目录），PHP 版本选「纯静态」。
2. 进入该站点「SSL」页，选 Let's Encrypt（或宝塔免费证书），勾选域名申请证书。申请失败先查：DNS 是否已指到本机、80 端口是否被安全组/防火墙拦截、域名是否开了 CDN 代理导致校验落到别处。
3. 证书部署成功后开启「强制 HTTPS」，让 HTTP 自动跳转 HTTPS。宝塔免费证书一般自动续期；在「SSL」页确认续期状态，临近到期未续上时手动续签并重新部署。自己有证书时在同一页粘贴证书与私钥部署，私钥不要发到聊天或工单。
4. 证书到期或域名变更后，同步核对 `.env` 的 `PUBLIC_BASE_URL` 与 OAuth 回调地址（见[邮箱接入](oauth.md)），改完重建容器。

### 4. 配置反向代理

1. 站点「反向代理 → 添加反向代理」：代理名称任意（如 `inboxharbor`），目标 URL 填 `http://127.0.0.1:5555`，发送域名填 `$host`（即原访问域名）。
2. 保存后打开该反代的「配置文件」，核对并补齐下面几项（已有 `location /` 时编辑已有规则，避免重复）：关闭代理缓存与缓冲（保证 SSE 实时提醒不断流）、透传真实 IP 与协议、读超时放宽。

```nginx
location / {
    proxy_pass http://127.0.0.1:5555;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header Connection "";
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 360s;
}
```

不用宝塔、直接用 Nginx 时，把同样规则放进对应域名的 HTTPS `server` 块，证书用 certbot 或服务商证书，`nginx -t` 通过后再 reload。

3. 在宝塔面板保存并重载 Nginx（或终端 `nginx -t && nginx -s reload`，以实际安装路径为准）。不要给本站点开宝塔的「缓存」/CDN 回源缓存，用户接口、附件与分享链接都不能被缓存。

### 5. 启用可信代理（TRUST_PROXY）并验收

限流按客户端 IP 计数。默认不信任转发头，应用看到的是反代地址，多人共用反代时会共用同一限流额度。确认应用端口 5555 只能经可信反代访问（默认 Compose 已把端口绑定回环地址）、且反代按上例设置 `X-Forwarded-For` 后，在项目 `.env` 中启用可信代理，再重建容器使配置生效（单纯 restart 不会读取新环境）：

```sh
printf '%s\n' 'TRUST_PROXY=true' >> .env
docker compose up -d --no-build --pull never --force-recreate --wait
```

启用后应用信任一跳转发头，用真实客户端 IP 做限流。若应用端口可被绕过反代直接访问，不要启用：直连者可伪造 `X-Forwarded-For` 绕过限流，此时保持 `TRUST_PROXY` 为空。

验收：用无痕窗口访问 `https://mail.example.com`，确认首页、登录、隐私政策和服务条款都能打开，地址栏证书无警告；HTTP 访问自动跳 HTTPS。完成下节 Owner 初始化后再把站点开放给成员；初始化前建议用宝塔「站点访问限制」或安全组先限制来源 IP。

常见问题：502 多为容器没起来或反代目标端口写错，先本机 `curl http://127.0.0.1:5555/` 分段排查；登录提示来源不对多为 `PUBLIC_BASE_URL` 与实际域名不一致；证书申请失败多为 DNS/80 端口问题；实时提醒断流多为反代开了缓冲或读超时太短。更多场景见[运维手册应急处理](operations.md#应急处理多场景)。

## 初始化与验收

1. 在登录页选择“首次设置 Owner”，输入管理口令、站点邮箱和至少 12 位的独立密码。需要重新查看口令原文时在项目目录运行 `docker compose exec -T inboxharbor npm run credentials -- --reveal`（不加 `--reveal` 只显示配置状态、不打印口令原文）。
2. 复制一次性恢复码到离线密码管理器，退出再登录。进入个人中心绑定验证器。后台填写站点名称、Logo、运营者和联系邮箱，并在未登录窗口核对公开信息。
3. Owner 按[邮箱接入](oauth.md)配置连接器，普通成员只需连接各自邮箱。邀请一个测试成员，核对其无法进入管理后台或查看 Owner 邮件。
4. 先用非敏感测试邮件验收收信、搜索、验证码、通知和可选发信。再创建手动备份，下载、校验并在隔离环境演练还原。记录运行版本与数据库版本后再正式使用。

## 非 Docker 备用方式

仅用于隔离调试。安装 Node.js 24，进入项目目录，执行 `npm ci --omit=dev`。预先设置独立、可写且不公开的 DATA_DIR，运行 `npm start`。另一个终端使用同一 DATA_DIR 执行 `npm run credentials -- --reveal` 查看口令原文（不加 `--reveal` 只显示配置状态）。前台进程会随终端退出。Compose 的 .env 不会自动成为独立 Node 进程的环境。
